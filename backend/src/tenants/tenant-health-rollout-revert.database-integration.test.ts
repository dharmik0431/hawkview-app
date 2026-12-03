import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import test from 'node:test'
import pg from 'pg'
import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from '../generated/prisma/client.js'
import { publishManagedAuthority } from '../microsoft/managed-connector-authority.js'
import { assertDisposableTestDatabase } from '../prisma/native-alert-test-database.js'
import { materializeHaw70ReleasedApp } from '../../scripts/haw70-released-app-materializer.mjs'
import {
  collectHaw70OutboundSummary, describeHaw70AuthResponse, describeHaw70ChildEvidence, describeHaw70Failure,
  Haw70ReleasedAppClient, haw70StopCleanup, ownHaw70ConsoleSession, releaseHaw70ConsoleSessions,
  settleHaw70Witness, type Haw70WitnessCleanup,
} from '../../scripts/haw70-released-app-client.mjs'
import {
  buildHaw70WitnessScenario, compileHaw70GraphScenario, haw70AdmissionWorkMismatches,
  haw70LicenceReadbackMismatches, haw70LicenceSnapshotMismatches, haw70StateMismatches,
  HAW70_ROLLBACK_REASON_CODE, HAW70_WITNESS_PHASES,
} from '../../scripts/haw70-graph-scenario.mjs'
import {
  assertHaw70MixedVersionWitnessTarget, requireHaw70WitnessAdmission, type Haw70WitnessAdmission,
} from '../../scripts/haw70-mixed-version-target.mjs'
import {
  deriveHaw70CandidateClient, realHaw70CandidateGit, verifyHaw70CandidateWorktree,
} from '../../scripts/haw70-candidate-identity.mjs'
import {
  createHaw70LoopbackCertificate, startHaw70TlsForwarder, type Haw70ForwardedConnection, type Haw70TlsForwarder,
} from '../../scripts/haw70-loopback-tls.mjs'
import {
  materializeHaw70CronRequester, realHaw70Git, runHaw70CronRequester, type Haw70CronRun,
} from '../../scripts/haw70-cron-requester.mjs'
import {
  materializeHaw70ReleasedMigrations, realHaw70MigrationTree, runHaw70ReleasedMigrateDeploy,
} from '../../scripts/haw70-released-migrations.mjs'
import { classifyHaw70ReplayShape, type Haw70ReplayClass } from '../../scripts/haw70-replay-classifier.mjs'

/**
 * ROLLOUT AND REVERT, AS PROCESSES. AND THE TENANT LIST AT FLEET SIZE.
 *
 * The mixed-version witness beside this file runs the released application
 * against the migrated schema in one order. This suite is its sequel, and it
 * runs the orders a deployment actually passes through:
 *
 *   - BOTH APIS AT ONCE. The released application (exact released Git blobs,
 *     its own generated client) and the candidate application (the actual
 *     checkout, bound to its commit before import by the driver) each run as
 *     their own process on their own declared port, against one disposable
 *     migrated schema, verifying the same issuer.
 *   - THE ACTUAL CRON REQUESTER, the released `trigger-scheduled-sync.mjs`
 *     (byte-identical at both commits), spawned for every scheduled pass and
 *     reaching the selected API only through the loopback TLS endpoint with
 *     the isolated CA and hostname validation. Its refusal is measured too: an
 *     untrusting requester and a certificate for another address each exit 1
 *     with no byte relayed upstream.
 *   - BOTH COMMIT ORDERINGS of old work against the candidate's publication,
 *     each pinned by a hold rather than left to timing: (a) the released
 *     licence write commits after the candidate's fold and before its commit;
 *     (b) the released licence write is held and ROLLED BACK, and its outer
 *     attempt state commits FAILED in its own transaction between the
 *     candidate's capture and its fold. And the candidate's own publication
 *     failing and rolling back.
 *   - THE REVERT. Both APIs stop; the released start step (`prisma migrate
 *     deploy` with the released migrations, as the production image runs it
 *     before `node dist/main.js`) runs against the candidate schema; the
 *     schema, the migration history and the process table are read back
 *     unchanged; and a fresh released process then serves and writes.
 *
 * WHERE THE LAUNCH-BOUNDARY PROOF LIVES (PM104). The helpers own everything
 * that must hold BEFORE a spawn: an admission the target guard issued in this
 * process and re-runs at invocation against the live environment and the
 * re-read checkout; a migrations receipt the materializer issued for that
 * released commit and app root; and the staged deploy input re-listed from the
 * released Git tree and re-hashed from disk (haw70-released-migrations.mjs,
 * haw70-mixed-version-target.mjs). Changed staged input refuses before the
 * spawn. THIS SUITE, as their trusted integrated caller, owns what can only be
 * observed AROUND the spawn: the deploy process itself exited, no schema
 * engine left behind, every application backend gone, and the schema
 * fingerprint and `_prisma_migrations` history read back -- all observed on
 * every path, failure included, and reported before the deploy's own outcome
 * is asserted; their unchanged equality is asserted after it.
 *
 * COMMIT ORDER IS OBSERVED, NOT INFERRED. A hold's release returns before the
 * transaction commits, so ordering (a) waits for the released transaction's
 * own settlement and sees its committed write and append from another session
 * while the candidate is still parked, before releasing the candidate.
 *
 * THE FLEET MEASUREMENT has two ledgers that are never mixed: the live
 * workload (HTTP, the candidate's own statements, pool, sampled memory and
 * history, in windows that close only on drained, settled work) and a plan
 * replay that runs afterwards behind a server-enforced read-only boundary,
 * executing only positively read-only shapes and proving it changed nothing.
 *
 * TIME BOUNDS. The confined CI step that runs this file after the earlier
 * witness is bounded at 16 minutes, inside the backend job's unchanged 25,
 * and that step bound is the one that stops work: the always() release step
 * after it then ends the witness uid's processes and lifts confinement. The
 * two tests here carry 9 and 6 minute node:test bounds, which only REPORT: a
 * timed-out test is failed while its body and its finally keep running, and a
 * synchronous spawn inside it (materialization, client generation, the
 * released deploy) delays even that report. The fleet test therefore refuses
 * to start beside a rollout body that is still running. Actual durations are
 * unmeasured until a registered dispatch runs them.
 *
 * The raw-SQL ordering test in tenant-health-publication remains the
 * complementary oracle for the same protocol without processes.
 */

const RUN = process.env.HAWKVIEW_RUN_DATABASE_INTEGRATION_TESTS === '1'
  && process.env.HAWKVIEW_HAW70_MIXED_VERSION_WITNESS === '1'
// THE SHARED DISPOSABLE BOUNDARY decides the target, exactly as in the witness.
const URL_ = RUN ? assertDisposableTestDatabase().toString() : undefined
const RELEASED = process.env.HAWKVIEW_HAW70_RELEASED_COMMIT ?? ''
const CANDIDATE = process.env.GITHUB_SHA ?? ''
const SCRATCH = process.env.HAW70_WITNESS_SCRATCH ?? '/tmp'
const repositoryRoot = resolve(import.meta.dirname, '..', '..', '..')
const HEX40 = /^[0-9a-f]{40}$/

const ENTRY_POINTS = [
  'backend/src/bootstrap.ts',
  'backend/src/auth/auth.module.ts',
  'backend/src/prisma/prisma.module.ts',
  'backend/src/tenants/tenants.module.ts',
]
/** The aggregate every natural scheduled pass returns here (see the witness). */
const EXPECTED_PASS_SUMMARY = { due: 1, succeeded: 0, partial: 1, failed: 0, skipped: 0 }
/** Prisma's default interactive-transaction timeout; neither held write passes one. */
const PRISMA_INTERACTIVE_TIMEOUT_MS = 5_000
/** The fixture's own sessions, named so the connection readback can exclude them. */
const FIXTURE_APPLICATIONS = ['haw70-rollout-observer', 'haw70-rollout-seeder']
const SOURCE_AUTHORITY_LIMITATION_KEY = 'evidence-source-authority'
/**
 * WHETHER THE ROLLOUT TEST'S BODY IS STILL RUNNING. A node:test timeout only
 * reports: the timed-out test fails and the next one starts at once, while
 * the body -- its finally included -- keeps running. A timed-out rollout would
 * then run beside the fleet test on the same declared ports and fixture
 * database, so the fleet test refuses to start until the body has settled.
 */
const rolloutBody = { running: false }

/**
 * THE CEILINGS COME FROM EXISTING CONFIGURATION, read from the files that set
 * them at run time, so a change there moves the gate rather than leaving a
 * copied number behind:
 *  - the console's request timeout for this endpoint (lib/api/client.ts);
 *  - the application pool's maximum (backend/src/prisma/prisma.service.ts),
 *    which the candidate process also reports from the live pool;
 *  - the existing per-process memory envelope for one collection, the
 *    `rssGrowthMiB` ceiling of the collection memory probe
 *    (tenant-sync-bounds.test.ts). It is the only RSS bound the repository
 *    states; it is applied here to one request in the API process, and its
 *    absolute `peakRssMiB` companion is NOT, because that probe runs plain
 *    node while this process runs under the tsx loader;
 *  - the publication suite's ceiling over REPORTED plan memory
 *    (tenant-health-publication.database-integration.test.ts). It is applied
 *    only to a plan that reports memory; an unreported plan is unknown, not 0.
 * No byte or heap ceiling exists in the repository, so those are recorded and
 * not gated.
 */
