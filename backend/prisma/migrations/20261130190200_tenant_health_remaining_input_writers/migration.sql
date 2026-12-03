-- HAW-70 remaining saved-health input writers. With the append log in place a
-- source statement takes NO authority lock, so these five additions introduce
-- no new lock conflict and need no pre-lock, ordering protocol or cooperating
-- advisory lock. That is why they can be added at all: the row-updating
-- placement these five would otherwise have used is exactly the one the modeled
-- license test proved deadlocks.
--
-- WHICH COLUMNS COUNT. The relevant set per source is the set the tenant read
-- actually selects (`TenantsService.tenantSelect()`), plus the scope key. It is
-- an explicit INCLUDE list, not an exclude list, and
-- `tenant-health-input-writer-registration.test.ts` reads both this SQL and
-- that selector and fails if they disagree, so a new selected column cannot
-- quietly stop invalidating. Columns the read never selects cannot reach the
-- saved projection and are deliberately absent: `last_seen_at` on licenses and
-- `last_content_poll_at`/`discovery_*` on subscriptions change on every poll,
-- and folding those in would make every poll clear a current pointer that no
-- saved input changed.
--
-- `tenant_collection_field_states` participates although the existing
-- measurement in `tenant-health-input-dependency.test.ts` shows its two
-- selected field keys currently change readiness only, never the saved
-- projection. It is a selected health input; non-reachability today is an
-- implementation detail of the readiness mapping, not a contract, so this
-- treats it as participating and over-invalidates rather than relying on it.
--
-- STILL INACTIVE. No reader is activated here.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '15s';

-- The registered saved-health input columns per source. An unregistered source
-- returns NULL, which every caller treats as a refusal, not as "no columns".
CREATE FUNCTION public.tenant_health_input_columns(source regclass)
RETURNS text[]
LANGUAGE sql
STABLE
SET search_path = pg_catalog
AS $$
  SELECT CASE source
    WHEN 'public.customer_tenants'::regclass THEN
      ARRAY['organization_id', 'id', 'microsoft_tenant_id', 'display_name',
            'primary_domain', 'status']
    WHEN 'public.tenant_connections'::regclass THEN
      ARRAY['organization_id', 'customer_tenant_id', 'connection_mode', 'status',
            'consented_permissions', 'last_verified_at', 'last_error_code',
            'onboarding_completed_at']
    WHEN 'public.tenant_licenses'::regclass THEN
      ARRAY['organization_id', 'customer_tenant_id', 'enabled_units', 'service_plans']
    WHEN 'public.tenant_collection_field_states'::regclass THEN
      ARRAY['organization_id', 'customer_tenant_id', 'field_key', 'state', 'reason_code']
    WHEN 'public.m365_activity_subscriptions'::regclass THEN
      ARRAY['organization_id', 'customer_tenant_id', 'content_type', 'status',
            'last_start_requested_at', 'last_verified_at', 'last_successful_poll_at',
            'last_error']
  END
$$;

-- Project a source row onto its registered columns. Refuses an unregistered
-- source and refuses a registered column that the row does not have, so a
-- renamed or dropped column fails the source transaction instead of silently
-- dropping out of the comparison.
CREATE FUNCTION public.tenant_health_input_projection(row_data jsonb, relevant text[])
RETURNS jsonb
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog
AS $$
DECLARE
  missing text;
BEGIN
  IF relevant IS NULL OR array_length(relevant, 1) IS NULL THEN
    RAISE EXCEPTION 'TENANT_HEALTH_UNREGISTERED_INPUT_SOURCE'
      USING ERRCODE = '55000';
  END IF;
  SELECT string_agg(name, ', ' ORDER BY name) INTO missing
    FROM unnest(relevant) AS name
   WHERE NOT row_data ? name;
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'TENANT_HEALTH_INPUT_COLUMN_ABSENT: %', missing
      USING ERRCODE = '55000';
  END IF;
  RETURN (SELECT coalesce(jsonb_object_agg(entry.key, entry.value), '{}'::jsonb)
            FROM jsonb_each(row_data) AS entry
           WHERE entry.key = ANY(relevant));
END;
$$;

