-- HAW-70 tenant lifecycle must discard pending appends for the scope.
--
-- SCOPE OF THIS CHANGE, AND WHAT IT DELIBERATELY DOES NOT DO. The three
-- already-integrated invalidators (audit, sync state, health input snapshot)
-- are NOT retrofitted onto the append log. Their row-updating placement and the
-- exact revision deltas it commits are the reviewed contract, and the
-- application serializes same-tenant participating writes behind the tenant
-- visit lease. Their documented residual limitation stands unchanged: the
-- multi-statement cycle that
-- "modeled license invalidation placement exposes the multi-row direct-writer
-- lock cycle" demonstrates remains reachable for them by direct DML outside a
-- visit. The five sources added by 20261130190200 avoid that class entirely by
-- never taking the authority row lock, which is why they are appended rather
-- than retrofitted the other way round.
--
-- Both lifecycle paths keep the authority row lock. Each already holds the
-- parent tenant row exclusively before it reaches the authority, and the
-- appending sources take no authority lock at all, so no source writer can sit
-- ahead of either path in a cycle.
--
-- Each replacement restates `search_path` AND `row_security`: CREATE OR REPLACE
-- discards a function's existing SET clauses, so omitting row_security would
-- silently revert the writer row-security guard installed by 20261114233000.
-- `tenant-health-source-authority.database-integration.test.ts` asserts both
-- settings on every guard function, which is what makes that a caught mistake
-- rather than a silent one.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '15s';

-- A tombstone that left appends behind would keep adding to a dead authority's
-- folded revision. Discarding them is not a weakening: the same statement
-- advances the row's own revision, clears the pointer and marks it not live,
-- and liveness is never folded.
CREATE OR REPLACE FUNCTION public.tenant_health_tombstone_on_tenant_delete()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
SET row_security = off
AS $$
BEGIN
  UPDATE public.tenant_health_source_authorities AS authority
     SET source_revision = authority.source_revision + 1,
         live = false,
         current_snapshot_id = NULL,
         current_observation_sequence = 0
    FROM (SELECT DISTINCT organization_id, id FROM tenant_deleted_rows) AS deleted
   WHERE authority.organization_id = deleted.organization_id
     AND authority.customer_tenant_id = deleted.id;
  DELETE FROM public.tenant_health_source_invalidations AS invalidation
   USING (SELECT DISTINCT organization_id, id FROM tenant_deleted_rows) AS deleted
   WHERE invalidation.organization_id = deleted.organization_id
     AND invalidation.customer_tenant_id = deleted.id;
  RETURN NULL;
END;
$$;

-- A reused tenant ID starts a fresh incarnation. It must not inherit the
-- previous incarnation's pending appends, which belong to source rows the
-- cascade already removed.
CREATE OR REPLACE FUNCTION public.tenant_health_authorize_on_tenant_insert()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
SET row_security = off
AS $$
BEGIN
  INSERT INTO public.tenant_health_source_authorities
    (organization_id, customer_tenant_id, incarnation, source_revision,
     live, current_snapshot_id, current_observation_sequence)
  VALUES
    (NEW.organization_id, NEW.id, gen_random_uuid(), 1, true, NULL, 0)
  ON CONFLICT (organization_id, customer_tenant_id) DO UPDATE
    SET incarnation = gen_random_uuid(),
        source_revision = public.tenant_health_source_authorities.source_revision + 1,
        live = true,
        current_snapshot_id = NULL,
        current_observation_sequence = 0;
  DELETE FROM public.tenant_health_source_invalidations AS invalidation
   WHERE invalidation.organization_id = NEW.organization_id
     AND invalidation.customer_tenant_id = NEW.id;
  RETURN NEW;
END;
$$;
COMMIT;
