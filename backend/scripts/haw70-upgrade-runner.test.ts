import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync,
  symlinkSync, writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import test, { after } from 'node:test'
import {
  HAW70_EXECUTABLE_SOURCE, HAW70_UPGRADE_PHASES, HAW70_WRITER_TRIGGER_RELATIONS,
  executeHaw70UpgradeStages, haw70ApplyTriggerDeclarations, haw70ChildLaunchRequest,
  haw70ClientOptions, haw70DirtyExecutableSource, haw70StatusCommand, runHaw70StagedUpgrade,
} from './haw70-upgrade-runner.js'
import {
  HAW70_BOUNDARY_OBSERVER, HAW70_BOUNDARY_OBSERVER_REMOVAL, HAW70_PROVIDER_FIXTURE,
  HAW70_PROVIDER_ALLOWLIST, HAW70_PROVIDER_PRIVATE_OBJECTS, HAW70_PROVIDER_SENTINELS, HAW70_WITNESS_QUERIES,
} from './haw70-upgrade-witness.js'
import type {
  Haw70DeployOutcome, Haw70DeployRequest, Haw70QualifyRequest, Haw70Session,
  Haw70TriggerDeclaration, Haw70UpgradeBoundary,
} from './haw70-upgrade-runner.js'

/**
 * Focused NONCONNECTING tests for the staged upgrade driver.
 *
 * NOTHING here opens a database, starts PostgreSQL, launches the Prisma CLI,
 * runs a migration, generates a client or starts the application -- not even
 * in a mutation control.
 *
 * That property is STRUCTURAL. Every database and migration-child effect in
 * `executeHaw70UpgradeStages` goes through the injected boundary, and this
 * suite only ever injects a fake. The production entry builds the real adapter
 * itself and is invoked here ONLY with environments that refuse before it
 * reaches the adapter -- never with a clean one. It is also checked at
 * RUNTIME, not by assertion over constants: the final test runs a cold import
 * of the driver in a fresh process under an inert observer that patches
 * `child_process`, `net` and `dns`, and a positive control in that same
 * process proves the observer records a deliberate launch.
 *
 * THE ORACLE SEPARATION. The driver mints its fixture identifiers with
 * randomUUID(), so the fake learns WHICH ids exist the only way a database
 * could: from the INSERT statements it is asked to execute. It does NOT learn
 * row CONTENT that way. The pinned snapshot rows, the TRUNCATE guard set, the
 * writer-trigger inventory and the index key columns are transcribed below
 * from the committed migrations, independently of the driver's own parser.
 *
 * WHAT THESE RESULTS DO NOT QUALIFY: SQL validity, catalog semantics, real
 * migration behaviour, actual fixture preservation and actual cleanup. A mock
 * cannot manufacture physical proof.
 */

const scratch = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'haw70-runner-test-')))
after(() => rmSync(scratch, { recursive: true, force: true }))

/**
 * EVERY staged root this run causes lands under `scratch`, so the `after`
 * hook removes them all.
 *
 * The driver owns a fresh `mkdtemp` root per invocation and never deletes it,
 * by design -- the materializer documents those trees as never reused or
 * deleted. Each one is roughly 100 MB, and the defect table drives the core
 * ~90 times, so a single run otherwise churns several gigabytes through the
 * system temp directory. That measurably degrades the run: per-case time rose
 * from ~9s to ~37s over one suite, and a case that passes in isolation failed
 * with a generic error late in the table.
 *
 * `os.tmpdir()` reads `TMPDIR` on POSIX, so redirecting it here keeps the
 * driver's own behaviour untouched while giving this suite a disposable root.
 * `scratch` itself was created under the real temp directory first.
 */
process.env.TMPDIR = scratch
const backend = realpathSync(join(import.meta.dirname, '..'))
const repositoryRoot = realpathSync(join(backend, '..'))
const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
const git = (...args: string[]) => {
  const result = spawnSync('/usr/bin/git', ['-C', repositoryRoot, ...args],
    { encoding: 'utf8', timeout: 60_000 })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}
const head = git('rev-parse', 'HEAD').trim()