-- One function for all four child sources. Every child trigger uses the same
-- transition-table names, so the affected-scope derivation has a single
-- reviewable code path, and the per-source difference is only the registered
-- column list.
CREATE FUNCTION public.tenant_health_invalidate_on_tenant_input_change()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
SET row_security = off
AS $$
DECLARE
  relevant text[] := public.tenant_health_input_columns(TG_RELID::regclass);
  changed_orgs uuid[];
  changed_tenants uuid[];
BEGIN
  IF relevant IS NULL THEN
    RAISE EXCEPTION 'TENANT_HEALTH_UNREGISTERED_INPUT_SOURCE: %', TG_TABLE_NAME
      USING ERRCODE = '55000', SCHEMA = TG_TABLE_SCHEMA, TABLE = TG_TABLE_NAME;
  END IF;
  -- THE CHANGED SCOPES ARE COLLECTED FROM THE TRANSITION TABLES ALONE, so a
  -- statement that changed no registered column -- or no row at all -- returns
  -- below without reading the append log or the authority. Issuing a statement
  -- that reads either is enough to refuse an RLS-subject writer, because
  -- `row_security = off` is refused during rewrite rather than per row, and the
  -- registered physical run measured exactly that refusal on a write to a
  -- resource saved health never reads.
  IF TG_OP = 'INSERT' THEN
    SELECT array_agg(changed.organization_id), array_agg(changed.customer_tenant_id)
      INTO changed_orgs, changed_tenants
      FROM (SELECT DISTINCT organization_id, customer_tenant_id
              FROM health_source_new_rows) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
    IF NOT EXISTS (SELECT 1 FROM health_source_old_rows) THEN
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
    SELECT array_agg(changed.organization_id), array_agg(changed.customer_tenant_id)
      INTO changed_orgs, changed_tenants
      FROM (SELECT DISTINCT deleted.organization_id, deleted.customer_tenant_id
              FROM health_source_old_rows AS deleted
             WHERE EXISTS (SELECT 1 FROM public.organizations AS parent WHERE parent.id = deleted.organization_id)) AS changed;
  ELSIF TG_OP = 'UPDATE' THEN
    SELECT array_agg(changed.organization_id), array_agg(changed.customer_tenant_id)
      INTO changed_orgs, changed_tenants
      FROM (
        WITH paired AS (
          SELECT old_row.organization_id AS old_organization_id,
                 old_row.customer_tenant_id AS old_customer_tenant_id,
                 new_row.organization_id AS new_organization_id,
                 new_row.customer_tenant_id AS new_customer_tenant_id,
                 public.tenant_health_input_projection(to_jsonb(old_row), relevant)
                   AS old_projection,
                 public.tenant_health_input_projection(to_jsonb(new_row), relevant)
                   AS new_projection
            FROM health_source_old_rows AS old_row
            JOIN health_source_new_rows AS new_row ON new_row.id = old_row.id
        )
        -- Rows present on both sides, compared on the registered columns only.
        -- A scope move changes the key, which is itself registered, so both the
        -- old and the new scope appear here.
        SELECT paired.old_organization_id AS organization_id,
               paired.old_customer_tenant_id AS customer_tenant_id
          FROM paired
         WHERE paired.old_projection IS DISTINCT FROM paired.new_projection
        UNION
        SELECT paired.new_organization_id, paired.new_customer_tenant_id
          FROM paired
         WHERE paired.old_projection IS DISTINCT FROM paired.new_projection
        UNION
        -- A changed primary key has no pair to compare. Fail closed: invalidate
        -- both the vanished and the appeared scope.
        SELECT old_row.organization_id, old_row.customer_tenant_id
          FROM health_source_old_rows AS old_row
         WHERE NOT EXISTS (SELECT 1 FROM health_source_new_rows AS new_row
                            WHERE new_row.id = old_row.id)
        UNION
        SELECT new_row.organization_id, new_row.customer_tenant_id
          FROM health_source_new_rows AS new_row
         WHERE NOT EXISTS (SELECT 1 FROM health_source_old_rows AS old_row
                            WHERE old_row.id = new_row.id)
      ) AS changed;
  END IF;
  IF changed_orgs IS NULL OR cardinality(changed_orgs) = 0 THEN RETURN NULL; END IF;
  INSERT INTO public.tenant_health_source_invalidations
    (organization_id, customer_tenant_id, source_table)
  SELECT changed.organization_id, changed.customer_tenant_id, TG_TABLE_NAME
    FROM unnest(changed_orgs, changed_tenants)
           AS changed(organization_id, customer_tenant_id)
   WHERE EXISTS (SELECT 1 FROM public.tenant_health_source_authorities AS authority
                  WHERE authority.organization_id = changed.organization_id
                    AND authority.customer_tenant_id = changed.customer_tenant_id
                    AND authority.live);
  RETURN NULL;
