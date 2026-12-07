/**
 * HAW-70 staged-upgrade witness: the fixed legacy fixture and the verification
 * expectations the driver checks against a real database.
 *
 * UNUSED BY DESIGN so far. No application module, workflow or package command
 * imports this, and importing it performs no work: every export is either a
 * pure function or a frozen constant. It opens no connection, spawns nothing
 * and reads no environment.
 *
 * Everything here is DESCRIPTIVE DATA AND PURE ASSERTION. The SQL strings are
 * derived from the committed baseline DDL and the fourteen pending migrations;
 * they are executed only by the driver's fixed adapter against the registered
 * disposable service, never by this module.
 */

/* ============================== fixture shape ============================== */

/**
 * Two organizations, three tenants. The first organization holds TWO SIBLING
 * tenants so that one can be mutated-checked against the other; the second
 * holds an independent tenant so cross-organization scope is exercised.
 *
 * `withSnapshots` has three legacy health snapshots at distinct timestamps,
 * model versions, statuses and payloads. `withoutSnapshots` has NONE: the
 * backfill must still produce an authority row for it, which an
 * empty-database upgrade could never demonstrate. `otherOrganization` proves
 * the backfill is not scoped to a single organization.
 */
export interface Haw70FixtureIdentifiers {
  readonly organizations: { readonly primary: string; readonly secondary: string }
  readonly tenants: {
    readonly withSnapshots: string
    readonly sibling: string
    readonly otherOrganization: string
  }
  readonly microsoftTenants: {
    readonly withSnapshots: string
    readonly sibling: string
    readonly otherOrganization: string
  }
  readonly snapshots: readonly [string, string, string]
  readonly syncState: string
}

export interface Haw70FixtureStatement {
  readonly name: string
  readonly sql: string
  readonly parameters: readonly unknown[]
}

/** Deterministic, so the saved before-state is comparable byte for byte. */
const SNAPSHOT_ROWS = Object.freeze([
  Object.freeze({ at: '2026-10-01T00:00:00.000Z', model: 3, status: 'HEALTHY',
    payload: '{"haw70Fixture":true,"ordinal":1,"detail":{"collectors":["USERS"],"nested":[1,2,3]}}' }),
  Object.freeze({ at: '2026-10-02T12:30:00.000Z', model: 3, status: 'DEGRADED',
    payload: '{"haw70Fixture":true,"ordinal":2,"detail":{"collectors":["USERS"],"nested":[]}}' }),
  Object.freeze({ at: '2026-10-03T23:59:59.000Z', model: 4, status: 'UNKNOWN',
    payload: '{"haw70Fixture":true,"ordinal":3,"detail":null}' }),
])

/**
 * BASELINE-COMPATIBLE SQL ONLY. At baseline the snapshot table has no
 * `source_incarnation`, `source_revision` or `observation_sequence` columns and
 * there is no authority table, so none is referenced. Columns are named
 * explicitly rather than relying on positional defaults.
 */
export function buildHaw70LegacyFixture(
  identifiers: Haw70FixtureIdentifiers): readonly Haw70FixtureStatement[] {
  const { organizations, tenants, microsoftTenants, snapshots, syncState } = identifiers
  const statements: Haw70FixtureStatement[] = [
    { name: 'organizations',
      sql: `INSERT INTO "organizations" ("id", "name", "slug", "status", "updated_at")
            VALUES ($1, $2, $3, 'ACTIVE', now()), ($4, $5, $6, 'ACTIVE', now())`,
      parameters: [organizations.primary, 'HAW-70 fixture primary', `haw70-fixture-primary-${organizations.primary.slice(0, 8)}`,
        organizations.secondary, 'HAW-70 fixture secondary', `haw70-fixture-secondary-${organizations.secondary.slice(0, 8)}`] },
    { name: 'customer_tenants',
      sql: `INSERT INTO "customer_tenants"
              ("id", "organization_id", "microsoft_tenant_id", "display_name", "status", "updated_at")
            VALUES ($1, $2, $3, $4, 'ACTIVE', now()),
                   ($5, $6, $7, $8, 'ACTIVE', now()),
                   ($9, $10, $11, $12, 'ACTIVE', now())`,
      parameters: [
        tenants.withSnapshots, organizations.primary, microsoftTenants.withSnapshots, 'HAW-70 fixture with snapshots',
        tenants.sibling, organizations.primary, microsoftTenants.sibling, 'HAW-70 fixture sibling',
        tenants.otherOrganization, organizations.secondary, microsoftTenants.otherOrganization, 'HAW-70 fixture other organization'] },
    { name: 'tenant_health_snapshots',
      sql: `INSERT INTO "tenant_health_snapshots"
              ("id", "organization_id", "customer_tenant_id", "health_model_version",
               "overall_status", "payload", "evaluated_at")
            VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::timestamptz),
                   ($8, $9, $10, $11, $12, $13::jsonb, $14::timestamptz),
                   ($15, $16, $17, $18, $19, $20::jsonb, $21::timestamptz)`,
      parameters: SNAPSHOT_ROWS.flatMap((row, index) => [
        snapshots[index], organizations.primary, tenants.withSnapshots,
        row.model, row.status, row.payload, row.at]) },
    // An unchanged SOURCE row in a different table, scoped to the sibling
    // tenant. The upgrade must leave it untouched; a later pending migration
    // adds a trigger that reacts to changes here, which is why cleanup
    // ordering is inventoried rather than assumed.
    { name: 'sync_states',
      sql: `INSERT INTO "sync_states"
              ("id", "organization_id", "customer_tenant_id", "resource_type",
               "status", "consecutive_failures", "updated_at")
            VALUES ($1, $2, $3, 'USERS', 'IDLE', 0, now())`,
      parameters: [syncState, organizations.primary, tenants.sibling] },
  ]
  return Object.freeze(statements.map(statement => Object.freeze(statement)))
}

/* ============================ verification queries ============================ */

