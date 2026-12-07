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
-- THE AUTHORITY IS LOCKED BEFORE ITS PENDING ROWS ARE DRAINED, and that order
-- is the whole reason this is three statements rather than one.
--
-- `tenant_health_begin_publication` locks the authority FOR UPDATE and only
-- then deletes that scope's pending invalidations. An earlier version of this
-- counted tombstone did the reverse: a data-modifying CTE deleted the pending
-- rows and the primary UPDATE consumed its count, so the pending row locks were
-- necessarily taken BEFORE the authority's. Those two orders are a cycle. With
-- a live authority and one committed pending row: the publisher holds the
-- authority and waits for the pending row; the deletion holds the pending row
-- and waits for the authority; one of them is a 40P01 victim. Holding the
-- parent tenant row does not help, because the publisher never takes it.
--
-- So this locks the affected authority rows FIRST, in a stable
-- (organization, tenant) order for a multi-scope statement, and only then
-- drains and advances. The publisher cannot be between its own two steps while
-- this transaction drains, because it cannot hold the authority at all.
--
-- THE COUNT IS STILL EXACT. Only the DELETE's own RETURNING rows are counted,
-- so nothing can be discarded without being counted. An append committed
-- between the lock and the drain takes no authority lock, so it still commits
-- and is still seen and counted by the drain. An append committed after the
-- drain stays pending against a dead authority, which only ever raises the
-- effective revision further and is never folded, because a dead authority is
-- reported and never drained.
CREATE OR REPLACE FUNCTION public.tenant_health_tombstone_on_tenant_delete()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
SET row_security = off
AS $$
BEGIN
  -- 0. NOTHING DELETED, NOTHING PLANNED. A zero-row DELETE still fires this
  --    statement trigger, with an empty transition table. It returns before
  --    the authority or the log is named, so that statement plans no protocol
  --    access and takes no lock, and a role holding no protocol privilege can
  --    still issue it while this version is installed. Any deleted tenant is
  --    unchanged.
  IF NOT EXISTS (SELECT 1 FROM tenant_deleted_rows) THEN
    RETURN NULL;
  END IF;

  -- ONLY SCOPES WHOSE ORGANIZATION SURVIVES THIS STATEMENT. A row deleted by
  -- its organization's own cascade leaves nothing here to retire: the
  -- authority's validated foreign key to `organizations` removes the scope's
  -- authority in the same statement, and the organization discard its pending
  -- appends. So such a scope is left out before any protocol object is named,
  -- and a statement that deleted only such rows returns without planning
  -- protocol access. The read is schema-qualified, and with row_security off
  -- it refuses a role that row level security would filter rather than
  -- seeing no organization; a role that may not read `organizations` is
  -- refused outright.
  IF NOT EXISTS (SELECT 1 FROM tenant_deleted_rows AS deleted
                  WHERE EXISTS (SELECT 1 FROM public.organizations AS parent WHERE parent.id = deleted.organization_id)) THEN
    RETURN NULL;
  END IF;

  -- 1. THE AUTHORITY ROWS FIRST, in a stable order, as their own statement. A
  --    publisher holding one of them blocks here, before this transaction has
  --    taken a single pending row, so the two paths can only queue.
  --
  --    The deleted scopes are read straight from the transition table, so this
  --    holds nothing proportional to anything but the rows the statement
  --    actually deleted.
  PERFORM 1 FROM public.tenant_health_source_authorities AS authority
   WHERE EXISTS (SELECT 1 FROM tenant_deleted_rows AS deleted
                  WHERE deleted.organization_id = authority.organization_id
                    AND deleted.id = authority.customer_tenant_id
                    AND EXISTS (SELECT 1 FROM public.organizations AS parent WHERE parent.id = deleted.organization_id))
   ORDER BY authority.organization_id, authority.customer_tenant_id
     FOR UPDATE;

  -- 2. DRAIN AND ADVANCE IN ONE STATEMENT, consuming the DELETE's RETURNING
  --    rows through a GROUPED count.
  --
  --    An earlier form of this correction collected the drained rows into two
  --    plpgsql UUID arrays and unnested them only to group and count. That held
  --    one array element per PENDING INVALIDATION, and pending volume has no
  --    workload cap -- numeric headroom is not one -- so a large retained
  --    backlog made a single tenant deletion allocate in proportion to it. The
  --    grouped CTE keeps the retained count state proportional to the AFFECTED
  --    SCOPES instead, which is what the arrays were being used to produce.
  --
  --    The lock above is a separate, earlier statement, so moving the drain and
  --    the advance back into one statement does NOT restore the inversion: this
  --    transaction already holds every affected authority before the DELETE
  --    takes its first pending row. PostgreSQL executes a data-modifying CTE
  --    exactly once and always to completion, and only its own RETURNING rows
  --    are counted, so nothing can be discarded without being counted.
  WITH deleted AS (
    SELECT DISTINCT deleted.organization_id, deleted.id AS customer_tenant_id
      FROM tenant_deleted_rows AS deleted
     WHERE EXISTS (SELECT 1 FROM public.organizations AS parent WHERE parent.id = deleted.organization_id)
  ), drained AS (
    DELETE FROM public.tenant_health_source_invalidations AS invalidation
     USING deleted
     WHERE invalidation.organization_id = deleted.organization_id
       AND invalidation.customer_tenant_id = deleted.customer_tenant_id
    RETURNING invalidation.organization_id, invalidation.customer_tenant_id
  ), counted AS (
    SELECT drained.organization_id, drained.customer_tenant_id,
           count(*)::bigint AS appended
      FROM drained GROUP BY drained.organization_id, drained.customer_tenant_id
  ), scope AS (
    SELECT deleted.organization_id, deleted.customer_tenant_id,
           COALESCE(counted.appended, 0::bigint) AS appended
      FROM deleted LEFT JOIN counted
        ON counted.organization_id = deleted.organization_id
       AND counted.customer_tenant_id = deleted.customer_tenant_id
  )
  -- 3. Advance by one PLUS what this statement drained, so the tombstone
  --    strictly passes the effective revision a reader could already have seen.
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
  -- THE SAME ORDER AS THE TOMBSTONE AND THE PUBLISHER: any existing authority
  -- for this identifier is locked before its pending rows are drained. A fresh
  -- identifier locks nothing here, which is safe because a publisher cannot
  -- hold an authority that does not exist yet; the INSERT below creates it.
  --
  -- The reuse schedule is not known to be reachable in the same way as the
  -- tombstone's -- after a valid deletion the retained authority is dead, and
  -- publication reports a dead authority and returns WITHOUT draining it -- so
  -- this is not presented as a second reproduced defect. It is held to one
  -- coherent lock order rather than left as the only path that differs.
  PERFORM 1 FROM public.tenant_health_source_authorities AS authority
   WHERE authority.organization_id = NEW.organization_id
     AND authority.customer_tenant_id = NEW.id
     FOR UPDATE;
  -- Drain and keep the count, for the same monotonicity reason as the
  -- tombstone: a reused identifier must not start a fresh incarnation at a
  -- revision the previous one had already passed. This path is a row trigger,
  -- so the count comes from ROW_COUNT, which cannot be shadowed.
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