END;
$$;

-- The tenant row itself. INSERT and DELETE already have dedicated lifecycle
-- functions; this is the missing UPDATE.
--
-- A tenant that changes `id` or `organization_id` is REFUSED. The authority is
-- keyed on the scope and deliberately has no tenant foreign key, so a move
-- would leave its incarnation and pointer behind under the old scope, where a
-- later move into that scope would inherit them. The snapshot foreign keys
-- already refuse such a move once history exists
-- (20261109150000, ON UPDATE RESTRICT); this extends the same refusal to a
-- tenant that has no history row yet. No call site performs either change.
CREATE FUNCTION public.tenant_health_invalidate_on_tenant_update()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
SET row_security = off
AS $$
DECLARE
  relevant text[] := public.tenant_health_input_columns('public.customer_tenants'::regclass);
  moved bigint;
  changed_orgs uuid[];
  changed_tenants uuid[];
BEGIN
  SELECT count(*) INTO moved
    FROM tenant_updated_old_rows AS old_row
    FULL JOIN tenant_updated_new_rows AS new_row
      ON new_row.id = old_row.id AND new_row.organization_id = old_row.organization_id
   WHERE old_row.id IS NULL OR new_row.id IS NULL;
  IF moved > 0 THEN
    RAISE EXCEPTION 'TENANT_HEALTH_TENANT_SCOPE_MOVE_REFUSED'
      USING ERRCODE = '55000', SCHEMA = TG_TABLE_SCHEMA, TABLE = TG_TABLE_NAME;
  END IF;
  -- Collected from the transition tables alone, for the reason given on
  -- `tenant_health_invalidate_on_tenant_input_change`: an update that changed
  -- no registered column must not reach either protocol relation.
  SELECT array_agg(changed.organization_id), array_agg(changed.customer_tenant_id)
    INTO changed_orgs, changed_tenants
    FROM (SELECT DISTINCT new_row.organization_id, new_row.id AS customer_tenant_id
            FROM tenant_updated_old_rows AS old_row
            JOIN tenant_updated_new_rows AS new_row ON new_row.id = old_row.id
           WHERE public.tenant_health_input_projection(to_jsonb(old_row), relevant)
                 IS DISTINCT FROM
                 public.tenant_health_input_projection(to_jsonb(new_row), relevant)) AS changed;
  IF changed_orgs IS NULL OR cardinality(changed_orgs) = 0 THEN RETURN NULL; END IF;
  INSERT INTO public.tenant_health_source_invalidations
    (organization_id, customer_tenant_id, source_table)
  SELECT changed.organization_id, changed.customer_tenant_id, TG_TABLE_NAME
    FROM unnest(changed_orgs, changed_tenants)
           AS changed(organization_id, customer_tenant_id)
   WHERE EXISTS (SELECT 1 FROM public.tenant_health_source_authorities AS authority
                  WHERE authority.organization_id = changed.organization_id
                    AND authority.customer_tenant_id = changed.customer_tenant_id
                    AND authority.live);
  RETURN NULL;
END;
$$;

CREATE TRIGGER tenant_health_tenant_update_invalidate
AFTER UPDATE ON public.customer_tenants
REFERENCING OLD TABLE AS tenant_updated_old_rows NEW TABLE AS tenant_updated_new_rows
FOR EACH STATEMENT
EXECUTE FUNCTION public.tenant_health_invalidate_on_tenant_update();

CREATE TRIGGER tenant_health_connection_insert_invalidate
AFTER INSERT ON public.tenant_connections
REFERENCING NEW TABLE AS health_source_new_rows
FOR EACH STATEMENT EXECUTE FUNCTION public.tenant_health_invalidate_on_tenant_input_change();
CREATE TRIGGER tenant_health_connection_delete_invalidate
AFTER DELETE ON public.tenant_connections
REFERENCING OLD TABLE AS health_source_old_rows
FOR EACH STATEMENT EXECUTE FUNCTION public.tenant_health_invalidate_on_tenant_input_change();
CREATE TRIGGER tenant_health_connection_update_invalidate
AFTER UPDATE ON public.tenant_connections
REFERENCING OLD TABLE AS health_source_old_rows NEW TABLE AS health_source_new_rows
FOR EACH STATEMENT EXECUTE FUNCTION public.tenant_health_invalidate_on_tenant_input_change();