/** Fixed, parameterized read-only SQL. No interpolation of caller values. */
export const HAW70_WITNESS_QUERIES = Object.freeze({
  /** Refuse a target that already holds application state. */
  targetEmptiness: `SELECT
      (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r','v','m','S')) AS public_objects,
      to_regclass('_prisma_migrations') IS NOT NULL AS history_present`,
  serverIdentity: `SELECT current_database() AS database, current_user AS "user",
      inet_server_port() AS port, current_setting('server_version_num') AS version_num,
      current_setting('TimeZone') AS time_zone`,
  /**
   * THE COMPLETE CANONICAL ROW. The earlier projection selected only name,
   * checksum, two derived booleans and the step count, so changing a baseline
   * row's `id`, `started_at`, `finished_at` or `logs` while preserving those
   * five passed both the retention and the no-op comparison. Retention cannot
   * be observed in fields that were never selected.
   *
   * Timestamps are rendered as text at full precision, because a client-side
   * Date would silently truncate `timestamptz(3)`/`(6)` microseconds and make
   * a changed timestamp indistinguishable from an unchanged one.
   */
  history: `SELECT "id", "migration_name", "checksum",
      "started_at"::text AS started_at,
      "finished_at"::text AS finished_at,
      "rolled_back_at"::text AS rolled_back_at,
      "applied_steps_count" AS steps,
      "logs",
      "finished_at" IS NOT NULL AS finished, "rolled_back_at" IS NOT NULL AS rolled_back
    FROM "_prisma_migrations" ORDER BY "migration_name"`,
  fixtureSnapshots: `SELECT "id", "organization_id", "customer_tenant_id", "health_model_version",
      "overall_status", "payload"::text AS payload, "evaluated_at"::text AS evaluated_at
    FROM "tenant_health_snapshots" WHERE "customer_tenant_id" = ANY($1::uuid[])
    ORDER BY "evaluated_at"`,
  /** Only valid after the candidate set: the tag columns do not exist at baseline. */
  snapshotTags: `SELECT "id", "source_incarnation", "source_revision", "observation_sequence"
    FROM "tenant_health_snapshots" WHERE "customer_tenant_id" = ANY($1::uuid[]) ORDER BY "id"`,
  fixtureTenants: `SELECT "id", "organization_id", "microsoft_tenant_id", "display_name",
      "status"::text AS status FROM "customer_tenants" WHERE "id" = ANY($1::uuid[]) ORDER BY "id"`,
  fixtureSyncStates: `SELECT "id", "organization_id", "customer_tenant_id", "resource_type"::text AS resource_type,
      "status"::text AS status, "consecutive_failures", "delta_link"
    FROM "sync_states" WHERE "id" = ANY($1::uuid[]) ORDER BY "id"`,
  authorities: `SELECT "organization_id", "customer_tenant_id", "incarnation", "source_revision"::text AS source_revision,
      "live", "current_snapshot_id", "current_observation_sequence"::text AS current_observation_sequence
    FROM "tenant_health_source_authorities" WHERE "customer_tenant_id" = ANY($1::uuid[])
    ORDER BY "customer_tenant_id"`,
  /**
   * THE EFFECTIVE AUTHORITY STATE, which is what the candidate's own readers
   * use. Only valid after the candidate set, because the view arrives with
   * 20261130190000.
   *
   * It carries BOTH halves deliberately: the folded `source_revision` and
   * pointer that a reader sees, and the `committed_source_revision` /
   * `pending_invalidations` pair that says whether a source statement moved the
   * authority row or appended. After 20261130190300 the participating writers
   * append, so a witness that reads only the row cannot see an invalidation at
   * all, and one that reads only the fold cannot tell which mechanism produced
   * it.
   */
  authorityState: `SELECT "organization_id", "customer_tenant_id", "incarnation",
      "source_revision"::text AS source_revision, "live", "current_snapshot_id",
      "current_observation_sequence"::text AS current_observation_sequence,
      "committed_source_revision"::text AS committed_source_revision,
      "pending_invalidations"::text AS pending_invalidations
    FROM "tenant_health_source_authority_state" WHERE "customer_tenant_id" = ANY($1::uuid[])
    ORDER BY "customer_tenant_id"`,
  /** Key COLUMNS bound, not merely the flags: a unique index over the wrong
   * columns is still unique, valid and ready. */
  exactIndex: `SELECT i."indisunique", i."indisvalid", i."indisready",
      pg_get_indexdef(i.indexrelid) AS definition,
      (SELECT string_agg(a.attname, ',' ORDER BY k.ord)
         FROM unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord)
         JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
      ) AS key_columns
    FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
    WHERE c.oid = 'tenant_health_snapshots_exact_source_key'::regclass`,
  /**
   * ORDERED KEY COLUMNS FROM THE CATALOG, not parsed out of a definition
   * string. `conkey`/`confkey` are the authoritative column order, so a
   * foreign key over the right columns in the wrong ORDER, or pointing at the
   * wrong referenced relation, is detectable. `definition` is kept as well,
   * because a validated CHECK with the right name can still check something
   * else entirely -- a positivity constraint rewritten as `< 0` contains the
   * same column name.
   */
  constraints: `SELECT c."conname", c."contype"::text AS contype, c."convalidated",
      c."condeferrable", c."condeferred",
      c."confupdtype"::text AS confupdtype, c."confdeltype"::text AS confdeltype,
      pg_get_constraintdef(c.oid) AS definition,
      cr."relname" AS relation,
      fr."relname" AS referenced_relation,
      (SELECT string_agg(a."attname", ',' ORDER BY k.ord)
         FROM unnest(c."conkey") WITH ORDINALITY AS k(attnum, ord)
         JOIN pg_attribute a ON a.attrelid = c."conrelid" AND a."attnum" = k.attnum
      ) AS local_columns,
      (SELECT string_agg(a."attname", ',' ORDER BY k.ord)
         FROM unnest(c."confkey") WITH ORDINALITY AS k(attnum, ord)
         JOIN pg_attribute a ON a.attrelid = c."confrelid" AND a."attnum" = k.attnum
      ) AS referenced_columns
    FROM pg_constraint c
    JOIN pg_class cr ON cr.oid = c."conrelid"
    LEFT JOIN pg_class fr ON fr.oid = c."confrelid"
    WHERE c."conrelid" IN ('tenant_health_snapshots'::regclass,
                           'tenant_health_source_authorities'::regclass)
    ORDER BY cr."relname", c."conname"`,
  /**
   * EFFECTIVE privileges, not the ACL's nullity.
   *
   * A null `relacl` does NOT mean "no privileges": it means no explicit grants
   * were ever recorded, and PostgreSQL then applies the owner's built-in
   * defaults. Reading `relacl IS NULL` as "PUBLIC holds nothing" is the
   * mistaken rule this query replaces. `has_table_privilege('public', ...)`
   * answers the question actually being asked.
   */
  authorityRelation: `SELECT c."relrowsecurity", c."relforcerowsecurity",
      coalesce(array_length(c."relacl", 1), 0) AS acl_entries
    FROM pg_class c WHERE c.oid = 'tenant_health_source_authorities'::regclass`,
  /**
   * EVERY privilege the committed REVOKE clauses name, for the table AND the
   * sequence, and for the conditional roles as well as PUBLIC.
   *
   * `20261109150300` revokes ALL on both objects from PUBLIC, and from `anon`
   * and `authenticated` when those roles exist. Checking four table
   * privileges for PUBLIC alone left TRUNCATE/REFERENCES/TRIGGER, the whole
   * sequence, and both conditional roles unobserved.
   *
   * A role that does not exist is REPORTED AS ABSENT, not created: the
   * `pg_roles` lookup decides, and `has_*_privilege` is only evaluated for a
   * role that is present. This query is read-only.
   */
  privileges: `WITH roles AS (
      SELECT 'public'::text AS role_name, true AS present
      UNION ALL SELECT 'anon', EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon')
      UNION ALL SELECT 'authenticated', EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated')
    ), table_privileges AS (
      SELECT unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'])
        AS privilege
    ), sequence_privileges AS (
      SELECT unnest(ARRAY['USAGE','SELECT','UPDATE']) AS privilege
    )
    SELECT r.role_name, r.present, 'table'::text AS object_kind, p.privilege,
      CASE WHEN r.present
        THEN has_table_privilege(r.role_name, 'tenant_health_source_authorities'::regclass, p.privilege)
        ELSE NULL END AS granted
      FROM roles r CROSS JOIN table_privileges p
    UNION ALL
    SELECT r.role_name, r.present, 'sequence'::text AS object_kind, p.privilege,
      CASE WHEN r.present
        THEN has_sequence_privilege(r.role_name, 'tenant_health_observation_sequence'::regclass, p.privilege)
        ELSE NULL END AS granted
      FROM roles r CROSS JOIN sequence_privileges p
    ORDER BY object_kind, role_name, privilege`,
  /**
   * The WRITER / IMMUTABILITY trigger inventory, which the catalog check
   * previously omitted entirely: only TRUNCATE guards were inspected.
   * Row-level triggers on the participating relations, with the function each
   * executes and whether it is enabled ALWAYS.
   */
  /**
   * THE SOURCE-WRITER INVENTORY, over every relation the candidate installs a
   * HAW-70 invalidator on -- not three of them.
   *
   * The earlier scope omitted `sync_states`, `directory_audit_logs` and
   * `tenant_entra_snapshots`, which is where the invalidators live. The
   * sync-state one is the trigger that DETERMINES the cleanup outcome, so
   * omitting it meant the inventory could not observe the mechanism the
   * cleanup assertion depends on.
   *
   * Timing and mode are preserved rather than reduced to a boolean: `tgtype`
   * bit 1 is ROW (otherwise STATEMENT) and bit 2 is BEFORE (otherwise AFTER).
   */
  writerTriggers: `SELECT c."relname", t."tgname", t."tgenabled"::text AS tgenabled,
      p."proname" AS function_name,
      CASE WHEN (t."tgtype" & 1) <> 0 THEN 'ROW' ELSE 'STATEMENT' END AS mode,
      CASE WHEN (t."tgtype" & 2) <> 0 THEN 'BEFORE' ELSE 'AFTER' END AS timing,
      (t."tgtype" & 4) <> 0 AS on_insert,
      (t."tgtype" & 8) <> 0 AS on_delete,
      (t."tgtype" & 16) <> 0 AS on_update
    FROM pg_trigger t
    JOIN pg_class c ON c.oid = t."tgrelid"
    JOIN pg_proc p ON p.oid = t."tgfoid"
    WHERE NOT t."tgisinternal" AND (t."tgtype" & 32) = 0
      AND c.oid IN ('customer_tenants'::regclass,
                    'directory_audit_logs'::regclass,
                    'sync_states'::regclass,
                    'tenant_entra_snapshots'::regclass,
                    'tenant_health_snapshots'::regclass,
                    'tenant_health_source_authorities'::regclass,
                    -- The four child sources 20261130190200 made participating
                    -- saved-health inputs. Omitting them would let the upgrade
                    -- witness pass with their invalidators missing, which is
                    -- precisely what this inventory exists to prevent.
                    'tenant_connections'::regclass,
                    'tenant_licenses'::regclass,
                    'tenant_collection_field_states'::regclass,
                    'm365_activity_subscriptions'::regclass,
                    'tenant_health_source_invalidations'::regclass,
                    -- The organizations relation carries the append log's own cleanup
                    -- trigger, which replaced that table's ON DELETE CASCADE.
                    -- The cascade's referencing INSERT took a FOR KEY SHARE
                    -- lock on the parent row, so once every participating
                    -- source appended, a source writer and a concurrent
                    -- organization deletion could each hold what the other
                    -- wanted. Omitting the relation here would let the upgrade
                    -- witness pass with that cleanup missing, leaving a deleted
                    -- organization's pending rows behind.
                    'organizations'::regclass)
    ORDER BY c."relname", t."tgname"`,
  observationSequence: `SELECT last_value, is_called FROM "tenant_health_observation_sequence"`,
  fixtureOrganizations: `SELECT "id", "name", "slug", "status"::text AS status
    FROM "organizations" WHERE "id" = ANY($1::uuid[]) ORDER BY "id"`,
  // TRUNCATE triggers ONLY, each with the relation it guards. The previous
  // form selected every non-internal trigger in the database with no relation
  // and no event predicate, so any trigger anywhere whose NAME merely contained
  // "truncate" satisfied the check -- including one on an unrelated table that
  // does not fire on TRUNCATE at all. `tgtype & 32` is TRIGGER_TYPE_TRUNCATE.
  triggers: `SELECT c."relname", t."tgname", t."tgenabled"::text AS tgenabled
    FROM pg_trigger t JOIN pg_class c ON c.oid = t."tgrelid"
    WHERE NOT t."tgisinternal" AND (t."tgtype" & 32) <> 0
    ORDER BY c."relname", t."tgname"`,
  /**
   * THE PROVIDER ROLE, AND WHO IS APPLYING. Exactly one row whether or not the
   * role exists, so absence is observed rather than inferred from an empty
   * result. `memberships` counts the roles `service_role` is a MEMBER OF: the
   * fixture grants it none, so any inherited right would be a fixture defect.
   */
  providerRole: `SELECT r."rolname" IS NOT NULL AS present,
      COALESCE(r."rolsuper", false) AS superuser,
      COALESCE(r."rolcanlogin", false) AS can_login,
      COALESCE(r."rolbypassrls", false) AS bypass_rls,
      (SELECT count(*) FROM pg_catalog.pg_auth_members m WHERE m."member" = r.oid)::int AS memberships,
      (SELECT a."rolsuper" FROM pg_catalog.pg_roles a WHERE a."rolname" = current_user) AS applier_superuser
    FROM (SELECT 1) AS one
    LEFT JOIN pg_catalog.pg_roles r ON r."rolname" = 'service_role'`,
  /**
   * EVERY default-privilege entry in the database, exploded, for every role and
   * schema -- not only the fixture's -- so a correction that altered ANY
   * default, or a target that already carried one, is visible.
   */
  providerDefaults: `SELECT d."defaclobjtype"::text AS object_type,
      COALESCE(n."nspname", '') AS schema_name,
      pg_catalog.pg_get_userbyid(d."defaclrole") AS for_role,
      CASE WHEN a.grantee = 0 THEN 'public' ELSE pg_catalog.pg_get_userbyid(a.grantee) END AS grantee,
      pg_catalog.pg_get_userbyid(a.grantor) AS grantor,
      a.privilege_type, a.is_grantable
    FROM pg_catalog.pg_default_acl d
    LEFT JOIN pg_catalog.pg_namespace n ON n.oid = d."defaclnamespace"
    CROSS JOIN LATERAL pg_catalog.aclexplode(d."defaclacl") a
    ORDER BY 1, 2, 3, 4, 6`,
  /**
   * WHAT `service_role` HOLDS ON EVERY OBJECT IN `public`, each relation and
   * each function, with its owner. Read from the ACL with the owner's built-in
   * defaults substituted for a null ACL, as the other privilege reads here do,
   * and with the EFFECTIVE answer alongside: a grant entry is one route to a
   * privilege, and membership in a privileged role is another that no object
   * ACL records. Column grants are counted separately, because a table-level
   * read never shows them.
   *
   * Function identities use the argument TYPES, which is what distinguishes
   * an overload and what the correction names.
   */
  providerAcl: `WITH provider AS (
      SELECT r.oid FROM pg_catalog.pg_roles r WHERE r."rolname" = 'service_role'
    ), objects AS (
      SELECT CASE c."relkind" WHEN 'S' THEN 'sequence' WHEN 'v' THEN 'view'
               WHEN 'm' THEN 'materialized view' ELSE 'table' END AS object_kind,
             n."nspname" || '.' || c."relname" AS identity,
             pg_catalog.pg_get_userbyid(c."relowner") AS owner,
             COALESCE(c."relacl", pg_catalog.acldefault(
               CASE c."relkind" WHEN 'S' THEN 's'::"char" ELSE 'r'::"char" END, c."relowner")) AS acl,
             c.oid AS object_oid, false AS is_function
        FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c."relnamespace"
       WHERE n."nspname" = 'public' AND c."relkind" IN ('r', 'p', 'v', 'm', 'S', 'f')
      UNION ALL
      SELECT 'function', n."nspname" || '.' || p."proname"
               || '(' || pg_catalog.oidvectortypes(p."proargtypes") || ')',
             pg_catalog.pg_get_userbyid(p."proowner"),
             COALESCE(p."proacl", pg_catalog.acldefault('f'::"char", p."proowner")),
             p.oid, true
        FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p."pronamespace"
       WHERE n."nspname" = 'public'
    )
    SELECT o.object_kind, o.identity, o.owner,
      COALESCE((SELECT string_agg(a.privilege_type
                  || CASE WHEN a.is_grantable THEN '*' ELSE '' END
                  || '/' || pg_catalog.pg_get_userbyid(a.grantor), ','
                  ORDER BY a.privilege_type, pg_catalog.pg_get_userbyid(a.grantor))
                  FROM pg_catalog.aclexplode(o.acl) a
                 WHERE a.grantee = (SELECT oid FROM provider)), '') AS provider_grants,
      CASE WHEN o.is_function THEN 0 ELSE (SELECT count(*) FROM pg_catalog.pg_attribute att
        CROSS JOIN LATERAL pg_catalog.aclexplode(att."attacl") a
        WHERE att."attrelid" = o.object_oid AND att."attacl" IS NOT NULL
          AND a.grantee = (SELECT oid FROM provider)) END::int AS provider_column_grants,
      CASE
        WHEN NOT EXISTS (SELECT 1 FROM provider) THEN NULL
        WHEN o.is_function THEN pg_catalog.has_function_privilege((SELECT oid FROM provider), o.object_oid, 'EXECUTE')
        WHEN o.object_kind = 'sequence' THEN
          pg_catalog.has_sequence_privilege((SELECT oid FROM provider), o.object_oid, 'USAGE')
          OR pg_catalog.has_sequence_privilege((SELECT oid FROM provider), o.object_oid, 'SELECT')
          OR pg_catalog.has_sequence_privilege((SELECT oid FROM provider), o.object_oid, 'UPDATE')
        ELSE EXISTS (SELECT 1 FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE',
                       'REFERENCES', 'TRIGGER']) AS q(privilege)
                      WHERE pg_catalog.has_table_privilege((SELECT oid FROM provider), o.object_oid, q.privilege))
          OR EXISTS (SELECT 1 FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'REFERENCES']) AS q(privilege)
                      WHERE pg_catalog.has_any_column_privilege((SELECT oid FROM provider), o.object_oid, q.privilege))
      END AS provider_effective
    FROM objects o
    ORDER BY o.identity, o.object_kind`,
  /**
   * WHAT THE BOUNDARY OBSERVER RECORDED during the candidate deployment: one
   * event per write Prisma made to its history row, each with the
   * `providerAcl` answer for every object in `public` at that instant.
   */
  providerBoundaries: `SELECT e."ordinal"::int AS ordinal, e."migration_name", e."operation",
      e."finished", e."rolled_back", a."object_kind", a."identity", a."owner",
      a."provider_grants", a."provider_column_grants", a."provider_effective"
    FROM "haw70_boundary_observer"."events" e
    LEFT JOIN "haw70_boundary_observer"."acl" a ON a."ordinal" = e."ordinal"
    ORDER BY e."ordinal", a."identity", a."object_kind"`,
  /** Whether the observer's schema and its one history trigger exist. */
  boundaryObserver: `SELECT
      (SELECT count(*) FROM pg_catalog.pg_namespace n
        WHERE n."nspname" = 'haw70_boundary_observer')::int AS schemas,
      (SELECT count(*) FROM pg_catalog.pg_trigger t
        WHERE t."tgrelid" = 'public._prisma_migrations'::regclass AND NOT t."tgisinternal")::int
        AS history_triggers`,
})

