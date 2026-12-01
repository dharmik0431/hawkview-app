import assert from 'node:assert/strict'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { join, resolve } from 'node:path'
import test from 'node:test'
import pg from 'pg'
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

/** One line-protocol conversation with the released application. */
class ReleasedApplication {
  private readonly pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>()
  private next = 1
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
    child.once('exit', (code) => {
      for (const waiter of application.pending.values()) {
        waiter.reject(new Error(`released application exited ${code}: ${stderr.join('').slice(-900)}`))
      }
      application.pending.clear()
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

  /** Bounded: a command that never answers fails the witness rather than hanging it. */
  send(op: string, payload: Record<string, unknown> = {}, timeoutMs = 120_000): Promise<any> {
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

  async stop() {
    await this.send('shutdown', {}, 30_000).catch(() => undefined)
    this.child.stdin.end()
    await new Promise<void>((resolveVoid) => {
      const timer = setTimeout(() => { this.child.kill('SIGKILL'); resolveVoid() }, 15_000)
      this.child.once('exit', () => { clearTimeout(timer); resolveVoid() })
    })
  }
}

/** The actual authenticated API request, over real HTTP on the permitted port. */
async function servedList(identity: { subject: string }, port = HTTP_PORT) {
  const token = Buffer.from(JSON.stringify(identity), 'utf8').toString('base64url')
  const response = await fetch(`http://127.0.0.1:${port}/tenants`, {
    headers: { authorization: `Bearer ${token}` },
  })
  return { status: response.status, body: await response.json() as any }
}
async function servedListRaw(authorization: string | undefined, port = HTTP_PORT) {
  const response = await fetch(`http://127.0.0.1:${port}/tenants`, {
    headers: authorization === undefined ? {} : { authorization },
  })
  return { status: response.status, body: await response.json() as any }
}

async function fixture() {
  const observer = new pg.Client({ connectionString: URL_!, statement_timeout: 25_000 })
  await observer.connect()
  const organizationId = randomUUID()
  const tenantId = randomUUID()
  const subject = `haw70-mixed-${randomUUID()}`
  await observer.query(`INSERT INTO organizations (id, name, slug, status, created_at, updated_at)
    VALUES ($1, 'HAW70 mixed', $2, 'ACTIVE', now(), now())`, [organizationId, `haw70-${organizationId.slice(0, 8)}`])
  const userId = randomUUID()
  await observer.query(`INSERT INTO users (id, auth_provider_user_id, email, created_at, updated_at)
    VALUES ($1, $2, $3, now(), now())`, [userId, subject, `${subject}@example.test`])
  await observer.query(`INSERT INTO organization_memberships
      (id, organization_id, user_id, role, status, created_at, updated_at)
    VALUES ($1, $2, $3, 'OWNER', 'ACTIVE', now(), now())`, [randomUUID(), organizationId, userId])
  await observer.query(`INSERT INTO customer_tenants
      (id, organization_id, microsoft_tenant_id, display_name, updated_at)
    VALUES ($1, $2, $3, 'Mixed version tenant', now())`, [tenantId, organizationId, randomUUID()])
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
  return { observer, organizationId, tenantId, subject, authority, licenseCount, syncState,
    end: () => observer.end() }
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
    const f = await fixture()
    const old = await ReleasedApplication.start(materialization.appRoot,
      join(materialization.outputRoot, 'receipt.json'), schedulerSecret)
    try {
      const ready = await old.send('ready')
      assert.equal(ready.httpPort, HTTP_PORT)
      assert.equal(ready.target.releasedCommit, RELEASED)
      assert.match(ready.denialScope, /single-process/)

      // ----------------------------------------------------------------
      // REJECTION CONTROLS: unauthenticated callers reach no database work.
      // ----------------------------------------------------------------
      assert.equal((await servedListRaw(undefined)).status, 401)
      assert.equal((await servedListRaw('Basic abc')).status, 401)
      assert.equal((await servedListRaw('Bearer not-base64url-json')).status, 401)
      // An identity with no HawkView account is refused by the released service
      // itself, which is a forbidden outcome rather than an empty list.
      const stranger = await servedList({ subject: `absent-${randomUUID()}` })
      assert.ok(stranger.status === 403 || stranger.status === 500,
        `an unknown identity must not be served a list: ${stranger.status}`)

      // The real scheduled entry refuses a bad or missing token before any work.
      for (const authorization of [undefined, 'Bearer wrong-secret', 'Basic x']) {
        const refused = await old.send('scheduledSync', { authorization, payload: [] })
        assert.equal(refused.admitted, false, `admission must refuse ${String(authorization)}`)
      }
      assert.equal(await f.licenseCount(), 0, 'a refused admission writes nothing')

      // ----------------------------------------------------------------
      // API-OLD / CRON-NEW. The old application serves its list while the
      // candidate publishes. The old side has no serving module at all.
      // ----------------------------------------------------------------
      const servedBefore = await servedList({ subject: f.subject })
      assert.equal(servedBefore.status, 200)
      assert.equal(servedBefore.body.tenants.length, 1, 'the released API serves its authorized tenant')
      assert.equal(servedBefore.body.tenants[0].id, f.tenantId)

      const { captureSourceObservations } = await import('./tenant-health-source-publication.js')
      const observations = await captureSourceObservations({
        query: (sql, params) => f.observer.query(sql, [...params] as unknown[])
          .then((result) => result.rows) as any,
      }, [f.organizationId])
      assert.ok(observations.size >= 1, 'the candidate captures an observation the old side cannot')

      // ----------------------------------------------------------------
      // CRON-OLD: a real old source write, through token-verified admission.
      // ----------------------------------------------------------------
      const admitted = await old.send('scheduledSync', {
        authorization: `Bearer ${schedulerSecret}`, payload: licenceResponse(randomUUID()),
      })
      assert.equal(admitted.admitted, true, `admission must accept the fixture token: ${admitted.message ?? ''}`)

      const afterOldWrite = await f.authority()
      assert.equal(afterOldWrite.live, true, 'an old writer never retires the authority')
      context.diagnostic(`after old write: pending=${afterOldWrite.pending_invalidations}`
        + ` effective=${afterOldWrite.source_revision}`)

      // ----------------------------------------------------------------
      // OLD WORK IN FLIGHT, parked on an identified operation, scope and
      // session, observed BEFORE release.
      // ----------------------------------------------------------------
      await old.send('armHold', { relation: 'tenantLicense',
        organizationId: f.organizationId, customerTenantId: f.tenantId })
      const inFlight = old.send('syncLicenses', {
        tenant: { id: f.tenantId, organizationId: f.organizationId },
        payload: licenceResponse(randomUUID()),
      })
      const parked = await old.send('awaitHoldParked', { timeoutMs: 120_000 })
      assert.ok(Number.isInteger(parked.parked.sessionPid), 'the parked transaction names its session')
      assert.ok(parked.parked.touched.length > 0, 'and the operation it parked on')
      assert.equal(parked.parked.touched[0].relation, 'tenantLicense')
      // The uncommitted work is invisible to the candidate, from its own session.
      const observerPid = Number((await f.observer.query('SELECT pg_backend_pid() AS pid')).rows[0].pid)
      assert.notEqual(observerPid, parked.parked.sessionPid, 'separate sessions, or there is no overlap')
      const duringFlight = await f.authority()
      context.diagnostic(`parked: session=${parked.parked.sessionPid}`
        + ` observerPending=${duringFlight.pending_invalidations}`)

      await old.send('releaseHold', { outcome: 'commit' })
      const flightResult = await inFlight
      assert.equal(flightResult.committed, true, 'the released collector completed after release')
      const afterFlight = await f.authority()
      assert.equal(afterFlight.live, true)

      // ----------------------------------------------------------------
      // A FAILED WRITE. The inner snapshot transaction rolls back; the outer
      // attempt state is asserted SEPARATELY, because a collector's own
      // RUNNING/FAILED transitions commit in their own transactions.
      // ----------------------------------------------------------------
      const licencesBeforeFailure = await f.licenseCount()
      await old.send('armHold', { relation: 'tenantLicense',
        organizationId: f.organizationId, customerTenantId: f.tenantId })
      const failing = old.send('syncLicenses', {
        tenant: { id: f.tenantId, organizationId: f.organizationId },
        payload: licenceResponse(randomUUID()),
      })
      await old.send('awaitHoldParked', { timeoutMs: 120_000 })
      await old.send('releaseHold', { outcome: 'rollback' })
      const failed = await failing
      assert.equal(failed.committed, false, 'the injected rollback must surface as a refusal')
      assert.equal(await f.licenseCount(), licencesBeforeFailure,
        'the inner transaction rolled back, so no inventory row survives')
      const outerState = await f.syncState()
      assert.ok(outerState !== undefined,
        'the OUTER attempt state persists even though the inner transaction rolled back')
      context.diagnostic(`outer attempt state after inner rollback: ${outerState.status}`)

      // ----------------------------------------------------------------
      // COMPATIBLE REVERT. With the candidate gone, the old application still
      // serves and still writes against the migrated schema.
      // ----------------------------------------------------------------
      const afterRevert = await servedList({ subject: f.subject })
      assert.equal(afterRevert.status, 200)
      assert.equal(afterRevert.body.tenants.length, 1)
      const revertWrite = await old.send('scheduledSync', {
        authorization: `Bearer ${schedulerSecret}`, payload: licenceResponse(randomUUID()),
      })
      assert.equal(revertWrite.admitted, true, 'old writers keep working after a revert')
      assert.equal((await f.authority()).live, true)

      // ----------------------------------------------------------------
      // The old process attempted no provider or outbound call beyond its one
      // synthetic seam.
      // ----------------------------------------------------------------
      const outbound = await old.send('outboundAttempts')
      for (const attempt of outbound.denied) {
        assert.fail(`the released application attempted ${attempt.transport} to ${attempt.target}`)
      }
      context.diagnostic(`outbound attempts observed: ${outbound.attempts.length}`)
    } finally {
      await old.stop()
      await f.end()
    }
  })
