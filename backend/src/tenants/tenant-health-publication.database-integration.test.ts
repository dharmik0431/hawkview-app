import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import pg from 'pg'
import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from '../generated/prisma/client.js'
import { assertDisposableTestDatabase } from '../prisma/native-alert-test-database.js'
import {
  captureSourceObservations,
  publishTenantHealthObservation,
  sourceObservationKey,
  type HealthPublicationStore,
  type HealthPublicationTx,
  type PreviousHealthEvaluation,
  type SnapshotSourceTag,
  type SourceObservation,
} from './tenant-health-source-publication.js'

/**
 * The saved-health publication protocol against real PostgreSQL: admission,
 * latest, dedupe, mixed-version writer participation and bounded publication
 * cost.
 *
 * The authority statements are the module's own, unmodified. The history read
 * and write go through the installed Prisma client exactly as
 * `TenantsService.healthPublicationStore` binds them, so the tag columns, the
 * observation-sequence ordering and the deferred exact-pointer foreign key are
 * all exercised for real rather than through a fake.
 *
 * WHAT THIS DOES NOT CLAIM. The bounded-cost cases below bound STATEMENT COUNT
 * and ROWS TOUCHED per scope. They are not wall-clock measurements at fleet
 * scale and must not be read as a latency budget.
 *
 * Only the registered hosted disposable job may exercise this witness.
 */
const RUN = process.env.HAWKVIEW_RUN_DATABASE_INTEGRATION_TESTS === '1'
  && process.env.HAWKVIEW_CI_DISPOSABLE_POSTGRES === '1'
const URL = RUN ? assertDisposableTestDatabase().toString() : undefined

const EVALUATED_AT = new Date('2026-11-30T19:00:00.000Z')

type Candidate = {
  healthModelVersion: number
  overallStatus: string
  payload: Record<string, unknown>
  evaluatedAt: Date
}

function candidate(overrides: Partial<Candidate> = {}): Candidate {
  return {
    healthModelVersion: 1,
    overallStatus: 'UNKNOWN',
    payload: { witness: 'haw70-publication' },
    evaluatedAt: EVALUATED_AT,
    ...overrides,
  }
}

async function publicationFixture(context: import('node:test').TestContext) {
  assert.equal(assertDisposableTestDatabase().port, '5432')
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: URL! }) })
  const observer = new pg.Client({ connectionString: URL!, statement_timeout: 25_000 })
  const organizationId = randomUUID()
  const tenants = [randomUUID(), randomUUID()]
  context.after(async () => {
    try {
      await observer.query('ROLLBACK').catch(() => undefined)
      await observer.query('DELETE FROM organizations WHERE id = $1', [organizationId])
      await observer.query('DELETE FROM tenant_health_source_invalidations WHERE organization_id = $1',
        [organizationId])
      await observer.query('DELETE FROM tenant_health_source_authorities WHERE organization_id = $1',
        [organizationId])
    } finally { await Promise.all([observer.end(), prisma.$disconnect()]) }
  })
  await observer.connect()
  await observer.query(`INSERT INTO organizations (id, name, slug, updated_at)
    VALUES ($1, 'HAW-70 publication witness', $2, now())`,
  [organizationId, `haw70-publication-${organizationId}`])
  for (const tenantId of tenants) {
    await observer.query(`INSERT INTO customer_tenants (id, organization_id, microsoft_tenant_id, updated_at)
      VALUES ($1, $2, $3, now())`, [tenantId, organizationId, randomUUID()])
  }

  /**
   * Exactly the binding `TenantsService.healthPublicationStore` builds: the
   * authority statements on the raw path, the history row on the Prisma model
   * API, both inside one interactive transaction.
   */
  const store = (scope: { organizationId: string; customerTenantId: string },
    written: Candidate): HealthPublicationStore => {
    type RawClient = { $queryRawUnsafe<Row>(sql: string, ...values: unknown[]): Promise<Row> }
    const query = (client: RawClient) =>
      (sql: string, params: readonly unknown[]) =>
        client.$queryRawUnsafe<unknown[]>(sql, ...params) as Promise<never[]>
    return {
      query: query(prisma as unknown as RawClient),
      transaction: (work) => prisma.$transaction((transaction) => {
        const tx: HealthPublicationTx = {
          query: query(transaction as unknown as RawClient),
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
          }) as Promise<PreviousHealthEvaluation>,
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
          }) as Promise<PreviousHealthEvaluation>,
          record: async (tag: SnapshotSourceTag | null) => (await transaction.tenantHealthSnapshot.create({
            data: {
              organizationId: scope.organizationId,
              customerTenantId: scope.customerTenantId,
              healthModelVersion: written.healthModelVersion,
              overallStatus: written.overallStatus,
              payload: written.payload as never,
              evaluatedAt: written.evaluatedAt,
              sourceIncarnation: tag?.incarnation ?? null,
              sourceRevision: tag === null ? null : tag.sourceRevision,
              observationSequence: tag === null ? null : tag.observationSequence,
            },
            select: { id: true },
          })).id,
        }
        return work(tx)
      }),
    }
  }

  const rawQuery = {
    query: (sql: string, params: readonly unknown[]) =>
      (prisma as unknown as { $queryRawUnsafe<Row>(sql: string, ...values: unknown[]): Promise<Row> })
        .$queryRawUnsafe<unknown[]>(sql, ...params) as Promise<never[]>,
  }

  const observe = async (tenantId: string) => {
    const captured = await captureSourceObservations(rawQuery, [organizationId])
    return captured.get(sourceObservationKey({ organizationId, customerTenantId: tenantId })) ?? null
  }

  const publish = (tenantId: string, observation: SourceObservation | null,
    written: Candidate = candidate(), supersedes: (previous: PreviousHealthEvaluation) => boolean = () => true) =>
    publishTenantHealthObservation(
      store({ organizationId, customerTenantId: tenantId }, written),
      { organizationId, customerTenantId: tenantId }, observation, supersedes)

  const state = async (tenantId: string) => (await observer.query<{
    incarnation: string; live: boolean; source_revision: string;
    current_snapshot_id: string | null; current_observation_sequence: string;
    pending_invalidations: string;
  }>(`SELECT incarnation::text, live, source_revision::text, current_snapshot_id::text,
        current_observation_sequence::text, pending_invalidations::text
      FROM tenant_health_source_authority_state
      WHERE organization_id = $1 AND customer_tenant_id = $2`, [organizationId, tenantId])).rows[0]

  const snapshots = async (tenantId: string) => (await observer.query<{
    id: string; source_incarnation: string | null; source_revision: string | null;
    observation_sequence: string | null; evaluated_at: Date;
  }>(`SELECT id::text, source_incarnation::text, source_revision::text,
        observation_sequence::text, evaluated_at
      FROM tenant_health_snapshots WHERE organization_id = $1 AND customer_tenant_id = $2
      ORDER BY created_at, id`, [organizationId, tenantId])).rows

  /** A source write an OLD process performs: no protocol, no redeploy. */
  const oldSourceWrite = async (tenantId: string, client: pg.Client = observer) => {
    await client.query(`INSERT INTO tenant_licenses (id, organization_id, customer_tenant_id,
        microsoft_sku_id, sku_part_number, service_plans, updated_at)
      VALUES ($1, $2, $3, $4, 'HAW70_OLD_WRITER', '[{"witness":"old"}]'::jsonb, now())`,
    [randomUUID(), organizationId, tenantId, randomUUID()])
  }

  return { prisma, observer, organizationId, tenants, observe, publish, state, snapshots,
    oldSourceWrite, rawQuery }
}