/* ============================= pure assertions ============================= */

export class Haw70WitnessMismatch extends Error {
  readonly check: string
  constructor(check: string) {
    // The message carries the CHECK NAME only. No row value, credential,
    // environment value or raw database error reaches a caller or a log.
    super(`HAW-70 staged upgrade failed its ${check} check`)
    this.name = 'Haw70WitnessMismatch'
    this.check = check
  }
}

/** A function DECLARATION, so TypeScript narrows after each call site. */
function fail(check: string): never { throw new Haw70WitnessMismatch(check) }
const canonical = (value: unknown): string => JSON.stringify(value, (_, inner) =>
  typeof inner === 'bigint' ? inner.toString() : inner)

export interface Haw70HistoryRow {
  readonly id: string
  readonly migration_name: string
  readonly checksum: string
  readonly started_at: string | null
  readonly finished_at: string | null
  readonly rolled_back_at: string | null
  readonly steps: number
  readonly logs: string | null
  readonly finished: boolean
  readonly rolled_back: boolean
}

/**
 * Exact NAMES and CHECKSUMS, not a count and not a prefix. Every record must be
 * finished exactly once and never rolled back, with no extra, duplicate or
 * unfinished row.
 */
export function assertExactHistory(
  rows: readonly Haw70HistoryRow[], expected: readonly { name: string; checksum: string }[],
  check: string): void {
  if (rows.length !== expected.length) fail(`${check} row count`)
  const names = rows.map(row => row.migration_name)
  if (new Set(names).size !== names.length) fail(`${check} duplicate migration`)
  const byName = new Map(rows.map(row => [row.migration_name, row]))
  for (const entry of expected) {
    const row = byName.get(entry.name)
    if (row === undefined) fail(`${check} missing migration`)
    if (row.checksum !== entry.checksum) fail(`${check} checksum`)
    if (!row.finished) fail(`${check} unfinished migration`)
    if (row.rolled_back) fail(`${check} rolled-back migration`)
    if (!(row.steps >= 1)) fail(`${check} applied step count`)
  }
  for (const name of names) {
    if (!expected.some(entry => entry.name === name)) fail(`${check} unexpected migration`)
  }
}

/**
 * Every saved baseline row must survive the upgrade FIELD FOR FIELD, over the
 * complete canonical record -- id, name, checksum, all three timestamps at
 * full precision, applied step count and logs -- not over a reduced
 * projection. History is compared, never repaired.
 */
export function assertBaselineHistoryRetained(
  saved: readonly Haw70HistoryRow[], now: readonly Haw70HistoryRow[]): void {
  const after = new Map(now.map(row => [row.migration_name, row]))
  for (const row of saved) {
    const current = after.get(row.migration_name)
    if (current === undefined) fail('retained baseline history presence')
    if (canonical(current) !== canonical(row)) fail('retained baseline history row')
  }
}

/** The additions must be exactly the expected names, interleaved or not. */
/**
 * REDUNDANT FOR ITS CURRENT CALLER, and kept deliberately as a defensive
 * invariant rather than presented as load-bearing. The two
 * `assertExactHistory` calls around it already pin both name multisets to the
 * same filesystem-derived arrays that `expectedAdditions` was computed from,
 * so with those callers in place this comparison cannot fail. It would start
 * failing usefully if either exact-history call were ever relaxed.
 */
export function assertHistoryAdditions(
  saved: readonly Haw70HistoryRow[], now: readonly Haw70HistoryRow[],
  expectedAdditions: readonly string[]): void {
  const before = new Set(saved.map(row => row.migration_name))
  const added = now.map(row => row.migration_name).filter(name => !before.has(name)).sort()
  if (canonical(added) !== canonical([...expectedAdditions].sort())) fail('history additions')
}

/** Structural and textual equality of every saved fixture row. */
export function assertRowsUnchanged(
  saved: readonly Record<string, unknown>[], now: readonly Record<string, unknown>[],
  check: string): void {
  if (canonical(saved) !== canonical(now)) fail(check)
}

export interface Haw70SnapshotTagRow {
  readonly id: string
  readonly source_incarnation: string | null
  readonly source_revision: string | null
  readonly observation_sequence: string | null
}

/** Legacy snapshots must NOT be promoted into current observations. */
export function assertLegacyTagsNull(rows: readonly Haw70SnapshotTagRow[], expectedCount: number): void {
  if (rows.length !== expectedCount) fail('legacy snapshot inventory')
  for (const row of rows) {
    if (row.source_incarnation !== null || row.source_revision !== null
      || row.observation_sequence !== null) fail('legacy snapshot tag nullity')
  }
}

export interface Haw70AuthorityRow {
  readonly organization_id: string
  readonly customer_tenant_id: string
  readonly incarnation: string
  readonly source_revision: string
  readonly live: boolean
  readonly current_snapshot_id: string | null
  readonly current_observation_sequence: string
}

