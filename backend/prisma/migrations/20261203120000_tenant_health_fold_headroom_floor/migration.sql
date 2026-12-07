-- HAW-70 correction: the fold headroom guard is an AGGREGATE bound, not a
-- per-transaction one.
--
-- THE DEFECT IN 20261130190400. Its guard refuses an append when
-- `source_revision > MAX - 2^20 - visible_pending`. The comment there argued
-- that the invisible-append race "is bounded by the number of concurrent
-- transactions". That is false. Each statement's check sees its own
-- transaction's earlier appends and nobody else's, so the reserve bounds what
-- ONE CHECK cannot see, not the SUM of what every open transaction will commit.
-- The smallest counterexample has two transactions. Let reserve = 1048576 and
-- start the scope at committed revision R = MAX - 2097153 with nothing pending.
-- T1 and T2 each run 1048577 single-scope appending statements. T1's last
-- statement sees its own 1048577 rows, and R <= MAX - 1048576 - 1048577, so it
-- is admitted. T2 is admitted by the same arithmetic. Both commit, and the
-- effective revision is R + 2097154 = MAX + 1. The view and the fold then
-- overflow at READ time, which is exactly what the source-side guard exists to
-- prevent. Bulk statements, subtransactions and prepared transactions only add
-- more ways to hold invisible appends open. A third, fourth or n-th transaction
-- each adds another reserve's worth.
--
-- THE FIX IS A FLOOR AND A SEQUENCE, STILL WITHOUT A LOCK. The constraint
-- against locking is unchanged: a per-scope lock taken inside a source
-- statement is the authority/source lock inversion that the append design
-- exists to remove. So the bound is not computed from what a statement can
-- SEE. Every unit of revision growth instead consumes one value from the
-- append log's own id sequence. That covers each append and each lifecycle +1
-- that the tombstone or tenant reuse adds. A unit is admitted only if its value
-- falls inside a window fixed per scope when the floor is anchored:
--
--   v > headroom_id_floor
--   AND v - headroom_id_floor <= MAX - headroom_revision_floor
--
-- WHY THIS BOUNDS THE AGGREGATE. Fix one scope S with floors (r0, f0).
-- Committed R + P starts at r0 when the floor is anchored. After that it moves
-- only as follows:
--   * a committed append adds one. That append's own id is an admitted value.
--   * a fold moves k units from P into R and leaves R + P unchanged.
--   * the tombstone and tenant reuse each add one, and so does each of the
--     historical reconciliation's two +1 statements. Each consumes and checks
--     its own sequence value below.
--   * a publication pointer write does not move it.
-- So committed R + P = r0 + (number of admitted values committed for S). The
-- sequence never returns a value twice (NO CYCLE), so those values are
-- DISTINCT. All of them lie in (f0, f0 + MAX - r0], and that interval holds
-- exactly MAX - r0 integers. Therefore R + P <= MAX for every interleaving.
-- That covers transactions, statements, bulk statements, savepoints, prepared
-- transactions and folds, because none of them can make the sequence repeat a
-- value. A rolled-back append or lifecycle unit wastes its value, which only
-- makes the bound more conservative. A value at or below f0 is refused rather
-- than trusted. That is what keeps this fail-closed under a sequence CACHE
-- above one, and for any id taken before the floor was anchored.
--
-- WHAT IT DELIBERATELY DOES NOT CHANGE.
--   * The 2^20 reserve check is KEPT, verbatim, inside the same guard. Every
--     revision refused before is still refused, the detection point is still
--     the SOURCE transaction, the SQLSTATE is still 22003, and the existing
--     reserve witnesses keep meaning what they say.
--   * No lock, no advisory lock and no per-scope counter row are added. The
--     appending sources still take no authority row lock. The two floor columns
--     are written only when an authority row is created (the trigger below) and
--     by this migration's backfill. No append, fold or lifecycle path writes
--     them.
--   * No workload or quota cap. The window is MAX - r0 units, which is
--     numerical headroom and not a rate limit.
--
-- THE HISTORICAL RECONCILIATION IS CHARGED TOO. It has no application caller,
-- but a callerless path is a deployment claim, not an enforced one, and its
-- registered physical test commits it on this schema. Its two direct +1
-- statements are a reuse (ON CONFLICT DO UPDATE) and an orphan tombstone, and
-- each is the same unit as the lifecycle paths below. Each therefore adds
-- `tenant_health_charge_headroom_unit(...)`, which consumes one value from the
-- same sequence, checks it against the row's floors, and returns 1 or raises
-- 22003. Its fresh-insert branch is anchored by the trigger below like any new
-- authority. The runner's verified migration list names this migration, so it
-- refuses a schema without the floor rather than running uncharged there.
--
-- TRUST BOUNDARY. The bound covers the protocol writers: the eight appending
-- sources, the publisher, the tenant lifecycle and the historical
-- reconciliation. Which deployed identities can act outside them is a
-- separate deployment-evidence gate, not something this file can prove. A role that can write the
-- log or the authority table directly can equally set `source_revision`,
-- delete pending rows, supply an explicit log id or reset the sequence. Any of
-- those breaks every protocol invariant, not only this one. Both protocol
-- tables keep ROW LEVEL SECURITY with no policies, and every protocol function
-- runs `row_security = off`. An RLS-subject writer is therefore refused before
-- it reaches any of the code below. That is unchanged by this migration.
--
-- No live data is repaired, no counter is reset and no cadence changes.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '15s';