test('HAW-70 an unmoved source version publishes and becomes the exact current pointer',
  { skip: !RUN, timeout: 60_000 }, async context => {
    const f = await publicationFixture(context)
    const tenantId = f.tenants[0]
    const before = await f.state(tenantId)
    assert.equal(before.current_snapshot_id, null, 'a fresh authority has no pointer')

    const observation = await f.observe(tenantId)
    assert.ok(observation !== null)
    assert.equal(observation.live, true)
    assert.equal(observation.sourceRevision, BigInt(before.source_revision))

    const outcome = await f.publish(tenantId, observation)
    assert.equal(outcome.action, 'published')
    assert.ok(outcome.action === 'published')
    assert.ok(outcome.currency.current)
    assert.equal(outcome.currency.sourceRevision, BigInt(before.source_revision))
    assert.equal(outcome.currency.observationSequence, observation.observationSequence)
    assert.equal(outcome.foldedAppends, 0n, 'a fresh authority had nothing to fold')

    const after = await f.state(tenantId)
    assert.equal(after.current_snapshot_id, outcome.snapshotId)
    assert.equal(after.current_observation_sequence, observation.observationSequence.toString())
    assert.equal(after.pending_invalidations, '0')
    const [written] = await f.snapshots(tenantId)
    assert.equal(written.source_incarnation, before.incarnation)
    assert.equal(written.source_revision, before.source_revision)
    assert.equal(written.observation_sequence, observation.observationSequence.toString())
  })

test('HAW-70 a source change between the capture and the write is recorded, never published',
  { skip: !RUN, timeout: 60_000 }, async context => {
    const f = await publicationFixture(context)
    const tenantId = f.tenants[0]
    const observation = await f.observe(tenantId)
    assert.ok(observation !== null)

    // The evaluation read its inputs, and THEN a source moved. The evaluation
    // is real history, but it describes a version that is no longer current.
    await f.oldSourceWrite(tenantId)
    const moved = await f.state(tenantId)
    assert.equal(moved.pending_invalidations, '1')

    const outcome = await f.publish(tenantId, observation)
    assert.equal(outcome.action, 'recorded')
    assert.ok(outcome.action === 'recorded')
    assert.equal(outcome.currency.current, false)
    assert.ok(!outcome.currency.current)
    assert.equal(outcome.currency.reason, 'SOURCE_SUPERSEDED')
    assert.equal(outcome.foldedAppends, 1n, 'the pending append really was consumed')

    const after = await f.state(tenantId)
    assert.equal(after.current_snapshot_id, null, 'a superseded evaluation never becomes current')
    // The fold DID happen: the pending append was consumed into the row, which
    // is what makes the comparison a comparison rather than a guess.
    assert.equal(after.pending_invalidations, '0')
    assert.equal(after.source_revision, String(BigInt(observation.sourceRevision!) + 1n))

    const [written] = await f.snapshots(tenantId)
    // Tagged with the version it was COMPUTED FROM, not the version observed at
    // write time. Borrowing the newer revision would be a false claim that the
    // newer sources were read.
    assert.equal(written.source_revision, observation.sourceRevision!.toString())
    assert.notEqual(written.source_revision, after.source_revision)
  })

test('HAW-70 a slower evaluation cannot overwrite a newer published pointer',
  { skip: !RUN, timeout: 60_000 }, async context => {
    const f = await publicationFixture(context)
    const tenantId = f.tenants[0]
    // Two evaluations observe the SAME unmoved version. The slower one must not
    // win by finishing last.
    const slow = await f.observe(tenantId)
    const fast = await f.observe(tenantId)
    assert.ok(slow !== null && fast !== null)
    assert.ok(fast.observationSequence > slow.observationSequence,
      'the sequence orders evaluations independently of any clock')

    const published = await f.publish(tenantId, fast)
    assert.equal(published.action, 'published')
    const pointed = await f.state(tenantId)

    const late = await f.publish(tenantId, slow)
    assert.equal(late.action, 'recorded')
    assert.ok(late.action === 'recorded')
    assert.ok(!late.currency.current)
    assert.equal(late.currency.reason, 'OBSERVATION_NOT_NEWEST')
    assert.deepEqual(await f.state(tenantId), pointed, 'the newer pointer is untouched')
  })