/** One scope's effective state, with the mechanism that produced it. */
export interface Haw70AuthorityStateRow extends Haw70AuthorityRow {
  readonly committed_source_revision: string
  readonly pending_invalidations: string
}

/**
 * The one-time backfill inserts exactly one row per pre-existing tenant with
 * revision 1, live, a null pointer and sequence 0, and a DISTINCT non-null
 * incarnation. The tenant with no snapshot must be present too.
 */
export function assertAuthorityBackfill(
  rows: readonly Haw70AuthorityRow[],
  expected: readonly { tenant: string; organization: string }[]): void {
  if (rows.length !== expected.length) fail('authority backfill inventory')
  const byTenant = new Map(rows.map(row => [row.customer_tenant_id, row]))
  const incarnations = new Set<string>()
  for (const entry of expected) {
    const row = byTenant.get(entry.tenant)
    if (row === undefined) fail('authority backfill missing tenant')
    if (row.organization_id !== entry.organization) fail('authority backfill scope')
    if (!/^[0-9a-f-]{36}$/.test(row.incarnation)) fail('authority incarnation shape')
    if (row.source_revision !== '1') fail('authority revision')
    if (row.live !== true) fail('authority liveness')
    if (row.current_snapshot_id !== null) fail('authority pointer nullity')
    if (row.current_observation_sequence !== '0') fail('authority observation sequence')
    incarnations.add(row.incarnation)
  }
  if (incarnations.size !== expected.length) fail('authority incarnation distinctness')
}

/** Catalog objects the fourteen pending migrations are contracted to install. */
/**
 * THE EXPECTED KEY COLUMNS of the exact-source unique index, transcribed from
 * `20261109150100_tenant_health_exact_source_index`. A unique, valid, ready
 * index over the WRONG columns satisfies every flag, so the columns are bound.
 */
const EXACT_INDEX_KEY_COLUMNS =
  'id,organization_id,customer_tenant_id,source_incarnation,source_revision,observation_sequence'

/**
 * THE COMMITTED CONSTRAINT CONTRACT, transcribed from the migrations.
 *
 * Key columns are bound in ORDER, from `conkey`/`confkey`, because a foreign
 * key over the right columns in the wrong order is a different constraint.
 * CHECK semantics are bound by required patterns rather than by token
 * inclusion: `source_revision < 0` contains `source_revision`, and
 * `IN (0, 1, 3)` contains `num_nonnulls`, so both passed the earlier form.
 *
 * `confupdtype`/`confdeltype`: 'a' = NO ACTION, 'r' = RESTRICT, 'c' = CASCADE,
 * ' ' = not a foreign key.
 */
interface Haw70ConstraintExpectation {
  readonly name: string
  readonly relation: string
  readonly contype: string
  readonly localColumns: string
  readonly referencedRelation: string | null
  readonly referencedColumns: string | null
  readonly confupdtype: string
  readonly confdeltype: string
  readonly deferrable: boolean
  readonly deferred: boolean
  /** For foreign keys: fragments, since structure is bound from the catalog. */
  readonly definitionMustMatch: readonly RegExp[]
  /**
   * For CHECKs: the COMPLETE accepted expressions, normalized. Fragments are
   * not enough -- `(a IS NULL) AND (a > 0)` contains both fragments of the
   * committed `(a IS NULL) OR (a > 0)` while rejecting every positive value,
   * and adding `OR (a = 0)` keeps the fragments while admitting zero.
   */
  readonly definitionForms?: readonly string[]
}

/**
 * Normalizes a CHECK definition for COMPLETE comparison: whitespace and
 * parentheses are removed, which are exactly the renderings PostgreSQL varies.
 *
 * NOT A SQL PARSER, and the limit is worth stating: because parentheses are
 * dropped, this cannot distinguish a regrouping such as `(a OR b) AND c` from
 * `a OR (b AND c)`. The three expressions it is applied to have two or three
 * operands and no mixed-operator form, so no such regrouping exists for them;
 * and the columns, referential actions, validation and deferral are bound
 * separately from catalog fields rather than from this string.
 */
function normalizeCheckExpression(definition: string): string {
  return definition.replace(/[()\s]/g, '')
}

const CONSTRAINT_EXPECTATIONS: readonly Haw70ConstraintExpectation[] = Object.freeze([
  // 20261109150000: the three snapshot tag CHECKs.
  { name: 'tenant_health_snapshots_source_tag_complete',
    relation: 'tenant_health_snapshots', contype: 'c',
    localColumns: 'source_incarnation,source_revision,observation_sequence',
    referencedRelation: null, referencedColumns: null,
    confupdtype: ' ', confdeltype: ' ', deferrable: false, deferred: false,
    // THE COMPLETE EXPRESSION. PostgreSQL may render `IN (0, 3)` as
    // `= ANY (ARRAY[0, 3])`, so both complete renderings are accepted; a
    // different allowed set, or an extra disjunct, is not.
    definitionMustMatch: [],
    definitionForms: [
      'CHECKnum_nonnullssource_incarnation,source_revision,observation_sequence=ANYARRAY[0,3]',
      'CHECKnum_nonnullssource_incarnation,source_revision,observation_sequenceIN0,3',
    ] },
  { name: 'tenant_health_snapshots_source_revision_positive',
    relation: 'tenant_health_snapshots', contype: 'c',
    localColumns: 'source_revision',
    referencedRelation: null, referencedColumns: null,
    confupdtype: ' ', confdeltype: ' ', deferrable: false, deferred: false,
    // POSITIVITY, bound as a COMPLETE expression. `IS NULL AND > 0` and an
    // extra `OR = 0` both contain the old fragments and both fail here.
    definitionMustMatch: [],
    definitionForms: ['CHECKsource_revisionISNULLORsource_revision>0'] },
  { name: 'tenant_health_snapshots_observation_sequence_positive',
    relation: 'tenant_health_snapshots', contype: 'c',
    localColumns: 'observation_sequence',
    referencedRelation: null, referencedColumns: null,
    confupdtype: ' ', confdeltype: ' ', deferrable: false, deferred: false,
    definitionMustMatch: [],
    definitionForms: ['CHECKobservation_sequenceISNULLORobservation_sequence>0'] },
  // 20261109150000: THE TWO SNAPSHOT SCOPE FENCES, previously absent from
  // this list although the existing database suite covers them.
  { name: 'tenant_health_snapshots_organization_id_fkey',
    relation: 'tenant_health_snapshots', contype: 'f',
    localColumns: 'organization_id',
    referencedRelation: 'organizations', referencedColumns: 'id',
    confupdtype: 'r', confdeltype: 'c', deferrable: false, deferred: false,
    definitionMustMatch: [/ON UPDATE RESTRICT/, /ON DELETE CASCADE/] },
  { name: 'tenant_health_snapshots_customer_tenant_id_organization_id_fkey',
    relation: 'tenant_health_snapshots', contype: 'f',
    localColumns: 'customer_tenant_id,organization_id',
    referencedRelation: 'customer_tenants', referencedColumns: 'id,organization_id',
    confupdtype: 'r', confdeltype: 'c', deferrable: false, deferred: false,
    definitionMustMatch: [/ON UPDATE RESTRICT/, /ON DELETE CASCADE/] },
  // 20261109150300: the exact pointer, with its six ordered columns on each
  // side and NO ACTION on both, deferred.
  { name: 'tenant_health_source_authorities_exact_pointer_fkey',
    relation: 'tenant_health_source_authorities', contype: 'f',
    localColumns: 'current_snapshot_id,organization_id,customer_tenant_id,'
      + 'incarnation,source_revision,current_observation_sequence',
    referencedRelation: 'tenant_health_snapshots',
    referencedColumns: 'id,organization_id,customer_tenant_id,'
      + 'source_incarnation,source_revision,observation_sequence',
    confupdtype: 'a', confdeltype: 'a', deferrable: true, deferred: true,
    definitionMustMatch: [/DEFERRABLE INITIALLY DEFERRED/] },
  { name: 'tenant_health_source_authorities_organization_id_fkey',
    relation: 'tenant_health_source_authorities', contype: 'f',
    localColumns: 'organization_id',
    referencedRelation: 'organizations', referencedColumns: 'id',
    confupdtype: 'r', confdeltype: 'c', deferrable: false, deferred: false,
    definitionMustMatch: [/ON UPDATE RESTRICT/, /ON DELETE CASCADE/] },
])

/**
 * Every privilege the committed REVOKE clauses name must be ABSENT. The
 * conditional roles are recorded as absent when they do not exist, rather
 * than being created or silently skipped.
 */
const REVOKED_ROLES = Object.freeze(['public', 'anon', 'authenticated'])

