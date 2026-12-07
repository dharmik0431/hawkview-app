-- HAW-70 source-invalidation log: the recording mechanism for the five
-- remaining saved-health input writers, added by 20261130190200.
--
-- WHY A LOG AND NOT FIVE MORE ROW-UPDATING INVALIDATORS. The three integrated
-- invalidators update the authority ROW inside the source statement, so a
-- source transaction holds authority(organization, tenant) from its first
-- participating statement until commit.
-- `tenant-health-source-authority.database-integration.test.ts` ("modeled
-- license invalidation placement exposes the multi-row direct-writer lock
-- cycle") demonstrates the resulting cycle with REAL locks: A holds source row
-- 0 and the authority and wants row 1; B holds row 1 and wants the authority.
-- Exactly one participant is a 40P01 victim. No trigger ordering fixes it,
-- because the initiating row lock is taken BEFORE any AFTER trigger can run,
-- so no trigger can establish a total order that begins at the authority. A
-- cooperating advisory lock does not fix it either: direct DML and old
-- application processes take none, which is precisely what the delivery plan
-- means by "merely reusing a lock string is insufficient if an old writer
-- bypasses the new authority". Adding five more row-updating invalidators would
-- multiply that class across five more tables and every cross-table pair.
--
-- WHAT APPENDING SOURCES DO INSTEAD. They take NO authority lock. They append
-- one row per affected scope per statement. Appends never conflict with each
-- other, with the publisher, or with tenant lifecycle, so for these five the
-- cycle class does not exist rather than being narrowed.
--
-- WHAT THIS MIGRATION DOES NOT YET CHANGE. As committed here, the three
-- integrated invalidators keep their row-updating placement and their
-- documented residual limitation, so the effective state below folds BOTH
-- mechanisms: the row's own revision, which those three advance, plus pending
-- appends from the five.
--
-- SUPERSEDED BY 20261130190300, which retrofits those three onto this log as
-- well. From that migration onward NO participating source updates the
-- authority row, and the fold's two inputs become the row revision -- which
-- only the publisher, the tenant insert and the tombstone move -- plus pending
-- appends from all eight sources. The observable contract stated below is
-- unchanged by that retrofit, which is what made it safe; this paragraph
-- exists so the committed record is not read as still describing the live
-- placement.
--
-- OBSERVABLE CONTRACT. `tenant_health_source_authority_state` reports exactly
-- what a row-updating invalidator would have committed for the same statements:
-- source_revision advances by one per invalidating statement, and a single
-- pending append clears the current pointer and observation sequence.
-- Incarnation and liveness stay on the row, because tenant insert and deletion
-- legitimately own them and are never folded.
--
-- STILL INACTIVE. Nothing reads or writes current health through this. No
-- reader is activated and no reconciliation receipt is extended.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '15s';

CREATE TABLE "tenant_health_source_invalidations" (
  "id" bigserial NOT NULL,
  "organization_id" uuid NOT NULL,
  "customer_tenant_id" uuid NOT NULL,
  -- Diagnosis only. The fold never reads it, so a new participating source
  -- cannot change an existing scope's effective revision by its name.
  "source_table" text NOT NULL,
  -- Diagnosis only, and deliberately clock_timestamp(): an append is evidence
  -- that a source statement ran, not evidence of a transaction boundary.
  "recorded_at" timestamptz(6) NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT "tenant_health_source_invalidations_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "tenant_health_source_invalidations_source_table_nonempty"
    CHECK (length("source_table") > 0),
  -- NO FOREIGN KEY AT ALL, in either direction, and both absences are
  -- load-bearing.
  --
  -- No tenant FK, for the same reason the authority has none: a deleted tenant
  -- must not drag its scope out of the record before the tombstone is read.
  --
  -- NO ORGANIZATION FK EITHER, which this table originally had with
  -- ON DELETE CASCADE. A referencing INSERT takes a FOR KEY SHARE lock on the
  -- parent `organizations` row, and organization deletion needs that row
  -- exclusively. Because every participating source now APPENDS, that gave
  -- every source statement a lock on the organization row that its own
  -- mutation did not already take -- an UPDATE or DELETE of a source row does
  -- not re-check its own organization FK -- so a source writer and a concurrent
  -- organization deletion could each hold what the other wanted. The registered
  -- physical run measured exactly that: all twelve subtests of "organization
  -- cascades with audit, sync-state and health-input snapshot rows preserve
  -- source-before-authority ordering" failed with 40P01 at the exact head
  -- 9e6bf06. Reintroducing a lock cycle is precisely what this log exists to
  -- remove, so the key-share lock goes and the cleanup the cascade provided is
  -- done explicitly below instead.
  --
  -- The authority table keeps ITS organization FK, and the asymmetry is
  -- deliberate: that table is written only by tenant insert and tenant
  -- deletion, which already hold the tenant row exclusively, so their
  -- key-share lock on the organization row adds no edge a source writer can
  -- take part in.
  CONSTRAINT "tenant_health_source_invalidations_scope_not_null"
    CHECK ("organization_id" IS NOT NULL AND "customer_tenant_id" IS NOT NULL)
);

-- The fold and the publisher's exact-id drain are the only two access paths.
CREATE INDEX "tenant_health_source_invalidations_scope_idx"
  ON "tenant_health_source_invalidations" ("organization_id", "customer_tenant_id", "id");

-- Effective authority state. `source_revision` and the pointer are exactly what
-- a row-updating invalidator would have committed for the same statements.
-- Fail-closed by construction: a pending append can only clear a pointer, never
-- produce one, and an unknown scope yields no row at all.
CREATE VIEW "tenant_health_source_authority_state" AS
SELECT authority.organization_id,
       authority.customer_tenant_id,
       authority.incarnation,
       authority.live,
       authority.source_revision + pending.appended AS source_revision,
       CASE WHEN pending.appended = 0 THEN authority.current_snapshot_id ELSE NULL END
         AS current_snapshot_id,
       CASE WHEN pending.appended = 0 THEN authority.current_observation_sequence ELSE 0 END
         AS current_observation_sequence,
       authority.source_revision AS committed_source_revision,
       pending.appended AS pending_invalidations,
       pending.highest_pending_id
  FROM public.tenant_health_source_authorities AS authority
  CROSS JOIN LATERAL (
    SELECT count(*)::bigint AS appended, max(invalidation.id) AS highest_pending_id
      FROM public.tenant_health_source_invalidations AS invalidation
     WHERE invalidation.organization_id = authority.organization_id
       AND invalidation.customer_tenant_id = authority.customer_tenant_id
  ) AS pending;

ALTER TABLE "tenant_health_source_invalidations" ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON "tenant_health_source_invalidations" FROM PUBLIC;
REVOKE ALL ON SEQUENCE "tenant_health_source_invalidations_id_seq" FROM PUBLIC;
REVOKE ALL ON "tenant_health_source_authority_state" FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON "tenant_health_source_invalidations" FROM anon;
    REVOKE ALL ON SEQUENCE "tenant_health_source_invalidations_id_seq" FROM anon;
    REVOKE ALL ON "tenant_health_source_authority_state" FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON "tenant_health_source_invalidations" FROM authenticated;
    REVOKE ALL ON SEQUENCE "tenant_health_source_invalidations_id_seq" FROM authenticated;
    REVOKE ALL ON "tenant_health_source_authority_state" FROM authenticated;
  END IF;
END $$;

-- WHAT THE DROPPED CASCADE USED TO DO, done without a lock a source writer can
-- collide with. Organization deletion is the only path that removed this
-- table's rows by cascade, and it runs in the deleting transaction either way;
-- the difference is that an append no longer has to touch the parent row to be
-- allowed.
--
-- AND IT KEEPS THE ONE LOCK ORDER the publisher and the tenant lifecycle use:
-- the authority before its pending rows. The authority's own organization
-- foreign key cascades through an AFTER ROW constraint trigger, and every
-- AFTER ROW trigger of a statement fires before its AFTER STATEMENT triggers,
-- so by the time this runs the affected authority rows have already been taken
-- by that cascade. A publisher holding one of them therefore blocks the
-- cascade, not this drain, and the two paths can only queue.
--
-- WITH ITS OWNER'S RIGHTS, AND ONLY FOR THIS CLEANUP. The cascade it replaces
-- ran as the referencing table's owner, as every foreign key action does, so
-- deleting an organization never needed the deleting role to hold a right on
-- this table. Run as the invoker, the discard made it need one: a role allowed
-- to delete an organization but not to touch this log was refused every
-- non-empty deletion, a never-tenanted organization's included. So this one
-- function runs as its owner, and what that lets a caller do is what the
-- cascade did, nothing more:
--   - it is a trigger function, which PostgreSQL refuses to call directly, and
--     EXECUTE on it is revoked below from PUBLIC and from the provider-facing
--     roles, so it is no callable predicate, count or oracle, and returns
--     nothing;
--   - it removes only the rows whose organization is in the statement's
--     transition table: organizations the caller's own authorized DELETE has
--     just removed;
--   - its one statement is static and schema-qualified, the path is pinned to
--     pg_catalog with pg_temp searched last, and it grants no role anything.
-- The statement and its lock order are unchanged. It is NOT a tenant
-- lifecycle path. PostgreSQL runs a foreign key action's own query as the
-- referencing table's owner, but defers the AFTER triggers that query fires
-- to the end of the outer statement, under the caller's identity. So the
-- tenant tombstone and every source invalidator a cascade fires still run as
-- the deleting role. Each leaves out a scope whose organization the statement
-- deleted, by reading `organizations` itself; a row whose organization
-- survives still needs a role that may retire or invalidate tenant state.
CREATE FUNCTION public.tenant_health_discard_on_organization_delete()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET row_security = off
AS $$
BEGIN
  -- NOTHING DELETED, NOTHING PLANNED. A zero-row DELETE still fires this
  -- statement trigger, with an empty transition table, and returns before the
  -- log is named. A DELETE that removed any organization retires its pending
  -- appends below: only the log can say whether there are any -- having no
  -- tenant today does not -- and the cascade this replaces removed them the
  -- same way.
  IF NOT EXISTS (SELECT 1 FROM organization_deleted_rows) THEN
    RETURN NULL;
  END IF;
  DELETE FROM public.tenant_health_source_invalidations AS invalidation
   USING (SELECT DISTINCT id FROM organization_deleted_rows) AS deleted
   WHERE invalidation.organization_id = deleted.id;
  RETURN NULL;
END;
$$;

CREATE TRIGGER tenant_health_discard_organization_invalidations
AFTER DELETE ON public.organizations
REFERENCING OLD TABLE AS organization_deleted_rows
FOR EACH STATEMENT EXECUTE FUNCTION public.tenant_health_discard_on_organization_delete();

REVOKE ALL ON FUNCTION public.tenant_health_discard_on_organization_delete() FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION public.tenant_health_discard_on_organization_delete() FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON FUNCTION public.tenant_health_discard_on_organization_delete() FROM authenticated;
  END IF;
END $$;

-- TRUNCATE on the log would silently restore a stale pointer for every pending
-- scope at once. Refuse it exactly as the other protocol tables do.
CREATE TRIGGER tenant_health_refuse_truncate
BEFORE TRUNCATE ON public.tenant_health_source_invalidations
FOR EACH STATEMENT EXECUTE FUNCTION public.tenant_health_refuse_truncate();
ALTER TABLE public.tenant_health_source_invalidations
  ENABLE ALWAYS TRIGGER tenant_health_refuse_truncate;

-- The publisher's entry point: lock the scope's authority, then fold its
-- pending appends into the row.
--
-- WHY THIS IS A FUNCTION AND NOT TWO STATEMENTS IN THE CALLER. Both this table
-- and the authority table have ROW LEVEL SECURITY enabled with no policies, so
-- a caller that is subject to RLS sees neither. A plain `DELETE` issued by such
-- a caller would remove ZERO rows and report success, and the publisher would
-- then fold nothing, find its captured revision unchanged, and publish a
-- pointer over sources it never accounted for. That is the exact failure the
-- authority exists to prevent, arriving silently.
--
-- `row_security = off` REJECTS RLS-dependent access rather than bypassing it,
-- which is the same choice 20261114233000 made for the source writers. An
-- RLS-subject publisher therefore gets an error, and `found = false` can only
-- mean the scope genuinely has no authority row.
--
-- A DEAD authority is reported, never folded. Its appends were discarded by the
-- tombstone, and folding a late one would advance a revision no reader can use.
CREATE FUNCTION public.tenant_health_begin_publication(
  p_organization_id uuid, p_customer_tenant_id uuid)
RETURNS TABLE (authority_found boolean, authority_incarnation uuid,
               authority_source_revision bigint, authority_live boolean,
               authority_observation_sequence bigint, folded_appends bigint)
LANGUAGE plpgsql
SET search_path = pg_catalog
SET row_security = off
AS $$
DECLARE
  locked public.tenant_health_source_authorities;
  selected bigint := 0;
  updated bigint := 0;
  discarded bigint := 0;
BEGIN
  -- EVERY output name is prefixed, and every row count comes from
  -- GET DIAGNOSTICS rather than from the special FOUND variable. `RETURNS
  -- TABLE` declares each output as a plpgsql variable, so an output named
  -- `found` would SHADOW the status variable: `IF NOT FOUND` would then test an
  -- uninitialised NULL, yield NULL, take neither branch, and let a missing
  -- authority fall through to the fold. ROW_COUNT cannot be shadowed.
  SELECT * INTO locked FROM public.tenant_health_source_authorities AS authority
   WHERE authority.organization_id = p_organization_id
     AND authority.customer_tenant_id = p_customer_tenant_id
   FOR UPDATE;
  GET DIAGNOSTICS selected = ROW_COUNT;
  IF selected = 0 THEN
    RETURN QUERY SELECT false, NULL::uuid, NULL::bigint, false, 0::bigint, 0::bigint;
    RETURN;
  END IF;
  IF NOT locked.live THEN
    -- Reported, never folded. A tombstone already discarded this scope's
    -- appends, and folding a late one would advance a revision no reader can
    -- use.
    RETURN QUERY SELECT true, locked.incarnation, locked.source_revision, false,
      locked.current_observation_sequence, 0::bigint;
    RETURN;
  END IF;
  -- An append committed by a source transaction after this statement stays
  -- pending, which is exactly right: it invalidates the pointer the publisher
  -- is about to set. An append from a transaction that has not committed is
  -- invisible and therefore also survives. Overflow fails the transaction.
  DELETE FROM public.tenant_health_source_invalidations
   WHERE organization_id = p_organization_id
     AND customer_tenant_id = p_customer_tenant_id;
  GET DIAGNOSTICS discarded = ROW_COUNT;
  UPDATE public.tenant_health_source_authorities AS authority
     SET source_revision = authority.source_revision + discarded
   WHERE authority.organization_id = p_organization_id
     AND authority.customer_tenant_id = p_customer_tenant_id
  RETURNING authority.incarnation, authority.source_revision, authority.live,
            authority.current_observation_sequence
    INTO locked.incarnation, locked.source_revision, locked.live,
         locked.current_observation_sequence;
  GET DIAGNOSTICS updated = ROW_COUNT;
  IF updated <> 1 THEN
    RAISE EXCEPTION 'TENANT_HEALTH_AUTHORITY_FOLD_FAILED' USING ERRCODE = '55000';
  END IF;
  RETURN QUERY SELECT true, locked.incarnation, locked.source_revision, locked.live,
    locked.current_observation_sequence, discarded;
END;
$$;

-- The pointer write, for the same reason: a silently filtered UPDATE would
-- leave the authority unpointed while the publisher reported success.
CREATE FUNCTION public.tenant_health_publish_pointer(
  p_organization_id uuid, p_customer_tenant_id uuid,
  p_snapshot_id uuid, p_observation_sequence bigint)
RETURNS boolean
LANGUAGE plpgsql
SET search_path = pg_catalog
SET row_security = off
AS $$
DECLARE
  updated bigint := 0;
BEGIN
  UPDATE public.tenant_health_source_authorities AS authority
     SET current_snapshot_id = p_snapshot_id,
         current_observation_sequence = p_observation_sequence
   WHERE authority.organization_id = p_organization_id
     AND authority.customer_tenant_id = p_customer_tenant_id
     AND authority.live;
  GET DIAGNOSTICS updated = ROW_COUNT;
  IF updated <> 1 THEN
    RAISE EXCEPTION 'TENANT_HEALTH_POINTER_WRITE_REFUSED' USING ERRCODE = '55000';
  END IF;
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.tenant_health_begin_publication(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.tenant_health_publish_pointer(uuid, uuid, uuid, bigint) FROM PUBLIC;
DO $$
DECLARE
  guarded text[] := ARRAY[
    'public.tenant_health_begin_publication(uuid, uuid)',
    'public.tenant_health_publish_pointer(uuid, uuid, uuid, bigint)'];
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
    ['table', 'public.tenant_health_source_invalidations'],
    ['sequence', 'public.tenant_health_source_invalidations_id_seq'],
    ['view', 'public.tenant_health_source_authority_state'],
    ['function', 'public.tenant_health_discard_on_organization_delete()'],
    ['function', 'public.tenant_health_begin_publication(uuid, uuid)'],
    ['function', 'public.tenant_health_publish_pointer(uuid, uuid, uuid, bigint)']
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