test('HAW-70 latest is the newest observation, not the newest evaluation time',
  { skip: !RUN, timeout: 60_000 }, async context => {
    const f = await publicationFixture(context)
    const tenantId = f.tenants[0]

    // Publish a LOW observation carrying a LATE clock, then a HIGH observation
    // carrying an EARLY clock. If dedupe ordered by evaluated_at it would
    // compare against the wrong row, which is the defect this replaces.
    const first = await f.observe(tenantId)
    assert.ok(first !== null)
    const lateClock = await f.publish(tenantId, first,
      candidate({ evaluatedAt: new Date('2026-12-31T23:59:59.000Z'), overallStatus: 'LATE_CLOCK' }))
    assert.equal(lateClock.action, 'published')

    const second = await f.observe(tenantId)
    assert.ok(second !== null)
    assert.ok(second.observationSequence > first.observationSequence)
    const earlyClock = await f.publish(tenantId, second,
      candidate({ evaluatedAt: new Date('2026-01-01T00:00:00.000Z'), overallStatus: 'EARLY_CLOCK' }))
    assert.equal(earlyClock.action, 'published')

    // The dedupe comparison is handed the row with the HIGHEST observation
    // sequence, which is the early-clock row.
    const seen: PreviousHealthEvaluation[] = []
    const third = await f.observe(tenantId)
    const outcome = await f.publish(tenantId, third, candidate(), (previous) => {
      seen.push(previous)
      return true
    })
    assert.equal(outcome.action, 'published')
    assert.equal(seen.length, 1)
    assert.equal(seen[0]?.overallStatus, 'EARLY_CLOCK',
      'ordering by evaluated_at would have returned LATE_CLOCK')
  })

test('HAW-70 a replaced incarnation and a dead or absent authority never publish',
  { skip: !RUN, timeout: 60_000 }, async context => {
    const f = await publicationFixture(context)
    const tenantId = f.tenants[0]

    // INCARNATION REPLACED. The tenant is deleted and re-created under the same
    // identifier while an evaluation is in flight.
    const stale = await f.observe(tenantId)
    assert.ok(stale !== null)
    await f.observer.query('DELETE FROM customer_tenants WHERE id = $1', [tenantId])
    await f.observer.query(`INSERT INTO customer_tenants
      (id, organization_id, microsoft_tenant_id, updated_at) VALUES ($1, $2, $3, now())`,
    [tenantId, f.organizationId, randomUUID()])
    const reborn = await f.state(tenantId)
    assert.notEqual(reborn.incarnation, stale.incarnation)
    const replaced = await f.publish(tenantId, stale)
    assert.equal(replaced.action, 'recorded')
    assert.ok(replaced.action === 'recorded')
    assert.ok(!replaced.currency.current)
    assert.equal(replaced.currency.reason, 'INCARNATION_REPLACED')
    assert.equal((await f.state(tenantId)).current_snapshot_id, null)

    // NO AUTHORITY ROW. The untagged form is permitted by
    // `tenant_health_snapshots_source_tag_complete` precisely for this case.
    const otherTenantId = f.tenants[1]
    await f.observer.query(`DELETE FROM tenant_health_source_authorities
      WHERE organization_id = $1 AND customer_tenant_id = $2`, [f.organizationId, otherTenantId])
    const unauthorized = await f.publish(otherTenantId, await f.observe(otherTenantId))
    assert.equal(unauthorized.action, 'recorded')
    assert.ok(unauthorized.action === 'recorded')
    assert.ok(!unauthorized.currency.current)
    assert.equal(unauthorized.currency.reason, 'SOURCE_UNAUTHORIZED')
    const [untagged] = await f.snapshots(otherTenantId)
    assert.equal(untagged.source_incarnation, null)
    assert.equal(untagged.source_revision, null)
    assert.equal(untagged.observation_sequence, null)

    // DEAD AUTHORITY. Nothing is written at all: a tombstoned scope acquires no
    // new evidence, and the history foreign key would refuse it anyway.
    const deadTenantId = randomUUID()
    await f.observer.query(`INSERT INTO customer_tenants
      (id, organization_id, microsoft_tenant_id, updated_at) VALUES ($1, $2, $3, now())`,
    [deadTenantId, f.organizationId, randomUUID()])
    const liveObservation = await f.observe(deadTenantId)
    await f.observer.query(`UPDATE tenant_health_source_authorities SET live = false
      WHERE organization_id = $1 AND customer_tenant_id = $2`, [f.organizationId, deadTenantId])
    const refused = await f.publish(deadTenantId, liveObservation)
    assert.equal(refused.action, 'refused')
    assert.ok(refused.action === 'refused')
    assert.ok(!refused.currency.current)
    assert.equal(refused.currency.reason, 'SOURCE_NOT_LIVE')
    assert.equal((await f.snapshots(deadTenantId)).length, 0)
  })