export function assertUpgradedCatalog(observed: {
  readonly exactIndex: readonly { indisunique: boolean; indisvalid: boolean; indisready: boolean
    definition: string; key_columns: string | null }[]
  readonly constraints: readonly { conname: string; contype: string; convalidated: boolean
    condeferrable: boolean; condeferred: boolean; confupdtype: string; confdeltype: string
    definition: string; relation: string; referenced_relation: string | null
    local_columns: string | null; referenced_columns: string | null }[]
  readonly authorityRelation: readonly { relrowsecurity: boolean; relforcerowsecurity: boolean
    acl_entries: number }[]
  readonly privileges: readonly { role_name: string; present: boolean; object_kind: string
    privilege: string; granted: boolean | null }[]
  readonly triggers: readonly { relname: string; tgname: string; tgenabled: string }[]
  readonly writerTriggers: readonly { relname: string; tgname: string; tgenabled: string
    function_name: string; mode: string; timing: string; on_insert: boolean
    on_delete: boolean; on_update: boolean }[]
  readonly observationSequence: readonly { last_value: string; is_called: boolean }[]
}, expected: {
  readonly truncateGuards: readonly {
    readonly relation: string; readonly trigger: string; readonly always: boolean }[]
  readonly writerTriggers: readonly {
    readonly relation: string; readonly trigger: string; readonly fn: string
    readonly timing: string; readonly mode: string; readonly events: string }[]
}): void {
  // ---- the exact-source unique index, including its KEY COLUMNS -----------
  if (observed.exactIndex.length !== 1) fail('exact source index')
  const index = observed.exactIndex[0]
  if (index.indisunique !== true || index.indisvalid !== true || index.indisready !== true) {
    fail('exact source index')
  }
  if (index.key_columns !== EXACT_INDEX_KEY_COLUMNS) fail('exact source index key columns')
  if (!/CREATE UNIQUE INDEX/i.test(index.definition)) fail('exact source index definition')

  // ---- the named constraints, with TYPES, ORDERED KEYS and SEMANTICS -----
  const byName = new Map(observed.constraints.map(row => [row.conname, row]))
  for (const expectation of CONSTRAINT_EXPECTATIONS) {
    const row = byName.get(expectation.name)
    if (row === undefined) fail('snapshot constraint presence')
    if (row.relation !== expectation.relation) fail('snapshot constraint relation')
    if (row.contype !== expectation.contype) fail('snapshot constraint type')
    if (row.convalidated !== true) fail('snapshot constraint validation')
    if (row.local_columns !== expectation.localColumns) fail('snapshot constraint key columns')
    if (row.referenced_relation !== expectation.referencedRelation) {
      fail('snapshot constraint referenced relation')
    }
    if (row.referenced_columns !== expectation.referencedColumns) {
      fail('snapshot constraint referenced columns')
    }
    if (row.confupdtype !== expectation.confupdtype
      || row.confdeltype !== expectation.confdeltype) {
      fail('snapshot constraint actions')
    }
    if (row.condeferrable !== expectation.deferrable
      || row.condeferred !== expectation.deferred) {
      fail('snapshot constraint deferral')
    }
    if (typeof row.definition !== 'string' || row.definition.length === 0) {
      fail('snapshot constraint definition')
    }
    for (const pattern of expectation.definitionMustMatch) {
      if (!pattern.test(row.definition)) fail('snapshot constraint definition')
    }
    if (expectation.definitionForms !== undefined) {
      const normalized = normalizeCheckExpression(row.definition)
      if (!expectation.definitionForms.includes(normalized)) {
        fail('snapshot constraint expression')
      }
    }
  }
  // The loop above now covers presence, deferral and both referential actions
  // for EVERY expectation, including the exact pointer and the authority scope
  // fence. The separate named checks that used to follow were unreachable
  // duplicates -- the loop always fired first -- so they are gone rather than
  // left as dead code implying coverage they no longer provide. The specific
  // fences remain bound by their entries in CONSTRAINT_EXPECTATIONS.

  // ---- row level security and the FULL revoked-privilege contract --------
  if (observed.authorityRelation.length !== 1) fail('authority relation presence')
  if (observed.authorityRelation[0].relrowsecurity !== true) fail('authority row level security')
  // `relacl IS NULL` was the old check and it does NOT mean PUBLIC holds
  // nothing: a null ACL means no explicit grant was recorded and the owner
  // defaults apply. These are the effective answers, for every privilege the
  // committed REVOKE clauses name, on the table AND the sequence.
  for (const role of REVOKED_ROLES) {
    const rows = observed.privileges.filter(row => row.role_name === role)
    if (rows.length === 0) fail('authority privilege observation')
    // An absent conditional role is recorded, not created, and nothing is
    // asserted about privileges it cannot hold.
    if (rows.every(row => row.present === false)) continue
    for (const row of rows) {
      if (row.granted === true) fail('authority public privileges')
    }
  }
  for (const kind of ['table', 'sequence']) {
    if (!observed.privileges.some(row => row.object_kind === kind)) {
      fail('authority privilege observation')
    }
  }

  // ---- the observation sequence, which was selected but never read -------
  if (observed.observationSequence.length !== 1) fail('observation sequence presence')
  const sequence = observed.observationSequence[0]
  // The backfill writes the literal 0, so nothing should have consumed the
  // sequence. `is_called` true would mean something called nextval during the
  // upgrade, which this protocol does not do.
  if (sequence.is_called !== false) fail('observation sequence consumed')
  if (sequence.last_value !== '1') fail('observation sequence start')

  // ---- the TRUNCATE guards the staged candidate SQL declares -------------
  const observedGuards = observed.triggers.map(row => `${row.relname}:${row.tgname}`).sort()
  const expectedGuards = expected.truncateGuards
    .map(guard => `${guard.relation}:${guard.trigger}`).sort()
  if (canonical(observedGuards) !== canonical(expectedGuards)) {
    fail('truncate refusal trigger presence')
  }
  const guardByKey = new Map(observed.triggers.map(row => [`${row.relname}:${row.tgname}`, row]))
  for (const guard of expected.truncateGuards) {
    const row = guardByKey.get(`${guard.relation}:${guard.trigger}`)
    if (row === undefined) fail('truncate refusal trigger presence')
    if (row.tgenabled === 'D') fail('truncate refusal trigger enabled')
    // The EXACT expected state, since the derivation already knows it. Only
    // excluding 'D' left 'R' (replica-only) passing: enabled, not disabled,
    // and firing only on a replica.
    if (guard.always) {
      if (row.tgenabled !== 'A') fail('truncate refusal trigger always')
    } else if (row.tgenabled !== 'O') {
      fail('truncate refusal trigger origin')
    }
  }

  // ---- the SOURCE-WRITER inventory, with timing, events and mode ---------
  const writerKey = (relation: string, trigger: string, fn: string, timing: string,
    mode: string, events: string): string => `${relation}:${trigger}:${fn}:${timing}:${mode}:${events}`
  const observedWriters = observed.writerTriggers.map(row => writerKey(
    row.relname, row.tgname, row.function_name, row.timing, row.mode,
    [row.on_insert ? 'INSERT' : '', row.on_update ? 'UPDATE' : '', row.on_delete ? 'DELETE' : '']
      .filter(event => event !== '').join('+'))).sort()
  const expectedWriters = expected.writerTriggers.map(row => writerKey(
    row.relation, row.trigger, row.fn, row.timing, row.mode, row.events)).sort()
  if (canonical(observedWriters) !== canonical(expectedWriters)) {
    fail('writer trigger inventory')
  }
  for (const row of observed.writerTriggers) {
    if (row.tgenabled === 'D') fail('writer trigger enabled')
    // A replica-only writer guard fires only on a replica. None of these is
    // declared ENABLE ALWAYS, so the expected state is origin.
    if (row.tgenabled !== 'O') fail('writer trigger origin')
    if (!(row.on_insert || row.on_update || row.on_delete)) fail('writer trigger events')
  }
}

/** The second deployment must change nothing that was verified. */
/**
 * CLEANUP IS OBSERVED IN TWO STAGES, because the two committed triggers it
 * fires do different things and only one of them touches the sibling.
 *
 * 1. INTERMEDIATE, while every tenant is still live. Cleanup deletes the
 *    snapshots (no non-TRUNCATE trigger on that relation, so nothing moves),
 *    then the SIBLING's sync-state row. After 20261130190300 the sync-state
 *    invalidator APPENDS instead of updating the authority row, so the sibling
 *    is observed as `committed_source_revision` 1 with `pending_invalidations`
 *    1 -- an EFFECTIVE revision of 2 -- while the other two scopes stay at 1
 *    with nothing pending. This is the stage the old expectation encoded as a
 *    final revision of 3, which it no longer is.
 *
 * 2. FINAL, after the tenants are deleted.
 *    `20261130190100_tenant_health_lifecycle_discards_pending` advances each
 *    deleted scope's authority row by one PLUS the number of pending appends it
 *    discards, marks it dead, clears the exact pointer and zeroes the sequence.
 *    So the sibling reaches committed 3 and the other two reach 2, every scope
 *    ends with nothing pending, and the tombstone strictly passes the effective
 *    revision a reader could already have observed. Advancing by one and
 *    dropping the appends uncounted left the sibling at the revision it already
 *    had, and below it for two or more appends.
 *
 * The expectation is PER IDENTITY, and the incarnation must be the one the
 * backfill minted: a tombstone for a different incarnation is a different
 * authority, not a preserved one.
 */
export interface Haw70ExpectedTombstone {
  readonly organization: string
  readonly tenant: string
  readonly incarnation: string
  /** The committed row revision, which is also the effective one at pending 0. */
  readonly revision: string
}

/** One scope's expected state while cleanup is still mid-flight. */
export interface Haw70ExpectedPendingScope {
  readonly organization: string
  readonly tenant: string
  readonly incarnation: string
  readonly committedRevision: string
  readonly pending: string
  readonly effectiveRevision: string
}

/**
 * THE INTERMEDIATE WITNESS: the sibling's sync-state deletion is observed while
 * its authority is STILL LIVE, before any tenant is deleted.
 *
 * This is where a missing or doubled invalidation is now detectable. Once the
 * tombstone has run, every scope sits on committed revision 2 with zero
 * pending, so the final state can no longer distinguish "the sibling was never
 * invalidated" from "it was": that distinction lives here, in the pending count
 * and the effective revision, and nowhere else.
 */
export function assertCleanupIntermediate(
  observed: readonly Haw70AuthorityStateRow[],
  expected: readonly Haw70ExpectedPendingScope[],
): void {
  if (observed.length !== expected.length) fail('cleanup intermediate inventory')
  const byScope = new Map(observed
    .map(row => [`${row.organization_id}:${row.customer_tenant_id}`, row]))
  if (byScope.size !== observed.length) fail('cleanup intermediate duplication')
  for (const scope of expected) {
    const row = byScope.get(`${scope.organization}:${scope.tenant}`)
    if (row === undefined) fail('cleanup intermediate scope')
    if (row.live !== true) fail('cleanup intermediate liveness')
    if (row.incarnation !== scope.incarnation) fail('cleanup intermediate incarnation')
    // EXACT on all three. The committed revision proves the invalidator did
    // not take the authority row; the pending count proves how many appends
    // it produced; the effective revision proves the fold reports what a
    // row-updating invalidator would have committed. A bound such as `>= 1`
    // on pending would accept a double invalidation.
    if (row.committed_source_revision !== scope.committedRevision) {
      fail('cleanup intermediate committed revision')
    }
    if (row.pending_invalidations !== scope.pending) {
      fail('cleanup intermediate pending count')
    }
    if (row.source_revision !== scope.effectiveRevision) {
      fail('cleanup intermediate effective revision')
    }
    // A pending append hides current health; an unpointed scope stays unpointed.
    if (row.current_snapshot_id !== null) fail('cleanup intermediate pointer')
    if (row.current_observation_sequence !== '0') fail('cleanup intermediate sequence')
  }
}

