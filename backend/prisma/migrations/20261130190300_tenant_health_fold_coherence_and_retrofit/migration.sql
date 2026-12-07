-- HAW-70 consolidated correction of the 30 November closure.
--
-- Three things, all of them corrections to migrations 20261130190000-190200
-- rather than new capability. They are added here instead of edited in place so
-- the record of what was wrong survives review.
--
-- 1. THE FOLD RETAINED A FOREIGN-KEY-INCOMPATIBLE POINTER.
--    `tenant_health_begin_publication` advanced `source_revision` by the number
--    of appends it consumed but left `current_snapshot_id` and
--    `current_observation_sequence` alone. The exact-pointer foreign key
--    (20261109150300) INCLUDES `source_revision` and is DEFERRABLE INITIALLY
--    DEFERRED, so a publisher that folded against an existing pointer at
--    revision R left the row referencing an R snapshot at revision R+1 and the
--    whole transaction -- fold AND history row -- rolled back at COMMIT.
--
--    WHICH PUBLICATIONS ACTUALLY FAILED, stated precisely. An earlier version of
--    this comment claimed every later publication failed. That was too broad: a
--    publication that REPLACES the pointer writes a new snapshot and a matching
--    `current_observation_sequence`, so its tuple is consistent again by COMMIT
--    and the deferred constraint is satisfied. The failing shape is a consuming
--    fold followed by an exit that does NOT repoint -- a recorded refusal, or a
--    deduplicated non-current evaluation -- after a prior pointer existed. That
--    needs a capture which has gone stale, from concurrency or from a capture
--    taken after the inputs were read, so it is a racy path rather than the
--    ordinary one. It still rolls back the fold AND the history row, and
--    `persistTenantHealthSnapshot` catches the error, so the only symptom was a
--    warning line.
--
--    The existing cases missed it because their fixtures start unpointed, their
--    old-writer case repoints immediately, and the fixture helper clears pending
--    rows by hand before pointing.
--
--    The fold now clears the pointer exactly when it consumes at least one
--    append, and preserves a valid pointer when it consumes none. That makes
--    the ROW agree with what `tenant_health_source_authority_state` already
--    reported, which is what the view was modelling all along.
--
-- 2. THE THREE INTEGRATED INVALIDATORS ARE RETROFITTED ONTO THE LOG.
--    The earlier closure deliberately left them updating the authority row and
--    recorded their multi-statement direct-DML cycle as a residual limitation.
--    That limitation is the owner-approved whole-writer requirement and is not
--    the author's to retain, so it is closed here: all eight participating
--    sources now append and NONE takes the authority row lock. The cycle class
--    the modeled license case demonstrates no longer has a participant.
--
--    The observable contract is unchanged, which is what makes this safe. The
--    folding view reports `source_revision + pending` and clears the pointer
--    while anything is pending, so a source statement still advances the
--    effective revision by exactly one and still clears current health, in its
--    own transaction, exactly as the row-updating bodies committed it.
--
-- 3. OVERFLOW STILL FAILS THE SOURCE TRANSACTION.
--    The row-updating bodies raised 22003 at the source when `source_revision`
--    was at `bigint` maximum. An append cannot discover that by overflowing,
--    which would have moved overflow to the fold and to every read of the view.
--    A single statement-level guard on the log now refuses an append that would
--    make the fold unrepresentable, so the detection point does not move and
--    the existing overflow controls keep meaning what they say.
--
-- STILL INACTIVE at the database level: no reader is activated by this
-- migration.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '15s';

-- ---------------------------------------------------------------------------
-- 1. The fold clears the pointer when, and only when, it consumes appends.
-- ---------------------------------------------------------------------------
--
-- `authority_snapshot_id` is added to the result because the publisher's dedupe
-- predecessor must be the snapshot the authority CURRENTLY points at. Selecting
-- any tagged row of the incarnation let an older row suppress the first valid
-- observation of a NEWER revision, leaving a scope permanently unpointed.
DROP FUNCTION public.tenant_health_begin_publication(uuid, uuid);
CREATE FUNCTION public.tenant_health_begin_publication(
  p_organization_id uuid, p_customer_tenant_id uuid)
