-- HAW-70 tenant lifecycle must discard pending appends for the scope.
--
-- SCOPE OF THIS CHANGE AS FIRST COMMITTED, and what has since superseded it.
-- As written here the three already-integrated invalidators (audit, sync state,
-- health input snapshot) were NOT retrofitted onto the append log, and their
-- row-updating placement with its documented residual multi-statement cycle
-- stood. 20261130190300 retrofits all three, so from that migration onward NO
-- participating source takes the authority row lock and that cycle class has no
-- participant left. This paragraph is kept so the committed record is not read
-- as still describing the live placement.
--
-- THE DISCARD MUST BE COUNTED, NOT JUST DROPPED. A tombstone that advanced the
-- row by one and then deleted p pending appends moved the EFFECTIVE revision
-- from `row + p` to `row + 1`: equal for p = 1 and DECREASING for p >= 2. The
-- source revision is the protocol's own statement of how far the inputs have
-- moved, and a reader that captured `row + p` would see it unwind. The
-- registered physical run measured it at the exact head 9e6bf06: eighteen
-- assertions of the form "a deletion advances the revision past what the writer
-- left" failed, in the tenant and organization cascade witnesses and in the
-- snapshot-before-deletion race. Both lifecycle paths therefore advance by one
-- PLUS however many appends they discard, which strictly passes whatever
-- effective revision was visible and still leaves nothing pending.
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
--
-- THE DISCARD AND THE ADVANCE ARE ONE STATEMENT, so the count cannot drift. The
-- discard is a data-modifying CTE, which PostgreSQL executes exactly once and
-- always to completion whether or not the primary query reads its output, and
-- its RETURNING rows are the ONLY thing the advance counts. Counting with a
-- separate SELECT and then deleting would let an append committed in between be
-- deleted without being counted, because an append takes no authority lock and
-- can commit while this transaction holds one.
CREATE OR REPLACE FUNCTION public.tenant_health_tombstone_on_tenant_delete()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
SET row_security = off
AS $$
BEGIN
  WITH deleted AS (
    SELECT DISTINCT organization_id, id AS customer_tenant_id FROM tenant_deleted_rows
  ), discarded AS (
    DELETE FROM public.tenant_health_source_invalidations AS invalidation
     USING deleted
     WHERE invalidation.organization_id = deleted.organization_id
       AND invalidation.customer_tenant_id = deleted.customer_tenant_id
    RETURNING invalidation.organization_id, invalidation.customer_tenant_id
  ), folded AS (
    SELECT organization_id, customer_tenant_id, count(*)::bigint AS appended
      FROM discarded GROUP BY organization_id, customer_tenant_id
  ), scope AS (
    SELECT deleted.organization_id, deleted.customer_tenant_id,
           COALESCE(folded.appended, 0::bigint) AS appended
      FROM deleted LEFT JOIN folded
        ON folded.organization_id = deleted.organization_id
       AND folded.customer_tenant_id = deleted.customer_tenant_id
  )
  UPDATE public.tenant_health_source_authorities AS authority
     SET source_revision = authority.source_revision + 1 + scope.appended,
         live = false,
         current_snapshot_id = NULL,
         current_observation_sequence = 0
    FROM scope
   WHERE authority.organization_id = scope.organization_id
     AND authority.customer_tenant_id = scope.customer_tenant_id;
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
DECLARE
  discarded bigint := 0;
BEGIN
  -- Discard FIRST and keep the count, for the same monotonicity reason as the
  -- tombstone: a reused identifier must not be able to start a fresh
  -- incarnation at a revision the previous one had already passed. This path is
  -- a row trigger, so the count comes from ROW_COUNT, which cannot be shadowed.
  DELETE FROM public.tenant_health_source_invalidations AS invalidation
   WHERE invalidation.organization_id = NEW.organization_id
     AND invalidation.customer_tenant_id = NEW.id;
  GET DIAGNOSTICS discarded = ROW_COUNT;
  INSERT INTO public.tenant_health_source_authorities
    (organization_id, customer_tenant_id, incarnation, source_revision,
     live, current_snapshot_id, current_observation_sequence)
  VALUES
    (NEW.organization_id, NEW.id, gen_random_uuid(), 1, true, NULL, 0)
  ON CONFLICT (organization_id, customer_tenant_id) DO UPDATE
    SET incarnation = gen_random_uuid(),
        source_revision = public.tenant_health_source_authorities.source_revision
          + 1 + discarded,
        live = true,
        current_snapshot_id = NULL,
        current_observation_sequence = 0;
  RETURN NEW;
END;
$$;
COMMIT;