export function assertCleanupPostconditions(observed: {
  readonly deletedSnapshots: number
  readonly deletedSyncStates: number
  readonly deletedTenants: number
  readonly remainingSnapshots: number
  readonly remainingSyncStates: number
  readonly remainingTenants: number
  readonly authorities: readonly Haw70AuthorityStateRow[]
  readonly organizations: readonly Record<string, unknown>[]
}, expected: {
  readonly snapshots: number; readonly syncStates: number; readonly tenants: number
  readonly organizations: number
  readonly tombstones: readonly Haw70ExpectedTombstone[]
}): void {
  if (observed.deletedSnapshots !== expected.snapshots) fail('cleanup deleted snapshot count')
  if (observed.deletedSyncStates !== expected.syncStates) fail('cleanup deleted sync state count')
  if (observed.deletedTenants !== expected.tenants) fail('cleanup deleted tenant count')
  if (observed.remainingSnapshots !== 0) fail('cleanup residual snapshots')
  if (observed.remainingSyncStates !== 0) fail('cleanup residual sync states')
  if (observed.remainingTenants !== 0) fail('cleanup residual tenants')

  // The retained rows, verified to BE the intended tombstones -- scoped by
  // organization AND tenant, since the authority key is that pair.
  if (observed.authorities.length !== expected.tombstones.length) {
    fail('retained tombstone inventory')
  }
  const byScope = new Map(observed.authorities
    .map(row => [`${row.organization_id}:${row.customer_tenant_id}`, row]))
  if (byScope.size !== observed.authorities.length) fail('retained tombstone duplication')
  for (const tombstone of expected.tombstones) {
    const row = byScope.get(`${tombstone.organization}:${tombstone.tenant}`)
    if (row === undefined) fail('retained tombstone scope')
    if (row.incarnation !== tombstone.incarnation) fail('retained tombstone incarnation')
    // EXACT, per identity, on BOTH the committed row and the fold. The
    // tombstone discards its scope's pending appends rather than folding them,
    // so a correct final state has the two equal with nothing pending. A lower
    // bound such as `>= 2` would accept a double increment, and reading only
    // the fold would accept an append the tombstone failed to discard.
    if (row.committed_source_revision !== tombstone.revision) {
      fail('retained tombstone committed revision')
    }
    if (row.pending_invalidations !== '0') fail('retained tombstone pending discard')
    if (row.source_revision !== tombstone.revision) fail('retained tombstone revision')
    if (row.live !== false) fail('retained tombstone liveness')
    if (row.current_snapshot_id !== null) fail('retained tombstone pointer')
    if (row.current_observation_sequence !== '0') fail('retained tombstone sequence')
  }
  if (observed.organizations.length !== expected.organizations) fail('retained organization inventory')
}

export function assertNoOp(before: Record<string, unknown>, after: Record<string, unknown>): void {
  if (canonical(before) !== canonical(after)) fail('second deployment no-op')
}

/* ====================== the provider default-grant control ====================== */

/**
 * THE ONE ROLE THIS DRIVER CREATES, deliberately, and the exception to the rule
 * stated for the privilege read above. `anon` and `authenticated` are still
 * only REPORTED, never created.
 *
 * A hosted provider can give the role that creates objects default privileges
 * that grant each new table, view, sequence and function in `public` to its
 * `service_role`, which bypasses row level security. The disposable target is
 * a stock PostgreSQL with no such role, so without a model of that default the
 * staged upgrade could not observe whether the candidate leaves the HAW-70
 * private objects reachable by it. This fixture installs the model BEFORE the
 * baseline deployment, so every object either deployment creates is created
 * under it, exactly as on a provider.
 *
 * `ALTER DEFAULT PRIVILEGES` without `FOR ROLE` sets the defaults of the role
 * running it, which is the role both deployments connect as: the server
 * identity check binds that role to the target before this runs. The role has
 * no LOGIN, is not a superuser, bypasses row level security and is granted
 * membership in nothing.
 */
export const HAW70_PROVIDER_ROLE = 'service_role'
export const HAW70_PROVIDER_FIXTURE: readonly { readonly name: string; readonly sql: string }[] =
  Object.freeze([
    { name: 'role', sql: 'CREATE ROLE "service_role" NOLOGIN NOSUPERUSER NOINHERIT BYPASSRLS' },
    { name: 'tables',
      sql: 'ALTER DEFAULT PRIVILEGES IN SCHEMA "public" GRANT ALL ON TABLES TO "service_role"' },
    { name: 'sequences',
      sql: 'ALTER DEFAULT PRIVILEGES IN SCHEMA "public" GRANT ALL ON SEQUENCES TO "service_role"' },
    { name: 'functions',
      sql: 'ALTER DEFAULT PRIVILEGES IN SCHEMA "public" GRANT ALL ON FUNCTIONS TO "service_role"' },
  ].map(statement => Object.freeze(statement)))

/**
 * THE HAW-70 PRIVATE PROTOCOL OBJECTS and the migration whose transaction
 * first creates each, written out here independently of the restriction lists
 * inside those migrations. The catalog checks below additionally derive the set
 * from the database -- every `tenant_health_` relation and function in
 * `public` except the pre-existing `tenant_health_snapshots` -- so an object
 * missing from BOTH lists is still found.
 *
 * `tenant_health_begin_publication(uuid, uuid)` is dropped and created again
 * by 20261130190300, which gives it a new object and a fresh default; that
 * migration restricts it again, and the boundary check sees it at every commit.
 */
export const HAW70_PROVIDER_PRIVATE_OBJECTS: readonly {
  readonly kind: string; readonly identity: string; readonly migration: string }[] =
  Object.freeze([
    ['table', 'public.tenant_health_source_authorities', '20261109150300_tenant_health_source_authority_table'],
    ['table', 'public.tenant_health_source_invalidations', '20261130190000_tenant_health_source_invalidation_log'],
    ['table', 'public.tenant_health_reconciliation_generations', '20261113170000_tenant_health_reconciliation_marker'],
    ['view', 'public.tenant_health_source_authority_state', '20261130190000_tenant_health_source_invalidation_log'],
    ['sequence', 'public.tenant_health_observation_sequence', '20261109150300_tenant_health_source_authority_table'],
    ['sequence', 'public.tenant_health_source_invalidations_id_seq',
      '20261130190000_tenant_health_source_invalidation_log'],
    ['function', 'public.tenant_health_anchor_headroom_floor()', '20261203120000_tenant_health_fold_headroom_floor'],
    ['function', 'public.tenant_health_assert_fold_headroom()',
      '20261130190300_tenant_health_fold_coherence_and_retrofit'],
    ['function', 'public.tenant_health_authorize_on_tenant_insert()',
      '20261113144000_tenant_health_authority_on_tenant_insert'],
    ['function', 'public.tenant_health_begin_publication(uuid, uuid)',
      '20261130190000_tenant_health_source_invalidation_log'],
    ['function', 'public.tenant_health_charge_headroom_unit(bigint, bigint)',
      '20261203120000_tenant_health_fold_headroom_floor'],
    ['function', 'public.tenant_health_discard_on_organization_delete()',
      '20261130190000_tenant_health_source_invalidation_log'],
    ['function', 'public.tenant_health_fold_headroom_reserve()', '20261130190400_tenant_health_fold_headroom_reserve'],
    ['function', 'public.tenant_health_input_columns(regclass)', '20261130190200_tenant_health_remaining_input_writers'],
    ['function', 'public.tenant_health_input_projection(jsonb, text[])',
      '20261130190200_tenant_health_remaining_input_writers'],
    ['function', 'public.tenant_health_invalidate_on_audit_change()', '20261113031300_tenant_health_audit_source_revision'],
    ['function', 'public.tenant_health_invalidate_on_input_snapshot_change()',
      '20261116024500_tenant_health_input_snapshot_source_revision'],
    ['function', 'public.tenant_health_invalidate_on_sync_state_change()',
      '20261114191500_tenant_health_sync_state_source_revision'],
    ['function', 'public.tenant_health_invalidate_on_tenant_input_change()',
      '20261130190200_tenant_health_remaining_input_writers'],
    ['function', 'public.tenant_health_invalidate_on_tenant_update()',
      '20261130190200_tenant_health_remaining_input_writers'],
    ['function', 'public.tenant_health_preserve_reconciliation_generation()',
      '20261113170000_tenant_health_reconciliation_marker'],
    ['function', 'public.tenant_health_publish_pointer(uuid, uuid, uuid, bigint)',
      '20261130190000_tenant_health_source_invalidation_log'],
    ['function', 'public.tenant_health_refuse_truncate()', '20261115003500_tenant_health_truncate_refusal'],
    ['function', 'public.tenant_health_tombstone_on_tenant_delete()',
      '20261113021500_tenant_health_tenant_deletion_tombstone'],
  ].map(([kind, identity, migration]) => Object.freeze({ kind, identity, migration })))

/**
 * THE PURE-HELPER ALLOWLIST: the only private objects the provider role may
 * still reach after the migration that creates them commits, and only by the
 * EXECUTE its default gave -- nothing granted, nothing more. Both are pure,
 * non-volatile, SECURITY INVOKER helpers pinned to `pg_catalog`: the
 * invalidators call them on every write that changes a row, so restricting
 * them refused harmless provider writes. They read no protocol or customer
 * row and can write nothing, so EXECUTE on them gives no private-state
 * authority. Their creating migration checks the exact reviewed body and those
 * properties before it commits; every other object in the list above, and
 * every table, sequence and mutating function, must still give the provider
 * nothing at every boundary.
 */
export const HAW70_PROVIDER_ALLOWLIST: readonly string[] = Object.freeze([
  'public.tenant_health_input_columns(regclass)',
  'public.tenant_health_input_projection(jsonb, text[])',
])

/**
 * WHAT ONE PRIVATE OBJECT MAY GIVE THE PROVIDER ROLE: exactly the default
 * EXECUTE from the applying role, without grant option, for an allowlisted
 * function; nothing at all for everything else. The two kinds fail at
 * checks of their own, so a helper that lost its default and an object that
 * kept one are told apart.
 */
