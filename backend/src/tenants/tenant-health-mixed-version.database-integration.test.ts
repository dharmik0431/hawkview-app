import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import test from 'node:test'
import pg from 'pg'
import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from '../generated/prisma/client.js'
import { publishManagedAuthority } from '../microsoft/managed-connector-authority.js'
import { assertDisposableTestDatabase } from '../prisma/native-alert-test-database.js'
import { materializeHaw70ReleasedApp } from '../../scripts/haw70-released-app-materializer.mjs'
import {
  describeHaw70AuthResponse, describeHaw70Failure, finishHaw70Witness, Haw70ReleasedAppClient,
  ownHaw70ConsoleSession, releaseHaw70ConsoleSessions,
} from '../../scripts/haw70-released-app-client.mjs'
import {
  buildHaw70WitnessScenario, compileHaw70GraphScenario, haw70AdmissionWorkMismatches,
  haw70LicenceReadbackMismatches, haw70LicenceSnapshotMismatches, haw70StateMismatches,
  HAW70_ROLLBACK_REASON_CODE, HAW70_WITNESS_PHASES,
} from '../../scripts/haw70-graph-scenario.mjs'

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

/**
 * THE PROTOCOL CLIENT IS NOT DEFINED HERE ANY MORE.
 *
 * It used to be, and that is part of why run 46969192306 could say nothing
 * about a two-minute silence: the only code that held the child's stderr, its
 * stray stdout and its liveness lived inside this `.test.ts` file, where no
 * test could drive it. It is now `haw70-released-app-client.mjs`, exercised
 * directly by `haw70-startup-lifecycle.test.mjs` with a fake child over real
 * streams, and every failure it raises carries bounded redacted evidence.
 */

/**
 * ACTUAL requests, against the topology the driver reports, through the real
 * `/api` routes and the real global guard. The parent never fabricates an
 * identity: it asks the driver to mint a signed one.
 */