-- ACCESS EXCLUSIVE on the authority table, taken first and held to COMMIT.
-- Every appending source reads the authority in its EXISTS filter, and the
-- guard joins it, so an appender holds at least ACCESS SHARE on this table
-- from the start of its appending statement until it commits or prepares.
-- Holding this lock therefore means:
--   * every append that a still-open (or PREPARED) transaction made has
--     finished first. If one does not finish inside lock_timeout, this
--     migration FAILS rather than counting around it.
--   * no new append can start until this transaction commits.
-- So the visible pending count read below is the scope's whole committed P.
ALTER TABLE public.tenant_health_source_authorities
  ADD COLUMN headroom_revision_floor bigint,
  ADD COLUMN headroom_id_floor bigint;

-- The anchor is taken AFTER the lock. Every id counted below was allocated
-- before a commit that precedes this nextval, so every counted id is below the
-- anchor and can never also be admitted against the floor. An overflow that
-- already exists is reported, not clamped.
DO $$
DECLARE
  anchor bigint := nextval('public.tenant_health_source_invalidations_id_seq'::regclass);
  overflowing bigint := 0;
  anchored bigint := 0;
  scopes bigint := 0;
BEGIN
  SELECT count(*) INTO overflowing
    FROM public.tenant_health_source_authorities AS authority
   WHERE authority.source_revision::numeric
     + (SELECT count(*) FROM public.tenant_health_source_invalidations AS pending
         WHERE pending.organization_id = authority.organization_id
           AND pending.customer_tenant_id = authority.customer_tenant_id)::numeric
     > 9223372036854775807::numeric;
  IF overflowing > 0 THEN
    RAISE EXCEPTION 'TENANT_HEALTH_HEADROOM_FLOOR_BACKFILL_OVERFLOW' USING ERRCODE = '22003';
  END IF;
  UPDATE public.tenant_health_source_authorities AS authority
     SET headroom_revision_floor = authority.source_revision
           + (SELECT count(*) FROM public.tenant_health_source_invalidations AS pending
               WHERE pending.organization_id = authority.organization_id
                 AND pending.customer_tenant_id = authority.customer_tenant_id),
         headroom_id_floor = anchor;
  GET DIAGNOSTICS anchored = ROW_COUNT;
  SELECT count(*) INTO scopes FROM public.tenant_health_source_authorities;
  IF anchored <> scopes THEN
    RAISE EXCEPTION 'TENANT_HEALTH_HEADROOM_FLOOR_BACKFILL_INCOMPLETE' USING ERRCODE = '55000';
  END IF;
END $$;

ALTER TABLE public.tenant_health_source_authorities
  ALTER COLUMN headroom_revision_floor SET NOT NULL,
  ALTER COLUMN headroom_id_floor SET NOT NULL;