function assertPrivateProviderRow(row: Haw70ProviderAclRow, applier: string, scope: string): void {
  if (row.object_kind === 'function' && HAW70_PROVIDER_ALLOWLIST.includes(row.identity)) {
    if (grantSet(row.provider_grants)
        !== canonical(PROVIDER_DEFAULT_PRIVILEGES.function.map(p => `${p}/${applier}`).sort())
      || row.provider_column_grants !== 0) {
      fail(`${scope} allowlist grant`)
    }
    if (row.provider_effective !== true) fail(`${scope} allowlist access`)
    return
  }
  if (row.provider_grants !== '' || row.provider_column_grants !== 0) fail(`${scope} grant`)
  if (row.provider_effective !== false) fail(`${scope} access`)
}

/**
 * Objects released main already ships whose provider grants must SURVIVE the
 * upgrade, named so the baseline check cannot pass over an empty or unrelated
 * inventory: the protocol's own input and output relations, main's
 * reconciliation work table and its guard function, which sit beside the
 * HAW-70 objects and are NOT HAW-70's to change, and Prisma's history table.
 */
export const HAW70_PROVIDER_SENTINELS: readonly { readonly kind: string; readonly identity: string }[] =
  Object.freeze([
    ['table', 'public._prisma_migrations'],
    ['table', 'public.customer_tenants'],
    ['table', 'public.organizations'],
    ['table', 'public.tenant_health_snapshots'],
    ['table', 'public.tenant_audit_reconciliation_work'],
    ['function', 'public.tenant_audit_reconciliation_revision_monotonic()'],
  ].map(([kind, identity]) => Object.freeze({ kind, identity })))

/** What the modelled provider default grants, per object kind, on PostgreSQL 16. */
const PROVIDER_DEFAULT_PRIVILEGES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  table: Object.freeze(['DELETE', 'INSERT', 'REFERENCES', 'SELECT', 'TRIGGER', 'TRUNCATE', 'UPDATE']),
  view: Object.freeze(['DELETE', 'INSERT', 'REFERENCES', 'SELECT', 'TRIGGER', 'TRUNCATE', 'UPDATE']),
  'materialized view': Object.freeze(['DELETE', 'INSERT', 'REFERENCES', 'SELECT', 'TRIGGER',
    'TRUNCATE', 'UPDATE']),
  sequence: Object.freeze(['SELECT', 'UPDATE', 'USAGE']),
  function: Object.freeze(['EXECUTE']),
})
const DEFAULT_OBJECT_TYPES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  r: PROVIDER_DEFAULT_PRIVILEGES.table,
  S: PROVIDER_DEFAULT_PRIVILEGES.sequence,
  f: PROVIDER_DEFAULT_PRIVILEGES.function,
})

export interface Haw70ProviderRoleRow {
  readonly present: boolean
  readonly superuser: boolean
  readonly can_login: boolean
  readonly bypass_rls: boolean
  readonly memberships: number
  readonly applier_superuser: boolean | null
}

export interface Haw70ProviderDefaultRow {
  readonly object_type: string
  readonly schema_name: string
  readonly for_role: string
  readonly grantee: string
  readonly grantor: string
  readonly privilege_type: string
  readonly is_grantable: boolean
}

export interface Haw70ProviderAclRow {
  readonly object_kind: string
  readonly identity: string
  readonly owner: string
  /** `PRIVILEGE[*]/grantor`, comma-joined; empty when the role holds no entry. */
  readonly provider_grants: string
  readonly provider_column_grants: number
  /** Null only when the provider role does not exist. */
  readonly provider_effective: boolean | null
}

const providerKey = (row: { kind?: string; object_kind?: string; identity: string }): string =>
  `${row.object_kind ?? row.kind}:${row.identity}`
const grantSet = (grants: string): string => canonical(grants === ''
  ? [] : grants.split(',').sort())

/** Before the fixture: the role must not pre-exist, and only a superuser models a provider. */
export function assertProviderRoleAbsent(rows: readonly Haw70ProviderRoleRow[]): void {
  if (rows.length !== 1) fail('provider role observation')
  if (rows[0].present !== false) fail('pre-existing provider role')
  if (rows[0].applier_superuser !== true) fail('provider fixture authority')
}

/**
 * After the fixture: the role is the modelled one, and the database's ENTIRE
 * default-privilege inventory is exactly the three entries the fixture made --
 * nothing pre-existing, nothing for another role or schema, no grant option.
 */
export function assertProviderFixture(
  role: readonly Haw70ProviderRoleRow[], defaults: readonly Haw70ProviderDefaultRow[],
  applier: string): void {
  if (role.length !== 1) fail('provider role observation')
  const modelled = role[0]
  if (modelled.present !== true || modelled.superuser !== false || modelled.can_login !== false
    || modelled.bypass_rls !== true || modelled.memberships !== 0) {
    fail('provider fixture role')
  }
  const observed = defaults.map(row => [row.object_type, row.schema_name, row.for_role,
    row.grantee, row.grantor, row.privilege_type, String(row.is_grantable)].join('|')).sort()
  const expected = Object.entries(DEFAULT_OBJECT_TYPES).flatMap(([type, privileges]) =>
    privileges.map(privilege => [type, 'public', applier, HAW70_PROVIDER_ROLE, applier,
      privilege, 'false'].join('|'))).sort()
  if (canonical(observed) !== canonical(expected)) fail('provider fixture defaults')
}

/**
 * After the BASELINE deployment: the model actually reached what main ships.
 * Every object in `public` carries exactly the modelled default from the
 * applying role and is effectively reachable, and the named sentinels are
 * present. Without this, a fixture that granted nothing would let the
 * containment check below pass vacuously.
 */
export function assertProviderBaseline(rows: readonly Haw70ProviderAclRow[], applier: string): void {
  if (rows.length === 0) fail('provider baseline non-vacuity')
  const byKey = new Map(rows.map(row => [providerKey(row), row]))
  if (byKey.size !== rows.length) fail('provider baseline duplication')
  for (const sentinel of HAW70_PROVIDER_SENTINELS) {
    if (!byKey.has(providerKey(sentinel))) fail('provider baseline sentinel')
  }
  for (const row of rows) {
    // None of the private objects exists before the candidate.
    if (HAW70_PROVIDER_PRIVATE_OBJECTS.some(target => target.identity === row.identity)) {
      fail('provider baseline private object')
    }
    const privileges = PROVIDER_DEFAULT_PRIVILEGES[row.object_kind]
    if (privileges === undefined) fail('provider baseline object kind')
    if (row.owner !== applier) fail('provider baseline owner')
    if (grantSet(row.provider_grants) !== canonical(privileges.map(p => `${p}/${applier}`).sort())) {
      fail('provider baseline non-vacuity')
    }
    if (row.provider_effective !== true) fail('provider baseline non-vacuity')
  }
}

/**
 * After the CANDIDATE deployment, and again after the repeat deployment through
 * the shared catalog reader:
 *
 *  - every HAW-70 private object exists once, as the kind listed, owned by the
 *    applying role, with NO `service_role` entry from any grantor, no column
 *    grant, and no effective privilege -- its own grants, PUBLIC's, and what
 *    it inherits, which is what `has_*_privilege` answers. A role it could
 *    only SET ROLE to without inheriting is not that answer; the fixture
 *    grants it membership in nothing. The two allowlisted helpers are the one
 *    exception: each holds exactly the default EXECUTE from the applying role;
 *  - the private set derived from the catalog equals the written list, so an
 *    object the correction omitted cannot hide behind a list that omits it too;
 *  - every object the baseline carried keeps its provider grants and its
 *    effective answer EXACTLY, the sentinels included, so the correction did
 *    not sweep beyond the HAW-70 private objects;
 *  - any other object the candidate added keeps the provider default, for the
 *    same reason;
 *  - the database's default-privilege inventory is unchanged.
 */
export function assertProviderContainment(observed: {
  readonly acl: readonly Haw70ProviderAclRow[]
  readonly defaults: readonly Haw70ProviderDefaultRow[]
}, saved: {
  readonly baseline: readonly Haw70ProviderAclRow[]
  readonly defaults: readonly Haw70ProviderDefaultRow[]
}, applier: string): void {
  const byKey = new Map(observed.acl.map(row => [providerKey(row), row]))
  if (byKey.size !== observed.acl.length) fail('provider catalog duplication')

  for (const target of HAW70_PROVIDER_PRIVATE_OBJECTS) {
    const row = byKey.get(providerKey(target))
    if (row === undefined) fail('provider private object presence')
    if (row.owner !== applier) fail('provider private object owner')
    assertPrivateProviderRow(row, applier, 'provider private')
  }
  const derived = observed.acl
    .filter(row => /^public\.tenant_health_/.test(row.identity)
      && row.identity !== 'public.tenant_health_snapshots')
    .map(providerKey).sort()
  if (canonical(derived) !== canonical(HAW70_PROVIDER_PRIVATE_OBJECTS.map(providerKey).sort())) {
    fail('provider private inventory')
  }

  const baselineKeys = new Set(saved.baseline.map(providerKey))
  for (const before of saved.baseline) {
    const after = byKey.get(providerKey(before))
    if (after === undefined) fail('provider grant preservation')
    if (after.owner !== before.owner || after.provider_grants !== before.provider_grants
      || after.provider_column_grants !== before.provider_column_grants
      || after.provider_effective !== before.provider_effective) {
      fail('provider grant preservation')
    }
  }
  const privateKeys = new Set(HAW70_PROVIDER_PRIVATE_OBJECTS.map(providerKey))
  for (const row of observed.acl) {
    const key = providerKey(row)
    if (baselineKeys.has(key) || privateKeys.has(key)) continue
    const privileges = PROVIDER_DEFAULT_PRIVILEGES[row.object_kind]
    if (privileges === undefined
      || grantSet(row.provider_grants) !== canonical(privileges.map(p => `${p}/${applier}`).sort())
      || row.provider_effective !== true) {
      fail('provider grant preservation')
    }
  }

  if (canonical(observed.defaults) !== canonical(saved.defaults)) {
    fail('provider default privileges unchanged')
  }
}

/* ===================== the committed-boundary observer ===================== */