function readCeilings() {
  const read = (relative: string, pattern: RegExp, label: string) => {
    const match = pattern.exec(readFileSync(join(repositoryRoot, relative), 'utf8'))
    assert.ok(match, `${label}: the configuration in ${relative} no longer states it`)
    return Number(match[1]!.replaceAll('_', ''))
  }
  return {
    apiTimeoutMs: read('lib/api/client.ts', /const API_TIMEOUT_MS = ([0-9_]+)/, 'console request timeout'),
    poolMax: read('backend/src/prisma/prisma.service.ts', /\bmax: ([0-9]+),/, 'application pool maximum'),
    rssGrowthMiB: read('backend/src/tenants/tenant-sync-bounds.test.ts', /rssGrowthMiB <= ([0-9]+)/,
      'collection RSS growth envelope'),
    planMemoryMiB: read('backend/src/tenants/tenant-health-publication.database-integration.test.ts',
      /report\.kb < ([0-9]+) \* 1024/, 'publication plan-memory ceiling'),
  }
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
const pause = (ms: number) => new Promise<void>((done) => { setTimeout(done, ms) })
/** Poll a read until it is accepted, or fail naming what was not observed. */
async function waitFor<T>(label: string, read: () => Promise<T> | T, accept: (value: T) => boolean,
  boundMs: number, intervalMs = 100): Promise<T> {
  const started = Date.now()
  for (;;) {
    const value = await read()
    if (accept(value)) return value
    if (Date.now() - started > boundMs) throw new Error(`${label}: not observed within ${boundMs} ms`)
    await pause(intervalMs)
  }
}

/**
 * THE SCHEMA, AS THE CATALOG STATES IT. Columns, constraints, indexes,
 * function bodies and settings, triggers, views, row security, enums and
 * grants of the public schema, each section digested separately so a mismatch
 * names its section. Read-only catalog reads.
 */
const SCHEMA_CATALOG: ReadonlyArray<readonly [string, string]> = [
  ['columns', `SELECT table_name::text, column_name::text, data_type::text, udt_name::text, is_nullable::text,
      coalesce(column_default, '') AS column_default, ordinal_position::int
     FROM information_schema.columns WHERE table_schema = 'public' ORDER BY 1, 2`],
  ['constraints', `SELECT conrelid::regclass::text AS relation, conname::text, pg_get_constraintdef(oid) AS definition
     FROM pg_constraint WHERE connamespace = 'public'::regnamespace ORDER BY 1, 2`],
  ['indexes', `SELECT tablename::text, indexname::text, indexdef FROM pg_indexes
     WHERE schemaname = 'public' ORDER BY 1, 2`],
  ['functions', `SELECT proname::text, pg_get_function_identity_arguments(oid) AS arguments, md5(prosrc) AS body,
      coalesce(array_to_string(proconfig, ','), '') AS config, prosecdef
     FROM pg_proc WHERE pronamespace = 'public'::regnamespace ORDER BY 1, 2`],
  ['triggers', `SELECT tgrelid::regclass::text AS relation, tgname::text, pg_get_triggerdef(oid) AS definition,
      tgenabled::text AS enabled
     FROM pg_trigger WHERE NOT tgisinternal
      AND tgrelid IN (SELECT oid FROM pg_class WHERE relnamespace = 'public'::regnamespace) ORDER BY 1, 2`],
  ['views', `SELECT viewname::text, md5(definition) AS definition FROM pg_views
     WHERE schemaname = 'public' ORDER BY 1`],
  ['row security', `SELECT relname::text, relkind::text, relrowsecurity, relforcerowsecurity
     FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p', 'v', 'm', 'S') ORDER BY 1`],
  ['enums', `SELECT t.typname::text, e.enumlabel::text, e.enumsortorder::float8 AS position
     FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid
    WHERE t.typnamespace = 'public'::regnamespace ORDER BY 1, 3`],
  ['grants', `SELECT table_name::text, grantee::text, privilege_type::text FROM information_schema.role_table_grants
     WHERE table_schema = 'public' ORDER BY 1, 2, 3`],
]
async function schemaFingerprint(observer: pg.Client) {
  const sections: Record<string, { rows: number; digest: string }> = {}
  for (const [name, sql] of SCHEMA_CATALOG) {
    const { rows } = await observer.query(sql)
    sections[name] = { rows: rows.length, digest: sha256(JSON.stringify(rows)) }
  }
  return { digest: sha256(JSON.stringify(sections)), sections }
}
/** The migration history, every column the deploy could write. Read-only. */
async function migrationLedger(observer: pg.Client) {
  const { rows } = await observer.query(`SELECT id, checksum, migration_name, finished_at, rolled_back_at,
      applied_steps_count, logs, started_at
     FROM _prisma_migrations ORDER BY migration_name, id`)
  return { count: rows.length, digest: sha256(JSON.stringify(rows)),
    newest: rows.slice(-1).map((row: any) => String(row.migration_name)) }
}
/** Every client backend on this database except this fixture's own named sessions. */
async function applicationBackends(observer: pg.Client): Promise<number[]> {
  const { rows } = await observer.query(`SELECT pid FROM pg_stat_activity
     WHERE datname = current_database() AND backend_type = 'client backend' AND pid <> pg_backend_pid()
       AND coalesce(application_name, '') <> ALL($1::text[])
     ORDER BY pid`, [FIXTURE_APPLICATIONS])
  return rows.map((row: any) => Number(row.pid))
}
/** Schema-engine processes still alive, by pid; null when the table could not be read. */
function schemaEngineProcesses(): string[] | null {
  const listed = spawnSync('/bin/ps', ['-A', '-o', 'pid=,args='], { encoding: 'utf8' })
  if (listed.status !== 0) return null
  return listed.stdout.split('\n').filter((line) => /schema-engine/.test(line))
    .map((line) => line.trim().split(/\s+/)[0] ?? '')
}
/**
 * True unless the process is known to be gone. EPERM means it exists. A pid
 * that is not a positive integer names no process: spawnSync reports pid 0
 * when the child never started, and signalling 0 would probe our own group.
 */
function processAlive(pid: number | null): boolean {
  if (pid === null || !Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

const migrationTree = RUN ? realHaw70MigrationTree(repositoryRoot) : undefined

/** An admission issued by the target guard in THIS process, from derived inputs only. */
function admit(receipt: { releasedCommit: string; generatedClient: { schema: { sha256: string }
  fileCount: number; byteTotal: number } }): Haw70WitnessAdmission {
  return assertHaw70MixedVersionWitnessTarget({
    environment: process.env,
    expectedCandidateCommit: CANDIDATE,
    expectedReleasedCommit: RELEASED,
    actualCheckout: migrationTree!.checkout(),
    materializedOldBuild: {
      releasedCommit: receipt.releasedCommit,
      schemaSha256: receipt.generatedClient.schema.sha256,
      generatedClientFileCount: receipt.generatedClient.fileCount,
      generatedClientByteTotal: receipt.generatedClient.byteTotal,
    },
  })
}

/**
 * EVERY SPAWN IS ADMITTED FIRST: the issued admission is re-run against the
 * live environment and the checkout re-read from Git, immediately before the
 * child exists. The child then runs the guard again itself, before any import.
 */
async function launch(input: {
  admission: Haw70WitnessAdmission
  role: 'released' | 'candidate'
  appRoot: string
  receiptPath: string
  schedulerSecret: string
  secrets: readonly string[]
  candidateClientDigest?: string
}): Promise<Haw70ReleasedAppClient> {
  requireHaw70WitnessAdmission(input.admission, { actualCheckout: migrationTree!.checkout() })
  return Haw70ReleasedAppClient.start({
    appRoot: input.appRoot,
    receiptPath: input.receiptPath,
    schedulerSecret: input.schedulerSecret,
    secrets: input.secrets,
    role: input.role,
    ...(input.role === 'candidate' ? { candidateClientDigest: input.candidateClientDigest } : {}),
  })
}

/** Truthful ready, the declared port, and the build the process reports for itself. */
async function readyApp(app: Haw70ReleasedAppClient, role: 'released' | 'candidate', expected: {
  port: number; releasedSchema: string; candidateClient?: string; candidateSource?: string
}) {
  const ready = await app.send('ready')
  assert.equal(ready.listening, true, `${role}: ready claimed without a listening application`)
  assert.deepEqual(ready.providersAcquired, ['prisma', 'sync'])
  assert.equal(ready.role, role)
  assert.equal(ready.topology.apiPort, expected.port, `${role}: the declared API port`)
  assert.equal(ready.target.releasedCommit, RELEASED)
  if (role === 'candidate') {
    assert.equal(ready.build.commit, CANDIDATE, 'the candidate build is the checked-out commit')
    assert.equal(ready.build.generatedClient.digest, expected.candidateClient,
      'the candidate loaded the client this commit\'s schema generates')
    assert.equal(ready.build.source.digest, expected.candidateSource,
      'the candidate source binding matches the parent\'s')
  } else {
    assert.equal(ready.build.releasedCommit, RELEASED)
    assert.equal(ready.build.schemaSha256, expected.releasedSchema, 'the released build carries the released schema')
  }
  const pid = app.evidence().child.pid
  assert.ok(Number.isInteger(pid), `${role}: the process has a pid`)
  return { ready, pid: pid as number }
}

/** Fetch-based calls against one API, kept as text when not JSON. */
function endpoints(port: number) {
  const base = `http://127.0.0.1:${port}`
  const read = async (response: Response) => {
    const text = await response.text()
    let body: any
    try { body = text.length > 0 ? JSON.parse(text) : undefined } catch { body = undefined }
    return { status: response.status, body, text }
  }
  return {
    tenants: async (authorization: string) => read(await fetch(`${base}/api/tenants`, { headers: { authorization } })),
  }
}

/** One measured request: latency, the bytes on its own socket, and the body. */
type Measured = {
  status: number; latencyMs: number; payloadBytes: number; socketRead: number; socketWritten: number
  contentEncoding: string | null; transferEncoding: string | null; contentLength: string | null; body: any
}
function measuredGet(port: number, authorization: string, boundMs: number): Promise<Measured> {
  return new Promise((resolveGet, reject) => {
    const started = performance.now()
    const outgoing = httpRequest({ host: '127.0.0.1', port, path: '/api/tenants', method: 'GET', agent: false,
      headers: { authorization } }, (response) => {
      const chunks: Buffer[] = []
      response.on('data', (chunk: Buffer) => { chunks.push(chunk) })
      response.on('error', reject)
      response.on('end', () => {
        const latencyMs = performance.now() - started
        const socket = response.socket
        const bytes = Buffer.concat(chunks)
        let body: any
        try { body = JSON.parse(bytes.toString('utf8')) } catch { body = undefined }
        const header = (name: string) => {
          const value = response.headers[name]
          return value === undefined ? null : String(value)
        }
        resolveGet({ status: response.statusCode ?? 0, latencyMs, payloadBytes: bytes.length,
          socketRead: socket?.bytesRead ?? -1, socketWritten: socket?.bytesWritten ?? -1,
          contentEncoding: header('content-encoding'), transferEncoding: header('transfer-encoding'),
          contentLength: header('content-length'), body })
      })
    })
    outgoing.setTimeout(boundMs, () => outgoing.destroy(new Error(`the measured request exceeded ${boundMs} ms`)))
    outgoing.on('error', reject)
    outgoing.end()
  })
}

/**
 * THE FIXTURE CORE, shared by both tests. Ownership is recorded before each
 * acquisition is asserted, retained unless its release actually returned, and
 * every statement is scoped to identifiers this fixture created:
 *  - organizations by id (the delete cascades their tenants, connections,
 *    memberships, audit rows, licences, sync states and history);
 *  - the protocol's per-scope rows by those organization ids, as the
 *    publication suite releases them -- the authority and invalidation tables
 *    carry no foreign key to the tenant, so the cascade does not reach them;
 *  - the user by id; console sessions by exact (session_id, subject) pairs;
 *  - the managed authority singleton, ledger and secret by this fixture's
 *    random revisions only, and only when it published one.
 * The two sessions are NAMED, so the connection readback can tell them from
 * the applications'.
 */
async function openFixture(context: { diagnostic: (message: string) => void }) {
  const owned = {
    organizations: [] as string[],
    userId: undefined as string | undefined,
    revisions: [] as string[],
    consoleSessions: [] as { sessionId: string; subject: string }[],
  }
  const identifiers = new Set<string>()
  const say = (line: string) => {
    try { context.diagnostic(line) } catch { /* a release never stops for its own evidence */ }
  }
  const seeder = new PrismaClient({
    adapter: new PrismaPg({ connectionString: URL_!, max: 2, options: '-c timezone=UTC',
      application_name: FIXTURE_APPLICATIONS[1] }),
  })
  const observer = new pg.Client({ connectionString: URL_!, statement_timeout: 25_000,
    application_name: FIXTURE_APPLICATIONS[0] })
  let connected = false

  const release = async () => {
    const failures: unknown[] = []
    const attempt = async (label: string, action: () => Promise<unknown>) => {
      try { return await action() } catch (error) {
        failures.push(error)
        say(`fixture release failed at ${label}: ${describeHaw70Failure(error, [...identifiers])}`)
        return undefined
      }
    }
    if (owned.organizations.length > 0) {
      const organizations = [...owned.organizations]
      const removed = await attempt('organizations', () =>
        seeder.organization.deleteMany({ where: { id: { in: organizations } } }))
      if (removed !== undefined && connected) {
        const invalidations = await attempt('invalidations', () => observer.query(
          'DELETE FROM tenant_health_source_invalidations WHERE organization_id = ANY($1::uuid[])', [organizations]))
        const authorities = await attempt('authorities', () => observer.query(
          'DELETE FROM tenant_health_source_authorities WHERE organization_id = ANY($1::uuid[])', [organizations]))
        if (invalidations !== undefined && authorities !== undefined) owned.organizations.length = 0
      }
      if (owned.organizations.length > 0) {
        say(`fixture release: ${owned.organizations.length} organization(s) remain owned`)
      }
    }
    if (owned.userId !== undefined) {
      const userId = owned.userId
      if (await attempt('user', () => seeder.user.deleteMany({ where: { id: userId } })) !== undefined) {
        owned.userId = undefined
      }
    }
    if (owned.consoleSessions.length > 0) {
      const sessions = await releaseHaw70ConsoleSessions({
        owned: owned.consoleSessions,
        remove: (keys) => seeder.consoleSession.deleteMany({ where: { OR: keys } }),
        remaining: (keys) => seeder.consoleSession.count({ where: { OR: keys } }),
      })
      for (const { step, error } of sessions.failures) {
        failures.push(error)
        say(`fixture release failed at console sessions ${step}: ${describeHaw70Failure(error, [...identifiers])}`)
      }
      if (!sessions.proved) say(`fixture release: ${owned.consoleSessions.length} console session(s) remain owned`)
    }
    if (owned.revisions.length > 0 && connected) {
      const revisions = [...owned.revisions]
      const singleton = await attempt('authority singleton', () => observer.query(
        "DELETE FROM platform_microsoft_connectors WHERE id='default' AND configuration_revision=ANY($1::uuid[])",
        [revisions]))
      const ledger = await attempt('authority ledger', () => observer.query(
        'DELETE FROM managed_connector_authority_revisions WHERE revision=ANY($1::uuid[])', [revisions]))
      const secret = await attempt('authority secret', () => observer.query(
        'DELETE FROM encrypted_secrets WHERE id=ANY($1::uuid[])', [revisions]))
      if (singleton !== undefined && (singleton as { rowCount: number | null }).rowCount === 0) {
        say('fixture release: the authority singleton no longer carries this fixture\'s revision, so it was'
          + ' superseded; the owned ledger and secret rows were still released by revision')
      }
      if (singleton !== undefined && ledger !== undefined && secret !== undefined) owned.revisions.length = 0
      else say(`fixture release: ${owned.revisions.length} revision(s) remain owned`)
    }
    return failures
  }
  const close = async () => {
    const failures: unknown[] = []
    for (const [label, action] of [
      ['seeder', () => seeder.$disconnect()],
      ['observer', () => (connected ? observer.end() : Promise.resolve())],
    ] as const) {
      try { await action() } catch (error) {
        failures.push(error)
        say(`fixture close failed at ${label}: ${describeHaw70Failure(error, [...identifiers])}`)
      }
    }
    return failures
  }

  return {
    seeder, observer, say,
    connect: async () => { await observer.connect(); connected = true },
    /** Create an organization and own it in the same step. */
    organization: async (name: string) => {
      const created = await seeder.organization.create({
        data: { name, slug: `haw70-${randomUUID().slice(0, 12)}`, status: 'ACTIVE' },
      })
      owned.organizations.push(created.id)
      return created.id
    },
    /** A user with an owner membership in exactly one organization. */
    member: async (organizationId: string) => {
      const subject = randomUUID()
      identifiers.add(subject)
      const user = await seeder.user.create({ data: { authProviderUserId: subject, email: `${subject}@example.test` } })
      owned.userId = user.id
      await seeder.membership.create({
        data: { userId: user.id, organizationId, role: 'MSP_OWNER', status: 'ACTIVE' },
      })
      return subject
    },
    /** Publish the managed authority, refusing to adopt one somebody else holds. */
    managedAuthority: async () => {
      const held = await observer.query(
        "SELECT configuration_revision::text AS revision FROM platform_microsoft_connectors WHERE id='default'")
      assert.equal(held.rowCount, 0, 'the managed authority singleton is already held; this fixture will not adopt it')
      const revision = randomUUID()
      const published = await publishManagedAuthority(seeder as never, {
        expectedRevision: null, revision, operationId: randomUUID(), clientId: randomUUID(),
        homeTenantId: randomUUID(), credentialExpiresAt: null,
        sealed: { ciphertext: Buffer.from('synthetic'), initializationVector: Buffer.alloc(12),
          authenticationTag: Buffer.alloc(16), keyVersion: 1 },
      } as never)
      owned.revisions.push(revision)
      assert.equal((published as { status: string }).status, 'published')
    },
    /** OWNED BEFORE MINTED. */
    ownConsoleSession: (subject: string) => {
      const session = ownHaw70ConsoleSession(owned.consoleSessions, subject)
      identifiers.add(session.subject)
      identifiers.add(session.sessionId)
      return session
    },
    remember: (value: string) => { identifiers.add(value) },
    identifiers: () => [...identifiers],
    /** Release, then close, preserving every error from both. */
    end: async () => {
      const failures = [...await release(), ...await close()]
      if (failures.length > 0) throw failures[0]
    },
    /** For a failed acquisition: everything, keeping the original error. */
    abandon: async () => { await release(); await close() },
  }
}
type Fixture = Awaited<ReturnType<typeof openFixture>>

/** Readbacks for one scope, through the observer's own session. */
function scopeReads(observer: pg.Client, organizationId: string, customerTenantId: string) {
  const scope = [organizationId, customerTenantId]
  const one = async (sql: string, extra: unknown[] = []) => (await observer.query(sql, [...scope, ...extra])).rows[0]
  return {
    /** The effective view: base plus pending, the pointer only when nothing is pending. */
    authority: () => one(`SELECT live, source_revision::text AS source_revision,
        current_snapshot_id::text AS current_snapshot_id,
        committed_source_revision::text AS committed_source_revision,
        pending_invalidations::text AS pending_invalidations
       FROM tenant_health_source_authority_state
      WHERE organization_id = $1::uuid AND customer_tenant_id = $2::uuid`),
    /** The committed base row, which only folds and lifecycle change. */
    authorityBase: () => one(`SELECT incarnation::text AS incarnation, live, source_revision::text AS source_revision,
        current_snapshot_id::text AS current_snapshot_id,
        current_observation_sequence::text AS current_observation_sequence
       FROM tenant_health_source_authorities
      WHERE organization_id = $1::uuid AND customer_tenant_id = $2::uuid`),
    /** History rows by class: tagged carry a source version, untagged do not. */
    history: () => one(`SELECT count(*) FILTER (WHERE source_incarnation IS NOT NULL)::int AS tagged,
        count(*) FILTER (WHERE source_incarnation IS NULL)::int AS untagged
       FROM tenant_health_snapshots WHERE organization_id = $1::uuid AND customer_tenant_id = $2::uuid`),
    /** One history row by id, within the scope. */
    snapshot: (id: string) => one(`SELECT source_revision::text AS source_revision,
        observation_sequence::text AS observation_sequence, source_incarnation::text AS source_incarnation
       FROM tenant_health_snapshots
      WHERE organization_id = $1::uuid AND customer_tenant_id = $2::uuid AND id = $3::uuid`, [id]),
    /** Whether a tagged row with exactly this revision and sequence exists. */
    taggedAt: async (sourceRevision: string, observationSequence: string) => Number((await one(
      `SELECT count(*)::int AS n FROM tenant_health_snapshots
        WHERE organization_id = $1::uuid AND customer_tenant_id = $2::uuid
          AND source_revision = $3::bigint AND observation_sequence = $4::bigint`,
      [sourceRevision, observationSequence])).n),
  }
}

/**
 * The witness's `finally`, for several processes: each child's evidence
 * before anything closes, its outbound attempts on a primary failure while it
 * still runs, then every stop and every cleanup, settled primary first.
 */
async function finishRollout(input: {
  apps: Record<string, Haw70ReleasedAppClient | undefined>
  primary: { error: unknown } | undefined
  diagnostic: (line: string) => void
  secrets: readonly string[]
  cleanups: readonly Haw70WitnessCleanup[]
}) {
  const emit = (line: string) => {
    try { input.diagnostic(line) } catch { /* evidence never blocks a cleanup */ }
  }
  for (const [label, app] of Object.entries(input.apps)) {
    if (app === undefined) continue
    try {
      for (const line of describeHaw70ChildEvidence(app, input.secrets)) emit(`${label}: ${line}`)
      if (input.primary !== undefined && app.exit === undefined) {
        for (const line of await collectHaw70OutboundSummary(app, { timeoutMs: 5_000, secrets: input.secrets })) {
          emit(`${label}: ${line}`)
        }
      }
    } catch {
      emit(`${label}: evidence unavailable (collection failed)`)
    }
  }
  const stops = Object.entries(input.apps).reverse()
    .map(([label, app]): Haw70WitnessCleanup => ({ ...haw70StopCleanup(app, emit), label: `${label} application stop` }))
  await settleHaw70Witness({ primary: input.primary, secrets: input.secrets, cleanups: [...stops, ...input.cleanups] })
}

test('HAW-70 rollout and revert: released and candidate processes in both commit orders, the actual cron'
  + ' requester, and the released start step on the unchanged schema',
{ skip: !RUN, timeout: 540_000 }, async (context) => {
  assert.match(RELEASED, HEX40, 'the released identity must be pinned by the registered step')
  assert.match(CANDIDATE, HEX40, 'the candidate identity is the dispatched commit')
  assert.equal(assertDisposableTestDatabase().port, '5432')
  const ports = {
    released: Number(process.env.HAW70_WITNESS_API_PORT),
    candidate: Number(process.env.HAW70_WITNESS_CANDIDATE_API_PORT),
  }

  // ------------------------------------------------------------------
  // EVERYTHING A SPAWN NEEDS IS BOUND BEFORE THE FIRST SPAWN: the released
  // closure and its own client; the released migrations, issued for that app
  // root; the candidate source bound to the commit and the client regenerated
  // from the commit's schema; the cron requester from released blobs, which
  // must be byte-identical at the candidate; and one issued admission.
  // ------------------------------------------------------------------
  const releasedApp = materializeHaw70ReleasedApp({ repositoryRoot, releasedCommit: RELEASED,
    candidateCommit: CANDIDATE, entryPoints: ENTRY_POINTS, scratchParent: join(SCRATCH, 'rollout-released-app') })
  const receiptPath = join(releasedApp.outputRoot, 'receipt.json')
  const releasedSchema = releasedApp.receipt.generatedClient.schema.sha256
  const releasedMigrations = materializeHaw70ReleasedMigrations({ releasedCommit: RELEASED,
    appRoot: releasedApp.appRoot, tree: migrationTree! })
  const candidateGit = realHaw70CandidateGit(repositoryRoot)
  const candidateSource = verifyHaw70CandidateWorktree({ repositoryRoot, commit: CANDIDATE, git: candidateGit })
  const candidateClient = deriveHaw70CandidateClient({ repositoryRoot, commit: CANDIDATE,
    scratchParent: join(SCRATCH, 'rollout-candidate-client'), git: candidateGit })
  const cron = materializeHaw70CronRequester({ releasedCommit: RELEASED, candidateCommit: CANDIDATE,
    scratchParent: join(SCRATCH, 'rollout-cron'), git: realHaw70Git(repositoryRoot) })
  assert.equal(cron.identity.identicalAtBoth, true, 'one requester serves both API orders and the revert')
  const admission = admit(releasedApp.receipt)
  context.diagnostic(`bound before spawn: released closure ${releasedApp.receipt.fileCount} files;`
    + ` released migrations ${releasedMigrations.count} digest ${releasedMigrations.treeDigest.slice(0, 16)};`
    + ` candidate source ${candidateSource.trackedFiles} tracked files digest ${candidateSource.digest.slice(0, 16)};`
    + ` candidate client ${candidateClient.client.fileCount} files digest ${candidateClient.client.digest.slice(0, 16)};`
    + ` cron requester ${cron.identity.files.map((file) => `${file.name}=${file.sha256.slice(0, 16)}`).join(',')}`)

  const schedulerSecret = `haw70-rollout-${randomUUID()}${randomUUID()}`.slice(0, 48)
  const wrongSecret = `haw70-refused-${randomUUID()}${randomUUID()}`.slice(0, 48)
  const tokens: string[] = []
  const scratchDirectories: string[] = []
  const f = await openFixture(context)
  const secrets = () => [schedulerSecret, wrongSecret, ...tokens, ...f.identifiers()]
  const apps: Record<'released' | 'candidate' | 'reverted', Haw70ReleasedAppClient | undefined> =
    { released: undefined, candidate: undefined, reverted: undefined }
  let forwarder: Haw70TlsForwarder | undefined
  let primary: { error: unknown } | undefined
  rolloutBody.running = true
  try {
    await f.connect()
    const organizationId = await f.organization('HAW70 rollout')
    const subject = await f.member(organizationId)
    const microsoftTenantId = randomUUID()
    const tenant = await f.seeder.customerTenant.create({
      data: { organizationId, microsoftTenantId, displayName: 'Rollout tenant', status: 'ACTIVE' },
    })
    await f.seeder.tenantConnection.create({
      data: { organizationId, customerTenantId: tenant.id, status: 'CONNECTED', connectionMode: 'HAWKVIEW_MANAGED',
        consentedAt: new Date(), lastVerifiedAt: new Date() },
    })
    await f.managedAuthority()
    const reads = scopeReads(f.observer, organizationId, tenant.id)
    const scope = [organizationId, tenant.id]
    const licenceRows = async () => (await f.observer.query(
      `SELECT microsoft_sku_id::text AS microsoft_sku_id, sku_part_number, consumed_units, enabled_units
         FROM tenant_licenses WHERE organization_id = $1::uuid AND customer_tenant_id = $2::uuid
        ORDER BY microsoft_sku_id`, scope)).rows
    const snapshots = async () => new Map<string, { payload: unknown; observedAt: Date }>((await f.observer.query(
      `SELECT resource_type::text AS resource, payload, observed_at FROM tenant_entra_snapshots
        WHERE organization_id = $1::uuid AND customer_tenant_id = $2::uuid`, scope)).rows
      .map((row: any) => [row.resource, { payload: row.payload, observedAt: row.observed_at }]))
    const syncStates = async () => new Map<string, any>((await f.observer.query(
      `SELECT resource_type::text AS resource, status::text AS status, last_error_code, consecutive_failures,
              last_attempt_at, last_successful_at, delta_link
         FROM sync_states WHERE organization_id = $1::uuid AND customer_tenant_id = $2::uuid`, scope)).rows
      .map((row: any) => [row.resource, row]))
    const directoryWork = async (userId: string, groupId: string, userPrincipalName: string) => (await f.observer.query(
      `SELECT
         (SELECT count(*)::int FROM directory_users WHERE organization_id = $1::uuid AND customer_tenant_id = $2::uuid
             AND microsoft_user_id = $3::uuid AND user_principal_name = $5) AS users,
         (SELECT count(*)::int FROM directory_groups WHERE organization_id = $1::uuid AND customer_tenant_id = $2::uuid
             AND microsoft_group_id = $4::uuid) AS group_rows,
         (SELECT count(*)::int FROM directory_group_memberships membership
            JOIN directory_groups directory_group ON directory_group.id = membership.directory_group_id
            JOIN directory_users directory_user ON directory_user.id = membership.directory_user_id
           WHERE membership.organization_id = $1::uuid AND membership.customer_tenant_id = $2::uuid
             AND directory_group.microsoft_group_id = $4::uuid AND directory_user.microsoft_user_id = $3::uuid)
           AS memberships,
         (SELECT count(*)::int FROM tenant_domains WHERE organization_id = $1::uuid AND customer_tenant_id = $2::uuid)
           AS domains`, [...scope, userId, groupId, userPrincipalName])).rows[0]
    const licenceEvidence = async () => ({ rows: await licenceRows(), snapshot: (await snapshots()).get('LICENSES'),
      state: (await syncStates()).get('LICENSES') })

    // ONE DECLARED GRAPH SCENARIO, built once and declared to every process.
    const witnessSku = randomUUID()
    const graphIds = { userId: randomUUID(), groupId: randomUUID() }
    const graph = buildHaw70WitnessScenario({ microsoftTenantId, skuId: witnessSku, servicePlanId: randomUUID(),
      ...graphIds })
    const compiled = compileHaw70GraphScenario(graph.scenario)
    const licence = (rows: unknown, phase: string) => haw70LicenceReadbackMismatches(rows, { skuId: witnessSku, phase })
    const licenceSnapshot = (payload: unknown, phase: string) =>
      haw70LicenceSnapshotMismatches(payload, { skuId: witnessSku, phase })
    const later = (after: Date | null | undefined, before: Date | null | undefined) =>
      after instanceof Date && (!(before instanceof Date) || after.getTime() > before.getTime())

    // THE ISOLATED CA, written before any requester runs.
    const certificate = createHaw70LoopbackCertificate()
    const tlsDirectory = mkdtempSync(join(SCRATCH, 'rollout-tls-'))
    scratchDirectories.push(tlsDirectory)
    const caPath = join(tlsDirectory, 'ca.pem')
    writeFileSync(caPath, certificate.certPem, { mode: 0o400 })
    const anchor = { path: caPath, fingerprint256: certificate.fingerprint256 }

    // ------------------------------------------------------------------
    // BOTH APIS, each admitted immediately before its spawn. The released
    // process owns the issuer; the candidate verifies against it.
    // ------------------------------------------------------------------
    const memberSession = f.ownConsoleSession(subject)
    const revertSession = f.ownConsoleSession(subject)
    apps.released = await launch({ admission, role: 'released', appRoot: releasedApp.appRoot, receiptPath,
      schedulerSecret, secrets: secrets() })
    const released = await readyApp(apps.released, 'released', { port: ports.released, releasedSchema })
    apps.candidate = await launch({ admission, role: 'candidate', appRoot: join(repositoryRoot, 'backend'), receiptPath,
      schedulerSecret, secrets: secrets(), candidateClientDigest: candidateClient.client.digest })
    const candidate = await readyApp(apps.candidate, 'candidate', { port: ports.candidate, releasedSchema,
      candidateClient: candidateClient.client.digest, candidateSource: candidateSource.digest })
    assert.notEqual(released.pid, candidate.pid, 'two processes')
    assert.equal(candidate.ready.topology.jwksPort, released.ready.topology.jwksPort, 'one issuer for both APIs')
    context.diagnostic(`processes: released pid ${released.pid} build ${RELEASED} schema ${releasedSchema.slice(0, 16)};`
      + ` candidate pid ${candidate.pid} build ${CANDIDATE} client ${candidateClient.client.digest.slice(0, 16)}`)
    for (const app of [apps.released, apps.candidate]) {
      const declared = await app.send('declareGraphScenario', { scenario: graph.scenario })
      assert.deepEqual(declared.phases, [...HAW70_WITNESS_PHASES])
      assert.equal(declared.routes, compiled.routes.length)
    }
    forwarder = await startHaw70TlsForwarder({ env: process.env, certificate })
    assert.deepEqual(forwarder.upstreams, ports, 'the endpoint forwards to exactly the two declared APIs')
    const tls = forwarder

    const seen = <T extends { status: number }>(label: string, response: T): T => {
      try { context.diagnostic(describeHaw70AuthResponse(label, response, secrets())) } catch { /* the assertion decides */ }
      return response
    }
    const bearer = async (issuer: Haw70ReleasedAppClient, session: { sessionId: string; subject: string }) => {
      const minted = await issuer.send('mintIdentity', { subject: session.subject, sessionId: session.sessionId,
        email: `${session.subject}@example.test` })
      tokens.push(minted.token)
      return `Bearer ${minted.token}`
    }
    // NO RESPONSE BODY IN AN ASSERTION MESSAGE: its stage is in the redacted line.
    const onlyRow = (label: string, response: { status: number; body: any }) => {
      assert.equal(response.status, 200, `${label}: the authorized identity must be served`)
      assert.equal(response.body?.tenants?.length, 1, `${label}: exactly the fixture's tenant`)
      const row = response.body.tenants[0]
      assert.equal(row.id, tenant.id, `${label}: the fixture's tenant`)
      return row
    }
    const current = (label: string, response: { status: number; body: any }) => {
      const row = onlyRow(label, response)
      assert.equal(row.sourceAuthority?.current, true, `${label}: served current, not ${row.sourceAuthority?.reason}`)
      assert.match(String(row.sourceAuthority.sourceRevision), /^[0-9]+$/)
      assert.match(String(row.sourceAuthority.observationSequence), /^[0-9]+$/)
      return row.sourceAuthority as { sourceRevision: string; observationSequence: string }
    }
    const notCurrent = (label: string, response: { status: number; body: any }, reason: string) => {
      const row = onlyRow(label, response)
      assert.deepEqual(row.sourceAuthority, { current: false, reason }, `${label}: not current, for ${reason}`)
      assert.deepEqual(row.tenantHealth?.sourceAuthority, row.sourceAuthority, `${label}: both representations agree`)
      assert.notEqual(row.overallStatus, 'HEALTHY', `${label}: never served healthy`)
      assert.notEqual(row.legacyHealthStatus, 'healthy', `${label}: never served healthy through the legacy field`)
      assert.ok(row.attention.some((item: any) => item.key === SOURCE_AUTHORITY_LIMITATION_KEY),
        `${label}: the limitation is attached`)
    }
    const releasedShape = (label: string, response: { status: number; body: any }) => {
      const row = onlyRow(label, response)
      assert.equal(Object.hasOwn(row, 'sourceAuthority'), false, `${label}: the released API serves its own shape`)
    }
    /** The view points, at the served revision, at the served observation's own row. */
    const pointed = async (label: string, served: { sourceRevision: string; observationSequence: string }) => {
      const state = await reads.authority()
      assert.equal(state.pending_invalidations, '0', `${label}: nothing pending after the candidate fold`)
      assert.notEqual(state.current_snapshot_id, null, `${label}: the view points`)
      assert.equal(state.source_revision, served.sourceRevision, `${label}: at the served revision`)
      const row = await reads.snapshot(state.current_snapshot_id)
      assert.equal(row?.source_revision, served.sourceRevision, `${label}: the pointed row's revision`)
      assert.equal(row?.observation_sequence, served.observationSequence, `${label}: the pointed row is the served one`)
    }

    // ------------------------------------------------------------------
    // THE ACTUAL REQUESTER, once per pass: process, exit, output bounds, the
    // forwarded connection and the API process it reached, all recorded.
    // ------------------------------------------------------------------
    const requester = async (label: string, role: 'released' | 'candidate', app: Haw70ReleasedAppClient,
      options: { secret?: string; trustAnchor?: { path: string; fingerprint256: string } | null } = {}) => {
      tls.select(role)
      const before = tls.connections().length
      const failuresBefore = tls.handshakeFailures().length
      const run = await runHaw70CronRequester({ admission, actualCheckout: migrationTree!.checkout(), entry: cron.entry,
        sharedSecret: options.secret ?? schedulerSecret,
        trustAnchor: options.trustAnchor === undefined ? anchor : options.trustAnchor })
      const records = () => tls.connections().slice(before)
      const apiPid = app.evidence().child.pid
      context.diagnostic(`cron ${label}: requester pid ${run.pid} node ${run.nodeVersion} exit ${run.code}/${run.signal}`
        + ` ${run.durationMs}ms timedOut=${run.timedOut} closed=${run.closed}`
        + ` anchor=${run.trustAnchor === null ? 'none' : run.trustAnchor === anchor.fingerprint256 ? 'isolated CA' : 'other'}`
        + ` stdout=${run.output.stdoutBytes}B stderr=${run.output.stderrBytes}B summary=${JSON.stringify(run.summary)};`
        + ` forwarded ${records().map((record) => `#${record.index}->${record.role}:${record.upstream}`
          + ` opened=${record.upstreamOpenedAt !== null} in=${record.fromClient} out=${record.toClient}`).join(',') || 'none'};`
        + ` api ${role} pid ${apiPid} build ${role === 'candidate' ? CANDIDATE : RELEASED}`)
      if (run.code !== 0) context.diagnostic(`cron ${label}: stderr ${run.stderr.slice(0, 400).replace(/\s+/g, ' ')}`)
      return { run, records, handshakeFailures: () => tls.handshakeFailures().length - failuresBefore }
    }
    type RequesterOutcome = Awaited<ReturnType<typeof requester>>
    const relayed = (label: string, outcome: RequesterOutcome, role: 'released' | 'candidate') => {
      const records = outcome.records()
      assert.ok(records.length >= 1, `${label}: the requester reached the endpoint`)
      for (const record of records) {
        assert.equal(record.role, role, `${label}: routed to the selected API only`)
        assert.equal(record.upstream, ports[role], `${label}: the selected API's declared port`)
      }
      assert.ok(records.some((record) => record.upstreamOpenedAt !== null && record.fromClient > 0),
        `${label}: the request was relayed`)
    }
    const refusedBeforeUpstream = async (label: string, outcome: RequesterOutcome) => {
      assert.equal(outcome.run.code, 1, `${label}: the requester exits 1`)
      assert.equal(outcome.run.signal, null)
      assert.equal(outcome.run.timedOut, false, `${label}: refused, not timed out`)
      assert.equal(outcome.run.closed, true)
      assert.equal(outcome.run.spawnError, null)
      assert.match(outcome.run.stderr, /could not reach the API/, `${label}: the requester's own refusal`)
      assert.equal(outcome.run.summary, null, `${label}: no pass was reported`)
      await waitFor(`${label}: the endpoint saw the attempt`,
        () => outcome.records().length + outcome.handshakeFailures(), (count) => count >= 1, 3_000)
      for (const record of outcome.records()) {
        assert.equal(record.upstreamOpenedAt, null, `${label}: no upstream connection was opened`)
        assert.equal(record.fromClient, 0, `${label}: no byte reached an API`)
      }
    }
    const verifyPass = async (app: Haw70ReleasedAppClient, phase: string, run: Haw70CronRun,
      baseline: Map<string, any>) => {
      assert.equal(run.code, 0, `${phase}: the requester must complete; its redacted output is reported above`)
      assert.equal(run.signal, null)
      assert.equal(run.timedOut, false)
      assert.equal(run.closed, true)
      assert.equal(run.output.stdoutDiscarded, false)
      const summary = run.summary
      assert.ok(summary !== null, `${phase}: the requester printed its aggregate`)
      const { outcome, ...counts } = summary
      assert.equal(outcome, 'COMPLETED')
      assert.deepEqual(counts, EXPECTED_PASS_SUMMARY, `${phase}: one due tenant, PARTIAL`)
      const report = await app.send('graphPhaseReport', { phase })
      assert.deepEqual(report.refusals, [], `${phase}: requests outside the declared scenario`)
      assert.deepEqual(report.missing, [], `${phase}: declared routes the pass did not request`)
      const activity = await app.send('graphActivity')
      assert.equal(activity.phase, phase)
      assert.deepEqual(activity.refusals, [])
      assert.equal(activity.transitions.some((transition: any) => transition.refusal), false)
      assert.equal(activity.tokenMismatches, 0)
      assert.deepEqual(activity.beforeScenario, [])
      assert.ok(activity.seams.some((seam: any) => seam.seam === 'getCapturedManagedAccessToken'))
      const outbound = await app.send('outboundAttempts')
      assert.deepEqual(outbound.denied, [], `${phase}: no denied destination`)
      const states = await syncStates()
      assert.deepEqual(haw70StateMismatches(compiled, phase, states, baseline), [], `${phase}: declared resource outcomes`)
      assert.equal(states.get('USERS')?.delta_link, graph.expected.deltaLink)
      assert.equal(states.has('DOMAIN_DNS_HEALTH'), false)
    }
    const graphRequests = async () => [(await apps.released!.send('graphActivity')).requests,
      (await apps.candidate!.send('graphActivity')).requests]

    // ================================================================
    // CONTROLS, THROUGH THE ACTUAL REQUESTER. An untrusting requester and a
    // certificate for another address each exit 1 with nothing relayed; a
    // wrong secret is relayed and refused by the API itself.
    // ================================================================
    assert.deepEqual(await graphRequests(), [0, 0])
    await refusedBeforeUpstream('untrusting requester',
      await requester('control: untrusting requester', 'candidate', apps.candidate, { trustAnchor: null }))
    const otherCertificate = createHaw70LoopbackCertificate({ address: '127.0.0.2' })
    const otherPath = join(tlsDirectory, 'other-address-ca.pem')
    writeFileSync(otherPath, otherCertificate.certPem, { mode: 0o400 })
    const misnamed = await (async () => {
      tls.present(otherCertificate)
      try {
        return await requester('control: certificate for another address', 'candidate', apps.candidate!,
          { trustAnchor: { path: otherPath, fingerprint256: otherCertificate.fingerprint256 } })
      } finally { tls.present(certificate) }
    })()
    await refusedBeforeUpstream('certificate for another address', misnamed)
    const refusedSecret = await requester('control: wrong scheduler secret', 'released', apps.released,
      { secret: wrongSecret })
    assert.equal(refusedSecret.run.code, 1)
    assert.match(refusedSecret.run.stderr, /failed with HTTP 401/, 'the released API refused the wrong secret')
    assert.equal(refusedSecret.run.summary, null)
    relayed('wrong secret', refusedSecret, 'released')
    assert.deepEqual(await graphRequests(), [0, 0], 'no refused requester reached the Graph seam')
    assert.deepEqual(await licenceRows(), [], 'no refused requester wrote')

    // ================================================================
    // ADMISSION, ON THE CANDIDATE. Then both APIs read the same tenant: the
    // released one serves its own shape and moves neither the authority nor
    // tagged history; the candidate publishes and points.
    // ================================================================
    let token = await bearer(apps.released, memberSession)
    await apps.candidate.send('enterGraphPhase', { phase: 'admission' })
    const admissionBaseline = await syncStates()
    const beforeAdmission = await licenceEvidence()
    assert.deepEqual(beforeAdmission.rows, [])
    assert.equal(beforeAdmission.snapshot, undefined)
    const authorityBeforeAdmission = await reads.authority()
    const admitted = await requester('admission', 'candidate', apps.candidate)
    relayed('admission', admitted, 'candidate')
    await verifyPass(apps.candidate, 'admission', admitted.run, admissionBaseline)
    const afterAdmission = await licenceEvidence()
    assert.deepEqual(licence(afterAdmission.rows, 'admission'), [])
    assert.deepEqual(licenceSnapshot(afterAdmission.snapshot?.payload, 'admission'), [])
    assert.ok(BigInt((await reads.authority()).source_revision) > BigInt(authorityBeforeAdmission.source_revision),
      'the candidate\'s scheduled work advanced the effective revision')
    assert.deepEqual(haw70AdmissionWorkMismatches(Object.fromEntries([...await snapshots()]
      .map(([resource, snapshot]) => [resource, snapshot.payload])), graph.expected), [])
    assert.deepEqual(await directoryWork(graphIds.userId, graphIds.groupId, graph.expected.upn),
      { users: 1, group_rows: 1, memberships: 1, domains: 0 })
    assert.equal((await apps.released.send('graphActivity')).requests, 0, 'the released API did no scheduled work')
    const baseBeforeReleasedRead = await reads.authorityBase()
    const historyBeforeReleasedRead = await reads.history()
    releasedShape('released read, admission', seen('released, member', await endpoints(ports.released).tenants(token)))
    assert.deepEqual(await reads.authorityBase(), baseBeforeReleasedRead, 'the released read folded nothing')
    const historyAfterReleasedRead = await reads.history()
    assert.equal(historyAfterReleasedRead.tagged, historyBeforeReleasedRead.tagged,
      'the released read wrote no tagged history')
    const admissionServed = current('candidate read, admission',
      seen('candidate, member', await endpoints(ports.candidate).tenants(token)))
    await pointed('admission', admissionServed)
    context.diagnostic(`admission: released read untagged history +${historyAfterReleasedRead.untagged
      - historyBeforeReleasedRead.untagged}; candidate current at revision ${admissionServed.sourceRevision}`)

    // ================================================================
    // ORDERING (a): A RELEASED WRITE COMMITS AFTER THE CANDIDATE'S FOLD AND
    // BEFORE ITS COMMIT. Both transactions are parked by holds, in two
    // sessions, and released in that order.
    // ================================================================
    await apps.released.send('enterGraphPhase', { phase: 'admission' })
    await apps.released.send('enterGraphPhase', { phase: 'held-commit' })
    const commitBaseline = await syncStates()
    const beforeCommit = await licenceEvidence()
    assert.deepEqual(licence(beforeCommit.rows, 'admission'), [])
    const baseBeforeFold = await reads.authorityBase()
    await apps.released.send('armHold', { relation: 'tenantLicense', organizationId, customerTenantId: tenant.id })
    const oldCommit = requester('held-commit', 'released', apps.released)
    const parkedOld = await apps.released.send('awaitHoldParked', { timeoutMs: 90_000 })
    assert.equal(parkedOld.parked.touched[0].relation, 'tenantLicense')
    assert.equal(parkedOld.parked.touched[0].operation, 'upsert', 'the parked write is the intended upsert')
    token = await bearer(apps.released, memberSession)
    await apps.candidate.send('armHold', { relation: 'publication', organizationId, customerTenantId: tenant.id,
      at: 'after-begin' })
    const readA = endpoints(ports.candidate).tenants(token)
    const parkedFold = await apps.candidate.send('awaitHoldParked', { timeoutMs: 60_000 })
    assert.equal(parkedFold.parked.at, 'after-begin')
    assert.ok(Array.isArray(parkedFold.parked.begun) && parkedFold.parked.begun.length === 1,
      'the candidate parked after its fold returned')
    assert.notEqual(parkedFold.parked.sessionPid, parkedOld.parked.sessionPid, 'two sessions, or there is no overlap')
    const candidateFold = parkedFold.parked.begun[0]
    assert.deepEqual(licence((await licenceEvidence()).rows, 'admission'), [], 'the released write is uncommitted')
    assert.deepEqual(await reads.authorityBase(), baseBeforeFold, 'the candidate fold is uncommitted')
    // THE COMMITTED-STATE BARRIER. A release resolves the parked promise and
    // returns; it does not see the COMMIT, so two releases in sequence prove
    // nothing about commit order. The released transaction's completion is
    // therefore taken from its own promise -- settled, committed, inside its
    // deadline -- AND observed independently from another session: the held
    // licence values and the one `tenant_licenses` append that write made. All
    // of it while the candidate is still parked after its fold, which is
    // checked from the catalog as well as from the uncommitted base row. Only
    // then is the candidate released. If this schedule cannot be observed the
    // witness fails here rather than asserting an order it did not see.
    const licenceAppends = async () => new Set<string>((await f.observer.query(
      `SELECT id::text AS id FROM tenant_health_source_invalidations
        WHERE organization_id = $1::uuid AND customer_tenant_id = $2::uuid AND source_table = 'tenant_licenses'`,
      scope)).rows.map((row: any) => String(row.id)))
    const sessionState = async (pid: number) => String((await f.observer.query(
      'SELECT state FROM pg_stat_activity WHERE pid = $1', [pid])).rows[0]?.state ?? 'absent')
    const appendsBeforeOldCommit = await licenceAppends()
    assert.equal(await sessionState(parkedFold.parked.sessionPid), 'idle in transaction',
      'the candidate is parked inside its open transaction')
    const oldReleased = await apps.released.send('releaseHold', { outcome: 'commit', awaitSettledMs: 2_000 })
    assert.ok(oldReleased.transactionOpenMs < PRISMA_INTERACTIVE_TIMEOUT_MS,
      'the released hold was let go inside its transaction deadline')
    assert.equal(oldReleased.settleTimedOut, false, 'the released transaction settled')
    assert.deepEqual([oldReleased.settled.outcome, oldReleased.settled.error], ['committed', null],
      'the released transaction committed')
    assert.ok(oldReleased.settled.transactionOpenMs < PRISMA_INTERACTIVE_TIMEOUT_MS,
      'and committed inside its own deadline, so the commit is the hold\'s, not an expiry')
    const oldCommitted = await waitFor('the released licence write and its append, committed and visible elsewhere',
      async () => ({ rows: await licenceRows(), appends: await licenceAppends() }),
      (observed) => licence(observed.rows, 'held-commit').length === 0
        && [...observed.appends].some((id) => !appendsBeforeOldCommit.has(id)), 1_000, 10)
    const oldAppends = [...oldCommitted.appends].filter((id) => !appendsBeforeOldCommit.has(id))
    assert.equal(oldAppends.length, 1, 'exactly one licence append committed: the held write\'s')
    assert.equal(await sessionState(parkedFold.parked.sessionPid), 'idle in transaction',
      'the candidate is STILL parked after the released commit')
    assert.deepEqual(await reads.authorityBase(), baseBeforeFold, 'the candidate fold is still uncommitted')
    const foldReleased = await apps.candidate.send('releaseHold', { outcome: 'commit', awaitSettledMs: 2_000 })
    assert.ok(foldReleased.transactionOpenMs < PRISMA_INTERACTIVE_TIMEOUT_MS,
      'the candidate hold was let go inside its transaction deadline')
    assert.equal(foldReleased.settleTimedOut, false, 'the candidate transaction settled')
    assert.deepEqual([foldReleased.settled.outcome, foldReleased.settled.error], ['committed', null],
      'the candidate transaction committed')
    assert.ok(foldReleased.settled.transactionOpenMs < PRISMA_INTERACTIVE_TIMEOUT_MS,
      'and committed inside its own deadline')
    const servedA = seen('candidate, ordering (a)', await readA)
    const rowA = onlyRow('ordering (a)', servedA)
    // WHAT (a) SERVES depends on whether other released resources committed
    // between the candidate's capture and its fold -- they run concurrently
    // with the parked licence write -- so both outcomes are checked exactly.
    if (rowA.sourceAuthority?.current === true) {
      assert.equal(rowA.sourceAuthority.sourceRevision, candidateFold.authority_source_revision,
        'ordering (a): served at the revision its own fold reached')
      assert.equal(await reads.taggedAt(rowA.sourceAuthority.sourceRevision, rowA.sourceAuthority.observationSequence), 1,
        'ordering (a): the served current result is the recorded row')
    } else {
      notCurrent('ordering (a)', servedA, 'SOURCE_SUPERSEDED')
    }
    // DETERMINISTIC WHATEVER (a) SERVED: the released write committed after
    // the candidate's fold, so its append survived it and nothing is pointed.
    const afterBoth = await reads.authority()
    assert.ok(BigInt(afterBoth.pending_invalidations) >= 1n, 'the released append survived the candidate fold')
    const survivingAppends = await licenceAppends()
    assert.ok(oldAppends.every((id) => survivingAppends.has(id)),
      'THE released append is the survivor: the fold could not see it, so it did not delete it')
    assert.equal(afterBoth.current_snapshot_id, null, 'with an append pending the view points at nothing')
    context.diagnostic(`ordering (a): served ${rowA.sourceAuthority?.current === true ? 'current'
      : rowA.sourceAuthority?.reason}; fold folded ${candidateFold.folded_appends} at revision`
      + ` ${candidateFold.authority_source_revision}; pending after both commits ${afterBoth.pending_invalidations};`
      + ` released committed at ${oldReleased.settled.transactionOpenMs}ms (let go at ${oldReleased.transactionOpenMs}ms),`
      + ` seen ${oldReleased.settled.afterReleaseMs}ms after its release; candidate committed at`
      + ` ${foldReleased.settled.transactionOpenMs}ms (let go at ${foldReleased.transactionOpenMs}ms); append ${oldAppends[0]}`)
    const committedOld = await oldCommit
    relayed('held-commit', committedOld, 'released')
    await verifyPass(apps.released, 'held-commit', committedOld.run, commitBaseline)
    const afterCommit = await licenceEvidence()
    assert.deepEqual(licence(afterCommit.rows, 'held-commit'), [])
    assert.deepEqual(licenceSnapshot(afterCommit.snapshot?.payload, 'held-commit'), [])
    assert.ok(later(afterCommit.snapshot?.observedAt, beforeCommit.snapshot?.observedAt))
    const servedAfterCommit = current('candidate read after both commits',
      seen('candidate, after (a)', await endpoints(ports.candidate).tenants(token)))
    assert.ok(BigInt(servedAfterCommit.sourceRevision) > BigInt(candidateFold.authority_source_revision),
      'the surviving append moved the revision past the candidate fold')
    await pointed('after ordering (a)', servedAfterCommit)

    // ================================================================
    // A FAILED OLD PASS, AND IN ITS WINDOW: the candidate's own publication
    // failing and rolling back, then ORDERING (b) -- the released outer
    // attempt state commits between the candidate's capture and its fold.
    // ================================================================
    await apps.released.send('enterGraphPhase', { phase: 'held-rollback' })
    const rollbackBaseline = await syncStates()
    const beforeRollback = await licenceEvidence()
    assert.deepEqual(licence(beforeRollback.rows, 'held-commit'), [])
    await apps.released.send('armHold', { relation: 'tenantLicense', organizationId, customerTenantId: tenant.id })
    const oldRollback = requester('held-rollback', 'released', apps.released)
    const parkedRollback = await apps.released.send('awaitHoldParked', { timeoutMs: 90_000 })
    assert.equal(parkedRollback.parked.touched[0].operation, 'upsert')
    token = await bearer(apps.released, memberSession)

    // THE CANDIDATE'S PUBLICATION FAILS after its fold, and rolls back.
    const baseBeforeFailure = await reads.authorityBase()
    const historyBeforeFailure = await reads.history()
    await apps.candidate.send('armHold', { relation: 'publication', organizationId, customerTenantId: tenant.id,
      at: 'after-begin' })
    const failingRead = endpoints(ports.candidate).tenants(token)
    const parkedFailure = await apps.candidate.send('awaitHoldParked', { timeoutMs: 60_000 })
    assert.notEqual(parkedFailure.parked.sessionPid, parkedRollback.parked.sessionPid)
    const folded = BigInt(parkedFailure.parked.begun[0].folded_appends)
    // The released attempt state committed RUNNING before its licence write
    // parked, and every committed sync-state update appends: so this fold
    // consumed appends, and its rollback has something to undo.
    assert.ok(folded > 0n, 'the failing publication folded appends')
    const failedPublication = await apps.candidate.send('releaseHold', { outcome: 'rollback' })
    assert.ok(failedPublication.transactionOpenMs < PRISMA_INTERACTIVE_TIMEOUT_MS)
    notCurrent('candidate publication rolled back', seen('candidate, failed publication', await failingRead),
      'PUBLICATION_UNAVAILABLE')
    assert.deepEqual(await reads.authorityBase(), baseBeforeFailure, 'the rolled-back fold changed no committed authority')
    assert.deepEqual(await reads.history(), historyBeforeFailure, 'the rolled-back publication left no history')
    const pendingAfterFailure = BigInt((await reads.authority()).pending_invalidations)
    assert.ok(pendingAfterFailure >= folded, 'every append the failed fold consumed is still pending')

    // ORDERING (b): parked after its capture and before its fold, while the
    // released outer state commits FAILED in its own transaction.
    await apps.candidate.send('armHold', { relation: 'publication', organizationId, customerTenantId: tenant.id,
      at: 'before-begin' })
    const readB = endpoints(ports.candidate).tenants(token)
    const parkedB = await apps.candidate.send('awaitHoldParked', { timeoutMs: 60_000 })
    assert.equal(parkedB.parked.at, 'before-begin')
    assert.equal(parkedB.parked.begun, null, 'parked before its fold ran')
    const rolledOld = await apps.released.send('releaseHold', { outcome: 'rollback' })
    assert.ok(rolledOld.transactionOpenMs < PRISMA_INTERACTIVE_TIMEOUT_MS, 'the failure is the injected rollback')
    await waitFor('the released outer attempt state commits FAILED',
      async () => (await syncStates()).get('LICENSES')?.status, (status) => status === 'FAILED', 3_000)
    const releasedB = await apps.candidate.send('releaseHold', { outcome: 'commit' })
    assert.ok(releasedB.transactionOpenMs < PRISMA_INTERACTIVE_TIMEOUT_MS,
      'the candidate transaction was released before its own timeout')
    notCurrent('ordering (b)', seen('candidate, ordering (b)', await readB), 'SOURCE_SUPERSEDED')
    context.diagnostic(`held-rollback: failed fold consumed ${folded}, pending after its rollback`
      + ` ${pendingAfterFailure}; ordering (b) candidate open ${releasedB.transactionOpenMs}ms`)

    const rolledBackPass = await oldRollback
    relayed('held-rollback', rolledBackPass, 'released')
    await verifyPass(apps.released, 'held-rollback', rolledBackPass.run, rollbackBaseline)
    const afterRollback = await licenceEvidence()
    assert.deepEqual(licence(afterRollback.rows, 'held-commit'), [], 'the committed values remain')
    assert.notDeepEqual(licence(afterRollback.rows, 'held-rollback'), [], 'the rolled-back values are not visible')
    assert.deepEqual(licenceSnapshot(afterRollback.snapshot?.payload, 'held-commit'), [])
    assert.equal(afterRollback.snapshot?.observedAt.getTime(), beforeRollback.snapshot?.observedAt.getTime())
    const outer = afterRollback.state
    assert.ok(outer !== undefined)
    assert.equal(outer.status, 'FAILED')
    assert.equal(outer.last_error_code, HAW70_ROLLBACK_REASON_CODE)
    assert.equal(outer.consecutive_failures, 1)
    assert.equal(outer.last_successful_at?.getTime(), beforeRollback.state?.last_successful_at?.getTime())
    const servedAfterRollback = current('candidate read after the failed pass',
      seen('candidate, after held-rollback', await endpoints(ports.candidate).tenants(token)))
    await pointed('after held-rollback', servedAfterRollback)

    // ================================================================
    // THE REVERT. Both APIs stop; the released start step runs against the
    // candidate schema; the schema, the history and the process table read
    // back unchanged; then a fresh released process serves and writes.
    // ================================================================
    for (const [label, app] of [['released', apps.released], ['candidate', apps.candidate]] as const) {
      assert.deepEqual((await app.send('outboundAttempts')).denied, [], `${label}: no denied destination`)
    }
    assert.deepEqual((await apps.candidate.send('graphActivity')).transitions, [{ from: null, to: 'admission' }])
    assert.deepEqual((await apps.released.send('graphActivity')).transitions, HAW70_WITNESS_PHASES.slice(0, 3)
      .map((phase, index) => ({ from: HAW70_WITNESS_PHASES[index - 1] ?? null, to: phase })))
    const fingerprintBefore = await schemaFingerprint(f.observer)
    const ledgerBefore = await migrationLedger(f.observer)
    const backendsBeforeStop = await applicationBackends(f.observer)
    // Recorded, not asserted: the pool closes idle clients after its idle timeout, so
    // an idle application can legitimately hold none at this instant.
    const candidateExit = await apps.candidate.stop()
    assert.deepEqual([candidateExit.code, candidateExit.signal], [0, null], 'the candidate drained and exited 0')
    const releasedExit = await apps.released.stop()
    assert.deepEqual([releasedExit.code, releasedExit.signal], [0, null], 'the released API drained and exited 0')
    assert.equal(processAlive(candidate.pid), false, 'the candidate process is gone')
    assert.equal(processAlive(released.pid), false, 'the released process is gone')
    await waitFor('every application backend closed after both stops', () => applicationBackends(f.observer),
      (pids) => pids.length === 0, 10_000)

    // THE RELEASED START STEP. The helper refuses before the spawn unless the
    // admission is issued and re-derives now, the receipt is issued for this
    // app root, and the staged config and migrations are the released bytes.
    const deployHome = mkdtempSync(join(SCRATCH, 'rollout-deploy-home-'))
    scratchDirectories.push(deployHome)
    // CLEANUP IS OBSERVED ON EVERY PATH. The start step may refuse before its
    // spawn, exit nonzero, time out or be killed; on each of those the deploy
    // process, any schema engine it left and the connections it held are read
    // and reported BEFORE the step's own outcome is asserted, so a failure
    // carries its cleanup evidence and that evidence never replaces it. The
    // observations themselves never throw: an unreadable process table or a
    // connection count that did not reach zero is recorded as such.
    let deploy: ReturnType<typeof runHaw70ReleasedMigrateDeploy> | undefined
    let deployRefusal: unknown = null
    try {
      deploy = runHaw70ReleasedMigrateDeploy({ admission, migrations: releasedMigrations, repositoryRoot,
        appRoot: releasedApp.appRoot, databaseUrl: admission.connection, home: deployHome })
    } catch (error) {
      deployRefusal = error
    }
    const spawnedPid = Number.isInteger(deploy?.pid) && (deploy?.pid ?? 0) > 0 ? deploy!.pid as number : null
    const deployCleanup = {
      pid: spawnedPid,
      alive: spawnedPid === null ? null : processAlive(spawnedPid),
      engines: schemaEngineProcesses(),
      backends: null as number[] | null,
      backendsError: null as string | null,
      // THE SCHEMA AND THE HISTORY, read back on every path too, before any
      // outcome is asserted: a deploy that failed after starting a migration
      // is the case whose readback matters most. Never thrown from here.
      fingerprint: null as Awaited<ReturnType<typeof schemaFingerprint>> | null,
      ledger: null as Awaited<ReturnType<typeof migrationLedger>> | null,
      readbackErrors: [] as string[],
    }
    try {
      deployCleanup.backends = await waitFor('the deploy released its connections', () => applicationBackends(f.observer),
        (pids) => pids.length === 0, 10_000)
    } catch (error) {
      deployCleanup.backendsError = (error as Error).message
      try { deployCleanup.backends = await applicationBackends(f.observer) } catch { deployCleanup.backends = null }
    }
    try { deployCleanup.fingerprint = await schemaFingerprint(f.observer) } catch (error) {
      deployCleanup.readbackErrors.push(`schema: ${describeHaw70Failure(error)}`)
    }
    try { deployCleanup.ledger = await migrationLedger(f.observer) } catch (error) {
      deployCleanup.readbackErrors.push(`history: ${describeHaw70Failure(error)}`)
    }
    const changedSections = deployCleanup.fingerprint === null ? null
      : Object.entries(fingerprintBefore.sections).filter(([section, before]) =>
        JSON.stringify(deployCleanup.fingerprint!.sections[section]) !== JSON.stringify(before)).map(([section]) => section)
    context.diagnostic(`released start step readback: schema ${changedSections === null ? 'unread'
      : changedSections.length === 0 ? 'unchanged' : `CHANGED in ${changedSections.join(',')}`}; history`
      + ` ${deployCleanup.ledger === null ? 'unread' : JSON.stringify(deployCleanup.ledger) === JSON.stringify(ledgerBefore)
        ? `unchanged (${deployCleanup.ledger.count} rows)` : `CHANGED (${ledgerBefore.count} -> ${deployCleanup.ledger.count} rows,`
          + ` newest ${deployCleanup.ledger.newest.join(',')})`}`
      + `${deployCleanup.readbackErrors.length === 0 ? '' : `; read errors: ${deployCleanup.readbackErrors.join('; ')}`}`)
    context.diagnostic(`released start step cleanup: pid ${deployCleanup.pid ?? 'none (no spawn)'}`
      + ` alive=${deployCleanup.alive ?? 'n/a'} schemaEngines=${deployCleanup.engines === null ? 'process table unread'
        : deployCleanup.engines.length} backends=${deployCleanup.backends === null ? 'unread'
        : deployCleanup.backends.length}${deployCleanup.backendsError === null ? '' : ` (${deployCleanup.backendsError})`}`)
    // THE PRIMARY OUTCOME FIRST: a refusal before the spawn is rethrown as
    // itself, after its cleanup evidence is on record.
    if (deployRefusal !== null) throw deployRefusal
    assert.ok(deploy !== undefined)
    context.diagnostic(`released start step: pid ${deploy.pid} status ${deploy.status}/${deploy.signal}`
      + ` ${deploy.durationMs}ms timedOut=${deploy.timedOut} error=${deploy.error ?? 'none'};`
      + ` staged ${deploy.staged.files} files, ${deploy.staged.migrations.count} migrations`
      + ` digest ${deploy.staged.migrations.treeDigest.slice(0, 16)}, config`
      + ` ${deploy.staged.config.map((entry) => `${entry.staged}=${entry.blob.slice(0, 12)}`).join(',')};`
      + ` stdout ${deploy.stdout.slice(-600).replace(/\s+/g, ' ')}`)
    if (deploy.status !== 0) {
      context.diagnostic(`released start step stderr: ${deploy.stderr.slice(-1200).replace(/\s+/g, ' ')}`)
    }
    assert.equal(deploy.status, 0, 'the released start step accepts the candidate history')
    assert.equal(deploy.signal, null)
    assert.equal(deploy.error, null)
    assert.equal(deploy.timedOut, false)
    assert.equal(deploy.output.stdoutDiscarded || deploy.output.stderrDiscarded, false)
    assert.equal(deploy.admission.releasedCommit, RELEASED)
    assert.equal(deploy.migrations.treeDigest, releasedMigrations.treeDigest)
    assert.equal(deploy.staged.migrations.treeDigest, releasedMigrations.treeDigest)
    // THEN THE CLEANUP, from the observations already taken.
    assert.equal(deployCleanup.alive, false, 'the deploy process exited')
    assert.ok(deployCleanup.engines !== null, 'the process table was read; an unread table is not an absence')
    assert.deepEqual(deployCleanup.engines, [], 'no schema engine outlived the deploy')
    assert.equal(deployCleanup.backendsError, null, 'the deploy released its connections')
    assert.deepEqual(deployCleanup.backends, [])
    // AND THE READBACK, from the observations already taken before the outcome.
    assert.deepEqual(deployCleanup.readbackErrors, [], 'the schema and the history were read back')
    const fingerprintAfter = deployCleanup.fingerprint!
    for (const [section, before] of Object.entries(fingerprintBefore.sections)) {
      assert.deepEqual(fingerprintAfter.sections[section], before, `the released start step changed ${section}`)
    }
    assert.equal(fingerprintAfter.digest, fingerprintBefore.digest, 'the candidate schema is unchanged')
    const ledgerAfter = deployCleanup.ledger!
    assert.deepEqual(ledgerAfter, ledgerBefore, 'the migration history is unchanged')
    assert.ok(ledgerBefore.count > releasedMigrations.count,
      'the candidate history strictly extends the released migrations, so the revert ran on the candidate schema')
    context.diagnostic(`revert readback: schema ${fingerprintAfter.digest.slice(0, 16)} unchanged`
      + ` (${Object.entries(fingerprintAfter.sections).map(([name, section]) => `${name}=${section.rows}`).join(' ')});`
      + ` history ${ledgerAfter.count} rows, newest ${ledgerAfter.newest.join(',')}, unchanged;`
      + ` backends before stop ${backendsBeforeStop.length}, after 0; schema engines 0`)

    // THE FRESH RELEASED PROCESS, admitted again immediately before its spawn.
    apps.reverted = await launch({ admission, role: 'released', appRoot: releasedApp.appRoot, receiptPath,
      schedulerSecret, secrets: secrets() })
    const reverted = await readyApp(apps.reverted, 'released', { port: ports.released, releasedSchema })
    assert.ok(![released.pid, candidate.pid].includes(reverted.pid), 'a fresh process')
    const declaredAgain = await apps.reverted.send('declareGraphScenario', { scenario: graph.scenario })
    assert.equal(declaredAgain.routes, compiled.routes.length)
    for (const phase of HAW70_WITNESS_PHASES) await apps.reverted.send('enterGraphPhase', { phase })
    token = await bearer(apps.reverted, revertSession)
    releasedShape('reverted released read', seen('reverted released, member',
      await endpoints(ports.released).tenants(token)))
    const revertBaseline = await syncStates()
    const beforeRevert = await licenceEvidence()
    const revertedPass = await requester('after-revert', 'released', apps.reverted)
    relayed('after-revert', revertedPass, 'released')
    await verifyPass(apps.reverted, 'after-revert', revertedPass.run, revertBaseline)
    const afterRevert = await licenceEvidence()
    assert.deepEqual(licence(afterRevert.rows, 'after-revert'), [])
    assert.deepEqual(licenceSnapshot(afterRevert.snapshot?.payload, 'after-revert'), [])
    assert.ok(later(afterRevert.state?.last_successful_at, beforeRevert.state?.last_successful_at),
      'the success clock advanced past the retained one')
    const revertedState = await reads.authority()
    assert.equal(revertedState.live, true)
    assert.ok(BigInt(revertedState.pending_invalidations) > 0n, 'the released writer invalidated the candidate pointer')
    assert.equal(revertedState.current_snapshot_id, null)
    const final = await apps.reverted.send('graphActivity')
    assert.deepEqual(final.transitions, HAW70_WITNESS_PHASES.map((phase, index) =>
      ({ from: HAW70_WITNESS_PHASES[index - 1] ?? null, to: phase })))
    assert.deepEqual(final.refusals, [])
    const outbound = await apps.reverted.send('outboundAttempts')
    assert.deepEqual(outbound.denied, [])
    assert.equal(outbound.attempts.some((attempt: any) => String(attempt.target).endsWith(graph.expected.domain)),
      false, 'DNS health stayed deferred')
    context.diagnostic(`after-revert: fresh released pid ${reverted.pid}; requester bytes`
      + ` ${cron.identity.files.map((file) => file.sha256.slice(0, 16)).join(',')} (released, identical at the candidate);`
      + ` pending ${revertedState.pending_invalidations}`)
  } catch (error) {
    primary = { error }
  } finally {
    try {
      await finishRollout({
        apps, primary, diagnostic: (line) => context.diagnostic(line), secrets: secrets(),
        cleanups: [
          { label: 'TLS endpoint close', run: () => forwarder?.close() },
          { label: 'fixture end', run: () => f.end() },
          { label: 'scratch removal', run: () => {
            for (const directory of scratchDirectories) rmSync(directory, { recursive: true, force: true })
          } },
        ],
      })
    } finally {
      rolloutBody.running = false
    }
  }
})

/**
 * PLANS FOR WHAT THE APPLICATION ACTUALLY SENT, replayed OUTSIDE the measured
 * request sequence and behind an explicit, server-enforced read-only boundary.
 *
 * WHY THE BOUNDARY. The list's own capture read calls `nextval` -- a sequence
 * allocation a ROLLBACK does not undo -- and other captured statements write
 * history, fold appends or take the protocol's locks. Replaying those with
 * ANALYZE would execute them again after the measured request, changing
 * fixture state and cache before later polls. So:
 *  - the replay runs only after every measured window has closed;
 *  - every replay statement runs inside BEGIN TRANSACTION READ ONLY, checked
 *    with SHOW, which the SERVER enforces: it refuses `nextval`, every write
 *    and EXPLAIN ANALYZE of a write. The transaction is always rolled back;
 *  - ANALYZE, which executes, is used ONLY for shapes positively identified as
 *    read-only: a SELECT or WITH with no data-modifying or locking keyword, no
 *    call written as a quoted identifier, and no call outside an explicit
 *    allowlist of read-only built-ins. Everything else -- writes, sequence
 *    allocation, the protocol functions, any unknown function -- gets a
 *    NON-EXECUTING plan (EXPLAIN without ANALYZE), and its cost is the
 *    driver's actual live measurement, never a replay;
 *  - the caller reads the sequences, the fleet's history and the
 *    organization's authority and append state before and after, and they
 *    must be unchanged.
 * Each shape keeps its original SQL identity (sha256 of the exact text), its
 * classification and why, and its plan. A plan that reports no memory is
 * UNKNOWN, never zero; an estimated plan reports none by construction. Values
 * are never printed.
 */
type ReplayClass = Haw70ReplayClass

type PlanSummary = {
  sqlSha256: string; label: string; verb: string; mode: 'analyze' | 'estimate' | 'utility'; reason: string
  unknownCalls: string[]; required: boolean; windows: string[]; count: number; rows: number; returned: number
  totalMs: number; maxMs: number; bytesRead: number; bytesWritten: number; values: 'recorded' | 'generic' | 'none'
  plan: null | { analyzed: boolean; rows: number; ms: number | null; sharedHit: number | null
    sharedRead: number | null; memoryKb: number | null; spills: string[]; totalCost: number }
  failure: string | null
}

/** One entry per distinct SQL text across the measured windows, live figures summed. */
function mergeShapes(windows: Array<{ label: string; shapes: any[] }>) {
  const merged = new Map<string, any>()
  for (const window of windows) {
    for (const shape of window.shapes) {
      const known = merged.get(shape.text)
      if (known === undefined) {
        merged.set(shape.text, { ...shape, windows: [window.label] })
        continue
      }
      for (const key of ['count', 'totalMs', 'rows', 'returned', 'bytesRead', 'bytesWritten']) known[key] += shape[key]
      known.maxMs = Math.max(known.maxMs, shape.maxMs)
      known.windows.push(window.label)
    }
  }
  return [...merged.values()]
}

async function replayPlans(observer: pg.Client, shapes: any[]): Promise<PlanSummary[]> {
  const summaries: PlanSummary[] = []
  for (const shape of shapes) {
    const text = String(shape.text)
    const classified: ReplayClass = classifyHaw70ReplayShape(text)
    const relations = [...new Set([...text.matchAll(/"public"\."([a-z_]+)"|public\.([a-z_]+)/g)]
      .map((match) => match[1] ?? match[2]))].slice(0, 4)
    const sideEffecting = /tenant_health_(begin_publication|publish_pointer)\s*\(/.test(text)
    const summary: PlanSummary = {
      sqlSha256: sha256(text), label: `${classified.verb} ${relations.join(',') || '-'}`, verb: classified.verb,
      mode: classified.mode, reason: classified.reason, unknownCalls: classified.unknownCalls,
      // THE SAME REQUIRED SET AS BEFORE: every read the list sent must plan.
      // What changed is HOW: executed only when positively read-only.
      required: (classified.verb === 'SELECT' || classified.verb === 'WITH') && !sideEffecting,
      windows: shape.windows ?? [], count: shape.count, rows: shape.rows, returned: shape.returned,
      totalMs: shape.totalMs, maxMs: shape.maxMs, bytesRead: shape.bytesRead, bytesWritten: shape.bytesWritten,
      values: shape.valuesRetained ? 'recorded' : 'none', plan: null, failure: null,
    }
    summaries.push(summary)
    if (classified.mode === 'utility') continue
    if (summary.mode === 'analyze' && !shape.valuesRetained) {
      summary.mode = 'estimate'
      summary.reason = 'positively read-only, but its parameters were not retained'
    }
    if (!shape.valuesRetained) summary.values = 'generic'
    await observer.query('BEGIN TRANSACTION READ ONLY')
    try {
      await observer.query("SET LOCAL statement_timeout = '30s'")
      const readOnly = String((await observer.query('SHOW transaction_read_only')).rows[0]?.transaction_read_only)
      // THE BOUNDARY IS A PRECONDITION, not a recorded failure: without it the
      // replay must not run at all.
      if (readOnly !== 'on') throw Object.assign(new Error('HAW70_REPLAY_NOT_READ_ONLY'), { boundary: true })
      const options = summary.mode === 'analyze' ? 'ANALYZE, BUFFERS, FORMAT JSON'
        : shape.valuesRetained ? 'FORMAT JSON' : 'GENERIC_PLAN, FORMAT JSON'
      // Values bound only when recorded; with none, the simple protocol carries
      // the placeholders to GENERIC_PLAN.
      const explained = shape.valuesRetained
        ? await observer.query({ text: `EXPLAIN (${options}) ${text}`, values: shape.firstValues ?? [] })
        : await observer.query(`EXPLAIN (${options}) ${text}`)
      const column = explained.rows[0]?.['QUERY PLAN']
      const entry = Array.isArray(column) ? column[0] : undefined
      if (entry === undefined || typeof entry.Plan !== 'object') throw new Error('no plan returned')
      const nodes: Array<Record<string, unknown>> = []
      const walk = (node: Record<string, unknown>) => {
        nodes.push(node)
        for (const child of (node.Plans as Array<Record<string, unknown>> | undefined) ?? []) walk(child)
      }
      walk(entry.Plan)
      const analyzed = summary.mode === 'analyze'
      const reports = analyzed ? nodes.flatMap((node) => [
        ...(node['Peak Memory Usage'] === undefined ? [] : [Number(node['Peak Memory Usage'])]),
        ...(node['Sort Space Used'] === undefined ? [] : [Number(node['Sort Space Used'])]),
      ]) : []
      summary.plan = {
        analyzed,
        rows: Number(analyzed ? entry.Plan['Actual Rows'] : entry.Plan['Plan Rows']),
        ms: analyzed ? Number(entry['Execution Time']) : null,
        sharedHit: analyzed ? Number(entry.Plan['Shared Hit Blocks'] ?? 0) : null,
        sharedRead: analyzed ? Number(entry.Plan['Shared Read Blocks'] ?? 0) : null,
        memoryKb: reports.length === 0 ? null : Math.max(...reports),
        spills: analyzed ? nodes.flatMap((node) => [
          ...(node['Sort Space Type'] === 'Disk' ? [`${String(node['Node Type'])} sorted on disk`] : []),
          ...(node['Hash Batches'] !== undefined && Number(node['Hash Batches']) > 1
            ? [`${String(node['Node Type'])} batched a hash`] : []),
        ]) : [],
        totalCost: Number(entry.Plan['Total Cost']),
      }
    } catch (error) {
      if ((error as { boundary?: boolean })?.boundary === true) throw error
      summary.failure = `${summary.mode} refused: ${String((error as { code?: unknown })?.code
        ?? (error as Error)?.name)}`
    } finally {
      await observer.query('ROLLBACK')
    }
  }
  return summaries
}

test('HAW-70 the authenticated tenant list at 1,001 authorized tenants, measured in the candidate process',
  { skip: !RUN, timeout: 360_000 }, async (context) => {
    assert.equal(rolloutBody.running, false, 'the rollout test timed out and its body, cleanup included, is still'
      + ' running; the fleet test will not share its ports or fixture database with it')
    assert.match(RELEASED, HEX40)
    assert.match(CANDIDATE, HEX40)
    assert.equal(assertDisposableTestDatabase().port, '5432')
    const ceilings = readCeilings()
    const FLEET = 1_001
    const NOISY = 32
    const QUIET_WITH_EVENTS = 64
    const RENAMED = 50
    const ports = {
      released: Number(process.env.HAW70_WITNESS_API_PORT),
      candidate: Number(process.env.HAW70_WITNESS_CANDIDATE_API_PORT),
    }
    const releasedApp = materializeHaw70ReleasedApp({ repositoryRoot, releasedCommit: RELEASED,
      candidateCommit: CANDIDATE, entryPoints: ENTRY_POINTS, scratchParent: join(SCRATCH, 'fleet-released-app') })
    const receiptPath = join(releasedApp.outputRoot, 'receipt.json')
    const releasedSchema = releasedApp.receipt.generatedClient.schema.sha256
    const candidateGit = realHaw70CandidateGit(repositoryRoot)
    const candidateSource = verifyHaw70CandidateWorktree({ repositoryRoot, commit: CANDIDATE, git: candidateGit })
    const candidateClient = deriveHaw70CandidateClient({ repositoryRoot, commit: CANDIDATE,
      scratchParent: join(SCRATCH, 'fleet-candidate-client'), git: candidateGit })
    const admission = admit(releasedApp.receipt)
    const schedulerSecret = `haw70-fleet-${randomUUID()}${randomUUID()}`.slice(0, 48)
    const tokens: string[] = []
    const f = await openFixture(context)
    const secrets = () => [schedulerSecret, ...tokens, ...f.identifiers()]
    const apps: Record<'issuer' | 'candidate', Haw70ReleasedAppClient | undefined> =
      { issuer: undefined, candidate: undefined }
    let primary: { error: unknown } | undefined
    try {
      await f.connect()
      const organizationId = await f.organization('HAW70 fleet')
      const foreignId = await f.organization('HAW70 foreign fleet')
      const subject = await f.member(organizationId)
      // THE FLEET, one statement each; the per-row trigger gives every tenant
      // its own authority. A foreign organization the member cannot see sits
      // beside it with its own noise.
      const fleet = async (organization: string, count: number, prefix: string) => (await f.observer.query(
        `INSERT INTO customer_tenants (id, organization_id, microsoft_tenant_id, display_name, updated_at)
         SELECT gen_random_uuid(), $1::uuid, gen_random_uuid(), $3 || lpad(n::text, 4, '0'), now()
           FROM generate_series(1, $2::int) AS n`, [organization, count, prefix])).rowCount
      assert.equal(await fleet(organizationId, FLEET, 'HAW70 fleet '), FLEET)
      assert.equal(await fleet(foreignId, 5, 'HAW70 foreign '), 5)
      // NOISY tenants hold 501 events in the last day -- one past the reader's
      // 500-per-tenant cap -- QUIET ones hold three, the rest none.
      const noise = async (organization: string, offset: number, tenants: number, events: number) => (await f.observer.query(
        `WITH chosen AS (SELECT id FROM customer_tenants WHERE organization_id = $1::uuid
                          ORDER BY display_name OFFSET $2 LIMIT $3)
         INSERT INTO directory_audit_logs (id, organization_id, customer_tenant_id, microsoft_audit_id,
                                           event_date_time, activity_display_name, raw, expires_at)
         SELECT gen_random_uuid(), $1::uuid, chosen.id, 'haw70-fleet-' || chosen.id::text || '-' || n,
                now() - make_interval(secs => n * 60), 'HAW-70 fleet noise', '{}'::jsonb, now() + interval '2 days'
           FROM chosen CROSS JOIN generate_series(1, $4::int) AS n`,
      [organization, offset, tenants, events])).rowCount
      assert.equal(await noise(organizationId, 0, NOISY, 501), NOISY * 501)
      assert.equal(await noise(organizationId, NOISY, QUIET_WITH_EVENTS, 3), QUIET_WITH_EVENTS * 3)
      assert.equal(await noise(foreignId, 0, 1, 501), 501)
      const idsOf = async (organization: string) => new Set<string>((await f.observer.query(
        'SELECT id::text AS id FROM customer_tenants WHERE organization_id = $1::uuid', [organization])).rows
        .map((row: any) => String(row.id)))
      const authorized = await idsOf(organizationId)
      const foreign = await idsOf(foreignId)
      assert.equal(authorized.size, FLEET)
      const fleetHistory = async () => (await f.observer.query(
        `SELECT count(*) FILTER (WHERE source_incarnation IS NOT NULL)::int AS tagged,
                count(*) FILTER (WHERE source_incarnation IS NULL)::int AS untagged
           FROM tenant_health_snapshots WHERE organization_id = $1::uuid`, [organizationId])).rows[0]
      const foreignState = async () => {
        const { rows } = await f.observer.query(
          `SELECT state.customer_tenant_id::text AS id, state.source_revision::text AS revision,
                  state.pending_invalidations::text AS pending, state.current_snapshot_id::text AS pointer,
                  (SELECT count(*)::int FROM tenant_health_snapshots history
                    WHERE history.organization_id = state.organization_id
                      AND history.customer_tenant_id = state.customer_tenant_id) AS history
             FROM tenant_health_source_authority_state state WHERE state.organization_id = $1::uuid ORDER BY 1`,
          [foreignId])
        return { scopes: rows.length, history: rows.reduce((sum: number, row: any) => sum + row.history, 0),
          digest: sha256(JSON.stringify(rows)) }
      }
      const foreignBefore = await foreignState()
      assert.equal(foreignBefore.scopes, 5)
      assert.equal(foreignBefore.history, 0)

      // THE ISSUER (released, which owns it) AND THE MEASURED CANDIDATE.
      const session = f.ownConsoleSession(subject)
      apps.issuer = await launch({ admission, role: 'released', appRoot: releasedApp.appRoot, receiptPath,
        schedulerSecret, secrets: secrets() })
      await readyApp(apps.issuer, 'released', { port: ports.released, releasedSchema })
      apps.candidate = await launch({ admission, role: 'candidate', appRoot: join(repositoryRoot, 'backend'),
        receiptPath, schedulerSecret, secrets: secrets(), candidateClientDigest: candidateClient.client.digest })
      const candidate = await readyApp(apps.candidate, 'candidate', { port: ports.candidate, releasedSchema,
        candidateClient: candidateClient.client.digest, candidateSource: candidateSource.digest })
      const minted = await apps.issuer.send('mintIdentity', { subject: session.subject, sessionId: session.sessionId,
        email: `${session.subject}@example.test` })
      tokens.push(minted.token)
      const authorization = `Bearer ${minted.token}`
      const measured = apps.candidate
      const mib = (bytes: number) => (bytes / 1048576).toFixed(1)

      /**
       * ONE MEASURED WINDOW: the candidate's own statements, pool and memory
       * from captureBegin to captureEnd, around `concurrent` simultaneous
       * authenticated requests, with history read before and after.
       *
       * EVERY ISSUED REQUEST SETTLES before the window closes -- a failure of
       * one does not leave the others running into the next window -- and the
       * window closes only on DRAINED work: the driver holds it open until no
       * captured statement is in flight and no pool checkout is out. A request
       * failure is the primary error; a close failure is reported only when
       * every request succeeded.
       */
      const poll = async (label: string, concurrent: number, gateCurrency: boolean) => {
        const historyBefore = await fleetHistory()
        await measured.send('captureBegin', { label })
        const outcomes = await Promise.allSettled(Array.from({ length: concurrent },
          () => measuredGet(ports.candidate, authorization, ceilings.apiTimeoutMs * 4)))
        let capture: any
        let closeFailure: unknown = null
        try {
          capture = await measured.send('captureEnd', { drainMs: 10_000, quietMs: 50 })
        } catch (error) {
          closeFailure = error
        }
        const rejected = outcomes.filter((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected')
        if (rejected.length > 0) {
          // THE CLOSE IS EVIDENCE TOO: whether server work was still out when a
          // request failed is exactly what this window exists to show. It is
          // reported, and the request failures stay the primary error.
          context.diagnostic(`fleet ${label}: ${rejected.length} request(s) failed; close ${closeFailure !== null
            ? `failed: ${describeHaw70Failure(closeFailure, tokens)}`
            : `drained=${capture.closure.drained} waited=${capture.closure.waitedMs.toFixed(0)}ms`
              + ` inFlight=${capture.closure.inFlightAtClose} checkedOut=${capture.closure.checkedOutAtClose}`
              + ` issued=${capture.closure.statementsIssued} recorded=${capture.closure.statementsRecorded}`}`)
          throw new AggregateError(rejected.map((outcome) => outcome.reason),
            `${label}: ${rejected.length} of ${concurrent} issued requests failed; all ${outcomes.length} settled`)
        }
        if (closeFailure !== null) throw closeFailure
        const responses = outcomes.map((outcome) => (outcome as PromiseFulfilledResult<Measured>).value)
        // The counts first, so a failed close names what was still out.
        assert.equal(capture.closure.inFlightAtClose, 0, `${label}: no captured statement in flight at the close`)
        assert.equal(capture.closure.checkedOutAtClose, 0, `${label}: no pool checkout out at the close`)
        assert.equal(capture.closure.drained, true, `${label}: the window closed on drained work, quiet for`
          + ` ${capture.closure.quietMs} ms (waited ${capture.closure.waitedMs.toFixed(0)} ms)`)
        assert.equal(capture.closure.statementsIssued, capture.closure.statementsRecorded,
          `${label}: every statement issued through the wrapped client completed inside the window`)
        assert.equal(capture.closure.accounted, true, `${label}: the shape table holds every completed statement`)
        const historyAfter = await fleetHistory()
        const delta = { tagged: historyAfter.tagged - historyBefore.tagged,
          untagged: historyAfter.untagged - historyBefore.untagged }
        let unavailable = 0
        let notCurrent = 0
        const auditStatuses = new Map<string, number>()
        for (const response of responses) {
          assert.equal(response.status, 200, `${label}: served`)
          assert.ok(response.latencyMs < ceilings.apiTimeoutMs,
            `${label}: ${response.latencyMs.toFixed(0)} ms exceeds the console's own ${ceilings.apiTimeoutMs} ms timeout`)
          const rows = response.body?.tenants
          assert.ok(Array.isArray(rows), `${label}: a tenant list`)
          assert.equal(rows.length, FLEET, `${label}: exactly the authorized fleet`)
          const ids = new Set(rows.map((row: any) => String(row.id)))
          assert.equal(ids.size, FLEET, `${label}: each tenant once`)
          assert.equal([...ids].every((id) => authorized.has(id)), true, `${label}: only authorized tenants`)
          assert.equal([...ids].some((id) => foreign.has(id)), false, `${label}: no foreign tenant`)
          assert.equal(new Set(rows.map((row: any) => row.evaluatedAt)).size, 1, `${label}: one assessment time`)
          for (const row of rows) {
            const status = String(row.auditEvidence?.status)
            auditStatuses.set(status, (auditStatuses.get(status) ?? 0) + 1)
            if (row.sourceAuthority?.current === true) continue
            notCurrent += 1
            if (row.sourceAuthority?.reason === 'PUBLICATION_UNAVAILABLE') unavailable += 1
            assert.notEqual(row.overallStatus, 'HEALTHY', `${label}: a non-current row is never healthy`)
            assert.ok(row.attention.some((item: any) => item.key === SOURCE_AUTHORITY_LIMITATION_KEY))
          }
        }
        if (gateCurrency) assert.equal(notCurrent, 0, `${label}: every sequential row is current`)
        assert.equal(capture.pool.configuredMax, ceilings.poolMax, `${label}: the live pool is the configured one`)
        // RECORDED, NOT A PRESSURE GATE: pg-pool itself never hands out more
        // than its maximum. Contention is recorded as the queue ahead of each
        // checkout and the longest checkout wait, and is not gated.
        assert.ok(capture.pool.peakCheckedOut <= ceilings.poolMax, `${label}: checkouts bounded by the configured pool`)
        assert.equal(capture.pool.connectErrors, 0, `${label}: no connection failed`)
        assert.equal(capture.pool.checkedOutAtEnd, 0, `${label}: every checkout returned`)
        assert.equal(capture.database.statementsUnshaped, 0, `${label}: every statement was recorded`)
        assert.equal(capture.database.uninstrumented, 0, `${label}: no statement bypassed the observer`)
        // A SAMPLED PEAK (every 20 ms): a higher instant between samples is not seen.
        const growthMiB = (capture.memory.sampledPeak.rss - capture.memory.baseline.rss) / 1048576
        assert.ok(growthMiB <= ceilings.rssGrowthMiB,
          `${label}: sampled RSS grew ${growthMiB.toFixed(1)} MiB, above the existing ${ceilings.rssGrowthMiB} MiB envelope`)
        let historyReads = 0
        let historyWrites = 0
        for (const shape of capture.shapes) {
          if (!/"tenant_health_snapshots"/.test(shape.text)) continue
          if (/^\s*SELECT/i.test(shape.text)) historyReads += shape.count
          else if (/^\s*INSERT/i.test(shape.text)) historyWrites += shape.count
        }
        // FOUR SEPARATE LEDGERS, never summed into one another: the HTTP
        // responses (body and the client socket), the database traffic the
        // candidate's own client saw, the pool, and SAMPLED process memory.
        context.diagnostic(`fleet ${label}: http issued=${concurrent} settled=${outcomes.length} [${responses.map(
          (response) => `${response.status} ${response.latencyMs.toFixed(0)}ms body=${response.payloadBytes}B`
          + ` clientSocketIn=${response.socketRead}B clientSocketOut=${response.socketWritten}B`
          + ` encoding=${response.contentEncoding ?? 'identity'}`
          + ` framing=${response.contentLength === null ? `chunked:${response.transferEncoding}` : 'length'}`).join(' | ')}];`
          + ` db statements=${capture.database.statementCount} shapes=${capture.database.distinctShapes}`
          + ` dbSocketIn=${capture.database.socketBytesRead}B dbSocketOut=${capture.database.socketBytesWritten}B`
          + ` peakInFlight=${capture.database.peakInFlight}; close drained=${capture.closure.drained}`
          + ` waited=${capture.closure.waitedMs.toFixed(0)}ms inFlight=${capture.closure.inFlightAtClose}`
          + ` checkedOut=${capture.closure.checkedOutAtClose} issued=${capture.closure.statementsIssued}`
          + ` accounted=${capture.closure.accounted}`
          + ` (${capture.closure.statementsShaped}+${capture.closure.statementsUnshaped}/${capture.closure.statementsRecorded});`
          + ` pool max=${capture.pool.configuredMax} peakOut=${capture.pool.peakCheckedOut}`
          + ` queuedAhead=${capture.pool.peakWaiting} checkoutWait=${capture.pool.peakCheckoutWaitMs.toFixed(1)}ms`
          + ` peakTotal=${capture.pool.peakTotal}`
          + ` checkouts=${capture.pool.connectRequests} backends=${capture.pool.backendPids.length};`
          + ` memory sampled every ${capture.memory.sampleIntervalMs}ms x${capture.memory.samples}:`
          + ` rss ${mib(capture.memory.baseline.rss)}->${mib(capture.memory.sampledPeak.rss)}MiB (+${growthMiB.toFixed(1)})`
          + ` heapUsed ${mib(capture.memory.baseline.heapUsed)}->${mib(capture.memory.sampledPeak.heapUsed)}MiB;`
          + ` live history rows tagged +${delta.tagged} untagged +${delta.untagged},`
          + ` live history statements read=${historyReads} write=${historyWrites}; notCurrent=${notCurrent}`
          + ` publicationUnavailable=${unavailable}; audit ${[...auditStatuses].map(([key, n]) => `${key}=${n}`).join(',')}`)
        return { label, capture, delta, unavailable, notCurrent }
      }

      // POLL 1 PUBLISHES EVERY SCOPE: one tagged row each, all current.
      const first = await poll('poll 1, publish', 1, true)
      assert.deepEqual(first.delta, { tagged: FLEET, untagged: 0 }, 'one history row per authorized scope')
      // POLL 2 DEDUPES: nothing moved, so nothing is written and all stay current.
      const second = await poll('poll 2, unchanged', 1, true)
      assert.deepEqual(second.delta, { tagged: 0, untagged: 0 }, 'an unchanged fleet writes no history')
      // A SOURCE CHANGE ON A SUBSET republishes exactly that subset.
      assert.equal((await f.observer.query(
        `UPDATE customer_tenants SET display_name = display_name || ' (renamed)'
          WHERE id IN (SELECT id FROM customer_tenants WHERE organization_id = $1::uuid
                        ORDER BY display_name OFFSET 100 LIMIT $2)`, [organizationId, RENAMED])).rowCount, RENAMED)
      const third = await poll('poll 3, subset changed', 1, true)
      assert.deepEqual(third.delta, { tagged: RENAMED, untagged: 0 }, 'exactly the changed scopes republish')
      // TWO AT ONCE: bounded by the same pool; non-currency is recorded, not gated.
      const pair = await poll('concurrent pair', 2, false)
      // ISOLATION: the foreign organization was neither served nor touched.
      assert.deepEqual(await foreignState(), foreignBefore, 'the foreign scopes are untouched')

      // ================================================================
      // THE PLAN REPLAY, A SEPARATE PHASE AFTER EVERY MEASURED WINDOW. Its
      // effects are accounted on their own ledger, read before and after:
      // every public sequence, the fleet's history and the organization's
      // authority and append state. Nothing it ran may change any of them.
      // ================================================================
      const replayLedger = async () => ({
        sequences: (await f.observer.query(
          `SELECT sequencename::text AS name, last_value::text AS value FROM pg_sequences
            WHERE schemaname = 'public' ORDER BY 1`)).rows,
        history: await fleetHistory(),
        protocol: (await f.observer.query(
          `SELECT md5(coalesce(string_agg(row_to_json(state)::text, ',' ORDER BY state.customer_tenant_id), '')) AS authority,
                  (SELECT count(*)::int FROM tenant_health_source_invalidations
                    WHERE organization_id = $1::uuid) AS appends
             FROM tenant_health_source_authority_state AS state WHERE state.organization_id = $1::uuid`,
          [organizationId])).rows[0],
      })
      const beforeReplay = await replayLedger()
      assert.ok(beforeReplay.sequences.some((sequence: any) => sequence.name === 'tenant_health_observation_sequence'
        && sequence.value !== null), 'the observation sequence is readable, so its accounting is not vacuous')
      const windows = [first, second, third, pair].map((window) => ({ label: window.label, shapes: window.capture.shapes }))
      const plans = await replayPlans(f.observer, mergeShapes(windows))
      const afterReplay = await replayLedger()
      assert.deepEqual(afterReplay.sequences, beforeReplay.sequences, 'the replay allocated no sequence value')
      assert.deepEqual(afterReplay.history, beforeReplay.history, 'the replay wrote no history')
      assert.deepEqual(afterReplay.protocol, beforeReplay.protocol, 'the replay changed no authority or append')
      for (const plan of plans) {
        context.diagnostic(`plan ${plan.sqlSha256.slice(0, 12)} ${plan.label} [${plan.mode}: ${plan.reason}${
          plan.unknownCalls.length === 0 ? '' : ` ${plan.unknownCalls.join(',')}`}] windows=${plan.windows.length}`
          + ` live x${plan.count} rows=${plan.rows} returned=${plan.returned} ${plan.totalMs.toFixed(1)}ms`
          + ` max=${plan.maxMs.toFixed(1)}ms dbIn=${plan.bytesRead}B dbOut=${plan.bytesWritten}B; values=${plan.values};`
          + ` ${plan.plan === null ? `unplanned (${plan.failure ?? 'utility'})` : plan.plan.analyzed
            ? `analyzed rows=${plan.plan.rows} ms=${plan.plan.ms?.toFixed(2)} hit=${plan.plan.sharedHit}`
              + ` read=${plan.plan.sharedRead} memoryKb=${plan.plan.memoryKb === null
                ? 'unknown (no node reported memory)' : plan.plan.memoryKb}`
              + ` spills=${plan.plan.spills.length === 0 ? 'none' : plan.plan.spills.join('/')}`
            : `estimated rows=${plan.plan.rows} cost=${plan.plan.totalCost} memoryKb=unknown (not executed)`}`)
      }
      const analyzed = plans.filter((plan) => plan.mode === 'analyze')
      context.diagnostic(`plan coverage: ${plans.length} shapes, ${analyzed.length} analyzed,`
        + ` ${plans.filter((plan) => plan.mode === 'estimate').length} estimated,`
        + ` ${plans.filter((plan) => plan.mode === 'utility').length} utility,`
        + ` ${plans.filter((plan) => plan.failure !== null).length} refused`)
      assert.ok(analyzed.length > 0, 'at least one positively read-only shape was executed, so the memory gate is not vacuous')
      for (const plan of analyzed) {
        // A refusal here means the classifier called a statement read-only and
        // the SERVER disagreed: nothing executed, and the classifier is wrong.
        assert.equal(plan.failure, null, `${plan.label} ${plan.sqlSha256.slice(0, 12)}: a positively read-only shape must execute`)
        assert.deepEqual(plan.plan?.spills, [], `${plan.label}: no read spilled to disk`)
        // The publication suite's ceiling over REPORTED plan memory; unreported is unknown.
        if (plan.plan?.memoryKb !== null && plan.plan?.memoryKb !== undefined) {
          assert.ok(plan.plan.memoryKb < ceilings.planMemoryMiB * 1024, `${plan.label}: reported plan memory ${plan.plan.memoryKb} kB is not below the publication suite's ${ceilings.planMemoryMiB} MiB`)
        }
      }
      for (const plan of plans.filter((entry) => entry.required)) {
        assert.equal(plan.failure, null, `${plan.label} ${plan.sqlSha256.slice(0, 12)}: every read the list sent must plan`)
        assert.ok(plan.plan !== null, `${plan.label}: planned, executed or not`)
      }
      // AND THE LIST MADE NO PROVIDER CALL AND REACHED NO DENIED DESTINATION.
      const activity = await measured.send('graphActivity')
      assert.deepEqual(activity.beforeScenario, [], 'the tenant list made no provider request')
      assert.deepEqual((await measured.send('outboundAttempts')).denied, [])
      context.diagnostic(`fleet summary: candidate pid ${candidate.pid} build ${CANDIDATE}; ceilings`
        + ` latency<${ceilings.apiTimeoutMs}ms pool<=${ceilings.poolMax} rssGrowth<=${ceilings.rssGrowthMiB}MiB reportedPlanMemory<${ceilings.planMemoryMiB}MiB;`
        + ` concurrent pair notCurrent=${pair.notCurrent} publicationUnavailable=${pair.unavailable}`
        + ` history +${pair.delta.tagged}; foreign untouched`)
    } catch (error) {
      primary = { error }
    } finally {
      await finishRollout({
        apps, primary, diagnostic: (line) => context.diagnostic(line), secrets: secrets(),
        cleanups: [{ label: 'fixture end', run: () => f.end() }],
      })
    }
  })
