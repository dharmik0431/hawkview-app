/**
 * HAW-70 SCALE OCCUPANCY DIAGNOSTIC, R3. NEVER MERGE. REVIEW-ONLY.
 *
 * One additive file for a never-merge child of c65467f. It runs in the
 * registered backend job's "Backend standalone script tests" step of ONE fresh
 * workflow_dispatch of the pinned repository on a non-main branch, and
 * REPRODUCES two scale scenarios on independent, owned fixtures. It does not
 * observe, explain or attribute any historical run.
 *
 * ONE OPERATION RECORD, ONE DEADLINE MODEL. Every database call, connect,
 * close, join and sampler loop is one record in one ledger (`createRun`).
 * Every limit is an absolute instant on one monotonic clock, nested: hard,
 * work inside it, and a step's window (the visibility loop) inside that. An
 * operation or join inherits the earliest of its own bound, the window it
 * runs within and its phase's deadline, and that one limit is checked at
 * admission and again at settlement, so a result observed after it -- after
 * an event-loop stall too -- is late ('late-ok', 'late-error') and grants
 * nothing. A timed-out or late record retires its handle; a later completion
 * is drained and kept as a fault. Timing, error origin, ownership, cleanup
 * and evidence are all read from these records, and ONE function (`decide`)
 * turns them into the verdict.
 *
 * OBSERVATION. Every failed instrument read is kept with its error origin,
 * is a fault, and invalidates its window, so one good sample cannot mask a
 * failed one; gaps are measured between usable samples only; a blocker pid
 * without an activity row is kept as unknown; a short execution that simply
 * finished between two good samples stays an honest, reported miss.
 *
 * FIXTURE A -- the step-12 budget test, reproduced: one observer, the lazy
 * default pg pool behind PrismaPg, 1,003 scopes, the capture EXPLAIN, the
 * serial publication, the frozen functional checks and the frozen occupancy
 * predicate `after <= before + 1`, decided by the frozen statement's own two
 * values. Each boundary runs that frozen read and a composition read in ONE
 * transaction; the composition may explain the frozen value only when the
 * shared snapshot is proven at runtime and every member reconciles.
 *
 * FIXTURE B -- the step-17 fleet: a fresh 1,001-tenant organization, a
 * five-tenant foreign control, one member, the frozen 32/64 event
 * distribution, and three real `TenantsService.serveFleetForIdentity` calls
 * on the production pool configuration. A poll is adjudicated only when its
 * service, identity, currency, history, foreign, rename, timing and evidence
 * prerequisites hold; otherwise it is UNKNOWN, its findings are kept apart,
 * and the polls that depend on it are not run.
 *
 * RELEASE. A fixture's rows are deleted only after its work has joined, its
 * pools and clients are closed, and another session has seen none of its
 * run-scoped sessions remain, by a read that settled inside the visibility
 * window. A release is verified when its rows are proven gone, and clean
 * only when every step of it was also on time. Scenario B needs A's
 * measurement release clean; a later cleanup attempt can make rows safe but
 * never rewrites that first attempt. No backend is ever signalled: a
 * statement that does not stop leaves CLEANUP_UNCERTAIN.
 *
 * VERDICT. NOT_RUN outside the registered fresh dispatch (skipped);
 * CLEANUP_UNCERTAIN when any owned object, session or operation is not
 * proven released; MEASURED only when both scenarios are valid, A's
 * measurement release was clean, no operation was late, timed out or
 * refused, no fault was recorded, nothing is pending and no required detail
 * was lost; otherwise INCOMPLETE. Only
 * MEASURED passes. Scenario outcomes (VALID_NON_REPRODUCTION,
 * OBSERVED_FAILURE, UNKNOWN) are findings inside the evidence; cause is never
 * established.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'

// ---------------------------------------------------------------------------
// PINS. The child must be c65467f plus exactly this file, dispatched from
// this repository on a non-main branch, executing c65467f's bytes for
// everything it mirrors or imports.
// ---------------------------------------------------------------------------
const SELF_PATH = 'backend/scripts/haw70-scale-occupancy-diagnostic.test.mjs'
const SELF_FILE = fileURLToPath(import.meta.url)
const BACKEND = fileURLToPath(new URL('..', import.meta.url))
const REPOSITORY = fileURLToPath(new URL('../..', import.meta.url))
const REPOSITORY_NAME = 'dharmik0431/hawkview-app'
const BASE_COMMIT = 'c65467ffdba3273f3dfc7d25a64961edbad64c7d'
const BASE_TREE = 'a8a3c46de245cf6b106bb855661567798302ba40'
const BACKEND_JOB = 'backend-quality'
const WORKFLOW_NAME = 'Required quality gates'
const WORKFLOW_FILE = '.github/workflows/quality-gates.yml'
const MIGRATION_COUNT = 101
const PUBLICATION_TEST = 'backend/src/tenants/tenant-health-publication.database-integration.test.ts'
const ROLLOUT_TEST = 'backend/src/tenants/tenant-health-rollout-revert.database-integration.test.ts'
const PINNED_BLOBS = Object.freeze({
  [PUBLICATION_TEST]: '1698270155a5aec0861316cfcb0963668002ba6c',
  [ROLLOUT_TEST]: '27302918327807b5d17859d00f88182a2e8e845c',
  'backend/src/tenants/tenant-health-source-publication.ts': '461d6f5eb7cf0973d536671e9a8a0bb20a785d2e',
  'backend/src/tenants/tenants.service.ts': 'e1d6dc51fd29043113e5b5f930b751dc3efb1827',
  'backend/src/tenants/tenant-fleet-response.ts': 'f0648dfb0c9280351f1c37a5a7afa31dac669ec7',
  'backend/src/tenants/tenant-health-audit-evidence.ts': '4e578b379a251f33bfc500350238588e4ea714ac',
  'backend/src/prisma/prisma.service.ts': '003e070eed951683e0eab514a56220b81db3eb29',
  'backend/src/prisma/prisma-utc-session.ts': '3ec0669d43f172ccbb7b2f308a133b9963e7dea4',
  'backend/src/prisma/native-alert-test-database.ts': 'a40ab01fcff886300d5c647e760a071e250e4fd3',
  'backend/src/microsoft/microsoft-consent.service.ts': 'c7035f7a08c2c37d155bfb885620beff17ed0fbf',
  'backend/src/auth/auth.types.ts': 'b04585f4d5db98418b113499d0b1387ef6fd68da',
  '.github/workflows/quality-gates.yml': 'c0f80f4b1286cbdd0176dc99ee3a7628715a75d1',
  '.github/scripts/backend-quality-tests.mjs': '9a7f5f15e78cfbd3e34632b4855ea87bec5f6dae',
  'backend/package-lock.json': 'c7e2a4a8fbecc9c12c25a99c620419aaf611a4e6',
  'backend/tsconfig.json': 'fd2edd6b326f21d2fcdbf9e6c45e3141caf0b06b',
  'backend/prisma/schema.prisma': '7903695cfba7066f2fc0e05456b45c80aeeac754',
  'backend/src/tenants/tenant-health-serving.ts': '7f053c99cdacaa391f9b596d8476af35cac651b7',
  'lib/api/client.ts': '0b929210bab157628ff155c89077d504f53dcf04',
})
const PINNED_VERSIONS = Object.freeze({
  pg: '8.22.0',
  'pg-pool': '3.14.0',
  'pg-protocol': '1.15.0',
  '@prisma/adapter-pg': '7.9.1',
  '@prisma/client': '7.9.1',
  '@prisma/client-runtime-utils': '7.9.1',
  tsx: '4.23.1',
  '@nestjs/common': '11.1.28',
})

// The frozen scale and fixtures (publication test :731, rollout test :1572-1575, :1689-1701).
const A_FLEET = 1_001
const B_FLEET = 1_001
const NOISY = 32
const QUIET_WITH_EVENTS = 64
const RENAMED = 50
const FOREIGN_TENANTS = 5
const NOISY_EVENTS = 501
const QUIET_EVENTS = 3
const SOURCE_AUTHORITY_LIMITATION_KEY = 'evidence-source-authority'
const A_EVALUATED_AT = '2026-11-30T19:00:00.000Z'
/** The console's own request timeout, lib/api/client.ts API_TIMEOUT_MS (pinned by blob above). */
const CONSOLE_TIMEOUT_MS = 15_000
/** The production pool, as `createAdapter()` builds it at c65467f. */
const PRODUCTION_POOL = Object.freeze({ max: 3, onConnect: 'initializePrismaUtcSession' })

/** Session roles. Each session's application_name is `haw70-diag-<run token>-<role>`, unique to one run. */
const ROLES = Object.freeze(['a-observer', 'a-serial', 'b-observer', 'b-seeder', 'b-paged', 'b-sampler', 'cleanup'])
const APP_PREFIX = 'haw70-diag-'

const BUDGET = Object.freeze({
  overallMs: 300_000,
  cleanupReserveMs: 60_000,
  cleanupFloorMs: 500,
  observerStatementMs: 25_000,
  observerBoundMs: 27_000,
  samplerStatementMs: 2_000,
  samplerLoopMs: 31_000,
  sampleIntervalMs: 100,
  maxSamplesPerWindow: 300,
  connectMs: 10_000,
  connectBoundMs: 11_000,
  seedBoundMs: 60_000,
  captureBoundMs: 35_000,
  serialPublicationBoundMs: 90_000,
  pollBoundMs: 60_000,
  joinMs: 8_000,
  closeMs: 8_000,
  releaseVisibleMs: 6_000,
  cleanupStatementMs: 15_000,
})
const EVIDENCE_SCHEMA = 'haw70-scale-occupancy-diagnostic/3'
const EVIDENCE = Object.freeze({ chunkBytes: 8_000, totalBytes: 393_216, marginBytes: 8_192,
  maxOps: 600, maxRows: 200, maxHistogram: 64, maxPlanNodes: 64, maxLedgerEvents: 128 })
const STATS_RELATIONS = Object.freeze(['customer_tenants', 'tenant_health_snapshots',
  'tenant_health_source_authorities', 'tenant_health_source_invalidations'])
/**
 * THE INDEX NAMES A PLAN MAY SHOW, kept exactly: every index and key of the
 * four relations above, each with the c65467f migration that names it
 * (checked at runtime). Any other name is reported as '<unlisted-index>' and
 * is lost detail; no other plan string passes through unlisted.
 */
const PLAN_INDEX_NAMES = Object.freeze({
  customer_tenants_pkey: '20260729182344_customer_tenant_foundation',
  customer_tenants_id_organization_id_key: '20260729182344_customer_tenant_foundation',
  customer_tenants_microsoft_tenant_id_key: '20260729182344_customer_tenant_foundation',
  customer_tenants_organization_id_status_idx: '20260729182344_customer_tenant_foundation',
  tenant_health_snapshots_pkey: '20260813160000_add_tenant_health_snapshots',
  tenant_health_snapshots_organization_tenant_evaluated_at_idx: '20260813160000_add_tenant_health_snapshots',
  tenant_health_snapshots_exact_source_key: '20261109150200_tenant_health_attach_source_key',
  tenant_health_source_authorities_pkey: '20261109150300_tenant_health_source_authority_table',
  tenant_health_source_authorities_exact_pointer_key: '20261109150300_tenant_health_source_authority_table',
  tenant_health_source_invalidations_pkey: '20261130190000_tenant_health_source_invalidation_log',
  tenant_health_source_invalidations_scope_idx: '20261130190000_tenant_health_source_invalidation_log',
})

const LIMITS = Object.freeze([
  'reproduction only: no historical run is observed, explained or attributed',
  'step 14 runs only after step 12 passed, beside other script files, it is neither step 12 nor step 17',
  'pools are the source configurations plus a run-scoped application_name, created here to be ledgered',
  'each A boundary wraps the frozen read and a composition read in one transaction (a deviation)',
  'the shared backend-status snapshot is proven at runtime by the self row, not from server source',
  'scenario A publication bound 90 s here against the frozen 600 s ceiling, slower is INCOMPLETE',
  'no HTTP layer, separate server process or catalog-quiet wait, the authority read follows the call',
  'no backend is signalled, a statement that will not stop leaves CLEANUP_UNCERTAIN',
  'statement-timeout attribution needs English server messages (lc_messages checked at the target)',
  'host pressure is host-wide, no per-process or backend run-queue measurement',
  'statistics counters lag their writers by up to about a second',
  'the final cleanup session cannot observe its own exit',
  'offline controls were authored without being executed by their author',
  'a stalled event loop is detected at settlement, it cannot be prevented, a late result is rejected',
  'the sampler stops at its first failed read, so a window with any failure is invalid, not partial',
])

// ---------------------------------------------------------------------------
// FROZEN SQL, byte-exact. Each literal is copied from the frozen test named
// with it and is checked against that file's bytes before it is used.
// ---------------------------------------------------------------------------
const FROZEN_SQL = Object.freeze({
  A_ORG_INSERT: { file: PUBLICATION_TEST, line: 76, sql: "INSERT INTO organizations (id, name, slug, updated_at)\n    VALUES ($1, 'HAW-70 publication witness', $2, now())" },
  A_TENANT_INSERT: { file: PUBLICATION_TEST, line: 80, sql: "INSERT INTO customer_tenants (id, organization_id, microsoft_tenant_id, updated_at)\n      VALUES ($1, $2, $3, now())" },
  A_RELEASE_ORGANIZATION: { file: PUBLICATION_TEST, line: 68, sql: "DELETE FROM organizations WHERE id = $1" },
  A_RELEASE_INVALIDATIONS: { file: PUBLICATION_TEST, line: 69, sql: "DELETE FROM tenant_health_source_invalidations WHERE organization_id = $1" },
  A_RELEASE_AUTHORITIES: { file: PUBLICATION_TEST, line: 71, sql: "DELETE FROM tenant_health_source_authorities WHERE organization_id = $1" },
  A_FLEET_INSERT: { file: PUBLICATION_TEST, line: 735, sql: "INSERT INTO customer_tenants\n        (id, organization_id, microsoft_tenant_id, updated_at)\n      SELECT gen_random_uuid(), $1, gen_random_uuid(), now()\n        FROM generate_series(1, $2::int)" },
  A_LIVE_SCOPES: { file: PUBLICATION_TEST, line: 740, sql: "SELECT count(*)::text AS count FROM tenant_health_source_authority_state\n        WHERE organization_id = $1 AND live" },
  A_LICENCES: { file: PUBLICATION_TEST, line: 746, sql: "INSERT INTO tenant_licenses (id, organization_id, customer_tenant_id,\n        microsoft_sku_id, sku_part_number, service_plans, updated_at)\n      SELECT gen_random_uuid(), $1, tenant.id, gen_random_uuid(), 'HAW70_BUDGET',\n             '[{\"witness\":\"budget\"}]'::jsonb, now()\n        FROM customer_tenants AS tenant WHERE tenant.organization_id = $1" },
  A_SIZE: { file: PUBLICATION_TEST, line: 753, sql: "SELECT relname, pg_total_relation_size(c.oid)::text AS bytes\n         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace\n        WHERE n.nspname = 'public' AND relname IN\n          ('tenant_health_source_invalidations', 'tenant_health_snapshots',\n           'tenant_health_source_authorities')\n        ORDER BY relname" },
  A_NUMBACKENDS: { file: PUBLICATION_TEST, line: 760, sql: "SELECT numbackends::text AS n FROM pg_stat_database WHERE datname = current_database()" },
  A_CAPTURE_EXPLAIN: { file: PUBLICATION_TEST, line: 775, sql: "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)\n       SELECT state.organization_id::text, state.customer_tenant_id::text,\n              nextval('public.tenant_health_observation_sequence')::text,\n              state.incarnation::text, state.source_revision::text, state.live\n         FROM public.tenant_health_source_authority_state AS state\n        WHERE state.organization_id = ANY($1::uuid[])" },
  A_SNAPSHOT_COUNT: { file: PUBLICATION_TEST, line: 862, sql: "SELECT count(*)::text AS count FROM tenant_health_snapshots WHERE organization_id = $1" },
  A_INVALIDATION_COUNT: { file: PUBLICATION_TEST, line: 866, sql: "SELECT count(*)::text AS count FROM tenant_health_source_invalidations\n        WHERE organization_id = $1" },
  A_POINTED_COUNT: { file: PUBLICATION_TEST, line: 869, sql: "SELECT count(*)::text AS count FROM tenant_health_source_authority_state\n        WHERE organization_id = $1 AND current_snapshot_id IS NOT NULL" },
  B_FLEET_INSERT: { file: ROLLOUT_TEST, line: 1683, sql: "INSERT INTO customer_tenants (id, organization_id, microsoft_tenant_id, display_name, updated_at)\n           SELECT gen_random_uuid(), $1::uuid, gen_random_uuid(), $3 || lpad(n::text, 4, '0'), now()\n             FROM generate_series(1, $2::int) AS n" },
  B_NOISE: { file: ROLLOUT_TEST, line: 1691, sql: "WITH chosen AS (SELECT id FROM customer_tenants WHERE organization_id = $1::uuid\n                            ORDER BY display_name OFFSET $2 LIMIT $3)\n           INSERT INTO directory_audit_logs (id, organization_id, customer_tenant_id, microsoft_audit_id,\n                                             event_date_time, activity_display_name, raw, expires_at)\n           SELECT gen_random_uuid(), $1::uuid, chosen.id, 'haw70-fleet-' || chosen.id::text || '-' || n,\n                  now() - make_interval(secs => n * 60), 'HAW-70 fleet noise', '{}'::jsonb, now() + interval '2 days'\n             FROM chosen CROSS JOIN generate_series(1, $4::int) AS n" },
  B_IDS_OF: { file: ROLLOUT_TEST, line: 1703, sql: "SELECT id::text AS id FROM customer_tenants WHERE organization_id = $1::uuid" },
  B_FLEET_HISTORY: { file: ROLLOUT_TEST, line: 1709, sql: "SELECT count(*) FILTER (WHERE source_incarnation IS NOT NULL)::int AS tagged,\n                  count(*) FILTER (WHERE source_incarnation IS NULL)::int AS untagged\n             FROM tenant_health_snapshots WHERE organization_id = $1::uuid" },
  B_FLEET_AUTHORITY: { file: ROLLOUT_TEST, line: 1718, sql: "SELECT count(*)::int AS scopes,\n                  count(*) FILTER (WHERE state.pending_invalidations = 0 AND state.current_snapshot_id IS NOT NULL\n                    AND EXISTS (SELECT 1 FROM tenant_health_snapshots history\n                                 WHERE history.id = state.current_snapshot_id\n                                   AND history.organization_id = state.organization_id\n                                   AND history.customer_tenant_id = state.customer_tenant_id))::int AS published,\n                  count(*) FILTER (WHERE state.pending_invalidations > 0)::int AS pending\n             FROM tenant_health_source_authority_state state WHERE state.organization_id = $1::uuid" },
  B_FOREIGN_STATE: { file: ROLLOUT_TEST, line: 1729, sql: "SELECT state.customer_tenant_id::text AS id, state.source_revision::text AS revision,\n                    state.pending_invalidations::text AS pending, state.current_snapshot_id::text AS pointer,\n                    (SELECT count(*)::int FROM tenant_health_snapshots history\n                      WHERE history.organization_id = state.organization_id\n                        AND history.customer_tenant_id = state.customer_tenant_id) AS history\n               FROM tenant_health_source_authority_state state WHERE state.organization_id = $1::uuid ORDER BY 1" },
  B_RENAME: { file: ROLLOUT_TEST, line: 2028, sql: "UPDATE customer_tenants SET display_name = display_name || ' (renamed)'\n            WHERE id IN (SELECT id FROM customer_tenants WHERE organization_id = $1::uuid\n                          ORDER BY display_name OFFSET 100 LIMIT $2)" },
  B_RELEASE_INVALIDATIONS: { file: ROLLOUT_TEST, line: 537, sql: "DELETE FROM tenant_health_source_invalidations WHERE organization_id = ANY($1::uuid[])" },
  B_RELEASE_AUTHORITIES: { file: ROLLOUT_TEST, line: 539, sql: "DELETE FROM tenant_health_source_authorities WHERE organization_id = ANY($1::uuid[])" },
})

// ---------------------------------------------------------------------------
// DIAGNOSTIC SQL. Read-only except the scoped release statements. No query
// text, client address, user name or row value is selected into evidence:
// a running statement is compared by md5 inside the server, and only the
// boolean comes back. Nothing here signals a backend.
// ---------------------------------------------------------------------------
/** The session's own identity: pid, start (microseconds since the epoch), name and statement timeout. */
const IDENTITY_SQL = `SELECT a.pid, (extract(epoch FROM a.backend_start) * 1000000)::bigint::text AS "startedUs",
       a.application_name AS app,
       (SELECT setting::int FROM pg_settings WHERE name = 'statement_timeout') AS "statementTimeoutMs"
  FROM pg_stat_activity a WHERE a.pid = pg_backend_pid()`

/** The exact target, read on each observer before it writes. */
const TARGET_SQL = `SELECT current_database() AS database, current_user AS role,
       current_setting('is_superuser') AS superuser,
       current_setting('server_version_num')::int AS version,
       inet_server_port() AS port,
       current_setting('lc_messages') AS "lcMessages",
       current_setting('track_activities') AS "trackActivities",
       (SELECT setting::int FROM pg_settings WHERE name = 'track_activity_query_size') AS "querySize",
       (SELECT coalesce(json_agg(m.migration_name ORDER BY m.migration_name), '[]'::json)
          FROM _prisma_migrations m WHERE m.finished_at IS NOT NULL AND m.rolled_back_at IS NULL) AS applied,
       (SELECT count(*)::int FROM _prisma_migrations m
         WHERE m.finished_at IS NULL OR m.rolled_back_at IS NOT NULL) AS unfinished`

/**
 * THE COMPOSITION READ, run in the same transaction right after the frozen
 * `numbackends` read. The backend-status snapshot is taken on the first
 * access in a transaction and kept to its end, so this statement must see the
 * frozen read's snapshot. `sharedSnapshot` proves it: in a shared snapshot
 * this session's own row still carries the frozen statement ($1 is its md5).
 */
const COMPOSITION_SQL = `SELECT (SELECT d.numbackends::int FROM pg_stat_database d
          WHERE d.datname = current_database()) AS numbackends,
       coalesce((SELECT json_agg(json_build_object(
                   'pid', a.pid, 'leader', a.leader_pid, 'type', a.backend_type, 'app', a.application_name,
                   'state', a.state, 'waitType', a.wait_event_type, 'wait', a.wait_event,
                   'startedUs', (extract(epoch FROM a.backend_start) * 1000000)::bigint::text,
                   'xactAgeMs', round(extract(epoch FROM clock_timestamp() - a.xact_start) * 1000),
                   'stateAgeMs', round(extract(epoch FROM clock_timestamp() - a.state_change) * 1000),
                   'self', a.pid = pg_backend_pid()) ORDER BY a.pid)
                   FROM pg_stat_activity a
                  WHERE a.datid = (SELECT oid FROM pg_database WHERE datname = current_database())),
                '[]'::json) AS backends,
       (SELECT md5(a.query) = $1 FROM pg_stat_activity a WHERE a.pid = pg_backend_pid()) AS "sharedSnapshot"`

/** One sample: the measured session (is it running the measured text?), its blockers, and every other backend. */
const SAMPLE_SQL = `SELECT (SELECT json_build_object(
          'state', a.state, 'waitType', a.wait_event_type, 'wait', a.wait_event,
          'matches', md5(a.query) = $2,
          'blockers', coalesce((SELECT json_agg(json_build_object(
                                   'pid', p.pid, 'seen', b.pid IS NOT NULL, 'leader', b.leader_pid,
                                   'type', b.backend_type, 'app', b.application_name) ORDER BY p.pid)
                                  FROM (SELECT DISTINCT unnest(pg_blocking_pids(a.pid)) AS pid) p
                                  LEFT JOIN pg_stat_activity b ON b.pid = p.pid), '[]'::json))
          FROM pg_stat_activity a WHERE a.pid = $1::int) AS target,
       coalesce((SELECT json_agg(json_build_object(
                   'pid', a.pid, 'leader', a.leader_pid, 'type', a.backend_type, 'app', a.application_name,
                   'state', a.state, 'waitType', a.wait_event_type, 'wait', a.wait_event) ORDER BY a.pid)
                   FROM pg_stat_activity a
                  WHERE a.datid = (SELECT oid FROM pg_database WHERE datname = current_database())
                    AND a.pid <> $1::int AND a.pid <> pg_backend_pid()), '[]'::json) AS others`