/**
 * WHAT A FINAL CHECK CANNOT SEE. Each HAW-70 migration commits on its own, and
 * other sessions -- a released API still running during a deployment among
 * them -- can use an object from the moment the transaction that created it
 * commits. A failure later in the deployment leaves those commits in place. So
 * the property is not "the end state is restricted" but "EVERY committed state
 * is", including the one a failed later migration leaves behind.
 *
 * Prisma writes its history row for a migration before running the script and
 * again after it, so a row trigger on `public._prisma_migrations` fires at
 * exactly those points, between migrations, with each migration's own
 * transaction either not yet begun or already committed. This observer records
 * the provider answer for every object in `public` at each of those writes,
 * into its own schema, without changing what the deployment runs or how.
 *
 *  - The write that STARTS a migration shows the state committed before it,
 *    which is also the state left behind if that migration then fails: the
 *    aborted-before-final case for every migration, the last one included.
 *  - The write that FINISHES a migration shows the state that migration
 *    committed.
 *
 * It lives outside `public`, so neither the provider default nor any `public`
 * inventory sees it, and it is installed after the baseline deployment and
 * removed before anything else is read, so no other check observes it.
 */
export const HAW70_BOUNDARY_OBSERVER: readonly { readonly name: string; readonly sql: string }[] =
  Object.freeze([
    { name: 'schema', sql: 'CREATE SCHEMA "haw70_boundary_observer"' },
    { name: 'ordinal', sql: 'CREATE SEQUENCE "haw70_boundary_observer"."ordinal"' },
    { name: 'events', sql: `CREATE TABLE "haw70_boundary_observer"."events" (
      "ordinal" bigint PRIMARY KEY, "migration_name" text NOT NULL, "operation" text NOT NULL,
      "finished" boolean NOT NULL, "rolled_back" boolean NOT NULL)` },
    { name: 'acl', sql: `CREATE TABLE "haw70_boundary_observer"."acl" (
      "ordinal" bigint NOT NULL, "object_kind" text NOT NULL, "identity" text NOT NULL,
      "owner" text NOT NULL, "provider_grants" text NOT NULL, "provider_column_grants" integer NOT NULL,
      "provider_effective" boolean)` },
    { name: 'record', sql: `CREATE FUNCTION "haw70_boundary_observer"."record"() RETURNS trigger
      LANGUAGE plpgsql AS $observer$
      DECLARE
        observed_ordinal bigint := pg_catalog.nextval('"haw70_boundary_observer"."ordinal"');
      BEGIN
        INSERT INTO "haw70_boundary_observer"."events"
          ("ordinal", "migration_name", "operation", "finished", "rolled_back")
        VALUES (observed_ordinal, NEW."migration_name", TG_OP, NEW."finished_at" IS NOT NULL,
          NEW."rolled_back_at" IS NOT NULL);
        INSERT INTO "haw70_boundary_observer"."acl"
          ("ordinal", "object_kind", "identity", "owner", "provider_grants",
           "provider_column_grants", "provider_effective")
        SELECT observed_ordinal, observed.object_kind, observed.identity, observed.owner,
          observed.provider_grants, observed.provider_column_grants, observed.provider_effective
        FROM (${HAW70_WITNESS_QUERIES.providerAcl}) AS observed;
        RETURN NULL;
      END
      $observer$` },
    { name: 'trigger', sql: `CREATE TRIGGER "haw70_boundary_observer"
      AFTER INSERT OR UPDATE ON "public"."_prisma_migrations"
      FOR EACH ROW EXECUTE FUNCTION "haw70_boundary_observer"."record"()` },
  ].map(statement => Object.freeze(statement)))

/** Removes the schema and, through its function, the history trigger. */
export const HAW70_BOUNDARY_OBSERVER_REMOVAL = 'DROP SCHEMA "haw70_boundary_observer" CASCADE'

export interface Haw70BoundaryObserverRow {
  readonly schemas: number
  readonly history_triggers: number
}

export interface Haw70ProviderBoundaryRow {
  readonly ordinal: number
  readonly migration_name: string
  readonly operation: string
  readonly finished: boolean
  readonly rolled_back: boolean
  readonly object_kind: string | null
  readonly identity: string | null
  readonly owner: string | null
  readonly provider_grants: string | null
  readonly provider_column_grants: number | null
  readonly provider_effective: boolean | null
}

/** Installed: its schema and exactly one trigger on the history table. Removed: neither. */
export function assertBoundaryObserver(rows: readonly Haw70BoundaryObserverRow[], installed: boolean): void {
  const check = installed ? 'boundary observer installation' : 'boundary observer removal'
  if (rows.length !== 1) fail(check)
  const expected = installed ? 1 : 0
  if (rows[0].schemas !== expected || rows[0].history_triggers !== expected) fail(check)
}

const isPrivateIdentity = (identity: string): boolean =>
  /^public\.tenant_health_/.test(identity) && identity !== 'public.tenant_health_snapshots'

/**
 * EVERY COMMITTED BOUNDARY OF THE CANDIDATE DEPLOYMENT, not only its end:
 *
 *  - coverage: the observed history writes are, in order, exactly the
 *    candidate's additions, each started once, finished before the next one
 *    starts, and none rolled back -- so the boundaries are the real ones and
 *    none is missing;
 *  - at EVERY boundary, every `tenant_health_` object that exists (derived from
 *    the catalog, so an unlisted one is still found) is a listed private
 *    object, owned by the applying role, with no provider entry, no column
 *    grant and no effective privilege -- or, for an allowlisted helper,
 *    exactly the default EXECUTE and nothing else;
 *  - at every boundary, every baseline object keeps its provider answer
 *    exactly, and any other new object keeps the default, so nothing outside
 *    the private set was restricted mid-deployment either;
 *  - NON-VACUITY: each private object first appears at the finish of the
 *    migration that creates it -- absent when that migration started, present
 *    at every later boundary -- so it was observed at its own commit rather
 *    than only at the end.
 */
export function assertProviderBoundaries(rows: readonly Haw70ProviderBoundaryRow[], saved: {
  readonly baseline: readonly Haw70ProviderAclRow[]
  readonly additions: readonly string[]
}, applier: string): void {
  interface Boundary { readonly migration: string; readonly operation: string
    readonly finished: boolean; readonly rolledBack: boolean; readonly acl: Haw70ProviderAclRow[] }
  const byOrdinal = new Map<number, Boundary>()
  for (const row of rows) {
    if (!Number.isInteger(row.ordinal)) fail('provider boundary observation')
    let boundary = byOrdinal.get(row.ordinal)
    if (boundary === undefined) {
      boundary = { migration: row.migration_name, operation: row.operation, finished: row.finished,
        rolledBack: row.rolled_back, acl: [] }
      byOrdinal.set(row.ordinal, boundary)
    } else if (boundary.migration !== row.migration_name || boundary.operation !== row.operation
      || boundary.finished !== row.finished || boundary.rolledBack !== row.rolled_back) {
      fail('provider boundary observation')
    }
    if (row.identity === null) continue
    if (row.object_kind === null || row.owner === null || row.provider_grants === null
      || row.provider_column_grants === null) {
      fail('provider boundary observation')
    }
    boundary.acl.push({ object_kind: row.object_kind, identity: row.identity, owner: row.owner,
      provider_grants: row.provider_grants, provider_column_grants: row.provider_column_grants,
      provider_effective: row.provider_effective })
  }
  const boundaries = [...byOrdinal.entries()].sort((a, b) => a[0] - b[0]).map(entry => entry[1])

  // ---- coverage: the real boundaries, all of them, in order ---------------
  let current = -1
  let finished = false
  for (const boundary of boundaries) {
    if (boundary.rolledBack) fail('provider boundary coverage')
    if (boundary.operation === 'INSERT') {
      if ((current >= 0 && !finished) || boundary.finished) fail('provider boundary coverage')
      current += 1
      finished = false
      if (saved.additions[current] !== boundary.migration) fail('provider boundary coverage')
    } else if (boundary.operation === 'UPDATE') {
      if (current < 0 || saved.additions[current] !== boundary.migration) fail('provider boundary coverage')
      if (finished && !boundary.finished) fail('provider boundary coverage')
      finished = boundary.finished
    } else {
      fail('provider boundary coverage')
    }
  }
  if (saved.additions.length === 0 || current !== saved.additions.length - 1 || !finished) {
    fail('provider boundary coverage')
  }

  // ---- containment and preservation at every boundary ---------------------
  const privateKeys = new Set(HAW70_PROVIDER_PRIVATE_OBJECTS.map(providerKey))
  const baselineKeys = new Set(saved.baseline.map(providerKey))
  const presence = boundaries.map(boundary => {
    const byKey = new Map(boundary.acl.map(row => [providerKey(row), row]))
    if (byKey.size !== boundary.acl.length) fail('provider boundary duplication')
    for (const before of saved.baseline) {
      const after = byKey.get(providerKey(before))
      if (after === undefined || after.owner !== before.owner
        || after.provider_grants !== before.provider_grants
        || after.provider_column_grants !== before.provider_column_grants
        || after.provider_effective !== before.provider_effective) {
        fail('provider boundary preservation')
      }
    }
    for (const row of boundary.acl) {
      const key = providerKey(row)
      if (baselineKeys.has(key)) continue
      if (isPrivateIdentity(row.identity)) {
        if (!privateKeys.has(key)) fail('provider boundary inventory')
        if (row.owner !== applier) fail('provider boundary owner')
        assertPrivateProviderRow(row, applier, 'provider boundary')
        continue
      }
      const privileges = PROVIDER_DEFAULT_PRIVILEGES[row.object_kind]
      if (privileges === undefined
        || grantSet(row.provider_grants) !== canonical(privileges.map(p => `${p}/${applier}`).sort())
        || row.provider_effective !== true) {
        fail('provider boundary preservation')
      }
    }
    return byKey
  })

  // ---- non-vacuity: each object observed at its own commit -----------------
  for (const target of HAW70_PROVIDER_PRIVATE_OBJECTS) {
    const key = providerKey(target)
    const first = presence.findIndex(byKey => byKey.has(key))
    if (first < 0) fail('provider boundary creation')
    const boundary = boundaries[first]
    if (boundary.migration !== target.migration || boundary.operation !== 'UPDATE') {
      fail('provider boundary creation')
    }
    if (presence.slice(first).some(byKey => !byKey.has(key))) fail('provider boundary creation')
  }
}
