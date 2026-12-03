-- HAW-70 correction: the overflow headroom guard was not safe under concurrent
-- same-scope writers.
--
-- THE DEFECT, which is an exact-contract boundary and not a normal-scale
-- concern. `20261130190300`'s guard counts the scope's pending appends and
-- refuses when `source_revision` leaves no room for them. Two concurrent
-- transactions appending to the SAME scope each see only their own append --
-- the other's is uncommitted and invisible -- so at revision MAX-1 both count
-- one, both find exactly one unit of room, both pass, and both commit. The
-- effective revision is then MAX+1 and overflows when the view is read or the
-- fold runs. Sequential witnesses cannot see this.
--
-- THE FIX IS A RESERVE, NOT A LOCK. Serialising the guard would mean taking a
-- per-scope lock inside a source statement, which is exactly the authority/
-- source lock inversion the whole append design exists to avoid: a transaction
-- holding that lock while reaching for another source row reintroduces the
-- multi-statement cycle. Instead the guard refuses while 2^20 units of
-- headroom remain. The number of same-scope appends that can be in flight at
-- once is bounded by the number of concurrent transactions, which is orders of
-- magnitude below that, so an under-count by the invisible-append race cannot
-- reach the boundary.
--
-- This is STRICTLY MORE conservative than before: every revision the previous
-- guard refused is still refused, and the refusal now begins earlier. The
-- detection point does not move -- it is still the SOURCE transaction, still
-- 22003 -- so the existing overflow controls keep meaning what they say.
--
-- No live data is repaired, no counter is reset, and no cadence changes.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '15s';

-- The reserve, as a function so the witness asserts against the same value the
-- guard uses rather than a transcription of it.
CREATE FUNCTION public.tenant_health_fold_headroom_reserve()
RETURNS bigint
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog
AS $$ SELECT 1048576::bigint $$;

CREATE OR REPLACE FUNCTION public.tenant_health_assert_fold_headroom()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
SET row_security = off
AS $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM (SELECT DISTINCT organization_id, customer_tenant_id FROM appended_rows) AS appended
      JOIN public.tenant_health_source_authorities AS authority
        ON authority.organization_id = appended.organization_id
       AND authority.customer_tenant_id = appended.customer_tenant_id
     WHERE authority.source_revision > 9223372036854775807::bigint
       - public.tenant_health_fold_headroom_reserve()
       - (SELECT count(*) FROM public.tenant_health_source_invalidations AS pending
           WHERE pending.organization_id = appended.organization_id
             AND pending.customer_tenant_id = appended.customer_tenant_id)
  ) THEN
    -- The same error and SQLSTATE as the row-updating bodies raised, so the
    -- existing overflow controls are unchanged by this correction.
    RAISE EXCEPTION 'TENANT_HEALTH_SOURCE_REVISION_OVERFLOW' USING ERRCODE = '22003';
  END IF;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.tenant_health_fold_headroom_reserve() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.tenant_health_assert_fold_headroom() FROM PUBLIC;
DO $$
DECLARE
  guarded text[] := ARRAY[
    'public.tenant_health_fold_headroom_reserve()',
    'public.tenant_health_assert_fold_headroom()'];
  target text;
  role_name text;
BEGIN
  FOREACH target IN ARRAY guarded LOOP
    FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', target, role_name);
      END IF;
    END LOOP;
  END LOOP;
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
    ['function', 'public.tenant_health_fold_headroom_reserve()']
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