CREATE TRIGGER tenant_health_license_insert_invalidate
AFTER INSERT ON public.tenant_licenses
REFERENCING NEW TABLE AS health_source_new_rows
FOR EACH STATEMENT EXECUTE FUNCTION public.tenant_health_invalidate_on_tenant_input_change();
CREATE TRIGGER tenant_health_license_delete_invalidate
AFTER DELETE ON public.tenant_licenses
REFERENCING OLD TABLE AS health_source_old_rows
FOR EACH STATEMENT EXECUTE FUNCTION public.tenant_health_invalidate_on_tenant_input_change();
CREATE TRIGGER tenant_health_license_update_invalidate
AFTER UPDATE ON public.tenant_licenses
REFERENCING OLD TABLE AS health_source_old_rows NEW TABLE AS health_source_new_rows
FOR EACH STATEMENT EXECUTE FUNCTION public.tenant_health_invalidate_on_tenant_input_change();

CREATE TRIGGER tenant_health_field_state_insert_invalidate
AFTER INSERT ON public.tenant_collection_field_states
REFERENCING NEW TABLE AS health_source_new_rows
FOR EACH STATEMENT EXECUTE FUNCTION public.tenant_health_invalidate_on_tenant_input_change();
CREATE TRIGGER tenant_health_field_state_delete_invalidate
AFTER DELETE ON public.tenant_collection_field_states
REFERENCING OLD TABLE AS health_source_old_rows
FOR EACH STATEMENT EXECUTE FUNCTION public.tenant_health_invalidate_on_tenant_input_change();
CREATE TRIGGER tenant_health_field_state_update_invalidate
AFTER UPDATE ON public.tenant_collection_field_states
REFERENCING OLD TABLE AS health_source_old_rows NEW TABLE AS health_source_new_rows
FOR EACH STATEMENT EXECUTE FUNCTION public.tenant_health_invalidate_on_tenant_input_change();

CREATE TRIGGER tenant_health_subscription_insert_invalidate
AFTER INSERT ON public.m365_activity_subscriptions
REFERENCING NEW TABLE AS health_source_new_rows
FOR EACH STATEMENT EXECUTE FUNCTION public.tenant_health_invalidate_on_tenant_input_change();
CREATE TRIGGER tenant_health_subscription_delete_invalidate
AFTER DELETE ON public.m365_activity_subscriptions
REFERENCING OLD TABLE AS health_source_old_rows
FOR EACH STATEMENT EXECUTE FUNCTION public.tenant_health_invalidate_on_tenant_input_change();
CREATE TRIGGER tenant_health_subscription_update_invalidate
AFTER UPDATE ON public.m365_activity_subscriptions
REFERENCING OLD TABLE AS health_source_old_rows NEW TABLE AS health_source_new_rows
FOR EACH STATEMENT EXECUTE FUNCTION public.tenant_health_invalidate_on_tenant_input_change();

-- TRUNCATE runs no DELETE invalidator and leaves every current pointer intact
-- while removing the inputs behind it. Refuse it on each new participating
-- source, exactly as 20261115003500 does for the earlier ones.
CREATE TRIGGER tenant_health_refuse_truncate BEFORE TRUNCATE ON public.tenant_connections
FOR EACH STATEMENT EXECUTE FUNCTION public.tenant_health_refuse_truncate();
CREATE TRIGGER tenant_health_refuse_truncate BEFORE TRUNCATE ON public.tenant_licenses
FOR EACH STATEMENT EXECUTE FUNCTION public.tenant_health_refuse_truncate();
CREATE TRIGGER tenant_health_refuse_truncate BEFORE TRUNCATE ON public.tenant_collection_field_states
FOR EACH STATEMENT EXECUTE FUNCTION public.tenant_health_refuse_truncate();
CREATE TRIGGER tenant_health_refuse_truncate BEFORE TRUNCATE ON public.m365_activity_subscriptions
FOR EACH STATEMENT EXECUTE FUNCTION public.tenant_health_refuse_truncate();