test('HAW-70 an old process keeps participating without redeploy, in both rollout directions',
  { skip: !RUN, timeout: 120_000 }, async context => {
    const f = await publicationFixture(context)
    const tenantId = f.tenants[0]
    const legacy = new pg.Client({ connectionString: URL!, statement_timeout: 25_000 })
    await legacy.connect()
    try {
      // API-NEW / CRON-OLD. The new side publishes; the old side writes a
      // source with no knowledge of the protocol and still invalidates, because
      // the trigger does it. Nothing was deployed to the old side.
      const observation = await f.observe(tenantId)
      assert.equal((await f.publish(tenantId, observation)).action, 'published')
      const pointed = await f.state(tenantId)
      assert.ok(pointed.current_snapshot_id !== null)

      await f.oldSourceWrite(tenantId, legacy)
      const invalidated = await f.state(tenantId)
      assert.equal(invalidated.pending_invalidations, '1',
        'an old writer participates through the trigger, not through its own code')
      assert.equal(invalidated.current_snapshot_id, null,
        'the pointer an old source write invalidates stops being current immediately')

      // API-OLD / CRON-NEW. The old side writes HISTORY the way released code
      // does: untagged, no authority interaction. It must neither become
      // current nor disturb what is.
      const fresh = await f.observe(tenantId)
      assert.equal((await f.publish(tenantId, fresh)).action, 'published')
      const republished = await f.state(tenantId)
      await legacy.query(`INSERT INTO tenant_health_snapshots
        (id, organization_id, customer_tenant_id, health_model_version, overall_status,
         payload, evaluated_at)
        VALUES ($1, $2, $3, 1, 'OLD_WRITER', '{"witness":"old-history"}'::jsonb, now())`,
      [randomUUID(), f.organizationId, tenantId])
      assert.deepEqual(await f.state(tenantId), republished,
        'an untagged legacy history row cannot move the pointer')

      // The new reader ignores it. Its clock is LATER than the published row's,
      // so an evaluated_at ordering would have selected it.
      const seen: PreviousHealthEvaluation[] = []
      await f.publish(tenantId, await f.observe(tenantId), candidate(), (previous) => {
        seen.push(previous)
        return false
      })
      assert.equal(seen.length, 1)
      assert.notEqual(seen[0]?.overallStatus, 'OLD_WRITER',
        'the version-aware reader must not consider an untagged legacy row')

      // OLD WORK IN FLIGHT ACROSS THE CUTOVER. A source transaction that began
      // before the publisher, and commits after it, still invalidates: its
      // append is invisible to the fold, so it survives.
      const beforeInflight = await f.state(tenantId)
      assert.ok(beforeInflight.current_snapshot_id !== null)
      await legacy.query('BEGIN')
      await f.oldSourceWrite(tenantId, legacy)
      const concurrent = await f.observe(tenantId)
      const published = await f.publish(tenantId, concurrent)
      assert.equal(published.action, 'published',
        'the publisher cannot see the uncommitted append and proceeds')
      assert.ok((await f.state(tenantId)).current_snapshot_id !== null)
      await legacy.query('COMMIT')
      const settled = await f.state(tenantId)
      assert.equal(settled.pending_invalidations, '1')
      assert.equal(settled.current_snapshot_id, null,
        'old in-flight work makes the just-published pointer not current, with no draining')

      // REVERT COMPATIBILITY. With the new code gone the database is unchanged
      // and old writers keep working: the foundation check still accepts an
      // untagged row, and no source write is refused by the protocol.
      await legacy.query(`INSERT INTO tenant_health_snapshots
        (id, organization_id, customer_tenant_id, health_model_version, overall_status,
         payload, evaluated_at)
        VALUES ($1, $2, $3, 1, 'AFTER_REVERT', '{}'::jsonb, now())`,
      [randomUUID(), f.organizationId, tenantId])
      await f.oldSourceWrite(tenantId, legacy)
      assert.equal((await f.state(tenantId)).live, true)
    } finally {
      await legacy.query('ROLLBACK').catch(() => undefined)
      await legacy.end()
    }
  })

