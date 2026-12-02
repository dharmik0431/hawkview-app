import assert from 'node:assert/strict'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { join, resolve } from 'node:path'
import test from 'node:test'
import pg from 'pg'
import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from '../generated/prisma/client.js'
import { publishManagedAuthority } from '../microsoft/managed-connector-authority.js'
import { assertDisposableTestDatabase } from '../prisma/native-alert-test-database.js'
import { materializeHaw70ReleasedApp } from '../../scripts/haw70-released-app-materializer.mjs'

/**
 * OLD AND NEW APPLICATIONS, ONE MIGRATED SCHEMA.
 *
 * The released application runs as its own process, from exact released Git
 * blobs, with the client generated from the RELEASED schema -- because a
 * deployed old process does not acquire a candidate-generated client when the
 * database migrates. The candidate application runs in this process. Both talk
 * to the same disposable database, which carries the candidate migrations.
 *
 * The old side reaches the protocol only through triggers: released main has no
 * serving or publication module at all. That is the compatibility claim, and
 * this witness exercises it through actual authenticated HTTP and actual
 * token-verified scheduled admission rather than through hand-written DML.
 */

const RUN = process.env.HAWKVIEW_RUN_DATABASE_INTEGRATION_TESTS === '1'
  && process.env.HAWKVIEW_HAW70_MIXED_VERSION_WITNESS === '1'
// THE SHARED DISPOSABLE BOUNDARY decides the target. Every registered database
// suite must import and invoke it, and it refuses anything that is not the
// disposable fixture -- so the witness cannot reach a long-lived database even
// if DATABASE_URL said otherwise.
const URL_ = RUN ? assertDisposableTestDatabase().toString() : undefined
const RELEASED = process.env.HAWKVIEW_HAW70_RELEASED_COMMIT ?? ''
const HTTP_PORT = Number(process.env.HAW70_WITNESS_HTTP_PORT ?? 38080)
const SCRATCH = process.env.HAW70_WITNESS_SCRATCH ?? '/tmp'
const repositoryRoot = resolve(import.meta.dirname, '..', '..', '..')

// The closure must reach the REAL factory and the REAL module graph, because
// the harness boots `createHawkviewApp` -- the only NestFactory.create call in
// the codebase, whose module parameter exists so a test boots through the same
// factory, options and middleware order.
const ENTRY_POINTS = [
  'backend/src/bootstrap.ts',
  'backend/src/auth/auth.module.ts',
  'backend/src/prisma/prisma.module.ts',
  'backend/src/tenants/tenants.module.ts',
]

/** How the released application ended, however it ended. */
type ReleasedExit = { code: number | null; signal: string | null; stderr: string }

/** One line-protocol conversation with the released application. */
class ReleasedApplication {
  private readonly pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>()
  private next = 1
  /** Recorded whenever the child ends, however it ends. */
  exit: ReleasedExit | undefined
  spawnError: Error | undefined
  exitLatch: (() => void) | undefined
  private constructor(private readonly child: ChildProcessWithoutNullStreams) {}