/** Planner inputs and maintenance counters of the relations the authority query reads. */
const STATS_SQL = `SELECT c.relname, c.relpages::int AS relpages, c.reltuples::float8 AS reltuples,
       s.n_live_tup::float8 AS live, s.n_dead_tup::float8 AS dead,
       s.n_mod_since_analyze::float8 AS "modSinceAnalyze", s.n_ins_since_vacuum::float8 AS "insSinceVacuum",
       s.vacuum_count::float8 AS vacuums, s.autovacuum_count::float8 AS autovacuums,
       s.analyze_count::float8 AS analyzes, s.autoanalyze_count::float8 AS autoanalyzes
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  LEFT JOIN pg_stat_user_tables s ON s.relid = c.oid
 WHERE n.nspname = 'public' AND c.relname = ANY ($1::text[])
 ORDER BY c.relname`

/** Who the identity is, read from another session: the user, whether enabled, and every membership. */
const AUTHORIZATION_SQL = `SELECT u.id::text AS "user", u.disabled_at IS NULL AS enabled,
       coalesce(json_agg(json_build_object('organization', m.organization_id::text, 'role', m.role::text,
                  'status', m.status::text, 'organizationStatus', o.status::text) ORDER BY m.organization_id)
                FILTER (WHERE m.id IS NOT NULL), '[]'::json) AS memberships
  FROM users u
  LEFT JOIN memberships m ON m.user_id = u.id
  LEFT JOIN organizations o ON o.id = m.organization_id
 WHERE u.auth_provider_user_id = $1
 GROUP BY u.id`
const OWNED_TENANTS_SQL = 'SELECT id::text AS id FROM customer_tenants WHERE organization_id = ANY ($1::uuid[])'
const NAMES_SQL = 'SELECT id::text AS id, display_name AS name FROM customer_tenants WHERE organization_id = $1::uuid'
/** The frozen rename's own subquery (rollout test :2029-2030), read before the rename. */
const RENAME_TARGETS_SQL = `SELECT id::text AS id FROM customer_tenants WHERE organization_id = $1::uuid
  ORDER BY display_name OFFSET 100 LIMIT $2`
const EXPLAIN_ANALYZE_PREFIX = 'EXPLAIN (ANALYZE, BUFFERS, SETTINGS, FORMAT JSON) '
const EXPLAIN_PLAN_PREFIX = 'EXPLAIN (SETTINGS, FORMAT JSON) '

/**
 * WRITERS STOPPED, seen from another session: any session carrying one of
 * the fixture's run-scoped names, any of its instruments by (pid, start), or
 * any parallel worker led by one of its pids. Over-inclusion fails closed.
 */
const SESSIONS_SQL = `SELECT count(*)::int AS n FROM pg_stat_activity a
 WHERE a.pid <> pg_backend_pid()
   AND (a.application_name = ANY ($1::text[])
        OR (a.pid::text || '@' || (extract(epoch FROM a.backend_start) * 1000000)::bigint::text) = ANY ($2::text[])
        OR a.leader_pid = ANY ($3::int[]))`
const RELEASE_ORGANIZATIONS_SQL = 'DELETE FROM organizations WHERE id = ANY ($1::uuid[])'
const RELEASE_USERS_SQL = 'DELETE FROM users WHERE id = ANY ($1::uuid[])'
const RESIDUE_COLUMNS_SQL = `SELECT c.relname::text AS relation, a.attname::text AS "column"
  FROM pg_attribute a
  JOIN pg_class c ON c.oid = a.attrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped
   AND a.attname = ANY ($1::text[])
 ORDER BY c.relname, a.attname`
const RESIDUE_KEYS = Object.freeze({ organization_id: 'organizations', customer_tenant_id: 'tenants', user_id: 'users' })
const RESIDUE_IDENTITIES = Object.freeze([
  ['organizations', 'id', 'organizations'],
  ['customer_tenants', 'id', 'tenants'],
  ['users', 'id', 'users'],
  ['memberships', 'id', 'memberships'],
])

// ---------------------------------------------------------------------------
// FAILURES AND THEIR ORIGIN. No raw error message, SQL text or value leaves
// this file. An error is classified ONCE, when its operation settles, into
// an origin and a fixed code:
//   server      an installed pg DatabaseError (checked by identity, not by
//               shape) carrying a SQLSTATE; 57014 is split by its exact
//               message and the session's own statement_timeout;
//   prisma      an installed PrismaClientKnownRequestError (a wrapped server
//               code is kept beside it, never promoted to `server`);
//   service     a Nest HttpException thrown by the service;
//   driver      a socket error code or one of pg's own client messages;
//   deadline    this file's admission or settlement rules;
//   diagnostic  this file's own guards; assertion; otherwise unknown.
// ---------------------------------------------------------------------------
class DiagnosticFailure extends Error {
  constructor(code, detail = []) {
    super(`HAW70 scale diagnostic: ${code}${detail.length > 0 ? ` [${detail.join('; ')}]` : ''}`)
    this.name = 'DiagnosticFailure'
    this.code = code
    this.detail = detail
  }
}
class DeadlineRefused extends Error {
  constructor(record) {
    super(`HAW70 scale diagnostic: ${record.label} refused (${record.code})`)
    this.name = 'DeadlineRefused'
    this.code = 'deadline-refused'
    this.record = record
  }
}
class DeadlineExceeded extends Error {
  constructor(record) {
    super(`HAW70 scale diagnostic: ${record.label} ${record.outcome} after ${Math.round(record.budgetMs)} ms`)
    this.name = 'DeadlineExceeded'
    this.code = 'deadline-exceeded'
    this.record = record
  }
}
/** An operation that settled on time with an error. Carries its record, never the original error. */
class OperationFailed extends Error {
  constructor(record) {
    super(`HAW70 scale diagnostic: ${record.label} failed (${record.origin} ${record.code})`)
    this.name = 'OperationFailed'
    this.code = 'operation-failed'
    this.record = record
  }
}