RETURNS TABLE (authority_found boolean, authority_incarnation uuid,
               authority_source_revision bigint, authority_live boolean,
               authority_observation_sequence bigint, authority_snapshot_id uuid,
               folded_appends bigint)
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
    RETURN QUERY SELECT false, NULL::uuid, NULL::bigint, false, 0::bigint, NULL::uuid, 0::bigint;
    RETURN;
  END IF;
  IF NOT locked.live THEN
    -- Reported, never folded. A tombstone already discarded this scope's
    -- appends, and folding a late one would advance a revision no reader can
    -- use. A dead authority also cannot hold a pointer: the dead_pointer_null
    -- check forbids it.
    RETURN QUERY SELECT true, locked.incarnation, locked.source_revision, false,
      locked.current_observation_sequence, locked.current_snapshot_id, 0::bigint;
    RETURN;
  END IF;
  -- An append committed by a source transaction after this statement stays
  -- pending, which is exactly right: it invalidates the pointer the publisher
  -- is about to set. An append from a transaction that has not committed is
  -- invisible and therefore also survives.
  DELETE FROM public.tenant_health_source_invalidations
   WHERE organization_id = p_organization_id
     AND customer_tenant_id = p_customer_tenant_id;
  GET DIAGNOSTICS discarded = ROW_COUNT;
  UPDATE public.tenant_health_source_authorities AS authority
     SET source_revision = authority.source_revision + discarded,
         -- THE CORRECTION. Advancing the revision while keeping a pointer that
         -- references the previous revision violates the deferred exact-pointer
         -- foreign key at COMMIT and rolls the whole transaction back. Consuming
         -- nothing must leave a valid pointer standing, because an unchanged
         -- revision is still current.
         current_snapshot_id = CASE WHEN discarded > 0 THEN NULL
                                    ELSE authority.current_snapshot_id END,
         current_observation_sequence = CASE WHEN discarded > 0 THEN 0
                                             ELSE authority.current_observation_sequence END
   WHERE authority.organization_id = p_organization_id
     AND authority.customer_tenant_id = p_customer_tenant_id
  RETURNING authority.incarnation, authority.source_revision, authority.live,
            authority.current_observation_sequence, authority.current_snapshot_id
    INTO locked.incarnation, locked.source_revision, locked.live,
         locked.current_observation_sequence, locked.current_snapshot_id;
  GET DIAGNOSTICS updated = ROW_COUNT;
  IF updated <> 1 THEN
    RAISE EXCEPTION 'TENANT_HEALTH_AUTHORITY_FOLD_FAILED' USING ERRCODE = '55000';
  END IF;
  RETURN QUERY SELECT true, locked.incarnation, locked.source_revision, locked.live,
    locked.current_observation_sequence, locked.current_snapshot_id, discarded;
END;
$$;

REVOKE ALL ON FUNCTION public.tenant_health_begin_publication(uuid, uuid) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION public.tenant_health_begin_publication(uuid, uuid) FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON FUNCTION public.tenant_health_begin_publication(uuid, uuid) FROM authenticated;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 3. Overflow keeps failing at the SOURCE, not at the fold or at every read.
-- ---------------------------------------------------------------------------
--
-- One statement-level guard on the log covers every append, whichever
-- invalidator produced it, so the detection point cannot drift per source.
CREATE FUNCTION public.tenant_health_assert_fold_headroom()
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
     WHERE authority.source_revision > 9223372036854775807::bigint - (
       SELECT count(*) FROM public.tenant_health_source_invalidations AS pending
        WHERE pending.organization_id = appended.organization_id
          AND pending.customer_tenant_id = appended.customer_tenant_id)
  ) THEN
    RAISE EXCEPTION 'TENANT_HEALTH_SOURCE_REVISION_OVERFLOW' USING ERRCODE = '22003';
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER tenant_health_assert_fold_headroom
AFTER INSERT ON public.tenant_health_source_invalidations
REFERENCING NEW TABLE AS appended_rows
FOR EACH STATEMENT EXECUTE FUNCTION public.tenant_health_assert_fold_headroom();

REVOKE ALL ON FUNCTION public.tenant_health_assert_fold_headroom() FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION public.tenant_health_assert_fold_headroom() FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON FUNCTION public.tenant_health_assert_fold_headroom() FROM authenticated;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 2. The three integrated invalidators append. No source takes the authority
--    row lock any more, so the multi-statement direct-DML cycle has no
--    participant left.
-- ---------------------------------------------------------------------------
--
-- WHY EVERY BRANCH COLLECTS THE CHANGED SCOPES FIRST AND ONLY THEN APPENDS.
--
-- `row_security = off` is refused during REWRITE, before a single row is
-- examined, so merely ISSUING a statement that reads the append log or the
-- authority is enough to refuse an RLS-subject writer. An invalidator that
-- always issued its INSERT therefore refused writes it had nothing to say
-- about: the registered physical run measured an excluded resource's no-op
-- update -- a resource saved health never reads -- failing with 42501 from
-- inside the private append path, which is an unrelated-write regression and
-- not fail-closed proof. A zero-row statement had the same shape.
--
-- Collecting the changed scopes from the TRANSITION TABLES alone touches
-- neither protocol relation, so a statement with no relevant changed scope
-- pair returns having read nothing private. A statement that does have one
-- still reaches the same single INSERT, under the same authority filter and
-- the same headroom guard, so refusal for RELEVANT rows is unchanged.
--
-- Each replacement restates `search_path` AND `row_security`: CREATE OR REPLACE
-- discards a function's existing SET clauses, and omitting row_security would
-- silently revert the writer row-security guard installed by 20261114233000.
-- The appended scope sets are exactly the sets the previous bodies updated,
-- including the audit path's no-op-conservative UPDATE, both ends of a
-- scope-changing correction, and the AUTH_REGISTRATIONS/RISKY_USERS filter.
CREATE OR REPLACE FUNCTION public.tenant_health_invalidate_on_audit_change()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
SET row_security = off
AS $$
DECLARE
  changed_orgs uuid[];
  changed_tenants uuid[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT array_agg(changed.organization_id), array_agg(changed.customer_tenant_id)
      INTO changed_orgs, changed_tenants
      FROM (SELECT DISTINCT organization_id, customer_tenant_id FROM audit_new_rows) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
    IF NOT EXISTS (SELECT 1 FROM audit_old_rows) THEN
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
              FROM audit_old_rows AS deleted
             WHERE EXISTS (SELECT 1 FROM public.organizations AS parent WHERE parent.id = deleted.organization_id)) AS changed;
  ELSIF TG_OP = 'UPDATE' THEN
    -- A scope-changing correction must invalidate both source and destination.
    -- No-op updates conservatively invalidate; they cannot retain stale health.
    SELECT array_agg(changed.organization_id), array_agg(changed.customer_tenant_id)
      INTO changed_orgs, changed_tenants
      FROM (SELECT organization_id, customer_tenant_id FROM audit_old_rows
            UNION
            SELECT organization_id, customer_tenant_id FROM audit_new_rows) AS changed;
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

