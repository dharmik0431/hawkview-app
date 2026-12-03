-- HAW-70 unpublished snapshot writer slice. Installing this migration changes
-- AUTH_REGISTRATIONS and RISKY_USERS writes, including old processes. Do not deploy
-- this partial package. This resource set matches the current saved-health inputs.
-- It does not activate the health reader or extend any reconciliation receipt.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '15s';

CREATE FUNCTION public.tenant_health_invalidate_on_input_snapshot_change()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
SET row_security = off
AS $$
DECLARE
  changed record;
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- One lock at a time in the same scope order, including both ends of moves.
    FOR changed IN
      SELECT DISTINCT organization_id, customer_tenant_id FROM health_input_snapshot_new_rows
      WHERE resource_type IN ('AUTH_REGISTRATIONS', 'RISKY_USERS')
      ORDER BY organization_id, customer_tenant_id
    LOOP
      UPDATE public.tenant_health_source_authorities AS authority
         SET source_revision = authority.source_revision + 1,
             current_snapshot_id = NULL,
             current_observation_sequence = 0
       WHERE authority.organization_id = changed.organization_id
         AND authority.customer_tenant_id = changed.customer_tenant_id
         AND authority.live;
    END LOOP;
  ELSIF TG_OP = 'DELETE' THEN
    IF NOT EXISTS (SELECT 1 FROM health_input_snapshot_old_rows
                    WHERE resource_type IN ('AUTH_REGISTRATIONS', 'RISKY_USERS')) THEN
      RETURN NULL;
    END IF;
    -- ONLY SCOPES WHOSE ORGANIZATION SURVIVES THIS STATEMENT. A row deleted by
    -- its organization's own cascade leaves nothing here to invalidate: the
    -- authority's validated foreign key to `organizations` removes the scope's
    -- authority in the same statement, and the organization discard its pending
    -- appends. So such a scope is left out before any protocol object is named,
    -- and a statement that deleted only such rows returns without planning
    -- protocol access. The read is schema-qualified, and with row_security off
    -- it refuses a role that row level security would filter rather than
    -- seeing no organization; a role that may not read `organizations` is
    -- refused outright.
    -- One lock at a time in the same scope order, including both ends of moves.
    FOR changed IN
      SELECT DISTINCT deleted.organization_id, deleted.customer_tenant_id
        FROM health_input_snapshot_old_rows AS deleted
       WHERE deleted.resource_type IN ('AUTH_REGISTRATIONS', 'RISKY_USERS')
         AND EXISTS (SELECT 1 FROM public.organizations AS parent WHERE parent.id = deleted.organization_id)
      ORDER BY organization_id, customer_tenant_id
    LOOP
      UPDATE public.tenant_health_source_authorities AS authority
         SET source_revision = authority.source_revision + 1,
             current_snapshot_id = NULL,
             current_observation_sequence = 0
       WHERE authority.organization_id = changed.organization_id
         AND authority.customer_tenant_id = changed.customer_tenant_id
         AND authority.live;
    END LOOP;
  ELSIF TG_OP = 'UPDATE' THEN
    -- One lock at a time in the same scope order, including both ends of moves.
    FOR changed IN
      SELECT organization_id, customer_tenant_id FROM health_input_snapshot_old_rows
      WHERE resource_type IN ('AUTH_REGISTRATIONS', 'RISKY_USERS')
      UNION SELECT organization_id, customer_tenant_id FROM health_input_snapshot_new_rows
      WHERE resource_type IN ('AUTH_REGISTRATIONS', 'RISKY_USERS')
      ORDER BY organization_id, customer_tenant_id
    LOOP
      UPDATE public.tenant_health_source_authorities AS authority
         SET source_revision = authority.source_revision + 1,
             current_snapshot_id = NULL,
             current_observation_sequence = 0
       WHERE authority.organization_id = changed.organization_id
         AND authority.customer_tenant_id = changed.customer_tenant_id
         AND authority.live;
    END LOOP;
  END IF;
  -- Missing/dead authority stays untrusted. Overflow fails the source transaction.
  RETURN NULL;
END;
$$;

CREATE TRIGGER tenant_health_input_snapshot_insert_invalidate
AFTER INSERT ON public.tenant_entra_snapshots
REFERENCING NEW TABLE AS health_input_snapshot_new_rows
FOR EACH STATEMENT
EXECUTE FUNCTION public.tenant_health_invalidate_on_input_snapshot_change();

CREATE TRIGGER tenant_health_input_snapshot_delete_invalidate
AFTER DELETE ON public.tenant_entra_snapshots
REFERENCING OLD TABLE AS health_input_snapshot_old_rows
FOR EACH STATEMENT
EXECUTE FUNCTION public.tenant_health_invalidate_on_input_snapshot_change();

CREATE TRIGGER tenant_health_input_snapshot_update_invalidate
AFTER UPDATE ON public.tenant_entra_snapshots
REFERENCING OLD TABLE AS health_input_snapshot_old_rows NEW TABLE AS health_input_snapshot_new_rows
FOR EACH STATEMENT
EXECUTE FUNCTION public.tenant_health_invalidate_on_input_snapshot_change();

REVOKE ALL ON FUNCTION public.tenant_health_invalidate_on_input_snapshot_change() FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION public.tenant_health_invalidate_on_input_snapshot_change() FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON FUNCTION public.tenant_health_invalidate_on_input_snapshot_change() FROM authenticated;
  END IF;
END $$;
-- TRUNCATE has no row transition set: refuse the entire mixed-resource table.
-- Reuse the existing invoker guard and preserve refusal in replica mode.
CREATE TRIGGER tenant_health_refuse_truncate
BEFORE TRUNCATE ON public.tenant_entra_snapshots
FOR EACH STATEMENT EXECUTE FUNCTION public.tenant_health_refuse_truncate();
ALTER TABLE public.tenant_entra_snapshots
  ENABLE ALWAYS TRIGGER tenant_health_refuse_truncate;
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
    ['function', 'public.tenant_health_invalidate_on_input_snapshot_change()']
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