  static async start(appRoot: string, receiptPath: string, schedulerSecret: string) {
    const child = spawn(process.execPath,
      ['--import', 'tsx', join(repositoryRoot, 'backend', 'scripts', 'haw70-released-app-driver.mjs'),
        '--app-root', appRoot, '--receipt', receiptPath],
      { cwd: appRoot, stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, SCHEDULER_SHARED_SECRET: schedulerSecret } }) as ChildProcessWithoutNullStreams
    const application = new ReleasedApplication(child)
    createInterface({ input: child.stdout }).on('line', (line) => application.receive(line))
    const stderr: string[] = []
    child.stderr.on('data', (chunk) => { stderr.push(String(chunk)) })
    // THE EXIT IS LATCHED FROM SPAWN. Attaching a close listener inside stop()
    // misses a child that had already exited, and a child that closes DURING
    // the awaited shutdown. The outcome is recorded whenever it happens and
    // stop() consumes the latch rather than racing it. Nothing here claims an
    // ordering between the synchronous stdin.end() and listener setup, because
    // the latch is already in place before either.
    child.once('close', (code, signal) => {
      application.exit = { code, signal, stderr: stderr.join('').slice(-1200) }
      application.exitLatch?.()
      for (const waiter of application.pending.values()) {
        waiter.reject(new Error(`released application closed ${code}/${signal}: ${
          stderr.join('').slice(-900)}`))
      }
      application.pending.clear()
    })
    child.once('error', (error) => {
      application.spawnError = error
      application.exitLatch?.()
    })
    return application
  }

  private receive(line: string) {
    let message: { id?: number; ok?: boolean; result?: unknown; error?: string }
    try { message = JSON.parse(line) } catch { return }
    const waiter = typeof message.id === 'number' ? this.pending.get(message.id) : undefined
    if (!waiter) return
    this.pending.delete(message.id as number)
    if (message.ok) waiter.resolve(message.result)
    else waiter.reject(new Error(String(message.error)))
  }

  /**
   * Bounded, and REFUSED OUTRIGHT once the child is gone. A command written to
   * a closed stdin would otherwise sit until its timeout and report a hang,
   * when the real cause -- the child already ended, with its own status and
   * stderr -- is already known.
   */
  send(op: string, payload: Record<string, unknown> = {}, timeoutMs = 120_000): Promise<any> {
    if (this.spawnError) return Promise.reject(this.spawnError)
    if (this.exit) {
      return Promise.reject(new Error(`the released application has already closed ${
        this.exit.code}/${this.exit.signal}, so ${op} cannot be answered: ${this.exit.stderr}`))
    }
    if (this.child.stdin.destroyed || this.child.stdin.writableEnded) {
      return Promise.reject(new Error(`the released application's input is closed, so ${op} cannot be sent`))
    }
    const id = this.next++
    const promise = new Promise<any>((resolveValue, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`released application did not answer ${op} within ${timeoutMs} ms`))
      }, timeoutMs)
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolveValue(value) },
        reject: (error) => { clearTimeout(timer); reject(error) },
      })
    })
    this.child.stdin.write(`${JSON.stringify({ id, op, ...payload })}\n`)
    return promise
  }

  /**
   * Bounded close that PROPAGATES failure. Suppressing the child's shutdown
   * error and resolving straight after SIGKILL turned an incomplete drain into
   * a pass, and a kill signal is not observed drain.
   */
  async stop() {
    if (this.spawnError) throw this.spawnError
    let failure: Error | undefined
    // A child that has already closed cannot answer, and asking is not a
    // failure of the drain.
    if (!this.exit) {
      try {
        await this.send('shutdown', {}, 60_000)
      } catch (error) {
        failure = error instanceof Error ? error : new Error(String(error))
      }
    }
    const ended: ReleasedExit | undefined = this.exit
      ?? await new Promise<ReleasedExit | undefined>((resolveExit) => {
      if (this.exit) { resolveExit(this.exit); return }
      this.child.stdin.end()
      // BOUNDED REAP: terminate, then kill, then wait for the ACTUAL close
      // rather than resolving on having sent a signal.
      const term = setTimeout(() => this.child.kill('SIGTERM'), 20_000)
      const kill = setTimeout(() => this.child.kill('SIGKILL'), 40_000)
      const give = setTimeout(() => resolveExit(this.exit), 60_000)
      this.exitLatch = () => { clearTimeout(term); clearTimeout(kill); clearTimeout(give)
        resolveExit(this.exit) }
    })
    if (this.spawnError) throw this.spawnError
    if (failure) throw failure
    assert.ok(ended, 'the released application never closed within its bound')
    assert.equal(ended.code, 0,
      `the released application closed ${ended.code}/${ended.signal} rather than draining cleanly: ${
        ended.stderr}`)
    return ended
  }
}

/**
 * ACTUAL requests, against the topology the driver reports, through the real
 * `/api` routes and the real global guard. The parent never fabricates an
 * identity: it asks the driver to mint a signed one.
 */