ALTER TABLE public.tenant_connections ENABLE ALWAYS TRIGGER tenant_health_refuse_truncate;
ALTER TABLE public.tenant_licenses ENABLE ALWAYS TRIGGER tenant_health_refuse_truncate;
ALTER TABLE public.tenant_collection_field_states ENABLE ALWAYS TRIGGER tenant_health_refuse_truncate;
ALTER TABLE public.m365_activity_subscriptions ENABLE ALWAYS TRIGGER tenant_health_refuse_truncate;

REVOKE ALL ON FUNCTION public.tenant_health_input_columns(regclass) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.tenant_health_input_projection(jsonb, text[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.tenant_health_invalidate_on_tenant_input_change() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.tenant_health_invalidate_on_tenant_update() FROM PUBLIC;
DO $$
DECLARE
  guarded text[] := ARRAY[
    'public.tenant_health_input_columns(regclass)',
    'public.tenant_health_input_projection(jsonb, text[])',
    'public.tenant_health_invalidate_on_tenant_input_change()',
    'public.tenant_health_invalidate_on_tenant_update()'];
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
-- haw70:provider-allowlist:begin
-- THE TWO PURE HELPERS ARE LEFT OUT OF THE RESTRICTION BELOW, deliberately.
-- The input invalidators call them on every firing -- the column list as they
-- start, the projection for each updated row -- before they know whether a
-- registered column changed, and a trigger function runs with its caller's
-- rights. Restricting them refused a provider role's harmless writes: a write
-- to an unregistered column, or a statement that changed no row. They keep
-- only what a provider default already gave them: nothing here grants
-- anything, on any database.
--
-- What makes that safe is checked here, at the commit that creates them, with
-- or without a provider. Each must be the exact reviewed body (by digest),
-- SECURITY INVOKER, IMMUTABLE or STABLE (either refuses a data-modifying
-- statement), not set-returning, pinned to search_path pg_catalog, written in
-- sql or plpgsql and owned by the applying role itself, and no grant on it,
-- to any role, may carry a grant option. The registered database suite also
-- runs both as a role that holds no privilege on any relation. Every table,
-- sequence and mutating function this transaction creates is restricted below.
DO $$
DECLARE
  allowlisted CONSTANT text[] := ARRAY[
    ['public.tenant_health_input_columns(regclass)', '48ca3af764efd4444673b341a46966d62bbba4d2055285447b965ce87af4d32a'],
    ['public.tenant_health_input_projection(jsonb, text[])', '5f1794546909002f975b70ef5133d87a0a27e73242d0840aa6b97177cc5694d1']
  ];
  entry text[];
  helper_oid oid;
  violation boolean;
BEGIN
  FOREACH entry SLICE 1 IN ARRAY allowlisted LOOP
    helper_oid := pg_catalog.to_regprocedure(entry[1]);
    SELECT NOT (p.prokind = 'f' AND NOT p.prosecdef AND NOT p.proretset
                AND p.provolatile IN ('i', 's')
                AND p.proconfig = ARRAY['search_path=pg_catalog']
                AND l.lanname IN ('sql', 'plpgsql')
                AND pg_catalog.pg_get_userbyid(p.proowner) = current_user
                AND pg_catalog.encode(pg_catalog.sha256(
                      pg_catalog.convert_to(p.prosrc, 'UTF8')), 'hex') = entry[2]
                AND NOT EXISTS (
                  SELECT 1 FROM pg_catalog.aclexplode(COALESCE(p.proacl,
                           pg_catalog.acldefault('f', p.proowner))) AS a
                   WHERE a.is_grantable))
      INTO violation
      FROM pg_catalog.pg_proc AS p
      JOIN pg_catalog.pg_language AS l ON l.oid = p.prolang
     WHERE p.oid = helper_oid;
    IF helper_oid IS NULL OR violation IS DISTINCT FROM false THEN
      RAISE EXCEPTION 'TENANT_HEALTH_PROVIDER_ALLOWLIST_VIOLATION' USING ERRCODE = '42501',
        DETAIL = entry[1];
    END IF;
  END LOOP;
END $$;
-- haw70:provider-allowlist:end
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
    ['function', 'public.tenant_health_invalidate_on_tenant_input_change()'],
    ['function', 'public.tenant_health_invalidate_on_tenant_update()']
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
