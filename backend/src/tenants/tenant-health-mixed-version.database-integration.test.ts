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
    // ANY THROW AFTER THE SPAWN KILLS THE CHILD IT CREATED. Otherwise a
    // failure here leaves a confined process alive with no handle on it, and
    // the teardown would report it as a survivor with nothing able to stop it.
    try {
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
    } catch (error) {
      child.kill('SIGKILL')
      throw error
    }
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
  /**
   * OWNERSHIP IS TRACKED FROM THE FIRST CLIENT AND THE FIRST ROW.
   *
   * The previous version opened a client, inserted four rows and only then
   * entered a try block -- so a failure during those inserts leaked everything.
   * Worse, the inserts were written against a schema I had not read: they used
   * `organization_memberships` with role `OWNER`, where the model is
   * `Membership` mapped to `memberships` with enum `MSP_OWNER`. That failed
   * before the publisher was ever reached, and my own source assertions passed
   * because they only checked the invented SQL against itself.
   *
   * So ordinary entities are created and deleted through the TYPED generated
   * client, which cannot name a table or enum that does not exist, and the
   * authority is released exactly as the existing physical consent fixture
   * does.
   */
  const owned: {
    organizationId?: string
    userId?: string
    revisions: string[]
  } = { revisions: [] }
  const seeder = new PrismaClient({
    adapter: new PrismaPg({ connectionString: URL_!, max: 2, options: '-c timezone=UTC' }),
  })
  let observer: pg.Client | undefined

  /** Release ONLY what this fixture acquired. Ownership is retained until each
   *  statement has actually returned. */
  const release = async () => {
    const failures: unknown[] = []
    /** Returns the statement's result, or undefined if it failed -- an
     *  ownership decision needs to know WHICH it was, not only that something
     *  broke. */
    const attempt = async (label: string, action: () => Promise<unknown>) => {
      try { return await action() } catch (error) {
        failures.push(error)
        context.diagnostic(`fixture release failed at ${label}: ${
          error instanceof Error ? error.message : String(error)}`)
        return undefined
      }
    }
    // Deleting the organization cascades its tenants, connections and
    // memberships, which is why those are not deleted individually.
    if (owned.organizationId !== undefined) {
      await attempt('organization', () =>
        seeder.organization.deleteMany({ where: { id: owned.organizationId } }))
    }
    if (owned.userId !== undefined) {
      await attempt('user', () => seeder.user.deleteMany({ where: { id: owned.userId } }))
    }
    // THE AUTHORITY, exactly as existing-tenant-consent releases it: the
    // singleton row is DELETED by its default id and this fixture's revision --
    // both columns are NOT NULL, so the update-to-null I had written could only
    // have violated them -- the ledger is keyed by `revision`, and the secret
    // lives in `encrypted_secrets` keyed by `id`.
    if (owned.revisions.length > 0 && observer !== undefined) {
      const client = observer
      const revisions = [...owned.revisions]
      // ALL THREE STATEMENTS ARE SCOPED TO THIS FIXTURE'S OWN RANDOM
      // REVISIONS, so none of them can remove another owner's row. That is
      // structural, and the contract suite binds it rather than trusting it.
      const singleton = await attempt('authority singleton', () => client.query(
        "DELETE FROM platform_microsoft_connectors WHERE id='default' AND configuration_revision=ANY($1::uuid[])",
        [revisions]))
      const ledger = await attempt('authority ledger', () => client.query(
        'DELETE FROM managed_connector_authority_revisions WHERE revision=ANY($1::uuid[])', [revisions]))
      const secret = await attempt('authority secret', () => client.query(
        'DELETE FROM encrypted_secrets WHERE id=ANY($1::uuid[])', [revisions]))
      // SUPERSESSION IS ITS OWN OUTCOME, not a silent success. A zero-match
      // singleton delete means the installed row no longer carries this
      // fixture's revision, so another publication superseded it. The ledger
      // and secret rows this fixture owns are still released by revision, and
      // the supersession is reported rather than averaged into "released".
      if (singleton !== undefined
        && (singleton as { rowCount: number | null }).rowCount === 0) {
        context.diagnostic('fixture release: the authority singleton no longer carries this'
          + " fixture's revision, so it was superseded; the owned ledger and secret rows"
          + ' were still released by revision')
      }
      // OWNERSHIP IS RETAINED UNLESS IT WAS ACTUALLY RELEASED. Clearing the
      // tracked revisions after a FAILED statement discards the only handle on
      // those rows, so a later end() or retry could no longer release them.
      if (singleton !== undefined && ledger !== undefined && secret !== undefined) {
        owned.revisions.length = 0
      } else {
        context.diagnostic(`fixture release: ${owned.revisions.length} revision(s) remain`
          + ' owned, because a release statement did not complete')
      }
    }
    return failures
  }

  /** Every close is attempted, and every error is preserved. */
  const close = async () => {
    const failures: unknown[] = []
    for (const [label, action] of [
      ['seeder', () => seeder.$disconnect()],
      ['observer', () => observer?.end() ?? Promise.resolve()],
    ] as const) {
      try { await action() } catch (error) {
        failures.push(error)
        context.diagnostic(`fixture close failed at ${label}: ${
          error instanceof Error ? error.message : String(error)}`)
      }
    }
    return failures
  }

  try {
    observer = new pg.Client({ connectionString: URL_!, statement_timeout: 25_000 })
    await observer.connect()

    const subject = randomUUID()
    const organization = await seeder.organization.create({
      data: { name: 'HAW70 mixed version', slug: `haw70-${randomUUID().slice(0, 12)}`, status: 'ACTIVE' },
    })
    owned.organizationId = organization.id
    const user = await seeder.user.create({
      data: { authProviderUserId: subject, email: `${subject}@example.test` },
    })
    owned.userId = user.id
    // `memberships`, with the real enum member.
    await seeder.membership.create({
      data: { userId: user.id, organizationId: organization.id, role: 'MSP_OWNER', status: 'ACTIVE' },
    })
    // ELIGIBLE AND DUE: released selection and collection require the tenant
    // ACTIVE, its organization ACTIVE and its connection CONNECTED.
    const tenant = await seeder.customerTenant.create({
      data: { organizationId: organization.id, microsoftTenantId: randomUUID(),
        displayName: 'Mixed version tenant', status: 'ACTIVE' },
    })
    await seeder.tenantConnection.create({
      data: { organizationId: organization.id, customerTenantId: tenant.id,
        status: 'CONNECTED', connectionMode: 'HAWKVIEW_MANAGED',
        consentedAt: new Date(), lastVerifiedAt: new Date() },
    })

    // THE MANAGED AUTHORITY is a global singleton this fixture does not own.
    // Its `id` is the fixed default and both its revision and client columns are
    // NOT NULL, so an existing row means somebody else holds it.
    const held = await observer.query(
      "SELECT configuration_revision::text AS revision FROM platform_microsoft_connectors WHERE id='default'")
    assert.equal(held.rowCount, 0,
      `the managed authority singleton is already held (revision ${held.rows[0]?.revision}); `
        + 'this fixture will not adopt or clobber another owner')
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
    // Ownership is recorded BEFORE the result is asserted, because a partial
    // publication still leaves rows this fixture must release.
    owned.revisions.push(revision)
    assert.equal((published as { status: string }).status, 'published',
      'the managed authority must publish, or the collection cannot reach LICENSES')

    const authority = async () => (await observer!.query(
      `SELECT live, source_revision::text AS source_revision, current_snapshot_id::text AS current_snapshot_id,
         committed_source_revision::text AS committed_source_revision,
         pending_invalidations::text AS pending_invalidations
         FROM tenant_health_source_authority_state
        WHERE organization_id = $1::uuid AND customer_tenant_id = $2::uuid`,
      [organization.id, tenant.id])).rows[0]
    const licenseCount = async () => seeder.tenantLicense.count({
      where: { organizationId: organization.id, customerTenantId: tenant.id },
    })
    const syncState = async () => seeder.syncState.findFirst({
      where: { organizationId: organization.id, customerTenantId: tenant.id, resourceType: 'LICENSES' },
      select: { status: true, lastSuccessfulAt: true },
    })
    return {
      observer, organizationId: organization.id, tenantId: tenant.id, subject,
      authority, licenseCount, syncState,
      managedRevision: () => owned.revisions[0],
      /** Release, then close, preserving every error from both. */
      end: async () => {
        const failures = [...await release(), ...await close()]
        if (failures.length > 0) throw failures[0]
      },
    }
  } catch (error) {
    // PARTIAL ACQUISITION: release what was taken and close what was opened,
    // then re-throw the ORIGINAL cause rather than a cleanup error.
    await release()
    await close()
    throw error
  }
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
    // CHILD STARTUP IS INSIDE THE GUARDED REGION. It used to sit between the
    // fixture acquisition and the try, so a throw from start() -- or from
    // anything before the first await inside it -- left the fixture's rows and
    // its two PostgreSQL clients behind. The handle is declared first so the
    // finally can stop a child that WAS started, and `f.end()` now runs
    // whether or not the application ever came up.
    let old: ReleasedApplication | undefined
    try {
      old = await ReleasedApplication.start(materialization.appRoot,
        join(materialization.outputRoot, 'receipt.json'), schedulerSecret)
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
      // THE EXACT OUTER STATE, not merely that a row exists. The collector's
      // own transitions commit in their own transactions, so an inner rollback
      // leaves the attempt recorded as FAILED while the source bytes are gone.
      // Accepting any surviving row -- or the state a previous success left --
      // would pass on exactly the wrong outcome.
      const outer = await f.syncState()
      assert.ok(outer !== null, 'the outer attempt state must persist')
      assert.equal(outer.status, 'FAILED',
        `the outer attempt must be recorded FAILED after the inner rollback, not ${outer.status}`)
      context.diagnostic(`outer attempt after inner rollback: ${outer.status}`
        + ` lastSuccessfulAt=${String(outer.lastSuccessfulAt)}`)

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
      if (old !== undefined) {
        try {
          await old.stop()
        } catch (error) {
          stopFailure = error
        }
      }
      try {
        await f.end()
      } catch (error) {
        if (stopFailure === undefined) stopFailure = error
      }
      if (stopFailure !== undefined) throw stopFailure
    }
  })