function endpoints(topology: { apiPort: number }) {
  const base = `http://127.0.0.1:${topology.apiPort}`
  return {
    tenants: async (authorization?: string) => {
      const response = await fetch(`${base}/api/tenants`,
        { headers: authorization === undefined ? {} : { authorization } })
      const text = await response.text()
      return { status: response.status, body: text.length > 0 ? JSON.parse(text) : undefined }
    },
    scheduled: async (authorization?: string) => {
      const response = await fetch(`${base}/api/internal/sync/due-tenants`,
        { method: 'POST', headers: authorization === undefined ? {} : { authorization } })
      const text = await response.text()
      return { status: response.status, body: text.length > 0 ? JSON.parse(text) : undefined }
    },
  }
}

async function fixture(context: { diagnostic: (message: string) => void }) {
  const observer = new pg.Client({ connectionString: URL_!, statement_timeout: 25_000 })
  await observer.connect()
  const organizationId = randomUUID()
  const tenantId = randomUUID()
  // A UUID subject, because the released verifier requires one.
  const subject = randomUUID()
  await observer.query(`INSERT INTO organizations (id, name, slug, status, created_at, updated_at)
    VALUES ($1, 'HAW70 mixed', $2, 'ACTIVE', now(), now())`, [organizationId, `haw70-${organizationId.slice(0, 8)}`])
  const userId = randomUUID()
  await observer.query(`INSERT INTO users (id, auth_provider_user_id, email, created_at, updated_at)
    VALUES ($1, $2, $3, now(), now())`, [userId, subject, `${subject}@example.test`])
  await observer.query(`INSERT INTO organization_memberships
      (id, organization_id, user_id, role, status, created_at, updated_at)
    VALUES ($1, $2, $3, 'OWNER', 'ACTIVE', now(), now())`, [randomUUID(), organizationId, userId])
  // ELIGIBLE AND DUE. Released selection and collection require the tenant
  // ACTIVE, its organization ACTIVE and its connection CONNECTED; the previous
  // fixture left the tenant at its PENDING default with no connection at all,
  // so `admitted: true` and `live: true` were satisfied by no work happening.
  await observer.query(`INSERT INTO customer_tenants
      (id, organization_id, microsoft_tenant_id, display_name, status, created_at, updated_at)
    VALUES ($1, $2, $3, 'Mixed version tenant', 'ACTIVE', now(), now())`,
  [tenantId, organizationId, randomUUID()])
  await observer.query(`INSERT INTO tenant_connections
      (id, organization_id, customer_tenant_id, status, connection_mode, consented_at,
       last_verified_at, created_at, updated_at)
    VALUES ($1, $2, $3, 'CONNECTED', 'HAWKVIEW_MANAGED', now(), now(), now(), now())`,
  [randomUUID(), organizationId, tenantId])
  const authority = async () => (await observer.query(
    `SELECT live, source_revision::text AS source_revision, current_snapshot_id::text AS current_snapshot_id,
       committed_source_revision::text AS committed_source_revision,
       pending_invalidations::text AS pending_invalidations
       FROM tenant_health_source_authority_state
      WHERE organization_id = $1::uuid AND customer_tenant_id = $2::uuid`,
    [organizationId, tenantId])).rows[0]
  const licenseCount = async () => Number((await observer.query(
    `SELECT count(*)::text AS count FROM tenant_licenses
      WHERE organization_id = $1::uuid AND customer_tenant_id = $2::uuid`,
    [organizationId, tenantId])).rows[0].count)
  const syncState = async () => (await observer.query(
    `SELECT status::text, last_successful_at::text AS last_successful_at FROM sync_states
      WHERE organization_id = $1::uuid AND customer_tenant_id = $2::uuid AND resource_type = 'LICENSES'`,
    [organizationId, tenantId])).rows[0]
  // THE MANAGED AUTHORITY, through the REAL publisher.
  //
  // `connection-verification-store.ts` refuses with
  // MANAGED_CREDENTIAL_CAPTURE_UNAVAILABLE unless the captured authority carries
  // a configurationRevision and `credentialReference ===
  // 'encrypted-secret:<revision>'`, and that refusal happens BEFORE the token
  // seam, so without this the collection cannot reach LICENSES.
  //
  // The authority is a GLOBAL SINGLETON in platform_microsoft_connectors, which
  // this fixture does not own. So it is published only when absent, and the
  // guard fails closed rather than clobbering whatever else holds it.
  const seeder = new PrismaClient({
    adapter: new PrismaPg({ connectionString: URL_!, max: 2, options: '-c timezone=UTC' }),
  })
  const owned: { revision?: string } = {}
  /** Release ONLY what this fixture acquired, and only while it still holds it. */
  const releaseAuthority = async () => {
    if (!owned.revision) return
    const revision = owned.revision
    owned.revision = undefined
    // Constrained to this revision: the singleton is reset only if it is still
    // ours, so a concurrent owner is never disturbed.
    await observer.query(`UPDATE platform_microsoft_connectors
        SET configuration_revision = NULL, client_id = NULL
      WHERE configuration_revision = $1::uuid`, [revision])
    await observer.query(`DELETE FROM managed_connector_authority_revisions
      WHERE configuration_revision = $1::uuid`, [revision])
    // The tracked secret for that revision, by its own immutable reference.
    await observer.query('DELETE FROM secrets WHERE reference = $1',
      [`hawkview-managed-revision:${revision}`]).catch(async () => {
      // Some schemas name it differently; a missing table here must not mask
      // the rest of the release, but it is reported rather than swallowed.
      context.diagnostic('managed secret row could not be removed by reference')
    })
  }
  try {
    const existing = (await observer.query(
      `SELECT configuration_revision::text AS revision FROM platform_microsoft_connectors`)).rows[0]
    assert.ok(existing === undefined || existing.revision === null,
      `the managed authority singleton is already held (revision ${existing?.revision}); `
        + 'this fixture will not clobber another owner')
    const revision = randomUUID()
    const published = await publishManagedAuthority(seeder as never, {
      expectedRevision: null,
      revision,
      operationId: randomUUID(),
      clientId: randomUUID(),
      homeTenantId: randomUUID(),
      credentialExpiresAt: null,
      sealed: {
        ciphertext: Buffer.from('synthetic'),
        initializationVector: Buffer.alloc(12),
        authenticationTag: Buffer.alloc(16),
        keyVersion: 1,
      },
    } as never)
    assert.equal((published as { status: string }).status, 'published',
      'the managed authority must publish, or the collection cannot reach LICENSES')
    owned.revision = revision
    // NOTE: there is deliberately no write to tenant_connections here. An
    // earlier version set a `configuration_revision` column on that table,
    // which does not exist, behind a silent catch -- so it never did anything
    // and hid its own failure. The capture reads the GLOBAL authority; no
    // per-connection replacement write is needed.
  } catch (error) {
    // PARTIAL ACQUISITION: release whatever was taken, close both clients, and
    // re-throw the original cause.
    await releaseAuthority().catch(() => undefined)
    await seeder.$disconnect().catch(() => undefined)
    await observer.end().catch(() => undefined)
    throw error
  }

  return { observer, organizationId, tenantId, subject, authority, licenseCount, syncState,
    managedRevision: () => owned.revision,
    // SCOPED RELEASE, then each client closed independently. A failure in one
    // stage cannot skip the others, and the first failure is still raised.
    end: async () => {
      const failures: unknown[] = []
      for (const stage of [releaseAuthority, () => seeder.$disconnect(), () => observer.end()]) {
        try { await stage() } catch (error) { failures.push(error) }
      }
      if (failures.length > 0) throw failures[0]
    } }
}