-- A NEW authority row is anchored at its own starting revision. The only
-- protocol path that creates one is the tenant insert, and its fresh branch
-- drains the scope first. No appending source can add a row for a scope whose
-- authority it cannot see, so a fresh scope has nothing pending to count.
-- Whatever the inserter supplied for the two floor columns is overwritten.
-- On the reuse branch (INSERT ... ON CONFLICT DO UPDATE) this still runs for
-- the proposed row and consumes one value. The update does not read
-- EXCLUDED's floors, so the existing row keeps its own, and the consumed
-- value is wasted, which is conservative.
CREATE FUNCTION public.tenant_health_anchor_headroom_floor()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
SET row_security = off
AS $$
BEGIN
  NEW.headroom_revision_floor := NEW.source_revision;
  NEW.headroom_id_floor := nextval('public.tenant_health_source_invalidations_id_seq'::regclass);
  RETURN NEW;
END;
$$;

CREATE TRIGGER tenant_health_anchor_headroom_floor
BEFORE INSERT ON public.tenant_health_source_authorities
FOR EACH ROW EXECUTE FUNCTION public.tenant_health_anchor_headroom_floor();

-- THE GUARD: the floor check per appended row, plus the unchanged reserve
-- check. The append's own log id IS its consumed sequence value, so an append
-- needs no second nextval. Each appended row is checked individually rather
-- than per distinct scope, because each row carries its own value.
CREATE OR REPLACE FUNCTION public.tenant_health_assert_fold_headroom()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
SET row_security = off
AS $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM appended_rows AS appended
      JOIN public.tenant_health_source_authorities AS authority
        ON authority.organization_id = appended.organization_id
       AND authority.customer_tenant_id = appended.customer_tenant_id
     WHERE appended.id <= authority.headroom_id_floor
        OR appended.id - authority.headroom_id_floor
           > 9223372036854775807::bigint - authority.headroom_revision_floor
  ) OR EXISTS (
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
    RAISE EXCEPTION 'TENANT_HEALTH_SOURCE_REVISION_OVERFLOW' USING ERRCODE = '22003';
  END IF;
  RETURN NULL;
END;
$$;

-- THE TOMBSTONE, unchanged except for step 1b. Each affected authority
-- consumes ONE value for the +1 that step 3 adds. The drained appends already
-- consumed theirs when they were admitted. The count() forces one nextval per
-- locked authority row. A volatile target list also keeps the planner from
-- flattening or short-circuiting the subquery. The values are checked against
-- floors read from the rows step 1 just locked.
CREATE OR REPLACE FUNCTION public.tenant_health_tombstone_on_tenant_delete()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
SET row_security = off
AS $$
DECLARE
  refused bigint := 0;
BEGIN
  -- 0. NOTHING DELETED, NOTHING PLANNED. A zero-row DELETE still fires this
  --    statement trigger, with an empty transition table. It returns before
  --    the authority, the log or the log sequence is named, so that statement
  --    plans no protocol access, takes no lock and charges no unit. Any
  --    deleted tenant is a lifecycle change and continues below unchanged.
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
  PERFORM 1 FROM public.tenant_health_source_authorities AS authority
   WHERE EXISTS (SELECT 1 FROM tenant_deleted_rows AS deleted
                  WHERE deleted.organization_id = authority.organization_id
                    AND deleted.id = authority.customer_tenant_id
                    AND EXISTS (SELECT 1 FROM public.organizations AS parent WHERE parent.id = deleted.organization_id))
   ORDER BY authority.organization_id, authority.customer_tenant_id
     FOR UPDATE;

  -- 1b. CHARGE THE LIFECYCLE UNIT against the aggregate headroom floor.
  SELECT count(*) FILTER (
           WHERE charged.charge <= charged.headroom_id_floor
              OR charged.charge - charged.headroom_id_floor
                 > 9223372036854775807::bigint - charged.headroom_revision_floor)
    INTO refused
    FROM (SELECT authority.headroom_id_floor, authority.headroom_revision_floor,
                 nextval('public.tenant_health_source_invalidations_id_seq'::regclass) AS charge
            FROM public.tenant_health_source_authorities AS authority
           WHERE EXISTS (SELECT 1 FROM tenant_deleted_rows AS deleted
                          WHERE deleted.organization_id = authority.organization_id
                            AND deleted.id = authority.customer_tenant_id
                            AND EXISTS (SELECT 1 FROM public.organizations AS parent WHERE parent.id = deleted.organization_id))) AS charged;
  IF refused > 0 THEN
    RAISE EXCEPTION 'TENANT_HEALTH_SOURCE_REVISION_OVERFLOW' USING ERRCODE = '22003';
  END IF;

  -- 2. DRAIN AND ADVANCE IN ONE STATEMENT, consuming the DELETE's RETURNING
  --    rows through a GROUPED count, exactly as 20261130190100 installed it.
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
  -- 3. Advance by one PLUS what this statement drained.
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

-- TENANT REUSE, unchanged except that an EXISTING authority consumes one value
-- for the +1 its reuse adds. Only an existing row can take the ON CONFLICT
-- branch. Authority rows are created only by this trigger, for a tenant insert
-- that holds the inserted customer_tenants key. So a row this lock did not see
-- cannot appear before the INSERT below except through a direct write
-- outside the protocol. A fresh identifier is anchored by the insert trigger
-- above and is not charged here.
CREATE OR REPLACE FUNCTION public.tenant_health_authorize_on_tenant_insert()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
SET row_security = off
AS $$
DECLARE
  discarded bigint := 0;
  existing bigint := 0;
  floor_id bigint;
  floor_revision bigint;
  charge bigint;
BEGIN
  -- THE SAME ORDER AS THE TOMBSTONE AND THE PUBLISHER: any existing authority
  -- for this identifier is locked before its pending rows are drained.
  SELECT authority.headroom_id_floor, authority.headroom_revision_floor
    INTO floor_id, floor_revision
    FROM public.tenant_health_source_authorities AS authority
   WHERE authority.organization_id = NEW.organization_id
     AND authority.customer_tenant_id = NEW.id
     FOR UPDATE;
  GET DIAGNOSTICS existing = ROW_COUNT;
  IF existing > 0 THEN
    charge := nextval('public.tenant_health_source_invalidations_id_seq'::regclass);
    IF charge <= floor_id
       OR charge - floor_id > 9223372036854775807::bigint - floor_revision THEN
      RAISE EXCEPTION 'TENANT_HEALTH_SOURCE_REVISION_OVERFLOW' USING ERRCODE = '22003';
    END IF;
  END IF;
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

-- ONE UNIT FOR A SET-BASED WRITER, for the historical reconciliation's two
-- +1 statements. It is called once per updated row from the SET list, so a
-- multi-row statement consumes one value per row it advances. It returns the
-- unit it charged, so the caller's arithmetic is unchanged: R + 1. It takes
-- arguments on purpose, so it is not one of the zero-argument trigger guards
-- whose settings the restricted-writer witness enumerates. It is not used by
-- the trigger paths above, which a restricted role must be able to fire
-- without an EXECUTE grant, so they charge inline.
CREATE FUNCTION public.tenant_health_charge_headroom_unit(
  p_headroom_id_floor bigint, p_headroom_revision_floor bigint)
RETURNS bigint
LANGUAGE plpgsql
VOLATILE
SET search_path = pg_catalog
SET row_security = off
AS $$
DECLARE
  charge bigint := nextval('public.tenant_health_source_invalidations_id_seq'::regclass);
BEGIN
  IF charge <= p_headroom_id_floor
     OR charge - p_headroom_id_floor > 9223372036854775807::bigint - p_headroom_revision_floor THEN
    RAISE EXCEPTION 'TENANT_HEALTH_SOURCE_REVISION_OVERFLOW' USING ERRCODE = '22003';
  END IF;
  RETURN 1;
END;
$$;

REVOKE ALL ON FUNCTION public.tenant_health_anchor_headroom_floor() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.tenant_health_charge_headroom_unit(bigint, bigint) FROM PUBLIC;
DO $$
DECLARE
  guarded text[] := ARRAY[
    'public.tenant_health_anchor_headroom_floor()',
    'public.tenant_health_charge_headroom_unit(bigint, bigint)'];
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
    ['function', 'public.tenant_health_anchor_headroom_floor()'],
    ['function', 'public.tenant_health_charge_headroom_unit(bigint, bigint)']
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