const SAFE_TEXT = /^[A-Za-z0-9 _.:/()+,=<>|-]*$/
/** A string fit for evidence: short, plain characters only, otherwise a marker. Null stays null. */
function safeText(value, max = 64) {
  if (value === null || value === undefined) return null
  const text = String(value)
  return text.length <= max && SAFE_TEXT.test(text) ? text : '<redacted>'
}
/** A finite number, or null. Null, undefined, '' and non-numeric values are null, never 0. */
function safeNumber(value) {
  if (value === null || value === undefined) return null
  if (typeof value === 'string' && !/^-?[0-9]+(\.[0-9]+)?(e[+-]?[0-9]+)?$/i.test(value.trim())) return null
  if (typeof value !== 'number' && typeof value !== 'string' && typeof value !== 'bigint') return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

const SQLSTATE = /^[0-9A-Z]{5}$/
const STATEMENT_TIMEOUT_MESSAGE = 'canceling statement due to statement timeout'
const USER_CANCEL_MESSAGE = 'canceling statement due to user request'
/** pg 8.22.0's own client errors (client.js), by exact message. */
const DRIVER_MESSAGES = new Map([
  ['Connection terminated', 'connection-terminated'],
  ['Connection terminated unexpectedly', 'connection-terminated-unexpectedly'],
  ['timeout expired', 'connect-timeout'],
  ['Query read timeout', 'query-read-timeout'],
  ['Client was closed and is not queryable', 'client-closed'],
  ['Client has encountered a connection error and is not queryable', 'client-broken'],
  ['Client has already been connected. You cannot reuse a client.', 'client-reused'],
])

/** The installed classes the classifier checks identity against; filled once the runtime is loaded. */
function emptyClasses() {
  return { DatabaseError: null, PrismaKnownError: null, HttpException: null }
}

/**
 * The origin of one error. `elapsedMs` is the operation's own issue-to-settle
 * time and `statementTimeoutMs` the session's verified statement_timeout: a
 * 57014 is a statement timeout only with the exact server message AND an
 * elapsed time that reached the timeout.
 */
function classifyError(error, classes, { elapsedMs = null, statementTimeoutMs = null } = {}) {
  const result = { origin: 'unknown', code: null, sqlState: null, timeoutKind: null, wrapped: null }
  if (error instanceof DeadlineRefused || error instanceof DeadlineExceeded) {
    return { ...result, origin: 'deadline', code: error.code }
  }
  if (error instanceof OperationFailed) {
    const { origin, code, sqlState, timeoutKind, wrapped } = error.record
    return { origin, code, sqlState, timeoutKind, wrapped }
  }
  if (error instanceof DiagnosticFailure) return { ...result, origin: 'diagnostic', code: error.code }
  if (error instanceof assert.AssertionError) return { ...result, origin: 'assertion', code: 'assertion' }
  const code = error !== null && typeof error === 'object' && typeof error.code === 'string' ? error.code : null
  if (typeof classes.DatabaseError === 'function' && error instanceof classes.DatabaseError
    && code !== null && SQLSTATE.test(code) && typeof error.severity === 'string') {
    const server = { ...result, origin: 'server', code: `sqlstate:${code}`, sqlState: code }
    if (code === '57014') {
      if (error.message === STATEMENT_TIMEOUT_MESSAGE) {
        server.timeoutKind = Number.isFinite(elapsedMs) && Number.isInteger(statementTimeoutMs)
          && statementTimeoutMs > 0 && elapsedMs >= statementTimeoutMs ? 'statement-timeout' : 'statement-timeout-early'
      } else {
        server.timeoutKind = error.message === USER_CANCEL_MESSAGE ? 'cancel-request' : 'cancel-other'
      }
    }
    return server
  }
  if (typeof classes.PrismaKnownError === 'function' && error instanceof classes.PrismaKnownError
    && code !== null && /^P[0-9]{4}$/.test(code)) {
    const cause = error.meta?.driverAdapterError?.cause
    const original = cause !== null && typeof cause === 'object' ? cause.originalCode : null
    return { ...result, origin: 'prisma', code: `prisma:${code}`,
      wrapped: typeof original === 'string' && SQLSTATE.test(original) ? `sqlstate:${original}` : null }
  }
  if (typeof classes.HttpException === 'function' && error instanceof classes.HttpException) {
    const status = typeof error.getStatus === 'function' ? error.getStatus() : null
    return { ...result, origin: 'service', code: `http:${Number.isInteger(status) ? status : 'unknown'}` }
  }
  if (code !== null && /^E[A-Z0-9_]{2,}$/.test(code)) return { ...result, origin: 'driver', code: `socket:${code}` }
  if (error instanceof Error && DRIVER_MESSAGES.has(error.message)) {
    return { ...result, origin: 'driver', code: `driver:${DRIVER_MESSAGES.get(error.message)}` }
  }
  const name = error !== null && typeof error === 'object' ? error.name : typeof error
  return { ...result, code: `error:${safeText(name, 40) ?? 'unknown'}` }
}

/** A failure for evidence: origin, code and the operation that carried it. Detail only from this file's labels. */
function failureRecord(error, classes = emptyClasses()) {
  const { origin, code } = classifyError(error, classes)
  return { origin, code, op: error?.record?.id ?? null,
    detail: error instanceof DiagnosticFailure ? error.detail.map(item => safeText(item, 80)) : [] }
}

/** Git's blob id of these bytes, as `git hash-object` computes it. */
function gitBlobId(bytes) {
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
}
function sha256(text) {
  return createHash('sha256').update(text).digest('hex')
}
function md5(text) {
  return createHash('md5').update(text).digest('hex')
}

// ---------------------------------------------------------------------------
// THE RUN: ONE MONOTONIC DEADLINE MODEL. Every limit is an absolute instant
// on one monotonic clock, and every deadline is nested: `hard` is the run's,
// `work` is `hard` less the cleanup reserve, and a step (a visibility window)
// is a child that can never outlive its parent. An operation and a join each
// inherit their limit from a deadline -- the earliest of their own bound, the
// deadline they run within and their phase's deadline -- and that one limit
// is checked twice: at admission (it must leave enough time) and at
// settlement (the result must be observed by it). A result observed after
// its limit is late and rejected, whichever callback ran first and however
// long the event loop stalled; nothing late can grant anything. A timed-out
// or late operation retires its handle, and a completion after the timeout
// is drained and kept as a fault. Work and cleanup are pending in separate
// sets and joined separately; every join is kept.
// ---------------------------------------------------------------------------
function appName(token, role) {
  assert.ok(/^[0-9a-f]{8}$/.test(token) && ROLES.includes(role), 'run-scoped session name')
  return `${APP_PREFIX}${token}-${role}`
}

const BAD_OUTCOMES = Object.freeze(['timeout', 'late-ok', 'late-error', 'refused'])

function createRun({ overallMs, reserveMs, classes, now = () => performance.now() }) {
  assert.ok(overallMs > reserveMs && reserveMs > 0, 'the cleanup reserve must fit inside the deadline')
  const startedAt = now()
  const ops = []
  const handles = []
  const faults = []
  const joins = []
  const pending = { work: new Map(), cleanup: new Map() }
  const rel = (at) => Math.round((at - startedAt) * 10) / 10
  const ms = (span) => Math.round(span * 10) / 10

  /** A deadline: an absolute limit that is never later than its parent's. */
  const make = (name, limit, parent) => Object.freeze({ name, limit, parent: parent?.name ?? null,
    left: () => limit - now() })
  const hard = make('hard', startedAt + overallMs, null)
  const work = make('work', hard.limit - reserveMs, hard)
  const deadline = (name, spanMs, parent = hard) => make(name, Math.min(now() + spanMs, parent.limit), parent)

  /** A handle is owned from the moment it is registered: before its pool or client exists. */
  const handle = ({ name, kind, fixture, app = null, statementTimeoutMs = null }) => {
    const record = { name, kind, fixture, app, statementTimeoutMs, state: kind === 'pool' ? 'open' : 'registered',
      pid: null, startedUs: null, retiredBy: null, endIssued: false, faults: 0, client: null, owned: null }
    handles.push(record)
    return record
  }
  const retire = (target, record) => {
    if (target !== null && target.state !== 'closed' && target.state !== 'retired') {
      target.state = 'retired'
      target.retiredBy = record.id
    }
  }
  /** An asynchronous fault: an error event, a failed instrument read, a drained late completion. Origin kept. */
  const fault = (target, kind, error, { breaks = false, op = null } = {}) => {
    const { origin, code } = error === null ? { origin: null, code: null } : classifyError(error, classes)
    faults.push({ kind, handle: target?.name ?? null, origin, code, op, atMs: rel(now()) })
    if (target !== null) {
      target.faults += 1
      if (breaks && (target.state === 'open' || target.state === 'registered')) target.state = 'failed'
    }
  }
  const admits = (target, allow) => {
    if (allow === 'close') return target.state !== 'closed'
    if (allow === 'connect') return target.state === 'registered'
    return target.state === 'open'
  }

  /**
   * ONE OPERATION. Its limit is the earliest of `at + boundMs`, the deadline
   * it runs `within` and its phase's deadline. Admission: `fit: 'whole'`
   * (work's default) needs the whole bound before that limit, `fit: 'floor'`
   * (cleanup's default) needs at least min(bound, cleanupFloorMs). `start`
   * runs only if admitted; the promise resolves with its value only if it
   * settled by the limit.
   */
  const op = (spec, start) => {
    const { label, phase = 'work', handle: target = null, boundMs, allow = null } = spec
    const at = now()
    const phaseDeadline = phase === 'cleanup' ? hard : work
    const within = spec.within ?? phaseDeadline
    const fit = spec.fit ?? (phase === 'cleanup' ? 'floor' : 'whole')
    const record = { id: ops.length + 1, label, phase, within: within?.name ?? null, handle: target?.name ?? null,
      fixture: target?.fixture ?? spec.fixture ?? null, atMs: rel(at), boundMs, budgetMs: null, limitAtMs: null,
      elapsedMs: null, outcome: 'pending', origin: null, code: null, sqlState: null, timeoutKind: null, wrapped: null,
      lateCode: null, drained: null, drainedAtMs: null }
    ops.push(record)
    if (typeof spec.onRecord === 'function') spec.onRecord(record)
    const ceiling = Math.min(within?.limit ?? -Infinity, phaseDeadline.limit)
    const left = ceiling - at
    let refusal = null
    if (phase !== 'work' && phase !== 'cleanup') refusal = 'phase'
    else if (!(boundMs > 0)) refusal = 'bound'
    else if (fit !== 'whole' && fit !== 'floor') refusal = 'fit'
    else if (fit === 'whole' ? !(left >= boundMs) : !(left >= Math.min(boundMs, BUDGET.cleanupFloorMs))) {
      refusal = `deadline:${within?.name ?? 'none'}`
    } else if (target !== null && !admits(target, allow)) refusal = `handle-${target.state}`
    if (refusal !== null) {
      Object.assign(record, { outcome: 'refused', origin: 'deadline', code: `refused:${refusal}` })
      return Promise.reject(new DeadlineRefused(record))
    }
    const limit = Math.min(at + boundMs, ceiling)
    record.budgetMs = Math.round(limit - at)
    record.limitAtMs = rel(limit)
    const context = (settledAt) => ({ elapsedMs: settledAt - at, statementTimeoutMs: target?.statementTimeoutMs ?? null })
    const running = Promise.resolve().then(start)
    const tracked = running.then(() => undefined, () => undefined)
    pending[phase].set(tracked, record)
    tracked.then(() => pending[phase].delete(tracked))
    return new Promise((resolve, reject) => {
      let decided = false
      const timer = setTimeout(() => {
        if (decided) return
        decided = true
        Object.assign(record, { outcome: 'timeout', origin: 'deadline', code: 'deadline-exceeded',
          elapsedMs: ms(now() - at) })
        retire(target, record)
        reject(new DeadlineExceeded(record))
      }, Math.max(1, Math.ceil(limit - at)))
      const settle = (ok, payload) => {
        const settledAt = now()
        if (decided) {
          // The timer already rejected this operation: drain the completion, keep it as a fault.
          record.drained = ok ? 'ok' : classifyError(payload, classes, context(settledAt)).code
          record.drainedAtMs = rel(settledAt)
          fault(target, 'late-completion', null, { op: record.id })
          return
        }
        decided = true
        clearTimeout(timer)
        record.elapsedMs = ms(settledAt - at)
        if (settledAt > limit) {
          // Observed after its limit, whichever callback ran first: rejected, handle retired.
          Object.assign(record, { outcome: ok ? 'late-ok' : 'late-error', origin: 'deadline',
            code: 'deadline-exceeded', lateCode: ok ? null : classifyError(payload, classes, context(settledAt)).code })
          retire(target, record)
          reject(new DeadlineExceeded(record))
          return
        }
        if (ok) {
          record.outcome = 'ok'
          if (target !== null && allow === 'connect') target.state = 'open'
          resolve(payload)
          return
        }
        Object.assign(record, { outcome: 'error', ...classifyError(payload, classes, context(settledAt)) })
        if (target !== null && (allow === 'connect' || record.origin === 'driver') && target.state !== 'closed') {
          target.state = 'failed'
        }
        reject(new OperationFailed(record))
      }
      running.then(value => settle(true, value), error => settle(false, error))
    })
  }

  /**
   * ONE JOIN of a phase's pending operations, under the same model: its
   * limit is the earliest of `at + waitMs`, its deadline and `hard`. It is
   * joined only if the set is observed empty BY that limit; a set that
   * empties later is 'late', never joined. Every join is kept.
   */
  const join = async (phase, waitMs, label, within = hard) => {
    const at = now()
    const limit = Math.min(at + waitMs, within.limit, hard.limit)
    const map = pending[phase]
    const entry = { label, phase, within: within.name, atMs: rel(at), limitAtMs: rel(limit), pendingAtStart: map.size,
      observedAtMs: null, outcome: null, joined: false, remaining: [] }
    if (!(limit >= at)) {
      entry.outcome = 'refused'
    } else if (map.size > 0) {
      let timer
      await Promise.race([Promise.allSettled([...map.keys()]),
        new Promise(resolve => { timer = setTimeout(resolve, Math.max(1, Math.ceil(limit - at))) })])
      clearTimeout(timer)
    }
    const observedAt = now()
    entry.observedAtMs = rel(observedAt)
    entry.remaining = [...map.values()].map(record => record.id)
    entry.joined = entry.outcome === null && entry.remaining.length === 0 && observedAt <= limit
    entry.outcome ??= entry.joined ? 'joined' : entry.remaining.length > 0 ? 'pending' : 'late'
    joins.push(entry)
    return entry
  }

  return {
    startedAt,
    hardAt: hard.limit,
    workAt: work.limit,
    hard,
    work,
    deadline,
    now,
    rel,
    handle,
    op,
    join,
    fault,
    pendingIds: () => [...pending.work.values(), ...pending.cleanup.values()].map(record => record.id),
    lastId: () => ops.length,
    opsAfter: (id) => ops.slice(id).map(record => ({ ...record })),
    handles: () => [...handles],
    /** Every record the decision reads, in a form fit for evidence. */
    ledger: () => ({
      startedAt: 0,
      workAtMs: rel(work.limit),
      hardAtMs: rel(hard.limit),
      ops: ops.map(record => ({ ...record })),
      handles: handles.map(({ name, kind, fixture, state, retiredBy, endIssued, faults: count }) =>
        ({ name, kind, fixture, state, retiredBy, endIssued, faults: count })),
      faults: faults.map(item => ({ ...item })),
      joins: joins.map(item => ({ ...item, remaining: [...item.remaining] })),
      pending: [...pending.work.values(), ...pending.cleanup.values()].map(record => record.id),
    }),
  }
}

// ---------------------------------------------------------------------------
// REGISTRATION, from the environment and the event payload alone, before
// anything is loaded or connected. Anything but an explicitly fresh dispatch
// is NOT_RUN; inside one, the repository, the non-main branch, the workflow
// file at that ref and the dispatched commit are pinned, and every mismatch
// refuses.
// ---------------------------------------------------------------------------
function registration(environment, readEvent = (path) => readFileSync(path, 'utf8')) {
  if (environment.GITHUB_ACTIONS !== 'true') return { state: 'not-run', reason: 'not GitHub Actions' }
  if (environment.GITHUB_EVENT_NAME !== 'workflow_dispatch') return { state: 'not-run', reason: 'not a workflow_dispatch' }
  let event
  try {
    event = JSON.parse(readEvent(environment.GITHUB_EVENT_PATH))
  } catch {
    return { state: 'refuse', reason: 'dispatch payload unreadable' }
  }
  if (event?.inputs?.migration_profile !== 'fresh') {
    return { state: 'not-run', reason: 'migration_profile is not explicitly fresh' }
  }
  const refusals = []
  const ref = environment.GITHUB_REF
  const branch = typeof ref === 'string' && /^refs\/heads\/[A-Za-z0-9._/-]+$/.test(ref)
    ? ref.slice('refs/heads/'.length) : null
  if (environment.GITHUB_REPOSITORY !== REPOSITORY_NAME) refusals.push('not the pinned repository')
  if (event?.repository?.full_name !== REPOSITORY_NAME) refusals.push('payload names another repository')
  if (environment.GITHUB_REF_TYPE !== 'branch' || branch === null) refusals.push('not dispatched from a branch')
  else if (branch === 'main') refusals.push('dispatched from main')
  if (branch !== null && environment.GITHUB_REF_NAME !== branch) refusals.push('ref name differs from the ref')
  if (event?.ref !== ref) refusals.push('payload ref differs from the ref')
  if (environment.GITHUB_WORKFLOW_REF !== `${REPOSITORY_NAME}/${WORKFLOW_FILE}@${ref}`) {
    refusals.push('not the pinned workflow file at the dispatched ref')
  }
  const sha = environment.GITHUB_SHA
  if (!/^[0-9a-f]{40}$/.test(sha ?? '')) refusals.push('no dispatched commit')
  else if (environment.GITHUB_WORKFLOW_SHA !== sha) refusals.push('workflow commit differs from the dispatched commit')
  if (environment.RUNNER_ENVIRONMENT !== 'github-hosted') refusals.push('runner is not github-hosted')
  if (environment.GITHUB_JOB !== BACKEND_JOB) refusals.push('not the backend job')
  if (environment.GITHUB_WORKFLOW !== WORKFLOW_NAME) refusals.push('not the provisioning workflow')
  if (environment.TZ !== 'UTC') refusals.push('process is not UTC')
  if (environment.HAWKVIEW_RUN_DATABASE_INTEGRATION_TESTS !== '1') refusals.push('no disposable database opt-in')
  if (environment.HAWKVIEW_CI_DISPOSABLE_POSTGRES !== '1') refusals.push('no disposable service marker')
  return refusals.length === 0 ? { state: 'run', reason: 'registered fresh dispatch', branch }
    : { state: 'refuse', reason: refusals.join('; ') }
}

// ---------------------------------------------------------------------------
// SOURCE. HEAD is the dispatched commit, c65467f plus exactly this file, and
// every pinned file in the working tree is c65467f's bytes. Git runs with
// GIT_* removed from its environment, so no variable can redirect it.
// ---------------------------------------------------------------------------
function gitEnvironment(environment) {
  const kept = {}
  for (const [key, value] of Object.entries(environment)) if (!key.startsWith('GIT_')) kept[key] = value
  return { ...kept, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' }
}
function git(args) {
  const result = spawnSync('/usr/bin/git', ['-C', REPOSITORY, ...args],
    { encoding: 'utf8', env: gitEnvironment(process.env), maxBuffer: 4 * 1024 * 1024, timeout: 20_000 })
  if (result.status !== 0 || result.error) throw new DiagnosticFailure('git-failed', [args[0]])
  return result.stdout
}

function verifySource(environment) {
  const failures = []
  const check = (label, condition) => { if (!condition) failures.push(label) }
  const head = git(['rev-parse', '--verify', 'HEAD^{commit}']).trim()
  check('head is the dispatched and workflow commit', head === environment.GITHUB_SHA
    && head === environment.GITHUB_WORKFLOW_SHA)
  const parents = git(['rev-list', '--parents', '-n', '1', 'HEAD']).trim().split(' ')
  check('head has exactly one parent, the base', parents.length === 2 && parents[1] === BASE_COMMIT)
  check('base tree', git(['rev-parse', '--verify', `${BASE_COMMIT}^{tree}`]).trim() === BASE_TREE)
  const diff = git(['diff', '--name-status', '--no-renames', BASE_COMMIT, 'HEAD'])
  check('the child adds exactly this file', diff === `A\t${SELF_PATH}\n`)
  const committedSelf = git(['rev-parse', '--verify', `HEAD:${SELF_PATH}`]).trim()
  check('the running file is the committed file', gitBlobId(readFileSync(SELF_FILE)) === committedSelf)
  for (const [path, blob] of Object.entries(PINNED_BLOBS)) {
    let bytes
    try { bytes = readFileSync(join(REPOSITORY, path)) } catch { bytes = null }
    check(`pinned ${path}`, bytes !== null && gitBlobId(bytes) === blob)
  }
  const committedMigrations = git(['ls-tree', '--name-only', `${BASE_COMMIT}:backend/prisma/migrations`])
    .split('\n').filter(name => name !== '' && name !== 'migration_lock.toml').sort()
  const workingMigrations = readdirSync(join(BACKEND, 'prisma', 'migrations'), { withFileTypes: true })
    .filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
  check('committed migration count', committedMigrations.length === MIGRATION_COUNT)
  check('working migrations are the committed ones',
    JSON.stringify(workingMigrations) === JSON.stringify(committedMigrations))
  for (const [name, version] of Object.entries(PINNED_VERSIONS)) {
    let installed = null
    try { installed = JSON.parse(readFileSync(join(BACKEND, 'node_modules', name, 'package.json'), 'utf8')).version } catch { /* absent */ }
    check(`installed ${name}`, installed === version)
  }
  if (failures.length > 0) throw new DiagnosticFailure('source-guard', failures)
  return { head: head.slice(0, 12), migrations: committedMigrations }
}

/** Every statement whose running text is compared by md5 must fit the activity buffer untruncated. */
const MEASURED_TEXT_BYTES = () => Math.max(
  Buffer.byteLength(FROZEN_SQL.A_NUMBACKENDS.sql),
  Buffer.byteLength(FROZEN_SQL.B_FLEET_AUTHORITY.sql),
  Buffer.byteLength(EXPLAIN_ANALYZE_PREFIX + FROZEN_SQL.B_FLEET_AUTHORITY.sql))

/**
 * TARGET, on each observer before it writes: the exact disposable database,
 * a superuser session (every backend and row visible), PostgreSQL 16, the
 * committed migrations exactly, English server messages (57014 attribution
 * reads them), and activity tracking that keeps the measured texts whole.
 */
function verifyTarget(row, migrations) {
  const failures = []
  if (row?.database !== 'hawkview_ci') failures.push('database')
  if (row?.role !== 'hawkview_ci') failures.push('role')
  if (row?.superuser !== 'on') failures.push('not superuser')
  if (!(row?.version >= 160000 && row?.version < 170000)) failures.push('server is not PostgreSQL 16')
  if (row?.port !== 5432) failures.push('port')
  if (typeof row?.lcMessages !== 'string'
    || !/^(C|POSIX|C\.(UTF-8|utf8)|en_[A-Z]{2}(\.(UTF-8|utf8))?)$/.test(row.lcMessages)) failures.push('lc_messages')
  if (row?.trackActivities !== 'on') failures.push('track_activities')
  if (!(Number.isInteger(row?.querySize) && row.querySize > MEASURED_TEXT_BYTES())) failures.push('activity size')
  if (row?.unfinished !== 0) failures.push('unfinished or rolled-back migrations')
  const applied = Array.isArray(row?.applied) ? [...row.applied].sort() : null
  if (applied === null || JSON.stringify(applied) !== JSON.stringify(migrations)) failures.push('applied migrations')
  if (failures.length > 0) throw new DiagnosticFailure('target-guard', failures)
  return { version: row.version, migrations: applied.length, lcMessages: safeText(row.lcMessages, 24) }
}

/** FROZEN SQL, located: each literal occurs in its pinned source with an occurrence on the declared line. */
function occurrenceLines(source, text) {
  const lines = []
  for (let index = source.indexOf(text); index !== -1; index = source.indexOf(text, index + 1)) {
    lines.push(source.slice(0, index).split('\n').length)
  }
  return lines
}
function verifyFrozenSql(readSource = (path) => readFileSync(join(REPOSITORY, path), 'utf8')) {
  const sources = new Map()
  const failures = []
  for (const [name, entry] of Object.entries(FROZEN_SQL)) {
    if (!sources.has(entry.file)) sources.set(entry.file, readSource(entry.file))
    if (!occurrenceLines(sources.get(entry.file), entry.sql).includes(entry.line)) failures.push(name)
  }
  if (failures.length > 0) throw new DiagnosticFailure('frozen-sql', failures)
  return Object.keys(FROZEN_SQL).length
}
/** Each kept plan index name occurs, quoted, in the c65467f migration pinned beside it. */
function verifyIndexNames(readSource = (path) => readFileSync(join(REPOSITORY, path), 'utf8')) {
  const failures = []
  for (const [name, migration] of Object.entries(PLAN_INDEX_NAMES)) {
    let source = ''
    try { source = readSource(`backend/prisma/migrations/${migration}/migration.sql`) } catch { /* fails below */ }
    if (!/^[a-z0-9_]{1,63}$/.test(name) || !source.includes(`"${name}"`)) failures.push(name)
  }
  if (failures.length > 0) throw new DiagnosticFailure('index-names', failures)
  return Object.keys(PLAN_INDEX_NAMES).length
}

// ---------------------------------------------------------------------------
// LOADING. One tsx namespace for every module, the drivers included, so the
// Pool this file constructs is the class the adapter recognises, the Logger
// it overrides is the one the service logs through, and the error classes
// the classifier checks are the ones the drivers throw. Each identity is
// checked, not assumed.
// ---------------------------------------------------------------------------
async function loadRuntime(classes) {
  const { register } = await import('tsx/esm/api')
  const api = register({ namespace: 'haw70-scale-diagnostic-r2', tsconfig: join(BACKEND, 'tsconfig.json') })
  const from = pathToFileURL(join(BACKEND, 'src', 'prisma', 'prisma.service.ts')).href
  const pgEntry = pathToFileURL(join(BACKEND, 'node_modules', 'pg', 'lib', 'index.js')).href
  const load = (path) => api.import(pathToFileURL(join(BACKEND, path)).href, import.meta.url)
  const pgModule = await api.import('pg', from)
  const protocolModule = await api.import('pg-protocol', pgEntry)
  const adapterModule = await api.import('@prisma/adapter-pg', from)
  const nest = await api.import('@nestjs/common', from)
  const runtime = {
    pg: pgModule.default ?? pgModule,
    protocol: protocolModule.default ?? protocolModule,
    PrismaPg: adapterModule.PrismaPg,
    Logger: nest.Logger,
    HttpException: nest.HttpException,
    disposable: await load('src/prisma/native-alert-test-database.ts'),
    prismaService: await load('src/prisma/prisma.service.ts'),
    utc: await load('src/prisma/prisma-utc-session.ts'),
    client: await load('src/generated/prisma/client.ts'),
    publication: await load('src/tenants/tenant-health-source-publication.ts'),
    consent: await load('src/microsoft/microsoft-consent.service.ts'),
    tenants: await load('src/tenants/tenants.service.ts'),
  }
  const failures = []
  const DatabaseError = runtime.pg?.DatabaseError
  if (typeof runtime.pg?.Pool !== 'function' || typeof runtime.pg?.Client !== 'function') failures.push('pg')
  if (typeof DatabaseError !== 'function' || DatabaseError !== runtime.protocol?.DatabaseError
    || Object.getPrototypeOf(DatabaseError) !== Error || DatabaseError.name !== 'DatabaseError') {
    failures.push('pg DatabaseError is not pg-protocol 1.15.0 DatabaseError')
  }
  const KnownError = runtime.client?.Prisma?.PrismaClientKnownRequestError
  if (typeof KnownError !== 'function' || !(KnownError.prototype instanceof Error)
    || KnownError.name !== 'PrismaClientKnownRequestError') failures.push('Prisma known-request error')
  if (typeof runtime.HttpException !== 'function' || !(runtime.HttpException.prototype instanceof Error)) {
    failures.push('HttpException')
  }
  if (typeof runtime.PrismaPg !== 'function') failures.push('adapter')
  if (typeof runtime.Logger?.overrideLogger !== 'function') failures.push('logger')
  for (const [label, value] of [
    ['assertDisposableTestDatabase', runtime.disposable.assertDisposableTestDatabase],
    ['createAdapter', runtime.prismaService.createAdapter],
    ['initializePrismaUtcSession', runtime.utc.initializePrismaUtcSession],
    ['PrismaClient', runtime.client.PrismaClient],
    ['captureSourceObservations', runtime.publication.captureSourceObservations],
    ['publishTenantHealthObservation', runtime.publication.publishTenantHealthObservation],
    ['MicrosoftConsentService', runtime.consent.MicrosoftConsentService],
    ['TenantsService', runtime.tenants.TenantsService],
  ]) if (typeof value !== 'function') failures.push(label)
  if (failures.length > 0) throw new DiagnosticFailure('runtime-load', failures)
  Object.assign(classes, { DatabaseError, PrismaKnownError: KnownError, HttpException: runtime.HttpException })
  return runtime
}

/**
 * THE PRODUCTION POOL CONFIGURATION, taken from `createAdapter()` itself and
 * checked: exactly a connection string, max 3 and the UTC session hook.
 */
function productionPoolOptions(runtime, connectionString) {
  const factory = runtime.prismaService.createAdapter(connectionString)
  const config = factory.config
  const keys = config !== null && typeof config === 'object' ? Object.keys(config).sort() : []
  const failures = []
  if (factory.externalPool !== null) failures.push('createAdapter supplied a pool')
  if (JSON.stringify(keys) !== JSON.stringify(['connectionString', 'max', 'onConnect'])) failures.push('config keys')
  if (config?.max !== PRODUCTION_POOL.max) failures.push('max')
  if (config?.onConnect !== runtime.utc.initializePrismaUtcSession
    || config?.onConnect?.name !== PRODUCTION_POOL.onConnect) failures.push('onConnect')
  if (config?.connectionString !== connectionString) failures.push('connection string')
  if (failures.length > 0) throw new DiagnosticFailure('production-pool', failures)
  return { ...config }
}

// ---------------------------------------------------------------------------
// CONNECTIONS AND OWNERSHIP. Every client and pool is a handle of one fixture,
// registered before it is created or connected, named with the run-scoped
// application_name, and closed through operations. A client's error events
// and a pool's error events are faults of their handle. An instrument's
// identity -- pid, backend start, name and the statement_timeout it actually
// got -- is read once, right after connecting, and checked.
// ---------------------------------------------------------------------------
function createFixtures() {
  const fixtures = new Map()
  return {
    get(name) {
      if (!fixtures.has(name)) {
        fixtures.set(name, { name, organizations: new Set(), tenants: new Set(), users: new Set(),
          memberships: new Set(), handles: [], release: null })
      }
      return fixtures.get(name)
    },
    all: () => [...fixtures.values()],
  }
}
/** Whether a fixture owns anything that must be released. */
function ownsAnything(fixture) {
  return fixture.organizations.size + fixture.users.size + fixture.memberships.size + fixture.handles.length > 0
}

async function openInstrument(ctx, { role, fixture, statementTimeoutMs, phase = 'work' }) {
  const { run, runtime } = ctx
  const app = appName(ctx.token, role)
  const handle = run.handle({ name: role, kind: 'client', fixture: fixture.name, app, statementTimeoutMs })
  fixture.handles.push(handle)
  const client = new runtime.pg.Client({ connectionString: ctx.connectionString, statement_timeout: statementTimeoutMs,
    application_name: app, connectionTimeoutMillis: BUDGET.connectMs })
  handle.client = client
  client.on('error', (error) => run.fault(handle, 'client-error', error, { breaks: true }))
  await run.op({ label: `connect ${role}`, phase, handle, boundMs: BUDGET.connectBoundMs, allow: 'connect' },
    () => client.connect())
  const rows = (await run.op({ label: `identity ${role}`, phase, handle, boundMs: BUDGET.observerBoundMs },
    () => client.query(IDENTITY_SQL))).rows
  const row = rows.length === 1 ? rows[0] : null
  if (row === null || row.pid !== client.processID || row.app !== app || row.statementTimeoutMs !== statementTimeoutMs
    || typeof row.startedUs !== 'string' || !/^[0-9]+$/.test(row.startedUs)) {
    throw new DiagnosticFailure('instrument-identity', [role])
  }
  handle.pid = row.pid
  handle.startedUs = row.startedUs
  return handle
}

/**
 * THE POOL LEDGER. pg-pool 3.14.0 adds a client to `totalCount` before it
 * connects, emits `connect` once per client after its onConnect hook,
 * `acquire`/`release` per checkout and `remove` from the ended client's
 * callback. The pid comes from the startup handshake, so the ledger issues
 * nothing. `seq` moves on every event, so a read can prove the ledger stood
 * still around it.
 */
function attachLedger(pool, run) {
  const counts = { connects: 0, acquires: 0, checkoutErrors: 0, releases: 0, releaseErrors: 0, removes: 0, errors: 0,
    unknownPids: 0 }
  let seq = 0
  let checkedOut = 0
  const live = new Set()
  const ever = new Set()
  const events = []
  let eventsDropped = 0
  let window = null
  const pidOf = (client) => (Number.isInteger(client?.processID) ? client.processID : null)
  const totals = () => ({ total: safeNumber(pool.totalCount), idle: safeNumber(pool.idleCount),
    waiting: safeNumber(pool.waitingCount), checkedOut })
  const step = (type, pid = null) => {
    seq += 1
    if (type === 'connect' || type === 'remove' || type === 'error' || type === 'checkout-error') {
      if (events.length < EVIDENCE.maxLedgerEvents) events.push({ atMs: run.rel(run.now()), type, pid })
      else eventsDropped += 1
    }
    if (window !== null) {
      const now = totals()
      window.peakCheckedOut = Math.max(window.peakCheckedOut, checkedOut)
      window.peakTotal = Math.max(window.peakTotal, now.total ?? 0)
      window.peakWaiting = Math.max(window.peakWaiting, now.waiting ?? 0)
    }
  }
  pool.on('connect', (client) => {
    const pid = pidOf(client)
    counts.connects += 1
    if (pid === null) counts.unknownPids += 1
    else { live.add(pid); ever.add(pid) }
    step('connect', pid)
  })
  pool.on('acquire', () => { counts.acquires += 1; checkedOut += 1; step('acquire') })
  pool.on('release', (error) => {
    counts.releases += 1
    if (error) counts.releaseErrors += 1
    checkedOut -= 1
    step('release')
  })
  pool.on('remove', (client) => {
    const pid = pidOf(client)
    counts.removes += 1
    if (pid !== null) live.delete(pid)
    step('remove', pid)
  })
  pool.on('error', (_error, client) => { counts.errors += 1; step('error', pidOf(client)) })
  // A failed checkout emits no pool event: count it where it is returned, both forms (rollout test :1994).
  const connect = pool.connect
  const failedCheckout = () => { counts.checkoutErrors += 1; step('checkout-error') }
  pool.connect = function countedConnect(callback) {
    if (typeof callback === 'function') {
      return connect.call(this, (error, client, done) => {
        if (error) failedCheckout()
        callback(error, client, done)
      })
    }
    return connect.call(this).then(client => client, (error) => { failedCheckout(); throw error })
  }
  return {
    seq: () => seq,
    live: () => [...live].sort((a, b) => a - b),
    ever: () => [...ever].sort((a, b) => a - b),
    totals,
    startWindow: () => {
      window = { from: { ...counts }, peakCheckedOut: checkedOut, peakTotal: totals().total ?? 0,
        peakWaiting: totals().waiting ?? 0 }
    },
    endWindow: () => {
      if (window === null) return null
      const delta = {}
      for (const key of Object.keys(counts)) delta[key] = counts[key] - window.from[key]
      const result = { ...delta, peakCheckedOut: window.peakCheckedOut, peakTotal: window.peakTotal,
        peakWaiting: window.peakWaiting, checkedOutAtEnd: checkedOut, liveAtEnd: live.size }
      window = null
      return result
    },
    summary: () => ({ ...counts, checkedOut, live: live.size, ever: ever.size, events: events.map(e => ({ ...e })),
      eventsDropped }),
  }
}

/**
 * THE ROLLOUT'S OWN POOL CHECKS (rollout test :1989-1995) over one ledger
 * window: checkouts bounded by the configured pool, no checkout failed or
 * came back with an error, and every checkout returned at the window's end.
 */
function poolWindowChecks(window, configuredMax) {
  return {
    windowRecorded: window !== null && typeof window === 'object',
    configuredMax: Number.isInteger(configuredMax) && configuredMax > 0,
    peakBounded: window?.peakCheckedOut <= configuredMax,
    noCheckoutError: window?.checkoutErrors === 0 && window?.releaseErrors === 0,
    everyCheckoutReturned: window?.checkedOutAtEnd === 0,
  }
}

/** A pool this file owns, its ledger and the Prisma client over it; the adapter must adopt this exact pool. */
function ownedPool(ctx, { role, fixture, options }) {
  const { run, runtime } = ctx
  const app = appName(ctx.token, role)
  const handle = run.handle({ name: role, kind: 'pool', fixture: fixture.name, app })
  fixture.handles.push(handle)
  const pool = new runtime.pg.Pool({ ...options, application_name: app })
  const ledger = attachLedger(pool, run)
  pool.on('error', (error) => run.fault(handle, 'pool-error', error))
  const adapter = new runtime.PrismaPg(pool)
  const prisma = new runtime.client.PrismaClient({ adapter })
  handle.owned = { pool, ledger, prisma }
  if (adapter.externalPool !== pool) throw new DiagnosticFailure('adapter-did-not-adopt-pool', [role])
  return { handle, pool, ledger, prisma, configured: { max: safeNumber(pool.options.max),
    idleTimeoutMillis: safeNumber(pool.options.idleTimeoutMillis), hook: typeof options.onConnect === 'function' } }
}

/**
 * CLOSE one handle through operations: a pool's Prisma client, then the pool
 * itself (`$disconnect` does not end an external pool); a client's end. An
 * end is issued at most once; a close that did not settle in time is never
 * retried and leaves the handle unclosed.
 */
async function closeHandle(run, handle, phase = 'cleanup') {
  if (handle.state === 'closed') return []
  const failures = []
  const attempt = async (label, action) => {
    try {
      await run.op({ label: `close ${handle.name} ${label}`, phase, handle, boundMs: BUDGET.closeMs, allow: 'close' }, action)
      return true
    } catch (error) {
      failures.push(`${handle.name}:${label}:${failureRecord(error).code}`)
      return false
    }
  }
  if (handle.endIssued) return [`${handle.name}:end-already-issued`]
  if (handle.kind === 'pool' && handle.owned !== null) {
    await attempt('disconnect', () => handle.owned.prisma.$disconnect())
    handle.endIssued = true
    if (await attempt('end', () => handle.owned.pool.end())) handle.state = 'closed'
  } else if (handle.kind === 'client' && handle.client !== null) {
    handle.endIssued = true
    if (await attempt('end', () => handle.client.end())) handle.state = 'closed'
  } else {
    handle.state = 'closed'
  }
  return failures
}

// ---------------------------------------------------------------------------
// OCCUPANCY BOUNDARIES. The frozen `numbackends` value alone decides the
// step-12 predicate. Its composition is read in the SAME transaction, and is
// allowed to explain it only when: the shared snapshot is proven by the self
// row, the rows add up to numbackends and to the frozen value, the pool
// ledgers stood still across the transaction, every pool's total equals its
// live ledger and every live pid is seen under its run-scoped name (and no
// unledgered one is), the observer is itself, every parallel worker's leader
// is attributed, the run's other instruments match their (pid, start, name),
// and membership -- compared by (pid, backend start), never
// by counts -- accounts for the frozen delta. Otherwise NOT_EXPLAINED.
// ---------------------------------------------------------------------------
/** A backend's role relative to what this run owns. Ambiguity is returned, never resolved. */
function classifyMember(backend, owned) {
  const pid = Number.isInteger(backend?.pid) ? backend.pid : null
  const type = typeof backend?.type === 'string' ? backend.type : null
  const app = typeof backend?.app === 'string' ? backend.app : null
  const startedUs = typeof backend?.startedUs === 'string' ? backend.startedUs : null
  if (pid === null || type === null) return { cls: 'unattributable', ambiguity: 'unattributable' }
  if (type === 'parallel worker') {
    const leader = Number.isInteger(backend?.leader) ? backend.leader : null
    if (leader !== null && leader === owned.observer.pid) return { cls: 'worker-of:observer', ambiguity: null }
    const leading = (owned.instruments ?? []).find(candidate => candidate.pid === leader)
    if (leader !== null && leading !== undefined) return { cls: `worker-of:${leading.name}`, ambiguity: null }
    const pool = owned.pools.find(candidate => candidate.live.includes(leader))
    if (pool !== undefined) return { cls: `worker-of:${pool.name}`, ambiguity: null }
    return { cls: 'parallel-worker', ambiguity: leader === null || !owned.visible.has(leader) ? 'worker-leader-unknown' : null }
  }
  if (pid === owned.observer.pid) {
    return { cls: 'instrument:observer',
      ambiguity: startedUs === owned.observer.startedUs && app === owned.observer.app ? null : 'observer-identity' }
  }
  const instrument = (owned.instruments ?? []).find(candidate => candidate.pid === pid)
  if (instrument !== undefined) {
    return { cls: `instrument:${instrument.name}`,
      ambiguity: startedUs === instrument.startedUs && app === instrument.app ? null : 'instrument-identity' }
  }
  const pool = owned.pools.find(candidate => candidate.app === app)
  if (pool !== undefined) {
    return pool.live.includes(pid) ? { cls: `owned:${pool.name}`, ambiguity: null }
      : { cls: `unledgered:${pool.name}`, ambiguity: 'owned-unledgered' }
  }
  if (app !== null && app.startsWith(APP_PREFIX)) return { cls: 'diagnostic-other', ambiguity: 'diagnostic-session-out-of-scope' }
  if (type === 'autovacuum worker') return { cls: 'autovacuum-worker', ambiguity: null }
  if (type === 'client backend') return { cls: app === 'pg_isready' ? 'probe' : 'other-client', ambiguity: null }
  return { cls: `background:${safeText(type, 40)}`, ambiguity: null }
}

/** An application name for evidence: this run's own by role, the service probe's, null kept, others masked. */
function retainedApp(app, token) {
  if (app === null || app === undefined) return null
  if (typeof app !== 'string') return '<other>'
  const own = `${APP_PREFIX}${token}-`
  if (app.startsWith(own)) return safeText(app.slice(own.length), 24)
  if (app === '' || app === 'pg_isready') return app
  return app.startsWith(APP_PREFIX) ? '<diagnostic>' : '<other>'
}

function interpretBoundary({ label, row, frozen, ledgerStable, owned, token, detailLost }) {
  const result = { label, frozen: Number.isInteger(frozen) ? frozen : null, readable: false,
    sharedSnapshot: row?.sharedSnapshot === true, numbackends: null, members: [], reasons: [] }
  const backends = Array.isArray(row?.backends) ? row.backends : null
  if (!Number.isInteger(row?.numbackends) || backends === null) {
    result.reasons = ['composition-unreadable']
    return result
  }
  const reasons = new Set()
  if (row.sharedSnapshot !== true) reasons.add('snapshot-not-shared')
  if (backends.length !== row.numbackends) reasons.add('rows-differ-from-numbackends')
  if (row.numbackends !== frozen) reasons.add('numbackends-differs-from-frozen')
  if (ledgerStable !== true) reasons.add('ledger-moved-during-boundary')
  const context = { ...owned, visible: new Set(backends.map(backend => backend?.pid)) }
  const members = backends.map((backend) => {
    const { cls, ambiguity } = classifyMember(backend, context)
    if (ambiguity !== null) reasons.add(ambiguity)
    return { pid: safeNumber(backend?.pid), startedUs: typeof backend?.startedUs === 'string' ? backend.startedUs : null,
      cls, self: backend?.self === true, type: safeText(backend?.type, 40), app: retainedApp(backend?.app, token),
      leader: safeNumber(backend?.leader), state: safeText(backend?.state, 32), waitType: safeText(backend?.waitType, 32),
      wait: safeText(backend?.wait, 48), xactAgeMs: safeNumber(backend?.xactAgeMs),
      stateAgeMs: safeNumber(backend?.stateAgeMs) }
  })
  const selves = members.filter(member => member.self)
  if (selves.length !== 1 || selves[0].pid !== owned.observer.pid || selves[0].startedUs !== owned.observer.startedUs) {
    reasons.add('observer-identity')
  }
  if (members.some(member => member.startedUs === null)) reasons.add('member-without-start')
  for (const pool of owned.pools) {
    const seen = backends.filter(backend => backend?.app === pool.app && backend?.type !== 'parallel worker')
      .map(backend => backend.pid)
    if (pool.totals.total !== pool.live.length) reasons.add(`${pool.name}:total-differs-from-live-ledger`)
    if (pool.live.some(pid => !seen.includes(pid))) reasons.add(`${pool.name}:live-not-visible`)
  }
  if (members.length > EVIDENCE.maxRows) {
    detailLost.push(`${label}:members`)
    reasons.add('members-capped')
  }
  Object.assign(result, { readable: true, numbackends: row.numbackends, members: members.slice(0, EVIDENCE.maxRows),
    reasons: [...reasons].sort(), pools: owned.pools.map(({ name, live, totals }) => ({ name, live: live.length, totals })) })
  return result
}

/**
 * ONE BOUNDARY: BEGIN, the frozen read (exact text), the composition read,
 * COMMIT, on the observer, with the ledgers read before and after.
 */
async function readBoundary(ctx, { label, observer, pools, instruments = [], detailLost }) {
  const { run } = ctx
  const q = (what, text, params) => run.op({ label: `${label} ${what}`, handle: observer,
    boundMs: BUDGET.observerBoundMs }, () => observer.client.query(text, params))
  const ledgerState = () => JSON.stringify(pools.map(pool => [pool.ledger.seq(), pool.ledger.totals()]))
  const stateBefore = ledgerState()
  let frozen = null
  let row = null
  let committed = false
  await q('begin', 'BEGIN')
  try {
    frozen = Number((await q('frozen numbackends', FROZEN_SQL.A_NUMBACKENDS.sql)).rows[0].n)
    row = (await q('composition', COMPOSITION_SQL, [md5(FROZEN_SQL.A_NUMBACKENDS.sql)])).rows[0] ?? null
    await q('commit', 'COMMIT')
    committed = true
  } finally {
    if (!committed) await q('rollback', 'ROLLBACK').catch(() => undefined)
  }
  const ledgerStable = ledgerState() === stateBefore
  const owned = {
    observer: { pid: observer.pid, startedUs: observer.startedUs, app: observer.app },
    instruments: instruments.map(({ name, pid, startedUs, app }) => ({ name, pid, startedUs, app })),
    pools: pools.map(pool => ({ name: pool.handle.name, app: pool.handle.app, live: pool.ledger.live(),
      totals: pool.ledger.totals() })),
  }
  return { frozen: Number.isInteger(frozen) ? frozen : null, committed,
    boundary: interpretBoundary({ label, row, frozen, ledgerStable, owned, token: ctx.token, detailLost }) }
}

/** Membership change between two boundaries, by (pid, backend start). A swap is shown as one, never netted. */
function explainOccupancy(before, after) {
  const reasons = [...before.reasons.map(reason => `before:${reason}`), ...after.reasons.map(reason => `after:${reason}`)]
  if (!before.readable || !after.readable) return { state: 'NOT_EXPLAINED', reasons, membership: null }
  const key = (member) => `${member.pid}@${member.startedUs}`
  const had = new Set(before.members.map(key))
  const has = new Set(after.members.map(key))
  const entered = after.members.filter(member => !had.has(key(member))).map(({ pid, cls }) => ({ pid, cls }))
  const left = before.members.filter(member => !has.has(key(member))).map(({ pid, cls }) => ({ pid, cls }))
  if (!Number.isInteger(before.frozen) || !Number.isInteger(after.frozen)
    || entered.length - left.length !== after.frozen - before.frozen) reasons.push('membership-differs-from-frozen-delta')
  return { state: reasons.length === 0 ? 'EXPLAINED' : 'NOT_EXPLAINED', reasons,
    membership: { entered, left, swapped: entered.length > 0 && left.length > 0 } }
}

// ---------------------------------------------------------------------------
// ONE SAMPLED EXECUTION. The sampler loop is its own operation on its own
// session (2 s statement timeout). Each sample keeps its client start and end
// on the run clock. Only a sample whose interval overlaps [issue, completion]
// counts, and only one that saw the measured session ACTIVE running the
// measured text (md5, compared in the server) is active coverage; samples
// before issue or after completion are excluded. A failed read keeps its
// error origin, is a fault on the instrument (a socket error may arrive with
// no client event), ends the loop and invalidates the window: one good sample
// never masks it. Gaps are measured between usable samples only. A blocker
// pid with no activity row is kept, as an unknown blocker. A short execution
// that finished between two good samples is an honest, reported miss. The
// execution's own timing, loop and host windows close at completion, before
// the sampler is stopped or joined. A wait sample is presence, never cause.
// ---------------------------------------------------------------------------
function interpretSample(row, owned, t0, t1) {
  const target = row?.target ?? null
  const others = Array.isArray(row?.others) ? row.others : []
  const context = { ...owned, visible: new Set(others.map(other => other?.pid)) }
  return {
    t0, t1, failed: false,
    target: target === null ? null : {
      state: safeText(target.state, 32), waitType: safeText(target.waitType, 32), wait: safeText(target.wait, 48),
      matches: target.matches === true,
      blockers: (Array.isArray(target.blockers) ? target.blockers : []).map(blocker => (blocker?.seen === true
        ? classifyMember(blocker, context).cls : 'blocker-without-activity')),
    },
    others: others.map(other => `${classifyMember(other, context).cls}|${safeText(other?.state, 32) ?? '-'}|`
      + `${safeText(other?.waitType, 32) ?? '-'}:${safeText(other?.wait, 48) ?? '-'}`),
  }
}

function startSampler(ctx, { sampler, owned, targetPid, digest, label }) {
  const { run } = ctx
  const samples = []
  const failures = []
  let stopped = false
  const loop = run.op({ label: `${label} sampler`, handle: sampler, boundMs: BUDGET.samplerLoopMs }, async () => {
    while (!stopped && samples.length < BUDGET.maxSamplesPerWindow) {
      const t0 = run.now()
      try {
        const result = await sampler.client.query(SAMPLE_SQL, [targetPid, digest])
        samples.push(interpretSample(result.rows[0], owned, t0, run.now()))
      } catch (error) {
        const { origin, code } = classifyError(error, ctx.classes)
        samples.push({ t0, t1: run.now(), failed: true, origin, code, target: null, others: [] })
        failures.push(`${origin}:${code}`)
        run.fault(sampler, 'instrument-read', error, { breaks: true })
        return samples.length
      }
      const wait = BUDGET.sampleIntervalMs - (run.now() - t0)
      if (wait > 0 && !stopped) await delay(wait)
    }
    return samples.length
  })
  loop.catch(() => undefined)
  return {
    samples,
    failures,
    stop: async () => {
      stopped = true
      try {
        await loop
        return { joined: true, code: null }
      } catch (error) {
        return { joined: false, code: failureRecord(error).code }
      }
    },
  }
}

/** Coverage of one execution by its samples, and what the active samples saw. */
function sampleCoverage(samples, issueAt, doneAt, detailLost, label) {
  const counts = { before: 0, after: 0, active: 0, activeOther: 0, notActive: 0, absent: 0, failed: 0 }
  const overlapping = []
  for (const sample of samples) {
    if (sample.t1 < issueAt) counts.before += 1
    else if (sample.t0 > doneAt) counts.after += 1
    else overlapping.push(sample)
  }
  const waits = {}
  const blockers = {}
  const others = {}
  const bump = (map, key) => { map[key] = (map[key] ?? 0) + 1 }
  let cursor = issueAt
  let maxGapMs = 0
  let firstActiveAt = null
  for (const sample of overlapping.sort((a, b) => a.t0 - b.t0)) {
    if (sample.failed) { counts.failed += 1; continue }
    maxGapMs = Math.max(maxGapMs, sample.t0 - cursor)
    cursor = Math.max(cursor, sample.t1)
    if (sample.target === null) { counts.absent += 1; continue }
    if (sample.target.state !== 'active') { counts.notActive += 1; continue }
    if (!sample.target.matches) { counts.activeOther += 1; continue }
    counts.active += 1
    if (firstActiveAt === null) firstActiveAt = sample.t0
    bump(waits, `${sample.target.waitType ?? '-'}:${sample.target.wait ?? '-'}`)
    for (const blocker of sample.target.blockers) bump(blockers, blocker)
    for (const other of sample.others) bump(others, other)
  }
  maxGapMs = Math.max(maxGapMs, doneAt - cursor)
  const capped = (map, name) => {
    const entries = Object.entries(map).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    if (entries.length > EVIDENCE.maxHistogram) detailLost.push(`${label}:${name}`)
    return Object.fromEntries(entries.slice(0, EVIDENCE.maxHistogram))
  }
  const durationMs = doneAt - issueAt
  return {
    durationMs: Math.round(durationMs * 10) / 10,
    counts,
    firstActiveDelayMs: firstActiveAt === null ? null : Math.round((firstActiveAt - issueAt) * 10) / 10,
    maxGapMs: Math.round(maxGapMs * 10) / 10,
    shorterThanInterval: durationMs < BUDGET.sampleIntervalMs,
    missed: counts.active === 0,
    fastMiss: counts.active === 0 && durationMs < 3 * BUDGET.sampleIntervalMs,
    failedReads: samples.filter(sample => sample.failed).length,
    waits: capped(waits, 'waits'),
    blockers: capped(blockers, 'blockers'),
    unknownBlockers: Object.entries(blockers).filter(([cls]) => cls === 'unattributable' || cls === 'parallel-worker'
      || cls === 'diagnostic-other' || cls === 'blocker-without-activity').reduce((sum, [, n]) => sum + n, 0),
    others: capped(others, 'others'),
  }
}

/** Host-wide pressure and CPU accounting, when this kernel exposes them; null, never zero, when not. */
function readHostCounters(read = (path) => readFileSync(path, 'utf8')) {
  const counters = { cpuSomeUs: null, ioSomeUs: null, ioFullUs: null, stealTicks: null, iowaitTicks: null,
    totalTicks: null }
  const total = (text, kind) => {
    const line = text.split('\n').find(candidate => candidate.startsWith(`${kind} `))
    const match = line === undefined ? null : /total=([0-9]+)/.exec(line)
    return match === null ? null : Number(match[1])
  }
  try { counters.cpuSomeUs = total(read('/proc/pressure/cpu'), 'some') } catch { /* not exposed */ }
  try {
    const io = read('/proc/pressure/io')
    counters.ioSomeUs = total(io, 'some')
    counters.ioFullUs = total(io, 'full')
  } catch { /* not exposed */ }
  try {
    const line = read('/proc/stat').split('\n').find(candidate => candidate.startsWith('cpu '))
    const fields = line === undefined ? [] : line.trim().split(/\s+/).slice(1).map(Number)
    if (fields.length >= 8 && fields.every(Number.isFinite)) {
      counters.iowaitTicks = fields[4]
      counters.stealTicks = fields[7]
      counters.totalTicks = fields.reduce((sum, value) => sum + value, 0)
    }
  } catch { /* not exposed */ }
  return counters
}
function counterDelta(before, after) {
  const delta = {}
  for (const key of Object.keys(before)) delta[key] = before[key] === null || after[key] === null ? null : after[key] - before[key]
  return delta
}

async function sampledExecution(ctx, { observer, sampler, owned, label, text, params, detailLost }) {
  const sampling = startSampler(ctx, { sampler, owned, targetPid: observer.pid, digest: md5(text), label })
  const histogram = monitorEventLoopDelay({ resolution: 10 })
  histogram.enable()
  const utilization = performance.eventLoopUtilization()
  const host = readHostCounters()
  let record = null
  let rows = null
  const issueAt = ctx.run.now()
  try {
    rows = (await ctx.run.op({ label, handle: observer, boundMs: BUDGET.observerBoundMs,
      onRecord: (created) => { record = created } }, () => observer.client.query(text, params))).rows
  } catch { /* the operation record carries the outcome */ }
  const doneAt = ctx.run.now()
  histogram.disable()
  const used = performance.eventLoopUtilization(utilization)
  const toMs = (ns) => (Number.isFinite(ns) ? Math.round(ns / 1e4) / 100 : null)
  const window = {
    loop: { utilization: Math.round(used.utilization * 1000) / 1000, delayP99Ms: toMs(histogram.percentile(99)),
      delayMaxMs: toMs(histogram.max) },
    host: counterDelta(host, readHostCounters()),
  }
  const stopped = await sampling.stop()
  const coverage = sampleCoverage(sampling.samples, issueAt, doneAt, detailLost, label)
  const invalid = []
  if (!stopped.joined) invalid.push(`sampler:${stopped.code}`)
  for (const failure of new Set(sampling.failures)) invalid.push(`sample-failed:${failure}`)
  if (coverage.missed && !coverage.fastMiss) invalid.push('coverage-missed')
  return { op: record?.id ?? null, record, rows, coverage, window, samplerJoined: stopped.joined, invalid }
}

// ---------------------------------------------------------------------------
// PLAN SUMMARY. An EXPLAIN is its own execution, reported beside the measured
// statement and never as its timing. Only whitelisted node fields are kept.
// ---------------------------------------------------------------------------
const PLAN_NODE_TEXT = Object.freeze(['Node Type', 'Parent Relationship', 'Relation Name', 'Index Name', 'Join Type',
  'Strategy', 'Partial Mode', 'Scan Direction', 'Sort Method', 'Sort Space Type'])
const PLAN_NODE_NUMBERS = Object.freeze(['Plan Rows', 'Actual Rows', 'Actual Loops', 'Actual Startup Time',
  'Actual Total Time', 'Shared Hit Blocks', 'Shared Read Blocks', 'Shared Dirtied Blocks', 'Shared Written Blocks',
  'Local Hit Blocks', 'Local Read Blocks', 'Temp Read Blocks', 'Temp Written Blocks', 'Rows Removed by Filter',
  'Rows Removed by Index Recheck', 'Heap Fetches', 'Workers Planned', 'Workers Launched', 'Hash Batches',
  'Original Hash Batches', 'Peak Memory Usage', 'Sort Space Used', 'Exact Heap Blocks', 'Lossy Heap Blocks'])
const PLAN_SHAPE_FIELDS = Object.freeze(['Node Type', 'Parent Relationship', 'Relation Name', 'Index Name',
  'Join Type', 'Strategy'])
/** An index name is kept only when it is one of the pinned names, exactly; nothing else passes through. */
function planIndexName(value) {
  return typeof value === 'string' && Object.hasOwn(PLAN_INDEX_NAMES, value) ? value : '<unlisted-index>'
}

/** Summarize one `EXPLAIN (FORMAT JSON)` column; null when its shape is not the documented one. */
function summarizePlan(column, { analyzed, detailLost = [], label = 'plan' }) {
  if (!Array.isArray(column) || column.length !== 1) return null
  const root = column[0]
  if (root === null || typeof root !== 'object' || root.Plan === null || typeof root.Plan !== 'object') return null
  if (analyzed && typeof root['Execution Time'] !== 'number') return null
  const nodes = []
  const shape = []
  let total = 0
  let unlisted = 0
  const walk = (node, depth) => {
    total += 1
    shape.push([depth, ...PLAN_SHAPE_FIELDS.map(field => (typeof node[field] === 'string' ? node[field] : null))])
    if (node['Index Name'] !== undefined && planIndexName(node['Index Name']) !== node['Index Name']) unlisted += 1
    if (nodes.length < EVIDENCE.maxPlanNodes) {
      const kept = { depth }
      for (const field of PLAN_NODE_TEXT) {
        if (node[field] === undefined) continue
        kept[field] = field === 'Index Name' ? planIndexName(node[field]) : safeText(node[field], 48)
      }
      for (const field of PLAN_NODE_NUMBERS) if (node[field] !== undefined) kept[field] = safeNumber(node[field])
      nodes.push(kept)
    }
    for (const child of Array.isArray(node.Plans) ? node.Plans : []) {
      if (child !== null && typeof child === 'object') walk(child, depth + 1)
    }
  }
  walk(root.Plan, 0)
  if (total > nodes.length) detailLost.push(`${label}:plan-nodes`)
  if (unlisted > 0) detailLost.push(`${label}:index-unlisted`)
  const settings = {}
  if (root.Settings !== null && typeof root.Settings === 'object') {
    for (const [key, value] of Object.entries(root.Settings).slice(0, 32)) settings[safeText(key, 48)] = safeText(value, 48)
  }
  const planning = root.Planning !== null && typeof root.Planning === 'object' ? root.Planning : {}
  return {
    kind: analyzed ? 'executed' : 'plan-without-execution',
    planningMs: safeNumber(root['Planning Time']),
    executionMs: analyzed ? safeNumber(root['Execution Time']) : null,
    planningBuffers: { hit: safeNumber(planning['Shared Hit Blocks']), read: safeNumber(planning['Shared Read Blocks']) },
    nodeCount: total,
    unlistedIndexes: unlisted,
    nodes,
    settings,
    shapeDigest: sha256(JSON.stringify(shape)),
  }
}

function statsByRelation(rows) {
  const byRelation = {}
  for (const row of rows ?? []) {
    byRelation[safeText(row.relname, 64)] = Object.fromEntries(['relpages', 'reltuples', 'live', 'dead',
      'modSinceAnalyze', 'insSinceVacuum', 'vacuums', 'autovacuums', 'analyzes', 'autoanalyzes']
      .map(field => [field, safeNumber(row[field])]))
  }
  return byRelation
}
/** Maintenance that completed between two reads of the counters: present, not causal. */
function interveningMaintenance(before, after) {
  const changes = []
  for (const relation of Object.keys(after)) {
    const a = before[relation]
    const b = after[relation]
    if (a === undefined) continue
    for (const field of ['analyzes', 'autoanalyzes', 'vacuums', 'autovacuums']) {
      if (a[field] !== null && b[field] !== null && b[field] !== a[field]) changes.push(`${relation}.${field}+${b[field] - a[field]}`)
    }
  }
  return changes
}

/**
 * The authority read's own result, judged from its operation record. A
 * server-proven outcome (values, a statement timeout, another SQLSTATE) is a
 * finding candidate; anything else -- a deadline, a driver or Prisma error, a
 * cancellation that is not the session's statement timeout -- is invalid.
 */
function judgeAuthority(record, rows, expected) {
  const result = { values: null, findings: [], invalid: [] }
  if (record === null) {
    result.invalid.push('authority-not-issued')
  } else if (record.outcome === 'ok') {
    const row = Array.isArray(rows) && rows.length === 1 ? rows[0] : null
    if (row === null) {
      result.invalid.push('authority-row-count')
    } else {
      result.values = { scopes: safeNumber(row.scopes), published: safeNumber(row.published), pending: safeNumber(row.pending) }
      if (JSON.stringify(result.values) !== JSON.stringify(expected)) {
        result.findings.push({ kind: 'authority-values', values: result.values, expected })
      }
    }
  } else if (record.outcome === 'error' && record.origin === 'server') {
    if (record.sqlState !== '57014') result.findings.push({ kind: 'authority-server-error', code: record.code })
    else if (record.timeoutKind === 'statement-timeout') {
      result.findings.push({ kind: 'authority-statement-timeout', elapsedMs: record.elapsedMs })
    } else result.invalid.push(`authority:${record.timeoutKind}`)
  } else {
    result.invalid.push(`authority:${record.outcome}:${record.origin}:${record.code}`)
  }
  return result
}

/**
 * THE EXACT AUTHORITY QUERY, MEASURED: counters before; the frozen statement
 * (rollout test :1718) with its samples; then -- a DIFFERENT execution --
 * EXPLAIN (ANALYZE, BUFFERS, SETTINGS) of the same text, sampled on its own;
 * a plan-only EXPLAIN, labelled plan-without-execution, only if that ANALYZE
 * ended in a proven statement timeout; counters after.
 */
async function measureAuthority(ctx, { observer, sampler, owned, organizationId, label, expected, detailLost }) {
  const { run } = ctx
  const m = { label, invalid: [], findings: [], cause: 'NOT_ESTABLISHED' }
  const stats = async (when) => {
    try {
      return statsByRelation((await run.op({ label: `${label} stats ${when}`, handle: sampler,
        boundMs: BUDGET.observerBoundMs }, () => sampler.client.query(STATS_SQL, [STATS_RELATIONS]))).rows)
    } catch (error) {
      m.invalid.push(`stats-${when}:${failureRecord(error).code}`)
      return null
    }
  }
  const before = await stats('before')
  const sql = FROZEN_SQL.B_FLEET_AUTHORITY.sql
  const exact = await sampledExecution(ctx, { observer, sampler, owned, label: `${label} authority`, text: sql,
    params: [organizationId], detailLost })
  const judged = judgeAuthority(exact.record, exact.rows, expected)
  m.exact = { op: exact.op, values: judged.values, coverage: exact.coverage, window: exact.window }
  m.findings.push(...judged.findings)
  m.invalid.push(...judged.invalid, ...exact.invalid.map(item => `exact:${item}`))

  const analyzed = await sampledExecution(ctx, { observer, sampler, owned, label: `${label} explain analyze`,
    text: EXPLAIN_ANALYZE_PREFIX + sql, params: [organizationId], detailLost })
  const record = analyzed.record
  m.analyze = { op: analyzed.op, separateExecution: true, plan: null, coverage: analyzed.coverage, window: analyzed.window }
  m.invalid.push(...analyzed.invalid.map(item => `analyze:${item}`))
  if (record?.outcome === 'ok') {
    m.analyze.plan = analyzed.rows.length === 1
      ? summarizePlan(analyzed.rows[0]['QUERY PLAN'], { analyzed: true, detailLost, label: `${label} analyze` }) : null
    if (m.analyze.plan === null) m.invalid.push('analyze-plan-shape')
  } else if (record?.origin === 'server' && record.timeoutKind === 'statement-timeout') {
    m.analyze.statementTimeout = true
    try {
      const planned = await run.op({ label: `${label} plan without execution`, handle: observer,
        boundMs: BUDGET.observerBoundMs }, () => observer.client.query(EXPLAIN_PLAN_PREFIX + sql, [organizationId]))
      m.planWithoutExecution = planned.rows.length === 1
        ? summarizePlan(planned.rows[0]['QUERY PLAN'], { analyzed: false, detailLost, label: `${label} plan` }) : null
      if (m.planWithoutExecution === null) m.invalid.push('plan-shape')
    } catch (error) {
      m.invalid.push(`plan:${failureRecord(error).code}`)
    }
  } else {
    m.invalid.push(`analyze:${record?.outcome ?? 'not-issued'}:${record?.origin ?? '-'}:${record?.code ?? '-'}`)
  }
  const after = await stats('after')
  m.stats = { before, after }
  m.contemporaneous = {
    note: 'present during or between the measured executions, not a cause',
    interveningMaintenance: before !== null && after !== null ? interveningMaintenance(before, after) : null,
  }
  m.valid = m.invalid.length === 0
  return m
}

// ---------------------------------------------------------------------------
// SCENARIO A: the step-12 budget test (publication test :728-895), statement
// for statement on its own fixture, its timings taken from the operation
// records themselves. The additions: each frozen occupancy read runs inside
// a boundary transaction with its composition, and the pool is ledgered.
// ---------------------------------------------------------------------------
/** Exactly the binding the publication fixture builds (publication test :89-140). */
function publicationStore(prisma, scope, written) {
  const query = (client) => (sql, params) => client.$queryRawUnsafe(sql, ...params)
  return {
    query: query(prisma),
    transaction: (work) => prisma.$transaction((transaction) => work({
      query: query(transaction),
      pointed: (pointer) => transaction.tenantHealthSnapshot.findFirst({
        where: {
          id: pointer.snapshotId,
          organizationId: scope.organizationId,
          customerTenantId: scope.customerTenantId,
          sourceIncarnation: pointer.incarnation,
          sourceRevision: pointer.sourceRevision,
          observationSequence: pointer.observationSequence,
        },
        select: { overallStatus: true, evaluatedAt: true, payload: true, healthModelVersion: true },
      }),
      latestOfClass: (tag) => transaction.tenantHealthSnapshot.findFirst({
        where: {
          organizationId: scope.organizationId,
          customerTenantId: scope.customerTenantId,
          ...(tag === null
            ? { sourceIncarnation: null }
            : { sourceIncarnation: tag.incarnation, sourceRevision: tag.sourceRevision }),
        },
        orderBy: tag === null ? { createdAt: 'desc' } : { observationSequence: 'desc' },
        select: { overallStatus: true, evaluatedAt: true, payload: true, healthModelVersion: true },
      }),
      record: async (tag) => (await transaction.tenantHealthSnapshot.create({
        data: {
          organizationId: scope.organizationId,
          customerTenantId: scope.customerTenantId,
          healthModelVersion: written.healthModelVersion,
          overallStatus: written.overallStatus,
          payload: written.payload,
          evaluatedAt: written.evaluatedAt,
          sourceIncarnation: tag?.incarnation ?? null,
          sourceRevision: tag === null ? null : tag.sourceRevision,
          observationSequence: tag === null ? null : tag.observationSequence,
        },
        select: { id: true },
      })).id,
    })),
  }
}
const publicationCandidate = () => ({ healthModelVersion: 1, overallStatus: 'UNKNOWN',
  payload: { witness: 'haw70-publication' }, evaluatedAt: new Date(A_EVALUATED_AT) })

/** The budget test's plan checks (publication test :781-833), as named results. */
function capturePlanChecks(rows, scopes, detailLost) {
  const column = rows.length === 1 ? rows[0]['QUERY PLAN'] : null
  const plan = Array.isArray(column) && column.length === 1 ? column[0] : null
  const shaped = plan !== null && typeof plan === 'object' && plan.Plan !== null && typeof plan.Plan === 'object'
    && typeof plan['Execution Time'] === 'number'
  if (!shaped) return { checks: { planShape: false }, summary: null }
  const nodes = []
  const walk = (node) => { nodes.push(node); for (const child of node.Plans ?? []) walk(child) }
  walk(plan.Plan)
  const memory = nodes.flatMap(node => [
    ...(node['Peak Memory Usage'] === undefined ? [] : [Number(node['Peak Memory Usage'])]),
    ...(node['Sort Space Used'] === undefined ? [] : [Number(node['Sort Space Used'])]),
  ])
  return {
    checks: {
      planShape: true,
      planRowsAreScopes: Number(plan.Plan['Actual Rows']) === scopes,
      noDiskSort: nodes.every(node => node['Sort Space Type'] !== 'Disk'),
      singleHashBatch: nodes.every(node => node['Hash Batches'] === undefined || Number(node['Hash Batches']) === 1),
      reportedMemoryUnderCeiling: memory.every(kb => Number.isFinite(kb) && kb < 64 * 1024),
    },
    summary: summarizePlan(column, { analyzed: true, detailLost, label: 'A capture' }),
  }
}

/**
 * THE OCCUPANCY VERDICT. The frozen predicate `after <= before + 1` on the
 * frozen statement's two values decides; the explanation is attached and
 * never consulted. A failed functional check or an uncommitted boundary
 * makes the occupancy evidence invalid: UNKNOWN, with each finding kept.
 */
function adjudicateOccupancy({ frozenBefore, frozenAfter, committed, functional, explanation = null }) {
  const invalid = []
  if (!Number.isInteger(frozenBefore)) invalid.push('frozen-before-unread')
  if (!Number.isInteger(frozenAfter)) invalid.push('frozen-after-unread')
  if (committed !== true) invalid.push('boundary-not-committed')
  const names = Object.keys(functional ?? {})
  if (names.length === 0) invalid.push('functional-not-run')
  const failed = names.filter(name => functional[name] !== true)
  invalid.push(...failed.map(name => `functional:${name}`))
  const holds = Number.isInteger(frozenBefore) && Number.isInteger(frozenAfter) ? frozenAfter <= frozenBefore + 1 : null
  const findings = failed.map(name => ({ kind: `functional:${name}` }))
  if (holds === false) findings.push({ kind: 'occupancy', before: frozenBefore, after: frozenAfter, delta: frozenAfter - frozenBefore })
  return {
    outcome: invalid.length > 0 ? OUTCOME.unknown : holds ? OUTCOME.nonReproduction : OUTCOME.observed,
    predicate: { frozenBefore: frozenBefore ?? null, frozenAfter: frozenAfter ?? null, holds },
    invalid,
    findings,
    explanation: explanation?.state ?? null,
    cause: 'NOT_ESTABLISHED',
  }
}

async function runScenarioA(ctx, record) {
  const { run, runtime } = ctx
  const fixture = ctx.fixtures.get('A')
  const observer = await openInstrument(ctx, { role: 'a-observer', fixture, statementTimeoutMs: BUDGET.observerStatementMs })
  await ctx.guardTarget(observer)
  // The fixture's default pool: lazy, pg's defaults, nothing connected yet.
  const serial = ownedPool(ctx, { role: 'a-serial', fixture, options: { connectionString: ctx.connectionString } })
  record.pool = serial.configured
  if (serial.configured.max !== 10 || serial.configured.idleTimeoutMillis !== 10_000 || serial.configured.hook) {
    throw new DiagnosticFailure('a-pool-not-default')
  }
  const q = (label, name, params) => run.op({ label: `A ${label}`, handle: observer, boundMs: BUDGET.observerBoundMs },
    () => observer.client.query(FROZEN_SQL[name].sql, params))
  const count = async (label, name, params) => Number((await q(label, name, params)).rows[0].count)
  const organizationId = randomUUID()
  const tenants = [randomUUID(), randomUUID()]
  fixture.organizations.add(organizationId)
  await q('organization', 'A_ORG_INSERT', [organizationId, `haw70-publication-${organizationId}`])
  for (const tenantId of tenants) {
    fixture.tenants.add(tenantId)
    await q('tenant', 'A_TENANT_INSERT', [tenantId, organizationId, randomUUID()])
  }
  const functional = {}
  functional.fleetInserted = (await q('fleet', 'A_FLEET_INSERT', [organizationId, A_FLEET])).rowCount === A_FLEET
  const scopes = await count('scopes', 'A_LIVE_SCOPES', [organizationId])
  functional.scopes = scopes === A_FLEET + tenants.length
  record.scopes = scopes
  await q('licences', 'A_LICENCES', [organizationId])
  const size = async () => new Map((await q('size', 'A_SIZE', [])).rows.map(row => [row.relname, BigInt(row.bytes)]))
  const plan = capturePlanChecks((await q('capture plan', 'A_CAPTURE_EXPLAIN', [[organizationId]])).rows, scopes,
    ctx.detailLost)
  Object.assign(functional, plan.checks)
  record.capturePlan = plan.summary

  // ---- THE BEFORE BOUNDARY. -----------------------------------------------
  const pools = [serial]
  const before = await readBoundary(ctx, { label: 'A before', observer, pools, detailLost: ctx.detailLost })
  record.before = before.boundary
  const sizeBefore = await size()

  // ---- THE CAPTURE AND THE SERIAL PUBLICATION, timed by their records. ----
  serial.ledger.startWindow()
  const rawQuery = { query: (sql, params) => serial.prisma.$queryRawUnsafe(sql, ...params) }
  let captureOp = null
  const captured = await run.op({ label: 'A capture', handle: serial.handle, boundMs: BUDGET.captureBoundMs,
    onRecord: (created) => { captureOp = created } },
  () => runtime.publication.captureSourceObservations(rawQuery, [organizationId]))
  functional.capturedEveryScope = captured.size === scopes
  let stop = false
  let published = 0
  let publishOp = null
  try {
    await run.op({ label: 'A serial publication', handle: serial.handle, boundMs: BUDGET.serialPublicationBoundMs,
      onRecord: (created) => { publishOp = created } }, async () => {
      for (const [key, observation] of captured) {
        if (stop) return
        const scope = { organizationId, customerTenantId: key.split(':')[1] }
        const outcome = await runtime.publication.publishTenantHealthObservation(
          publicationStore(serial.prisma, scope, publicationCandidate()), scope, observation, () => true)
        if (outcome.action === 'published') published += 1
      }
    })
  } finally {
    stop = true
  }
  record.serialLedger = serial.ledger.endWindow()
  for (const [name, passed] of Object.entries(poolWindowChecks(record.serialLedger, serial.configured.max))) {
    functional[`serialPool:${name}`] = passed
  }
  functional.everyScopePublished = published === scopes
  functional.oneSnapshotPerScope = await count('snapshots', 'A_SNAPSHOT_COUNT', [organizationId]) === scopes
  functional.noAppendsRemain = await count('invalidations', 'A_INVALIDATION_COUNT', [organizationId]) === 0
  functional.everyScopePointed = await count('pointed', 'A_POINTED_COUNT', [organizationId]) === scopes

  // ---- THE AFTER BOUNDARY. ------------------------------------------------
  const after = await readBoundary(ctx, { label: 'A after', observer, pools, detailLost: ctx.detailLost })
  record.after = after.boundary
  const grown = await size()
  const growth = (grown.get('tenant_health_snapshots') ?? 0n) - (sizeBefore.get('tenant_health_snapshots') ?? 0n)
  functional.historyGrowthBounded = growth < BigInt(scopes) * 128n * 1024n
  functional.captureUnderCeiling = captureOp.elapsedMs < 30_000
  functional.publicationUnderCeiling = publishOp.elapsedMs < 600_000
  record.timing = { captureOp: captureOp.id, captureMs: captureOp.elapsedMs, publishOp: publishOp.id,
    publishMs: publishOp.elapsedMs, perScopeMs: Math.round((publishOp.elapsedMs / Math.max(1, scopes)) * 10) / 10 }
  record.functional = functional
  record.ledger = serial.ledger.summary()
  if (record.ledger.eventsDropped > 0) ctx.detailLost.push('A ledger events')
  const explanation = explainOccupancy(before.boundary, after.boundary)
  record.explanation = explanation
  record.verdict = adjudicateOccupancy({ frozenBefore: before.frozen, frozenAfter: after.frozen,
    committed: before.committed && after.committed, functional, explanation })
}

// ---------------------------------------------------------------------------
// SCENARIO B: a fresh named fleet, seeded as the rollout fixture seeds it
// (rollout test :503-610, :1676-1735), served three times by the real
// `TenantsService.serveFleetForIdentity` on the production pool
// configuration. Nothing of A is reused: A was released and verified gone.
// ---------------------------------------------------------------------------
const OUTCOME = Object.freeze({
  notRun: 'NOT_RUN',
  unknown: 'UNKNOWN',
  observed: 'OBSERVED_FAILURE',
  nonReproduction: 'VALID_NON_REPRODUCTION',
})
const VALID_OUTCOMES = Object.freeze([OUTCOME.observed, OUTCOME.nonReproduction])

/** Collaborators the fleet path must never touch: any property use is recorded and returns nothing. */
function guardedCollaborator(name, accesses) {
  return new Proxy(Object.create(null), {
    get(_, property) {
      if (typeof property === 'string' && property !== 'then') accesses.push(`${name}.${safeText(property, 32)}`)
      return undefined
    },
    has(_, property) {
      if (typeof property === 'string') accesses.push(`${name}.has.${safeText(property, 32)}`)
      return false
    },
    set(_, property) {
      accesses.push(`${name}.set.${safeText(String(property), 32)}`)
      return false
    },
  })
}

const LOG_CLASSES = Object.freeze([
  ['capture-unusable', 'Tenant health source observation capture was unusable:'],
  ['audit-unusable', 'Tenant audit evidence read was unusable:'],
  ['persistence-failed', 'Tenant health snapshot persistence failed for tenant '],
])
/** Service logging, counted by level and fixed class; no message text is kept. */
function countingLogger() {
  const counts = {}
  const bump = (key) => { counts[key] = (counts[key] ?? 0) + 1 }
  const classify = (level, message) => {
    if (typeof message === 'string') {
      const match = LOG_CLASSES.find(([, prefix]) => message.startsWith(prefix))
      return `${level}:${match === undefined ? 'other' : match[0]}`
    }
    if (message !== null && typeof message === 'object' && message.event === 'tenant_health_evaluated') {
      return `${level}:evaluated:${safeText(message.publication, 24)}:${message.publicationCurrent === true ? 'current' : 'not-current'}`
    }
    return `${level}:other`
  }
  const sink = {}
  for (const level of ['log', 'error', 'warn', 'debug', 'verbose', 'fatal']) sink[level] = (message) => bump(classify(level, message))
  sink.setLogLevels = () => undefined
  return {
    sink,
    snapshot: () => ({ ...counts }),
    problems: (since) => Object.entries(counts).filter(([key]) => /^(warn|error|fatal):/.test(key))
      .reduce((sum, [key, n]) => sum + n - (since[key] ?? 0), 0),
  }
}
function countDelta(before, after) {
  const delta = {}
  for (const key of Object.keys(after)) if (after[key] !== (before[key] ?? 0)) delta[key] = after[key] - (before[key] ?? 0)
  return delta
}

/** The HTTP spool's serialization: each row stringified when accepted, parsed back, reduced to asserted fields. */
function projectingSink() {
  const rows = []
  let unparsable = 0
  return {
    sink: {
      accept(row) {
        try {
          const parsed = JSON.parse(JSON.stringify(row) ?? 'null')
          rows.push({
            id: String(parsed?.id),
            evaluatedAt: String(parsed?.evaluatedAt),
            auditStatus: String(parsed?.auditEvidence?.status),
            current: parsed?.sourceAuthority?.current === true,
            reason: typeof parsed?.sourceAuthority?.reason === 'string' ? parsed.sourceAuthority.reason : null,
            healthy: parsed?.overallStatus === 'HEALTHY',
            limited: Array.isArray(parsed?.attention)
              && parsed.attention.some(item => item?.key === SOURCE_AUTHORITY_LIMITATION_KEY),
          })
        } catch {
          unparsable += 1
        }
      },
    },
    rows,
    unparsable: () => unparsable,
  }
}

/** The fleet test's row assertions (rollout test :1960-1975), as named checks over the projections. */
function rowChecks(rows, authorized, foreign) {
  const ids = new Set(rows.map(row => row.id))
  let notCurrent = 0
  let unavailable = 0
  let violations = 0
  const audit = {}
  for (const row of rows) {
    const status = safeText(row.auditStatus, 32)
    audit[status] = (audit[status] ?? 0) + 1
    if (row.current) continue
    notCurrent += 1
    if (row.reason === 'PUBLICATION_UNAVAILABLE') unavailable += 1
    if (row.healthy || !row.limited) violations += 1
  }
  return {
    identity: { exactFleet: rows.length === authorized.size, eachOnce: ids.size === authorized.size,
      onlyAuthorized: [...ids].every(id => authorized.has(id)), noForeign: ![...ids].some(id => foreign.has(id)) },
    currency: { everyRowCurrent: notCurrent === 0, nonCurrentRule: violations === 0,
      oneAssessmentTime: new Set(rows.map(row => row.evaluatedAt)).size === 1 },
    counts: { rows: rows.length, distinct: ids.size, notCurrent, publicationUnavailable: unavailable,
      nonCurrentViolations: violations, audit },
  }
}

/** A prerequisite: every named check true. */
function prerequisite(checks) {
  const failed = Object.entries(checks).filter(([, passed]) => passed !== true).map(([name]) => name)
  return { ok: failed.length === 0, failed }
}

/**
 * ONE POLL, adjudicated once. Invalid evidence outranks any finding: if a
 * prerequisite failed or the authority measurement is invalid, the poll is
 * UNKNOWN and every finding is kept, each as its own record. Only with all
 * of it valid does a server-proven authority finding make OBSERVED_FAILURE.
 * A poll whose predecessor was not valid is not run and is UNKNOWN.
 */
function adjudicatePoll({ prerequisites = null, authority = null, dependency = null }) {
  if (dependency !== null) {
    return { outcome: OUTCOME.unknown, invalid: [`dependency-invalid:${dependency}`], findings: [], cause: 'NOT_ESTABLISHED' }
  }
  const invalid = []
  const findings = []
  if (prerequisites === null || Object.keys(prerequisites).length === 0) invalid.push('prerequisites-not-evaluated')
  for (const [name, result] of Object.entries(prerequisites ?? {})) {
    if (result.ok === true) continue
    invalid.push(`${name}:${result.failed.join('+')}`)
    findings.push({ kind: `prerequisite:${name}`, failed: [...result.failed] })
  }
  if (authority === null) invalid.push('authority-not-measured')
  else {
    invalid.push(...authority.invalid.map(item => `authority:${item}`))
    findings.push(...authority.findings)
  }
  const outcome = invalid.length > 0 ? OUTCOME.unknown
    : authority.findings.length > 0 ? OUTCOME.observed : OUTCOME.nonReproduction
  return { outcome, invalid, findings, cause: 'NOT_ESTABLISHED' }
}

/** Scenario B is complete only when all three polls are valid; an incomplete scenario is UNKNOWN. */
function adjudicateScenarioB(polls, attempted) {
  const outcomes = [0, 1, 2].map(index => polls[index]?.verdict?.outcome ?? OUTCOME.notRun)
  const complete = attempted && outcomes.every(outcome => VALID_OUTCOMES.includes(outcome))
  const outcome = !attempted ? OUTCOME.notRun : !complete ? OUTCOME.unknown
    : outcomes.includes(OUTCOME.observed) ? OUTCOME.observed : OUTCOME.nonReproduction
  return { outcome, complete, polls: outcomes }
}

async function runScenarioB(ctx, record, observer) {
  const { run, runtime } = ctx
  const fixture = ctx.fixtures.get('B')
  const q = (label, text, params) => run.op({ label: `B ${label}`, handle: observer, boundMs: BUDGET.observerBoundMs },
    () => observer.client.query(text, params))
  const frozen = (label, name, params) => q(label, FROZEN_SQL[name].sql, params)
  const seeder = ownedPool(ctx, { role: 'b-seeder', fixture,
    options: { connectionString: ctx.connectionString, max: 2, options: '-c timezone=UTC' } })
  const paged = ownedPool(ctx, { role: 'b-paged', fixture, options: productionPoolOptions(runtime, ctx.connectionString) })
  record.pools = { seeder: seeder.configured, paged: paged.configured }
  const seed = (label, start) => run.op({ label: `B ${label}`, handle: seeder.handle, boundMs: BUDGET.seedBoundMs }, start)

  // ---- SEED. Identifiers are chosen here and owned before each write. ----
  const organization = async (name) => {
    const id = randomUUID()
    fixture.organizations.add(id)
    await seed('organization', () => seeder.prisma.organization.create({
      data: { id, name, slug: `haw70-${randomUUID().slice(0, 12)}`, status: 'ACTIVE' }, select: { id: true } }))
    return id
  }
  const organizationId = await organization('HAW70 fleet')
  const foreignId = await organization('HAW70 foreign fleet')
  const subject = randomUUID()
  const userId = randomUUID()
  const membershipId = randomUUID()
  fixture.users.add(userId)
  await seed('user', () => seeder.prisma.user.create({
    data: { id: userId, authProviderUserId: subject, email: `${subject}@example.test` }, select: { id: true } }))
  fixture.memberships.add(membershipId)
  await seed('membership', () => seeder.prisma.membership.create({
    data: { id: membershipId, userId, organizationId, role: 'MSP_OWNER', status: 'ACTIVE' }, select: { id: true } }))
  const seeded = {}
  const fleet = async (id, count, prefix) => (await frozen('fleet', 'B_FLEET_INSERT', [id, count, prefix])).rowCount
  seeded.fleet = await fleet(organizationId, B_FLEET, 'HAW70 fleet ') === B_FLEET
  seeded.foreign = await fleet(foreignId, FOREIGN_TENANTS, 'HAW70 foreign ') === FOREIGN_TENANTS
  const noise = async (id, offset, tenants, events) => (await frozen('noise', 'B_NOISE', [id, offset, tenants, events])).rowCount
  seeded.noisy = await noise(organizationId, 0, NOISY, NOISY_EVENTS) === NOISY * NOISY_EVENTS
  seeded.quiet = await noise(organizationId, NOISY, QUIET_WITH_EVENTS, QUIET_EVENTS) === QUIET_WITH_EVENTS * QUIET_EVENTS
  seeded.foreignNoise = await noise(foreignId, 0, 1, NOISY_EVENTS) === NOISY_EVENTS
  const idsOf = async (id) => new Set((await frozen('ids', 'B_IDS_OF', [id])).rows.map(row => row.id))
  const authorized = await idsOf(organizationId)
  const foreign = await idsOf(foreignId)
  for (const id of [...authorized, ...foreign]) fixture.tenants.add(id)
  seeded.authorizedCount = authorized.size === B_FLEET
  seeded.foreignCount = foreign.size === FOREIGN_TENANTS
  const names = async () => new Map((await q('names', NAMES_SQL, [organizationId])).rows.map(row => [row.id, row.name]))
  const namesAtSeed = await names()
  seeded.everyTenantNamed = namesAtSeed.size === B_FLEET && [...namesAtSeed.values()].every(name => typeof name === 'string')
  const foreignState = async () => {
    const rows = (await frozen('foreign', 'B_FOREIGN_STATE', [foreignId])).rows
    return { scopes: rows.length, history: rows.reduce((sum, row) => sum + row.history, 0), digest: sha256(JSON.stringify(rows)) }
  }
  const foreignBefore = await foreignState()
  seeded.foreignControl = foreignBefore.scopes === FOREIGN_TENANTS && foreignBefore.history === 0
  const authorization = (await q('authorization', AUTHORIZATION_SQL, [subject])).rows
  seeded.exactIdentity = authorization.length === 1 && authorization[0].user === userId && authorization[0].enabled === true
    && JSON.stringify(authorization[0].memberships) === JSON.stringify([{ organization: organizationId,
      role: 'MSP_OWNER', status: 'ACTIVE', organizationStatus: 'ACTIVE' }])
  record.seeded = seeded
  const seedFailures = prerequisite(seeded).failed
  if (seedFailures.length > 0) throw new DiagnosticFailure('b-seed', seedFailures)

  // ---- THE SERVICE, real, with guarded collaborators. ---------------------
  const accesses = []
  const consent = new runtime.consent.MicrosoftConsentService(guardedCollaborator('consent.prisma', accesses),
    guardedCollaborator('consent.secretStore', accesses))
  const service = new runtime.tenants.TenantsService(paged.prisma, consent, guardedCollaborator('notifications', accesses))
  if (service.prisma !== paged.prisma || service.microsoftConsent !== consent || !(service.logger instanceof runtime.Logger)) {
    throw new DiagnosticFailure('b-service-wiring')
  }
  const sampler = await openInstrument(ctx, { role: 'b-sampler', fixture, statementTimeoutMs: BUDGET.samplerStatementMs })
  // As PrismaService.onModuleInit does at startup (its console line omitted); the ledger records what it opens.
  paged.ledger.startWindow()
  await run.op({ label: 'B paged connect', handle: paged.handle, boundMs: BUDGET.connectBoundMs }, () => paged.prisma.$connect())
  record.startup = paged.ledger.endWindow()
  const pools = [seeder, paged]
  const instruments = [sampler]
  const ownedNow = () => ({ observer: { pid: observer.pid, startedUs: observer.startedUs, app: observer.app },
    instruments: instruments.map(({ name, pid, startedUs, app }) => ({ name, pid, startedUs, app })),
    pools: pools.map(pool => ({ name: pool.handle.name, app: pool.handle.app, live: pool.ledger.live(),
      totals: pool.ledger.totals() })) })
  const identity = { subject, email: `${subject}@example.test` }
  const logs = countingLogger()
  const savedLogger = runtime.Logger.staticInstanceRef
  runtime.Logger.overrideLogger(logs.sink)
  try {
    // POSITIVE CONTROL: the service's own logger reaches the counter.
    service.logger.warn('Tenant audit evidence read was unusable: control')
    if (logs.snapshot()['warn:audit-unusable'] !== 1) throw new DiagnosticFailure('b-logger-not-counting')

    const poll = async (label, expectedDelta, rename) => {
      const result = { label }
      const firstOp = run.lastId()
      const historyBefore = (await frozen(`${label} history`, 'B_FLEET_HISTORY', [organizationId])).rows[0]
      const before = await readBoundary(ctx, { label: `B ${label} before`, observer, pools, instruments,
        detailLost: ctx.detailLost })
      const logBefore = logs.snapshot()
      const accessesBefore = accesses.length
      const projected = projectingSink()
      paged.ledger.startWindow()
      let call = null
      try {
        await run.op({ label: `B ${label} service`, handle: paged.handle, boundMs: BUDGET.pollBoundMs,
          onRecord: (created) => { call = created } }, () => service.serveFleetForIdentity(identity, projected.sink))
      } catch { /* the call's record carries its outcome and origin */ }
      result.call = { op: call.id, outcome: call.outcome, origin: call.origin, code: call.code, elapsedMs: call.elapsedMs }
      result.pool = paged.ledger.endWindow()
      if (BAD_OUTCOMES.includes(call.outcome)) {
        // The call may still be running: nothing after it on this fleet is measurable.
        result.verdict = adjudicatePoll({ prerequisites: { timing: prerequisite({ callSettledInTime: false }) } })
        result.abort = true
        return result
      }
      const after = await readBoundary(ctx, { label: `B ${label} after`, observer, pools, instruments,
        detailLost: ctx.detailLost })
      result.boundaries = { before: before.boundary, after: after.boundary,
        explanation: explainOccupancy(before.boundary, after.boundary) }
      const historyAfter = (await frozen(`${label} history`, 'B_FLEET_HISTORY', [organizationId])).rows[0]
      result.delta = { tagged: historyAfter.tagged - historyBefore.tagged, untagged: historyAfter.untagged - historyBefore.untagged }
      result.authority = await measureAuthority(ctx, { observer, sampler, owned: ownedNow(), organizationId,
        label: `B ${label}`, expected: { scopes: B_FLEET, published: B_FLEET, pending: 0 }, detailLost: ctx.detailLost })
      const foreignAfter = await foreignState()
      const pointed = Number((await frozen(`${label} pointers`, 'A_POINTED_COUNT', [organizationId])).rows[0].count)
      const served = rowChecks(projected.rows, authorized, foreign)
      result.rows = served.counts
      result.logs = countDelta(logBefore, logs.snapshot())
      const pollOps = run.opsAfter(firstOp)
      result.prerequisites = {
        service: prerequisite({ called: call.outcome === 'ok', sinkParsed: projected.unparsable() === 0,
          collaboratorsUntouched: accesses.length === accessesBefore, noServiceWarnings: logs.problems(logBefore) === 0 }),
        identity: prerequisite(served.identity),
        currency: prerequisite({ ...served.currency, everyScopePointed: pointed === B_FLEET }),
        history: prerequisite({ delta: JSON.stringify(result.delta) === JSON.stringify(expectedDelta) }),
        foreign: prerequisite({ untouched: JSON.stringify(foreignAfter) === JSON.stringify(foreignBefore) }),
        timing: prerequisite({ consoleLatency: call.elapsedMs < CONSOLE_TIMEOUT_MS,
          everyOperationInTime: pollOps.every(item => !BAD_OUTCOMES.includes(item.outcome)) }),
        evidence: prerequisite({ boundaryBefore: before.committed, boundaryAfter: after.committed }),
        pool: prerequisite({ ...poolWindowChecks(result.pool, paged.configured.max),
          productionMax: paged.configured.max === PRODUCTION_POOL.max }),
        ...(rename === null ? {} : { rename: prerequisite(rename) }),
      }
      if (call.outcome !== 'ok') result.serviceFailure = { origin: call.origin, code: call.code, wrapped: call.wrapped }
      result.verdict = adjudicatePoll({ prerequisites: result.prerequisites, authority: result.authority })
      return result
    }

    /** The frozen rename, its target set read first by the rename's own subquery. */
    const renameFifty = async () => {
      const targets = new Set((await q('rename targets', RENAME_TARGETS_SQL, [organizationId, RENAMED])).rows.map(row => row.id))
      const namesBefore = await names()
      const renamed = (await frozen('rename', 'B_RENAME', [organizationId, RENAMED])).rowCount
      const namesAfter = await names()
      const changed = [...namesAfter].filter(([id, name]) => namesBefore.get(id) !== name)
      return {
        rowCount: renamed === RENAMED,
        fiftyChanged: changed.length === RENAMED,
        exactTargets: changed.length === targets.size && changed.every(([id]) => targets.has(id)),
        suffixOnly: changed.every(([id, name]) => typeof namesBefore.get(id) === 'string'
          && name === `${namesBefore.get(id)} (renamed)`),
        noneNull: [...namesAfter.values()].every(name => typeof name === 'string') && namesAfter.size === B_FLEET,
      }
    }

    record.polls = []
    let dependency = null
    for (const [label, expectedDelta, renames] of [
      ['poll 1, publish', { tagged: B_FLEET, untagged: 0 }, false],
      ['poll 2, unchanged', { tagged: 0, untagged: 0 }, false],
      ['poll 3, subset changed', { tagged: RENAMED, untagged: 0 }, true],
    ]) {
      if (dependency !== null) {
        record.polls.push({ label, verdict: adjudicatePoll({ dependency }) })
        continue
      }
      const rename = renames ? await renameFifty() : null
      if (rename !== null) record.rename = rename
      const result = await poll(label, expectedDelta, rename)
      record.polls.push(result)
      if (result.abort) throw new DiagnosticFailure('b-poll-not-settled', [label])
      if (!VALID_OUTCOMES.includes(result.verdict.outcome)) dependency = label
    }
    record.collaboratorAccesses = accesses.slice(0, 16)
  } finally {
    runtime.Logger.staticInstanceRef = savedLogger
    record.pagedLedger = paged.ledger.summary()
    record.seederLedger = seeder.ledger.summary()
    if (record.pagedLedger.eventsDropped + record.seederLedger.eventsDropped > 0) ctx.detailLost.push('B ledger events')
  }
}

// ---------------------------------------------------------------------------
// RELEASE. Writers are proven stopped BEFORE anything is deleted, verified or
// started: the work operations are joined, every handle of the fixture is
// closed, the work is joined again, and another session must see none of
// the fixture's run-scoped sessions (or its instruments by pid and start, or
// workers they lead) inside the visibility window. Only then are its rows
// deleted by owned identifiers, from that other session, and the residue
// verified. Every join and read inherits the run's deadline model, so a
// result observed after its limit grants nothing.
//
// A release is VERIFIED when its rows are proven gone (safe cleanup), and
// CLEAN only when, in addition, every join of the attempt was on time and no
// operation of the attempt was late, timed out or refused. A measurement
// needs a clean release; a later cleanup attempt that verifies the rows
// records its own success and never rewrites an earlier attempt. Anything
// unproven is CLEANUP_UNCERTAIN. No backend is ever signalled.
// ---------------------------------------------------------------------------
async function awaitSessionsGone(ctx, verifier, fixture) {
  const { run } = ctx
  const apps = fixture.handles.map(handle => handle.app).filter(app => typeof app === 'string')
  const identities = fixture.handles.filter(handle => handle.pid !== null && handle.startedUs !== null)
    .map(handle => `${handle.pid}@${handle.startedUs}`)
  const leaders = [...new Set(fixture.handles.flatMap(handle => (handle.kind === 'pool'
    ? handle.owned?.ledger.ever() ?? [] : handle.pid === null ? [] : [handle.pid])))]
  // The window is a child of the hard deadline; every read inherits it at admission and at settlement.
  const window = run.deadline(`visibility ${fixture.name}`, BUDGET.releaseVisibleMs, run.hard)
  const result = { reads: 0, remaining: null, gone: false, exhausted: false, failure: null,
    windowLimitAtMs: run.rel(window.limit) }
  for (;;) {
    if (window.left() < BUDGET.cleanupFloorMs) {
      result.exhausted = true
      return result
    }
    try {
      const rows = (await run.op({ label: `verify ${fixture.name} sessions`, phase: 'cleanup', handle: verifier,
        boundMs: BUDGET.cleanupStatementMs, within: window },
      () => verifier.client.query(SESSIONS_SQL, [apps, identities, leaders]))).rows
      result.reads += 1
      result.remaining = rows.length === 1 ? safeNumber(rows[0].n) : null
    } catch (error) {
      // A late zero lands here: the read settled after the window, so it proves nothing.
      result.failure = failureRecord(error).code
      return result
    }
    if (result.remaining === 0) {
      // Settled by the window's limit (the operation rejected anything later): a timely zero.
      result.gone = true
      return result
    }
    const wait = Math.min(BUDGET.sampleIntervalMs, window.left() - BUDGET.cleanupFloorMs)
    if (!(wait > 0)) {
      result.exhausted = true
      return result
    }
    await delay(wait)
  }
}

async function deleteOwnedRows(ctx, verifier, fixture, frozenSingle) {
  const { run } = ctx
  const failures = []
  const exec = async (label, text, params) => {
    try {
      return await run.op({ label: `release ${fixture.name} ${label}`, phase: 'cleanup', handle: verifier,
        boundMs: BUDGET.cleanupStatementMs }, () => verifier.client.query(text, params))
    } catch (error) {
      failures.push(`${label}:${failureRecord(error).code}`)
      return null
    }
  }
  const organizations = [...fixture.organizations]
  if (organizations.length > 0) {
    const tenants = await exec('tenants', OWNED_TENANTS_SQL, [organizations])
    for (const row of tenants?.rows ?? []) fixture.tenants.add(row.id)
    if (frozenSingle) {
      // Scenario A's own release statements (publication test :68-72), per owned organization.
      for (const id of organizations) {
        await exec('organization', FROZEN_SQL.A_RELEASE_ORGANIZATION.sql, [id])
        await exec('invalidations', FROZEN_SQL.A_RELEASE_INVALIDATIONS.sql, [id])
        await exec('authorities', FROZEN_SQL.A_RELEASE_AUTHORITIES.sql, [id])
      }
    } else {
      await exec('organizations', RELEASE_ORGANIZATIONS_SQL, [organizations])
      await exec('invalidations', FROZEN_SQL.B_RELEASE_INVALIDATIONS.sql, [organizations])
      await exec('authorities', FROZEN_SQL.B_RELEASE_AUTHORITIES.sql, [organizations])
    }
  }
  if (fixture.users.size > 0) await exec('users', RELEASE_USERS_SQL, [[...fixture.users]])
  return failures
}

/** No owned row remains in any public table keyed by an owned organization, tenant or user. */
async function verifyResidue(ctx, verifier, fixture) {
  const { run } = ctx
  const read = (label, text, params) => run.op({ label: `verify ${fixture.name} ${label}`, phase: 'cleanup',
    handle: verifier, boundMs: BUDGET.cleanupStatementMs }, () => verifier.client.query(text, params))
  const result = { complete: false, residue: {}, failure: null }
  try {
    const lists = { organizations: [...fixture.organizations], tenants: [...fixture.tenants], users: [...fixture.users],
      memberships: [...fixture.memberships] }
    const columns = (await read('columns', RESIDUE_COLUMNS_SQL, [Object.keys(RESIDUE_KEYS)])).rows
    if (columns.length === 0) throw new DiagnosticFailure('residue-columns-empty')
    for (const [relation, column, listName] of [
      ...columns.map(entry => [entry.relation, entry.column, RESIDUE_KEYS[entry.column]]),
      ...RESIDUE_IDENTITIES,
    ]) {
      if (lists[listName].length === 0) continue
      const text = `SELECT count(*)::int AS n FROM public.${verifier.client.escapeIdentifier(relation)}`
        + ` WHERE ${verifier.client.escapeIdentifier(column)}::text = ANY ($1::text[])`
      const n = (await read('residue', text, [lists[listName]])).rows[0].n
      if (n !== 0) result.residue[`${safeText(relation, 64)}.${safeText(column, 64)}`] = n
    }
    result.complete = true
  } catch (error) {
    result.failure = failureRecord(error).code
  }
  return result
}

/**
 * Release one fixture completely, verified from `verifier`, a session of
 * another fixture. `purpose` is 'measurement' (A before B) or 'cleanup'.
 */
async function releaseFixture(ctx, fixture, verifier, { frozenSingle = false, purpose = 'cleanup' } = {}) {
  const { run } = ctx
  const firstOp = run.lastId()
  const release = { fixture: fixture.name, purpose,
    attempt: ctx.releases.filter(item => item.fixture === fixture.name).length + 1, joins: [], closeFailures: [],
    sessions: null, writersStopped: false, rowFailures: [], residue: null, verified: false, badOps: [], clean: false }
  fixture.release = release
  ctx.releases.push(release)
  const finish = () => {
    release.badOps = run.opsAfter(firstOp).filter(item => BAD_OUTCOMES.includes(item.outcome)).map(item => item.id)
    release.clean = release.verified && release.joins.every(item => item.joined) && release.badOps.length === 0
    return release
  }
  const first = await run.join('work', BUDGET.joinMs, `release ${fixture.name} before close`)
  release.joins.push(first)
  for (const handle of fixture.handles) release.closeFailures.push(...await closeHandle(run, handle))
  const joined = first.joined ? first : await run.join('work', BUDGET.joinMs, `release ${fixture.name} after close`)
  if (joined !== first) release.joins.push(joined)
  if (verifier === null || verifier.state !== 'open') {
    release.sessions = { reads: 0, remaining: null, gone: false, exhausted: false, failure: 'no-verifier' }
    return finish()
  }
  release.sessions = await awaitSessionsGone(ctx, verifier, fixture)
  release.writersStopped = joined.joined && release.closeFailures.length === 0 && release.sessions.gone
  if (!release.writersStopped) return finish()
  release.rowFailures = await deleteOwnedRows(ctx, verifier, fixture, frozenSingle)
  release.residue = await verifyResidue(ctx, verifier, fixture)
  release.verified = release.rowFailures.length === 0 && release.residue.complete
    && Object.keys(release.residue.residue).length === 0
  return finish()
}

/**
 * FINAL CLEANUP, inside the reserve. Every fixture still owning anything is
 * released through a cleanup session opened in the cleanup phase (its
 * connect included) and checked against the target. With no verified target nothing was written, so its
 * handles are only closed. The cleanup session's own exit is unobservable.
 */
async function finalCleanup(ctx) {
  const { run } = ctx
  const cleanup = { verifier: null, reasons: [], verified: false }
  const pending = ctx.fixtures.all().filter(fixture => fixture.name !== 'cleanup' && ownsAnything(fixture)
    && fixture.release?.verified !== true)
  const targetUsable = ctx.targets.length > 0 && !ctx.targetRefused && ctx.runtime !== null
  if (pending.length > 0 && !targetUsable) {
    for (const fixture of pending) {
      const join = await run.join('work', BUDGET.joinMs, `close ${fixture.name}`)
      const failures = []
      for (const handle of fixture.handles) failures.push(...await closeHandle(run, handle))
      const wrote = fixture.organizations.size + fixture.users.size + fixture.memberships.size > 0
      const verified = join.joined && failures.length === 0 && !wrote
      const release = { fixture: fixture.name, purpose: 'cleanup', joins: [join], closeFailures: failures, wrote,
        note: 'target not verified, nothing written, connections closed only', verified, clean: false }
      fixture.release = release
      ctx.releases.push(release)
    }
  } else if (pending.length > 0) {
    let verifier = null
    try {
      // The cleanup session deletes, so it must be on the verified target too.
      const opened = await openInstrument(ctx, { role: 'cleanup', fixture: ctx.fixtures.get('cleanup'),
        statementTimeoutMs: BUDGET.cleanupStatementMs, phase: 'cleanup' })
      const rows = (await run.op({ label: 'target cleanup', phase: 'cleanup', handle: opened,
        boundMs: BUDGET.cleanupStatementMs }, () => opened.client.query(TARGET_SQL))).rows
      verifyTarget(rows[0], ctx.migrations)
      verifier = opened
      cleanup.verifier = 'opened'
    } catch (error) {
      cleanup.verifier = failureRecord(error).code
    }
    for (const fixture of pending) {
      await releaseFixture(ctx, fixture, verifier, { frozenSingle: fixture.name === 'A', purpose: 'cleanup' })
    }
  }
  for (const handle of ctx.fixtures.get('cleanup').handles) {
    const failures = await closeHandle(run, handle)
    if (failures.length > 0) cleanup.reasons.push(...failures)
  }
  const work = await run.join('work', BUDGET.joinMs, 'final work')
  const cleaning = await run.join('cleanup', BUDGET.joinMs, 'final cleanup')
  if (!work.joined) cleanup.reasons.push('work-pending')
  if (!cleaning.joined) cleanup.reasons.push('cleanup-pending')
  for (const fixture of ctx.fixtures.all()) {
    if (fixture.name === 'cleanup' || !ownsAnything(fixture)) continue
    if (fixture.release?.verified !== true) cleanup.reasons.push(`${fixture.name}:not-released`)
  }
  cleanup.verified = cleanup.reasons.length === 0
  return cleanup
}

// ---------------------------------------------------------------------------
// ONE DECISION, from the records. Precedence: NOT_RUN (not registered);
// CLEANUP_UNCERTAIN (any owned object, session or operation not proven
// released, or anything still pending); MEASURED only if both scenarios are
// valid, nothing was fatal, no operation timed out, settled late or was
// refused, no fault (client, pool or checkout error, failed instrument read,
// drained late completion) and no failed join was recorded, A's measurement
// release was clean, no required detail was lost, and the decision is taken
// inside the hard deadline; otherwise INCOMPLETE. Cleanup can turn
// CLEANUP_UNCERTAIN into INCOMPLETE; nothing it does can turn an invalid
// measurement into MEASURED.
// ---------------------------------------------------------------------------
function decide({ registered, fatal, outcomes, releases = [], cleanup, ledger, detailLost, decidedAtMs }) {
  if (!registered) return { verdict: 'NOT_RUN', reasons: [] }
  const uncertain = cleanup?.verified === true ? []
    : Array.isArray(cleanup?.reasons) && cleanup.reasons.length > 0 ? [...cleanup.reasons] : ['cleanup-not-verified']
  if (ledger.pending.length > 0) uncertain.push(`pending:${ledger.pending.length}`)
  if (uncertain.length > 0) return { verdict: 'CLEANUP_UNCERTAIN', reasons: uncertain }
  const reasons = []
  if (fatal !== null) reasons.push(`fatal:${fatal.code}`)
  if (!VALID_OUTCOMES.includes(outcomes.A)) reasons.push(`A:${outcomes.A}`)
  if (outcomes.BComplete !== true) reasons.push(`B:${outcomes.B}`)
  const measured = releases.filter(item => item.purpose === 'measurement')
  if (!measured.some(item => item.fixture === 'A')) reasons.push('release A:no-measurement-release')
  for (const item of measured) if (item.clean !== true) reasons.push(`release ${item.fixture}:not-clean`)
  for (const record of ledger.ops) if (BAD_OUTCOMES.includes(record.outcome)) reasons.push(`op ${record.id}:${record.outcome}`)
  for (const item of ledger.faults) reasons.push(`fault:${item.kind}`)
  for (const item of ledger.joins) if (!item.joined) reasons.push(`join:${item.label}`)
  for (const item of detailLost) reasons.push(`detail-lost:${item}`)
  if (!(Number.isFinite(decidedAtMs) && decidedAtMs <= ledger.hardAtMs)) reasons.push('past-hard-deadline')
  return { verdict: reasons.length === 0 ? 'MEASURED' : 'INCOMPLETE', reasons }
}

// ---------------------------------------------------------------------------
// EVIDENCE: the whole record, sanitized, never reduced. It is printed in
// numbered chunks of at most 8,000 bytes and closed by the sha256 of their
// concatenation, so a reviewer can rebuild and verify it from the log. The
// text is printable ASCII without '#' or a backslash, so the TAP reporter
// passes it unescaped. A cap that drops a required collection, a sanitizer
// redaction, or a total over the bound is recorded as detail lost, which
// precludes MEASURED.
// ---------------------------------------------------------------------------
const UUID_TEXT = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i
const SCHEME_TEXT = /[a-z][a-z0-9+.-]*:\/\//i

/**
 * Every string is re-checked at the sink: plain characters only, no scheme,
 * no UUID. Null stays null. A string redacted here, or already reduced to the
 * redaction marker upstream, is counted: either is lost detail.
 */
function sanitizeEvidence(value, counter = { redacted: 0 }) {
  if (typeof value === 'string') {
    if (value.length > 256 || !SAFE_TEXT.test(value) || SCHEME_TEXT.test(value) || UUID_TEXT.test(value)) {
      counter.redacted += 1
      return '<redacted>'
    }
    if (value.includes('<redacted>')) counter.redacted += 1
    return value
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (value === null || value === undefined || typeof value === 'boolean') return value ?? null
  if (typeof value === 'bigint') return safeNumber(value)
  if (Array.isArray(value)) return value.map(item => sanitizeEvidence(item, counter))
  if (typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value)) {
      if (key.length > 192 || !SAFE_TEXT.test(key) || UUID_TEXT.test(key) || key.includes('<redacted>')) {
        counter.redacted += 1
        out[`<key${counter.redacted}>`] = sanitizeEvidence(item, counter)
      } else {
        out[key] = sanitizeEvidence(item, counter)
      }
    }
    return out
  }
  counter.redacted += 1
  return null
}

/** The evidence as one printable text, and every reason it would not be complete. */
function serializeEvidence(evidence) {
  const counter = { redacted: 0 }
  const text = JSON.stringify(sanitizeEvidence(evidence, counter))
  const losses = []
  if (counter.redacted > 0) losses.push(`sanitized:${counter.redacted}`)
  if (!/^[\x20-\x7e]*$/.test(text) || /[#\\]/.test(text)) losses.push('tap-unsafe')
  if (Buffer.byteLength(text) > EVIDENCE.totalBytes - EVIDENCE.marginBytes) losses.push('total-bound')
  return { text, losses }
}

/** Numbered chunk lines and the digest line. Rebuild by stripping each line's prefix and concatenating. */
function evidenceLines(text) {
  const chunks = []
  for (let index = 0; index < text.length; index += EVIDENCE.chunkBytes) chunks.push(text.slice(index, index + EVIDENCE.chunkBytes))
  if (chunks.length === 0) chunks.push('')
  return [
    ...chunks.map((chunk, index) => `HAW70-SCALE-DIAG-R3-EVIDENCE ${index + 1}/${chunks.length} ${chunk}`),
    `HAW70-SCALE-DIAG-R3-DIGEST sha256=${sha256(text)} bytes=${Buffer.byteLength(text)} chunks=${chunks.length}`,
  ]
}

/** Rebuild the evidence text from its lines and check it against the digest line (used by the controls). */
function rebuildEvidence(lines) {
  const digestLine = lines.find(line => line.startsWith('HAW70-SCALE-DIAG-R3-DIGEST '))
  const match = digestLine === undefined ? null : /^HAW70-SCALE-DIAG-R3-DIGEST sha256=([0-9a-f]{64}) bytes=([0-9]+) chunks=([0-9]+)$/.exec(digestLine)
  if (match === null) return null
  const parts = lines.filter(line => line.startsWith('HAW70-SCALE-DIAG-R3-EVIDENCE '))
    .map(line => /^HAW70-SCALE-DIAG-R3-EVIDENCE ([0-9]+)\/([0-9]+) (.*)$/s.exec(line))
  if (parts.length !== Number(match[3]) || parts.some((part, index) => part === null || Number(part[1]) !== index + 1
    || Number(part[2]) !== parts.length)) return null
  const text = parts.map(part => part[3]).join('')
  return sha256(text) === match[1] && Buffer.byteLength(text) === Number(match[2]) ? text : null
}

/** The ledger for evidence, its operation list bounded; a cut is detail lost. */
function ledgerEvidence(ledger, detailLost) {
  if (ledger.ops.length > EVIDENCE.maxOps) detailLost.push('operations')
  return { ...ledger, ops: ledger.ops.slice(0, EVIDENCE.maxOps) }
}

const say = (context, line) => {
  try { context.diagnostic(line) } catch { process.stderr.write(`${line}\n`) }
}

// ---------------------------------------------------------------------------
// THE REGISTERED TEST. Registration and every guard come before the first
// connection; A, its proven release, then B; the final cleanup inside the
// reserve; then ONE decision and the evidence.
// ---------------------------------------------------------------------------
test('HAW-70 scale occupancy diagnostic R3: two scale scenarios on owned fixtures, one decision',
  { timeout: BUDGET.overallMs + 30_000 }, async (context) => {
    const decided = registration(process.env)
    if (decided.state === 'not-run') {
      say(context, `HAW70-SCALE-DIAG-R3 ${OUTCOME.notRun}: ${decided.reason}`)
      context.skip(decided.reason)
      return
    }
    if (decided.state !== 'run') throw new DiagnosticFailure('registration', [decided.reason])

    const classes = emptyClasses()
    const run = createRun({ overallMs: BUDGET.overallMs, reserveMs: BUDGET.cleanupReserveMs, classes })
    const ctx = { run, classes, token: randomBytes(4).toString('hex'), fixtures: createFixtures(), releases: [],
      detailLost: [], targets: [], targetRefused: false, runtime: null, connectionString: null, migrations: null }
    ctx.guardTarget = async (handle) => {
      const rows = (await run.op({ label: `target ${handle.name}`, handle, boundMs: BUDGET.observerBoundMs },
        () => handle.client.query(TARGET_SQL))).rows
      try {
        ctx.targets.push(verifyTarget(rows[0], ctx.migrations))
      } catch (error) {
        ctx.targetRefused = true
        throw error
      }
    }
    const evidence = { schema: EVIDENCE_SCHEMA, verdict: null, reasons: [], reasonsTotal: 0, outcomes: null,
      source: null, frozenSql: null, indexNames: null, targets: ctx.targets,
      scenarios: { A: { attempted: false }, B: { attempted: false } }, releases: ctx.releases, cleanup: null, ledger: null, detailLost: ctx.detailLost, fatal: null, limits: LIMITS,
      historicalRuns: 'not attributed', cause: 'NOT_ESTABLISHED' }
    try {
      // ---- EVERY GUARD BEFORE THE FIRST CONNECTION. ------------------------
      const source = verifySource(process.env)
      ctx.migrations = source.migrations
      evidence.source = { head: source.head, migrations: source.migrations.length,
        migrationsDigest: sha256(source.migrations.join('\n')) }
      evidence.frozenSql = verifyFrozenSql()
      evidence.indexNames = verifyIndexNames()
      ctx.runtime = await loadRuntime(classes)
      const url = ctx.runtime.disposable.assertDisposableTestDatabase()
      if (url.port !== '5432') throw new DiagnosticFailure('not-the-ci-service')
      ctx.connectionString = process.env.DATABASE_URL

      // ---- SCENARIO A, then its proven release from B's observer. ----------
      evidence.scenarios.A.attempted = true
      try {
        await runScenarioA(ctx, evidence.scenarios.A)
      } catch (error) {
        evidence.scenarios.A.failure = failureRecord(error, classes)
        if (ctx.targetRefused) throw error
      }
      const bObserver = await openInstrument(ctx, { role: 'b-observer', fixture: ctx.fixtures.get('B'),
        statementTimeoutMs: BUDGET.observerStatementMs })
      await ctx.guardTarget(bObserver)
      const releasedA = await releaseFixture(ctx, ctx.fixtures.get('A'), bObserver,
        { frozenSingle: true, purpose: 'measurement' })

      // ---- SCENARIO B, only after A's release was clean: writers proven ----
      // ---- stopped and rows gone, every step on time. ----------------------
      if (!releasedA.clean) {
        evidence.scenarios.B.notRunReason = 'scenario A release not clean'
      } else {
        evidence.scenarios.B.attempted = true
        try {
          await runScenarioB(ctx, evidence.scenarios.B, bObserver)
        } catch (error) {
          evidence.scenarios.B.failure = failureRecord(error, classes)
        }
      }
    } catch (error) {
      evidence.fatal = failureRecord(error, classes)
    } finally {
      try {
        evidence.cleanup = await finalCleanup(ctx)
      } catch (error) {
        evidence.cleanup = { verifier: null, reasons: [`cleanup-failed:${failureRecord(error, classes).code}`], verified: false }
      }
      const a = evidence.scenarios.A
      const b = adjudicateScenarioB(evidence.scenarios.B.polls ?? [], evidence.scenarios.B.attempted)
      evidence.outcomes = { A: !a.attempted ? OUTCOME.notRun : a.verdict?.outcome ?? OUTCOME.unknown,
        B: b.outcome, BComplete: b.complete, BPolls: b.polls, cause: 'NOT_ESTABLISHED' }
      evidence.ledger = ledgerEvidence(run.ledger(), ctx.detailLost)
      ctx.detailLost.push(...serializeEvidence({ ...evidence, verdict: 'CLEANUP_UNCERTAIN' }).losses)
      const decision = decide({ registered: true, fatal: evidence.fatal, outcomes: evidence.outcomes,
        releases: ctx.releases, cleanup: evidence.cleanup, ledger: evidence.ledger, detailLost: ctx.detailLost, decidedAtMs: run.rel(run.now()) })
      evidence.verdict = decision.verdict
      evidence.reasons = decision.reasons.slice(0, 64)
      evidence.reasonsTotal = decision.reasons.length
      let final = serializeEvidence(evidence)
      if (final.losses.length > 0) {
        // Never MEASURED with lost detail; past the bound, the summary alone is printed.
        if (evidence.verdict === 'MEASURED') evidence.verdict = 'INCOMPLETE'
        ctx.detailLost.push(...final.losses.map(loss => `final:${loss}`))
        final = serializeEvidence(final.losses.includes('total-bound') || final.losses.includes('tap-unsafe')
          ? { schema: evidence.schema, verdict: evidence.verdict, reasons: evidence.reasons, outcomes: evidence.outcomes,
            cleanup: evidence.cleanup, detailLost: ctx.detailLost }
          : evidence)
      }
      for (const line of evidenceLines(final.text)) say(context, line)
    }
    if (evidence.verdict !== 'MEASURED') {
      throw new DiagnosticFailure(evidence.verdict === 'CLEANUP_UNCERTAIN' ? 'cleanup-uncertain' : 'incomplete',
        [`A=${evidence.outcomes.A}`, `B=${evidence.outcomes.B}`])
    }
  })

// ---------------------------------------------------------------------------
// OFFLINE CONTROLS. No database, network or child process. Each drives the
// real function that decides, with inputs that differ only in what it
// decides, and shows both answers. Installed classes come from this
// backend's node_modules, never from look-alike objects.
// ---------------------------------------------------------------------------
const installed = createRequire(join(BACKEND, 'package.json'))
const installedClasses = () => ({
  DatabaseError: installed('pg').DatabaseError,
  PrismaKnownError: installed('@prisma/client-runtime-utils').PrismaClientKnownRequestError,
  HttpException: installed('@nestjs/common').HttpException,
})
const originOf = (result) => ({ origin: result.origin, code: result.code, sqlState: result.sqlState,
  timeoutKind: result.timeoutKind })

test('offline control: error origin is decided by installed class identity, and 57014 is split', () => {
  const classes = installedClasses()
  assert.equal(installed('pg').DatabaseError, installed('pg-protocol').DatabaseError)
  const server = (message, code) => Object.assign(new classes.DatabaseError(message, 0, 'error'), { code, severity: 'ERROR' })
  const timedOut = server(STATEMENT_TIMEOUT_MESSAGE, '57014')
  const at = (elapsedMs, statementTimeoutMs = 25_000) => ({ elapsedMs, statementTimeoutMs })
  assert.deepEqual(originOf(classifyError(timedOut, classes, at(25_010))),
    { origin: 'server', code: 'sqlstate:57014', sqlState: '57014', timeoutKind: 'statement-timeout' })
  assert.equal(classifyError(timedOut, classes, at(900)).timeoutKind, 'statement-timeout-early')
  assert.equal(classifyError(timedOut, classes, at(30_000, null)).timeoutKind, 'statement-timeout-early')
  assert.equal(classifyError(server(USER_CANCEL_MESSAGE, '57014'), classes, at(30_000)).timeoutKind, 'cancel-request')
  assert.equal(classifyError(server('canceling autovacuum task', '57014'), classes, at(30_000)).timeoutKind, 'cancel-other')
  assert.deepEqual(originOf(classifyError(server('lock', '55P03'), classes)),
    { origin: 'server', code: 'sqlstate:55P03', sqlState: '55P03', timeoutKind: null })
  // Shape is not identity: a look-alike, or the right class without the installed classes, is not server.
  const lookalike = Object.assign(new Error(STATEMENT_TIMEOUT_MESSAGE), { code: '57014', severity: 'ERROR' })
  assert.equal(classifyError(lookalike, classes, at(25_010)).origin, 'unknown')
  assert.equal(classifyError(timedOut, emptyClasses(), at(25_010)).origin, 'unknown')
  // EPIPE and P2024 are five characters and are not SQLSTATEs.
  assert.deepEqual(originOf(classifyError(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }), classes)),
    { origin: 'driver', code: 'socket:EPIPE', sqlState: null, timeoutKind: null })
  const poolTimeout = new classes.PrismaKnownError('timed out', { code: 'P2024', clientVersion: '7.9.1' })
  assert.deepEqual(originOf(classifyError(poolTimeout, classes)),
    { origin: 'prisma', code: 'prisma:P2024', sqlState: null, timeoutKind: null })
  const wrapped = new classes.PrismaKnownError('database', { code: 'P2039', clientVersion: '7.9.1',
    meta: { driverAdapterError: { cause: { kind: 'postgres', originalCode: '57014' } } } })
  const wrappedOrigin = classifyError(wrapped, classes, at(25_010))
  assert.deepEqual([wrappedOrigin.origin, wrappedOrigin.wrapped, wrappedOrigin.timeoutKind], ['prisma', 'sqlstate:57014', null])
  assert.equal(classifyError(Object.assign(new Error('x'), { code: 'P2024' }), classes).origin, 'unknown')
  assert.equal(classifyError(new Error('Connection terminated unexpectedly'), classes).code,
    'driver:connection-terminated-unexpectedly')
  assert.equal(classifyError(new (installed('@nestjs/common').ForbiddenException)(), classes).code, 'http:403')
})

test('offline control: an operation settles once, by its own limit, whatever the timers did', async () => {
  let clock = 0
  const run = createRun({ overallMs: 10_000, reserveMs: 2_000, classes: emptyClasses(), now: () => clock })
  const record = (label) => run.ledger().ops.find(item => item.label === label)
  const client = run.handle({ name: 'client', kind: 'client', fixture: 'X' })
  await assert.rejects(run.op({ label: 'before connect', handle: client, boundMs: 50 }, async () => 1), DeadlineRefused)
  await run.op({ label: 'connect', handle: client, boundMs: 50, allow: 'connect' }, async () => 1)
  assert.equal(client.state, 'open')
  // Resolved after its limit, before its timer callback could run: rejected, and the handle retired.
  await assert.rejects(run.op({ label: 'late', handle: client, boundMs: 50 }, async () => { clock += 60; return 'value' }),
    DeadlineExceeded)
  assert.deepEqual([record('late').outcome, client.state], ['late-ok', 'retired'])
  await assert.rejects(run.op({ label: 'on retired', handle: client, boundMs: 50 }, async () => 1), DeadlineRefused)
  assert.equal(await run.op({ label: 'close retired', handle: client, boundMs: 50, allow: 'close' }, async () => 'ok'), 'ok')
  const failing = run.handle({ name: 'failing', kind: 'pool', fixture: 'X' })
  await assert.rejects(run.op({ label: 'late error', handle: failing, boundMs: 50 },
    async () => { clock += 60; throw Object.assign(new Error('x'), { code: 'EPIPE' }) }), DeadlineExceeded)
  assert.deepEqual([record('late error').outcome, record('late error').lateCode], ['late-error', 'socket:EPIPE'])
  // Timed out by its timer, then completed: drained, kept as a fault, and joined only once it settles.
  const pool = run.handle({ name: 'pool', kind: 'pool', fixture: 'X' })
  let finish
  await assert.rejects(run.op({ label: 'hangs', handle: pool, boundMs: 20 }, () => new Promise(resolve => { finish = resolve })),
    DeadlineExceeded)
  assert.deepEqual([record('hangs').outcome, pool.state], ['timeout', 'retired'])
  assert.equal((await run.join('cleanup', 10, 'cleanup only')).joined, true, 'pending work does not hold cleanup')
  const blocked = await run.join('work', 10, 'work blocked')
  assert.deepEqual([blocked.joined, blocked.remaining], [false, [record('hangs').id]])
  finish('eventually')
  assert.equal((await run.join('work', 100, 'work drained')).joined, true)
  assert.equal(record('hangs').drained, 'ok')
  assert.ok(run.ledger().faults.some(item => item.kind === 'late-completion' && item.op === record('hangs').id))
  assert.equal(run.ledger().joins.filter(item => !item.joined).length, 1, 'the failed join is kept')
  // Admission: work must fit before the work deadline; cleanup has the reserve down to its floor.
  clock = 7_950
  await assert.rejects(run.op({ label: 'too long', boundMs: 100 }, async () => 1), DeadlineRefused)
  assert.equal(await run.op({ label: 'reserve', phase: 'cleanup', boundMs: 1_000 }, async () => 2), 2)
  clock = 9_800
  await assert.rejects(run.op({ label: 'no reserve left', phase: 'cleanup', boundMs: 1_000 }, async () => 1),
    DeadlineRefused)
  // A child deadline never outlives its parent, and an operation inherits it at admission and at settlement.
  clock = 5_000
  assert.equal(run.deadline('longer than the run', 1e9).limit, run.hardAt)
  const step = run.deadline('step', 1_000)
  assert.equal(await run.op({ label: 'inside step', phase: 'cleanup', boundMs: 15_000, within: step }, async () => 3), 3)
  assert.equal(record('inside step').limitAtMs, 6_000, 'the 15 s bound is cut to the step')
  await assert.rejects(run.op({ label: 'past step', phase: 'cleanup', boundMs: 15_000, within: step },
    async () => { clock += 1_500; return 0 }), DeadlineExceeded)
  assert.deepEqual([record('past step').outcome, record('past step').within], ['late-ok', 'step'])
  clock = 5_800
  await assert.rejects(run.op({ label: 'step nearly over', phase: 'cleanup', boundMs: 15_000, within: step },
    async () => 1), DeadlineRefused)
  assert.equal(record('step nearly over').code, 'refused:deadline:step')
})

const VALID_PREREQUISITES = Object.freeze({ service: prerequisite({ called: true, sinkParsed: true }),
  identity: prerequisite({ exactFleet: true }), history: prerequisite({ delta: true }), timing: prerequisite({ consoleLatency: true }) })
const EXPECTED_AUTHORITY = Object.freeze({ scopes: B_FLEET, published: B_FLEET, pending: 0 })
const measured = (judged) => ({ ...judged, valid: judged.invalid.length === 0 })
const cleanLedger = (extra = {}) => ({ ops: [{ id: 1, outcome: 'ok' }], faults: [], joins: [{ label: 'j', joined: true }],
  pending: [], hardAtMs: 1_000, ...extra })
const CLEAN_A = Object.freeze({ fixture: 'A', purpose: 'measurement', verified: true, clean: true })
const decided = (extra = {}) => decide({ registered: true, fatal: null,
  outcomes: { A: OUTCOME.nonReproduction, B: OUTCOME.nonReproduction, BComplete: true }, releases: [CLEAN_A],
  cleanup: { verified: true, reasons: [] }, ledger: cleanLedger(), detailLost: [], decidedAtMs: 10, ...extra })
const decision = (extra = {}) => decided(extra).verdict

test('offline control: invalid evidence outranks a finding, and three such polls cannot pass', () => {
  const zeroPublished = judgeAuthority({ outcome: 'ok' }, [{ scopes: B_FLEET, published: 0, pending: B_FLEET }],
    EXPECTED_AUTHORITY)
  const rejected = { ...VALID_PREREQUISITES, service: prerequisite({ called: false, sinkParsed: true }),
    identity: prerequisite({ exactFleet: false }), history: prerequisite({ delta: false }) }
  const unknown = adjudicatePoll({ prerequisites: rejected, authority: measured(zeroPublished) })
  assert.equal(unknown.outcome, OUTCOME.unknown)
  assert.deepEqual(unknown.findings.map(item => item.kind),
    ['prerequisite:service', 'prerequisite:identity', 'prerequisite:history', 'authority-values'])
  const three = adjudicateScenarioB([1, 2, 3].map(() => ({ verdict: unknown })), true)
  assert.deepEqual([three.outcome, three.complete], [OUTCOME.unknown, false])
  assert.equal(decision({ outcomes: { A: OUTCOME.nonReproduction, B: three.outcome, BComplete: three.complete } }),
    'INCOMPLETE')
  // The same finding with every prerequisite valid is a reproduced failure, and the scenario is complete.
  const observed = adjudicatePoll({ prerequisites: VALID_PREREQUISITES, authority: measured(zeroPublished) })
  const clean = adjudicatePoll({ prerequisites: VALID_PREREQUISITES, authority: measured(judgeAuthority({ outcome: 'ok' },
    [{ ...EXPECTED_AUTHORITY }], EXPECTED_AUTHORITY)) })
  assert.deepEqual([observed.outcome, clean.outcome], [OUTCOME.observed, OUTCOME.nonReproduction])
  const complete = adjudicateScenarioB([{ verdict: observed }, { verdict: clean }, { verdict: clean }], true)
  assert.deepEqual([complete.outcome, complete.complete], [OUTCOME.observed, true])
  assert.equal(decision({ outcomes: { A: OUTCOME.nonReproduction, B: complete.outcome, BComplete: true } }), 'MEASURED')
  // Only the session's own statement timeout, proven by the server, is a finding.
  const server = (timeoutKind) => ({ outcome: 'error', origin: 'server', code: 'sqlstate:57014', sqlState: '57014',
    timeoutKind, elapsedMs: 25_004 })
  const pollWith = (record, rows = null) => adjudicatePoll({ prerequisites: VALID_PREREQUISITES,
    authority: measured(judgeAuthority(record, rows, EXPECTED_AUTHORITY)) }).outcome
  assert.equal(pollWith(server('statement-timeout')), OUTCOME.observed)
  for (const kind of ['statement-timeout-early', 'cancel-request', 'cancel-other']) assert.equal(pollWith(server(kind)), OUTCOME.unknown)
  assert.equal(pollWith({ outcome: 'error', origin: 'driver', code: 'socket:EPIPE' }), OUTCOME.unknown)
  assert.equal(pollWith({ outcome: 'error', origin: 'prisma', code: 'prisma:P2024' }), OUTCOME.unknown)
  assert.equal(pollWith({ outcome: 'late-ok', origin: 'deadline', code: 'deadline-exceeded' }, [{ ...EXPECTED_AUTHORITY }]),
    OUTCOME.unknown)
  const dependent = adjudicatePoll({ dependency: 'poll 1, publish' })
  assert.deepEqual([dependent.outcome, dependent.invalid], [OUTCOME.unknown, ['dependency-invalid:poll 1, publish']])
})

test('offline control: one decision honours lateness, faults, lost detail, pending work and cleanup', () => {
  assert.equal(decision(), 'MEASURED')
  assert.equal(decision({ registered: false }), 'NOT_RUN')
  for (const outcome of BAD_OUTCOMES) {
    assert.equal(decision({ ledger: cleanLedger({ ops: [{ id: 1, outcome: 'ok' }, { id: 2, outcome }] }) }), 'INCOMPLETE')
  }
  assert.equal(decision({ ledger: cleanLedger({ faults: [{ kind: 'client-error' }] }) }), 'INCOMPLETE')
  assert.equal(decision({ ledger: cleanLedger({ faults: [{ kind: 'late-completion' }] }) }), 'INCOMPLETE')
  assert.equal(decision({ ledger: cleanLedger({ joins: [{ label: 'j', joined: false }] }) }), 'INCOMPLETE')
  assert.equal(decision({ detailLost: ['A before:members'] }), 'INCOMPLETE')
  assert.equal(decision({ fatal: { code: 'runtime-load' } }), 'INCOMPLETE')
  assert.equal(decision({ outcomes: { A: OUTCOME.unknown, B: OUTCOME.nonReproduction, BComplete: true } }), 'INCOMPLETE')
  assert.equal(decision({ decidedAtMs: 1_001 }), 'INCOMPLETE')
  assert.equal(decision({ cleanup: { verified: false, reasons: ['B:not-released'] } }), 'CLEANUP_UNCERTAIN')
  assert.equal(decision({ ledger: cleanLedger({ pending: [7] }) }), 'CLEANUP_UNCERTAIN')
  // A's measurement release must be clean; a later verified cleanup release does not stand in for it.
  const cleanedLater = { fixture: 'A', purpose: 'cleanup', verified: true, clean: true }
  assert.deepEqual(decided({ releases: [{ ...CLEAN_A, verified: false, clean: false }, cleanedLater] }).reasons,
    ['release A:not-clean'])
  assert.deepEqual(decided({ releases: [cleanedLater] }).reasons, ['release A:no-measurement-release'])
  assert.deepEqual(decided({ releases: [{ ...CLEAN_A, clean: false }] }).reasons, ['release A:not-clean'])
  assert.equal(decision({ cleanup: { verified: false, reasons: ['x'] },
    ledger: cleanLedger({ ops: [{ id: 1, outcome: 'timeout' }] }) }), 'CLEANUP_UNCERTAIN', 'cleanup outranks lateness')
})

const TOKEN = '0123abcd'
const ownedBy = (live = [20], total = live.length) => ({
  observer: { pid: 10, startedUs: '1000', app: appName(TOKEN, 'a-observer') },
  pools: [{ name: 'a-serial', app: appName(TOKEN, 'a-serial'), live, totals: { total, idle: 0, waiting: 0, checkedOut: 0 } }],
})
const member = (pid, startedUs, type, app, extra = {}) => ({ pid, startedUs, type, app, state: 'idle', self: false, ...extra })
const OBSERVER_ROW = member(10, '1000', 'client backend', appName(TOKEN, 'a-observer'), { self: true, state: 'active' })
const SERIAL_ROW = member(20, '2000', 'client backend', appName(TOKEN, 'a-serial'))
const boundaryOf = (rows, frozen, { shared = true, stable = true, owned = ownedBy() } = {}) => interpretBoundary({
  label: 'x', row: { numbackends: rows.length, backends: rows, sharedSnapshot: shared }, frozen, ledgerStable: stable,
  owned, token: TOKEN, detailLost: [] })

test('offline control: the frozen value decides; composition explains only from one proven snapshot', () => {
  const before = boundaryOf([OBSERVER_ROW, SERIAL_ROW, member(30, '3000', 'autovacuum worker', '')], 3)
  const swapped = boundaryOf([OBSERVER_ROW, SERIAL_ROW, member(31, '3100', 'autovacuum worker', '')], 3)
  assert.deepEqual([before.reasons, swapped.reasons], [[], []])
  const swap = explainOccupancy(before, swapped)
  assert.equal(swap.state, 'EXPLAINED')
  assert.deepEqual(swap.membership, { entered: [{ pid: 31, cls: 'autovacuum-worker' }],
    left: [{ pid: 30, cls: 'autovacuum-worker' }], swapped: true }, 'equal counts, members swapped, shown as such')
  const separate = boundaryOf([OBSERVER_ROW, SERIAL_ROW, member(31, '3100', 'autovacuum worker', '')], 3, { shared: false })
  assert.equal(explainOccupancy(before, separate).state, 'NOT_EXPLAINED')
  assert.ok(explainOccupancy(before, separate).reasons.includes('after:snapshot-not-shared'))
  assert.ok(boundaryOf([OBSERVER_ROW, SERIAL_ROW], 3).reasons.includes('numbackends-differs-from-frozen'))
  assert.ok(boundaryOf([OBSERVER_ROW, SERIAL_ROW], 2, { stable: false }).reasons.includes('ledger-moved-during-boundary'))
  assert.ok(boundaryOf([OBSERVER_ROW, SERIAL_ROW], 2, { owned: ownedBy([20], 2) }).reasons
    .includes('a-serial:total-differs-from-live-ledger'), 'a connecting client is counted but not ledgered')
  assert.ok(boundaryOf([OBSERVER_ROW], 1).reasons.includes('a-serial:live-not-visible'))
  assert.ok(boundaryOf([OBSERVER_ROW, SERIAL_ROW, member(21, '2100', 'client backend', appName(TOKEN, 'a-serial'))], 3)
    .reasons.includes('owned-unledgered'))
  const worker = boundaryOf([OBSERVER_ROW, SERIAL_ROW,
    member(40, '4000', 'parallel worker', appName(TOKEN, 'a-observer'), { leader: 10 })], 3)
  assert.deepEqual([worker.reasons, worker.members[2].cls], [[], 'worker-of:observer'])
  assert.ok(boundaryOf([OBSERVER_ROW, SERIAL_ROW, member(41, '4100', 'parallel worker', '', { leader: 99 })], 3)
    .reasons.includes('worker-leader-unknown'))
  const sampler = { name: 'b-sampler', pid: 60, startedUs: '6000', app: appName(TOKEN, 'b-sampler') }
  const withSampler = (startedUs) => boundaryOf([OBSERVER_ROW, SERIAL_ROW,
    member(60, startedUs, 'client backend', sampler.app)], 3, { owned: { ...ownedBy(), instruments: [sampler] } })
  assert.deepEqual([withSampler('6000').reasons, withSampler('6000').members[2].cls], [[], 'instrument:b-sampler'])
  assert.ok(withSampler('6001').reasons.includes('instrument-identity'))
  assert.ok(boundaryOf([OBSERVER_ROW, SERIAL_ROW, member(60, '6000', 'client backend', sampler.app)], 3).reasons
    .includes('diagnostic-session-out-of-scope'), 'an unlisted diagnostic session is never explained away')
  const nulls = boundaryOf([OBSERVER_ROW, SERIAL_ROW, member(50, null, 'autovacuum worker', null)], 3)
  assert.deepEqual([nulls.members[2].app, nulls.members[2].startedUs, nulls.members[2].xactAgeMs], [null, null, null])
  assert.ok(nulls.reasons.includes('member-without-start'))
  assert.deepEqual([safeNumber(null), safeNumber(''), safeNumber(undefined), safeNumber('7'), safeText(null)], [null, null, null, 7, null])
  // The verdict reads only the frozen values.
  const decideWith = (frozenAfter, functional = { everyScopePublished: true }, explanation = swap) => adjudicateOccupancy({
    frozenBefore: 3, frozenAfter, committed: true, functional, explanation })
  assert.equal(decideWith(5).outcome, OUTCOME.observed)
  assert.equal(decideWith(4, undefined, { state: 'NOT_EXPLAINED' }).outcome, OUTCOME.nonReproduction)
  const invalid = decideWith(5, { everyScopePublished: false })
  assert.deepEqual([invalid.outcome, invalid.findings.map(item => item.kind)],
    [OUTCOME.unknown, ['functional:everyScopePublished', 'occupancy']])
})

test('offline control: only samples overlapping the execution count, and only active ones as coverage', () => {
  const active = { state: 'active', waitType: 'IO', wait: 'DataFileRead', matches: true, blockers: ['autovacuum-worker'] }
  const idle = { state: 'idle', waitType: 'Client', wait: 'ClientRead', matches: false, blockers: [] }
  const sample = (t0, t1, target) => ({ t0, t1, failed: false, target, others: [] })
  const coverage = sampleCoverage([sample(0, 5, idle), sample(8, 12, null), sample(100, 104, active),
    sample(200, 204, { ...active, matches: false }), sample(300, 303, idle), sample(400, 404, active)], 50, 350, [], 'x')
  assert.deepEqual(coverage.counts, { before: 2, after: 1, active: 1, activeOther: 1, notActive: 1, absent: 0, failed: 0 })
  assert.deepEqual([coverage.firstActiveDelayMs, coverage.maxGapMs, coverage.missed], [50, 96, false])
  assert.deepEqual([coverage.waits, coverage.blockers], [{ 'IO:DataFileRead': 1 }, { 'autovacuum-worker': 1 }])
  const missed = sampleCoverage([sample(0, 5, idle)], 50, 60, [], 'y')
  assert.deepEqual([missed.missed, missed.shorterThanInterval, missed.counts.before], [true, true, 1])
  // Honest fast miss: short, nothing failed. A miss over 300 ms is not fast.
  assert.deepEqual([missed.fastMiss, sampleCoverage([sample(0, 5, idle)], 50, 400, [], 'z').fastMiss], [true, false])
  // A failed read neither covers nor closes a gap; it is counted, and kept as its origin.
  const failedRead = { t0: 150, t1: 300, failed: true, origin: 'driver', code: 'socket:EPIPE', target: null, others: [] }
  const gapped = sampleCoverage([sample(100, 104, active), failedRead, sample(400, 404, active)], 50, 450, [], 'g')
  assert.deepEqual([gapped.counts.failed, gapped.failedReads, gapped.maxGapMs, gapped.counts.active], [1, 1, 296, 2])
})

test('offline control: registration pins the repository, a non-main branch, the workflow ref and commit', () => {
  const sha = 'a'.repeat(40)
  const ref = 'refs/heads/haw70-scale-r3'
  const base = { GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_EVENT_PATH: '/event.json',
    GITHUB_REPOSITORY: REPOSITORY_NAME, GITHUB_REF: ref, GITHUB_REF_TYPE: 'branch', GITHUB_REF_NAME: 'haw70-scale-r3',
    GITHUB_WORKFLOW_REF: `${REPOSITORY_NAME}/${WORKFLOW_FILE}@${ref}`, GITHUB_SHA: sha, GITHUB_WORKFLOW_SHA: sha,
    RUNNER_ENVIRONMENT: 'github-hosted', GITHUB_JOB: BACKEND_JOB, GITHUB_WORKFLOW: WORKFLOW_NAME, TZ: 'UTC',
    HAWKVIEW_RUN_DATABASE_INTEGRATION_TESTS: '1', HAWKVIEW_CI_DISPOSABLE_POSTGRES: '1' }
  const payload = (extra = {}) => () => JSON.stringify({ inputs: { migration_profile: 'fresh' }, ref,
    repository: { full_name: REPOSITORY_NAME }, ...extra })
  const state = (environment, read = payload()) => registration(environment, read).state
  assert.equal(state(base), 'run')
  assert.equal(state({ ...base, GITHUB_ACTIONS: undefined }), 'not-run')
  assert.equal(state({ ...base, GITHUB_EVENT_NAME: 'pull_request' }), 'not-run')
  assert.equal(state(base, payload({ inputs: {} })), 'not-run', 'the default profile is not an explicit fresh')
  assert.equal(state(base, () => { throw new Error('unreadable') }), 'refuse')
  assert.equal(state({ ...base, GITHUB_REPOSITORY: 'someone/hawkview-app' }), 'refuse')
  assert.equal(state(base, payload({ repository: { full_name: 'someone/hawkview-app' } })), 'refuse')
  const main = 'refs/heads/main'
  const onMain = registration({ ...base, GITHUB_REF: main, GITHUB_REF_NAME: 'main',
    GITHUB_WORKFLOW_REF: `${REPOSITORY_NAME}/${WORKFLOW_FILE}@${main}` }, payload({ ref: main }))
  assert.deepEqual([onMain.state, onMain.reason], ['refuse', 'dispatched from main'])
  assert.equal(state({ ...base, GITHUB_REF: 'refs/tags/v1', GITHUB_REF_TYPE: 'tag' }, payload({ ref: 'refs/tags/v1' })), 'refuse')
  assert.equal(state({ ...base, GITHUB_WORKFLOW_REF: `${REPOSITORY_NAME}/${WORKFLOW_FILE}@refs/heads/other` }), 'refuse')
  assert.equal(state({ ...base, GITHUB_WORKFLOW_SHA: 'b'.repeat(40) }), 'refuse')
  assert.equal(state(base, payload({ ref: 'refs/heads/other' })), 'refuse')
  assert.equal(state({ ...base, RUNNER_ENVIRONMENT: 'self-hosted' }), 'refuse')
})

/**
 * A RELEASE RIG on the run clock: fixture A owns one organization and one
 * writer session; each verifier is a session of another fixture whose
 * sessions read reports `remaining` after `sessionsMs` of run time (other
 * reads take 1 s). Only the clock and the client are simulated.
 */
const releaseRig = () => {
  let clock = 0
  const run = createRun({ overallMs: 60_000, reserveMs: 10_000, classes: emptyClasses(), now: () => clock })
  const ctx = { run, releases: [] }
  const issued = []
  const fixture = createFixtures().get('A')
  fixture.organizations.add('owned')
  const writer = run.handle({ name: 'a-observer', kind: 'client', fixture: 'A', app: appName(TOKEN, 'a-observer') })
  Object.assign(writer, { state: 'open', client: { end: async () => undefined } })
  fixture.handles.push(writer)
  const verifier = (role, { remaining = 0, sessionsMs = 1_000 } = {}) => Object.assign(
    run.handle({ name: role, kind: 'client', fixture: role === 'cleanup' ? 'cleanup' : 'B', app: appName(TOKEN, role) }),
    { state: 'open', client: {
      escapeIdentifier: (name) => `"${name}"`,
      query: async (text) => {
        issued.push(text)
        clock += text === SESSIONS_SQL ? sessionsMs : 1_000
        if (text === SESSIONS_SQL) return { rows: [{ n: remaining }] }
        if (text === OWNED_TENANTS_SQL) return { rows: [] }
        if (text === RESIDUE_COLUMNS_SQL) return { rows: [{ relation: 'customer_tenants', column: 'organization_id' }] }
        return { rows: [{ n: 0 }], rowCount: 0 }
      },
    } })
  const release = (by, purpose) => releaseFixture(ctx, fixture, by, { frozenSingle: true, purpose })
  return { run, ctx, fixture, writer, issued, verifier, release, now: () => clock, at: (ms) => { clock = ms },
    beyondSessions: () => issued.filter(text => text !== SESSIONS_SQL) }
}
const finalVerdict = (rig, extra = {}) => decided({ releases: rig.ctx.releases, ledger: rig.run.ledger(),
  decidedAtMs: rig.run.rel(rig.now()), ...extra })

test('offline control: writers must be proven stopped before any row is deleted', async () => {
  const stopped = releaseRig()
  const clean = await stopped.release(stopped.verifier('b-observer'), 'measurement')
  assert.deepEqual([clean.writersStopped, clean.verified, clean.clean], [true, true, true])
  assert.equal(stopped.issued[0], SESSIONS_SQL)
  assert.deepEqual(stopped.beyondSessions().slice(0, 4), [OWNED_TENANTS_SQL, FROZEN_SQL.A_RELEASE_ORGANIZATION.sql,
    FROZEN_SQL.A_RELEASE_INVALIDATIONS.sql, FROZEN_SQL.A_RELEASE_AUTHORITIES.sql], 'deletes run, after the sessions read')
  const visible = releaseRig()
  const seen = await visible.release(visible.verifier('b-observer', { remaining: 1 }), 'measurement')
  assert.deepEqual([seen.writersStopped, seen.verified, seen.clean, visible.beyondSessions()], [false, false, false, []])
  assert.ok(seen.sessions.reads > 1 && seen.sessions.gone === false && seen.sessions.exhausted === true)
  const pending = releaseRig()
  pending.run.op({ label: 'hung writer', boundMs: 1_500 }, () => new Promise(() => {})).catch(() => undefined)
  pending.at(59_000)
  const held = await pending.release(pending.verifier('b-observer'), 'measurement')
  assert.deepEqual([held.writersStopped, pending.beyondSessions()], [false, []])
  assert.deepEqual(held.joins.map(item => item.joined), [false, false])
})

test('offline control: a late zero grants nothing, and a later cleanup cannot clear it', async () => {
  // The sessions read returns zero 7 s into a 6 s visibility window (a stalled loop settles it before its timer).
  const rig = releaseRig()
  const first = await rig.release(rig.verifier('b-observer', { sessionsMs: 7_000 }), 'measurement')
  const read = rig.run.ledger().ops.find(item => item.label === 'verify A sessions')
  assert.deepEqual([read.outcome, read.within, read.limitAtMs], ['late-ok', 'visibility A', 6_000])
  assert.deepEqual([first.sessions.gone, first.sessions.failure, first.writersStopped], [false, 'deadline-exceeded', false])
  assert.deepEqual([first.verified, first.clean, first.badOps, rig.beyondSessions()], [false, false, [read.id], []])
  // Safe cleanup, separately: a fresh session, timely reads, the rows really deleted and verified.
  const later = await rig.release(rig.verifier('cleanup'), 'cleanup')
  assert.deepEqual([later.attempt, later.verified, later.clean, rig.fixture.release === later], [2, true, true, true])
  assert.deepEqual([first.verified, first.clean, first.sessions.failure], [false, false, 'deadline-exceeded'],
    'the first attempt is never rewritten')
  const final = finalVerdict(rig)
  assert.equal(final.verdict, 'INCOMPLETE')
  assert.deepEqual(final.reasons, ['release A:not-clean', `op ${read.id}:late-ok`])
  // The same read settling inside the window is a timely zero.
  const timely = releaseRig()
  const inside = await timely.release(timely.verifier('b-observer', { sessionsMs: 5_000 }), 'measurement')
  assert.deepEqual([inside.sessions.gone, inside.clean, finalVerdict(timely).verdict], [true, true, 'MEASURED'])
})

test('offline control: a join is decided at its own limit, never at the hard deadline', async () => {
  const delayedBy = async (settleAt) => {
    const rig = releaseRig()
    let finish = null
    rig.run.op({ label: 'slow writer', handle: rig.writer, boundMs: 20_000 }, () => new Promise(resolve => { finish = resolve }))
      .catch(() => undefined)
    const releasing = rig.release(rig.verifier('b-observer'), 'measurement')
    await delay(1)
    rig.at(settleAt)
    finish('done')
    return { rig, release: await releasing }
  }
  // Completed at 9 s against the 8 s join, long before the 60 s hard deadline: late, not joined.
  const late = await delayedBy(9_000)
  const [before, after] = late.release.joins
  assert.deepEqual([before.outcome, before.joined, before.limitAtMs, before.observedAtMs], ['late', false, 8_000, 9_000])
  assert.deepEqual([after.joined, late.release.writersStopped, late.release.verified, late.release.clean],
    [true, true, true, false], 'safe cleanup proceeds once writers are proven stopped; the measurement does not')
  const final = finalVerdict(late.rig)
  assert.deepEqual([final.verdict, final.reasons], ['INCOMPLETE', ['release A:not-clean', 'join:release A before close']])
  // The same completion at 7 s joins on time.
  const onTime = await delayedBy(7_000)
  assert.deepEqual([onTime.release.joins.length, onTime.release.clean, finalVerdict(onTime.rig).verdict], [1, true, 'MEASURED'])
})

const LONG_SNAPSHOT_INDEX = 'tenant_health_snapshots_organization_tenant_evaluated_at_idx'
const LONG_POINTER_KEY = 'tenant_health_source_authorities_exact_pointer_key'
const PLAN_WITH_LONG_NAMES = Object.freeze({ Plan: { 'Node Type': 'Aggregate', 'Actual Rows': 1, Plans: [
  { 'Node Type': 'Index Scan', 'Parent Relationship': 'Outer', 'Relation Name': 'tenant_health_source_authorities',
    'Index Name': LONG_POINTER_KEY, 'Actual Rows': B_FLEET },
  { 'Node Type': 'Index Scan', 'Parent Relationship': 'Inner', 'Relation Name': 'tenant_health_snapshots',
    'Index Name': LONG_SNAPSHOT_INDEX, 'Actual Rows': 1 }] }, 'Planning Time': 0.2, 'Execution Time': 1.5 })

test('offline control: a failed instrument read invalidates its window, even beside a good sample', async () => {
  const classes = installedClasses()
  const authority = async (failAtRead) => {
    const run = createRun({ overallMs: 60_000, reserveMs: 10_000, classes })
    const ctx = { run, classes }
    let reads = 0
    const opened = (name, pid, query) => Object.assign(run.handle({ name, kind: 'client', fixture: 'B' }),
      { state: 'open', pid, client: { query } })
    // The authority read outlasts two sample intervals; its EXPLAIN returns at once (an honest fast miss).
    const observer = opened('b-observer', 10, async (text) => {
      if (text !== FROZEN_SQL.B_FLEET_AUTHORITY.sql) return { rows: [{ 'QUERY PLAN': [PLAN_WITH_LONG_NAMES] }] }
      await delay(150)
      return { rows: [{ ...EXPECTED_AUTHORITY }] }
    })
    const sampler = opened('b-sampler', 60, async (text) => {
      if (text === STATS_SQL) return { rows: [] }
      reads += 1
      // A socket failure with no client 'error' event: only the read itself reports it.
      if (reads === failAtRead) throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })
      return { rows: [{ target: { state: 'active', waitType: null, wait: null, matches: true,
        blockers: [{ pid: 77, seen: false, leader: null, type: null, app: null }] }, others: [] }] }
    })
    const m = await measureAuthority(ctx, { observer, sampler, owned: ownedBy(), organizationId: 'org', label: 'B 1',
      expected: EXPECTED_AUTHORITY, detailLost: [] })
    const poll = adjudicatePoll({ prerequisites: VALID_PREREQUISITES, authority: m })
    const scenario = adjudicateScenarioB([{ verdict: poll }, { verdict: poll }, { verdict: poll }], true)
    const final = decided({ outcomes: { A: OUTCOME.nonReproduction, B: scenario.outcome, BComplete: scenario.complete },
      ledger: run.ledger(), decidedAtMs: run.rel(run.now()) })
    return { m, poll, final, run, sampler }
  }
  const mixed = await authority(2)
  assert.deepEqual([mixed.m.exact.coverage.counts.active, mixed.m.exact.coverage.failedReads], [1, 1],
    'one good sample, then a failed read')
  assert.deepEqual([mixed.m.exact.coverage.blockers, mixed.m.exact.coverage.unknownBlockers],
    [{ 'blocker-without-activity': 1 }, 1], 'a blocker pid without an activity row is kept as unknown')
  assert.deepEqual(mixed.m.invalid, ['exact:sample-failed:driver:socket:EPIPE', 'analyze:sampler:deadline-refused',
    'stats-after:deadline-refused'])
  const fault = mixed.run.ledger().faults.find(item => item.kind === 'instrument-read')
  assert.deepEqual([fault.handle, fault.origin, fault.code, mixed.sampler.state], ['b-sampler', 'driver', 'socket:EPIPE', 'failed'])
  assert.equal(mixed.poll.outcome, OUTCOME.unknown)
  assert.equal(mixed.final.verdict, 'INCOMPLETE')
  assert.ok(mixed.final.reasons.includes('fault:instrument-read'))
  // The same fixture with every read good is a valid window, and the run can be MEASURED.
  const clean = await authority(0)
  assert.deepEqual([clean.m.invalid, clean.m.valid, clean.poll.outcome, clean.final.verdict],
    [[], true, OUTCOME.nonReproduction, 'MEASURED'])
  assert.deepEqual(clean.m.analyze.plan.nodes.map(node => node['Index Name'] ?? null),
    [null, LONG_POINTER_KEY, LONG_SNAPSHOT_INDEX])
})