CREATE OR REPLACE FUNCTION public.tenant_health_invalidate_on_sync_state_change()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
SET row_security = off
AS $$
DECLARE
  changed_orgs uuid[];
  changed_tenants uuid[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT array_agg(changed.organization_id), array_agg(changed.customer_tenant_id)
      INTO changed_orgs, changed_tenants
      FROM (SELECT DISTINCT organization_id, customer_tenant_id FROM sync_state_new_rows) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
    IF NOT EXISTS (SELECT 1 FROM sync_state_old_rows) THEN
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
              FROM sync_state_old_rows AS deleted
             WHERE EXISTS (SELECT 1 FROM public.organizations AS parent WHERE parent.id = deleted.organization_id)) AS changed;
  ELSIF TG_OP = 'UPDATE' THEN
    SELECT array_agg(changed.organization_id), array_agg(changed.customer_tenant_id)
      INTO changed_orgs, changed_tenants
      FROM (SELECT organization_id, customer_tenant_id FROM sync_state_old_rows
            UNION
            SELECT organization_id, customer_tenant_id FROM sync_state_new_rows) AS changed;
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

CREATE OR REPLACE FUNCTION public.tenant_health_invalidate_on_input_snapshot_change()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
SET row_security = off
AS $$
DECLARE
  changed_orgs uuid[];
  changed_tenants uuid[];
BEGIN
  -- The AUTH_REGISTRATIONS/RISKY_USERS filter is the measured saved-health
  -- input set and is reproduced exactly: SECURE_SCORES, CONDITIONAL_ACCESS and
  -- SECURITY_DEFAULTS change neighbouring evidence, not the saved projection.
  -- The filter is applied HERE, over the transition tables, so an excluded
  -- resource's write never reaches the append log or the authority at all.
  IF TG_OP = 'INSERT' THEN
    SELECT array_agg(changed.organization_id), array_agg(changed.customer_tenant_id)
      INTO changed_orgs, changed_tenants
      FROM (SELECT DISTINCT organization_id, customer_tenant_id
              FROM health_input_snapshot_new_rows
             WHERE resource_type IN ('AUTH_REGISTRATIONS', 'RISKY_USERS')) AS changed;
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
    SELECT array_agg(changed.organization_id), array_agg(changed.customer_tenant_id)
      INTO changed_orgs, changed_tenants
      FROM (SELECT DISTINCT deleted.organization_id, deleted.customer_tenant_id
              FROM health_input_snapshot_old_rows AS deleted
             WHERE deleted.resource_type IN ('AUTH_REGISTRATIONS', 'RISKY_USERS')
               AND EXISTS (SELECT 1 FROM public.organizations AS parent WHERE parent.id = deleted.organization_id)) AS changed;
  ELSIF TG_OP = 'UPDATE' THEN
    SELECT array_agg(changed.organization_id), array_agg(changed.customer_tenant_id)
      INTO changed_orgs, changed_tenants
      FROM (SELECT organization_id, customer_tenant_id FROM health_input_snapshot_old_rows
             WHERE resource_type IN ('AUTH_REGISTRATIONS', 'RISKY_USERS')
            UNION
            SELECT organization_id, customer_tenant_id FROM health_input_snapshot_new_rows
             WHERE resource_type IN ('AUTH_REGISTRATIONS', 'RISKY_USERS')) AS changed;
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
    ['function', 'public.tenant_health_begin_publication(uuid, uuid)'],
    ['function', 'public.tenant_health_assert_fold_headroom()']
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