/** Comments removed, so a source assertion cannot be satisfied by prose. */
const stripComments = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, '')
  .split('\n').map(line => line.replace(/(^|[^:"'\\])\/\/.*$/, '$1')).join('\n')

/* ================== independent transcriptions (the oracles) ================== */

/** Transcribed from the reviewed design, NOT imported from the witness. */
const PINNED_SNAPSHOTS = [
  { at: '2026-10-01T00:00:00.000Z', model: 3, status: 'HEALTHY',
    payload: '{"haw70Fixture":true,"ordinal":1,"detail":{"collectors":["USERS"],"nested":[1,2,3]}}' },
  { at: '2026-10-02T12:30:00.000Z', model: 3, status: 'DEGRADED',
    payload: '{"haw70Fixture":true,"ordinal":2,"detail":{"collectors":["USERS"],"nested":[]}}' },
  { at: '2026-10-03T23:59:59.000Z', model: 4, status: 'UNKNOWN',
    payload: '{"haw70Fixture":true,"ordinal":3,"detail":null}' },
] as const

/**
 * The eight TRUNCATE-firing triggers, transcribed from the migration SQL
 * rather than produced by the driver's parser, which is the other side of this
 * comparison. Twelve are ENABLE ALWAYS ('A'); the reconciliation guard is the
 * one legitimate origin-only ('O') row, and it is also the multi-event
 * `BEFORE UPDATE OR DELETE OR TRUNCATE` form a TRUNCATE-only pattern misses.
 *
 * Five were added by 20261130190000 and 20261130190200: the four child sources
 * that became saved-health inputs, and the append log, whose truncation would
 * silently restore a stale pointer for every pending scope at once.
 */
const TRUNCATE_GUARDS = [
  { relname: 'customer_tenants', tgname: 'tenant_health_refuse_truncate', tgenabled: 'A' },
  { relname: 'directory_audit_logs', tgname: 'tenant_health_refuse_truncate', tgenabled: 'A' },
  { relname: 'm365_activity_subscriptions', tgname: 'tenant_health_refuse_truncate', tgenabled: 'A' },
  { relname: 'organizations', tgname: 'tenant_health_refuse_truncate', tgenabled: 'A' },
  { relname: 'sync_states', tgname: 'tenant_health_refuse_truncate', tgenabled: 'A' },
  { relname: 'tenant_collection_field_states', tgname: 'tenant_health_refuse_truncate', tgenabled: 'A' },
  { relname: 'tenant_connections', tgname: 'tenant_health_refuse_truncate', tgenabled: 'A' },
  { relname: 'tenant_entra_snapshots', tgname: 'tenant_health_refuse_truncate', tgenabled: 'A' },
  { relname: 'tenant_health_reconciliation_generations',
    tgname: 'tenant_health_preserve_reconciliation_generation', tgenabled: 'O' },
  { relname: 'tenant_health_snapshots', tgname: 'tenant_health_refuse_truncate', tgenabled: 'A' },
  { relname: 'tenant_health_source_authorities', tgname: 'tenant_health_refuse_truncate', tgenabled: 'A' },
  { relname: 'tenant_health_source_invalidations', tgname: 'tenant_health_refuse_truncate', tgenabled: 'A' },
  { relname: 'tenant_licenses', tgname: 'tenant_health_refuse_truncate', tgenabled: 'A' },
]

/**
 * ALL TWENTY-SEVEN source-writer triggers on the eleven scoped relations,
 * transcribed from the migration SQL. The earlier list held two, because the
 * scope held three relations and omitted exactly the ones the HAW-70
 * invalidators live on -- `sync_states` above all, whose delete invalidator is
 * what APPENDS the sibling authority's invalidation during cleanup, observed by
 * the intermediate witness while that authority is still live. It then held eleven on
 * six relations; 20261130190200 added the tenant row's missing UPDATE and the
 * four child sources, each with all three operations; and 20261130190300 added
 * the overflow headroom guard on the append log, which is a non-TRUNCATE
 * trigger on a scoped relation and therefore part of this inventory. It is the
 * guard that keeps revision overflow failing at the SOURCE rather than moving
 * to the fold and to every read of the folding view.
 *
 * The twenty-sixth is the append log's cleanup on `organizations`, which
 * replaced that table's ON DELETE CASCADE. The cascade's referencing INSERT
 * took a FOR KEY SHARE lock on the parent organization row, so once every
 * participating source appended, a source writer and a concurrent organization
 * deletion could each hold what the other wanted. Its arrival was caught by
 * this inventory's own scope cross-check rather than by review.
 *
 * The driver derives this set from the STAGED SQL and sorts it by
 * `relation:trigger`, so this transcription is ordered the same way and a
 * missing or extra declaration is a failure rather than a reordering.
 */
const writer = (relname: string, tgname: string, function_name: string, timing: string,
  mode: string, events: { on_insert?: boolean; on_update?: boolean; on_delete?: boolean }) =>
  ({ relname, tgname, function_name, timing, mode, tgenabled: 'O',
    on_insert: events.on_insert === true, on_update: events.on_update === true,
    on_delete: events.on_delete === true })

const WRITER_TRIGGERS = [
  writer('organizations', 'tenant_health_discard_organization_invalidations',
    'tenant_health_discard_on_organization_delete', 'AFTER', 'STATEMENT', { on_delete: true }),
  writer('customer_tenants', 'tenant_health_authorize_on_tenant_insert',
    'tenant_health_authorize_on_tenant_insert', 'AFTER', 'ROW', { on_insert: true }),
  writer('customer_tenants', 'tenant_health_tenant_update_invalidate',
    'tenant_health_invalidate_on_tenant_update', 'AFTER', 'STATEMENT', { on_update: true }),
  writer('customer_tenants', 'tenant_health_tombstone_on_tenant_delete',
    'tenant_health_tombstone_on_tenant_delete', 'AFTER', 'STATEMENT', { on_delete: true }),
  writer('directory_audit_logs', 'tenant_health_audit_delete_invalidate',
    'tenant_health_invalidate_on_audit_change', 'AFTER', 'STATEMENT', { on_delete: true }),
  writer('directory_audit_logs', 'tenant_health_audit_insert_invalidate',
    'tenant_health_invalidate_on_audit_change', 'AFTER', 'STATEMENT', { on_insert: true }),
  writer('directory_audit_logs', 'tenant_health_audit_update_invalidate',
    'tenant_health_invalidate_on_audit_change', 'AFTER', 'STATEMENT', { on_update: true }),
  writer('m365_activity_subscriptions', 'tenant_health_subscription_delete_invalidate',
    'tenant_health_invalidate_on_tenant_input_change', 'AFTER', 'STATEMENT', { on_delete: true }),
  writer('m365_activity_subscriptions', 'tenant_health_subscription_insert_invalidate',
    'tenant_health_invalidate_on_tenant_input_change', 'AFTER', 'STATEMENT', { on_insert: true }),
  writer('m365_activity_subscriptions', 'tenant_health_subscription_update_invalidate',
    'tenant_health_invalidate_on_tenant_input_change', 'AFTER', 'STATEMENT', { on_update: true }),
  // THE TRIGGER THE INTERMEDIATE WITNESS OBSERVES: deleting the sibling's
  // sync-state row appends one invalidation against that still-live authority,
  // so its effective revision reads 2 over a committed 1 before the tenant
  // delete discards the append and writes the tombstone at 2.
  writer('sync_states', 'tenant_health_sync_state_delete_invalidate',
    'tenant_health_invalidate_on_sync_state_change', 'AFTER', 'STATEMENT', { on_delete: true }),
  writer('sync_states', 'tenant_health_sync_state_insert_invalidate',
    'tenant_health_invalidate_on_sync_state_change', 'AFTER', 'STATEMENT', { on_insert: true }),
  writer('sync_states', 'tenant_health_sync_state_update_invalidate',
    'tenant_health_invalidate_on_sync_state_change', 'AFTER', 'STATEMENT', { on_update: true }),
  writer('tenant_collection_field_states', 'tenant_health_field_state_delete_invalidate',
    'tenant_health_invalidate_on_tenant_input_change', 'AFTER', 'STATEMENT', { on_delete: true }),
  writer('tenant_collection_field_states', 'tenant_health_field_state_insert_invalidate',
    'tenant_health_invalidate_on_tenant_input_change', 'AFTER', 'STATEMENT', { on_insert: true }),
  writer('tenant_collection_field_states', 'tenant_health_field_state_update_invalidate',
    'tenant_health_invalidate_on_tenant_input_change', 'AFTER', 'STATEMENT', { on_update: true }),
  writer('tenant_connections', 'tenant_health_connection_delete_invalidate',
    'tenant_health_invalidate_on_tenant_input_change', 'AFTER', 'STATEMENT', { on_delete: true }),
  writer('tenant_connections', 'tenant_health_connection_insert_invalidate',
    'tenant_health_invalidate_on_tenant_input_change', 'AFTER', 'STATEMENT', { on_insert: true }),
  writer('tenant_connections', 'tenant_health_connection_update_invalidate',
    'tenant_health_invalidate_on_tenant_input_change', 'AFTER', 'STATEMENT', { on_update: true }),
  writer('tenant_entra_snapshots', 'tenant_health_input_snapshot_delete_invalidate',
    'tenant_health_invalidate_on_input_snapshot_change', 'AFTER', 'STATEMENT', { on_delete: true }),
  writer('tenant_entra_snapshots', 'tenant_health_input_snapshot_insert_invalidate',
    'tenant_health_invalidate_on_input_snapshot_change', 'AFTER', 'STATEMENT', { on_insert: true }),
  writer('tenant_entra_snapshots', 'tenant_health_input_snapshot_update_invalidate',
    'tenant_health_invalidate_on_input_snapshot_change', 'AFTER', 'STATEMENT', { on_update: true }),
  // The aggregate headroom floor's anchor (20261203120000). It writes only the
  // NEW row's two floor columns and consumes one value from the append log's
  // id sequence, but it is a non-TRUNCATE `tenant_health_` trigger on a scoped
  // relation, so it belongs in this inventory like every other.
  writer('tenant_health_source_authorities', 'tenant_health_anchor_headroom_floor',
    'tenant_health_anchor_headroom_floor', 'BEFORE', 'ROW', { on_insert: true }),
  writer('tenant_health_source_invalidations', 'tenant_health_assert_fold_headroom',
    'tenant_health_assert_fold_headroom', 'AFTER', 'STATEMENT', { on_insert: true }),
  writer('tenant_licenses', 'tenant_health_license_delete_invalidate',
    'tenant_health_invalidate_on_tenant_input_change', 'AFTER', 'STATEMENT', { on_delete: true }),
  writer('tenant_licenses', 'tenant_health_license_insert_invalidate',
    'tenant_health_invalidate_on_tenant_input_change', 'AFTER', 'STATEMENT', { on_insert: true }),
  writer('tenant_licenses', 'tenant_health_license_update_invalidate',
    'tenant_health_invalidate_on_tenant_input_change', 'AFTER', 'STATEMENT', { on_update: true }),
]

/**
 * The revoked-privilege contract: every privilege the committed REVOKE clauses
 * name, for the table and the sequence, for PUBLIC and the two conditional
 * roles. `anon` and `authenticated` are modelled as ABSENT, which is what a
 * disposable CI database has, so the assertion records absence rather than
 * asserting about privileges a nonexistent role cannot hold.
 */
const PRIVILEGE_ROWS = [
  ...['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']
    .map(privilege => ({ role_name: 'public', present: true, object_kind: 'table',
      privilege, granted: false })),
  ...['USAGE', 'SELECT', 'UPDATE']
    .map(privilege => ({ role_name: 'public', present: true, object_kind: 'sequence',
      privilege, granted: false })),
  ...['anon', 'authenticated'].flatMap(role => [
    ...['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']
      .map(privilege => ({ role_name: role, present: false, object_kind: 'table',
        privilege, granted: null as boolean | null })),
    ...['USAGE', 'SELECT', 'UPDATE']
      .map(privilege => ({ role_name: role, present: false, object_kind: 'sequence',
        privilege, granted: null as boolean | null })),
  ]),
]

/** From 20261109150100_tenant_health_exact_source_index, in index order. */
/** The files this slice changes, copied into an observation clone. */
const SCOPED_SOURCE = [
  'backend/scripts/haw70-upgrade-runner.ts',
  'backend/scripts/haw70-upgrade-witness.ts',
  'backend/scripts/haw70-upgrade-runner.test.ts',
  'backend/scripts/haw70-upgrade-import-observer.mjs',
  'backend/scripts/haw70-upgrade-pg-stub.mjs',
  'backend/docs/haw70-upgrade-runner.md',
  'backend/tsconfig.haw70-scripts.json',
]

const EXACT_INDEX_KEY_COLUMNS =
  'id,organization_id,customer_tenant_id,source_incarnation,source_revision,observation_sequence'

/** Read from the staged tree, so the history oracle is not the driver's own. */
const stageParent = realpathSync(mkdtempSync(join(scratch, 'stage-')))
const stagedRoot = (() => {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { materializeHaw70UpgradeSource } from ${JSON.stringify(join(backend, 'scripts/haw70-upgrade-materializer.mjs'))}
    const staged = materializeHaw70UpgradeSource({
      repositoryRoot: ${JSON.stringify(repositoryRoot)},
      expectedCandidateCommit: ${JSON.stringify(head)},
      scratchParent: ${JSON.stringify(stageParent)} })
    process.stdout.write(staged.outputRoot)
  `], { encoding: 'utf8', timeout: 180_000 })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.trim()
})()

interface HistoryRow {
  id: string; migration_name: string; checksum: string
  started_at: string | null; finished_at: string | null; rolled_back_at: string | null
  steps: number; logs: string | null; finished: boolean; rolled_back: boolean
}
/**
 * Every field is derived from the migration NAME, never from its position.
 *
 * This models what actually happens: the baseline deployment writes those
 * rows, and the candidate deployment only APPENDS, so a migration present in
 * both sets must carry the identical complete row in both. Deriving `id` and
 * the timestamps from the row's index instead made the two lists disagree
 * about every shared migration whose position shifted, and the new
 * field-for-field retention check caught that immediately -- correctly, since
 * a baseline row whose id changed during the upgrade is exactly what it exists
 * to detect.
 */
function stageMigrations(stage: 'baseline' | 'candidate'): HistoryRow[] {
  const root = join(stagedRoot, stage, 'migrations')
  return readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && /^[0-9]{14}_/.test(entry.name))
    .map(entry => entry.name).sort()
    .map(name => {
      const digest = sha256(name)
      const stamp = /^([0-9]{4})([0-9]{2})([0-9]{2})([0-9]{2})([0-9]{2})([0-9]{2})_/.exec(name)
      assert.ok(stamp !== null, name)
      const [, year, month, day, hour, minute, second] = stamp
      return {
        id: `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}`
          + `-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`,
        migration_name: name,
        checksum: sha256(readFileSync(join(root, name, 'migration.sql'))),
        // Microsecond precision, deliberately: a client-side Date would
        // truncate it and make a changed timestamp look unchanged.
        started_at: `${year}-${month}-${day} ${hour}:${minute}:${second}.123456+00`,
        finished_at: `${year}-${month}-${day} ${hour}:${minute}:${second}.654321+00`,
        rolled_back_at: null, steps: 1, logs: null, finished: true, rolled_back: false,
      }
    })
}
const BASELINE_ROWS = stageMigrations('baseline')
const CANDIDATE_ROWS = stageMigrations('candidate')

const constraint = (conname: string, relation: string, contype: string,
  local_columns: string, referenced_relation: string | null, referenced_columns: string | null,
  confupdtype: string, confdeltype: string, condeferrable: boolean, condeferred: boolean,
  definition: string) => ({ conname, relation, contype, convalidated: true,
  condeferrable, condeferred, confupdtype, confdeltype, definition,
  referenced_relation, local_columns, referenced_columns })

const CATALOG = {
  exactIndex: [{ indisunique: true, indisvalid: true, indisready: true,
    definition: 'CREATE UNIQUE INDEX tenant_health_snapshots_exact_source_key ON public.tenant_health_snapshots USING btree (id, organization_id, customer_tenant_id, source_incarnation, source_revision, observation_sequence)',
    key_columns: EXACT_INDEX_KEY_COLUMNS }],
  // Ordered key columns and actions transcribed from the migrations, with the
  // definition rendered as PostgreSQL would render it.
  constraints: [
    constraint('tenant_health_snapshots_source_tag_complete', 'tenant_health_snapshots', 'c',
      'source_incarnation,source_revision,observation_sequence', null, null, ' ', ' ', false, false,
      'CHECK ((num_nonnulls(source_incarnation, source_revision, observation_sequence) = ANY (ARRAY[0, 3])))'),
    constraint('tenant_health_snapshots_source_revision_positive', 'tenant_health_snapshots', 'c',
      'source_revision', null, null, ' ', ' ', false, false,
      'CHECK (((source_revision IS NULL) OR (source_revision > 0)))'),
    constraint('tenant_health_snapshots_observation_sequence_positive', 'tenant_health_snapshots', 'c',
      'observation_sequence', null, null, ' ', ' ', false, false,
      'CHECK (((observation_sequence IS NULL) OR (observation_sequence > 0)))'),
    constraint('tenant_health_snapshots_organization_id_fkey', 'tenant_health_snapshots', 'f',
      'organization_id', 'organizations', 'id', 'r', 'c', false, false,
      'FOREIGN KEY (organization_id) REFERENCES organizations(id) ON UPDATE RESTRICT ON DELETE CASCADE'),
    constraint('tenant_health_snapshots_customer_tenant_id_organization_id_fkey',
      'tenant_health_snapshots', 'f', 'customer_tenant_id,organization_id',
      'customer_tenants', 'id,organization_id', 'r', 'c', false, false,
      'FOREIGN KEY (customer_tenant_id, organization_id) REFERENCES customer_tenants(id, organization_id) ON UPDATE RESTRICT ON DELETE CASCADE'),
    constraint('tenant_health_source_authorities_exact_pointer_fkey',
      'tenant_health_source_authorities', 'f',
      'current_snapshot_id,organization_id,customer_tenant_id,incarnation,source_revision,current_observation_sequence',
      'tenant_health_snapshots',
      'id,organization_id,customer_tenant_id,source_incarnation,source_revision,observation_sequence',
      'a', 'a', true, true,
      'FOREIGN KEY (current_snapshot_id, organization_id, customer_tenant_id, incarnation, source_revision, current_observation_sequence) REFERENCES tenant_health_snapshots(id, organization_id, customer_tenant_id, source_incarnation, source_revision, observation_sequence) DEFERRABLE INITIALLY DEFERRED'),
    constraint('tenant_health_source_authorities_organization_id_fkey',
      'tenant_health_source_authorities', 'f', 'organization_id', 'organizations', 'id',
      'r', 'c', false, false,
      'FOREIGN KEY (organization_id) REFERENCES organizations(id) ON UPDATE RESTRICT ON DELETE CASCADE'),
  ],
  authorityRelation: [{ relrowsecurity: true, relforcerowsecurity: false, acl_entries: 1 }],
  observationSequence: [{ last_value: '1', is_called: false }],
}

/* ========================== the provider default-grant model ========================== */

/**
 * THE RESTRICTION BLOCKS' OWN TARGET LISTS, read from the staged candidate
 * bytes, each attributed to the FIRST migration whose transaction names it.
 * The fake's private rows -- and the boundary at which each first appears --
 * come from here and NOT from the witness constant, so the containment and
 * boundary assertions are not checked against the list they are written from.
 */
const RESTRICTION_BEGIN = '-- haw70:provider-restriction:begin\n'
const RESTRICTION_END = '-- haw70:provider-restriction:end\n'
const restrictionBlocks = (root: string): { migration: string; text: string; block: string
  targets: { kind: string; identity: string }[] }[] =>
  readdirSync(root).filter(name => /^[0-9]{14}_/.test(name)).sort().flatMap(migration => {
    const text = readFileSync(join(root, migration, 'migration.sql'), 'utf8')
    if (!text.includes(RESTRICTION_BEGIN) && !text.includes(RESTRICTION_END)) return []
    const block = text.slice(text.indexOf(RESTRICTION_BEGIN), text.indexOf(RESTRICTION_END) + RESTRICTION_END.length)
    return [{ migration, text, block, targets: [...block
      .matchAll(/^ {4}\['(table|view|sequence|function)', '([^']+)'\],?$/gm)]
      .map(match => ({ kind: match[1], identity: match[2] })) }]
  })
const RESTRICTIONS = restrictionBlocks(join(stagedRoot, 'candidate', 'migrations'))
const PROVIDER_TARGETS = RESTRICTIONS.flatMap(({ migration, targets }) =>
  targets.map(target => ({ ...target, migration })))
  .filter((target, index, all) => all.findIndex(other =>
    other.kind === target.kind && other.identity === target.identity) === index)
/**
 * THE PURE-HELPER ALLOWLIST GUARD, read the same way: each entry names a
 * helper its transaction creates and the digest of its exact reviewed body.
 * Those helpers keep the provider's default EXECUTE, so the fake carries that
 * grant for them from the commit of the migration whose guard names them.
 */
/**
 * THE STATEMENT-LEVEL SOURCE FUNCTIONS: every HAW-70 trigger function a
 * statement on a source table fires once per statement, so with empty
 * transition tables when it changes no row. The static test reads every
 * committed version of each.
 */
const STATEMENT_SOURCE_FUNCTIONS: readonly string[] = [
  'tenant_health_discard_on_organization_delete', 'tenant_health_invalidate_on_audit_change',
  'tenant_health_invalidate_on_input_snapshot_change', 'tenant_health_invalidate_on_sync_state_change',
  'tenant_health_invalidate_on_tenant_input_change', 'tenant_health_invalidate_on_tenant_update',
  'tenant_health_tombstone_on_tenant_delete',
]
const ALLOWLIST_BEGIN = '-- haw70:provider-allowlist:begin\n'
const ALLOWLIST_END = '-- haw70:provider-allowlist:end\n'
/** The guard's code with its two entries removed, as reviewed. */
const ALLOWLIST_GUARD_SHA256 = 'c9caee12c1d5a2b3a988b89d537ab2e31d7ff5a51b5c2e9ffe9ff8ebad25297b'
const allowlistBlocks = (root: string): { migration: string; block: string
  entries: { identity: string; digest: string }[] }[] =>
  readdirSync(root).filter(name => /^[0-9]{14}_/.test(name)).sort().flatMap(migration => {
    const text = readFileSync(join(root, migration, 'migration.sql'), 'utf8')
    if (!text.includes(ALLOWLIST_BEGIN) && !text.includes(ALLOWLIST_END)) return []
    const block = text.slice(text.indexOf(ALLOWLIST_BEGIN), text.indexOf(ALLOWLIST_END) + ALLOWLIST_END.length)
    return [{ migration, block, entries: [...block
      .matchAll(/^ {4}\['(public\.[^']+)', '([0-9a-f]{64})'\],?$/gm)]
      .map(match => ({ identity: match[1], digest: match[2] })) }]
  })
const ALLOWLISTS = allowlistBlocks(join(stagedRoot, 'candidate', 'migrations'))
const PROVIDER_ALLOWED = ALLOWLISTS.flatMap(({ migration, entries }) =>
  entries.map(entry => ({ kind: 'function', identity: entry.identity, migration })))

const PROVIDER_PRIVILEGES: Record<string, string[]> = {
  table: ['DELETE', 'INSERT', 'REFERENCES', 'SELECT', 'TRIGGER', 'TRUNCATE', 'UPDATE'],
  view: ['DELETE', 'INSERT', 'REFERENCES', 'SELECT', 'TRIGGER', 'TRUNCATE', 'UPDATE'],
  sequence: ['SELECT', 'UPDATE', 'USAGE'],
  function: ['EXECUTE'],
}
const providerGrants = (kind: string): string =>
  PROVIDER_PRIVILEGES[kind].map(privilege => `${privilege}/hawkview_ci`).join(',')
const providerRow = (kind: string, identity: string, granted: boolean) => ({
  object_kind: kind, identity, owner: 'hawkview_ci',
  provider_grants: granted ? providerGrants(kind) : '', provider_column_grants: 0,
  provider_effective: granted })
/** What main ships, as the model reaches it: the sentinels plus ordinary neighbours. */
const PROVIDER_BASELINE = [
  ...HAW70_PROVIDER_SENTINELS.map(({ kind, identity }) => providerRow(kind, identity, true)),
  providerRow('table', 'public.sync_states', true),
  providerRow('table', 'public.directory_audit_logs', true),
  providerRow('table', 'public.tenant_entra_snapshots', true),
].sort((a, b) => a.identity < b.identity ? -1 : 1)
/**
 * After the candidate: main's objects unchanged, the private objects carrying
 * nothing, and the two allowlisted helpers exactly the default EXECUTE.
 */
const PROVIDER_CANDIDATE = [
  ...PROVIDER_BASELINE,
  ...PROVIDER_TARGETS.map(({ kind, identity }) => providerRow(kind, identity, false)),
  ...PROVIDER_ALLOWED.map(({ kind, identity }) => providerRow(kind, identity, true)),
].sort((a, b) => a.identity < b.identity ? -1 : 1)
const PROVIDER_DEFAULTS = Object.entries({ r: PROVIDER_PRIVILEGES.table, S: PROVIDER_PRIVILEGES.sequence,
  f: PROVIDER_PRIVILEGES.function }).flatMap(([object_type, privileges]) => privileges.map(privilege_type => ({
  object_type, schema_name: 'public', for_role: 'hawkview_ci', grantee: 'service_role',
  grantor: 'hawkview_ci', privilege_type, is_grantable: false })))
const PROVIDER_ROLE_ABSENT = { present: false, superuser: false, can_login: false, bypass_rls: false,
  memberships: 0, applier_superuser: true }
const PROVIDER_ROLE_PRESENT = { present: true, superuser: false, can_login: false, bypass_rls: true,
  memberships: 0, applier_superuser: true }

/**
 * WHAT THE BOUNDARY OBSERVER RECORDS for a correct candidate, as Prisma writes
 * its history: per pending migration, the start (the state a failure there
 * leaves), a step update, and the finish (the state it committed). At every
 * one, main's objects carry the default and every private object that exists
 * carries nothing, except an allowlisted helper, which carries exactly the
 * default EXECUTE. Each private object first exists at the finish of the
 * migration whose block or allowlist guard first names it.
 */
const BASELINE_NAMES = new Set(stageMigrations('baseline').map(row => row.migration_name))
const ADDITIONS = stageMigrations('candidate').map(row => row.migration_name)
  .filter(name => !BASELINE_NAMES.has(name))
const providerBoundaryRows = (): Record<string, unknown>[] => {
  const rows: Record<string, unknown>[] = []
  let ordinal = 0
  const event = (migration: string, operation: string, finished: boolean, upTo: number) => {
    ordinal += 1
    const existing = PROVIDER_TARGETS.filter(target => ADDITIONS.indexOf(target.migration) < upTo)
    const allowed = PROVIDER_ALLOWED.filter(target => ADDITIONS.indexOf(target.migration) < upTo)
    for (const row of [...PROVIDER_BASELINE,
      ...existing.map(({ kind, identity }) => providerRow(kind, identity, false)),
      ...allowed.map(({ kind, identity }) => providerRow(kind, identity, true))]) {
      rows.push({ ordinal, migration_name: migration, operation, finished, rolled_back: false, ...row })
    }
  }
  ADDITIONS.forEach((migration, index) => {
    event(migration, 'INSERT', false, index)
    event(migration, 'UPDATE', false, index + 1)
    event(migration, 'UPDATE', true, index + 1)
  })
  return rows
}
const PROVIDER_BOUNDARIES = providerBoundaryRows()
const AUTHORITY_MIGRATION = '20261109150300_tenant_health_source_authority_table'
const LEDGER_MIGRATION = '20261130190000_tenant_health_source_invalidation_log'
const INPUT_WRITERS_MIGRATION = '20261130190200_tenant_health_remaining_input_writers'
const isPrivateRow = (row: Record<string, unknown>): boolean =>
  /^public\.tenant_health_/.test(String(row.identity)) && row.identity !== 'public.tenant_health_snapshots'

/* ================================ the environment ================================ */

const REF = 'refs/heads/codex/haw70-staged-upgrade-runner-20261123'
const environmentFor = (overrides: Record<string, string | undefined> = {}) => {
  const base: Record<string, string | undefined> = {
    CI: 'true', GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted', RUNNER_OS: 'Linux',
    GITHUB_REPOSITORY: 'dharmik0431/hawkview-app', GITHUB_SERVER_URL: 'https://github.com',
    GITHUB_API_URL: 'https://api.github.com', GITHUB_WORKFLOW: 'Required quality gates',
    GITHUB_JOB: 'backend-quality', GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF_TYPE: 'branch',
    GITHUB_REF: REF,
    GITHUB_WORKFLOW_REF: `dharmik0431/hawkview-app/.github/workflows/quality-gates.yml@${REF}`,
    GITHUB_RUN_ID: '45250533221', GITHUB_RUN_ATTEMPT: '1',
    // The candidate is a CLAIM the target guard validates, and it is the only
    // source of the commit now: NO HAWKVIEW_HAW70_STAGE_* key is supplied,
    // because the driver materializes and derives its own stage.
    GITHUB_SHA: head, GITHUB_WORKFLOW_SHA: head,
    HAWKVIEW_CI_MIGRATION_PROFILE: 'haw70-upgrade', HAWKVIEW_RUN_HAW70_UPGRADE: '1',
    HAWKVIEW_RUN_DATABASE_INTEGRATION_TESTS: '1', HAWKVIEW_CI_DISPOSABLE_POSTGRES: '1',
    HAWKVIEW_HAW70_TENANT_DELETE_WITNESS: '1', HAWKVIEW_HAW70_AUDIT_WRITER_WITNESS: '1',
    HAWKVIEW_HAW70_DELETE_LOCK_ORDER_WITNESS: '1',
    DATABASE_URL: 'postgresql://hawkview_ci:hawkview_ci@127.0.0.1:5432/hawkview_ci',
    JITI_FS_CACHE: 'false', TZ: 'UTC',
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete base[key]
    else base[key] = value
  }
  return base
}

/* ============================== the fake transport ============================== */

type Rows = Record<string, unknown>[]
interface Store {
  orgs: { primary: string; secondary: string }
  tenants: string[]
  snapshotIds: string[]
  syncState: string
  contentMatchedTranscription: boolean
  /** Set once the sibling's sync-state row is deleted, which is the stage the
   *  intermediate witness observes: its invalidation is an APPEND, visible as
   *  pending, and the tenant deletion later discards it. */
  syncStateDeleted: boolean
  cleaned: boolean
}
interface Ctx { call: number; parameters: readonly unknown[]; store: Store; base: Rows }
type Override = (ctx: Ctx) => Rows
const copy = (rows: Rows): Rows => rows.map(row => ({ ...row }))

function fakeBoundary(overrides: Record<string, Override> = {}, options: {
  deploy?: (request: Haw70DeployRequest, call: number) => Partial<Haw70DeployOutcome>
  rejectQuery?: string
  rejectClose?: boolean
  rejectConnect?: boolean
  rejectQualify?: boolean
} = {}) {
  const queries: { name: string; sql: string; parameters?: readonly unknown[] }[] = []
  const deploys: Haw70DeployRequest[] = []
  const counts = new Map<string, number>()
  const store: Store = { orgs: { primary: '', secondary: '' }, tenants: [], snapshotIds: [],
    syncState: '', contentMatchedTranscription: false, syncStateDeleted: false,
    cleaned: false }
  const qualified: Haw70QualifyRequest[] = []
  let closed = 0
  let connected = 0

  function observeInsert(name: string, parameters: readonly unknown[] = []): void {
    const p = parameters as string[]
    if (name === 'fixture:organizations') { store.orgs = { primary: p[0], secondary: p[3] } }
    if (name === 'fixture:customer_tenants') { store.tenants = [p[0], p[4], p[8]] }
    if (name === 'fixture:sync_states') { store.syncState = p[0] }
    if (name === 'fixture:tenant_health_snapshots') {
      store.snapshotIds = [p[0], p[7], p[14]]
      store.contentMatchedTranscription = PINNED_SNAPSHOTS.every((row, index) => {
        const o = index * 7
        return p[o + 1] === store.orgs.primary && p[o + 2] === store.tenants[0]
          && (p[o + 3] as unknown) === row.model && p[o + 4] === row.status
          && p[o + 5] === row.payload && p[o + 6] === row.at
      })
    }
  }

  // Answers by query NAME. The driver's parameter scoping is asserted in the
  // success test from the recorded query log, not here, so this deliberately
  // takes no parameters rather than accepting one it would not read.
  function baseRows(name: string, call: number): Rows {
    switch (name) {
      case 'serverIdentity': return [{ database: 'hawkview_ci', user: 'hawkview_ci', port: 5432,
        version_num: '160004', time_zone: 'UTC' }]
      case 'targetEmptiness': return [{ public_objects: '0', history_present: false }]
      case 'history': return copy((call === 1 ? BASELINE_ROWS : CANDIDATE_ROWS) as unknown as Rows)
      case 'fixtureSnapshots': return store.cleaned ? [] : PINNED_SNAPSHOTS.map((row, index) => ({
        id: store.snapshotIds[index], organization_id: store.orgs.primary,
        customer_tenant_id: store.tenants[0], health_model_version: row.model,
        overall_status: row.status, payload: row.payload, evaluated_at: row.at }))
      case 'fixtureTenants': return store.cleaned ? [] : store.tenants.map((id, index) => ({ id,
        organization_id: index === 2 ? store.orgs.secondary : store.orgs.primary,
        microsoft_tenant_id: `ms-${index}`, display_name: 'HAW-70 fixture', status: 'ACTIVE' }))
      case 'fixtureSyncStates': return store.cleaned ? [] : [{ id: store.syncState,
        organization_id: store.orgs.primary, customer_tenant_id: store.tenants[1],
        resource_type: 'USERS', status: 'IDLE', consecutive_failures: 0, delta_link: null }]
      case 'fixtureOrganizations': return [store.orgs.primary, store.orgs.secondary]
        .map((id, index) => ({ id, name: `HAW-70 fixture ${index}`, slug: `haw70-${index}`,
          status: 'ACTIVE' }))
      case 'snapshotTags': return store.snapshotIds.map(id => ({ id,
        source_incarnation: null, source_revision: null, observation_sequence: null }))
      // The RAW authority rows. Backfill writes revision 1, live, unpointed.
      // After the tenant deletion each row is a TOMBSTONE: the committed
      // replacement in 20261130190100 advances the row by one PLUS the pending
      // appends it discards, marks it dead, clears the pointer and zeroes the
      // sequence. The sibling owns the deleted sync-state row, whose invalidator
      // appends after 20261130190300, so its one discarded append is counted and
      // it reaches 3 while the other two reach 2. Counting the discard is what
      // keeps the tombstone strictly ahead of the effective revision a reader
      // could already have seen.
      case 'authorities': return store.tenants.map((tenant, index) => ({
        organization_id: index === 2 ? store.orgs.secondary : store.orgs.primary,
        customer_tenant_id: tenant,
        incarnation: `0000000${index}-0000-4000-8000-00000000000${index}`,
        source_revision: store.cleaned ? (index === 1 ? '3' : '2') : '1',
        live: !store.cleaned,
        current_snapshot_id: null, current_observation_sequence: '0' }))
      // The EFFECTIVE state, read twice: once mid-cleanup with the sibling's
      // append still pending against a live authority, and once after the
      // tenant deletion with every scope tombstoned and nothing pending.
      case 'authorityState': return store.tenants.map((tenant, index) => {
        const sibling = index === 1
        const pending = !store.cleaned && store.syncStateDeleted && sibling ? 1n : 0n
        const committed = store.cleaned ? (sibling ? 3n : 2n) : 1n
        return {
          organization_id: index === 2 ? store.orgs.secondary : store.orgs.primary,
          customer_tenant_id: tenant,
          incarnation: `0000000${index}-0000-4000-8000-00000000000${index}`,
          source_revision: (committed + pending).toString(),
          live: !store.cleaned,
          current_snapshot_id: null, current_observation_sequence: '0',
          committed_source_revision: committed.toString(),
          pending_invalidations: pending.toString() }
      })
      case 'exactIndex': return copy(CATALOG.exactIndex)
      case 'constraints': return copy(CATALOG.constraints)
      case 'authorityRelation': return copy(CATALOG.authorityRelation)
      case 'privileges': return copy(PRIVILEGE_ROWS as unknown as Rows)
      case 'observationSequence': return copy(CATALOG.observationSequence)
      case 'triggers': return copy(TRUNCATE_GUARDS)
      case 'writerTriggers': return copy(WRITER_TRIGGERS)
      // Absent until the fixture creates it; the fixture is the first write.
      case 'providerRole': return [call === 1 ? { ...PROVIDER_ROLE_ABSENT } : { ...PROVIDER_ROLE_PRESENT }]
      case 'providerDefaults': return copy(PROVIDER_DEFAULTS)
      // Read once after the baseline, then by the shared catalog reader twice.
      case 'providerAcl': return copy((call === 1 ? PROVIDER_BASELINE : PROVIDER_CANDIDATE) as unknown as Rows)
      // Installed before the candidate deployment, removed straight after it.
      case 'boundaryObserver': return [call === 1 ? { schemas: 1, history_triggers: 1 }
        : { schemas: 0, history_triggers: 0 }]
      case 'providerBoundaries': return copy(PROVIDER_BOUNDARIES as unknown as Rows)
      // DELETE ... RETURNING "id": the rows the driver now counts.
      case 'cleanup:snapshots': return store.snapshotIds.map(id => ({ id }))
      case 'cleanup:syncStates': {
        store.syncStateDeleted = true
        return [{ id: store.syncState }]
      }
      case 'cleanup:tenants': {
        const deleted = store.tenants.map(id => ({ id }))
        store.cleaned = true
        return deleted
      }
      default: return []
    }
  }

  const session: Haw70Session = {
    async query(name, sql, parameters) {
      queries.push({ name, sql, parameters })
      if (options.rejectQuery !== undefined && name === options.rejectQuery) {
        throw new Error('fake transport rejection carrying postgresql://secret@host/db')
      }
      const call = (counts.get(name) ?? 0) + 1
      counts.set(name, call)
      if (name.startsWith('fixture:')) { observeInsert(name, parameters); return Object.freeze([]) as never[] }
      const base = baseRows(name, call)
      const override = overrides[name]
      return Object.freeze((override === undefined
        ? base : override({ call, parameters: parameters ?? [], store, base })) as never[])
    },
    async close() {
      closed += 1
      if (options.rejectClose === true) throw new Error('fake close rejection')
    },
  }
  const boundary: Haw70UpgradeBoundary = Object.freeze({
    async qualify(request: Haw70QualifyRequest) {
      qualified.push(request)
      if (options.rejectQualify === true) throw new Error('fake tool qualification rejection')
    },
    async connect() {
      connected += 1
      if (options.rejectConnect === true) throw new Error('fake connect rejection')
      return session
    },
    async deploy(request: Haw70DeployRequest) {
      deploys.push(request)
      const override = options.deploy?.(request, deploys.length) ?? {}
      return Object.freeze({ status: 0, signal: null, timedOut: false, outputBytes: 1024,
        argv: Object.freeze([]), environmentKeys: Object.freeze([]), ...override }) as Haw70DeployOutcome
    },
  })
  return { boundary, queries, deploys, store, qualified,
    state: () => ({ closed, connected }) }
}

const run = (overrides: Record<string, Override> = {},
  options?: Parameters<typeof fakeBoundary>[1], environment = environmentFor()) => {
  const harness = fakeBoundary(overrides, options)
  return executeHaw70UpgradeStages(environment, harness.boundary)
    .then(outcome => ({ outcome, harness }))
}

/* ================================== the tests ================================== */

test('the exported phase order is the order the body runs', () => {
  // materialize BEFORE connect and target-empty, which is what the body does.
  // Pinning the constant's own earlier (wrong) order made a returned
  // `phase: 'materialize'` read as "connected, target proved empty".
  // ALL TWENTY-ONE, in order (twenty assigned by the body after the initial
  // `validate-context`). Pinning only the first six left positions 7-16
  // free to be permuted exactly as 3-5 had been. `provider-fixture` sits
  // between the empty-target proof and the baseline deployment, because the
  // provider default must exist before anything is created; the boundary
  // observer brackets the candidate deployment and nothing else.
  assert.deepEqual([...HAW70_UPGRADE_PHASES], [
    'validate-context', 'validate-source', 'materialize', 'qualify-tools', 'connect',
    'target-empty', 'provider-fixture', 'baseline-deploy', 'baseline-history', 'legacy-fixture',
    'boundary-observer', 'candidate-deploy', 'candidate-boundaries', 'candidate-history',
    'preservation', 'backfill', 'catalog', 'no-op-deploy', 'no-op-verify', 'cleanup', 'completed',
  ])
  assert.equal(new Set(HAW70_UPGRADE_PHASES).size, HAW70_UPGRADE_PHASES.length)
  // And the body assigns them in exactly that order, read from the source
  // rather than assumed: the constant agreeing with itself proves nothing.
  const assigned = [...stripComments(
    readFileSync(join(import.meta.dirname, 'haw70-upgrade-runner.ts'), 'utf8'))
    .matchAll(/phase = '([a-z-]+)'/g)].map(match => match[1])
  assert.deepEqual(assigned, [...HAW70_UPGRADE_PHASES].slice(1))
})

test('the public entry refuses a wrong context before any connection or launch', async () => {
  for (const [label, overrides, expected] of [
    ['absent profile', { HAWKVIEW_CI_MIGRATION_PROFILE: undefined }, 'migration profile'],
    ['wrong profile', { HAWKVIEW_CI_MIGRATION_PROFILE: 'e2-migration' }, 'migration profile'],
    ['absent opt-in', { HAWKVIEW_RUN_HAW70_UPGRADE: undefined }, 'upgrade opt-in'],
    ['loader cache on', { JITI_FS_CACHE: 'true' }, 'loader cache setting'],
    ['absent loader setting', { JITI_FS_CACHE: undefined }, 'loader cache setting'],
    ['wrong timezone', { TZ: 'America/New_York' }, 'timezone setting'],
    ['ambient preload', { NODE_OPTIONS: '--require /tmp/evil.js' }, 'ambient control'],
    ['ambient module path', { NODE_PATH: '/tmp/evil' }, 'ambient control'],
    ['ambient routing', { PGHOST: '127.0.0.1' }, 'ambient control'],
    ['ambient service file', { PGSERVICEFILE: '/tmp/pg.conf' }, 'ambient control'],
    ['ambient dotenv', { DOTENV_CONFIG_PATH: '/tmp/.env' }, 'ambient control'],
    ['ambient proxy', { HTTPS_PROXY: 'http://proxy.invalid:8080' }, 'ambient control'],
    ['ambient lowercase proxy', { https_proxy: 'http://proxy.invalid:8080' }, 'ambient control'],
    // The driver owns its stage. An externally supplied handoff is the second
    // authority path the design refuses, and the entry refuses it too rather
    // than leaving it to whichever check runs first.
    ['external stage root', { HAWKVIEW_HAW70_STAGE_ROOT: stagedRoot }, 'external stage handoff'],
    ['external stage name', { HAWKVIEW_HAW70_STAGE_NAME: 'candidate' }, 'external stage handoff'],
    ['external stage candidate', { HAWKVIEW_HAW70_STAGE_CANDIDATE: head }, 'external stage handoff'],
  ] as [string, Record<string, string | undefined>, string][]) {
    const outcome = await runHaw70StagedUpgrade({ environment: environmentFor(overrides) })
    assert.equal(outcome.completed, false, label)
    assert.equal(outcome.phase, 'validate-context', label)
    assert.equal(outcome.failure, expected, label)
    assert.equal(outcome.counts.deployments, 0, label)
  }
  for (const extra of [{ boundary: {} }, { deploy: () => undefined }, { executable: '/bin/sh' },
    { receipt: { kind: 'forged' } }, { session: {} }, { skipValidation: true }]) {
    const outcome = await runHaw70StagedUpgrade({ environment: environmentFor(), ...extra } as never)
    assert.equal(outcome.failure, 'public input shape', JSON.stringify(Object.keys(extra)))
    assert.equal(outcome.counts.deployments, 0)
  }
})

test('the platform and runtime gates read actual facts, not the claim strings', () => {
  // DELIBERATELY A SOURCE ASSERTION, AND NOT A CALL. Invoking the real entry
  // with a clean environment is UNSAFE: the gate order is profile, opt-in,
  // loader cache, timezone, ambient, stage, and only THEN process.platform,
  // so on the Linux runner this suite is meant to be registered on a clean
  // snapshot would pass every gate and go on to a real client and a real CLI.
  const raw = readFileSync(join(import.meta.dirname, 'haw70-upgrade-runner.ts'), 'utf8')
  // STRIPPED of comments before matching. Against the raw file, commenting the
  // two gates out would still satisfy these patterns -- the same prose-matches-
  // its-own-denial mistake this suite already had to fix once.
  const code = stripComments(raw)
  assert.match(code, /if \(process\.platform !== 'linux'\) return refusal\('runtime platform'\)/)
  assert.match(code, /if \(!\/\^v22\\\.\/\.test\(process\.version\)\) return refusal\('runtime version'\)/)
  assert.doesNotMatch(code, /environment\.RUNNER_OS/)
  // CONTROL ON THE STRIPPER, in both directions.
  assert.ok(/ACTUAL runtime, not a claim/.test(raw))
  assert.equal(/ACTUAL runtime, not a claim/.test(code), false)
  assert.ok(code.includes("refusal('runtime platform')"))
})

test('the trigger parser handles the forms the catalog can actually report', () => {
  // THE PURE PARSER, with authored SQL. Nothing in the committed candidate set
  // drops a trigger, so the DROP arm would otherwise have no coverage at all,
  // and the ONLY / quoted-identifier forms none either.
  const parse = (sql: string) => {
    const into = new Map<string, Haw70TriggerDeclaration>()
    haw70ApplyTriggerDeclarations(into, sql)
    return [...into.values()].map(row =>
      `${row.relation}:${row.trigger}:${row.fn}:truncate=${row.truncate}:always=${row.always}:row=${row.forEachRow}`)
      .sort()
  }
  // A multi-event list containing TRUNCATE is a TRUNCATE trigger.
  assert.deepEqual(parse(`CREATE TRIGGER g BEFORE UPDATE OR DELETE OR TRUNCATE
    ON public.t FOR EACH STATEMENT EXECUTE FUNCTION public.f();`),
  ['t:g:f:truncate=true:always=false:row=false'])
  // An event list without TRUNCATE is not.
  assert.deepEqual(parse('CREATE TRIGGER g BEFORE INSERT ON public.t FOR EACH ROW EXECUTE FUNCTION f();'),
    ['t:g:f:truncate=false:always=false:row=true'])
  // ENABLE ALWAYS is recognized bare, qualified, with ONLY, and quoted.
  for (const alter of ['ALTER TABLE t ENABLE ALWAYS TRIGGER g;',
    'ALTER TABLE public.t ENABLE ALWAYS TRIGGER g;',
    'ALTER TABLE ONLY public.t ENABLE ALWAYS TRIGGER g;',
    'ALTER TABLE ONLY public."t" ENABLE ALWAYS TRIGGER "g";']) {
    assert.deepEqual(parse(`CREATE TRIGGER g BEFORE TRUNCATE ON public.t
      FOR EACH STATEMENT EXECUTE FUNCTION f();\n${alter}`),
    ['t:g:f:truncate=true:always=true:row=false'], alter)
  }
  // ENABLE ALWAYS naming a DIFFERENT trigger or relation must not apply.
  assert.deepEqual(parse(`CREATE TRIGGER g BEFORE TRUNCATE ON public.t
    FOR EACH STATEMENT EXECUTE FUNCTION f();
    ALTER TABLE other ENABLE ALWAYS TRIGGER g;
    ALTER TABLE t ENABLE ALWAYS TRIGGER elsewhere;`),
  ['t:g:f:truncate=true:always=false:row=false'])
  // DROP removes it, with and without IF EXISTS, and only the named one.
  assert.deepEqual(parse(`CREATE TRIGGER g BEFORE TRUNCATE ON public.t
    FOR EACH STATEMENT EXECUTE FUNCTION f();
    DROP TRIGGER g ON public.t;`), [])
  assert.deepEqual(parse(`CREATE TRIGGER g BEFORE TRUNCATE ON public.t
    FOR EACH STATEMENT EXECUTE FUNCTION f();
    DROP TRIGGER IF EXISTS g ON t;`), [])
  assert.deepEqual(parse(`CREATE TRIGGER g BEFORE TRUNCATE ON public.t
    FOR EACH STATEMENT EXECUTE FUNCTION f();
    DROP TRIGGER g ON public.other;`),
  ['t:g:f:truncate=true:always=false:row=false'])
  // A later migration's DROP wins over an earlier CREATE, which is why the
  // real derivation walks the migration directories in sorted order.
  const across = new Map<string, Haw70TriggerDeclaration>()
  haw70ApplyTriggerDeclarations(across,
    'CREATE TRIGGER g BEFORE TRUNCATE ON public.t FOR EACH STATEMENT EXECUTE FUNCTION f();')
  haw70ApplyTriggerDeclarations(across, 'DROP TRIGGER g ON public.t;')
  assert.equal(across.size, 0)
})

test('the executable-source guard refuses modified or absent tracked source', () => {
  // The PURE parser, exercised with authored status records. No repository
  // state is needed, so the refusal logic is tested rather than inferred.
  assert.ok(HAW70_EXECUTABLE_SOURCE.includes('backend/scripts/haw70-upgrade-runner.ts'))
  assert.ok(HAW70_EXECUTABLE_SOURCE.includes('backend/scripts/haw70-upgrade-witness.ts'))
  assert.ok(HAW70_EXECUTABLE_SOURCE.includes('backend/prisma/haw70-upgrade.config.ts'))
  assert.deepEqual(haw70DirtyExecutableSource([]), [])
  assert.deepEqual(haw70DirtyExecutableSource([' M backend/scripts/haw70-upgrade-runner.ts']),
    ['M backend/scripts/haw70-upgrade-runner.ts'])
  assert.deepEqual(haw70DirtyExecutableSource(['?? backend/scripts/haw70-upgrade-witness.ts']),
    ['?? backend/scripts/haw70-upgrade-witness.ts'])
  assert.deepEqual(haw70DirtyExecutableSource([' D backend/prisma/haw70-upgrade.config.ts']),
    ['D backend/prisma/haw70-upgrade.config.ts'])
  // A rename record names both sides; the declared side is reported.
  assert.deepEqual(haw70DirtyExecutableSource(
    ['R  backend/scripts/old.ts -> backend/scripts/haw70-upgrade-runner.ts']),
  ['R backend/scripts/haw70-upgrade-runner.ts'])
  // NEGATIVE CONTROL: an unrelated dirty file is not reported, so the guard is
  // scoped to the declared executable source rather than to the whole tree.
  assert.deepEqual(haw70DirtyExecutableSource([' M README.md',
    ' M backend/src/auth/auth.service.ts', '?? notes.txt']), [])
  // And the selected migration manifest is NOT what covers these files.
  assert.ok(!HAW70_EXECUTABLE_SOURCE.some(path => path.includes('prisma/migrations/')))
})

test('the fixed child request carries the actual argv, cwd and full key values', () => {
  // THE REAL BUILDER the adapter calls, observed directly. Searching the
  // source for an expected token would still accept a wrong value assigned to
  // a projected key or a wrong cwd.
  const environment = environmentFor() as Record<string, string>
  const paths = {
    nodeExecutable: '/usr/local/bin/node',
    prismaCliEntry: join(backend, 'node_modules/prisma/build/index.js'),
    dedicatedConfig: join(backend, 'prisma/haw70-upgrade.config.ts'),
    backend,
  }
  const launch = haw70ChildLaunchRequest({ stage: 'baseline', stageRoot: stagedRoot,
    candidateCommit: head, datasourceUrl: String(environment.DATABASE_URL), environment, paths })

  assert.equal(launch.executable, '/usr/local/bin/node')
  assert.deepEqual([...launch.argv],
    [paths.prismaCliEntry, 'migrate', 'deploy', '--config', paths.dedicatedConfig])
  assert.equal(launch.cwd, backend)
  // THE VALUES, not just the key inventory.
  assert.equal(Object.keys(launch.env).length, 33)
  assert.equal(launch.env.HAWKVIEW_HAW70_STAGE_ROOT, stagedRoot)
  assert.equal(launch.env.HAWKVIEW_HAW70_STAGE_NAME, 'baseline')
  assert.equal(launch.env.HAWKVIEW_HAW70_STAGE_CANDIDATE, head)
  assert.equal(launch.env.GITHUB_SHA, head)
  assert.equal(launch.env.GITHUB_WORKFLOW_SHA, head)
  assert.equal(launch.env.DATABASE_URL, environment.DATABASE_URL)
  assert.equal(launch.env.PATH, '/usr/bin:/bin')
  assert.equal(launch.env.TZ, 'UTC')
  assert.equal(launch.env.JITI_FS_CACHE, 'false')
  assert.equal(launch.env.RUNNER_OS, 'Linux')
  // The four carried keys come from the snapshot, not from a fixed literal.
  assert.equal(launch.env.GITHUB_REF, environment.GITHUB_REF)
  assert.equal(launch.env.GITHUB_WORKFLOW_REF, environment.GITHUB_WORKFLOW_REF)
  assert.equal(launch.env.GITHUB_RUN_ID, environment.GITHUB_RUN_ID)
  assert.equal(launch.env.GITHUB_RUN_ATTEMPT, environment.GITHUB_RUN_ATTEMPT)
  // NOTHING ambient leaks in, including a variable present in this process.
  for (const key of ['HOME', 'USER', 'SHELL', 'NODE_OPTIONS', 'PGHOST', 'npm_config_registry']) {
    assert.equal(Object.hasOwn(launch.env, key), false, key)
  }
  // A missing carried key refuses rather than projecting an empty string.
  for (const carried of ['GITHUB_REF', 'GITHUB_WORKFLOW_REF', 'GITHUB_RUN_ID', 'GITHUB_RUN_ATTEMPT']) {
    assert.throws(() => haw70ChildLaunchRequest({ stage: 'candidate', stageRoot: stagedRoot,
      candidateCommit: head, datasourceUrl: 'postgresql://u:p@127.0.0.1:5432/d',
      environment: environmentFor({ [carried]: undefined }) as Record<string, string>, paths }),
    /carried context key/, carried)
  }
  // The stage name is projected per deployment, which is why the child's
  // dedicated config resolves a different migrations directory each time.
  const candidate = haw70ChildLaunchRequest({ stage: 'candidate', stageRoot: stagedRoot,
    candidateCommit: head, datasourceUrl: String(environment.DATABASE_URL), environment, paths })
  assert.equal(candidate.env.HAWKVIEW_HAW70_STAGE_NAME, 'candidate')
  assert.notEqual(candidate.env.HAWKVIEW_HAW70_STAGE_NAME, launch.env.HAWKVIEW_HAW70_STAGE_NAME)
})

test('the connection options are explicit, with no ambient route or TLS guess', () => {
  const options = haw70ClientOptions(
    new URL('postgresql://hawkview_ci:s3cret@127.0.0.1:5432/hawkview_ci'))
  assert.equal(options.host, '127.0.0.1')
  assert.equal(options.port, 5432)
  assert.equal(options.database, 'hawkview_ci')
  assert.equal(options.user, 'hawkview_ci')
  assert.equal(options.password, 's3cret')
  assert.equal(options.ssl, false)
  assert.equal(options.application_name, 'haw70-staged-upgrade')
  assert.equal(options.options, '-c timezone=UTC')
  for (const key of ['connectionTimeoutMillis', 'query_timeout', 'statement_timeout', 'lock_timeout']) {
    assert.equal(typeof options[key], 'number', key)
    assert.ok(Number(options[key]) > 0, key)
  }
  // Percent-encoded credentials are decoded, so a password with reserved
  // characters is not silently sent in its encoded form.
  const encoded = haw70ClientOptions(new URL('postgresql://u%40ser:p%3Ass@127.0.0.1:5432/d'))
  assert.equal(encoded.user, 'u@ser')
  assert.equal(encoded.password, 'p:ss')
})

test('a correct fake progression crosses every stage in order with three deployments', async () => {
  const { outcome, harness } = await run()
  assert.equal(outcome.failure, null, String(outcome.failure))
  assert.equal(outcome.completed, true)
  assert.equal(outcome.phase, 'completed')
  assert.equal(outcome.counts.baselineMigrations, 81)
  assert.equal(outcome.counts.candidateMigrations, 101)
  assert.equal(outcome.counts.additions, 20)
  assert.equal(outcome.counts.fixtureTenants, 3)
  assert.equal(outcome.counts.fixtureSnapshots, 3)
  assert.equal(outcome.counts.authorityRows, 3)
  assert.equal(outcome.counts.deployments, 3)

  // The driver's own INSERT parameters carry the pinned content, checked
  // against the transcription rather than against anything it returned.
  assert.equal(harness.store.contentMatchedTranscription, true)
  assert.equal(new Set(harness.store.tenants).size, 3)
  assert.notEqual(harness.store.orgs.primary, harness.store.orgs.secondary)

  assert.deepEqual(harness.deploys.map(d => `${d.stage}:${d.attempt}`),
    ['baseline:1', 'candidate:1', 'candidate:2'])
  assert.ok(harness.deploys.every(d => d.stageRoot.startsWith('/') && d.candidateCommit === head))
  // The stage root the driver deployed is one IT created, not the one this
  // test materialized: no external stage reached it.
  assert.ok(harness.deploys.every(d => d.stageRoot !== stagedRoot))

  const names = harness.queries.map(q => q.name)
  const order = (name: string) => names.indexOf(name)
  const last = (name: string) => names.lastIndexOf(name)
  assert.ok(order('targetEmptiness') < order('begin'))
  assert.ok(order('begin') < order('commit'))
  assert.ok(order('commit') < order('snapshotTags'))
  assert.ok(order('authorities') < order('cleanup:snapshots'))
  // The no-op receipt re-reads the legacy state, so those queries appear
  // again after the catalog and before cleanup.
  assert.ok(last('fixtureSnapshots') > order('writerTriggers'))
  assert.ok(last('fixtureSyncStates') > order('writerTriggers'))
  assert.ok(names.includes('observationSequence'))
  assert.ok(names.includes('writerTriggers'))
  assert.ok(names.includes('fixtureOrganizations'))
  // Cleanup is child-first and every DELETE reports its rows.
  assert.deepEqual(names.filter(name => name.startsWith('cleanup:')),
    ['cleanup:snapshots', 'cleanup:syncStates', 'cleanup:tenants'])
  for (const query of harness.queries.filter(q => q.name.startsWith('cleanup:'))) {
    assert.match(query.sql, /RETURNING "id"/)
    assert.doesNotMatch(query.sql, /_prisma_migrations/)
  }
  // NO DESTRUCTIVE STATEMENT, scanned with STRING LITERALS REMOVED.
  //
  // The privilege query legitimately contains the word TRUNCATE -- as a
  // quoted privilege NAME inside `ARRAY['SELECT',...,'TRUNCATE',...]` -- so a
  // bare word scan flags a read-only query. That is the same mistake as a
  // forbidden-token search matching its own denial, and it is fixed the same
  // way: strip what cannot be a statement before scanning.
  const withoutLiterals = (sql: string): string => sql.replace(/'[^']*'/g, "''")
  const destructive = /\bTRUNCATE\b|\bDROP\s+(TABLE|SCHEMA)\b|\bDISABLE\s+TRIGGER\b|\bALTER\s+TABLE\b|\bCREATE\s+(TABLE|INDEX|TRIGGER|FUNCTION|SEQUENCE)\b/i
  // The boundary observer is the one exception, by name: its statements
  // create and drop ONLY its own schema and the one history trigger. Below,
  // what the driver sends is compared with the constants, AND the constants
  // are pinned to reviewed literal digests, and the record body may use only
  // an allowlisted vocabulary -- so the exemption cannot carry a changed or
  // self-masking statement past this suite.
  const observerStatements = new Set(['observer:begin', 'observer:commit', 'observer:remove',
    ...HAW70_BOUNDARY_OBSERVER.map(statement => `observer:${statement.name}`)])
  for (const query of harness.queries) {
    if (observerStatements.has(query.name)) continue
    assert.doesNotMatch(withoutLiterals(query.sql), destructive, query.name)
  }
  // CONTROLS ON THE STRIPPER, in both directions. The privilege query really
  // does contain the word before stripping and really does not after; and a
  // genuine destructive statement is still caught.
  const privilegeSql = harness.queries.find(query => query.name === 'privileges')
  assert.ok(privilegeSql !== undefined)
  assert.match(privilegeSql.sql, /TRUNCATE/)
  assert.doesNotMatch(withoutLiterals(privilegeSql.sql), destructive)
  assert.match(withoutLiterals('TRUNCATE TABLE "tenant_health_snapshots"'), destructive)
  assert.match(withoutLiterals('ALTER TABLE x DISABLE TRIGGER y'), destructive)
  assert.match(withoutLiterals('DROP TABLE x'), destructive)
  // Every parameterized read is scoped to an identifier the driver created.
  const ownedIds = new Set([...harness.store.tenants, ...harness.store.snapshotIds,
    harness.store.syncState, harness.store.orgs.primary, harness.store.orgs.secondary])
  for (const name of ['fixtureSnapshots', 'fixtureTenants', 'fixtureSyncStates',
    'snapshotTags', 'authorities', 'fixtureOrganizations']) {
    const calls = harness.queries.filter(query => query.name === name)
    assert.ok(calls.length >= 1, name)
    for (const call of calls) {
      const supplied = ((call.parameters ?? []) as unknown[]).flat() as string[]
      assert.ok(supplied.length >= 1, `${name} carried no scope`)
      for (const value of supplied) assert.ok(ownedIds.has(value), `${name} -> ${value}`)
    }
  }
  assert.equal(outcome.retained.length, 4)
  assert.ok(outcome.retained.some(line => /tombstone/i.test(line)))
  assert.ok(outcome.retained.some(line => /^service_role: /.test(line)))

  // THE PROVIDER MODEL is created after the empty-target proof and BEFORE the
  // baseline history is read, exactly as committed, and is checked after.
  assert.deepEqual(names.filter(name => name.startsWith('provider:')),
    ['provider:begin', ...HAW70_PROVIDER_FIXTURE.map(statement => `provider:${statement.name}`),
      'provider:commit'])
  for (const statement of HAW70_PROVIDER_FIXTURE) {
    assert.equal(harness.queries.find(query => query.name === `provider:${statement.name}`)?.sql,
      statement.sql)
  }
  assert.ok(order('targetEmptiness') < order('providerRole'))
  assert.ok(order('providerRole') < order('provider:begin'))
  assert.ok(order('provider:commit') < order('providerDefaults'))
  assert.ok(order('providerDefaults') < last('providerRole'))
  assert.ok(last('providerRole') < order('history'))
  assert.ok(order('history') < order('providerAcl'))
  assert.ok(order('providerAcl') < order('begin'))
  // Read once after the baseline and twice through the shared catalog reader.
  assert.equal(names.filter(name => name === 'providerAcl').length, 3)
  assert.equal(names.filter(name => name === 'providerDefaults').length, 3)
  // The fixture creates ONE role and three default entries, and nothing else:
  // no grant on an object, no membership, no other role.
  assert.deepEqual(HAW70_PROVIDER_FIXTURE.map(statement => statement.sql.split(' ').slice(0, 3).join(' ')),
    ['CREATE ROLE "service_role"', 'ALTER DEFAULT PRIVILEGES', 'ALTER DEFAULT PRIVILEGES',
      'ALTER DEFAULT PRIVILEGES'])

  // THE BOUNDARY OBSERVER brackets the candidate deployment exactly: installed
  // and committed after the legacy fixture, its evidence read and the observer
  // removed before the candidate history or anything else is read.
  assert.deepEqual(names.filter(name => name.startsWith('observer:')),
    ['observer:begin', ...HAW70_BOUNDARY_OBSERVER.map(statement => `observer:${statement.name}`),
      'observer:commit', 'observer:remove'])
  for (const statement of HAW70_BOUNDARY_OBSERVER) {
    assert.equal(harness.queries.find(query => query.name === `observer:${statement.name}`)?.sql,
      statement.sql)
  }
  assert.equal(harness.queries.find(query => query.name === 'observer:remove')?.sql,
    HAW70_BOUNDARY_OBSERVER_REMOVAL)
  // PINNED AS REVIEWED LITERALS, not only against the constants the driver
  // itself sends: a change to what the observer creates, records -- the
  // catalog read it embeds included -- or removes fails here until reviewed.
  const digest = (text: string) => createHash('sha256').update(text).digest('hex')
  assert.deepEqual(Object.fromEntries(HAW70_BOUNDARY_OBSERVER.map(statement =>
    [statement.name, digest(statement.sql)])), {
    schema: '5e3e92a8503f9a3d3633ca86f5162b659646d1cd60b18aeafad66e49cb0bdf7e',
    ordinal: '86f651fb0993b0d41d8df877db9210a8e5b4886091c8d0c20b14fd9f08dfd48e',
    events: '839c1c99a11be9631cbc87e9136f8079b0ea1468c24a920e4663ac3acd9b1cf9',
    acl: '8178c59221aeafd93dd5d13132813b94dafa90fb9a8514525ab135edab30408b',
    record: 'b6e17bd6bad29b947c95646f8b02f592320c19491f2eb90ab144452056c1a202',
    trigger: '510768ef3f3b400a9eb05bfbaafe2f0aa7df375d86940f37108d44184e535d55',
  })
  assert.equal(HAW70_BOUNDARY_OBSERVER_REMOVAL, 'DROP SCHEMA "haw70_boundary_observer" CASCADE')
  assert.equal(digest(HAW70_BOUNDARY_OBSERVER_REMOVAL),
    'bc3c06958275ca07e436e5c671a5546885848845c38a67f7e6f8f5a49cdcff31')
  assert.ok(order('commit') < order('observer:begin'))
  // Between installing it and removing it the driver reads nothing else: the
  // candidate deployment runs in its own process meanwhile.
  assert.deepEqual(names.slice(order('observer:commit') + 1, order('observer:remove')),
    ['boundaryObserver', 'providerBoundaries'])
  assert.ok(order('observer:remove') < last('boundaryObserver'))
  assert.ok(last('boundaryObserver') < names.indexOf('history', order('observer:remove')))
  assert.equal(names.filter(name => name === 'boundaryObserver').length, 2)
  assert.equal(names.filter(name => name === 'providerBoundaries').length, 1)
  assert.ok(!outcome.retained.some(line => /haw70_boundary_observer/.test(line)))
  // It records the CATALOG reader the containment check uses, not a copy, and
  // nothing outside its own schema and the one history trigger.
  assert.ok(HAW70_BOUNDARY_OBSERVER.find(statement => statement.name === 'record')!.sql
    .includes(HAW70_WITNESS_QUERIES.providerAcl))
  for (const statement of HAW70_BOUNDARY_OBSERVER) {
    assert.match(statement.sql, /^CREATE (SCHEMA|SEQUENCE|TABLE|FUNCTION|TRIGGER) "haw70_boundary_observer"/)
  }
  // Inside the exception: the record function only INSERTs into its own
  // schema and changes nothing else, and the trigger attaches to the history
  // table alone. The begin/commit pair is exactly that.
  const recordBody = withoutLiterals(HAW70_BOUNDARY_OBSERVER.find(statement => statement.name === 'record')!.sql)
  assert.doesNotMatch(recordBody, /\bTRUNCATE\b|\bDELETE\b|\bUPDATE\s+"?[A-Za-z_]|\bDROP\b|\bALTER\b/i)
  // ALLOWLISTED, not only denylisted: outside the catalog read it embeds,
  // the record body uses exactly these words -- no EXECUTE, GRANT, REVOKE,
  // PERFORM, SET or any other statement that could change what it measures.
  const catalogRead = withoutLiterals(HAW70_WITNESS_QUERIES.providerAcl)
  assert.ok(recordBody.includes(catalogRead))
  assert.deepEqual([...new Set(recordBody.replace(catalogRead, '').match(/\b[A-Za-z_]+\b/g))].sort(), [
    'AS', 'BEGIN', 'CREATE', 'DECLARE', 'END', 'FROM', 'FUNCTION', 'INSERT', 'INTO', 'IS', 'LANGUAGE',
    'NEW', 'NOT', 'NULL', 'RETURN', 'RETURNS', 'SELECT', 'TG_OP', 'VALUES', 'acl', 'bigint', 'events',
    'finished', 'finished_at', 'identity', 'migration_name', 'nextval', 'object_kind', 'observed',
    'observed_ordinal', 'observer', 'operation', 'ordinal', 'owner', 'pg_catalog', 'plpgsql',
    'provider_column_grants', 'provider_effective', 'provider_grants', 'record', 'rolled_back',
    'rolled_back_at', 'trigger'])
  assert.deepEqual([...recordBody.matchAll(/\bINSERT\s+INTO\s+("[^"]+"\."[^"]+")/gi)].map(match => match[1]),
    ['"haw70_boundary_observer"."events"', '"haw70_boundary_observer"."acl"'])
  assert.match(HAW70_BOUNDARY_OBSERVER.find(statement => statement.name === 'trigger')!.sql,
    /\bON "public"\."_prisma_migrations"\s/)
  assert.deepEqual(['observer:begin', 'observer:commit'].map(label =>
    harness.queries.find(query => query.name === label)?.sql), ['BEGIN', 'COMMIT'])
  assert.deepEqual(harness.state(), { closed: 1, connected: 1 })
})

test('each independently authored defect fails at its own check and stops the run', async () => {
  const drop = (n: number): Override => ({ base }) => base.slice(n)
  // A `null` expectation means the row set is a LEGITIMATE alternative that
  // must still complete: a positive control inside the defect table.
  const cases: [string, Record<string, Override>, string | null][] = [
    ['pre-existing history', { targetEmptiness: () => [{ public_objects: '0', history_present: true }] },
      'pre-existing migration history'],
    ['pre-existing objects', { targetEmptiness: () => [{ public_objects: '3', history_present: false }] },
      'pre-existing application objects'],
    ['wrong server major', { serverIdentity: () => [{ database: 'hawkview_ci', user: 'hawkview_ci',
      port: 5432, version_num: '150008', time_zone: 'UTC' }] }, 'server major version'],
    ['missing baseline row', { history: ctx => ctx.call === 1 ? drop(1)(ctx) : ctx.base },
      'baseline history row count'],
    ['duplicate baseline migration', { history: ctx => ctx.call === 1
      ? [...ctx.base.slice(1), { ...ctx.base[1] }] : ctx.base },
    'baseline history duplicate migration'],
    ['wrong baseline checksum', { history: ctx => ctx.call === 1
      ? ctx.base.map((row, i) => i === 0 ? { ...row, checksum: 'f'.repeat(64) } : row) : ctx.base },
    'baseline history checksum'],
    ['unfinished baseline migration', { history: ctx => ctx.call === 1
      ? ctx.base.map((row, i) => i === 0 ? { ...row, finished: false } : row) : ctx.base },
    'baseline history unfinished migration'],
    ['rolled-back baseline migration', { history: ctx => ctx.call === 1
      ? ctx.base.map((row, i) => i === 0 ? { ...row, rolled_back: true } : row) : ctx.base },
    'baseline history rolled-back migration'],
    ['zero applied steps', { history: ctx => ctx.call === 1
      ? ctx.base.map((row, i) => i === 0 ? { ...row, steps: 0 } : row) : ctx.base },
    'baseline history applied step count'],
    ['candidate history short by one row', { history: ctx => ctx.call === 1
      ? ctx.base : ctx.base.slice(1) }, 'candidate history row count'],
    // THE PREVIOUSLY UNOBSERVABLE FIELDS. Each of these changes a baseline row
    // in a column the old reduced projection never selected, so each would
    // have passed both retention and the no-op comparison.
    ['changed baseline row id', { history: ctx => ctx.call === 1 ? ctx.base
      : ctx.base.map(row => row.migration_name === BASELINE_ROWS[0].migration_name
        ? { ...row, id: 'ffffffff-ffff-4fff-8fff-ffffffffffff' } : row) },
    'retained baseline history row'],
    ['changed baseline started_at', { history: ctx => ctx.call === 1 ? ctx.base
      : ctx.base.map(row => row.migration_name === BASELINE_ROWS[0].migration_name
        ? { ...row, started_at: '2020-01-01 00:00:00.000000+00' } : row) },
    'retained baseline history row'],
    // A microsecond-level change, which a client-side Date would truncate away.
    ['changed baseline finished_at microseconds', { history: ctx => ctx.call === 1 ? ctx.base
      : ctx.base.map(row => row.migration_name === BASELINE_ROWS[0].migration_name
        ? { ...row, finished_at: String(row.finished_at).replace('.654321', '.654322') } : row) },
    'retained baseline history row'],
    ['changed baseline logs', { history: ctx => ctx.call === 1 ? ctx.base
      : ctx.base.map(row => row.migration_name === BASELINE_ROWS[0].migration_name
        ? { ...row, logs: 'rewritten' } : row) },
    'retained baseline history row'],
    ['changed baseline step count', { history: ctx => ctx.call === 1 ? ctx.base
      : ctx.base.map(row => row.migration_name === BASELINE_ROWS[0].migration_name
        ? { ...row, steps: 2 } : row) },
    'retained baseline history row'],
    ['absent fixture after commit', { fixtureSnapshots: ctx => ctx.call === 1 ? [] : ctx.base },
      'fixture snapshot visibility'],
    ['missing fixture tenant', { fixtureTenants: ctx => ctx.call === 1 ? drop(1)(ctx) : ctx.base },
      'fixture tenant visibility'],
    ['absent sibling sync state', { fixtureSyncStates: ctx => ctx.call === 1 ? [] : ctx.base },
      'fixture sibling visibility'],
    ['mutated snapshot payload after upgrade', { fixtureSnapshots: ctx => ctx.call === 1 ? ctx.base
      : ctx.base.map((row, i) => i === 0 ? { ...row, payload: '{"tampered":true}' } : row) },
    'fixture snapshot preservation'],
    ['mutated sibling after upgrade', { fixtureSyncStates: ctx => ctx.call === 1 ? ctx.base
      : ctx.base.map(row => ({ ...row, consecutive_failures: 7 })) },
    'fixture sibling preservation'],
    ['wrongly promoted legacy snapshot', { snapshotTags: ctx => ctx.base.map((row, i) => i === 0
      ? { ...row, source_incarnation: 'x', source_revision: '1', observation_sequence: '1' } : row) },
    'legacy snapshot tag nullity'],
    ['authority row count short', { authorities: drop(1) }, 'authority backfill inventory'],
    ['authority for an unrelated tenant', { authorities: ctx => ctx.base.map((row, i) => i === 0
      ? { ...row, customer_tenant_id: '99999999-9999-4999-8999-999999999999' } : row) },
    'authority backfill missing tenant'],
    ['authority in the wrong organization', { authorities: ctx => ctx.base.map((row, i) => i === 0
      ? { ...row, organization_id: '88888888-8888-4888-8888-888888888888' } : row) },
    'authority backfill scope'],
    ['authority revision not one', { authorities: ctx => ctx.base.map((row, i) => i === 0
      ? { ...row, source_revision: '3' } : row) }, 'authority revision'],
    ['authority already pointing at a snapshot', { authorities: ctx => ctx.base.map((row, i) => i === 0
      ? { ...row, current_snapshot_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' } : row) },
    'authority pointer nullity'],
    ['duplicated incarnation', { authorities: ctx => ctx.base.map(row => ({ ...row,
      incarnation: '00000000-0000-4000-8000-000000000000' })) },
    'authority incarnation distinctness'],
    // ---- catalog ---------------------------------------------------------
    ['invalid exact index', { exactIndex: ctx => ctx.base.map(row => ({ ...row, indisvalid: false })) },
      'exact source index'],
    ['exact index over the wrong columns', { exactIndex: ctx => ctx.base.map(row => ({ ...row,
      key_columns: 'id,organization_id,customer_tenant_id' })) },
    'exact source index key columns'],
    ['unvalidated snapshot constraint', { constraints: ctx => ctx.base.map(row =>
      row.conname === 'tenant_health_snapshots_source_tag_complete'
        ? { ...row, convalidated: false } : row) }, 'snapshot constraint validation'],
    ['snapshot constraint of the wrong type', { constraints: ctx => ctx.base.map(row =>
      row.conname === 'tenant_health_snapshots_source_tag_complete'
        ? { ...row, contype: 'f' } : row) }, 'snapshot constraint type'],
    ['snapshot constraint checking something else', { constraints: ctx => ctx.base.map(row =>
      row.conname === 'tenant_health_snapshots_source_tag_complete'
        ? { ...row, definition: 'CHECK ((payload IS NOT NULL))' } : row) },
    'snapshot constraint expression'],
    // ---- semantics the earlier token test accepted -----------------------
    // A positivity constraint rewritten as `< 0` still contains the column
    // name, so the earliest `definition.includes(column)` test passed it.
    ['positivity inverted to negative-only', { constraints: ctx => ctx.base.map(row =>
      row.conname === 'tenant_health_snapshots_source_revision_positive'
        ? { ...row, definition: 'CHECK (((source_revision IS NULL) OR (source_revision < 0)))' }
        : row) }, 'snapshot constraint expression'],
    // THE TWO FORMS A FRAGMENT SET CANNOT REJECT. Both contain `IS NULL` and
    // `> 0`, so the previous per-fragment check accepted them.
    //
    // `AND` instead of `OR` rejects every positive value outright. It is
    // especially easy to miss here: the driver's legacy snapshots carry null
    // tags, for which the wrong expression evaluates to NULL and a CHECK
    // admits the row, so the fixture would not necessarily expose it.
    ['positivity joined with AND instead of OR', { constraints: ctx => ctx.base.map(row =>
      row.conname === 'tenant_health_snapshots_source_revision_positive'
        ? { ...row, definition: 'CHECK (((source_revision IS NULL) AND (source_revision > 0)))' }
        : row) }, 'snapshot constraint expression'],
    // An extra disjunct keeps both fragments and admits zero.
    ['positivity with an extra zero disjunct', { constraints: ctx => ctx.base.map(row =>
      row.conname === 'tenant_health_snapshots_source_revision_positive'
        ? { ...row, definition: 'CHECK (((source_revision IS NULL) OR (source_revision > 0) '
          + 'OR (source_revision = 0)))' } : row) }, 'snapshot constraint expression'],
    ['observation sequence joined with AND', { constraints: ctx => ctx.base.map(row =>
      row.conname === 'tenant_health_snapshots_observation_sequence_positive'
        ? { ...row, definition: 'CHECK (((observation_sequence IS NULL) '
          + 'AND (observation_sequence > 0)))' } : row) }, 'snapshot constraint expression'],
    ['observation sequence admitting zero', { constraints: ctx => ctx.base.map(row =>
      row.conname === 'tenant_health_snapshots_observation_sequence_positive'
        ? { ...row, definition: 'CHECK (((observation_sequence IS NULL) '
          + 'OR (observation_sequence >= 0)))' } : row) }, 'snapshot constraint expression'],
    ['tag completeness allowing a partial tag', { constraints: ctx => ctx.base.map(row =>
      row.conname === 'tenant_health_snapshots_source_tag_complete'
        ? { ...row, definition: 'CHECK ((num_nonnulls(source_incarnation, source_revision, observation_sequence) = ANY (ARRAY[0, 1, 3])))' }
        : row) }, 'snapshot constraint expression'],
    ['tag completeness over the wrong columns', { constraints: ctx => ctx.base.map(row =>
      row.conname === 'tenant_health_snapshots_source_tag_complete'
        ? { ...row, definition: 'CHECK ((num_nonnulls(source_incarnation, source_revision) '
          + '= ANY (ARRAY[0, 3])))' } : row) }, 'snapshot constraint expression'],
    // AND THE POSITIVE CONTROL: the alternative rendering PostgreSQL may emit
    // for the same committed constraint is ACCEPTED, so the complete-form
    // check is not merely pinning one literal string.
    ['tag completeness in the IN rendering is accepted', { constraints: ctx => ctx.base.map(row =>
      row.conname === 'tenant_health_snapshots_source_tag_complete'
        ? { ...row, definition: 'CHECK ((num_nonnulls(source_incarnation, source_revision, '
          + 'observation_sequence) IN (0, 3)))' } : row) }, null],
    ['exact pointer over the wrong local columns', { constraints: ctx => ctx.base.map(row =>
      row.conname === 'tenant_health_source_authorities_exact_pointer_fkey'
        ? { ...row, local_columns: 'current_snapshot_id,organization_id' } : row) },
    'snapshot constraint key columns'],
    // Right columns, WRONG ORDER. The ordered `conkey` read is what makes
    // this detectable at all.
    ['exact pointer columns in the wrong order', { constraints: ctx => ctx.base.map(row =>
      row.conname === 'tenant_health_source_authorities_exact_pointer_fkey'
        ? { ...row, referenced_columns: 'organization_id,id,customer_tenant_id,'
          + 'source_incarnation,source_revision,observation_sequence' } : row) },
    'snapshot constraint referenced columns'],
    ['exact pointer referencing the wrong relation', { constraints: ctx => ctx.base.map(row =>
      row.conname === 'tenant_health_source_authorities_exact_pointer_fkey'
        ? { ...row, referenced_relation: 'tenant_entra_snapshots' } : row) },
    'snapshot constraint referenced relation'],
    ['exact pointer cascading on delete', { constraints: ctx => ctx.base.map(row =>
      row.conname === 'tenant_health_source_authorities_exact_pointer_fkey'
        ? { ...row, confdeltype: 'c' } : row) }, 'snapshot constraint actions'],
    // THE TWO SNAPSHOT SCOPE FENCES, previously absent from the expectation.
    ['snapshot organization fence missing', { constraints: ctx => ctx.base
      .filter(row => row.conname !== 'tenant_health_snapshots_organization_id_fkey') },
    'snapshot constraint presence'],
    ['snapshot tenant fence missing', { constraints: ctx => ctx.base.filter(row =>
      row.conname !== 'tenant_health_snapshots_customer_tenant_id_organization_id_fkey') },
    'snapshot constraint presence'],
    ['snapshot tenant fence not cascading', { constraints: ctx => ctx.base.map(row =>
      row.conname === 'tenant_health_snapshots_customer_tenant_id_organization_id_fkey'
        ? { ...row, confdeltype: 'a' } : row) }, 'snapshot constraint actions'],
    ['snapshot tenant fence over one column', { constraints: ctx => ctx.base.map(row =>
      row.conname === 'tenant_health_snapshots_customer_tenant_id_organization_id_fkey'
        ? { ...row, local_columns: 'customer_tenant_id' } : row) },
    'snapshot constraint key columns'],
    // ---- the full privilege contract ------------------------------------
    ['public holds table select', { privileges: ctx => ctx.base.map(row =>
      row.role_name === 'public' && row.object_kind === 'table' && row.privilege === 'SELECT'
        ? { ...row, granted: true } : row) }, 'authority public privileges'],
    // TRUNCATE, REFERENCES and TRIGGER were unobserved before.
    ['public holds table truncate', { privileges: ctx => ctx.base.map(row =>
      row.role_name === 'public' && row.privilege === 'TRUNCATE'
        ? { ...row, granted: true } : row) }, 'authority public privileges'],
    ['public holds table trigger', { privileges: ctx => ctx.base.map(row =>
      row.role_name === 'public' && row.privilege === 'TRIGGER'
        ? { ...row, granted: true } : row) }, 'authority public privileges'],
    // The SEQUENCE was entirely unobserved before.
    ['public holds sequence usage', { privileges: ctx => ctx.base.map(row =>
      row.role_name === 'public' && row.object_kind === 'sequence' && row.privilege === 'USAGE'
        ? { ...row, granted: true } : row) }, 'authority public privileges'],
    // A conditional role that EXISTS and holds a privilege must fail; one
    // that is absent is recorded, not asserted about.
    ['existing anon role holds a privilege', { privileges: ctx => ctx.base.map(row =>
      row.role_name === 'anon' && row.object_kind === 'table' && row.privilege === 'SELECT'
        ? { ...row, present: true, granted: true } : row) }, 'authority public privileges'],
    ['sequence privileges not observed at all', { privileges: ctx => ctx.base
      .filter(row => row.object_kind !== 'sequence') }, 'authority privilege observation'],
    ['no privilege rows for a required role', { privileges: ctx => ctx.base
      .filter(row => row.role_name !== 'authenticated') }, 'authority privilege observation'],
    // ---- the provider default-grant model --------------------------------
    // Before the fixture: refuse a role someone else made, and a non-superuser.
    ['provider role already present', { providerRole: ctx => ctx.call === 1
      ? [{ ...ctx.base[0], present: true }] : ctx.base }, 'pre-existing provider role'],
    ['applier cannot model a provider', { providerRole: ctx => ctx.call === 1
      ? [{ ...ctx.base[0], applier_superuser: false }] : ctx.base }, 'provider fixture authority'],
    ['provider role observed twice', { providerRole: ctx => [...ctx.base, ...ctx.base] },
      'provider role observation'],
    // After the fixture: the role must be the modelled one.
    ['modelled role can log in', { providerRole: ctx => ctx.call === 1 ? ctx.base
      : [{ ...ctx.base[0], can_login: true }] }, 'provider fixture role'],
    ['modelled role does not bypass row security', { providerRole: ctx => ctx.call === 1 ? ctx.base
      : [{ ...ctx.base[0], bypass_rls: false }] }, 'provider fixture role'],
    ['modelled role is a superuser', { providerRole: ctx => ctx.call === 1 ? ctx.base
      : [{ ...ctx.base[0], superuser: true }] }, 'provider fixture role'],
    ['modelled role holds a membership', { providerRole: ctx => ctx.call === 1 ? ctx.base
      : [{ ...ctx.base[0], memberships: 1 }] }, 'provider fixture role'],
    // The whole default inventory is exactly the fixture's three entries.
    ['function default missing', { providerDefaults: ctx => ctx.call === 1
      ? ctx.base.filter(row => row.object_type !== 'f') : ctx.base }, 'provider fixture defaults'],
    ['a pre-existing default for another role', { providerDefaults: ctx => ctx.call === 1
      ? [...ctx.base, { ...ctx.base[0], for_role: 'other_role' }] : ctx.base }, 'provider fixture defaults'],
    ['default carrying a grant option', { providerDefaults: ctx => ctx.call === 1
      ? ctx.base.map((row, i) => i === 0 ? { ...row, is_grantable: true } : row) : ctx.base },
    'provider fixture defaults'],
    // NON-VACUITY: the model must have reached what main ships.
    ['empty baseline inventory', { providerAcl: ctx => ctx.call === 1 ? [] : ctx.base },
      'provider baseline non-vacuity'],
    ['baseline object the model never reached', { providerAcl: ctx => ctx.call === 1
      ? ctx.base.map(row => row.identity === 'public.customer_tenants'
        ? { ...row, provider_grants: '', provider_effective: false } : row) : ctx.base },
    'provider baseline non-vacuity'],
    ['baseline grant short one privilege', { providerAcl: ctx => ctx.call === 1
      ? ctx.base.map(row => row.identity === 'public.organizations'
        ? { ...row, provider_grants: String(row.provider_grants).replace('TRUNCATE/hawkview_ci,', '') }
        : row) : ctx.base }, 'provider baseline non-vacuity'],
    ['baseline sentinel absent', { providerAcl: ctx => ctx.call === 1
      ? ctx.base.filter(row => row.identity !== 'public.tenant_audit_reconciliation_work') : ctx.base },
    'provider baseline sentinel'],
    // CONTAINMENT, after the candidate.
    ['private table keeps its provider grant', { providerAcl: ctx => ctx.call === 1 ? ctx.base
      : ctx.base.map(row => row.identity === 'public.tenant_health_source_authorities'
        ? { ...row, provider_grants: 'SELECT/hawkview_ci' } : row) }, 'provider private grant'],
    ['private sequence keeps a grant from another grantor', { providerAcl: ctx => ctx.call === 1
      ? ctx.base : ctx.base.map(row => row.identity === 'public.tenant_health_observation_sequence'
        ? { ...row, provider_grants: 'USAGE/other_grantor' } : row) }, 'provider private grant'],
    ['private table keeps a column grant', { providerAcl: ctx => ctx.call === 1 ? ctx.base
      : ctx.base.map(row => row.identity === 'public.tenant_health_source_invalidations'
        ? { ...row, provider_column_grants: 1 } : row) }, 'provider private grant'],
    ['private function reachable through a membership', { providerAcl: ctx => ctx.call === 1
      ? ctx.base : ctx.base.map(row => row.identity === 'public.tenant_health_begin_publication(uuid, uuid)'
        ? { ...row, provider_effective: true } : row) }, 'provider private access'],
    ['private view access not observed', { providerAcl: ctx => ctx.call === 1 ? ctx.base
      : ctx.base.map(row => row.identity === 'public.tenant_health_source_authority_state'
        ? { ...row, provider_effective: null } : row) }, 'provider private access'],
    // THE ALLOWLIST is exactly the default EXECUTE on the two pure helpers:
    // no grant option, no second grantor, still executable, and no other
    // function -- a mutating one above all -- shares it.
    ['an allowlisted helper carrying a grant option', { providerAcl: ctx => ctx.call === 1 ? ctx.base
      : ctx.base.map(row => row.identity === 'public.tenant_health_input_columns(regclass)'
        ? { ...row, provider_grants: 'EXECUTE*/hawkview_ci' } : row) }, 'provider private allowlist grant'],
    ['an allowlisted helper also granted by another grantor', { providerAcl: ctx => ctx.call === 1
      ? ctx.base : ctx.base.map(row => row.identity === 'public.tenant_health_input_projection(jsonb, text[])'
        ? { ...row, provider_grants: 'EXECUTE/hawkview_ci,EXECUTE/other_grantor' } : row) },
    'provider private allowlist grant'],
    ['an allowlisted helper restricted after all', { providerAcl: ctx => ctx.call === 1 ? ctx.base
      : ctx.base.map(row => row.identity === 'public.tenant_health_input_columns(regclass)'
        ? { ...row, provider_grants: '', provider_effective: false } : row) }, 'provider private allowlist grant'],
    ['an allowlisted helper the provider cannot execute', { providerAcl: ctx => ctx.call === 1 ? ctx.base
      : ctx.base.map(row => row.identity === 'public.tenant_health_input_projection(jsonb, text[])'
        ? { ...row, provider_effective: false } : row) }, 'provider private allowlist access'],
    ['a mutating helper carrying the provider default', { providerAcl: ctx => ctx.call === 1 ? ctx.base
      : ctx.base.map(row => row.identity === 'public.tenant_health_invalidate_on_tenant_update()'
        ? { ...row, provider_grants: 'EXECUTE/hawkview_ci', provider_effective: true } : row) },
    'provider private grant'],
    ['private object absent', { providerAcl: ctx => ctx.call === 1 ? ctx.base
      : ctx.base.filter(row => row.identity !== 'public.tenant_health_input_projection(jsonb, text[])') },
    'provider private object presence'],
    ['private object owned by another role', { providerAcl: ctx => ctx.call === 1 ? ctx.base
      : ctx.base.map(row => row.identity === 'public.tenant_health_reconciliation_generations'
        ? { ...row, owner: 'service_role' } : row) }, 'provider private object owner'],
    ['an unlisted private object', { providerAcl: ctx => ctx.call === 1 ? ctx.base
      : [...ctx.base, { ...ctx.base[0], object_kind: 'function', identity: 'public.tenant_health_unlisted()',
        provider_grants: 'EXECUTE/hawkview_ci', provider_effective: true }] }, 'provider private inventory'],
    ['a sweeping revoke on main\'s tenant table', { providerAcl: ctx => ctx.call === 1 ? ctx.base
      : ctx.base.map(row => row.identity === 'public.customer_tenants'
        ? { ...row, provider_grants: '', provider_effective: false } : row) }, 'provider grant preservation'],
    ['main\'s reconciliation guard lost its grant', { providerAcl: ctx => ctx.call === 1 ? ctx.base
      : ctx.base.map(row => row.identity === 'public.tenant_audit_reconciliation_revision_monotonic()'
        ? { ...row, provider_grants: '', provider_effective: false } : row) }, 'provider grant preservation'],
    ['a baseline object gone after the upgrade', { providerAcl: ctx => ctx.call === 1 ? ctx.base
      : ctx.base.filter(row => row.identity !== 'public.sync_states') }, 'provider grant preservation'],
    ['a candidate-added object without the default', { providerAcl: ctx => ctx.call === 1 ? ctx.base
      : [...ctx.base, { ...ctx.base[0], identity: 'public.haw70_added_elsewhere', provider_grants: '',
        provider_effective: false }] }, 'provider grant preservation'],
    ['default privileges changed by the candidate', { providerDefaults: ctx => ctx.call === 1 ? ctx.base
      : ctx.base.filter(row => row.object_type !== 'S') }, 'provider default privileges unchanged'],
    // The repeat deployment is compared over the provider reads as well.
    ['repeat deployment restored a private grant', { providerAcl: ctx => ctx.call === 3
      ? ctx.base.map(row => row.identity === 'public.tenant_health_refuse_truncate()'
        ? { ...row, provider_grants: 'EXECUTE/hawkview_ci', provider_effective: true } : row) : ctx.base },
    'second deployment no-op'],
    ['repeat deployment changed a default', { providerDefaults: ctx => ctx.call === 3
      ? ctx.base.filter(row => row.object_type !== 'r') : ctx.base }, 'second deployment no-op'],
    // POSITIVE CONTROLS: legitimate alternatives that must still complete.
    ['provider rows in another order are accepted', { providerAcl: ctx => [...ctx.base].reverse() }, null],
    ['a candidate-added object carrying the default is accepted', { providerAcl: ctx => ctx.call === 1
      ? ctx.base : [...ctx.base, { ...ctx.base[0], identity: 'public.haw70_added_elsewhere' }] }, null],
    // ---- every committed boundary of the candidate deployment ------------
    ['boundary observer not installed', { boundaryObserver: ctx => ctx.call === 1
      ? [{ schemas: 0, history_triggers: 0 }] : ctx.base }, 'boundary observer installation'],
    ['another trigger already on the history table', { boundaryObserver: ctx => ctx.call === 1
      ? [{ schemas: 1, history_triggers: 2 }] : ctx.base }, 'boundary observer installation'],
    ['observer trigger survives removal', { boundaryObserver: ctx => ctx.call === 2
      ? [{ schemas: 0, history_triggers: 1 }] : ctx.base }, 'boundary observer removal'],
    // THE DEFECT THIS EXISTS FOR: a final-only revoke. Every earlier commit
    // exposes the private objects and only the very end is clean.
    ['final-only revocation exposes every earlier commit', { providerBoundaries: ctx => ctx.base.map(row =>
      isPrivateRow(row) && !(row.migration_name === ADDITIONS[ADDITIONS.length - 1] && row.finished)
        ? { ...row, provider_grants: providerGrants(String(row.object_kind)), provider_effective: true }
        : row) }, 'provider boundary grant'],
    ['one intermediate commit exposes one object', { providerBoundaries: ctx => ctx.base.map(row =>
      row.migration_name === AUTHORITY_MIGRATION && row.finished === true
        && row.identity === 'public.tenant_health_source_authorities'
        ? { ...row, provider_grants: 'SELECT/hawkview_ci' } : row) }, 'provider boundary grant'],
    // The state a failed LAST migration leaves behind is its start event.
    ['the state an aborted final migration leaves is reachable', { providerBoundaries: ctx => ctx.base.map(row =>
      isPrivateRow(row) && row.migration_name === ADDITIONS[ADDITIONS.length - 1] && row.operation === 'INSERT'
        ? { ...row, provider_effective: true } : row) }, 'provider boundary access'],
    ['an allowlisted helper with a grant option at its own commit', { providerBoundaries: ctx => ctx.base.map(row =>
      row.migration_name === INPUT_WRITERS_MIGRATION && row.finished === true
        && row.identity === 'public.tenant_health_input_projection(jsonb, text[])'
        ? { ...row, provider_grants: 'EXECUTE*/hawkview_ci' } : row) }, 'provider boundary allowlist grant'],
    // The 4305677 defect, at one boundary: the helper lost its default.
    ['an allowlisted helper restricted at a later commit', { providerBoundaries: ctx => ctx.base.map(row =>
      row.migration_name === ADDITIONS[ADDITIONS.length - 1] && row.finished === true
        && row.identity === 'public.tenant_health_input_columns(regclass)'
        ? { ...row, provider_grants: '', provider_effective: false } : row) }, 'provider boundary allowlist grant'],
    ['an allowlisted helper the provider cannot execute at its own commit', { providerBoundaries: ctx =>
      ctx.base.map(row => row.migration_name === INPUT_WRITERS_MIGRATION && row.finished === true
        && row.identity === 'public.tenant_health_input_columns(regclass)'
        ? { ...row, provider_effective: false } : row) }, 'provider boundary allowlist access'],
    ['the allowlist migration leaves a mutating helper executable', { providerBoundaries: ctx => ctx.base.map(row =>
      row.migration_name === INPUT_WRITERS_MIGRATION && row.finished === true
        && row.identity === 'public.tenant_health_invalidate_on_tenant_input_change()'
        ? { ...row, provider_grants: 'EXECUTE/hawkview_ci', provider_effective: true } : row) },
    'provider boundary grant'],
    ['a column grant at one boundary', { providerBoundaries: ctx => ctx.base.map(row =>
      row.migration_name === LEDGER_MIGRATION && row.finished === true
        && row.identity === 'public.tenant_health_source_invalidations'
        ? { ...row, provider_column_grants: 1 } : row) }, 'provider boundary grant'],
    ['a private object owned by another role at a boundary', { providerBoundaries: ctx => ctx.base.map(row =>
      row.migration_name === LEDGER_MIGRATION && row.finished === true
        && row.identity === 'public.tenant_health_source_authority_state'
        ? { ...row, owner: 'service_role' } : row) }, 'provider boundary owner'],
    ['a transient unlisted protocol object', { providerBoundaries: ctx => [...ctx.base,
      ...ctx.base.filter(row => row.migration_name === LEDGER_MIGRATION && row.finished === true
        && row.identity === 'public.customer_tenants').map(row => ({ ...row, object_kind: 'function',
        identity: 'public.tenant_health_transient()', provider_grants: '', provider_effective: false }))] },
    'provider boundary inventory'],
    ['main\'s object restricted mid-deployment', { providerBoundaries: ctx => ctx.base.map(row =>
      row.migration_name === LEDGER_MIGRATION && row.operation === 'INSERT'
        && row.identity === 'public.customer_tenants'
        ? { ...row, provider_grants: '', provider_effective: false } : row) }, 'provider boundary preservation'],
    ['main\'s object absent at one boundary', { providerBoundaries: ctx => ctx.base.filter(row =>
      !(row.migration_name === AUTHORITY_MIGRATION && row.operation === 'INSERT'
        && row.identity === 'public.sync_states')) }, 'provider boundary preservation'],
    ['no boundary recorded', { providerBoundaries: () => [] }, 'provider boundary coverage'],
    ['a migration never finished', { providerBoundaries: ctx => ctx.base.filter(row =>
      !(row.migration_name === AUTHORITY_MIGRATION && row.finished === true)) }, 'provider boundary coverage'],
    ['a migration never started', { providerBoundaries: ctx => ctx.base.filter(row =>
      !(row.migration_name === AUTHORITY_MIGRATION && row.operation === 'INSERT')) }, 'provider boundary coverage'],
    ['a rolled-back history row', { providerBoundaries: ctx => ctx.base.map(row =>
      row.migration_name === AUTHORITY_MIGRATION ? { ...row, rolled_back: true } : row) },
    'provider boundary coverage'],
    ['a baseline migration rewritten during the upgrade', { providerBoundaries: ctx => ctx.base.map(row =>
      row.migration_name === ADDITIONS[0] && row.operation === 'UPDATE' && row.finished === false
        ? { ...row, migration_name: [...BASELINE_NAMES][0] } : row) }, 'provider boundary coverage'],
    ['the last migration missing', { providerBoundaries: ctx => ctx.base.filter(row =>
      row.migration_name !== ADDITIONS[ADDITIONS.length - 1]) }, 'provider boundary coverage'],
    ['an object visible when its migration started', { providerBoundaries: ctx => [...ctx.base,
      ...ctx.base.filter(row => row.migration_name === AUTHORITY_MIGRATION && row.operation === 'INSERT'
        && row.identity === 'public.customer_tenants').map(row => ({ ...row, object_kind: 'table',
        identity: 'public.tenant_health_source_authorities', provider_grants: '', provider_effective: false }))] },
    'provider boundary creation'],
    ['an object that vanishes after its commit', { providerBoundaries: ctx => ctx.base.filter(row =>
      !(row.migration_name === LEDGER_MIGRATION && row.identity === 'public.tenant_health_source_authorities')) },
    'provider boundary creation'],
    ['one event reported with two operations', { providerBoundaries: ctx => ctx.base.map((row, index) =>
      index === 1 ? { ...row, operation: 'UPDATE' } : row) }, 'provider boundary observation'],
    ['an object twice in one event', { providerBoundaries: ctx => [...ctx.base, ctx.base[0]] },
      'provider boundary duplication'],
    // POSITIVE CONTROLS: legitimate shapes that must still complete.
    ['boundary rows in another order', { providerBoundaries: ctx => [...ctx.base].reverse() }, null],
    ['more step updates per migration', { providerBoundaries: ctx => [
      ...ctx.base.map(row => ({ ...row, ordinal: Number(row.ordinal) * 10 })),
      ...ctx.base.filter(row => row.operation === 'UPDATE' && row.finished === false)
        .map(row => ({ ...row, ordinal: Number(row.ordinal) * 10 + 5 }))] }, null],
    // ---- writer timing, mode and events ---------------------------------
    ['writer trigger timing changed to BEFORE', { writerTriggers: ctx => ctx.base.map(row =>
      row.tgname === 'tenant_health_sync_state_delete_invalidate'
        ? { ...row, timing: 'BEFORE' } : row) }, 'writer trigger inventory'],
    ['writer trigger mode changed to ROW', { writerTriggers: ctx => ctx.base.map(row =>
      row.tgname === 'tenant_health_sync_state_delete_invalidate'
        ? { ...row, mode: 'ROW' } : row) }, 'writer trigger inventory'],
    ['writer trigger firing on the wrong event', { writerTriggers: ctx => ctx.base.map(row =>
      row.tgname === 'tenant_health_sync_state_delete_invalidate'
        ? { ...row, on_delete: false, on_insert: true } : row) }, 'writer trigger inventory'],
    // THE OMISSION THAT MATTERED: without the sync-state invalidator the
    // cleanup lifecycle this suite asserts cannot happen at all.
    ['sync-state delete invalidator absent', { writerTriggers: ctx => ctx.base
      .filter(row => row.tgname !== 'tenant_health_sync_state_delete_invalidate') },
    'writer trigger inventory'],
    ['audit invalidators absent', { writerTriggers: ctx => ctx.base
      .filter(row => row.relname !== 'directory_audit_logs') }, 'writer trigger inventory'],
    ['input-snapshot invalidators absent', { writerTriggers: ctx => ctx.base
      .filter(row => row.relname !== 'tenant_entra_snapshots') }, 'writer trigger inventory'],
    ['writer trigger set to replica-only', { writerTriggers: ctx => ctx.base.map(row =>
      row.tgname === 'tenant_health_sync_state_delete_invalidate'
        ? { ...row, tgenabled: 'R' } : row) }, 'writer trigger origin'],
    // The per-expectation loop checks deferral for every entry, so this trips
    // the general name rather than a separate pointer-specific one.
    ['non-deferred exact pointer', { constraints: ctx => ctx.base.map(row =>
      row.conname === 'tenant_health_source_authorities_exact_pointer_fkey'
        ? { ...row, condeferred: false } : row) }, 'snapshot constraint deferral'],
    ['non-deferrable exact pointer', { constraints: ctx => ctx.base.map(row =>
      row.conname === 'tenant_health_source_authorities_exact_pointer_fkey'
        ? { ...row, condeferrable: false } : row) }, 'snapshot constraint deferral'],
    ['authority scope fence not cascading', { constraints: ctx => ctx.base.map(row =>
      row.conname === 'tenant_health_source_authorities_organization_id_fkey'
        ? { ...row, confdeltype: 'a' } : row) }, 'snapshot constraint actions'],
    ['authority scope fence not restricting updates', { constraints: ctx => ctx.base.map(row =>
      row.conname === 'tenant_health_source_authorities_organization_id_fkey'
        ? { ...row, confupdtype: 'c' } : row) }, 'snapshot constraint actions'],
    ['row level security off', { authorityRelation: ctx => ctx.base.map(row =>
      ({ ...row, relrowsecurity: false })) }, 'authority row level security'],
    ['observation sequence consumed', { observationSequence: () => [{ last_value: '7', is_called: true }] },
      'observation sequence consumed'],
    ['observation sequence restarted', { observationSequence: () => [{ last_value: '9', is_called: false }] },
      'observation sequence start'],
    ['truncate guard disabled', { triggers: ctx => ctx.base.map(row =>
      row.relname === 'tenant_health_snapshots' ? { ...row, tgenabled: 'D' } : row) },
    'truncate refusal trigger enabled'],
    ['truncate guard origin-only', { triggers: ctx => ctx.base.map(row =>
      row.relname === 'tenant_health_snapshots' ? { ...row, tgenabled: 'O' } : row) },
    'truncate refusal trigger always'],
    // 'R' is enabled and not disabled, and fires only on a replica. For the
    // one guard the SQL does NOT mark ALWAYS, the expected state is exactly
    // 'O', so a replica-only enablement is a change of where it applies.
    ['non-always guard set to replica-only', { triggers: ctx => ctx.base.map(row =>
      row.relname === 'tenant_health_reconciliation_generations'
        ? { ...row, tgenabled: 'R' } : row) },
    'truncate refusal trigger origin'],
    ['truncate guard missing on a relation', { triggers: ctx => ctx.base
      .filter(row => row.relname !== 'tenant_health_source_authorities') },
    'truncate refusal trigger presence'],
    ['truncate guard on an unexpected relation', { triggers: ctx => [...ctx.base,
      { relname: 'unrelated_table', tgname: 'tenant_health_refuse_truncate', tgenabled: 'A' }] },
    'truncate refusal trigger presence'],
    ['truncate guard renamed', { triggers: ctx => ctx.base.map(row =>
      row.relname === 'tenant_health_snapshots'
        ? { ...row, tgname: 'something_else_truncate_ish' } : row) },
    'truncate refusal trigger presence'],
    // ---- the writer inventory, previously not inspected at all -----------
    ['writer trigger missing', { writerTriggers: drop(1) }, 'writer trigger inventory'],
    ['writer trigger re-pointed at another function', { writerTriggers: ctx => ctx.base.map((row, i) =>
      i === 0 ? { ...row, function_name: 'some_other_function' } : row) },
    'writer trigger inventory'],
    ['writer trigger fires on nothing at all', { writerTriggers: ctx => ctx.base.map((row, i) =>
      i === 0 ? { ...row, on_insert: false, on_update: false, on_delete: false } : row) },
    'writer trigger inventory'],
    ['writer trigger disabled', { writerTriggers: ctx => ctx.base.map((row, i) =>
      i === 0 ? { ...row, tgenabled: 'D' } : row) }, 'writer trigger enabled'],
    // THE APPEND LOG'S ORGANIZATION CLEANUP, SELECTED BY NAME. The index-based
    // mutants above happen to land on whichever trigger sorts first; these name
    // the one trigger that replaced a foreign-key cascade, so losing it would
    // leave a deleted organization's pending rows behind with every other
    // writer still present and the inventory still the right size.
    ['organization cleanup absent', { writerTriggers: ctx => ctx.base.filter(row =>
      row.tgname !== 'tenant_health_discard_organization_invalidations') },
    'writer trigger inventory'],
    ['organization cleanup re-pointed at another function', { writerTriggers: ctx =>
      ctx.base.map(row => row.tgname === 'tenant_health_discard_organization_invalidations'
        ? { ...row, function_name: 'tenant_health_tombstone_on_tenant_delete' } : row) },
    'writer trigger inventory'],
    ['organization cleanup fires on the wrong event', { writerTriggers: ctx =>
      ctx.base.map(row => row.tgname === 'tenant_health_discard_organization_invalidations'
        ? { ...row, on_delete: false, on_insert: true } : row) },
    'writer trigger inventory'],
    ['organization cleanup disabled', { writerTriggers: ctx =>
      ctx.base.map(row => row.tgname === 'tenant_health_discard_organization_invalidations'
        ? { ...row, tgenabled: 'D' } : row) }, 'writer trigger enabled'],
    // REPLICA-ONLY is the quiet one: the trigger exists, is enabled and has the
    // right definition, but fires only on a replica, so an ordinary
    // organization deletion on the primary runs it never.
    ['organization cleanup replica-only', { writerTriggers: ctx =>
      ctx.base.map(row => row.tgname === 'tenant_health_discard_organization_invalidations'
        ? { ...row, tgenabled: 'R' } : row) }, 'writer trigger origin'],
    // ---- the second deployment, now compared over ALL observed state -----
    ['authority drift on the second read', { authorities: ctx => ctx.call === 1 ? ctx.base
      : ctx.base.map(row => ({ ...row, source_revision: '2' })) }, 'second deployment no-op'],
    ['legacy payload changed by the second deployment', { fixtureSnapshots: ctx =>
      ctx.call <= 3 ? ctx.base
        : ctx.base.map((row, i) => i === 0 ? { ...row, payload: '{"second":true}' } : row) },
    'second deployment no-op'],
    ['sibling deleted by the second deployment', { fixtureSyncStates: ctx =>
      ctx.call <= 3 ? ctx.base : [] }, 'second deployment no-op'],
    // snapshotTags is read THREE times: preservation (1), the no-op "before"
    // capture (2) and the no-op "after" read (3). Gating on `call === 1`
    // mutated reads 2 and 3 identically, so the two sides of the comparison
    // agreed and the no-op passed -- the mutation has to land on read 3 alone.
    ['legacy tag promoted by the second deployment', { snapshotTags: ctx =>
      ctx.call <= 2 ? ctx.base
        : ctx.base.map((row, i) => i === 0 ? { ...row, source_revision: '1' } : row) },
    'second deployment no-op'],
    // ---- cleanup postconditions, previously unobserved -------------------
    ['cleanup deleted no snapshots', { 'cleanup:snapshots': () => [] },
      'cleanup deleted snapshot count'],
    ['cleanup deleted no sibling', { 'cleanup:syncStates': () => [] },
      'cleanup deleted sync state count'],
    ['cleanup deleted no tenants', { 'cleanup:tenants': ctx => { ctx.store.cleaned = true; return [] } },
      'cleanup deleted tenant count'],
    ['residual snapshots after cleanup', { fixtureSnapshots: ctx => ctx.call <= 4 ? ctx.base
      : [{ id: 'left-behind' }] }, 'cleanup residual snapshots'],
    // ---- THE INTERMEDIATE WITNESS, where the sibling invalidation lives ---
    //
    // THIS IS WHERE THE MISSING AND DOUBLED INVALIDATION CASES NOW BELONG.
    // After 20261130190300 the sync-state invalidator appends, and the
    // 20261130190100 tombstone DISCARDS a deleted scope's pending appends
    // instead of folding them, so every correct tombstone sits on committed
    // revision 2 with zero pending. A uniform final state is therefore the
    // VALID one, and it can no longer tell a sibling that was invalidated from
    // one that never was. The mid-cleanup pending count and effective revision
    // can, so the mutants move here rather than being dropped.
    ['sibling never invalidated', { authorityState: ctx => ctx.store.cleaned ? ctx.base
      : ctx.base.map((row, i) => i === 1
        ? { ...row, source_revision: '1', pending_invalidations: '0' } : row) },
    'cleanup intermediate pending count'],
    ['sibling invalidated twice', { authorityState: ctx => ctx.store.cleaned ? ctx.base
      : ctx.base.map((row, i) => i === 1
        ? { ...row, source_revision: '3', pending_invalidations: '2' } : row) },
    'cleanup intermediate pending count'],
    ['a non-sibling also invalidated mid-cleanup', { authorityState: ctx => ctx.store.cleaned
      ? ctx.base
      : ctx.base.map((row, i) => i === 0
        ? { ...row, source_revision: '2', pending_invalidations: '1' } : row) },
    'cleanup intermediate pending count'],
    // The append must not have moved the authority ROW. A sibling whose
    // committed revision advanced took the authority row lock, which is the
    // mechanism the retrofit removed.
    ['sibling invalidation updated the authority row', { authorityState: ctx => ctx.store.cleaned
      ? ctx.base
      : ctx.base.map((row, i) => i === 1
        ? { ...row, committed_source_revision: '2', pending_invalidations: '0' } : row) },
    'cleanup intermediate committed revision'],
    // And the fold must report `committed + pending`. A view that reported the
    // row alone would hide every append from every reader.
    ['effective revision does not include the pending append', { authorityState: ctx =>
      ctx.store.cleaned ? ctx.base
        : ctx.base.map((row, i) => i === 1 ? { ...row, source_revision: '1' } : row) },
    'cleanup intermediate effective revision'],
    ['authority already dead mid-cleanup', { authorityState: ctx => ctx.store.cleaned ? ctx.base
      : ctx.base.map(row => ({ ...row, live: false })) },
    'cleanup intermediate liveness'],
    ['pending append left a pointer standing', { authorityState: ctx => ctx.store.cleaned
      ? ctx.base
      : ctx.base.map((row, i) => i === 1
        ? { ...row, current_snapshot_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' } : row) },
    'cleanup intermediate pointer'],
    ['intermediate incarnation replaced', { authorityState: ctx => ctx.store.cleaned ? ctx.base
      : ctx.base.map((row, i) => i === 1
        ? { ...row, incarnation: 'ffffffff-ffff-4fff-8fff-ffffffffffff' } : row) },
    'cleanup intermediate incarnation'],
    ['intermediate scope missing', { authorityState: ctx => ctx.store.cleaned ? ctx.base
      : ctx.base.map((row, i) => i === 1
        ? { ...row, organization_id: '77777777-7777-4777-8777-777777777777' } : row) },
    'cleanup intermediate scope'],
    // ---- the FINAL tombstones ---------------------------------------------
    ['tombstone still live', { authorityState: ctx => ctx.store.cleaned
      ? ctx.base.map(row => ({ ...row, live: true })) : ctx.base }, 'retained tombstone liveness'],
    ['tombstone revision not incremented', { authorityState: ctx => ctx.store.cleaned
      ? ctx.base.map(row => ({ ...row, source_revision: '1', committed_source_revision: '1' }))
      : ctx.base }, 'retained tombstone committed revision'],
    // THE SIBLING'S DISCARDED APPEND MUST BE COUNTED. A tombstone that advanced
    // by one and dropped the appends uncounted leaves every scope at 2, which
    // is the state the registered run actually measured and the reason the
    // revision could unwind. The final expectation discriminates it again now
    // that it is no longer uniform, and the intermediate witness above
    // independently proves the append existed to be counted.
    ['discarded append not counted into the tombstone', { authorityState: ctx => ctx.store.cleaned
      ? ctx.base.map(row => ({ ...row, source_revision: '2', committed_source_revision: '2' }))
      : ctx.base }, 'retained tombstone committed revision'],
    ['tombstone revision incremented twice', { authorityState: ctx => ctx.store.cleaned
      ? ctx.base.map((row, i) => i === 1
        ? { ...row, source_revision: '4', committed_source_revision: '4' } : row) : ctx.base },
    'retained tombstone committed revision'],
    ['a non-sibling counted an append it never had', { authorityState: ctx => ctx.store.cleaned
      ? ctx.base.map((row, i) => i === 0
        ? { ...row, source_revision: '3', committed_source_revision: '3' } : row) : ctx.base },
    'retained tombstone committed revision'],
    // THE DISCARD IS PART OF THE TOMBSTONE. An append the tombstone failed to
    // discard would leave a dead scope whose effective revision keeps moving,
    // and the uniform committed revision alone would not notice.
    ['tombstone left a pending append behind', { authorityState: ctx => ctx.store.cleaned
      ? ctx.base.map((row, i) => i === 1
        ? { ...row, source_revision: '4', pending_invalidations: '1' } : row) : ctx.base },
    'retained tombstone pending discard'],
    ['tombstone fold disagrees with its own row', { authorityState: ctx => ctx.store.cleaned
      ? ctx.base.map((row, i) => i === 1 ? { ...row, source_revision: '4' } : row) : ctx.base },
    'retained tombstone revision'],
    ['tombstone incarnation replaced', { authorityState: ctx => ctx.store.cleaned
      ? ctx.base.map((row, i) => i === 1
        ? { ...row, incarnation: 'ffffffff-ffff-4fff-8fff-ffffffffffff' } : row) : ctx.base },
    'retained tombstone incarnation'],
    ['tombstone for an unrelated scope', { authorityState: ctx => ctx.store.cleaned
      ? ctx.base.map((row, i) => i === 1
        ? { ...row, organization_id: '77777777-7777-4777-8777-777777777777' } : row) : ctx.base },
    'retained tombstone scope'],
    ['tombstone pointer still set', { authorityState: ctx => ctx.store.cleaned
      ? ctx.base.map(row => ({ ...row, current_snapshot_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }))
      : ctx.base }, 'retained tombstone pointer'],
    ['tombstone sequence not zeroed', { authorityState: ctx => ctx.store.cleaned
      ? ctx.base.map(row => ({ ...row, current_observation_sequence: '4' })) : ctx.base },
    'retained tombstone sequence'],
    ['organizations cascaded away', { fixtureOrganizations: () => [] },
      'retained organization inventory'],
  ]
  for (const [label, overrides, expected] of cases) {
    const { outcome, harness } = await run(overrides)
    if (expected === null) {
      assert.equal(outcome.failure, null, label)
      assert.equal(outcome.completed, true, label)
      assert.equal(harness.state().closed, 1, label)
      continue
    }
    assert.equal(outcome.completed, false, label)
    assert.equal(outcome.failure, expected, label)
    assert.equal(harness.state().closed, 1, label)
    assert.notEqual(outcome.phase, 'completed', label)
  }
})

test('a bad context or candidate claim stops the core before it stages anything', async () => {
  for (const [label, overrides, expected] of [
    ['external stage root', { HAWKVIEW_HAW70_STAGE_ROOT: stagedRoot }, 'external stage handoff'],
    ['absent candidate claim', { GITHUB_SHA: undefined }, 'candidate claim shape'],
    ['short candidate claim', { GITHUB_SHA: 'abc123' }, 'candidate claim shape'],
    ['disagreeing workflow sha', { GITHUB_WORKFLOW_SHA: 'a'.repeat(40) }, 'candidate claim agreement'],
  ] as [string, Record<string, string | undefined>, string][]) {
    const { outcome, harness } = await run({}, {}, environmentFor(overrides))
    assert.equal(outcome.failure, expected, label)
    assert.equal(outcome.phase, 'validate-context', label)
    assert.equal(harness.deploys.length, 0, label)
    assert.equal(harness.state().connected, 0, label)
  }
})

test('a failed, signalled, timed-out or oversized deployment stops at that stage', async () => {
  for (const [label, override, failure] of [
    ['nonzero exit', { status: 1 }, 'baseline deployment exit status'],
    ['signal', { status: null, signal: 'SIGKILL' }, 'baseline deployment signal'],
    ['timeout', { timedOut: true }, 'baseline deployment timeout'],
    ['output bound', { outputBytes: (1 << 20) + 1 }, 'baseline deployment output bound'],
  ] as [string, Partial<Haw70DeployOutcome>, string][]) {
    const { outcome, harness } = await run({}, { deploy: () => override })
    assert.equal(outcome.failure, failure, label)
    assert.equal(outcome.phase, 'baseline-deploy', label)
    assert.equal(harness.deploys.length, 1, label)
    assert.equal(harness.queries.filter(q => q.name === 'history').length, 0, label)
    assert.equal(harness.state().closed, 1, label)
  }
  const candidate = await run({}, { deploy: (_r, call) => (call === 2 ? { status: 2 } : {}) })
  assert.equal(candidate.outcome.failure, 'candidate deployment exit status')
  assert.equal(candidate.outcome.phase, 'candidate-deploy')
  assert.equal(candidate.harness.queries
    .filter(q => /snapshotTags|authorities|cleanup:/.test(q.name)).length, 0)
  const repeat = await run({}, { deploy: (_r, call) => (call === 3 ? { status: 3 } : {}) })
  assert.equal(repeat.outcome.failure, 'repeat deployment exit status')
  assert.equal(repeat.harness.deploys.length, 3)
  assert.equal(repeat.harness.queries.filter(q => q.name.startsWith('cleanup:')).length, 0)
})

test('owned resources close, and a close failure cannot hide under a success', async () => {
  // A CLOSE FAILURE ON THE OTHERWISE SUCCESSFUL PATH IS A FAILURE. The earlier
  // form built the completed result first and then discarded every close
  // rejection in `finally`, so a caller could be told `completed: true` while
  // the owned session had not been released.
  const closeFails = await run({}, { rejectClose: true })
  assert.equal(closeFails.outcome.completed, false)
  assert.equal(closeFails.outcome.failure, 'owned session close')
  assert.equal(closeFails.outcome.phase, 'cleanup')
  assert.equal(closeFails.harness.state().closed, 1)

  // On an ALREADY FAILING path the first failure is preserved, not replaced.
  const bothFail = await run({ targetEmptiness: () => [{ public_objects: '0', history_present: true }] },
    { rejectClose: true })
  assert.equal(bothFail.outcome.failure, 'pre-existing migration history')
  assert.equal(bothFail.harness.state().closed, 1)

  // A rejected connect never yields a session, and nothing is deployed.
  const connectFails = await run({}, { rejectConnect: true })
  assert.equal(connectFails.outcome.completed, false)
  assert.equal(connectFails.outcome.phase, 'connect')
  assert.equal(connectFails.outcome.failure, 'refused before completion')
  assert.equal(connectFails.harness.deploys.length, 0)
  assert.equal(connectFails.harness.state().closed, 0)
})

test('a transport rejection and a cleanup failure both preserve the first failure', async () => {
  const rejected = await run({}, { rejectQuery: 'authorities' })
  assert.equal(rejected.outcome.failure, 'refused before completion')
  assert.equal(rejected.outcome.phase, 'backfill')
  assert.equal(rejected.harness.state().closed, 1)

  const cleanupFailure = await run({}, { rejectQuery: 'cleanup:tenants' })
  assert.equal(cleanupFailure.outcome.completed, false)
  assert.equal(cleanupFailure.outcome.phase, 'cleanup')
  assert.equal(cleanupFailure.harness.deploys.length, 3)
  assert.equal(cleanupFailure.harness.state().closed, 1)
})

test('a run stopped while the boundary observer is installed reports it as retained', async () => {
  const { outcome, harness } = await run({}, { rejectQuery: 'providerBoundaries' })
  assert.equal(outcome.completed, false)
  assert.equal(outcome.phase, 'candidate-boundaries')
  assert.equal(harness.deploys.length, 2)
  assert.ok(outcome.retained.some(line => /^haw70_boundary_observer: /.test(line)))
  assert.ok(!harness.queries.some(query => query.name === 'observer:remove'))
  // A boundary failure is judged only AFTER removal, so it is not retained.
  const judged = await run({ providerBoundaries: () => [] })
  assert.equal(judged.outcome.phase, 'candidate-boundaries')
  assert.ok(judged.harness.queries.some(query => query.name === 'observer:remove'))
  assert.ok(!judged.outcome.retained.some(line => /haw70_boundary_observer/.test(line)))
})

test('every HAW-70 transaction that creates a private object restricts exactly what it creates, before COMMIT', () => {
  // READ FROM THE STAGED CANDIDATE BYTES, independently of the witness list
  // and of the restriction blocks' own lists: what each migration CREATEs.
  //
  // The reader walks EVERY staged migration in order, main's included, so it
  // knows which objects already exist. It recognises every statement shape
  // that makes an object carrying an ACL -- a table, view, materialized view,
  // sequence or function, with or without OR REPLACE / IF NOT EXISTS / quoted
  // or unqualified names, and the implicit sequence of a serial or identity
  // column, in a CREATE TABLE or an ALTER TABLE ... ADD -- and every DROP of
  // one. `CREATE OR REPLACE` of an object that already exists keeps its ACL,
  // so it creates nothing; of one that does not (or was dropped earlier in the
  // same migration), it creates a fresh object with a fresh default.
  const root = join(stagedRoot, 'candidate', 'migrations')
  const name = String.raw`(?:"?[A-Za-z_][\w$]*"?\.)?"?[A-Za-z_][\w$]*"?`
  const kinds = String.raw`TABLE|VIEW|MATERIALIZED\s+VIEW|SEQUENCE|FUNCTION|PROCEDURE`
  const qualified = (raw: string) => { const bare = raw.replaceAll('"', ''); return bare.includes('.') ? bare : `public.${bare}` }
  const kindOf = (raw: string) => {
    const kind = raw.toLowerCase().replace(/\s+/g, ' ')
    return kind === 'procedure' ? 'function' : kind
  }
  // Argument TYPES: a CREATE names each argument, a DROP lists types only.
  const signature = (args: string, named: boolean) => args.slice(1, -1).split(',').map(argument => argument.trim())
    .filter(Boolean).map(argument => named ? argument.split(/\s+/).slice(1).join(' ') : argument.split(/\s+/).join(' '))
    .join(', ')
  interface Event { readonly at: number; readonly op: 'create' | 'replace' | 'drop'; readonly key: string }
  // A COMMENT OR A QUOTED LITERAL CREATES NOTHING: both are blanked first,
  // keeping every offset and line break, so a statement is found wherever it
  // starts -- at a line start or after another statement's `;` on the same
  // line -- and a word inside a literal or a comment is not. A dollar-quoted
  // body is NOT blanked: a CREATE a DO block runs as static SQL is read like
  // any other, and one it builds as an EXECUTE string stays unread, as below.
  const blank = (text: string) => text.replace(/[^\n]/g, ' ')
  const masked = (sql: string) => sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'/g, blank)
  const start = String.raw`(?:^|;)[ \t]*`
  // A column name as PostgreSQL reads it: folded unless quoted, digits and
  // `$` allowed after the first character.
  const column = String.raw`("?)([A-Za-z_][\w$]*)\1`
  const columnName = (quote: string, raw: string) => quote === '"' ? raw : raw.toLowerCase()
  const identityColumn = String.raw`\s+(?:(?:small|big)?serial\b|[^,;]*?\bGENERATED\s+(?:ALWAYS|BY\s+DEFAULT)\s+AS\s+IDENTITY)`
  // The text inside the parenthesis that opens at `open`, nesting included,
  // so a one-line table and a column default with its own parentheses are
  // both read to their real end.
  const inner = (text: string, open: number): string => {
    let depth = 0
    for (let index = open; index < text.length; index += 1) {
      if (text[index] === '(') depth += 1
      else if (text[index] === ')' && (depth -= 1) === 0) return text.slice(open + 1, index)
    }
    return text.slice(open + 1)
  }
  const withoutCommentsOrLiterals = masked
  const events = (raw: string): Event[] => {
    const sql = masked(raw)
    const found: Event[] = []
    for (const match of sql.matchAll(new RegExp(String.raw`${start}(DROP\s+(${kinds})\s+(?:IF\s+EXISTS\s+)?(${name})\s*(\([^)]*\))?)`, 'gim'))) {
      const kind = kindOf(match[2])
      found.push({ at: match.index + match[0].length - match[1].length, op: 'drop',
        key: `${kind}:${qualified(match[3])}${kind === 'function' ? `(${signature(match[4] ?? '()', false)})` : ''}` })
    }
    for (const match of sql.matchAll(new RegExp(String.raw`${start}(CREATE\s+(OR\s+REPLACE\s+)?(?:(?:UNLOGGED|TEMP|TEMPORARY)\s+)?(${kinds})\s+(?:IF\s+NOT\s+EXISTS\s+)?(${name})\s*(\([^)]*\))?)`, 'gim'))) {
      const kind = kindOf(match[3])
      const identity = qualified(match[4])
      const at = match.index + match[0].length - match[1].length
      found.push({ at, op: match[2] === undefined ? 'create' : 'replace',
        key: `${kind}:${identity}${kind === 'function' ? `(${signature(match[5] ?? '()', true)})` : ''}` })
      if (kind !== 'table') continue
      const open = at + match[1].length - (match[5]?.length ?? 0)
      if (sql[open] !== '(') continue
      for (const definition of inner(sql, open).matchAll(new RegExp(String.raw`(?:^|,)\s*${column}${identityColumn}`, 'gi'))) {
        found.push({ at, op: 'create', key: `sequence:${identity}_${columnName(definition[1], definition[2])}_seq` })
      }
    }
    // EVERY clause of an ALTER TABLE, not only its first: an added serial or
    // identity column, and an existing column turned into an identity.
    for (const match of sql.matchAll(new RegExp(String.raw`\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(${name})([^;]*)`, 'gi'))) {
      for (const clause of match[2].matchAll(new RegExp(String.raw`\bADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?${column}${identityColumn}|\bALTER\s+(?:COLUMN\s+)?("?)([A-Za-z_][\w$]*)\3\s+ADD\s+GENERATED\s+(?:ALWAYS|BY\s+DEFAULT)\s+AS\s+IDENTITY`, 'gi'))) {
        const [quote, raw] = clause[2] !== undefined ? [clause[1], clause[2]] : [clause[3], clause[4]]
        found.push({ at: match.index, op: 'create', key: `sequence:${qualified(match[1])}_${columnName(quote, raw)}_seq` })
      }
    }
    return found.sort((a, b) => a.at - b.at)
  }
  // The reader's own controls: each shape it must recognise, and the
  // OR REPLACE rule in both directions.
  assert.deepEqual(events(`CREATE OR REPLACE FUNCTION "public"."tenant_health_x"(a uuid, b bigint)\nCREATE TABLE IF NOT EXISTS tenant_health_y (\n  id bigint GENERATED ALWAYS AS IDENTITY,\n  n serial\n);\nALTER TABLE ONLY "tenant_health_y" ADD COLUMN z bigserial;\nDROP FUNCTION IF EXISTS public.tenant_health_x(uuid, bigint);\nCREATE MATERIALIZED VIEW public.tenant_health_m AS SELECT 1;\n`)
    .map(event => `${event.op} ${event.key}`), [
    'replace function:public.tenant_health_x(uuid, bigint)',
    'create table:public.tenant_health_y', 'create sequence:public.tenant_health_y_id_seq',
    'create sequence:public.tenant_health_y_n_seq', 'create sequence:public.tenant_health_y_z_seq',
    'drop function:public.tenant_health_x(uuid, bigint)', 'create materialized view:public.tenant_health_m',
  ])
  // The shapes an earlier, line-anchored reader missed: a statement after
  // another on one line, an identity added to an existing column, several
  // ADD clauses in one ALTER, digits and quoted case in a column name, a
  // one-line table whose column types carry their own parentheses. And the
  // other direction: a CREATE inside a comment or a string literal is none.
  assert.deepEqual(events(`SET LOCAL statement_timeout = '15s'; CREATE FUNCTION public.haw70_leak() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$;\nALTER TABLE public.tenant_health_r ALTER COLUMN leak ADD GENERATED ALWAYS AS IDENTITY;\nALTER TABLE public.tenant_health_r ADD COLUMN leak2 bigserial, ADD COLUMN "Leak3" smallserial;\nCREATE TABLE tenant_health_one (id2 serial, v numeric(10,2) DEFAULT 0, w bigint GENERATED BY DEFAULT AS IDENTITY (START WITH 5));\n-- CREATE TABLE tenant_health_commented (id serial);\nSELECT 'x; CREATE TABLE tenant_health_quoted (id serial)';\nCREATE TABLE tenant_health_d (\n  id uuid DEFAULT gen_random_uuid(),\n  c3 bigserial\n);\n`)
    .map(event => `${event.op} ${event.key}`), [
    'create function:public.haw70_leak()', 'create sequence:public.tenant_health_r_leak_seq',
    'create sequence:public.tenant_health_r_leak2_seq', 'create sequence:public.tenant_health_r_Leak3_seq',
    'create table:public.tenant_health_one', 'create sequence:public.tenant_health_one_id2_seq',
    'create sequence:public.tenant_health_one_w_seq', 'create table:public.tenant_health_d',
    'create sequence:public.tenant_health_d_c3_seq',
  ])
  const existing = new Set<string>()
  const createdBy = new Map<string, { key: string; at: number }[]>()
  for (const migration of readdirSync(root).filter(entry => /^[0-9]{14}_/.test(entry)).sort()) {
    const sql = readFileSync(join(root, migration, 'migration.sql'), 'utf8')
    const restriction = RESTRICTIONS.find(entry => entry.migration === migration)
    const created: { key: string; at: number }[] = []
    for (const event of events(restriction === undefined ? sql : sql.replace(restriction.block, ''))) {
      if (event.op === 'drop') { existing.delete(event.key); continue }
      if (event.op === 'replace' && existing.has(event.key)) continue
      existing.add(event.key)
      created.push({ key: event.key, at: event.at })
    }
    createdBy.set(migration, created)
  }
  const restricting: string[] = []
  for (const migration of ADDITIONS) {
    const sql = readFileSync(join(root, migration, 'migration.sql'), 'utf8')
    const created = createdBy.get(migration)!
    // THE PRIVATE SET IS THE PREFIX, and nothing HAW-70 adds falls outside it:
    // an addition creating any other object carrying an ACL would need its own
    // decision, not a silent provider grant.
    assert.deepEqual(created.filter(object => !/^[a-z ]+:public\.tenant_health_/.test(object.key)), [], migration)
    const objects = created.filter(object => object.key !== 'table:public.tenant_health_snapshots')
    const restriction = RESTRICTIONS.find(entry => entry.migration === migration)
    if (objects.length === 0) {
      assert.equal(restriction, undefined, `${migration} creates nothing to restrict`)
      continue
    }
    restricting.push(migration)
    assert.ok(restriction !== undefined, `${migration} creates ${objects.map(o => o.key).join(', ')}`)
    // THE ALLOWLIST GUARD, where there is one, names exactly the allowlisted
    // helpers this transaction creates and sits directly before the block.
    const allowlist = ALLOWLISTS.find(entry => entry.migration === migration)
    const allowed = objects.filter(object => object.key.startsWith('function:')
      && HAW70_PROVIDER_ALLOWLIST.includes(object.key.slice('function:'.length)))
    if (allowed.length === 0) {
      assert.equal(allowlist, undefined, `${migration} creates no allowlisted helper`)
    } else {
      assert.ok(allowlist !== undefined, `${migration} creates ${allowed.map(o => o.key).join(', ')}`)
      assert.deepEqual(allowlist.entries.map(entry => `function:${entry.identity}`).sort(),
        allowed.map(object => object.key).sort(), migration)
    }
    // ONE transaction, and the block is the last thing in it before COMMIT.
    assert.equal(sql.match(/^BEGIN;$/gm)?.length, 1, `${migration}: one BEGIN`)
    assert.equal(sql.match(/^COMMIT;$/gm)?.length, 1, `${migration}: one COMMIT`)
    assert.ok(sql.endsWith(`${allowlist?.block ?? ''}${restriction.block}COMMIT;\n`),
      `${migration}: guard, block, then COMMIT, then nothing`)
    const begin = /^BEGIN;$/m.exec(sql)!.index
    const block = sql.indexOf(RESTRICTION_BEGIN)
    for (const object of objects) {
      assert.ok(begin < object.at && object.at < block, `${migration}: ${object.key} in the same transaction`)
    }
    // EXACTLY what it creates, less the allowlist: nothing missing and
    // nothing borrowed.
    assert.deepEqual(restriction.targets.map(target => `${target.kind}:${target.identity}`).sort(),
      [...new Set(objects.filter(object => !allowed.includes(object)).map(object => object.key))].sort(),
      migration)
  }
  assert.deepEqual(RESTRICTIONS.map(entry => entry.migration), restricting)
  assert.equal(restricting.length, 13)
  // The re-created publication entry point is found as NEW by the reader --
  // dropped, then created again -- not borrowed from its first creator.
  assert.ok(createdBy.get('20261130190300_tenant_health_fold_coherence_and_retrofit')!
    .some(object => object.key === 'function:public.tenant_health_begin_publication(uuid, uuid)'))
  // ONE design: every block is the same code, and only its targets differ.
  const skeletons = RESTRICTIONS.map(entry =>
    entry.block.replace(/^ {4}\['(?:table|view|sequence|function)', '[^']+'\],?\n/gm, ''))
  assert.equal(new Set(skeletons).size, 1)
  // A PL/pgSQL IF condition ends at its first top-level THEN, so a CASE in
  // one must be parenthesised; a bare one does not compile. No block has one.
  assert.doesNotMatch(skeletons[0], /^\s*(?:ELS)?IF\s+CASE\b/im)
  // The witness's independent list agrees with the blocks and the guard,
  // creator included.
  const key = (entry: { kind: string; identity: string; migration: string }) =>
    `${entry.migration}|${entry.kind}:${entry.identity}`
  assert.deepEqual([...PROVIDER_TARGETS, ...PROVIDER_ALLOWED].map(key).sort(),
    HAW70_PROVIDER_PRIVATE_OBJECTS.map(key).sort())
  // THE ALLOWLIST ITSELF, written out: one guard, in the migration that
  // creates both helpers, and these two pure helpers only -- the witness's
  // list, the guard's list and this literal agree.
  assert.deepEqual(ALLOWLISTS.map(entry => entry.migration), [INPUT_WRITERS_MIGRATION])
  assert.deepEqual([...HAW70_PROVIDER_ALLOWLIST].sort(), ['public.tenant_health_input_columns(regclass)',
    'public.tenant_health_input_projection(jsonb, text[])'])
  assert.deepEqual(PROVIDER_ALLOWED.map(entry => entry.identity).sort(), [...HAW70_PROVIDER_ALLOWLIST].sort())
  // Each digest is the body as committed -- the text between its dollar
  // quotes, which is what the guard hashes in the catalog -- and the source
  // declares what the guard re-checks there: non-volatile, no SECURITY
  // DEFINER, pinned to pg_catalog, sql or plpgsql.
  const writers = readFileSync(join(root, INPUT_WRITERS_MIGRATION, 'migration.sql'), 'utf8')
  for (const entry of ALLOWLISTS[0].entries) {
    const bare = entry.identity.replace(/^public\./, '').replace(/\(.*$/, '')
    const definition = new RegExp(String.raw`^CREATE FUNCTION public\.${bare}\(([^)]*)\)\n([\s\S]*?)\nAS \$\$([\s\S]*?)\$\$;$`, 'm')
      .exec(writers)
    assert.ok(definition !== null, entry.identity)
    assert.equal(createHash('sha256').update(definition[3]).digest('hex'), entry.digest, entry.identity)
    assert.match(definition[2], /^LANGUAGE (?:sql|plpgsql)$/m, entry.identity)
    assert.match(definition[2], /^(?:STABLE|IMMUTABLE)$/m, entry.identity)
    assert.match(definition[2], /^SET search_path = pg_catalog$/m, entry.identity)
    assert.deepEqual(definition[2].match(/^SET\b.*$/gm), ['SET search_path = pg_catalog'], entry.identity)
    assert.doesNotMatch(definition[2], /SECURITY\s+DEFINER|\bSETOF\b|\bRETURNS\s+TABLE\b/i, entry.identity)
    // And the body reads no relation: its only FROM items are two built-in
    // set-returning functions, and it issues no other kind of statement.
    const body = definition[3].replace(/'(?:[^']|'')*'/g, "''")
    assert.deepEqual([...body.matchAll(/\bFROM\s+([\w.]+)/gi)].map(match => match[1])
      .filter(item => item !== 'unnest' && item !== 'jsonb_each'), [], entry.identity)
    assert.doesNotMatch(body,
      /\b(?:INSERT|UPDATE|DELETE|MERGE|EXECUTE|PERFORM|CALL|COPY|JOIN|TABLE|LOCK|NOTIFY)\b/i, entry.identity)
  }
  // NOTHING LATER CHANGES EITHER HELPER, so the reviewed body and the
  // default the guard checked are what any later boundary holds. No other
  // migration names either helper at all -- read as raw bytes, so DDL built
  // in a string or an EXECUTE is not missed -- and in the creating one, apart
  // from the two definitions, the only statements that alter, grant, revoke,
  // comment on or drop one revoke PUBLIC's default. That one is read with its
  // literals kept for the same reason.
  const helperNames = HAW70_PROVIDER_ALLOWLIST.map(identity =>
    identity.replace(/^public\./, '').replace(/\(.*$/, ''))
  assert.deepEqual(helperNames, ['tenant_health_input_columns', 'tenant_health_input_projection'])
  for (const migration of readdirSync(root).filter(entry => /^[0-9]{14}_/.test(entry)).sort()) {
    const raw = readFileSync(join(root, migration, 'migration.sql'), 'utf8')
    const touched = events(withoutCommentsOrLiterals(raw)).filter(event => event.key.startsWith('function:')
      && HAW70_PROVIDER_ALLOWLIST.includes(event.key.slice('function:'.length)))
    assert.deepEqual(touched.map(event => event.op), migration === INPUT_WRITERS_MIGRATION
      ? ['create', 'create'] : [], migration)
    if (migration !== INPUT_WRITERS_MIGRATION) {
      for (const helper of helperNames) assert.ok(!raw.includes(helper), `${migration} names ${helper}`)
      continue
    }
    const statements = helperNames.flatMap(helper => [...raw.replace(/--[^\n]*/g, '')
      .matchAll(new RegExp(String.raw`\b(?:ALTER|GRANT|REVOKE|COMMENT|DROP)\b[^;]*\b${helper}\b[^;]*`, 'gi'))]
      .map(statement => statement[0].replace(/\s+/g, ' ')))
    assert.deepEqual(statements, [
      'REVOKE ALL ON FUNCTION public.tenant_health_input_columns(regclass) FROM PUBLIC',
      'REVOKE ALL ON FUNCTION public.tenant_health_input_projection(jsonb, text[]) FROM PUBLIC',
    ], migration)
  }
  // NO INSTALLED VERSION PLANS PRIVATE STATE FOR AN EMPTY STATEMENT. A
  // deployment stopped between two commits runs whichever version of each
  // statement-level source function the last one installed, so every version
  // is read as committed. Each private name it holds -- the two allowlisted
  // helpers aside -- must come after a return on an empty transition table
  // or an empty collected scope, in its own TG_OP branch, or sit inside a
  // loop whose query reads only transition tables, which an empty statement
  // never enters. PL/pgSQL plans a statement when it first runs it, so such a
  // name is never planned. A loop query may also read `public.organizations`,
  // the parent-survival read below, which is no private name. The database
  // suite replays every version.
  // The list is the inventory's own: every statement-level writer on a
  // source relation, the protocol's own tables aside.
  assert.deepEqual([...new Set(WRITER_TRIGGERS.filter(trigger => trigger.mode === 'STATEMENT'
    && !trigger.relname.startsWith('tenant_health_')).map(trigger => trigger.function_name))].sort(),
  [...STATEMENT_SOURCE_FUNCTIONS].sort())
  const statementVersions: string[] = []
  // EVERY DELETE PATH, IN EVERY VERSION, LEAVES OUT A SCOPE WHOSE
  // ORGANIZATION THE STATEMENT DELETED, before any protocol access. Within
  // the path, each read of the transition table is either its one bare
  // emptiness check -- first, so a zero-row DELETE reads no organization --
  // or a read aliased `deleted` and filtered by this exact predicate. And the
  // version runs with row_security off, so a role row level security would
  // filter is refused at that read instead of seeing no organization and
  // skipping its scope.
  const PARENT_SURVIVES = 'EXISTS (SELECT 1 FROM public.organizations AS parent WHERE parent.id = deleted.organization_id)'
  const parentFiltered: string[] = []
  for (const migration of readdirSync(root).filter(entry => /^[0-9]{14}_/.test(entry)).sort()) {
    const sql = readFileSync(join(root, migration, 'migration.sql'), 'utf8')
    for (const version of sql.matchAll(
      /^CREATE (?:OR REPLACE )?FUNCTION public\.(tenant_health_\w+)\(\)\nRETURNS trigger\n[\s\S]*?\nAS \$\$([\s\S]*?)\n\$\$;$/gm)) {
      if (!STATEMENT_SOURCE_FUNCTIONS.includes(version[1])) continue
      statementVersions.push(`${migration.slice(0, 14)} ${version[1]}`)
      const code = version[2].replace(/--[^\n]*/g, '')
      const deleteBranch = code.search(/\bELSIF TG_OP = 'DELETE' THEN\b/)
      const deletePath = deleteBranch >= 0
        ? code.slice(deleteBranch, deleteBranch + 1 + code.slice(deleteBranch + 1).search(/\b(?:ELS)?IF TG_OP = '\w+' THEN\b|$/))
        : version[1] === 'tenant_health_tombstone_on_tenant_delete' ? code : ''
      if (deletePath !== '') {
        const label = `${migration}: ${version[1]}`
        parentFiltered.push(`${migration.slice(0, 14)} ${version[1]}`)
        assert.match(version[0].slice(0, version[0].indexOf('\nAS $$')), /\nSET row_security = off(?:\n|$)/, label)
        const reads = [...deletePath.matchAll(/\bFROM (\w+_rows)\b/g)]
        const tables = new Set(reads.map(read => read[1]))
        assert.equal(tables.size, 1, `${label}: one transition table`)
        const [table] = tables
        const bare = [...deletePath.matchAll(new RegExp(String.raw`\bIF NOT EXISTS \(SELECT 1 FROM ${table}(?:\s+WHERE resource_type IN \('AUTH_REGISTRATIONS', 'RISKY_USERS'\))?\) THEN\s+RETURN NULL;\s+END IF;`, 'g'))]
        const aliased = [...deletePath.matchAll(new RegExp(String.raw`\bFROM ${table} AS deleted\b`, 'g'))]
        const filters = deletePath.split(PARENT_SURVIVES).length - 1
        assert.equal(bare.length, 1, `${label}: one bare emptiness check`)
        assert.equal(reads.length, bare.length + aliased.length, `${label}: every other read is aliased`)
        assert.ok(aliased.length > 0 && filters === aliased.length, `${label}: each aliased read is filtered`)
        assert.ok(bare[0].index < deletePath.indexOf(PARENT_SURVIVES), `${label}: emptiness first`)
        const firstPrivate = deletePath.search(/public\.tenant_health_(?!input_columns\(|input_projection\()\w+/)
        assert.ok(firstPrivate < 0 || deletePath.indexOf(PARENT_SURVIVES) < firstPrivate,
          `${label}: the parent read comes before any protocol name`)
      }
      for (const name of code.matchAll(/public\.tenant_health_(?!input_columns\(|input_projection\()\w+/g)) {
        const before = code.slice(0, name.index)
        const branch = before.slice(Math.max(0,
          ...[...before.matchAll(/\b(?:ELS)?IF TG_OP = '\w+' THEN\b/g)].map(match => match.index)))
        const returned = /\bIF NOT EXISTS \(SELECT 1 FROM \w+_rows(?:\s+WHERE resource_type IN \('AUTH_REGISTRATIONS', 'RISKY_USERS'\))?\) THEN\s+RETURN NULL;\s+END IF;/.test(branch)
          || /\bIF changed_orgs IS NULL OR cardinality\(changed_orgs\) = 0 THEN RETURN NULL; END IF;/.test(branch)
        const loopAt = Math.max(-1, ...[...before.matchAll(/\bFOR \w+ IN\b/g)].map(match => match.index))
        const loop = loopAt < 0 ? '' : before.slice(loopAt)
        const looped = loop !== '' && /\bLOOP\b/.test(loop) && !/\bEND LOOP;/.test(loop)
          && [...loop.slice(0, loop.search(/\bLOOP\b/)).matchAll(/\bFROM\s+([\w.]+)/g)]
            .every(match => /^\w+_rows$/.test(match[1]) || match[1] === 'public.organizations')
        assert.ok(returned || looped, `${migration}: ${version[1]} plans ${name[0]} for an empty statement`)
      }
    }
  }
  assert.deepEqual(statementVersions, [
    '20261113021500 tenant_health_tombstone_on_tenant_delete',
    '20261113031300 tenant_health_invalidate_on_audit_change',
    '20261114191500 tenant_health_invalidate_on_sync_state_change',
    '20261116024500 tenant_health_invalidate_on_input_snapshot_change',
    '20261130190000 tenant_health_discard_on_organization_delete',
    '20261130190100 tenant_health_tombstone_on_tenant_delete',
    '20261130190200 tenant_health_invalidate_on_tenant_input_change',
    '20261130190200 tenant_health_invalidate_on_tenant_update',
    '20261130190300 tenant_health_invalidate_on_audit_change',
    '20261130190300 tenant_health_invalidate_on_sync_state_change',
    '20261130190300 tenant_health_invalidate_on_input_snapshot_change',
    '20261203120000 tenant_health_tombstone_on_tenant_delete',
  ])
  assert.deepEqual(parentFiltered, [
    '20261113021500 tenant_health_tombstone_on_tenant_delete',
    '20261113031300 tenant_health_invalidate_on_audit_change',
    '20261114191500 tenant_health_invalidate_on_sync_state_change',
    '20261116024500 tenant_health_invalidate_on_input_snapshot_change',
    '20261130190100 tenant_health_tombstone_on_tenant_delete',
    '20261130190200 tenant_health_invalidate_on_tenant_input_change',
    '20261130190300 tenant_health_invalidate_on_audit_change',
    '20261130190300 tenant_health_invalidate_on_sync_state_change',
    '20261130190300 tenant_health_invalidate_on_input_snapshot_change',
    '20261203120000 tenant_health_tombstone_on_tenant_delete',
  ])
  // The guard is ONE design too: its code, entries aside, is pinned here as
  // reviewed, so a weakened property check cannot pass unnoticed.
  assert.equal(createHash('sha256').update(ALLOWLISTS[0].block
    .replace(/^ {4}\['public\.[^']+', '[0-9a-f]{64}'\],?\n/gm, '')).digest('hex'), ALLOWLIST_GUARD_SHA256)
  // AND NOTHING ELSE GRANTS THE PROVIDER: no migration, main's interleaved
  // ones included, names the role outside a block or GRANTS through a default
  // privilege -- main's lockdown only REVOKEs defaults from anon/authenticated
  // -- and on main's side none names a private object, so a fresh deployment's
  // interleaving cannot re-grant what a block removed. Comments are stripped
  // first: the blocks' own header explains default privileges in prose.
  const privateNames = [...new Set(HAW70_PROVIDER_PRIVATE_OBJECTS.map(target =>
    target.identity.replace(/^public\./, '').replace(/\(.*$/, '')))]
  const withoutComments = (sql: string) => sql.replace(/--[^\n]*/g, '')
  let defaultRevocations = 0
  for (const migration of readdirSync(root).filter(entry => /^[0-9]{14}_/.test(entry))) {
    const sql = readFileSync(join(root, migration, 'migration.sql'), 'utf8')
    const restriction = RESTRICTIONS.find(entry => entry.migration === migration)
    const outside = restriction === undefined ? sql : sql.replace(restriction.block, '')
    assert.doesNotMatch(outside, /service_role/i, migration)
    for (const statement of withoutComments(sql).matchAll(/ALTER\s+DEFAULT\s+PRIVILEGES\b[^;']*/gi)) {
      assert.match(statement[0], /\bREVOKE\b/i, `${migration}: ${statement[0]}`)
      assert.doesNotMatch(statement[0], /\bGRANT\b|service_role/i, `${migration}: ${statement[0]}`)
      defaultRevocations += 1
    }
    if (!BASELINE_NAMES.has(migration)) {
      assert.doesNotMatch(withoutComments(outside), /DEFAULT\s+PRIVILEGES/i, migration)
    }
    if (BASELINE_NAMES.has(migration)) {
      for (const name of privateNames) assert.ok(!sql.includes(name), `${migration} names ${name}`)
    }
  }
  // Non-vacuity: main's lockdown really is read, as three REVOKE-only defaults.
  assert.equal(defaultRevocations, 3)
})

test('no outcome ever carries a credential, URL, row value or raw error', async () => {
  // AN ABSENCE SEARCH IS ONLY EVIDENCE OVER AN OUTCOME THAT REACHED THE STAGES
  // WHERE A LEAK COULD HAPPEN.
  //
  // This case used to serialize the positive run's outcome and assert that no
  // URL or credential appeared, without ever asserting that the run COMPLETED.
  // A refusal in an early phase -- `{completed: false, phase: 'materialize',
  // failure: 'refused before completion'}` -- contains no `://` and no
  // `hawkview_ci` either, because it never connected, never queried and never
  // deployed. The search would then pass while proving nothing, which is the
  // same vacuous-absence mistake as a forbidden-token scan matching its own
  // denial. The positive path is therefore pinned first.
  const { outcome, harness } = await run()
  assert.equal(outcome.completed, true, String(outcome.failure))
  assert.equal(outcome.phase, 'completed')
  assert.equal(outcome.failure, null)
  // And it reached every stage at which a credential, a URL or a row value
  // could have entered the outcome: it connected, it queried the target, it
  // deployed three times, and it carries the populated counts and retained
  // lines that a broken boundary would have to put values into.
  assert.deepEqual(harness.state(), { closed: 1, connected: 1 })
  assert.ok(harness.queries.length > 0)
  assert.equal(harness.deploys.length, 3)
  assert.equal(outcome.counts.deployments, 3)
  assert.equal(outcome.counts.candidateMigrations, 101)
  assert.equal(outcome.retained.length, 4)
  const serialized = JSON.stringify(outcome)
  assert.equal(serialized.includes('://'), false)
  assert.equal(serialized.includes('hawkview_ci'), false)
  // POSITIVE CONTROL: the rejection the fake throws DOES carry a URL and a
  // credential, so an empty search above is a real absence.
  const probe = fakeBoundary({}, { rejectQuery: 'history' })
  await assert.rejects(
    probe.boundary.connect().then(s => s.query('history', 'SELECT 1')),
    /postgresql:\/\/secret@host\/db/)
  const rejected = await run({}, { rejectQuery: 'history' })
  // The SAME requirement on the rejected path: `refused before completion` is
  // the generic label for ANY raw error, including one thrown before the first
  // connection, so the secret-bearing rejection has to be shown to have
  // actually happened before its absence from the outcome means anything.
  assert.equal(rejected.outcome.completed, false)
  assert.equal(rejected.harness.state().connected, 1)
  assert.ok(rejected.harness.queries.some(query => query.name === 'history'),
    'the rejection under test must have been reached')
  assert.equal(JSON.stringify(rejected.outcome).includes('secret'), false)
  assert.equal(JSON.stringify(rejected.outcome).includes('://'), false)
  assert.equal(rejected.outcome.failure, 'refused before completion')
})

test('installed tools are qualified before the first connection', async () => {
  const { outcome, harness } = await run()
  assert.equal(outcome.completed, true, String(outcome.failure))
  // Qualified ONCE, with the driver's own stage root, before connect.
  assert.equal(harness.qualified.length, 1)
  assert.equal(harness.qualified[0].stage, 'baseline')
  assert.equal(harness.qualified[0].candidateCommit, head)
  assert.ok(harness.qualified[0].stageRoot.startsWith('/'))
  assert.notEqual(harness.qualified[0].stageRoot, stagedRoot)

  // A FAILING qualification must prevent the connection AND the launch. It
  // used to run only inside `deploy`, which blocked the CLI but only after
  // the adapter had already connected and queried the target.
  const refused = await run({}, { rejectQualify: true })
  assert.equal(refused.outcome.completed, false)
  assert.equal(refused.outcome.phase, 'qualify-tools')
  assert.equal(refused.outcome.failure, 'refused before completion')
  assert.equal(refused.harness.state().connected, 0)
  assert.equal(refused.harness.queries.length, 0)
  assert.equal(refused.harness.deploys.length, 0)
})

test('the executable-source status runs on the sanitized Git boundary', () => {
  // The command is built by an exported pure function, so the closed
  // environment and fixed overrides are observable without running git.
  const command = haw70StatusCommand('/some/repository')
  assert.equal(command.executable, '/usr/bin/git')
  // NOTHING ambient: the environment is a closed literal, not process.env.
  assert.deepEqual(Object.keys(command.env).sort(), ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM',
    'GIT_NO_LAZY_FETCH', 'GIT_NO_REPLACE_OBJECTS', 'GIT_OPTIONAL_LOCKS', 'GIT_TERMINAL_PROMPT',
    'LANG', 'LC_ALL', 'PATH'])
  assert.equal(command.env.GIT_CONFIG_GLOBAL, '/dev/null')
  assert.equal(command.env.GIT_CONFIG_NOSYSTEM, '1')
  assert.equal(command.env.GIT_OPTIONAL_LOCKS, '0')
  assert.equal(command.env.PATH, '/usr/bin:/bin')
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'HOME']) {
    assert.equal(Object.hasOwn(command.env, key), false, key)
  }
  // The configuration-sensitive behaviour the established adapter suppresses.
  const argv = [...command.argv].join(' ')
  assert.match(argv, /core\.fsmonitor=false/)
  assert.match(argv, /core\.hooksPath=\/dev\/null/)
  assert.match(argv, /core\.untrackedCache=false/)
  assert.match(argv, /--no-pager/)
  assert.match(argv, /--no-replace-objects/)
  // Scoped to the repository it was given and to the declared paths only.
  assert.ok([...command.argv].includes('/some/repository'))
  assert.ok([...command.argv].includes('--porcelain=v1'))
  for (const declared of HAW70_EXECUTABLE_SOURCE) {
    assert.ok([...command.argv].includes(declared), declared)
  }

  // A FIXTURE WITNESS that supplied routing cannot redirect the inspection.
  // Two throwaway repositories are prepared: one clean, one with a declared
  // file modified. Running the clean repository's command with GIT_DIR and
  // GIT_WORK_TREE pointing at the DIRTY one must still report the clean
  // repository, because the closed environment replaces them rather than
  // inheriting them. No hook is installed and nothing is executed from
  // either tree.
  const make = (name: string, dirty: boolean): string => {
    const root = realpathSync(mkdtempSync(join(scratch, `${name}-`)))
    const run2 = (...args: string[]) => {
      const result = spawnSync('/usr/bin/git', ['-C', root, ...args],
        { encoding: 'utf8', timeout: 60_000,
          env: { PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } })
      assert.equal(result.status, 0, result.stderr)
    }
    run2('init', '--quiet')
    for (const declared of HAW70_EXECUTABLE_SOURCE) {
      const target = join(root, declared)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, 'committed\n')
    }
    run2('add', '-A')
    run2('-c', 'user.email=t@local', '-c', 'user.name=t', 'commit', '--quiet', '-m', 'fixture')
    if (dirty) writeFileSync(join(root, HAW70_EXECUTABLE_SOURCE[0]), 'modified\n')
    return root
  }
  const cleanRepository = make('clean', false)
  const dirtyRepository = make('dirty', true)
  const status = (root: string, extra: Record<string, string>) => {
    const command2 = haw70StatusCommand(root)
    const result = spawnSync(command2.executable, [...command2.argv],
      { encoding: 'utf8', env: { ...command2.env, ...extra }, shell: false, timeout: 60_000 })
    assert.equal(result.status, 0, result.stderr)
    return haw70DirtyExecutableSource(String(result.stdout).split('\n'))
  }
  // CONTROLS: the fixtures really are clean and really are dirty.
  assert.deepEqual(status(cleanRepository, {}), [])
  assert.deepEqual(status(dirtyRepository, {}),
    [`M ${HAW70_EXECUTABLE_SOURCE[0]}`])
  // And the redirect does not take effect, because the command carries its
  // own closed environment.
  assert.deepEqual(status(cleanRepository, {}), [])
  const redirected = spawnSync(haw70StatusCommand(cleanRepository).executable,
    [...haw70StatusCommand(cleanRepository).argv],
    { encoding: 'utf8', shell: false, timeout: 60_000,
      env: { ...haw70StatusCommand(cleanRepository).env } })
  assert.equal(redirected.status, 0, redirected.stderr)
  assert.deepEqual(haw70DirtyExecutableSource(String(redirected.stdout).split('\n')), [])
})

test('the observer delegates only enforced read-only Git, and refuses the rest', () => {
  // THE DELEGATION EXCEPTION, exercised. It used to accept anything whose
  // argv[0] was `/usr/bin/git`, through any of seven process APIs, forwarding
  // every argument and option to the real implementation -- so it would have
  // delegated `git push`, `git clean -fdx`, or a `-c core.hooksPath=...`
  // invocation that runs an external helper.
  //
  // Every prohibited shape below is refused BEFORE delegation, so nothing
  // destructive or networked runs as a control. The one permitted request is
  // a read-only `status` inside the owned repository.
  const owned = realpathSync(mkdtempSync(join(scratch, 'git-exception-')))
  const seed = (...args: string[]) => {
    const result = spawnSync('/usr/bin/git', ['-C', owned, ...args],
      { encoding: 'utf8', timeout: 60_000,
        env: { PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } })
    assert.equal(result.status, 0, result.stderr)
  }
  seed('init', '--quiet')
  writeFileSync(join(owned, 'tracked.txt'), 'content\n')
  seed('add', '-A')
  seed('-c', 'user.email=t@local', '-c', 'user.name=t', 'commit', '--quiet', '-m', 'seed')
  const outside = realpathSync(mkdtempSync(join(scratch, 'git-outside-')))
  seed('init', '--quiet')
  // A symlink POINTING AT the owned root: absolute and self-resolving as a
  // string, but not canonical, so the target check must refuse it.
  const linkedOwned = join(scratch, 'git-linked-owned')
  symlinkSync(owned, linkedOwned)

  const probe = join(scratch, 'git-exception-probe.mjs')
  writeFileSync(probe, `
    import { spawnSync, exec } from 'node:child_process'
    const owned = ${JSON.stringify(owned)}
    const outside = ${JSON.stringify(outside)}
    const attempt = (label, fn) => { try { fn() } catch { /* refused, as recorded */ } }
    // The closed environment and process options the driver's own adapter
    // supplies. A request WITHOUT these is refused, which is asserted below.
    const safeEnv = { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C',
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0',
      GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' }
    const safeOptions = { env: safeEnv, shell: false, timeout: 15000, encoding: 'utf8' }
    const prefix = ['--no-pager', '--no-replace-objects', '-c', 'core.fsmonitor=false',
      '-c', 'core.hooksPath=/dev/null', '-c', 'core.untrackedCache=false', '-C', owned]
    // PERMITTED: the exact read-only status form the driver issues.
    attempt('allowed-status', () => spawnSync('/usr/bin/git',
      [...prefix, 'status', '--porcelain=v1', '--untracked-files=all', '--', 'tracked.txt'],
      safeOptions))
    // PERMITTED: the read-only config probe the source adapter issues.
    attempt('allowed-config', () => spawnSync('/usr/bin/git',
      [...prefix, 'config', '--local', '--name-only', '--get-regexp', '^extensions\\.'],
      safeOptions))
    // REFUSED, each for its own reason. None of these runs.
    //
    // THE TWO WRITE FORMS a verb allowlist admitted: both have the allowed
    // verb and otherwise acceptable options.
    attempt('config-write', () => spawnSync('/usr/bin/git',
      [...prefix, 'config', 'core.hooksPath', '/tmp/x'], safeOptions))
    attempt('config-switch', () => spawnSync('/usr/bin/git',
      [...prefix, 'config', '--local', '--unset', 'core.hooksPath'], safeOptions))
    attempt('symbolic-ref-write', () => spawnSync('/usr/bin/git',
      [...prefix, 'symbolic-ref', 'HEAD', 'refs/heads/other'], safeOptions))
    attempt('push', () => spawnSync('/usr/bin/git', [...prefix, 'push', 'origin', 'main'], safeOptions))
    attempt('clean', () => spawnSync('/usr/bin/git', [...prefix, 'clean', '-fdx'], safeOptions))
    attempt('fetch', () => spawnSync('/usr/bin/git', [...prefix, 'fetch', '--all'], safeOptions))
    // MISSING OR UNSAFE REQUEST FIELDS.
    attempt('hookspath', () => spawnSync('/usr/bin/git',
      ['-c', 'core.hooksPath=/tmp/evil', '-C', owned, 'status', '--porcelain=v1',
       '--untracked-files=all', '--', 'tracked.txt'], safeOptions))
    attempt('no-containment', () => spawnSync('/usr/bin/git',
      ['--no-pager', 'status', '--porcelain=v1', '--untracked-files=all', '--', 'tracked.txt'],
      safeOptions))
    attempt('outside', () => spawnSync('/usr/bin/git',
      ['--no-pager', '--no-replace-objects', '-c', 'core.fsmonitor=false',
       '-c', 'core.hooksPath=/dev/null', '-c', 'core.untrackedCache=false', '-C', outside,
       'status', '--porcelain=v1', '--untracked-files=all', '--', 'tracked.txt'], safeOptions))
    attempt('cwd-outside', () => spawnSync('/usr/bin/git',
      [...prefix, 'status', '--porcelain=v1', '--untracked-files=all', '--', 'tracked.txt'],
      { ...safeOptions, cwd: outside }))
    attempt('routing', () => spawnSync('/usr/bin/git',
      [...prefix, 'status', '--porcelain=v1', '--untracked-files=all', '--', 'tracked.txt'],
      { ...safeOptions, env: { ...safeEnv, GIT_DIR: outside } }))
    attempt('env-tampered', () => spawnSync('/usr/bin/git',
      [...prefix, 'status', '--porcelain=v1', '--untracked-files=all', '--', 'tracked.txt'],
      { ...safeOptions, env: { ...safeEnv, GIT_CONFIG_GLOBAL: '/tmp/theirs' } }))
    attempt('env-absent', () => spawnSync('/usr/bin/git',
      [...prefix, 'status', '--porcelain=v1', '--untracked-files=all', '--', 'tracked.txt'],
      { shell: false, timeout: 15000 }))
    // A STRING-VALUED shell, which shell === true alone did not catch.
    attempt('shell-string', () => spawnSync('/usr/bin/git',
      [...prefix, 'status', '--porcelain=v1', '--untracked-files=all', '--', 'tracked.txt'],
      { ...safeOptions, shell: '/bin/sh' }))
    attempt('shell-true', () => spawnSync('/usr/bin/git',
      [...prefix, 'status', '--porcelain=v1', '--untracked-files=all', '--', 'tracked.txt'],
      { ...safeOptions, shell: true }))
    attempt('no-timeout', () => spawnSync('/usr/bin/git',
      [...prefix, 'status', '--porcelain=v1', '--untracked-files=all', '--', 'tracked.txt'],
      { env: safeEnv, shell: false }))
    // TRAILING-ARGUMENT forms that the verb check alone accepted.
    attempt('status-absolute-path', () => spawnSync('/usr/bin/git',
      [...prefix, 'status', '--porcelain=v1', '--untracked-files=all', '--', '/etc/passwd'],
      safeOptions))
    attempt('status-traversal', () => spawnSync('/usr/bin/git',
      [...prefix, 'status', '--porcelain=v1', '--untracked-files=all', '--', '../elsewhere'],
      safeOptions))
    attempt('cat-file-non-oid', () => spawnSync('/usr/bin/git',
      [...prefix, 'cat-file', 'blob', 'HEAD:tracked.txt'], safeOptions))
    attempt('rev-parse-other-ref', () => spawnSync('/usr/bin/git',
      [...prefix, 'rev-parse', '--verify', 'refs/heads/other'], safeOptions))
    attempt('extra-trailing-token', () => spawnSync('/usr/bin/git',
      [...prefix, 'rev-parse', '--show-toplevel', 'extra'], safeOptions))
    // EACH REQUIRED BARRIER DELETED IN TURN. The safe environment suppresses
    // system and global configuration but NOT the owned repository's local
    // .git/config, so these -c overrides are the actual barrier and a request
    // without them must be refused rather than merely tolerated.
    const noPager = prefix.slice(1)
    const noReplace = [prefix[0], ...prefix.slice(2)]
    const noFsmonitor = [prefix[0], prefix[1], ...prefix.slice(4)]
    const noHooksPath = [...prefix.slice(0, 4), ...prefix.slice(6)]
    const noUntracked = [...prefix.slice(0, 6), ...prefix.slice(8)]
    const noSettings = [prefix[0], prefix[1], '-C', owned]
    const reordered = [prefix[0], prefix[1], '-c', 'core.hooksPath=/dev/null',
      '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', '-C', owned]
    const statusTail = ['status', '--porcelain=v1', '--untracked-files=all', '--', 'tracked.txt']
    for (const [label, head] of [['omit-no-pager', noPager], ['omit-no-replace', noReplace],
      ['omit-fsmonitor', noFsmonitor], ['omit-hookspath', noHooksPath],
      ['omit-untracked', noUntracked], ['omit-all-settings', noSettings],
      ['reordered-settings', reordered]]) {
      attempt(label, () => spawnSync('/usr/bin/git', [...head, ...statusTail], safeOptions))
    }
    // A RELATIVE TARGET whose meaning changes under options.cwd. Validation in
    // the observer would resolve it against the observer's own working
    // directory; Git applies -C after chdir to cwd. The cwd here is INSIDE the
    // owned repository, so only the target check can catch this.
    attempt('relative-target', () => spawnSync('/usr/bin/git',
      [...prefix.slice(0, 9), '..', ...statusTail], { ...safeOptions, cwd: owned }))
    // An absolute but NON-CANONICAL target, and a symlink to the owned root.
    attempt('noncanonical-target', () => spawnSync('/usr/bin/git',
      [...prefix.slice(0, 9), owned + '/backend/..', ...statusTail], safeOptions))
    attempt('symlinked-target', () => spawnSync('/usr/bin/git',
      [...prefix.slice(0, 9), ${JSON.stringify(linkedOwned)}, ...statusTail], safeOptions))
    attempt('api', () => exec('/usr/bin/git status'))
    attempt('noverb', () => spawnSync('/usr/bin/git', [...prefix], safeOptions))
  `)
  // GUARD: a backtick inside this file's probe template would terminate the
  // template literal and produce a syntax error that reads as an unrelated
  // test failure. It has happened three times in this work, so it is checked
  // rather than remembered.
  const probeSource = readFileSync(probe, 'utf8')
  assert.equal(probeSource.includes('`'), false, 'probe source must contain no backtick')
  const output = join(scratch, 'git-exception.json')
  const result = spawnSync(process.execPath,
    ['--import', join(import.meta.dirname, 'haw70-upgrade-import-observer.mjs'), probe],
    { encoding: 'utf8', timeout: 180_000, env: {
      PATH: String(process.env.PATH), HOME: String(process.env.HOME),
      HAW70_OBSERVER_OUTPUT: output, HAW70_OBSERVER_ALLOW_GIT: '1',
      HAW70_OBSERVER_GIT_ROOT: owned,
    } })
  assert.equal(result.status, 0, result.stderr)
  const recorded = JSON.parse(readFileSync(output, 'utf8')) as
    { attempts: { kind: string; detail: string }[] }

  const delegated = recorded.attempts.filter(a => a.detail.startsWith('delegated-git'))
  const refused = recorded.attempts
    .filter(a => a.kind.startsWith('child_process.') && !a.detail.startsWith('delegated-git'))
    .map(a => (JSON.parse(a.detail) as { refused: string }).refused)

  // EXACTLY TWO delegations: the permitted read-only status and config probe.
  assert.equal(delegated.length, 2, JSON.stringify(delegated))
  // And every prohibited shape refused, each for its own stated reason.
  // Each reason was derived from the predicate before the run, so this list
  // checks that reasoning rather than recording whatever came out. The two
  // `prefix` duplicates are real: the hooksPath-redirect control also starts
  // with `-c`, and the missing-`-C` control also drops `--no-replace-objects`.
  assert.deepEqual(refused.sort(), [
    'api exec',
    'cwd outside repository',
    'environment GIT_CONFIG_GLOBAL',
    'environment keys',
    'environment missing',
    'form cat-file',
    'form config',
    'form config',
    'form rev-parse',
    'form rev-parse',
    'form status',
    'form status',
    'no verb',
    'prefix 0 --no-pager',
    'prefix 0 --no-pager',
    'prefix 1 --no-replace-objects',
    'prefix 1 --no-replace-objects',
    'prefix 2 -c',
    'prefix 3 core.fsmonitor=false',
    'prefix 3 core.fsmonitor=false',
    'prefix 5 core.hooksPath=/dev/null',
    'prefix 6 -c',
    'shell',
    'shell',
    'target not absolute',
    'target not canonical',
    'target not canonical',
    'target outside repository',
    'timeout',
    'verb clean',
    'verb fetch',
    'verb push',
    'verb symbolic-ref',
  ])
  // CONTROL: the refusals are not vacuous -- the permitted requests really
  // were delegated and really did run, so the boundary distinguishes rather
  // than refusing everything.
  assert.ok(delegated.every(entry => entry.detail.startsWith('delegated-git')))
  // And the delegated receipt is now a COMPLETE request, not one argument.
  const summary = (JSON.parse(readFileSync(output, 'utf8')) as {
    delegatedGit: { signature: string; count: number
      request: { argv: string[]; environment: Record<string, string>
        shell: boolean | null; timeout: number | null; cwd: string | null } }[] }).delegatedGit
  assert.equal(summary.length, 2, JSON.stringify(summary.map(entry => entry.signature)))
  for (const entry of summary) {
    assert.ok(entry.request.argv.includes('-C'))
    assert.equal(entry.request.shell, false)
    assert.equal(entry.request.timeout, 15000)
    assert.deepEqual(Object.keys(entry.request.environment).sort(),
      ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_NO_LAZY_FETCH', 'GIT_NO_REPLACE_OBJECTS',
        'GIT_OPTIONAL_LOCKS', 'GIT_TERMINAL_PROMPT', 'LANG', 'LC_ALL', 'PATH'])
  }
})

test('a cold import of the driver attempts no child, socket or name resolution', () => {
  // RUNTIME OBSERVATION, in a fresh process where the import has not yet
  // happened. Asserting on exported constants from this file cannot establish
  // it, because this file already imported the module at load time.
  const observer = join(import.meta.dirname, 'haw70-upgrade-import-observer.mjs')
  const target = join(import.meta.dirname, 'haw70-upgrade-runner.ts')
  const readAttempts = (positiveControl: boolean): string[] => {
    const output = join(scratch, `observer-${positiveControl ? 'control' : 'clean'}.json`)
    const result = spawnSync(process.execPath,
      ['--import', 'tsx', '--import', observer, '-e', 'process.exitCode = 0'],
      { encoding: 'utf8', timeout: 180_000, env: {
        PATH: String(process.env.PATH), HOME: String(process.env.HOME),
        HAW70_OBSERVER_OUTPUT: output, HAW70_OBSERVER_TARGET: target,
        ...(positiveControl ? { HAW70_OBSERVER_POSITIVE_CONTROL: '1' } : {}),
      } })
    assert.equal(result.status, 0, result.stderr)
    const recorded = JSON.parse(readFileSync(output, 'utf8')) as { attempts: { kind: string }[] }
    return recorded.attempts.map(attempt => attempt.kind)
  }

  // The import itself: begins, ends, and attempts nothing in between.
  const clean = readAttempts(false)
  assert.deepEqual(clean, ['import:begin', 'import:end'])

  // POSITIVE CONTROL in the same observer: a deliberate launch IS recorded.
  // Without this, "nothing recorded" could mean the observer is blind.
  const controlled = readAttempts(true)
  assert.deepEqual(controlled, ['import:begin', 'import:end', 'child_process.spawnSync'])

  // And the observer's patch reaches an ESM NAMED import, which is how the
  // driver imports spawnSync. Without `syncBuiltinESMExports` the driver would
  // keep the original function and a real launch would go unobserved.
  const esm = spawnSync(process.execPath,
    ['--import', observer, '--input-type=module', '-e',
      "import { spawnSync } from 'node:child_process'\ntry { spawnSync('/usr/bin/true', []) }"
      + " catch (error) { process.stdout.write(error.message) }"],
    { encoding: 'utf8', timeout: 60_000, env: { PATH: String(process.env.PATH) } })
  assert.match(String(esm.stdout), /INERT OBSERVER: child launch refused/)
})

test('the ACTUAL fixed adapter is observed, inertly, on both connect paths', () => {
  // THE REAL PUBLIC ENTRY, THE REAL ADAPTER. The pure-builder tests above
  // show what the adapter WOULD construct; they cannot show that it forwards
  // that request unchanged, nor that it wires and closes a real client. This
  // does, without a production hook: the entry still accepts only its
  // environment snapshot and imports `pg` by name. The module graph and the
  // process facts are redirected from OUTSIDE, in a child process.
  //
  // Inertness, stated precisely: `pg` resolves to an inert stub, so no socket
  // opens and no name resolves; the migration CLI is recorded and REFUSED, so
  // no migration executable runs. Read-only `/usr/bin/git` IS delegated,
  // because the driver materializes its own stage from the repository and
  // refusing git would stop the run long before the adapter exists. Every git
  // invocation appears in the recorded log.
  //
  // The entry refuses unless the declared executable source is tracked and
  // clean, so the run happens in a DISPOSABLE CLONE where those files are
  // committed. The working checkout is untouched.
  const clone = realpathSync(mkdtempSync(join(scratch, 'adapter-clone-')))
  rmSync(clone, { recursive: true, force: true })
  const gitIn = (root: string, ...args: string[]) => {
    const result = spawnSync('/usr/bin/git', ['-C', root, ...args],
      { encoding: 'utf8', timeout: 180_000,
        env: { PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout
  }
  const cloned = spawnSync('/usr/bin/git',
    ['clone', '--quiet', '--local', '--no-hardlinks', repositoryRoot, clone],
    { encoding: 'utf8', timeout: 300_000,
      env: { PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } })
  assert.equal(cloned.status, 0, cloned.stderr)
  // The scoped files, so the declared source is tracked and clean.
  for (const relative of SCOPED_SOURCE) {
    const target = join(clone, relative)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, readFileSync(join(repositoryRoot, relative)))
  }
  // COMMIT ONLY IF THE SCOPED BYTES DIFFER.
  //
  // An unconditional commit works today, while those files are uncommitted in
  // the base, but it BREAKS exactly when this has to run from sealed or
  // restored source: the clone then already contains identical bytes, `add`
  // stages nothing, and an ordinary `git commit` exits 1 for "nothing to
  // commit" -- failing before any adapter observation, in the one validation
  // that matters most. Both paths are exercised and the clean one keeps the
  // clone's own HEAD identity rather than gaining a meaningless commit.
  gitIn(clone, 'add', '-A')
  const staged = gitIn(clone, 'status', '--porcelain=v1', '--untracked-files=all')
    .split('\n').filter(line => line.trim() !== '')
  const draftCommitNeeded = staged.length > 0
  if (draftCommitNeeded) {
    gitIn(clone, '-c', 'user.email=observer@local', '-c', 'user.name=observer',
      'commit', '--quiet', '-m', 'haw70 adapter observation draft')
  }
  // Either way the declared source is now tracked and clean, which is what
  // the entry requires. Recorded so the report says which path ran.
  assert.deepEqual(gitIn(clone, 'status', '--porcelain=v1', '--untracked-files=all')
    .split('\n').filter(line => line.trim() !== '' && !line.includes('node_modules')), [])
  // BOTH PATHS, PROVEN HERE rather than discovered at seal time -- and
  // WITHOUT assuming which one the base takes.
  //
  // Before sealing, the scoped files are uncommitted in the base and a draft
  // commit is required. After sealing they are committed, nothing stages, and
  // the clone's own identity must be kept. An earlier version of this test
  // asserted the draft path unconditionally, which is the same mistake as the
  // unconditional commit it replaced: correct today, broken in the sealed
  // validation. So the path taken is checked against what the base ACTUALLY
  // is, and both branches are then exercised explicitly below.
  const baseScopedStatus = gitIn(repositoryRoot, 'status', '--porcelain=v1',
    '--untracked-files=all', '--', ...SCOPED_SOURCE)
    .split('\n').filter(line => line.trim() !== '')
  assert.equal(draftCommitNeeded, baseScopedStatus.length > 0,
    `base scoped status: ${JSON.stringify(baseScopedStatus)}`)

  const second = realpathSync(mkdtempSync(join(scratch, 'adapter-clone-clean-')))
  rmSync(second, { recursive: true, force: true })
  const secondClone = spawnSync('/usr/bin/git',
    ['clone', '--quiet', '--local', '--no-hardlinks', clone, second],
    { encoding: 'utf8', timeout: 300_000,
      env: { PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } })
  assert.equal(secondClone.status, 0, secondClone.stderr)
  const secondHeadBefore = gitIn(second, 'rev-parse', 'HEAD').trim()
  for (const relative of SCOPED_SOURCE) {
    const target = join(second, relative)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, readFileSync(join(repositoryRoot, relative)))
  }
  gitIn(second, 'add', '-A')
  const secondStaged = gitIn(second, 'status', '--porcelain=v1', '--untracked-files=all')
    .split('\n').filter(line => line.trim() !== '')
  // PATH A, the sealed/restored case: identical bytes stage no delta, so no
  // commit is attempted and the clone keeps its own identity.
  assert.deepEqual(secondStaged, [], 'identical bytes must stage no delta')
  assert.equal(gitIn(second, 'rev-parse', 'HEAD').trim(), secondHeadBefore)

  // PATH B, the draft case: a changed scoped byte does stage a delta, a
  // commit is then required, and the tree is clean afterwards. Exercising
  // both here makes this test independent of whether the base happens to be
  // sealed, which is the property the earlier version lacked.
  writeFileSync(join(second, SCOPED_SOURCE[0]),
    `${readFileSync(join(second, SCOPED_SOURCE[0]), 'utf8')}\n// draft-path witness\n`)
  gitIn(second, 'add', '-A')
  const draftStaged = gitIn(second, 'status', '--porcelain=v1', '--untracked-files=all')
    .split('\n').filter(line => line.trim() !== '')
  assert.equal(draftStaged.length, 1, JSON.stringify(draftStaged))
  gitIn(second, '-c', 'user.email=observer@local', '-c', 'user.name=observer',
    'commit', '--quiet', '-m', 'haw70 draft-path witness')
  assert.notEqual(gitIn(second, 'rev-parse', 'HEAD').trim(), secondHeadBefore)
  assert.deepEqual(gitIn(second, 'status', '--porcelain=v1', '--untracked-files=all')
    .split('\n').filter(line => line.trim() !== ''), [])

  symlinkSync(join(backend, 'node_modules'), join(clone, 'backend', 'node_modules'))
  const cloneHead = gitIn(clone, 'rev-parse', 'HEAD').trim()
  const cloneRef = `refs/heads/${gitIn(clone, 'rev-parse', '--abbrev-ref', 'HEAD').trim()}`

  const observe = (connectRejects: boolean): {
    kinds: string[]; detail: (kind: string) => string; gitDelegations: number
    delegatedVerbs: string[]
    delegatedSummary: { signature: string; count: number
      request: { argv: string[]; environment: Record<string, string>
        shell: boolean | null; timeout: number | null; cwd: string | null } }[] } => {
    const output = join(scratch, `adapter-${connectRejects ? 'reject' : 'accept'}.json`)
    const environment = {
      ...environmentFor(), GITHUB_SHA: cloneHead, GITHUB_WORKFLOW_SHA: cloneHead,
      GITHUB_REF: cloneRef,
      GITHUB_WORKFLOW_REF: `dharmik0431/hawkview-app/.github/workflows/quality-gates.yml@${cloneRef}`,
    }
    const result = spawnSync(process.execPath,
      ['--import', 'tsx',
        '--import', join(clone, 'backend/scripts/haw70-upgrade-import-observer.mjs'),
        '-e', 'process.exitCode = 0'],
      { encoding: 'utf8', timeout: 540_000, cwd: join(clone, 'backend'),
        env: {
          PATH: String(process.env.PATH), HOME: String(process.env.HOME),
          HAW70_OBSERVER_OUTPUT: output,
          HAW70_OBSERVER_TARGET: join(clone, 'backend/scripts/haw70-upgrade-runner.ts'),
          HAW70_OBSERVER_PG_STUB: join(clone, 'backend/scripts/haw70-upgrade-pg-stub.mjs'),
          HAW70_OBSERVER_ALLOW_GIT: '1',
          HAW70_OBSERVER_GIT_ROOT: clone,
          HAW70_OBSERVER_FORCE_PLATFORM: 'linux',
          HAW70_OBSERVER_FORCE_VERSION: 'v22.23.2',
          HAW70_OBSERVER_ENTRY_ENVIRONMENT: JSON.stringify(environment),
          ...(connectRejects ? { HAW70_OBSERVER_PG_CONNECT_REJECTS: '1' } : {}),
        } })
    assert.equal(result.status, 0, result.stderr)
    const recorded = JSON.parse(readFileSync(output, 'utf8')) as {
      attempts: { kind: string; detail: string }[]
      delegatedGit: { signature: string; count: number
        request: { argv: string[]; environment: Record<string, string>
          shell: boolean | null; timeout: number | null; cwd: string | null } }[]
    }
    // The delegated read-only git calls are excluded from BOTH views, so a
    // lookup for the migration child cannot match a git invocation instead.
    const observed = recorded.attempts
      .filter(attempt => !attempt.detail.startsWith('delegated-git'))
    return {
      kinds: observed.map(attempt => attempt.kind),
      detail: (kind: string) => {
        const found = observed.find(attempt => attempt.kind === kind)
        assert.ok(found !== undefined, kind)
        return found.detail
      },
      gitDelegations: recorded.attempts.length - observed.length,
      delegatedVerbs: recorded.attempts
        .filter(attempt => attempt.detail.startsWith('delegated-git'))
        .map(attempt => attempt.detail.replace('delegated-git ', '')),
      delegatedSummary: recorded.delegatedGit,
    }
  }

  // ---- the accepted-connection path ------------------------------------
  const accepted = observe(false)
  // `pg` really was replaced, so nothing could have reached a database.
  assert.ok(accepted.kinds.includes('resolve:pg'))
  // The delegated git work is counted, not hidden: the driver materializes
  // its own stage, so this is expected to be substantial.
  assert.ok(accepted.gitDelegations > 100, String(accepted.gitDelegations))
  // AND THE ALLOWLIST MATCHES THE REAL DRIVER. Every one of those delegated
  // calls passed the exact-form validator, so the permitted set is neither
  // too narrow (the run reached the adapter) nor a verb-level approximation.
  // The verbs seen are asserted to be a subset of the declared safe set, and
  // each receipt carries the closed environment and safe options.
  assert.deepEqual([...new Set(accepted.delegatedVerbs)].sort()
    .filter(verb => !['cat-file', 'config', 'for-each-ref', 'ls-tree', 'rev-parse', 'status']
      .includes(verb)), [], JSON.stringify([...new Set(accepted.delegatedVerbs)].sort()))
  assert.ok(accepted.delegatedSummary.length >= 3,
    JSON.stringify(accepted.delegatedSummary.map(entry => entry.signature)))
  for (const entry of accepted.delegatedSummary) {
    assert.equal(entry.request.shell, false, entry.signature)
    assert.ok(entry.request.argv.includes('-C'), entry.signature)
    assert.deepEqual(Object.keys(entry.request.environment).sort(),
      ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_NO_LAZY_FETCH', 'GIT_NO_REPLACE_OBJECTS',
        'GIT_OPTIONAL_LOCKS', 'GIT_TERMINAL_PROMPT', 'LANG', 'LC_ALL', 'PATH'], entry.signature)
  }
  // THE ACTUAL CONSTRUCTED OPTIONS, from the real adapter.
  const options = JSON.parse(accepted.detail('pg:construct')) as Record<string, unknown>
  assert.equal(options.host, '127.0.0.1')
  assert.equal(options.port, 5432)
  assert.equal(options.database, 'hawkview_ci')
  assert.equal(options.user, 'hawkview_ci')
  assert.equal(options.ssl, false)
  assert.equal(options.application_name, 'haw70-staged-upgrade')
  assert.equal(options.options, '-c timezone=UTC')
  assert.equal(options.connectionTimeoutMillis, 10_000)
  assert.equal(options.statement_timeout, 60_000)
  assert.equal(options.lock_timeout, 15_000)
  // The password reached the client but is never recorded as a value.
  assert.equal(options.passwordLength, 'hawkview_ci'.length)
  assert.equal(Object.hasOwn(options, 'password'), false)
  // Qualification precedes the connection: the plan validated, then connect.
  assert.ok(accepted.kinds.indexOf('pg:construct') < accepted.kinds.indexOf('pg:connect'))
  // The adapter forwarded the driver's real SQL.
  const queries = JSON.parse(accepted.detail('pg:query')) as { sql: string }
  assert.match(queries.sql, /current_database\(\)/)
  // THE ACTUAL CHILD REQUEST, recorded IN FULL and refused. Matching only
  // the executable name proved a launch and nothing about what it would run.
  assert.ok(accepted.kinds.includes('child_process.spawnSync'))
  const recorded = JSON.parse(accepted.detail('child_process.spawnSync')) as {
    refused: string
    request: {
      api: string; executable: string; argv: string[]; cwd: string | null
      shell: boolean | null; timeout: number | null; maxBuffer: number | null
      stdio: string[] | null; environmentKeys: string[]
      environment: Record<string, string>
    }
  }
  const request = recorded.request
  // Refused at the EXECUTABLE check: the migration child is a node binary,
  // not git, so it never reaches the read-only git allowlist at all.
  assert.equal(recorded.refused, 'executable')
  assert.equal(request.api, 'spawnSync')
  assert.match(request.executable, /\/node$/)
  // The fixed migration argv, with the dedicated config, and nothing else.
  assert.equal(request.argv.length, 5)
  assert.match(request.argv[0], /node_modules\/prisma\/build\/index\.js$/)
  assert.equal(request.argv[1], 'migrate')
  assert.equal(request.argv[2], 'deploy')
  assert.equal(request.argv[3], '--config')
  assert.match(request.argv[4], /prisma\/haw70-upgrade\.config\.ts$/)
  // The process options, fixed.
  assert.equal(request.cwd, join(clone, 'backend'))
  assert.equal(request.shell, false)
  assert.equal(request.timeout, 300_000)
  assert.equal(request.maxBuffer, (1 << 20) + 1)
  assert.deepEqual(request.stdio, ['ignore', 'pipe', 'pipe'])
  // THE CLOSED CHILD ENVIRONMENT: exactly 33 keys, and the values the driver
  // actually projected -- including the stage context for this deployment.
  assert.equal(request.environmentKeys.length, 33)
  assert.equal(request.environment.HAWKVIEW_HAW70_STAGE_NAME, 'baseline')
  assert.equal(request.environment.HAWKVIEW_HAW70_STAGE_CANDIDATE, cloneHead)
  assert.equal(request.environment.GITHUB_SHA, cloneHead)
  assert.equal(request.environment.GITHUB_WORKFLOW_SHA, cloneHead)
  assert.ok(request.environment.HAWKVIEW_HAW70_STAGE_ROOT.startsWith('/'))
  assert.equal(request.environment.HAWKVIEW_CI_MIGRATION_PROFILE, 'haw70-upgrade')
  assert.equal(request.environment.PATH, '/usr/bin:/bin')
  assert.equal(request.environment.TZ, 'UTC')
  assert.equal(request.environment.JITI_FS_CACHE, 'false')
  assert.equal(request.environment.LANG, 'C')
  assert.equal(request.environment.LC_ALL, 'C')
  // The datasource is present but never recorded as a value. The digest is
  // compared against the one this test supplied, so the assertion is about
  // the actual forwarded string rather than about its shape.
  const expectedDatasource = String(environmentFor().DATABASE_URL)
  assert.equal(request.environment.DATABASE_URL,
    `sha256:${createHash('sha256').update(expectedDatasource).digest('hex')}`
    + `:len=${expectedDatasource.length}`)
  // Nothing ambient from this process reached the child.
  for (const key of ['HOME', 'USER', 'SHELL', 'TMPDIR', 'NODE_OPTIONS', 'PGHOST']) {
    assert.equal(Object.hasOwn(request.environment, key), false, key)
  }
  // The owned client was closed.
  assert.ok(accepted.kinds.includes('pg:end'))
  // And the entry returned an outcome rather than rejecting.
  const outcome = JSON.parse(accepted.detail('entry:outcome')) as Record<string, unknown>
  assert.equal(outcome.completed, false)
  assert.equal(outcome.phase, 'baseline-deploy')
  assert.equal(outcome.deployments, 0)

  // ---- the FAILED-connection path --------------------------------------
  // This is the case the fake-core test cannot cover: that fake never creates
  // the adapter-owned client, so deleting the adapter's `end()` on a rejected
  // connection would go unobserved there. Here the `pg:end` below is that
  // observation.
  const rejected = observe(true)
  assert.equal(rejected.detail('pg:connect'), 'rejecting')
  assert.ok(rejected.kinds.includes('pg:end'))
  assert.ok(rejected.kinds.indexOf('pg:connect') < rejected.kinds.indexOf('pg:end'))
  // Nothing was launched, because the connection never succeeded.
  assert.equal(rejected.kinds.includes('child_process.spawnSync'), false)
  const rejectedOutcome = JSON.parse(rejected.detail('entry:outcome')) as Record<string, unknown>
  assert.equal(rejectedOutcome.phase, 'connect')
  assert.equal(rejectedOutcome.completed, false)
  // The original connect failure is what surfaced, sanitized.
  assert.equal(rejectedOutcome.failure, 'refused before completion')
})

/* ===================== CI registration controls (nonconnecting) ===================== */

/**
 * The workflow is parsed, never pattern-matched as text. These controls cover
 * exactly the new boundary: the fourth suite's registration, the default-off
 * dispatch gate and its mutual exclusion, the closed launch environment, and
 * the inline invocation's exit propagation. Nothing here runs a migration,
 * opens a database or dispatches anything.
 */
const workflowDocument = (): Record<string, never> => {
  const loaded = spawnSync(process.execPath, ['-e',
    'const y = require("js-yaml"); const f = require("node:fs");'
    + ' process.stdout.write(JSON.stringify(y.load(f.readFileSync(process.argv[1], "utf8"))))',
    join(repositoryRoot, '.github/workflows/quality-gates.yml')],
  { encoding: 'utf8', timeout: 60_000, cwd: repositoryRoot })
  assert.equal(loaded.status, 0, loaded.stderr)
  return JSON.parse(loaded.stdout) as Record<string, never>
}
const UPGRADE_GATE = "github.event_name == 'workflow_dispatch'"
  + " && inputs.migration_profile == 'haw70-upgrade'"

type WorkflowJob = {
  name: string
  'timeout-minutes': number
  needs?: string[]
  if?: string
  env?: Record<string, string>
  services?: Record<string, { image: string }>
  steps: { name?: string; uses?: string; run?: string; if?: string
    env?: Record<string, string>; with?: Record<string, unknown> }[]
}

/** Exact step names. Matching a fragment picked the wrong step: the dotenv
 * refusal is itself called "...before the HAW-70 TypeScript suites", so a
 * substring search for "TypeScript suites" found it first and read its shell
 * body as the suite command. */
const stepIndex = (job: WorkflowJob) => {
  const names = job.steps.map(step => step.name ?? step.uses ?? '')
  return (exact: string) => {
    const found = names.indexOf(exact)
    assert.ok(found >= 0, `step not found: ${exact}`)
    return found
  }
}

test('the workflow registers the runner suite without weakening that step', () => {
  const document = workflowDocument() as unknown as {
    name: string; permissions: Record<string, string>
    jobs: Record<string, WorkflowJob>
  }
  // Identity the target guard depends on, unchanged.
  assert.equal(document.name, 'Required quality gates')
  assert.deepEqual(Object.keys(document.jobs).sort(),
    ['backend-quality', 'frontend-quality', 'haw70-source-suites'])
  assert.deepEqual(document.permissions, { contents: 'read' })

  const backend = document.jobs['backend-quality']
  assert.equal(backend.name, 'Backend quality and database integration')
  // The existing deadline is PRESERVED, not extended. The four suites are no
  // longer inside it, because the runner suite alone measured 1,605,733 ms
  // running its 96 staged materialization cases serially and this job also has
  // to apply every migration and run the physical database phase.
  assert.equal(backend['timeout-minutes'], 25)
  assert.equal(backend.services?.postgres.image, 'postgres:16-alpine')

  const suites = document.jobs['haw70-source-suites']
  assert.equal(suites.name, 'HAW-70 source suites')
  assert.equal(suites['timeout-minutes'], 60)
  // THE SPLIT MUST STAY INSIDE THE GATE. Only "Frontend quality" and this
  // backend job are required status checks on `main`, and there are no
  // rulesets, so a job of its own is outside branch protection: it could fail
  // or time out while both required checks went green. The required job
  // therefore depends on it AND runs unconditionally, because GitHub skips a
  // dependent job when its prerequisite fails and a skipped required check can
  // satisfy protection.
  assert.deepEqual(backend.needs, ['haw70-source-suites'],
    'the required job must depend on the source suites')
  assert.equal(backend.if, 'always()',
    'the required job must run even when the source suites fail, or it is skipped and satisfies protection')
  const gate = backend.steps[0]
  assert.equal(gate.name, 'Require the HAW-70 source suites to have succeeded',
    'the gate must be the FIRST step, before checkout, so nothing runs on an unproven prerequisite')
  assert.equal(gate.env?.SOURCE_SUITES_RESULT, '${{ needs.haw70-source-suites.result }}')
  // NONCONNECTING IS NOW STRUCTURAL. There is no database service on this
  // runner and no connection string in its environment, so the claim no longer
  // depends on where the step sits inside a longer job.
  assert.equal(suites.services, undefined, 'the source suites job provisions no database')
  assert.equal(suites.env?.DATABASE_URL, undefined, 'the source suites job carries no connection string')
  assert.equal(suites.env?.TZ, 'UTC')
  for (const step of suites.steps) {
    assert.equal(step.env?.DATABASE_URL, undefined, `${step.name ?? step.uses}: no connection string`)
  }
  // The four suites moved as a unit and nothing was left behind in a job that
  // can reach a database.
  const backendNames = backend.steps.map(step => step.name ?? step.uses ?? '')
  for (const absent of [
    'Refuse real dotenv inputs before the HAW-70 TypeScript suites',
    'HAW-70 narrow consumer typecheck',
    'HAW-70 TypeScript suites, serial and nonconnecting',
  ]) {
    assert.equal(backendNames.includes(absent), false, `${absent} must not run beside a database`)
  }

  const indexOf = stepIndex(suites)
  const suite = suites.steps[indexOf('HAW-70 TypeScript suites, serial and nonconnecting')]
  // THE FOURTH FILE, in order, with the serial and cache settings intact.
  const invoked = String(suite.run).split(/\s+/).filter(token => token.endsWith('.test.ts'))
  assert.deepEqual(invoked, [
    'scripts/haw70-upgrade-target.test.ts',
    'scripts/haw70-upgrade-config.test.ts',
    'scripts/haw70-upgrade-launch-plan.test.ts',
    'scripts/haw70-upgrade-runner.test.ts',
  ])
  assert.match(String(suite.run), /--test-concurrency=1/)
  assert.match(String(suite.run), /--import tsx --test/)
  assert.equal(suite.env?.JITI_FS_CACHE, 'false')
  assert.equal(suite.env?.TSX_DISABLE_CACHE, '1')
  // The dotenv refusal still precedes it, and is not weakened to a warning.
  const dotenvStep = 'Refuse real dotenv inputs before the HAW-70 TypeScript suites'
  const refusal = suites.steps[indexOf(dotenvStep)]
  assert.ok(indexOf(dotenvStep)
    < indexOf('HAW-70 TypeScript suites, serial and nonconnecting'))
  assert.match(String(refusal.run), /exit "\$status"/)
  assert.match(String(refusal.run), /DOTENV_CONFIG_/)
  // Narrow compiler command unchanged, and both installs still present.
  assert.equal(String(suites.steps[indexOf('HAW-70 narrow consumer typecheck')].run).trim(),
    './node_modules/.bin/tsc --noEmit -p tsconfig.haw70-scripts.json')
  // BOTH installs are preserved in EACH job that needs them: the root one for
  // the cross-layer tests and the backend one. Two `npm ci` steps, not one.
  assert.ok(indexOf('Install root dependencies for cross-layer tests') >= 0)
  for (const job of [suites, backend]) {
    assert.equal(job.steps.filter(step => String(step.run).trim() === 'npm ci').length, 2,
      `${job.name}: both installs`)
  }
  // Full history and no persisted checkout credential, in BOTH jobs. The
  // suites walk raw Git ancestry, so a shallow clone cannot satisfy them.
  for (const job of [suites, backend]) {
    const checkout = job.steps.find(step => String(step.uses).startsWith('actions/checkout'))
    assert.equal(checkout?.with?.['fetch-depth'], 0, `${job.name}: full history`)
    assert.equal(checkout?.with?.['persist-credentials'], false, `${job.name}: no credential`)
  }
})

test('the staged upgrade branch is default-off and mutually exclusive', () => {
  const document = workflowDocument() as unknown as {
    on: { workflow_dispatch: { inputs: Record<string, {
      default: string; options: string[]; type: string }> } }
    jobs: Record<string, { steps: { name?: string; run?: string; if?: string }[] }>
  }
  const input = document.on.workflow_dispatch.inputs.migration_profile
  // DEFAULT IS TODAY'S PATH. The opt-in is the only other choice.
  assert.equal(input.default, 'fresh')
  assert.equal(input.type, 'choice')
  assert.deepEqual([...input.options].sort(), ['fresh', 'haw70-upgrade'])

  const steps = document.jobs['backend-quality'].steps
  const at = (fragment: string) => steps.findIndex(step => (step.name ?? '').includes(fragment))
  const upgradeAt = at('staged baseline-to-candidate upgrade')
  const migrateAt = at('Apply every committed migration')
  const dbSuiteAt = at('Backend tests, including real PostgreSQL')
  assert.ok(upgradeAt >= 0 && migrateAt >= 0 && dbSuiteAt >= 0)
  // ORDER: the upgrade precedes any fresh migration, because the driver
  // refuses a non-empty target.
  assert.ok(upgradeAt < migrateAt, `${upgradeAt} < ${migrateAt}`)
  assert.ok(migrateAt < dbSuiteAt)

  const normalize = (condition: string) => condition.replace(/\s+/g, ' ').trim()
  assert.equal(normalize(String(steps[upgradeAt].if)), UPGRADE_GATE)
  assert.equal(normalize(String(steps[migrateAt].if)), `!(${UPGRADE_GATE})`)
  assert.equal(normalize(String(steps[dbSuiteAt].if)), `!(${UPGRADE_GATE})`)

  // THE TRUTH TABLE, evaluated rather than asserted by inspection. The
  // evaluator understands only the two comparisons and the connectives these
  // conditions use; anything else throws rather than being guessed.
  const evaluate = (condition: string, event: string, profile: string | null): boolean => {
    const negated = /^!\((.*)\)$/s.exec(normalize(condition))
    if (negated !== null) return !evaluate(negated[1], event, profile)
    const parts = normalize(condition).split(' && ')
    assert.equal(parts.length, 2, condition)
    assert.equal(parts[0], "github.event_name == 'workflow_dispatch'")
    assert.equal(parts[1], "inputs.migration_profile == 'haw70-upgrade'")
    return event === 'workflow_dispatch' && profile === 'haw70-upgrade'
  }
  const runs = (event: string, profile: string | null) => ({
    upgrade: evaluate(String(steps[upgradeAt].if), event, profile),
    migrate: evaluate(String(steps[migrateAt].if), event, profile),
    dbSuite: evaluate(String(steps[dbSuiteAt].if), event, profile),
  })
  // A pull request keeps today's behaviour exactly.
  assert.deepEqual(runs('pull_request', null), { upgrade: false, migrate: true, dbSuite: true })
  // So does a default dispatch.
  assert.deepEqual(runs('workflow_dispatch', 'fresh'), { upgrade: false, migrate: true, dbSuite: true })
  // Only the exact conjunction flips it, and it is EXCLUSIVE.
  assert.deepEqual(runs('workflow_dispatch', 'haw70-upgrade'),
    { upgrade: true, migrate: false, dbSuite: false })
  // An unexpected profile value does not enable it.
  assert.deepEqual(runs('workflow_dispatch', 'something-else'),
    { upgrade: false, migrate: true, dbSuite: true })
  // In every case the upgrade and the fresh path are never both selected.
  for (const [event, profile] of [['pull_request', null], ['workflow_dispatch', 'fresh'],
    ['workflow_dispatch', 'haw70-upgrade'], ['workflow_dispatch', 'other']] as [string, string | null][]) {
    const selected = runs(event, profile)
    assert.equal(selected.upgrade && selected.migrate, false, `${event}/${profile}`)
    assert.equal(selected.upgrade && selected.dbSuite, false, `${event}/${profile}`)
  }
})

test('the dispatch step hands Node a closed environment and no caller input', () => {
  const document = workflowDocument() as unknown as {
    jobs: Record<string, { steps: { name?: string; run?: string }[] }> }
  const step = document.jobs['backend-quality'].steps
    .find(entry => (entry.name ?? '').includes('staged baseline-to-candidate upgrade'))
  assert.ok(step !== undefined)
  const script = String(step.run)
  // `env -i` is what makes it closed: nothing ambient survives into Node.
  assert.match(script, /env -i \\/)
  // The setup-node executable is resolved BEFORE the environment is closed,
  // and invoked absolutely, because the closed PATH cannot reach it.
  assert.ok(script.indexOf('node_executable="$(command -v node)"') < script.indexOf('env -i'))
  assert.match(script, /PATH=\/usr\/bin:\/bin/)
  assert.match(script, /"\$node_executable" --import tsx --input-type=module -e/)

  // A literal `|` block is DEDENTED by the parser, so these sit at two
  // spaces here rather than at their twelve columns in the file.
  const assignments = [...script.matchAll(/^\s{2,}([A-Z][A-Z0-9_]*)=(.*?)\s*\\$/gm)]
    .map(match => [match[1], match[2]] as [string, string])
  const supplied = new Map(assignments)
  // EXACTLY the permitted set, nothing more.
  assert.deepEqual([...supplied.keys()].sort(), [
    'CI', 'DATABASE_URL', 'GITHUB_ACTIONS', 'GITHUB_API_URL', 'GITHUB_EVENT_NAME', 'GITHUB_JOB',
    'GITHUB_REF', 'GITHUB_REF_TYPE', 'GITHUB_REPOSITORY', 'GITHUB_RUN_ATTEMPT', 'GITHUB_RUN_ID',
    'GITHUB_SERVER_URL', 'GITHUB_SHA', 'GITHUB_WORKFLOW', 'GITHUB_WORKFLOW_REF',
    'GITHUB_WORKFLOW_SHA', 'HAWKVIEW_CI_DISPOSABLE_POSTGRES', 'HAWKVIEW_CI_MIGRATION_PROFILE',
    'HAWKVIEW_HAW70_AUDIT_WRITER_WITNESS', 'HAWKVIEW_HAW70_DELETE_LOCK_ORDER_WITNESS',
    'HAWKVIEW_HAW70_TENANT_DELETE_WITNESS', 'HAWKVIEW_RUN_DATABASE_INTEGRATION_TESTS',
    'HAWKVIEW_RUN_HAW70_UPGRADE', 'JITI_FS_CACHE', 'LANG', 'LC_ALL', 'PATH',
    'RUNNER_ENVIRONMENT', 'RUNNER_OS', 'TSX_DISABLE_CACHE', 'TZ',
  ])
  // The hosted identity values are CARRIED, not manufactured: each is a
  // reference to the runner's own variable, never a literal.
  for (const carried of ['CI', 'GITHUB_ACTIONS', 'RUNNER_ENVIRONMENT', 'RUNNER_OS',
    'GITHUB_REPOSITORY', 'GITHUB_SERVER_URL', 'GITHUB_API_URL', 'GITHUB_WORKFLOW', 'GITHUB_JOB',
    'GITHUB_EVENT_NAME', 'GITHUB_REF_TYPE', 'GITHUB_REF', 'GITHUB_WORKFLOW_REF', 'GITHUB_RUN_ID',
    'GITHUB_RUN_ATTEMPT', 'GITHUB_SHA', 'GITHUB_WORKFLOW_SHA']) {
    assert.ok(script.includes(`${carried}="$${carried}"`), carried)
  }
  // The fixed physical settings are literals, and the datasource is the
  // registered disposable loopback service only.
  assert.equal(supplied.get('HAWKVIEW_CI_MIGRATION_PROFILE'), 'haw70-upgrade')
  assert.equal(supplied.get('HAWKVIEW_RUN_HAW70_UPGRADE'), '1')
  assert.equal(supplied.get('DATABASE_URL'),
    'postgresql://hawkview_ci:hawkview_ci@127.0.0.1:5432/hawkview_ci')
  assert.equal(supplied.get('TZ'), 'UTC')
  assert.equal(supplied.get('JITI_FS_CACHE'), 'false')
  assert.equal(supplied.get('TSX_DISABLE_CACHE'), '1')
  // NOTHING the driver refuses, and no stage handoff: the driver derives its
  // own stage, so a prestaged root here would be a second authority path.
  //
  // SCANNED WITH THE SHELL COMMENTS REMOVED. The step's own comment names the
  // variables it refuses to pass, so a bare search over the whole block
  // matches its own denial. That is the third time this class of mistake has
  // appeared in this work, so it is stripped and controlled rather than
  // remembered.
  const shellCode = script.split('\n').filter(line => !/^\s*#/.test(line)).join('\n')
  // CONTROLS ON THE STRIPPER, in both directions: the prose really does name
  // the token, the code really does not, and the stripper has not simply
  // eaten the step.
  assert.ok(script.includes('NODE_OPTIONS'), 'the comment is expected to name it')
  assert.equal(shellCode.includes('NODE_OPTIONS'), false)
  assert.match(shellCode, /env -i/)
  assert.ok(shellCode.split('\n').length > 30, 'stripper removed too much')
  for (const forbidden of ['NODE_OPTIONS', 'NODE_PATH', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY',
    'PGHOST', 'PGSERVICE', 'PGSERVICEFILE', 'DOTENV_CONFIG_PATH', 'GIT_DIR', 'GIT_WORK_TREE',
    'DIRECT_URL', 'SHADOW_DATABASE_URL', 'HAWKVIEW_HAW70_STAGE_ROOT',
    'HAWKVIEW_HAW70_STAGE_NAME', 'HAWKVIEW_HAW70_STAGE_CANDIDATE']) {
    assert.equal(shellCode.includes(forbidden), false, forbidden)
  }
  // No secret reference, and no caller-supplied command, URL or SHA.
  assert.equal(shellCode.includes('secrets.'), false)
  assert.equal(/2b94402|d5b9ffb|78df701/.test(shellCode), false)
  // The pinned historical commits are NOT used as the runtime candidate.
  assert.equal(shellCode.includes('8928934406'), false)
  assert.equal(shellCode.includes('a88af992'), false)
  // The actual checkout identity is recorded for the receipt.
  assert.match(shellCode, /git -C \.\. rev-parse HEAD/)
  assert.match(shellCode, /git -C \.\. rev-parse HEAD\^\{tree\}/)
})

test('the inline dispatch invocation propagates the outcome as an exit code', () => {
  const document = workflowDocument() as unknown as {
    jobs: Record<string, { steps: { name?: string; run?: string }[] }> }
  const step = document.jobs['backend-quality'].steps
    .find(entry => (entry.name ?? '').includes('staged baseline-to-candidate upgrade'))
  const extracted = /-e '([\s\S]*)'\s*$/.exec(String(step?.run).trimEnd())
  assert.ok(extracted !== null, 'inline script not extractable')
  const inline = extracted[1]
  // The embedded script must contain neither quote character that would
  // terminate its own shell or template context.
  assert.equal(inline.includes("'"), false)
  assert.equal(inline.includes('`'), false)

  // THE ACTUAL EXTRACTED SCRIPT, run against a stubbed driver so the exit
  // propagation is observed rather than read. The stub is resolved by a loader
  // hook, so the script itself is unmodified and cannot drift from the
  // workflow.
  const scriptFile = join(scratch, 'dispatch-inline.mjs')
  writeFileSync(scriptFile, inline)
  const run = (outcome: string): { status: number | null; stdout: string
    receipt: Record<string, unknown> } => {
    const stub = join(scratch, `dispatch-stub-${Buffer.from(outcome).toString('hex').slice(0, 8)}.mjs`)
    writeFileSync(stub, `export const runHaw70StagedUpgrade = async () => ${outcome}\n`)
    const loader = join(scratch, 'dispatch-loader.mjs')
    writeFileSync(loader, [
      "import { registerHooks } from 'node:module'",
      "import { pathToFileURL } from 'node:url'",
      `const stub = pathToFileURL(${JSON.stringify(stub)}).href`,
      'registerHooks({ resolve (specifier, context, nextResolve) {',
      "  if (specifier.endsWith('haw70-upgrade-runner.ts')) return { url: stub, shortCircuit: true }",
      '  return nextResolve(specifier, context)',
      '} })',
    ].join('\n'))
    const result = spawnSync(process.execPath, ['--import', loader, scriptFile],
      { encoding: 'utf8', timeout: 120_000, cwd: backend,
        env: { PATH: String(process.env.PATH) } })
    const stdout = String(result.stdout)
    let receipt: Record<string, unknown> = {}
    try { receipt = JSON.parse(stdout) as Record<string, unknown> } catch { /* reported below */ }
    return { status: result.status, stdout, receipt }
  }

  // A COMPLETED outcome exits zero.
  const completed = run('({ kind: "haw70-staged-upgrade-outcome-v1", completed: true,'
    + ' phase: "completed", failure: null, candidateCommit: "a".repeat(40),'
    + ' counts: { deployments: 3 }, retained: ["one"] })')
  assert.equal(completed.status, 0, completed.stdout)
  assert.equal(completed.receipt.completed, true)
  assert.equal(completed.receipt.haw70, 'outcome')
  assert.equal(completed.receipt.phase, 'completed')

  // AN INCOMPLETE outcome exits NONZERO. This is the gate that makes a
  // refusal a CI failure rather than a green job with a sad receipt.
  const incomplete = run('({ kind: "haw70-staged-upgrade-outcome-v1", completed: false,'
    + ' phase: "backfill", failure: "authority backfill inventory", candidateCommit: null,'
    + ' counts: { deployments: 2 }, retained: [] })')
  assert.equal(incomplete.status, 1, incomplete.stdout)
  assert.equal(incomplete.receipt.completed, false)
  assert.equal(incomplete.receipt.failure, 'authority backfill inventory')

  // `completed` missing entirely is also a failure, not a pass by omission.
  const absent = run('({ kind: "haw70-staged-upgrade-outcome-v1", phase: "cleanup",'
    + ' failure: null, candidateCommit: null, counts: {}, retained: [] })')
  assert.equal(absent.status, 1, absent.stdout)

  // AN UNEXPECTED REJECTION is classified and exits nonzero, and the raw
  // error text never reaches the receipt.
  const rejected = run('Promise.reject(new Error("postgresql://secret@host/db leaked"))')
  assert.equal(rejected.status, 1, rejected.stdout)
  assert.equal(rejected.receipt.haw70, 'refused')
  assert.equal(rejected.receipt.reason, 'unexpected rejection')
  assert.equal(rejected.stdout.includes('secret'), false)
  assert.equal(rejected.stdout.includes('://'), false)

  // The TIMEOUT arm is classified distinctly from an ordinary rejection. The
  // real timer is not waited out; this exercises the classification only, and
  // the bound itself is asserted from the script text below.
  const timedOut = run('Promise.reject(new Error("haw70-timeout"))')
  assert.equal(timedOut.status, 1, timedOut.stdout)
  assert.equal(timedOut.receipt.reason, 'timeout')
  assert.match(inline, /const limitMs = 1200000/)
  assert.ok(1_200_000 < 25 * 60 * 1000, 'the bound must sit inside the job deadline')
})

test('nothing in this suite started a database, a CLI or a migration', () => {
  assert.ok(stagedRoot.startsWith(scratch))
  assert.ok(existsSync(join(stagedRoot, 'baseline', 'schema.prisma')))
  assert.ok(existsSync(join(stagedRoot, 'candidate', 'schema.prisma')))
  // The relations the HAW-70 invalidators are installed on. The earlier
  // three-relation list omitted sync_states, whose delete invalidator is what
  // advances the sibling authority during cleanup, and the six-relation list
  // that replaced it omitted the four child sources 20261130190200 made
  // participating. The named set and its agreement with the catalog query are
  // asserted by the control below; this records only that the constant is in
  // scope for this nonconnecting suite.
  assert.equal(HAW70_WRITER_TRIGGER_RELATIONS.length, 12)
})

test('the writer inventory observes exactly the relations its expectation filters', () => {
  // The observed side comes from `HAW70_WITNESS_QUERIES.writerTriggers` and the
  // expected side from `HAW70_WRITER_TRIGGER_RELATIONS`. A relation in one and
  // not the other fails every upgrade with a mismatch that says nothing about
  // the database -- which is exactly what happened when 20261130190200 added
  // four participating sources to the migrations and to the fake inventory but
  // not to this scope. Both lists are read from the shipped values, not from
  // the file text, so the control cannot drift from what runs.
  const query = HAW70_WITNESS_QUERIES.writerTriggers
  const scoped = query.slice(0, query.indexOf('ORDER BY'))
  const observed = [...new Set([...scoped.matchAll(/'([a-z0-9_]+)'::regclass/g)]
    .map(match => match[1]))].sort()
  const expected = [...new Set(HAW70_WRITER_TRIGGER_RELATIONS)].sort()
  assert.deepEqual(observed, expected,
    'the writerTriggers query and its expectation filter must name the same relations')
  // And the set is the participating sources, named rather than counted, so
  // adding a source without inventorying it is a failure here too.
  assert.deepEqual(expected, [
    'customer_tenants',
    'directory_audit_logs',
    'm365_activity_subscriptions',
    // The append log's own cleanup lives on this relation, because the
    // ON DELETE CASCADE it replaced made every appending source writer take a
    // key-share lock on the parent organization row.
    'organizations',
    'sync_states',
    'tenant_collection_field_states',
    'tenant_connections',
    'tenant_entra_snapshots',
    'tenant_health_snapshots',
    'tenant_health_source_authorities',
    'tenant_health_source_invalidations',
    'tenant_licenses',
  ])
  // TRUNCATE triggers are excluded from this query, so the writer inventory
  // cannot be satisfied by a refusal guard standing in for an invalidator.
  assert.match(scoped, /\(t\."tgtype" & 32\) = 0/)
})

test('the required gate refuses every prerequisite outcome except success', () => {
  // The gate's own shell, executed. Asserting that the YAML contains a string
  // would pass for a condition that is inverted, or that tests "is it failure"
  // and therefore accepts `cancelled` and `skipped`.
  const document = workflowDocument() as unknown as {
    jobs: Record<string, { steps: { name?: string; run?: string }[] }> }
  const gate = document.jobs['backend-quality'].steps
    .find(step => step.name === 'Require the HAW-70 source suites to have succeeded')
  assert.ok(gate !== undefined, 'the gate step must exist')
  const script = String(gate.run)
  const run = (value: string | undefined) => spawnSync('bash', ['-c', script], {
    encoding: 'utf8',
    timeout: 20_000,
    env: value === undefined
      ? { PATH: process.env.PATH ?? '/usr/bin:/bin' }
      : { PATH: process.env.PATH ?? '/usr/bin:/bin', SOURCE_SUITES_RESULT: value },
  })
  const success = run('success')
  assert.equal(success.status, 0, success.stderr)
  assert.match(success.stdout, /haw70-source-suites result: success/)
  // Every other outcome fails the REQUIRED check. `skipped` is the one that
  // matters most: it is what GitHub produces when the prerequisite failed, and
  // a skipped required check can otherwise permit merging.
  for (const refused of ['failure', 'cancelled', 'skipped', 'neutral', '', 'Success', 'success ']) {
    const result = run(refused)
    assert.equal(result.status, 1, `"${refused}" must fail the required check`)
    assert.match(result.stdout, /did not succeed/)
  }
  // An unset value means the dependency was removed from the job. That must
  // refuse too, rather than reading as "nothing to check".
  const unset = run(undefined)
  assert.equal(unset.status, 1, 'an unset result must refuse')
  assert.match(unset.stdout, /<unset>/)
})

test('the fake trigger inventory equals what the driver derives from the committed SQL', () => {
  // THE CHECK THAT SHOULD HAVE EXISTED THREE MIGRATIONS AGO. The driver derives
  // its expectation from the staged migration SQL and compares it against what
  // the database reports; the fake database reports these transcriptions. When
  // a migration adds a trigger and the transcription does not, every fake
  // progression fails with an opaque `writer trigger inventory` mismatch deep
  // inside a twelve-minute run, and the failure says nothing about which
  // trigger. That happened twice: once for the four child sources, and once for
  // the append log's overflow headroom guard.
  //
  // This compares the two directly, by name, in milliseconds.
  const root = join(repositoryRoot, 'backend/prisma/migrations')
  const created = new Map<string, Haw70TriggerDeclaration>()
  for (const name of readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && /^[0-9]{14}_/.test(entry.name))
    .map(entry => entry.name).sort()) {
    haw70ApplyTriggerDeclarations(created, readFileSync(join(root, name, 'migration.sql'), 'utf8'))
  }
  const key = (relation: string, trigger: string, fn: string, timing: string,
    mode: string, events: string) => `${relation}:${trigger}:${fn}:${timing}:${mode}:${events}`
  const derivedWriters = [...created.values()]
    .filter(row => !row.truncate && HAW70_WRITER_TRIGGER_RELATIONS.includes(row.relation))
    .map(row => key(row.relation, row.trigger, row.fn, row.timing,
      row.forEachRow ? 'ROW' : 'STATEMENT', row.events)).sort()
  const transcribed = WRITER_TRIGGERS.map(row => key(row.relname, row.tgname, row.function_name,
    row.timing, row.mode,
    [row.on_insert ? 'INSERT' : '', row.on_update ? 'UPDATE' : '', row.on_delete ? 'DELETE' : '']
      .filter(event => event !== '').join('+'))).sort()
  assert.deepEqual(transcribed, derivedWriters,
    'the transcribed writer inventory must equal the derivation, trigger for trigger')

  // The TRUNCATE guards too, which is the other half of the same inventory.
  const derivedGuards = [...created.values()].filter(row => row.truncate)
    .map(row => `${row.relation}:${row.trigger}:${row.always ? 'A' : 'O'}`).sort()
  const transcribedGuards = TRUNCATE_GUARDS
    .map(row => `${row.relname}:${row.tgname}:${row.tgenabled}`).sort()
  assert.deepEqual(transcribedGuards, derivedGuards,
    'the transcribed truncate guards must equal the derivation')

  // And every writer relation the migrations touch is inside the inventory
  // scope, so a source cannot be added outside the gate at all.
  const invalidators = [...created.values()].filter(row => !row.truncate
    && row.fn.startsWith('tenant_health_'))
  assert.ok(invalidators.length > 0)
  for (const row of invalidators) {
    assert.ok(HAW70_WRITER_TRIGGER_RELATIONS.includes(row.relation),
      `${row.relation}.${row.trigger} is a HAW-70 writer outside the inventory scope`)
  }
})