test('offline control: a clean release and complete evidence with the pinned long index names reach MEASURED', async () => {
  const rig = releaseRig()
  const release = await rig.release(rig.verifier('b-observer'), 'measurement')
  assert.deepEqual([release.verified, release.clean, release.badOps], [true, true, []])
  const detailLost = []
  const plan = summarizePlan([PLAN_WITH_LONG_NAMES], { analyzed: true, detailLost, label: 'control' })
  assert.deepEqual([LONG_POINTER_KEY.length, LONG_SNAPSHOT_INDEX.length, plan.unlistedIndexes, detailLost], [50, 60, 0, []])
  const evidence = { schema: EVIDENCE_SCHEMA, verdict: 'MEASURED', plan, releases: rig.ctx.releases,
    ledger: ledgerEvidence(rig.run.ledger(), detailLost) }
  const serialized = serializeEvidence(evidence)
  assert.deepEqual([serialized.losses, detailLost], [[], []])
  const rebuilt = rebuildEvidence(evidenceLines(serialized.text))
  assert.equal(rebuilt, serialized.text)
  assert.deepEqual(JSON.parse(rebuilt).plan.nodes.map(node => node['Index Name'] ?? null),
    [null, LONG_POINTER_KEY, LONG_SNAPSHOT_INDEX])
  assert.equal(finalVerdict(rig, { detailLost: [...detailLost, ...serialized.losses] }).verdict, 'MEASURED')
  // Any other name is never printed and is lost detail; a 48-character cut of a pinned name was a loss as well.
  const unlistedLost = []
  const other = summarizePlan([{ Plan: { 'Node Type': 'Index Scan', 'Index Name': 'customer_private_lookup_name_idx' },
    'Planning Time': 0.1 }], { analyzed: false, detailLost: unlistedLost, label: 'other' })
  assert.deepEqual([other.nodes[0]['Index Name'], other.unlistedIndexes, unlistedLost],
    ['<unlisted-index>', 1, ['other:index-unlisted']])
  assert.equal(serializeEvidence(other).text.includes('customer_private'), false)
  assert.equal(finalVerdict(rig, { detailLost: unlistedLost }).verdict, 'INCOMPLETE')
  assert.deepEqual(serializeEvidence({ name: safeText(LONG_SNAPSHOT_INDEX, 48) }).losses, ['sanitized:1'])
})

