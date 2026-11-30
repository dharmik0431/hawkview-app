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
          latestTagged: (incarnation) => transaction.tenantHealthSnapshot.findFirst({
            where: {
              organizationId: scope.organizationId,
              customerTenantId: scope.customerTenantId,
              sourceIncarnation: incarnation,
              observationSequence: { not: null },
            },
            orderBy: { observationSequence: 'desc' },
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
    assert.equal(outcome.status, 'published')
    assert.ok(outcome.status === 'published')
    assert.equal(outcome.sourceRevision, BigInt(before.source_revision))
    assert.equal(outcome.observationSequence, observation.observationSequence)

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
    assert.equal(outcome.status, 'recorded')
    assert.ok(outcome.status === 'recorded')
    assert.equal(outcome.reason, 'SOURCE_SUPERSEDED')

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
    assert.equal(published.status, 'published')
    const pointed = await f.state(tenantId)

    const late = await f.publish(tenantId, slow)
    assert.equal(late.status, 'recorded')
    assert.ok(late.status === 'recorded')
    assert.equal(late.reason, 'OBSERVATION_NOT_NEWEST')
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
    assert.equal(lateClock.status, 'published')

    const second = await f.observe(tenantId)
    assert.ok(second !== null)
    assert.ok(second.observationSequence > first.observationSequence)
    const earlyClock = await f.publish(tenantId, second,
      candidate({ evaluatedAt: new Date('2026-01-01T00:00:00.000Z'), overallStatus: 'EARLY_CLOCK' }))
    assert.equal(earlyClock.status, 'published')

    // The dedupe comparison is handed the row with the HIGHEST observation
    // sequence, which is the early-clock row.
    const seen: PreviousHealthEvaluation[] = []
    const third = await f.observe(tenantId)
    const outcome = await f.publish(tenantId, third, candidate(), (previous) => {
      seen.push(previous)
      return true
    })
    assert.equal(outcome.status, 'published')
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
    assert.equal(replaced.status, 'recorded')
    assert.ok(replaced.status === 'recorded')
    assert.equal(replaced.reason, 'INCARNATION_REPLACED')
    assert.equal((await f.state(tenantId)).current_snapshot_id, null)

    // NO AUTHORITY ROW. The untagged form is permitted by
    // `tenant_health_snapshots_source_tag_complete` precisely for this case.
    const otherTenantId = f.tenants[1]
    await f.observer.query(`DELETE FROM tenant_health_source_authorities
      WHERE organization_id = $1 AND customer_tenant_id = $2`, [f.organizationId, otherTenantId])
    const unauthorized = await f.publish(otherTenantId, await f.observe(otherTenantId))
    assert.equal(unauthorized.status, 'recorded')
    assert.ok(unauthorized.status === 'recorded')
    assert.equal(unauthorized.reason, 'SOURCE_UNAUTHORIZED')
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
    assert.equal(refused.status, 'refused')
    assert.ok(refused.status === 'refused')
    assert.equal(refused.reason, 'SOURCE_NOT_LIVE')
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
      assert.equal((await f.publish(tenantId, observation)).status, 'published')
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
      assert.equal((await f.publish(tenantId, fresh)).status, 'published')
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
      assert.equal(published.status, 'published',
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
    assert.equal(outcome.status, 'recorded')
    const after = Number((await f.observer.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM tenant_health_source_invalidations
        WHERE organization_id = $1`, [f.organizationId])).rows[0].count)
    assert.equal(before - after, 1, 'the fold touches exactly one scope')
    assert.equal(Number((await f.observer.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM tenant_health_source_invalidations
        WHERE organization_id = $1 AND customer_tenant_id = $2`,
      [f.organizationId, tenantId])).rows[0].count), 0)
  })
