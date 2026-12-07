-- HAW-70 inactive protocol slice. TRUNCATE does not run the ordinary DELETE
-- invalidators and cannot establish per-tenant source versions or tombstones.
-- Refuse it even for an owner and in replica mode. Owners can still deliberately
-- disable/drop enforcement; trusted DDL and complete activation proof remain open.
-- This partial migration chain must not deploy or activate its reader alone.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '15s';

CREATE FUNCTION public.tenant_health_refuse_truncate()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  RAISE EXCEPTION 'TENANT_HEALTH_TRUNCATE_REQUIRES_VERSIONED_DELETE'
    USING ERRCODE = '55000', SCHEMA = TG_TABLE_SCHEMA, TABLE = TG_TABLE_NAME;
END;
$$;

-- These are the currently participating sources, parents and authority/history.
-- New health inputs need their own complete writer and truncation contract.
CREATE TRIGGER tenant_health_refuse_truncate BEFORE TRUNCATE ON public.directory_audit_logs
FOR EACH STATEMENT EXECUTE FUNCTION public.tenant_health_refuse_truncate();
CREATE TRIGGER tenant_health_refuse_truncate BEFORE TRUNCATE ON public.sync_states
FOR EACH STATEMENT EXECUTE FUNCTION public.tenant_health_refuse_truncate();
CREATE TRIGGER tenant_health_refuse_truncate BEFORE TRUNCATE ON public.customer_tenants
FOR EACH STATEMENT EXECUTE FUNCTION public.tenant_health_refuse_truncate();
CREATE TRIGGER tenant_health_refuse_truncate BEFORE TRUNCATE ON public.organizations
FOR EACH STATEMENT EXECUTE FUNCTION public.tenant_health_refuse_truncate();
CREATE TRIGGER tenant_health_refuse_truncate BEFORE TRUNCATE ON public.tenant_health_snapshots
FOR EACH STATEMENT EXECUTE FUNCTION public.tenant_health_refuse_truncate();
CREATE TRIGGER tenant_health_refuse_truncate BEFORE TRUNCATE ON public.tenant_health_source_authorities
FOR EACH STATEMENT EXECUTE FUNCTION public.tenant_health_refuse_truncate();

ALTER TABLE public.directory_audit_logs ENABLE ALWAYS TRIGGER tenant_health_refuse_truncate;
ALTER TABLE public.sync_states ENABLE ALWAYS TRIGGER tenant_health_refuse_truncate;
ALTER TABLE public.customer_tenants ENABLE ALWAYS TRIGGER tenant_health_refuse_truncate;
ALTER TABLE public.organizations ENABLE ALWAYS TRIGGER tenant_health_refuse_truncate;
ALTER TABLE public.tenant_health_snapshots ENABLE ALWAYS TRIGGER tenant_health_refuse_truncate;
ALTER TABLE public.tenant_health_source_authorities ENABLE ALWAYS TRIGGER tenant_health_refuse_truncate;

REVOKE ALL ON FUNCTION public.tenant_health_refuse_truncate() FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION public.tenant_health_refuse_truncate() FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON FUNCTION public.tenant_health_refuse_truncate() FROM authenticated;
  END IF;
END $$;
-- haw70:provider-restriction:begin
-- A hosted provider's default privileges can give `service_role` every object
-- the applying role creates in `public`. Remove that from the protocol objects
-- THIS transaction creates, before it commits, so no committed state -- and no
-- state a later failure leaves behind -- exposes them. Inert without the role.
-- Raises instead of committing if the role is a superuser; if a target is
-- missing, of another kind, owned by the role, or not owned by the applying
-- role (a non-owner REVOKE only warns); or if the role still holds any grant
-- entry or any effective privilege on a target afterwards.
DO $$
DECLARE
  targets CONSTANT text[] := ARRAY[
    ['function', 'public.tenant_health_refuse_truncate()']
  ];
  provider_oid oid;
  provider_superuser boolean;
  entry text[];
  target_oid oid;
  owner_oid oid;
  target_acl aclitem[];