test('offline control: evidence is chunked, rebuilt and verified; loss and unsafe text are recorded', () => {
  const text = JSON.stringify({ a: 'x'.repeat(20_000) })
  const lines = evidenceLines(text)
  assert.equal(lines.length, 4)
  assert.equal(rebuildEvidence(lines), text)
  assert.equal(rebuildEvidence([lines[0], lines[1].replace('xx', 'xy'), lines[2], lines[3]]), null)
  assert.equal(rebuildEvidence([lines[0], lines[2], lines[3]]), null)
  const plain = serializeEvidence({ app: null, n: null, note: 'plain text' })
  assert.deepEqual([plain.losses, plain.text], [[], '{"app":null,"n":null,"note":"plain text"}'])
  assert.deepEqual(serializeEvidence({ id: randomUUID() }).losses, ['sanitized:1'])
  assert.deepEqual(serializeEvidence({ note: 'a#b' }).losses, ['sanitized:1'])
  assert.deepEqual(serializeEvidence({ type: safeText('t'.repeat(41), 40) }).losses, ['sanitized:1'], 'an upstream cut counts')
  assert.ok(serializeEvidence({ big: Array.from({ length: 4_000 }, () => 'y'.repeat(100)) }).losses.includes('total-bound'))
  const lost = []
  ledgerEvidence({ ops: Array.from({ length: EVIDENCE.maxOps + 1 }, (_, index) => ({ id: index + 1 })) }, lost)
  assert.deepEqual(lost, ['operations'])
})