const licenceResponse = (sku: string) => [{
  skuId: sku, skuPartNumber: 'HAW70_MIXED', consumedUnits: 1, capabilityStatus: 'Enabled',
  prepaidUnits: { enabled: 2, warning: 0, suspended: 0, lockedOut: 0 },
  servicePlans: [{ servicePlanId: randomUUID(), servicePlanName: 'PLAN', provisioningStatus: 'Success' }],
}]

test('HAW-70 mixed-version: the released application and the candidate share one migrated schema',
  { skip: !RUN, timeout: 900_000 }, async (context) => {
    assert.match(RELEASED, /^[0-9a-f]{40}$/, 'the released identity must be pinned by the registered step')
    // Re-asserted inside the test: the fixture is the registered disposable one.
    assert.equal(assertDisposableTestDatabase().port, '5432')
    const materialization = materializeHaw70ReleasedApp({
      repositoryRoot,
      releasedCommit: RELEASED,
      candidateCommit: process.env.GITHUB_SHA!,
      entryPoints: ENTRY_POINTS,
      scratchParent: join(SCRATCH, 'released-app'),
    })
    // THE OLD CLIENT IS THE OLD ONE. Recorded here as part of the witness, not
    // only inside the materializer's own tests.
    assert.equal(materialization.receipt.releasedCommit, RELEASED)
    assert.ok(materialization.receipt.generatedClient.fileCount > 50)
    for (const name of materialization.receipt.generatedClient.absentCandidateNames) {
      assert.equal(materialization.receipt.files.some((file: any) => file.path.includes(name)), false, name)
    }
    context.diagnostic(`released closure ${materialization.receipt.fileCount} files;`
      + ` old client ${materialization.receipt.generatedClient.fileCount} files`)

    const schedulerSecret = `haw70-mixed-${randomUUID()}${randomUUID()}`.slice(0, 48)
    const f = await fixture(context)
    const old = await ReleasedApplication.start(materialization.appRoot,
      join(materialization.outputRoot, 'receipt.json'), schedulerSecret)
    try {
      const ready = await old.send('ready')
      const topology = ready.topology
      assert.equal(topology.apiPort, Number(process.env.HAW70_WITNESS_API_PORT))
      assert.equal(topology.jwksPort, Number(process.env.HAW70_WITNESS_JWKS_PORT))
      assert.equal(topology.routes.tenants, '/api/tenants')
      assert.equal(topology.routes.scheduled, '/api/internal/sync/due-tenants')
      assert.equal(ready.target.releasedCommit, RELEASED)
      const api = endpoints(topology)

      // ----------------------------------------------------------------
      // THE SCENARIO, DECLARED PER ENDPOINT. A scheduled collection requests
      // many endpoints in an order where an earlier resource fails before
      // LICENSES, so one shared payload cannot drive it. Anything not declared
      // here is refused BY NAME, and this witness fails with that URL rather
      // than passing on an empty page -- so the first registered run reports
      // exactly which endpoints the scenario still needs.
      // ----------------------------------------------------------------
      const witnessSku = randomUUID()
      await old.send('declareGraphResponses', { responses: [
        // The USERS delta checkpoint is already known to be required: without a
        // deltaLink the users resource fails before LICENSES is reached.
        { prefix: 'https://graph.microsoft.com/v1.0/users/delta',
          body: { value: [], '@odata.deltaLink':
            'https://graph.microsoft.com/v1.0/users/delta?$deltatoken=haw70-witness' } },
        { prefix: 'https://graph.microsoft.com/v1.0/subscribedSkus', body: { value: [{
          skuId: witnessSku, skuPartNumber: 'HAW70_MIXED', consumedUnits: 1,
          capabilityStatus: 'Enabled',
          prepaidUnits: { enabled: 2, warning: 0, suspended: 0, lockedOut: 0 },
          servicePlans: [{ servicePlanId: randomUUID(), servicePlanName: 'PLAN',
            provisioningStatus: 'Success' }],
        }] } },
      ] })

      // ----------------------------------------------------------------
      // THE REAL GUARD REJECTS, before any source work. Each control names
      // the specific reason rather than accepting any non-200.
      // ----------------------------------------------------------------
      assert.equal((await api.tenants()).status, 401, 'no bearer token')
      assert.equal((await api.tenants('Basic abc')).status, 401, 'wrong scheme')
      assert.equal((await api.tenants('Bearer not-a-jwt')).status, 401, 'unverifiable token')
      // A correctly signed token at aal1 fails the ASSURANCE rule, not the
      // signature: hasRequiredAssurance only passes aal2 outside canary.
      const weak = await old.send('mintIdentity',
        { subject: f.subject, email: `${f.subject}@example.test`, assuranceLevel: 'aal1' })
      assert.equal((await api.tenants(`Bearer ${weak.token}`)).status, 403,
        'a verified token without aal2 must be refused by the assurance rule')
      // A verified aal2 identity with no HawkView account is refused at
      // organization resolution, which is a different stage again.
      const unknown = await old.send('mintIdentity',
        { subject: randomUUID(), email: 'absent@example.test' })
      assert.equal((await api.tenants(`Bearer ${unknown.token}`)).status, 403,
        'a verified identity with no account must not be served')
      assert.equal(await f.licenseCount(), 0, 'no refused request performed source work')

      // The scheduled route refuses before admission, over the real route.
      assert.equal((await api.scheduled()).status, 401, 'no scheduler token')
      assert.equal((await api.scheduled('Bearer wrong-secret')).status, 401, 'wrong scheduler token')
      assert.equal((await api.scheduled('Basic x')).status, 401, 'wrong scheme')
      assert.equal(await f.licenseCount(), 0, 'a refused admission wrote nothing')

      // ----------------------------------------------------------------
      // OLD API SERVES, through the real guard and the real route.
      // ----------------------------------------------------------------
      const identity = await old.send('mintIdentity',
        { subject: f.subject, email: `${f.subject}@example.test` })
      const servedBefore = await api.tenants(`Bearer ${identity.token}`)
      assert.equal(servedBefore.status, 200, `the authorized identity must be served: ${
        JSON.stringify(servedBefore.body).slice(0, 300)}`)
      assert.equal(servedBefore.body.tenants.length, 1)
      assert.equal(servedBefore.body.tenants[0].id, f.tenantId)

      // ----------------------------------------------------------------
      // OLD SCHEDULED WORK REALLY HAPPENS. Not `admitted: true`: the provider
      // seam must have been reached, inventory must exist, and the authority's
      // effective revision must have advanced.
      // ----------------------------------------------------------------
      const authorityBefore = await f.authority()
      const admitted = await api.scheduled(`Bearer ${schedulerSecret}`)
      assert.equal(admitted.status, 201, `admission must accept the fixture token: ${
        JSON.stringify(admitted.body).slice(0, 300)}`)
      const seams = await old.send('outboundAttempts')
      assert.deepEqual(seams.denied, [], 'the released application reached no denied destination')

      // THE INTENDED-WORK ORACLE. A 201 and an advanced revision can both come
      // from a caught failure or from another resource's attempt state, so
      // neither is evidence that LICENSES succeeded. What is evidence: the
      // token seam was reached, the licence endpoint was requested with THAT
      // token, and the exact declared SKU is now persisted for this scope.
      const activity = await old.send('graphActivity')
      assert.deepEqual(activity.unmapped, [],
        `the scenario must declare every endpoint the collection requests; undeclared: `
          + `${JSON.stringify(activity.unmapped)}`)
      assert.equal(activity.tokenMismatches, 0, 'every request carried the seamed token')
      assert.ok(activity.seams.some((seam: any) => seam.seam === 'getCapturedManagedAccessToken'),
        'the managed connected path must have acquired its token through the real method')
      assert.ok(activity.calls.some((call: any) => call.url.includes('subscribedSkus')),
        'the licence endpoint must actually have been requested')
      const persisted = Number((await f.observer.query(
        `SELECT count(*)::text AS count FROM tenant_licenses
          WHERE organization_id = $1::uuid AND customer_tenant_id = $2::uuid
            AND microsoft_sku_id = $3::uuid`,
        [f.organizationId, f.tenantId, witnessSku])).rows[0].count)
      assert.equal(persisted, 1, 'the exact declared SKU must be persisted for this scope')
      const authorityAfter = await f.authority()
      assert.ok(BigInt(authorityAfter.source_revision) > BigInt(authorityBefore.source_revision),
        `the scheduled work must advance the effective revision: `
          + `${authorityBefore.source_revision} -> ${authorityAfter.source_revision}`)
      assert.equal(authorityAfter.live, true)
      context.diagnostic(`scheduled work: effective ${authorityBefore.source_revision}`
        + ` -> ${authorityAfter.source_revision}; state ${(await f.syncState())?.status}`)

      // ----------------------------------------------------------------
      // OLD WORK IN FLIGHT, parked on the intended write, observed before
      // release, during a real scheduled request.
      // ----------------------------------------------------------------
      await old.send('armHold', { relation: 'tenantLicense',
        organizationId: f.organizationId, customerTenantId: f.tenantId })
      const inFlight = api.scheduled(`Bearer ${schedulerSecret}`)
      const parked = await old.send('awaitHoldParked', { timeoutMs: 180_000 })
      assert.equal(parked.parked.touched[0].relation, 'tenantLicense')
      assert.equal(parked.parked.touched[0].operation, 'upsert',
        'the parked write is the intended upsert, not a later broad delete')
      assert.ok(parked.parked.touched[0].key.includes('customerTenantId_microsoftSkuId'))
      const observerPid = Number((await f.observer.query('SELECT pg_backend_pid() AS pid')).rows[0].pid)
      assert.notEqual(observerPid, parked.parked.sessionPid, 'separate sessions, or there is no overlap')
      await old.send('releaseHold', { outcome: 'commit' })
      assert.equal((await inFlight).status, 201, 'the released request completed after release')

      // ----------------------------------------------------------------
      // A FAILED SCHEDULED WRITE: inner rollback, outer attempt state kept.
      // ----------------------------------------------------------------
      const licencesBefore = await f.licenseCount()
      await old.send('armHold', { relation: 'tenantLicense',
        organizationId: f.organizationId, customerTenantId: f.tenantId })
      const failing = api.scheduled(`Bearer ${schedulerSecret}`)
      await old.send('awaitHoldParked', { timeoutMs: 180_000 })
      await old.send('releaseHold', { outcome: 'rollback' })
      await failing
      assert.equal(await f.licenseCount(), licencesBefore,
        'the inner transaction rolled back, so no new inventory row survives')
      const outer = await f.syncState()
      assert.ok(outer !== undefined,
        'the OUTER attempt state persists even though the inner transaction rolled back')
      context.diagnostic(`outer attempt state after inner rollback: ${outer.status}`)

      // ----------------------------------------------------------------
      // REVERT: the released application still authenticates, serves and
      // writes on the migrated schema.
      // ----------------------------------------------------------------
      const afterRevert = await api.tenants(`Bearer ${identity.token}`)
      assert.equal(afterRevert.status, 200)
      assert.equal(afterRevert.body.tenants.length, 1)
      assert.equal((await api.scheduled(`Bearer ${schedulerSecret}`)).status, 201,
        'old writers keep working after a revert')
      assert.equal((await f.authority()).live, true)

      const outbound = await old.send('outboundAttempts')
      for (const attempt of outbound.denied) {
        assert.fail(`the released application attempted ${attempt.transport} to ${attempt.target}`)
      }
      context.diagnostic(`outbound attempts observed: ${outbound.attempts.length}`)
    } finally {
      // INDEPENDENT CLOSES. These shared one sequence, so a throwing
      // `old.stop()` -- which is exactly what a failed drain does -- skipped
      // `f.end()` and leaked the PostgreSQL fixture connection. The child's
      // failure is still propagated, after the fixture client is closed.
      let stopFailure: unknown
      try {
        await old.stop()
      } catch (error) {
        stopFailure = error
      }
      try {
        await f.end()
      } catch (error) {
        if (stopFailure === undefined) stopFailure = error
      }
      if (stopFailure !== undefined) throw stopFailure
    }
  })