BEGIN
  SELECT r.oid, r.rolsuper INTO provider_oid, provider_superuser
    FROM pg_catalog.pg_roles AS r WHERE r.rolname = 'service_role';
  IF provider_oid IS NULL THEN
    RETURN;
  END IF;
  IF provider_superuser THEN
    RAISE EXCEPTION 'TENANT_HEALTH_PROVIDER_ROLE_IS_SUPERUSER' USING ERRCODE = '42501';
  END IF;
  FOREACH entry SLICE 1 IN ARRAY targets LOOP
    IF entry[1] = 'function' THEN
      target_oid := pg_catalog.to_regprocedure(entry[2]);
      SELECT p.proowner INTO owner_oid FROM pg_catalog.pg_proc AS p
       WHERE p.oid = target_oid AND p.prokind = 'f';
    ELSE
      target_oid := pg_catalog.to_regclass(entry[2]);
      SELECT c.relowner INTO owner_oid FROM pg_catalog.pg_class AS c
       WHERE c.oid = target_oid
         AND c.relkind::text = CASE entry[1] WHEN 'table' THEN 'r' WHEN 'view' THEN 'v'
                                             WHEN 'sequence' THEN 'S' END;
    END IF;
    IF owner_oid IS NULL OR owner_oid = provider_oid
       OR NOT pg_catalog.pg_has_role(current_user, owner_oid, 'USAGE') THEN
      RAISE EXCEPTION 'TENANT_HEALTH_PROVIDER_TARGET_UNRESTRICTABLE' USING ERRCODE = '42501',
        DETAIL = entry[2];
    END IF;
    EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON %s %s FROM service_role',
      CASE entry[1] WHEN 'function' THEN 'FUNCTION' WHEN 'sequence' THEN 'SEQUENCE' ELSE 'TABLE' END,
      CASE entry[1] WHEN 'function' THEN target_oid::regprocedure::text
                    ELSE target_oid::regclass::text END);
    IF entry[1] = 'function' THEN
      SELECT COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner)) INTO target_acl
        FROM pg_catalog.pg_proc AS p WHERE p.oid = target_oid;
    ELSE
      SELECT COALESCE(c.relacl, pg_catalog.acldefault(
               CASE c.relkind WHEN 'S' THEN 's'::"char" ELSE 'r'::"char" END, c.relowner))
        INTO target_acl FROM pg_catalog.pg_class AS c WHERE c.oid = target_oid;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.aclexplode(target_acl) AS a WHERE a.grantee = provider_oid)
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_attribute AS att, pg_catalog.aclexplode(att.attacl) AS a
                   WHERE att.attrelid = target_oid AND a.grantee = provider_oid) THEN
      RAISE EXCEPTION 'TENANT_HEALTH_PROVIDER_GRANT_SURVIVES' USING ERRCODE = '42501',
        DETAIL = entry[2];
    END IF;
    IF (CASE entry[1]
         WHEN 'function' THEN pg_catalog.has_function_privilege(provider_oid, target_oid, 'EXECUTE')
         WHEN 'sequence' THEN pg_catalog.has_sequence_privilege(provider_oid, target_oid,
                                'USAGE, SELECT, UPDATE')
         ELSE pg_catalog.has_table_privilege(provider_oid, target_oid,
                'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
           OR pg_catalog.has_any_column_privilege(provider_oid, target_oid,
                'SELECT, INSERT, UPDATE, REFERENCES')
           OR CASE WHEN pg_catalog.current_setting('server_version_num')::integer >= 170000
                   THEN pg_catalog.has_table_privilege(provider_oid, target_oid, 'MAINTAIN')
                   ELSE false END
       END) THEN
      RAISE EXCEPTION 'TENANT_HEALTH_PROVIDER_ACCESS_SURVIVES' USING ERRCODE = '42501',
        DETAIL = entry[2];
    END IF;
  END LOOP;
END $$;
-- haw70:provider-restriction:end
COMMIT;