function endpoints(topology: { apiPort: number }) {
  const base = `http://127.0.0.1:${topology.apiPort}`
  // A body that is not JSON is KEPT as text rather than thrown on: a parse
  // error raised here used to replace the status it was explaining.
  const read = async (response: Response) => {
    const text = await response.text()
    let body: any
    try { body = text.length > 0 ? JSON.parse(text) : undefined } catch { body = undefined }
    return { status: response.status, body, text }
  }
  return {
    tenants: async (authorization?: string) => read(await fetch(`${base}/api/tenants`,
      { headers: authorization === undefined ? {} : { authorization } })),
    scheduled: async (authorization?: string) => read(await fetch(`${base}/api/internal/sync/due-tenants`,
      { method: 'POST', headers: authorization === undefined ? {} : { authorization } })),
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
    /** Console sessions this fixture allocated, recorded BEFORE any identity
     *  carrying them is minted. At 8acedbf the guard inserts a row on the first
     *  verified aal2 request, before account resolution, and the table has no
     *  cascade from users, so neither the organization nor the user delete
     *  removes them. */
    consoleSessions: { sessionId: string; subject: string }[]
  } = { revisions: [], consoleSessions: [] }
  /** Every subject and session id this fixture created, append-only, so each
   *  is scrubbed by identity from public diagnostics even after its release. */
  const identifiers = new Set<string>()
  /** A diagnostic sink that cannot interrupt a release or a close. */
  const say = (line: string) => {
    try { context.diagnostic(line) } catch { /* a release never stops for its own evidence */ }
  }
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
        say(`fixture release failed at ${label}: ${describeHaw70Failure(error, [...identifiers])}`)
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
    // THE CONSOLE SESSIONS THIS FIXTURE OWNS, and only those: each delete and
    // the absence count name the exact (session_id, subject) pairs allocated
    // before minting. Never the table, never a subject alone. Ownership is kept
    // unless the delete returned AND the same pairs count zero.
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
      if (!sessions.proved) {
        say(`fixture release: ${owned.consoleSessions.length} console session(s) remain owned,`
          + ' because their release was not proved')
      }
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
        say('fixture release: the authority singleton no longer carries this'
          + " fixture's revision, so it was superseded; the owned ledger and secret rows"
          + ' were still released by revision')
      }
      // OWNERSHIP IS RETAINED UNLESS IT WAS ACTUALLY RELEASED. Clearing the
      // tracked revisions after a FAILED statement discards the only handle on
      // those rows, so a later end() or retry could no longer release them.
      if (singleton !== undefined && ledger !== undefined && secret !== undefined) {
        owned.revisions.length = 0
      } else {
        say(`fixture release: ${owned.revisions.length} revision(s) remain`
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
        say(`fixture close failed at ${label}: ${describeHaw70Failure(error, [...identifiers])}`)
      }
    }
    return failures
  }

  try {
    observer = new pg.Client({ connectionString: URL_!, statement_timeout: 25_000 })
    await observer.connect()

    const subject = randomUUID()
    identifiers.add(subject)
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
    // THE MICROSOFT TENANT ID IS KEPT: the declared organization responses
    // must name this exact tenant, or the released collectors refuse them.
    const microsoftTenantId = randomUUID()
    const tenant = await seeder.customerTenant.create({
      data: { organizationId: organization.id, microsoftTenantId,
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
    // EXACT READBACKS, through the observer's own session -- so a held
    // transaction's uncommitted writes are invisible to them -- each scoped to
    // this fixture's organization and tenant.
    const scope = [organization.id, tenant.id]
    /** The licence rows, value by value. */
    const licenceRows = async () => (await observer!.query(
      `SELECT microsoft_sku_id::text AS microsoft_sku_id, sku_part_number, consumed_units, enabled_units
         FROM tenant_licenses
        WHERE organization_id = $1::uuid AND customer_tenant_id = $2::uuid
        ORDER BY microsoft_sku_id`, scope)).rows
    /** Every snapshot baseline, by resource. */
    const snapshots = async () => new Map<string, { payload: unknown; observedAt: Date }>((await observer!.query(
      `SELECT resource_type::text AS resource, payload, observed_at
         FROM tenant_entra_snapshots
        WHERE organization_id = $1::uuid AND customer_tenant_id = $2::uuid`, scope)).rows
      .map((row: any) => [row.resource, { payload: row.payload, observedAt: row.observed_at }]))
    /** Every sync state, by resource. */
    const syncStates = async () => new Map<string, any>((await observer!.query(
      `SELECT resource_type::text AS resource, status::text AS status, last_error_code, consecutive_failures,
              last_attempt_at, last_successful_at, delta_link
         FROM sync_states
        WHERE organization_id = $1::uuid AND customer_tenant_id = $2::uuid`, scope)).rows
      .map((row: any) => [row.resource, row]))
    /** The directory follow-ons: the declared user, group and membership -- and no domain row. */
    const directoryWork = async (userId: string, groupId: string, userPrincipalName: string) => (await observer!.query(
      `SELECT
         (SELECT count(*)::int FROM directory_users
           WHERE organization_id = $1::uuid AND customer_tenant_id = $2::uuid
             AND microsoft_user_id = $3::uuid AND user_principal_name = $5) AS users,
         (SELECT count(*)::int FROM directory_groups
           WHERE organization_id = $1::uuid AND customer_tenant_id = $2::uuid
             AND microsoft_group_id = $4::uuid) AS group_rows,
         (SELECT count(*)::int FROM directory_group_memberships membership
            JOIN directory_groups directory_group ON directory_group.id = membership.directory_group_id
            JOIN directory_users directory_user ON directory_user.id = membership.directory_user_id
           WHERE membership.organization_id = $1::uuid AND membership.customer_tenant_id = $2::uuid
             AND directory_group.microsoft_group_id = $4::uuid
             AND directory_user.microsoft_user_id = $3::uuid) AS memberships,
         (SELECT count(*)::int FROM tenant_domains
           WHERE organization_id = $1::uuid AND customer_tenant_id = $2::uuid) AS domains`,
      [...scope, userId, groupId, userPrincipalName])).rows[0]
    return {
      observer, organizationId: organization.id, tenantId: tenant.id, microsoftTenantId, subject,
      authority, licenseCount, licenceRows, snapshots, syncStates, directoryWork,
      managedRevision: () => owned.revisions[0],
      /** OWNED BEFORE MINTED: allocate and record a session for `subject`. */
      ownConsoleSession: (forSubject: string) => {
        const session = ownHaw70ConsoleSession(owned.consoleSessions, forSubject)
        identifiers.add(session.subject)
        identifiers.add(session.sessionId)
        return session
      },
      /** Every subject and session id created, for redaction by identity. */
      identifiers: () => [...identifiers],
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

/**
 * THE AGGREGATE EVERY NATURAL SCHEDULED PASS RETURNS HERE. Exactly one tenant
 * is due -- this fixture's; any other would raise `due` -- and it ends PARTIAL:
 * DOMAINS is intentionally answered 206, the released collection then defers
 * DNS health, and with no DNS-health row the tenant is due for a full
 * inventory again on the next pass.
 */
const EXPECTED_PASS_SUMMARY = { due: 1, succeeded: 0, partial: 1, failed: 0, skipped: 0 }
/** Prisma's default interactive-transaction timeout; saveSnapshot passes none. */
const PRISMA_INTERACTIVE_TIMEOUT_MS = 5_000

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
    let old: Haw70ReleasedAppClient | undefined
    let primary: { error: unknown } | undefined
    try {
      // EVERY SYNTHETIC IDENTIFIER EXISTS BEFORE THE CHILD DOES. The client
      // cuts stray stdout, the stderr tail and its own failure text to a bound,
      // and a value it does not know cannot be scrubbed whole once it is cut: a
      // subject or session id straddling the cut would leave a fragment behind.
      // So the subject and all three console sessions are owned here -- inside
      // the guarded region, so a throw still reaches `f.end()` -- and the
      // client is started with them, before it can print anything. Owning a
      // session the request never creates is harmless: its release deletes the
      // exact pair and proves zero remain.
      const weakSession = f.ownConsoleSession(f.subject)
      const absent = f.ownConsoleSession(randomUUID())
      const memberSession = f.ownConsoleSession(f.subject)
      old = await Haw70ReleasedAppClient.start({
        appRoot: materialization.appRoot,
        receiptPath: join(materialization.outputRoot, 'receipt.json'),
        schedulerSecret,
        secrets: f.identifiers(),
      })
      const ready = await old.send('ready')
      // TRUTHFUL READY IS CHECKED, NOT ASSUMED. `listening` and the acquired
      // providers are facts the driver can only report after its listen and
      // provider phases completed, so an early or optimistic ready fails here
      // rather than letting the scenario run against a half-built application.
      assert.equal(ready.listening, true, 'ready claimed without a listening application')
      assert.deepEqual(ready.providersAcquired, ['prisma', 'sync'])
      // The per-phase timings are what discriminate a slow cold boot from a
      // stall, so they are recorded on the PASSING path too.
      context.diagnostic(`startup phases: ${(ready.phases ?? [])
        .map((phase: any) => `${phase.phase}=${phase.elapsedMs}ms`).join(' ')}`)
      const topology = ready.topology
      assert.equal(topology.apiPort, Number(process.env.HAW70_WITNESS_API_PORT))
      assert.equal(topology.jwksPort, Number(process.env.HAW70_WITNESS_JWKS_PORT))
      assert.equal(topology.routes.tenants, '/api/tenants')
      assert.equal(topology.routes.scheduled, '/api/internal/sync/due-tenants')
      assert.equal(ready.target.releasedCommit, RELEASED)
      const api = endpoints(topology)
      // EVERY AUTH CHECK SAYS WHICH RELEASED STAGE ANSWERED, before it is
      // asserted: status, the stage its exact guard message names, and only
      // the error fields -- redacted, bounded, with the token, the subject and
      // the scheduler secret scrubbed by identity. The assertions are unchanged.
      const seen = <T extends { status: number }>(label: string, response: T,
        secrets: readonly string[] = []): T => {
        // Total and bounded; a failing sink must not stand in for the assertion.
        try {
          context.diagnostic(describeHaw70AuthResponse(label, response,
            [schedulerSecret, ...f.identifiers(), ...secrets]))
        } catch { /* the assertion below still decides */ }
        return response
      }

      // ----------------------------------------------------------------
      // ONE DECLARED GRAPH SCENARIO, built by haw70-graph-scenario.mjs -- the
      // module whose nonconnecting controls replay the released collectors
      // against it for every Graph-reading resource; the USERS state row and
      // the M365_AUDIT, DIRECTORY_ROLES and DOMAIN_DNS_HEALTH outcomes are
      // proved only here -- and compiled in the child before any request. A request
      // is answered only by its one exact route, in the current phase, within
      // that route's count. Anything else is refused BY NAME, and each pass
      // below fails on it. There is no prefix match and no default page.
      // ----------------------------------------------------------------
      const witnessSku = randomUUID()
      const graphIds = { userId: randomUUID(), groupId: randomUUID() }
      const graph = buildHaw70WitnessScenario({ microsoftTenantId: f.microsoftTenantId, skuId: witnessSku,
        servicePlanId: randomUUID(), ...graphIds })
      const compiled = compileHaw70GraphScenario(graph.scenario)
      const declared = await old.send('declareGraphScenario', { scenario: graph.scenario })
      assert.deepEqual(declared.phases, [...HAW70_WITNESS_PHASES], 'the child compiled the declared phases')
      assert.equal(declared.routes, compiled.routes.length, 'the child compiled every declared route')

      // ----------------------------------------------------------------
      // THE REAL GUARD REJECTS, before any source work. Each control names
      // the specific reason rather than accepting any non-200.
      // ----------------------------------------------------------------
      assert.equal(seen('no bearer', await api.tenants()).status, 401, 'no bearer token')
      assert.equal(seen('wrong scheme', await api.tenants('Basic abc')).status, 401, 'wrong scheme')
      assert.equal(seen('unverifiable', await api.tenants('Bearer not-a-jwt')).status, 401,
        'unverifiable token')
      // A correctly signed token at aal1 fails the ASSURANCE rule, not the
      // signature: hasRequiredAssurance only passes aal2 outside canary.
      // EVERY MINTED IDENTITY CARRIES A SESSION THE FIXTURE ALREADY OWNS (owned
      // above, before the child started), so a row the released guard inserts
      // is one the fixture can release.
      const weak = await old.send('mintIdentity', { subject: f.subject, sessionId: weakSession.sessionId,
        email: `${f.subject}@example.test`, assuranceLevel: 'aal1' })
      assert.equal(seen('signed aal1', await api.tenants(`Bearer ${weak.token}`),
        [weak.token, weakSession.subject, weakSession.sessionId]).status, 403,
        'a verified token without aal2 must be refused by the assurance rule')
      // A verified aal2 identity with no HawkView account is refused at
      // organization resolution, which is a different stage again.
      // Its session row IS inserted -- the guard runs before account resolution
      // -- so the absent subject is owned before the mint, not discarded.
      const unknown = await old.send('mintIdentity', { subject: absent.subject, sessionId: absent.sessionId,
        email: 'absent@example.test' })
      assert.equal(seen('signed aal2, no account', await api.tenants(`Bearer ${unknown.token}`),
        [unknown.token, absent.subject, absent.sessionId]).status, 403,
        'a verified identity with no account must not be served')
      assert.equal(await f.licenseCount(), 0, 'no refused request performed source work')

      // The scheduled route refuses before admission, over the real route.
      assert.equal(seen('scheduler, no token', await api.scheduled()).status, 401, 'no scheduler token')
      assert.equal(seen('scheduler, wrong token', await api.scheduled('Bearer wrong-secret')).status, 401,
        'wrong scheduler token')
      assert.equal(seen('scheduler, wrong scheme', await api.scheduled('Basic x')).status, 401, 'wrong scheme')
      assert.equal(await f.licenseCount(), 0, 'a refused admission wrote nothing')
      const quiet = await old.send('graphActivity')
      assert.equal(quiet.requests, 0, 'no refused request reached the Graph seam')
      assert.deepEqual(quiet.beforeScenario, [], 'nothing reached the Graph seam before the scenario')

      // ----------------------------------------------------------------
      // OLD API SERVES, through the real guard and the real route.
      // ----------------------------------------------------------------
      const identity = await old.send('mintIdentity', { subject: f.subject, sessionId: memberSession.sessionId,
        email: `${f.subject}@example.test` })
      const memberSecrets = [identity.token, memberSession.subject, memberSession.sessionId]
      const servedBefore = seen('signed aal2, member', await api.tenants(`Bearer ${identity.token}`),
        memberSecrets)
      // NO RESPONSE BODY IN AN ASSERTION MESSAGE: an unexpected refusal could
      // carry identity material, and its stage is already in the redacted line.
      assert.equal(servedBefore.status, 200,
        'the authorized identity must be served; the redacted refusal stage is reported above')
      assert.equal(servedBefore.body.tenants.length, 1)
      assert.equal(servedBefore.body.tenants[0].id, f.tenantId)

      // ----------------------------------------------------------------
      // THE PER-PASS ORACLES. A 201, an unchanged count or a generic
      // authority advance can each come from the wrong pass, a caught failure
      // or another resource's attempt state; none of them stands in for the
      // checks below.
      // ----------------------------------------------------------------
      const licenceEvidence = async () => {
        const rows = await f.licenceRows()
        const snapshot = (await f.snapshots()).get('LICENSES')
        const state = (await f.syncStates()).get('LICENSES')
        return { rows, snapshot, state }
      }
      const licence = (rows: unknown, phase: string) =>
        haw70LicenceReadbackMismatches(rows, { skuId: witnessSku, phase })
      const licenceSnapshot = (payload: unknown, phase: string) =>
        haw70LicenceSnapshotMismatches(payload, { skuId: witnessSku, phase })
      const later = (after: Date | null | undefined, before: Date | null | undefined) =>
        after instanceof Date && (!(before instanceof Date) || after.getTime() > before.getTime())
      /**
       * ONE NATURAL SCHEDULED PASS, checked whole: the exact aggregate (one due
       * tenant, PARTIAL), the phase's exact Graph accounting, no refusal, token
       * or egress defect, every declared resource outcome, and USERS terminal --
       * which, with DNS health deferred, is what makes the next pass due.
       */
      const verifyPass = async (phase: string, response: { status: number; body: any },
        baseline: Map<string, any>) => {
        assert.equal(response.status, 201, `${phase}: the scheduled pass must be admitted and complete`)
        const { checkedAt, ...counts } = response.body ?? {}
        assert.equal(typeof checkedAt, 'string', `${phase}: the released aggregate carries its check time`)
        assert.deepEqual(counts, EXPECTED_PASS_SUMMARY, `${phase}: the aggregate must be one due tenant, PARTIAL`)
        const report = await old!.send('graphPhaseReport', { phase })
        assert.deepEqual(report.refusals, [],
          `${phase}: requests outside the declared scenario: ${JSON.stringify(report.refusals)}`)
        assert.deepEqual(report.missing, [],
          `${phase}: declared routes the pass did not request: ${JSON.stringify(report.missing)}`)
        const activity = await old!.send('graphActivity')
        assert.equal(activity.phase, phase)
        assert.deepEqual(activity.refusals, [], `${phase}: no refusal in any phase so far`)
        assert.equal(activity.transitions.some((transition: any) => transition.refusal), false,
          `${phase}: no refused phase transition`)
        assert.equal(activity.tokenMismatches, 0, `${phase}: every request carried the seamed token`)
        assert.deepEqual(activity.beforeScenario, [])
        assert.ok(activity.seams.some((seam: any) => seam.seam === 'getCapturedManagedAccessToken'),
          `${phase}: the managed connected path acquired its token through the real method`)
        const outbound = await old!.send('outboundAttempts')
        assert.deepEqual(outbound.denied, [], `${phase}: the released application reached no denied destination`)
        const states = await f.syncStates()
        assert.deepEqual(haw70StateMismatches(compiled, phase, states, baseline), [], `${phase}: declared resource outcomes`)
        const users = states.get('USERS')
        assert.equal(users?.delta_link, graph.expected.deltaLink, `${phase}: USERS kept the declared checkpoint`)
        assert.equal(states.has('DOMAIN_DNS_HEALTH'), false,
          `${phase}: DNS health stays deferred, so the next pass is a full inventory again`)
        return states
      }

      // ================================================================
      // PASS 1 -- ADMISSION. The fixture token admits a natural scheduled
      // pass; the released scheduler selects this tenant and collects it.
      // ================================================================
      await old.send('enterGraphPhase', { phase: 'admission' })
      const admissionBaseline = await f.syncStates()
      const beforeAdmission = await licenceEvidence()
      assert.deepEqual(beforeAdmission.rows, [], 'admission baseline: no licence row')
      assert.equal(beforeAdmission.snapshot, undefined, 'admission baseline: no LICENSES snapshot')
      const authorityBefore = await f.authority()
      const admitted = seen('scheduler, fixture token', await api.scheduled(`Bearer ${schedulerSecret}`))
      assert.equal(admitted.status, 201,
        'admission must accept the fixture token; the redacted refusal stage is reported above')
      await verifyPass('admission', admitted, admissionBaseline)
      // THE LICENSES ORACLE: the exact declared SKU, with this pass's values,
      // in the rows and in the baseline the same transaction wrote.
      const afterAdmission = await licenceEvidence()
      assert.deepEqual(licence(afterAdmission.rows, 'admission'), [], 'admission: the declared licence values')
      assert.deepEqual(licenceSnapshot(afterAdmission.snapshot?.payload, 'admission'), [],
        'admission: the LICENSES baseline carries the declared values')
      const authorityAfter = await f.authority()
      assert.ok(BigInt(authorityAfter.source_revision) > BigInt(authorityBefore.source_revision),
        `the scheduled work must advance the effective revision: `
          + `${authorityBefore.source_revision} -> ${authorityAfter.source_revision}`)
      assert.equal(authorityAfter.live, true)
      // THE FOLLOW-ONS a prefix list never reached, read from persistence.
      const admissionSnapshots = await f.snapshots()
      assert.deepEqual(haw70AdmissionWorkMismatches(Object.fromEntries([...admissionSnapshots]
        .map(([resource, snapshot]) => [resource, snapshot.payload])), graph.expected), [],
      'admission: the declared follow-ons reached persistence')
      assert.deepEqual(await f.directoryWork(graphIds.userId, graphIds.groupId, graph.expected.upn),
        { users: 1, group_rows: 1, memberships: 1, domains: 0 },
        'admission: the declared user, group and membership persisted; the refused DOMAINS wrote no domain')
      context.diagnostic(`admission: effective ${authorityBefore.source_revision}`
        + ` -> ${authorityAfter.source_revision}`)

      // ================================================================
      // PASS 2 -- OLD WORK IN FLIGHT, parked on the intended write in a
      // separate session, observed before release, then committed.
      // ================================================================
      await old.send('enterGraphPhase', { phase: 'held-commit' })
      const commitBaseline = await f.syncStates()
      const beforeCommit = await licenceEvidence()
      assert.deepEqual(licence(beforeCommit.rows, 'admission'), [], 'held-commit baseline: the admission values')
      await old.send('armHold', { relation: 'tenantLicense',
        organizationId: f.organizationId, customerTenantId: f.tenantId })
      const inFlight = api.scheduled(`Bearer ${schedulerSecret}`)
      const parked = await old.send('awaitHoldParked', { timeoutMs: 90_000 })
      assert.equal(parked.parked.touched[0].relation, 'tenantLicense')
      assert.equal(parked.parked.touched[0].operation, 'upsert',
        'the parked write is the intended upsert, not a later broad delete')
      assert.ok(parked.parked.touched[0].key.includes('customerTenantId_microsoftSkuId'))
      const observerPid = Number((await f.observer.query('SELECT pg_backend_pid() AS pid')).rows[0].pid)
      assert.notEqual(observerPid, parked.parked.sessionPid, 'separate sessions, or there is no overlap')
      // UNCOMMITTED IS INVISIBLE to the other session: it still reads the
      // admission values while the released session holds this pass's write.
      const duringCommit = await licenceEvidence()
      assert.deepEqual(licence(duringCommit.rows, 'admission'), [], 'held: the uncommitted upsert is not visible')
      assert.deepEqual(licenceSnapshot(duringCommit.snapshot?.payload, 'admission'), [],
        'held: the uncommitted baseline is not visible')
      const committed = await old.send('releaseHold', { outcome: 'commit' })
      context.diagnostic(`held-commit: transaction open ${committed.transactionOpenMs}ms, held ${committed.heldMs}ms`)
      assert.ok(committed.transactionOpenMs < PRISMA_INTERACTIVE_TIMEOUT_MS,
        'released before the interactive-transaction timeout, so the commit is the hold\'s, not an expiry')
      await verifyPass('held-commit', seen('scheduler, fixture token, held commit', await inFlight), commitBaseline)
      // THE COMMIT APPEARS, by value.
      const afterCommit = await licenceEvidence()
      assert.deepEqual(licence(afterCommit.rows, 'held-commit'), [], 'held-commit: the committed values')
      assert.deepEqual(licenceSnapshot(afterCommit.snapshot?.payload, 'held-commit'), [],
        'held-commit: the LICENSES baseline moved with the rows')
      assert.ok(later(afterCommit.snapshot?.observedAt, beforeCommit.snapshot?.observedAt),
        'held-commit: the baseline observation advanced')

      // ================================================================
      // PASS 3 -- A FAILED SCHEDULED WRITE: the held transaction is rolled
      // back with distinguishable values, and the outer attempt state, which
      // commits in its own transaction, records the failure.
      // ================================================================
      await old.send('enterGraphPhase', { phase: 'held-rollback' })
      const rollbackBaseline = await f.syncStates()
      const beforeRollback = await licenceEvidence()
      assert.deepEqual(licence(beforeRollback.rows, 'held-commit'), [], 'held-rollback baseline: the committed values')
      await old.send('armHold', { relation: 'tenantLicense',
        organizationId: f.organizationId, customerTenantId: f.tenantId })
      const failing = api.scheduled(`Bearer ${schedulerSecret}`)
      const parkedForRollback = await old.send('awaitHoldParked', { timeoutMs: 90_000 })
      assert.equal(parkedForRollback.parked.touched[0].operation, 'upsert')
      assert.notEqual(observerPid, parkedForRollback.parked.sessionPid, 'separate sessions, or there is no overlap')
      const rolledBack = await old.send('releaseHold', { outcome: 'rollback' })
      context.diagnostic(`held-rollback: transaction open ${rolledBack.transactionOpenMs}ms`)
      assert.ok(rolledBack.transactionOpenMs < PRISMA_INTERACTIVE_TIMEOUT_MS,
        'released before the interactive-transaction timeout, so the failure is the injected rollback')
      await verifyPass('held-rollback', seen('scheduler, fixture token, held rollback', await failing),
        rollbackBaseline)
      // THE ROLLBACK DOES NOT SURVIVE, by value: the rows and the baseline
      // still carry the committed pass's values, and not this pass's.
      const afterRollback = await licenceEvidence()
      assert.deepEqual(licence(afterRollback.rows, 'held-commit'), [], 'held-rollback: the committed values remain')
      assert.notDeepEqual(licence(afterRollback.rows, 'held-rollback'), [],
        'held-rollback: the rolled-back values must not be visible')
      assert.deepEqual(licenceSnapshot(afterRollback.snapshot?.payload, 'held-commit'), [],
        'held-rollback: the LICENSES baseline did not move')
      assert.equal(afterRollback.snapshot?.observedAt.getTime(), beforeRollback.snapshot?.observedAt.getTime(),
        'held-rollback: the baseline observation did not move')
      // THE EXACT OUTER STATE, not merely that a row exists. Accepting any
      // surviving row -- or the state a previous success left -- would pass on
      // exactly the wrong outcome.
      const outer = afterRollback.state
      assert.ok(outer !== undefined, 'the outer attempt state must persist')
      assert.equal(outer.status, 'FAILED',
        `the outer attempt must be recorded FAILED after the inner rollback, not ${outer.status}`)
      assert.equal(outer.last_error_code, HAW70_ROLLBACK_REASON_CODE)
      assert.equal(outer.consecutive_failures, 1)
      assert.equal(outer.last_successful_at?.getTime(), beforeRollback.state?.last_successful_at?.getTime(),
        'held-rollback: the prior lastSuccessfulAt is retained after the failure')

      // ================================================================
      // PASS 4 -- A LATER WRITE. The released application still
      // authenticates, serves and writes on the migrated schema after the
      // failed pass. (A later pass, not a deployment-revert proof.)
      // ================================================================
      const afterRevert = seen('signed aal2, member, after revert',
        await api.tenants(`Bearer ${identity.token}`), memberSecrets)
      assert.equal(afterRevert.status, 200)
      assert.equal(afterRevert.body.tenants.length, 1)
      await old.send('enterGraphPhase', { phase: 'after-revert' })
      const revertBaseline = await f.syncStates()
      const beforeRevert = await licenceEvidence()
      await verifyPass('after-revert', seen('scheduler, fixture token, after revert',
        await api.scheduled(`Bearer ${schedulerSecret}`)), revertBaseline)
      // THE LATER WRITE APPEARS, and the success clock moves past the one the
      // failed pass retained.
      const afterLater = await licenceEvidence()
      assert.deepEqual(licence(afterLater.rows, 'after-revert'), [], 'after-revert: the later values')
      assert.deepEqual(licenceSnapshot(afterLater.snapshot?.payload, 'after-revert'), [],
        'after-revert: the LICENSES baseline moved with the rows')
      assert.ok(later(afterLater.state?.last_successful_at, beforeRevert.state?.last_successful_at),
        'after-revert: the success clock advanced past the retained one')
      assert.equal((await f.authority()).live, true)

      // THE WHOLE RUN: the phases in declared order, each entered once, and
      // nothing refused, denied or resolved outside the scenario.
      const final = await old.send('graphActivity')
      assert.deepEqual(final.transitions, HAW70_WITNESS_PHASES.map((phase, index) =>
        ({ from: HAW70_WITNESS_PHASES[index - 1] ?? null, to: phase })), 'the declared phases, in order, once each')
      assert.deepEqual(final.refusals, [])
      const outbound = await old.send('outboundAttempts')
      for (const attempt of outbound.denied) {
        assert.fail(`the released application attempted ${attempt.transport} to ${attempt.target}`)
      }
      assert.equal(outbound.attempts.some((attempt: any) => String(attempt.target).endsWith(graph.expected.domain)),
        false, 'DNS health stayed deferred: nothing resolved the declared domain')
      context.diagnostic(`outbound attempts observed: ${outbound.attempts.length}`)
    } catch (error) {
      // THE PRIMARY FAILURE IS KEPT, NOT REPLACED. It is settled below beside
      // every cleanup failure, after every cleanup has run.
      primary = { error }
    } finally {
      // THE WHOLE FINALLY IS ONE TOTAL CALL. In order: the child's evidence
      // BEFORE anything is closed (run 46969192306 reported only a two-minute
      // silence on `ready`); on a primary, the child's outbound attempts, since
      // a 401 from token verification cannot by itself say whether the JWKS
      // fetch was refused; then the stop cleanup, which reports THE CLOSE
      // ACTUALLY OBSERVED, and the fixture end, each run whatever the other did,
      // settled with the primary first (run 46986892168's verdict read "refused
      // shutdown" while the ready failure survived only in the markers). The
      // evidence steps are total and their sink is wrapped, so no reply, record
      // or sink failure can skip a cleanup or replace the primary. It lives in
      // the client so a nonconnecting control drives this exact wiring.
      await finishHaw70Witness({
        app: old,
        primary,
        diagnostic: (line) => context.diagnostic(line),
        secrets: [schedulerSecret, ...f.identifiers()],
        cleanups: [{ label: 'fixture end', run: () => f.end() }],
        outboundTimeoutMs: 5_000,
      })
    }
  })