test('offline control: git blob ids and frozen SQL locations', () => {
  assert.equal(gitBlobId(Buffer.alloc(0)), 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391')
  assert.equal(gitBlobId(Buffer.from('hello\n')), 'ce013625030ba8dba906f756967f9e9ca394464a')
  assert.notEqual(gitBlobId(Buffer.from('hello')), 'ce013625030ba8dba906f756967f9e9ca394464a')
  assert.deepEqual(occurrenceLines('a\nSELECT 1\nb\nSELECT 1', 'SELECT 1'), [2, 4])
  assert.throws(() => verifyFrozenSql(() => ''), (error) => error instanceof DiagnosticFailure && error.code === 'frozen-sql'
    && error.detail.length === Object.keys(FROZEN_SQL).length)
  // Each kept index name must occur, quoted, in the migration pinned beside it, and nowhere else will do.
  const served = (pins) => (path) => Object.entries(pins).filter(([, migration]) => path === `backend/prisma/migrations/${migration}/migration.sql`)
    .map(([name]) => `"${name}"`).join('\n')
  assert.equal(verifyIndexNames(served(PLAN_INDEX_NAMES)), 11)
  const moved = { ...PLAN_INDEX_NAMES, [LONG_POINTER_KEY]: PLAN_INDEX_NAMES[LONG_SNAPSHOT_INDEX] }
  assert.throws(() => verifyIndexNames(served(moved)), (error) => error instanceof DiagnosticFailure
    && error.code === 'index-names' && error.detail.length === 1 && error.detail[0] === LONG_POINTER_KEY)
  assert.throws(() => verifyIndexNames(() => { throw new Error('unreadable') }),
    (error) => error.code === 'index-names' && error.detail.length === 11)
})