test('HAW-70 publication cost is bounded by statements and by per-scope rows at 1,001 tenants',
  { skip: !RUN, timeout: 300_000 }, async context => {
    const f = await publicationFixture(context)
    const FLEET = 1_001

    // One statement creates the fleet. The per-row authorize trigger gives each
    // tenant its own authority in the same transaction.
    const created = await f.observer.query(`INSERT INTO customer_tenants
        (id, organization_id, microsoft_tenant_id, updated_at)
      SELECT gen_random_uuid(), $1, gen_random_uuid(), now()
        FROM generate_series(1, $2::int)`, [f.organizationId, FLEET])
    assert.equal(created.rowCount, FLEET)
    const scoped = Number((await f.observer.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM tenant_health_source_authority_state
        WHERE organization_id = $1 AND live`, [f.organizationId])).rows[0].count)
    // The fixture's own two tenants are in scope as well.
    assert.equal(scoped, FLEET + f.tenants.length)

    // ONE capture statement for the whole fleet. This is the property that
    // makes publication cost bounded: no per-tenant round trip before the read.
    // Counted at the boundary the module actually calls, so the claim is about
    // statements issued rather than about statements the SQL text suggests.
    const issued: string[] = []
    const counted = {
      query: (sql: string, params: readonly unknown[]) => {
        issued.push(sql)
        return f.rawQuery.query(sql, params)
      },
    }
    const captured = await captureSourceObservations(counted, [f.organizationId])
    assert.equal(issued.length, 1, 'the fleet-wide capture is exactly one statement')
    assert.equal(captured.size, scoped, 'one statement captures every authorized scope')
    // Every scope got its OWN observation: a shared sequence value would make
    // two tenants' evaluations indistinguishable in order.
    assert.equal(new Set([...captured.values()].map(entry => entry.observationSequence)).size, scoped)

    // ONE fleet-wide source statement appends exactly one row per affected
    // scope: not one per row, and not one for the statement.
    await f.observer.query(`INSERT INTO tenant_licenses (id, organization_id, customer_tenant_id,
        microsoft_sku_id, sku_part_number, service_plans, updated_at)
      SELECT gen_random_uuid(), $1, tenant.id, gen_random_uuid(), 'HAW70_FLEET',
             '[{"witness":"fleet"}]'::jsonb, now()
        FROM customer_tenants AS tenant
       WHERE tenant.organization_id = $1`, [f.organizationId])
    const appended = (await f.observer.query<{
      scopes: string; max_per_scope: string; min_per_scope: string;
    }>(`SELECT count(*)::text AS scopes, max(per_scope)::text AS max_per_scope,
               min(per_scope)::text AS min_per_scope
          FROM (SELECT customer_tenant_id, count(*) AS per_scope
                  FROM tenant_health_source_invalidations WHERE organization_id = $1
                 GROUP BY customer_tenant_id) AS grouped`, [f.organizationId])).rows[0]
    // Exactly one per scope, for every scope: not one per row, and not one for
    // the statement. Both bounds matter -- a maximum of 1 with a minimum of 0
    // would mean some scope was missed entirely.
    assert.equal(appended.max_per_scope, '1')
    assert.equal(appended.min_per_scope, '1')
    assert.equal(appended.scopes, String(scoped))

    // The per-scope access path exists, so folding one tenant does not read the
    // fleet's appends. This asserts the index, not a planner choice: at this
    // row count the planner may legitimately prefer a sequential scan.
    const index = (await f.observer.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes
        WHERE schemaname = 'public' AND tablename = 'tenant_health_source_invalidations'
          AND indexname = 'tenant_health_source_invalidations_scope_idx'`)).rows
    assert.equal(index.length, 1)
    assert.match(index[0].indexdef, /\(organization_id, customer_tenant_id, id\)/)

    // Folding ONE scope consumes that scope's appends and no others.
    const [tenantId] = [...captured.keys()].map(key => key.split(':')[1])
    const before = Number((await f.observer.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM tenant_health_source_invalidations
        WHERE organization_id = $1`, [f.organizationId])).rows[0].count)
    const outcome = await f.publish(tenantId,
      captured.get(sourceObservationKey({ organizationId: f.organizationId, customerTenantId: tenantId })) ?? null)
    // That scope's single append is folded, so its captured version is stale by
    // exactly one and the evaluation is recorded rather than published.
    assert.equal(outcome.action, 'recorded')
    const after = Number((await f.observer.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM tenant_health_source_invalidations
        WHERE organization_id = $1`, [f.organizationId])).rows[0].count)
    assert.equal(before - after, 1, 'the fold touches exactly one scope')
    assert.equal(Number((await f.observer.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM tenant_health_source_invalidations
        WHERE organization_id = $1 AND customer_tenant_id = $2`,
      [f.organizationId, tenantId])).rows[0].count), 0)
  })

test('HAW-70 folding against an existing pointer commits instead of violating the deferred key',
  { skip: !RUN, timeout: 120_000 }, async context => {
    const f = await publicationFixture(context)
    const tenantId = f.tenants[0]

    // Establish a REAL pointer through the real path. Every earlier case in
    // this file starts unpointed, which is exactly why none of them reached
    // this branch.
    const first = await f.publish(tenantId, await f.observe(tenantId))
    assert.equal(first.action, 'published')
    const pointed = await f.state(tenantId)
    assert.ok(pointed.current_snapshot_id !== null, 'the fixture must start POINTED')
    const pointedRevision = BigInt(pointed.source_revision)

    // Capture, then let a health input append. The capture is now stale by one.
    const stale = await f.observe(tenantId)
    assert.ok(stale !== null)
    await f.oldSourceWrite(tenantId)
    assert.equal((await f.state(tenantId)).pending_invalidations, '1')

    // THE REPRODUCER. The fold advances the revision past the revision the
    // pointer's snapshot carries. The exact-pointer foreign key includes the
    // revision and is DEFERRABLE INITIALLY DEFERRED, so before 20261130190300
    // this COMMIT violated it and rolled back the fold AND the history row --
    // and `persistTenantHealthSnapshot` catches the error, so the only symptom
    // was a warning line while publication silently stopped working for this
    // tenant forever.
    const outcome = await f.publish(tenantId, stale)
    assert.equal(outcome.action, 'recorded', 'it commits; it does not throw')
    assert.ok(!outcome.currency.current)
    assert.equal(outcome.currency.reason, 'SOURCE_SUPERSEDED')
    assert.equal(outcome.foldedAppends, 1n)

    const after = await f.state(tenantId)
    assert.equal(after.current_snapshot_id, null, 'a consuming fold clears the pointer')
    assert.equal(after.current_observation_sequence, '0')
    assert.equal(after.pending_invalidations, '0')
    assert.equal(after.source_revision, String(pointedRevision + 1n))
    // The committed state is coherent: the history row is tagged with the
    // version it was computed from, and the earlier pointer's row survives.
    const rows = await f.snapshots(tenantId)
    assert.equal(rows.length, 2)
    assert.equal(rows[0].observation_sequence !== null, true)
    assert.equal(rows[1].source_revision, stale.sourceRevision!.toString())

    // A publication that consumes NOTHING must leave a valid pointer standing:
    // an unchanged revision is still current, and clearing it unconditionally
    // would make every poll drop current health.
    const republished = await f.publish(tenantId, await f.observe(tenantId))
    assert.equal(republished.action, 'published')
    const repointed = await f.state(tenantId)
    assert.ok(repointed.current_snapshot_id !== null)
    const unchanged = await f.publish(tenantId, await f.observe(tenantId), candidate(), () => false)
    assert.equal(unchanged.action, 'deduplicated')
    assert.ok(unchanged.currency.current, 'the pointer already carries an equivalent evaluation')
    assert.equal(unchanged.foldedAppends, 0n)
    assert.deepEqual(await f.state(tenantId), repointed,
      'a zero-consumption dedupe exit leaves the pointer exactly as it was')

    // AND A DEDUPE EXIT AFTER A CONSUMING FOLD ALSO COMMITS -- the second
    // non-repointing exit the review named, with the same deferred-key
    // consequence before the correction.
    //
    // It has to be reached with a capture taken BEFORE the append. A capture
    // taken AFTER one belongs to the new effective revision, so it is
    // publishable and the fold repoints; the dedupe exit it would take is the
    // CURRENT one, which requires a pointer the fold just cleared. Capturing
    // first makes the capture stale by exactly one, which is what sends the
    // evaluation down the non-current branch.
    const staleCapture = await f.observe(tenantId)
    assert.ok(staleCapture !== null)
    await f.oldSourceWrite(tenantId)
    const deduped = await f.publish(tenantId, staleCapture, candidate(), () => false)
    assert.equal(deduped.foldedAppends, 1n, 'this exit folded')
    assert.equal(deduped.action, 'deduplicated', 'and it exited without repointing')
    assert.ok(!deduped.currency.current)
    assert.equal(deduped.currency.reason, 'SOURCE_SUPERSEDED')
    const afterStale = await f.state(tenantId)
    assert.equal(afterStale.current_snapshot_id, null)
    assert.equal(afterStale.current_observation_sequence, '0')
    assert.equal(afterStale.pending_invalidations, '0')
    assert.equal(afterStale.source_revision,
      String(BigInt(repointed.source_revision) + 1n))

    // THE CONTROL FOR THE OTHER DIRECTION, kept explicitly: a capture taken
    // AFTER an append is the FIRST valid observation of the new revision, so
    // the same callback that answers "unchanged" must NOT suppress it -- the
    // only admissible dedupe predecessor is the snapshot the authority
    // currently points at, and a consuming fold leaves none. It must publish
    // and leave a new current pointer.
    await f.oldSourceWrite(tenantId)
    const freshAfterAppend = await f.publish(
      tenantId, await f.observe(tenantId), candidate(), () => false)
    assert.equal(freshAfterAppend.action, 'published',
      'a fresh capture after an append is the first valid observation of its revision')
    assert.equal(freshAfterAppend.foldedAppends, 1n)
    assert.ok(freshAfterAppend.currency.current)
    const afterFresh = await f.state(tenantId)
    assert.ok(afterFresh.current_snapshot_id !== null)
    assert.equal(afterFresh.pending_invalidations, '0')
    assert.equal(afterFresh.source_revision,
      String(BigInt(repointed.source_revision) + 2n))
  })

test('HAW-70 dedupe cannot suppress the first valid observation of a new source revision',
  { skip: !RUN, timeout: 120_000 }, async context => {
    const f = await publicationFixture(context)
    const tenantId = f.tenants[0]

    // Publish, so a tagged row and a pointer exist at revision R.
    const healthy = candidate({ overallStatus: 'HEALTHY' })
    assert.equal((await f.publish(tenantId, await f.observe(tenantId), healthy)).action, 'published')
    const atR = await f.state(tenantId)
    assert.ok(atR.current_snapshot_id !== null)

    // An EXISTING participating source moves. A no-op `sync_states` update is
    // the right reproducer: it invalidates conservatively, and after
    // 20261130190300 it appends like every other source. A licence
    // `last_seen_at` update would NOT work here -- the registered include list
    // deliberately excludes that column.
    const syncState = randomUUID()
    await f.observer.query(`INSERT INTO sync_states
        (id, organization_id, customer_tenant_id, resource_type, status, updated_at)
      VALUES ($1, $2, $3, 'USERS', 'SUCCEEDED', now())`,
    [syncState, f.organizationId, tenantId])
    await f.observer.query('UPDATE sync_states SET status = status WHERE id = $1', [syncState])
    const moved = await f.state(tenantId)
    assert.ok(BigInt(moved.source_revision) > BigInt(atR.source_revision),
      'the source really moved')
    assert.equal(moved.current_snapshot_id, null, 'and current health was cleared')

    // Now evaluate UNCHANGED health inside the dedupe window. The predecessor
    // must not be "any tagged row of this incarnation": the R row would suppress
    // this evaluation and leave the scope permanently unpointed. The predecessor
    // is the CURRENT pointer, and there is none, so this publishes.
    const suppressing = () => false
    const outcome = await f.publish(tenantId, await f.observe(tenantId), healthy, suppressing)
    assert.equal(outcome.action, 'published',
      'a newer source revision must not be suppressed by an older tagged row')
    assert.ok(outcome.currency.current)
    const republished = await f.state(tenantId)
    assert.ok(republished.current_snapshot_id !== null, 'the scope is pointed again')
    assert.equal(republished.source_revision, moved.source_revision)

    // And the same unchanged evaluation at the SAME revision now dedupes,
    // because the pointer carries it. Bounded polling is preserved; only the
    // unsafe suppression is gone.
    const polled = await f.publish(tenantId, await f.observe(tenantId), healthy, suppressing)
    assert.equal(polled.action, 'deduplicated')
    assert.ok(polled.currency.current)
    assert.deepEqual(await f.state(tenantId), republished)
  })

test('HAW-70 repeated failed captures record untrusted evidence once, not once per poll',
  { skip: !RUN, timeout: 120_000 }, async context => {
    const f = await publicationFixture(context)
    // A representative cohort, because the amplification the review names is
    // per tenant per poll.
    const cohort = await f.observer.query<{ id: string }>(`INSERT INTO customer_tenants
        (id, organization_id, microsoft_tenant_id, updated_at)
      SELECT gen_random_uuid(), $1, gen_random_uuid(), now() FROM generate_series(1, 5)
      RETURNING id::text AS id`, [f.organizationId])
    const scopes = cohort.rows.map(row => row.id)
    // Remove their authorities, which is what an absent grant, a missing
    // migration or a failed capture looks like to the publisher.
    await f.observer.query(`DELETE FROM tenant_health_source_authorities
      WHERE organization_id = $1 AND customer_tenant_id = ANY($2::uuid[])`,
    [f.organizationId, scopes])

    // The service's real policy: an unchanged signature inside the window does
    // not write. Applied to the untagged class, that bounds the failure history
    // without borrowing a source version or authorizing anything.
    const unchangedWithinWindow = (previous: PreviousHealthEvaluation) =>
      previous === null || previous.overallStatus !== 'UNKNOWN'
    const written = candidate({ overallStatus: 'UNKNOWN' })
    for (let poll = 0; poll < 4; poll += 1) {
      for (const tenantId of scopes) {
        const outcome = await f.publish(tenantId, null, written, unchangedWithinWindow)
        assert.ok(!outcome.currency.current)
        assert.equal(outcome.currency.reason, 'SOURCE_UNAUTHORIZED')
        assert.equal(outcome.action, poll === 0 ? 'recorded' : 'deduplicated')
      }
    }
    for (const tenantId of scopes) {
      const rows = await f.snapshots(tenantId)
      assert.equal(rows.length, 1, 'four polls, one untrusted row')
      assert.equal(rows[0].source_incarnation, null, 'and it is still untagged')
      assert.equal(rows[0].source_revision, null)
      assert.equal(rows[0].observation_sequence, null)
    }
  })

test('HAW-70 the measured 1,001-tenant publication budget: plan, bytes, memory, occupancy, history and latency',
  { skip: !RUN, timeout: 900_000 }, async context => {
    const f = await publicationFixture(context)
    const FLEET = 1_001

    // One statement creates the fleet; the per-row authorize trigger gives each
    // tenant its own authority in the same transaction.
    assert.equal((await f.observer.query(`INSERT INTO customer_tenants
        (id, organization_id, microsoft_tenant_id, updated_at)
      SELECT gen_random_uuid(), $1, gen_random_uuid(), now()
        FROM generate_series(1, $2::int)`, [f.organizationId, FLEET])).rowCount, FLEET)
    const scopes = Number((await f.observer.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM tenant_health_source_authority_state
        WHERE organization_id = $1 AND live`, [f.organizationId])).rows[0].count)
    assert.equal(scopes, FLEET + f.tenants.length)

    // A participating source write per tenant, in ONE statement, so every scope
    // has work to fold.
    await f.observer.query(`INSERT INTO tenant_licenses (id, organization_id, customer_tenant_id,
        microsoft_sku_id, sku_part_number, service_plans, updated_at)
      SELECT gen_random_uuid(), $1, tenant.id, gen_random_uuid(), 'HAW70_BUDGET',
             '[{"witness":"budget"}]'::jsonb, now()
        FROM customer_tenants AS tenant WHERE tenant.organization_id = $1`, [f.organizationId])

    const size = async () => (await f.observer.query<{ relname: string; bytes: string }>(
      `SELECT relname, pg_total_relation_size(c.oid)::text AS bytes
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND relname IN
          ('tenant_health_source_invalidations', 'tenant_health_snapshots',
           'tenant_health_source_authorities')
        ORDER BY relname`, [])).rows
    const backends = async () => Number((await f.observer.query<{ n: string }>(
      `SELECT numbackends::text AS n FROM pg_stat_database WHERE datname = current_database()`,
      [])).rows[0].n)

    // ---- QUERY PLAN and MEMORY, measured on the real capture statement -----
    //
    // EXPLAIN ANALYZE of the statement the module actually issues, with its
    // real parameter. `nextval` is volatile, so this executes the capture for
    // real; that is intended -- a plan for a statement nobody runs proves
    // nothing.
    // `EXPLAIN (FORMAT JSON)` returns a column literally named `QUERY PLAN`. A
    // TypeScript generic renames no runtime column, so reading `.plan` yielded
    // undefined and threw on the next line -- before a single metric was
    // measured. The column is read by its real name and its shape is checked
    // rather than assumed.
    const explained = await f.observer.query<Record<'QUERY PLAN', unknown>>(
      `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
       SELECT state.organization_id::text, state.customer_tenant_id::text,
              nextval('public.tenant_health_observation_sequence')::text,
              state.incarnation::text, state.source_revision::text, state.live
         FROM public.tenant_health_source_authority_state AS state
        WHERE state.organization_id = ANY($1::uuid[])`, [[f.organizationId]])
    assert.equal(explained.rows.length, 1)
    const planColumn = explained.rows[0]['QUERY PLAN']
    assert.ok(Array.isArray(planColumn),
      `EXPLAIN FORMAT JSON must return an array under "QUERY PLAN", got ${typeof planColumn}`)
    assert.equal(planColumn.length, 1)
    const plan = planColumn[0] as { Plan: Record<string, unknown>; 'Execution Time': number }
    assert.ok(plan !== null && typeof plan === 'object' && typeof plan.Plan === 'object',
      'the plan entry must carry a Plan object')
    assert.equal(typeof plan['Execution Time'], 'number',
      'ANALYZE must report an execution time, or this is not an analysed plan')
    const nodes: Array<Record<string, unknown>> = []
    const walk = (node: Record<string, unknown>) => {
      nodes.push(node)
      for (const child of (node.Plans as Array<Record<string, unknown>> | undefined) ?? []) walk(child)
    }
    walk(plan.Plan)
    // BOUNDED ROWS: the capture returns one row per authorized scope. A plan
    // whose top node returned more than that would mean the lateral fold had
    // multiplied rows, which is the shape that does not scale.
    assert.equal(Number(plan.Plan['Actual Rows']), scopes,
      'the fleet capture returns exactly one row per scope')
    // BOUNDED MEMORY: nothing spills to disk. A disk sort or a batched hash at
    // this size is the signal that the statement is not bounded by the scope
    // count, and it is what a latency budget would blame.
    for (const node of nodes) {
      assert.notEqual(node['Sort Space Type'], 'Disk',
        `${String(node['Node Type'])} spilled a sort to disk`)
      if (node['Hash Batches'] !== undefined) {
        assert.equal(Number(node['Hash Batches']), 1,
          `${String(node['Node Type'])} batched a hash, so it exceeded work_mem`)
      }
    }
    // PLAN MEMORY IS REPORTED, NOT INFERRED. PostgreSQL 16 reports
    // `Peak Memory Usage` only on Hash and Memoize nodes and `Sort Space Used`
    // only on sorts. A plan with neither says NOTHING about its memory, so the
    // absence is recorded as unknown -- it was read as 0 kB, which is a claim
    // the plan never made.
    const memoryReports = nodes.flatMap(node => [
      ...(node['Peak Memory Usage'] === undefined ? []
        : [{ node: String(node['Node Type']), field: 'Peak Memory Usage', kb: Number(node['Peak Memory Usage']) }]),
      ...(node['Sort Space Used'] === undefined ? []
        : [{ node: String(node['Node Type']), field: `Sort Space Used (${String(node['Sort Space Type'])})`,
          kb: Number(node['Sort Space Used']) }]),
    ])
    const peakMemory: number | null = memoryReports.length === 0 ? null
      : memoryReports.reduce((highest, report) => Math.max(highest, report.kb), 0)
    // 64 MiB is far above anything this plan should need and well inside a
    // default container. It is a CEILING over the REPORTED values only; an
    // unreported plan is neither under nor over it.
    for (const report of memoryReports) {
      assert.ok(Number.isFinite(report.kb) && report.kb < 64 * 1024,
        `${report.node} ${report.field} ${report.kb} kB exceeded the ceiling`)
    }

    // ---- CONNECTION OCCUPANCY ---------------------------------------------
    const backendsBefore = await backends()
    // AWAITED, before the timed work starts: an unawaited read raced the
    // capture on another connection and could reject unobserved.
    const sizeBefore = await size()

    // ---- LATENCY and HISTORY WORK over the whole fleet --------------------
    const captureStarted = process.hrtime.bigint()
    const captured = await captureSourceObservations(f.rawQuery, [f.organizationId])
    const captureMs = Number(process.hrtime.bigint() - captureStarted) / 1e6
    assert.equal(captured.size, scopes)

    const publishStarted = process.hrtime.bigint()
    let published = 0
    for (const [key, observation] of captured) {
      const tenantId = key.split(':')[1]
      const outcome = await f.publish(tenantId, observation)
      if (outcome.action === 'published') published += 1
    }
    const publishMs = Number(process.hrtime.bigint() - publishStarted) / 1e6

    // Every scope published: each capture read the folded view, so each fold
    // consumed exactly the appends its own capture had already accounted for.
    assert.equal(published, scopes, 'every scope published on its first pass')
    // HISTORY WORK is one row per scope, not one per source row and not one per
    // append.
    assert.equal(Number((await f.observer.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM tenant_health_snapshots WHERE organization_id = $1`,
      [f.organizationId])).rows[0].count), scopes)
    // And every append was consumed, so the log is empty rather than growing.
    assert.equal(Number((await f.observer.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM tenant_health_source_invalidations
        WHERE organization_id = $1`, [f.organizationId])).rows[0].count), 0)
    assert.equal(Number((await f.observer.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM tenant_health_source_authority_state
        WHERE organization_id = $1 AND current_snapshot_id IS NOT NULL`,
      [f.organizationId])).rows[0].count), scopes, 'and every scope is pointed')

    // OCCUPANCY: the fleet publication used the connections it already had. It
    // opens no pool of its own and does not fan out per tenant.
    assert.ok(await backends() <= backendsBefore + 1,
      'the fleet publication must not open additional backends')

    // BYTES: growth is proportional to the scopes, and the log does not retain
    // the fleet's appends after folding.
    const grown = await size()
    const before = new Map(sizeBefore.map(row => [row.relname, BigInt(row.bytes)]))
    const after = new Map(grown.map(row => [row.relname, BigInt(row.bytes)]))
    const snapshotGrowth = (after.get('tenant_health_snapshots') ?? 0n)
      - (before.get('tenant_health_snapshots') ?? 0n)
    // A generous per-scope ceiling: the payload is a full health projection, so
    // tens of kilobytes each is expected and 128 KiB is the ceiling.
    assert.ok(snapshotGrowth < BigInt(scopes) * 128n * 1024n,
      `history grew ${snapshotGrowth} bytes for ${scopes} scopes`)

    // LATENCY, stated as a ceiling rather than a promise. These are hosted-CI
    // figures on a loopback disposable database; they bound the shape of the
    // cost -- one statement to capture, one short transaction per scope -- and
    // are not a production service-level objective.
    assert.ok(captureMs < 30_000, `fleet capture took ${captureMs.toFixed(0)} ms`)
    assert.ok(publishMs < 600_000, `fleet publication took ${publishMs.toFixed(0)} ms`)
    context.diagnostic(`HAW-70 1,001-tenant budget: scopes=${scopes}`
      + ` capture=${captureMs.toFixed(0)}ms publish=${publishMs.toFixed(0)}ms`
      + ` perScope=${(publishMs / scopes).toFixed(1)}ms`
      + ` planRows=${plan.Plan['Actual Rows']} planMs=${plan['Execution Time']}`
      + ` peakPlanMemoryKb=${peakMemory === null ? 'unknown (no node reported memory)' : peakMemory}`
      + ` planMemoryReports=${JSON.stringify(memoryReports)}`
      // Relation growth is STORAGE on disk, not bytes transferred to a client.
      + ` historyRelationGrowthBytes=${snapshotGrowth} backendsBefore=${backendsBefore}`)
  })
