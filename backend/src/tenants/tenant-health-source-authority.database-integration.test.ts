import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from '../generated/prisma/client.js'
import { assertDisposableTestDatabase } from '../prisma/native-alert-test-database.js'
import { PrismaService } from '../prisma/prisma.service.js'
import { ChangeEvidenceService } from '../changes/change-evidence.service.js'
import { AuditReconciliationIncompleteError, TenantSyncService } from './tenant-sync.service.js'
import { deriveAuditReconciliationResources } from './audit-change-reconciliation.js'
import { directoryAuditSecurityIncident } from './directory-audit-security-incident.js'
import { validatedLicenseRows } from './license-validation.js'
import { releaseTenantVisitLease, tryAcquireTenantVisitLease, type TenantVisitLeaseOwner } from './tenant-visit-lease-store.js'
import { TENANT_VISIT_DURATION_MS } from './tenant-visit-lifecycle.js'
import {
  attemptHistoricalHealthReconciliation as reconcile,
  HISTORICAL_RECONCILIATION_GENERATION as repairGeneration,
  HISTORICAL_RECONCILIATION_FINGERPRINT as repairFingerprint,
} from './tenant-health-historical-reconciliation.js'
import {
  captureSourceObservation, publishTenantHealthObservation,
  type HealthPublicationStore, type HealthPublicationTx, type HealthSourceScope, type PreviousHealthEvaluation,
} from './tenant-health-source-publication.js'

// The registered backend CI applies committed migrations before this suite.
// Only the registered hosted disposable job may exercise this migration witness.
const RUN = process.env.HAWKVIEW_RUN_DATABASE_INTEGRATION_TESTS === '1'
  && process.env.HAWKVIEW_CI_DISPOSABLE_POSTGRES === '1'
const URL = RUN ? assertDisposableTestDatabase().toString() : undefined

const migrations = [
  '20261109150000_tenant_health_source_authority_foundation',
  '20261109150100_tenant_health_exact_source_index',
  '20261109150200_tenant_health_attach_source_key',
  '20261109150300_tenant_health_source_authority_table',
  '20261109150400_tenant_health_source_authority_backfill',
  '20261109150500_tenant_health_snapshot_constraint_validation',
]

function sqlState(expected: string) {
  return (error: unknown): boolean =>
    typeof error === 'object' && error !== null && 'code' in error && error.code === expected
}

function isNumericOverflow(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const value = error as { code?: unknown; meta?: { code?: unknown;
    driverAdapterError?: { cause?: { kind?: unknown; code?: unknown; originalCode?: unknown } } } }
  const cause = value.meta?.driverAdapterError?.cause
  return value.code === '22003' || (value.code === 'P2010' && (value.meta?.code === '22003' ||
    (cause?.kind === 'postgres' && (cause.code === '22003' || cause.originalCode === '22003')) ||
    (cause?.kind === 'ValueOutOfRange' && cause.originalCode === '22003')))
}

test('HAW-70 overflow validator recognizes the installed Prisma transaction adapter without database access', async t => {
  // An unconnected client routes the transaction query to a synthetic server
  // error. Exercise the real adapter/client envelope without opening a database.
  const pool = new pg.Pool()
  const connection = Object.assign(new pg.Client(), { release: () => {} })
  t.mock.method(connection, 'connect', async () => { throw new Error('Database connections are forbidden in this test') })
  const statements: string[] = []
  t.mock.method(connection, 'query', async (query: { text: string }) => {
    statements.push(query.text)
    if (query.text === 'SELECT 1') throw Object.assign(new Error('bigint out of range'), { code: '22003', severity: 'ERROR' })
    assert.ok(['BEGIN', 'ROLLBACK'].includes(query.text), 'Only synthetic transaction control is permitted')
    return { rows: [], rowCount: 0, fields: [], command: query.text, oid: 0 }
  })
  t.mock.method(pool, 'query', async () => { throw new Error('Pool queries are forbidden in this test') })
  t.mock.method(pool, 'connect', async () => connection)
  const client = new PrismaClient({ adapter: new PrismaPg(pool) })
  try {
    await assert.rejects(client.$transaction(tx => tx.$executeRawUnsafe('SELECT 1')), (error: unknown) => {
      const value = error as { code: string; meta: { driverAdapterError: { cause: { kind: string } } } }
      assert.equal(value.code, 'P2010', 'The real Prisma client must wrap the injected driver error')
      assert.equal(value.meta.driverAdapterError.cause.kind, 'ValueOutOfRange')
      return isNumericOverflow(error)
    })
    assert.deepEqual(statements, ['BEGIN', 'SELECT 1', 'ROLLBACK'])
  } finally {
    await client.$disconnect()
    await pool.end()
  }
  for (const error of [null, new Error('bigint out of range'), { code: '57014' },
    { code: 'P2010', meta: { code: '23505' } },
    { code: 'P2010', meta: { driverAdapterError: { cause: { kind: 'ValueOutOfRange' } } } },
    { code: 'P2010', meta: { driverAdapterError: { cause: { kind: 'ValueOutOfRange', originalCode: '57014' } } } },
  ]) assert.equal(isNumericOverflow(error), false, 'Only an exact numeric-overflow SQLSTATE is accepted')
})

test('HAW-70 late receipt-lock contention defers after releasing earlier source locks',
  { skip: !RUN, timeout: 60_000 }, async () => {
    const observer = new pg.Client({ connectionString: URL!, statement_timeout: 3_000 })
    const blocker = new pg.Client({ connectionString: URL!, statement_timeout: 3_000 })
    const probe = new pg.Client({ connectionString: URL!, statement_timeout: 3_000 })
    const prisma = new PrismaService()
    const [org, tenant, snapshot] = Array.from({ length: 3 }, () => randomUUID())
    const sourceLock = `LOCK TABLE public.organizations, public.customer_tenants,
      public.directory_audit_logs, public.tenant_health_snapshots,
      public.tenant_health_source_authorities IN EXCLUSIVE MODE NOWAIT`
    const readAuthority = async () => (await observer.query(
      `SELECT incarnation::text, source_revision::text, live, current_snapshot_id::text,
              current_observation_sequence::text FROM public.tenant_health_source_authorities
        WHERE organization_id = $1 AND customer_tenant_id = $2`, [org, tenant])).rows
    const readReceipt = async () => (await observer.query(
      `SELECT generation, protocol_fingerprint FROM public.tenant_health_reconciliation_generations
        WHERE generation = $1`, [repairGeneration])).rows
    const readMigrationHistory = async () => (await observer.query(
      `SELECT id, migration_name, checksum, started_at::text, finished_at::text,
              rolled_back_at::text, applied_steps_count, md5(COALESCE(logs, '')) AS log_digest
         FROM public._prisma_migrations ORDER BY id`)).rows
    const assertMarkerHeld = async () => {
      const held = await blocker.query(
        `SELECT 1 FROM pg_catalog.pg_locks WHERE pid = pg_backend_pid()
          AND relation = 'public.tenant_health_reconciliation_generations'::regclass
          AND mode = 'ShareLock' AND granted`)
      assert.equal(held.rowCount, 1, 'The competing marker lock must remain held during the probe')
    }
    const assertSourcesFree = async () => {
      await probe.query('BEGIN')
      try { await probe.query(sourceLock) } finally { await probe.query('ROLLBACK') }
    }
    await observer.connect()
    try {
      await blocker.connect()
      try {
        await probe.connect()
        try {
          assert.deepEqual(await readReceipt(), [], 'This witness precedes the fixed-generation success case')
          await observer.query('BEGIN')
          await observer.query(`INSERT INTO organizations (id, name, slug, updated_at)
            VALUES ($1, 'HAW-70 late-lock fixture', $2, now())`, [org, `haw70-${org}`])
          await observer.query(`INSERT INTO customer_tenants (id, organization_id, microsoft_tenant_id, updated_at)
            VALUES ($1, $2, $3, now())`, [tenant, org, randomUUID()])
          await observer.query(`INSERT INTO tenant_health_snapshots
            (id, organization_id, customer_tenant_id, health_model_version, overall_status, payload,
             evaluated_at, source_incarnation, source_revision, observation_sequence)
            SELECT $1, organization_id, customer_tenant_id, 1, 'UNKNOWN', '{}'::jsonb,
                   now(), incarnation, source_revision, 1 FROM tenant_health_source_authorities
             WHERE organization_id = $2 AND customer_tenant_id = $3`, [snapshot, org, tenant])
          await observer.query(`UPDATE tenant_health_source_authorities
            SET current_snapshot_id = $1, current_observation_sequence = 1
            WHERE organization_id = $2 AND customer_tenant_id = $3`, [snapshot, org, tenant])
          await observer.query('COMMIT')
          const before = await readAuthority()
          assert.equal(before.length, 1)
          assert.equal(before[0].current_snapshot_id, snapshot)
          const historyBefore = await readMigrationHistory()
          await assertSourcesFree()
          await blocker.query('BEGIN')
          await blocker.query('LOCK TABLE public.tenant_health_reconciliation_generations IN SHARE MODE')
          await assertMarkerHeld()

          const startedAt = performance.now()
          assert.deepEqual(await reconcile(prisma), { outcome: 'deferred', reason: 'source_lock_unavailable' },
            'The real adapter must preserve a recognized lock error; other errors are not deferrals')
          assert.ok(performance.now() - startedAt < 8_000,
            'The exploratory attempt has 2s acquisition + 5s transaction limits, with 1s CI headroom')
          await assertMarkerHeld()
          await assertSourcesFree()
          await assertMarkerHeld()
          assert.deepEqual(await readAuthority(), before)
          assert.deepEqual(await readReceipt(), [])
          assert.deepEqual(await readMigrationHistory(), historyBefore)
          await blocker.query('ROLLBACK')

          // A later ordinary attempt reaches its receipt after contention ends.
          // Abort before commit to preserve the fixed generation for the next
          // test. This is not an automatic-retry or successful-deployment proof.
          const interrupted = new Error('stop recovered attempt before commit')
          const aborting = {
            $transaction: (callback: (tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0]) => Promise<unknown>,
              options: Parameters<typeof prisma.$transaction>[1]) => prisma.$transaction(async tx => {
              assert.equal((await callback(tx) as { outcome: string }).outcome, 'completed')
              const changed = await tx.$queryRawUnsafe<Array<{ source_revision: bigint; current_snapshot_id: string | null }>>(
                `SELECT source_revision, current_snapshot_id FROM public.tenant_health_source_authorities
                  WHERE organization_id = $1::uuid AND customer_tenant_id = $2::uuid`, org, tenant)
              assert.equal(changed[0].source_revision, BigInt(before[0].source_revision) + 1n)
              assert.equal(changed[0].current_snapshot_id, null)
              assert.deepEqual(await readAuthority(), before)
              assert.deepEqual(await readReceipt(), [])
              throw interrupted
            }, options),
          } as unknown as Pick<PrismaService, '$transaction'>
          await assert.rejects(reconcile(aborting), error => error === interrupted)
          await assertSourcesFree()
          assert.deepEqual(await readAuthority(), before)
          assert.deepEqual(await readReceipt(), [])
          assert.deepEqual(await readMigrationHistory(), historyBefore)
        } finally {
          try { await probe.query('ROLLBACK') } finally { await probe.end() }
        }
      } finally {
        try { await blocker.query('ROLLBACK') } finally { await blocker.end() }
      }
    } finally {
      try {
        await observer.query('ROLLBACK')
        await observer.query('DELETE FROM organizations WHERE id = $1', [org])
      } finally { await prisma.$disconnect(); await observer.end() }
    }
  })

for (const overflowStage of ['current-authority', 'orphan-tombstone'] as const) {
  test(`HAW-70 ${overflowStage} revision overflow rolls back the entire reconciliation`,
    { skip: !RUN, timeout: 60_000 }, async () => {
      const observer = new pg.Client({ connectionString: URL!, statement_timeout: 3_000 })
      const probe = new pg.Client({ connectionString: URL!, statement_timeout: 3_000 })
      const prisma = new PrismaService()
      const [org, snapshot] = [randomUUID(), randomUUID()]
      // Same-organization UUID ordering makes the ordinary current row eligible
      // before the overflowing current row. It does not expose statement internals.
      const [current, overflowing] = [randomUUID(), randomUUID()].sort()
      const readAuthorities = async () => (await observer.query(
        `SELECT customer_tenant_id::text, incarnation::text, source_revision::text, live,
                current_snapshot_id::text, current_observation_sequence::text
           FROM public.tenant_health_source_authorities WHERE organization_id = $1
           ORDER BY customer_tenant_id`, [org])).rows
      const readSnapshots = async () => (await observer.query(
        `SELECT id::text, customer_tenant_id::text, source_incarnation::text,
                source_revision::text, observation_sequence::text, payload, evaluated_at::text
           FROM public.tenant_health_snapshots WHERE organization_id = $1 ORDER BY id`, [org])).rows
      const readReceipt = async () => (await observer.query(
        `SELECT generation, protocol_fingerprint FROM public.tenant_health_reconciliation_generations
          WHERE generation = $1`, [repairGeneration])).rows
      const readMigrationHistory = async () => (await observer.query(
        `SELECT id, migration_name, checksum, started_at::text, finished_at::text,
                rolled_back_at::text, applied_steps_count, md5(COALESCE(logs, '')) AS log_digest
           FROM public._prisma_migrations ORDER BY id`)).rows
      await observer.connect()
      try {
        await probe.connect()
        try {
          assert.deepEqual(await readReceipt(), [], 'Overflow witnesses precede committed generation success')
          assert.deepEqual((await observer.query(`SELECT organization_id::text, customer_tenant_id::text
            FROM public.tenant_health_source_authorities WHERE source_revision = 9223372036854775807`)).rows, [],
          'An unrelated max-revision row must not cause this fixture to pass')
          await observer.query('BEGIN')
          await observer.query(`INSERT INTO organizations (id, name, slug, updated_at)
            VALUES ($1, 'HAW-70 overflow fixture', $2, now())`, [org, `haw70-${org}`])
          for (const tenant of overflowStage === 'current-authority' ? [current, overflowing] : [current]) {
            await observer.query(`INSERT INTO customer_tenants (id, organization_id, microsoft_tenant_id, updated_at)
              VALUES ($1, $2, $3, now())`, [tenant, org, randomUUID()])
          }
          await observer.query(`UPDATE tenant_health_source_authorities SET source_revision = 7
            WHERE organization_id = $1 AND customer_tenant_id = $2`, [org, current])
          if (overflowStage === 'current-authority') {
            await observer.query(`UPDATE tenant_health_source_authorities SET source_revision = 9223372036854775807
              WHERE organization_id = $1 AND customer_tenant_id = $2`, [org, overflowing])
          } else {
            await observer.query(`INSERT INTO tenant_health_source_authorities
              (organization_id, customer_tenant_id, source_revision, live)
              VALUES ($1, $2, 9223372036854775807, true)`, [org, overflowing])
          }
          await observer.query(`INSERT INTO tenant_health_snapshots
            (id, organization_id, customer_tenant_id, health_model_version, overall_status, payload,
             evaluated_at, source_incarnation, source_revision, observation_sequence)
            SELECT $1, organization_id, customer_tenant_id, 1, 'UNKNOWN', '{}'::jsonb,
                   now(), incarnation, source_revision, 1 FROM tenant_health_source_authorities
             WHERE organization_id = $2 AND customer_tenant_id = $3`, [snapshot, org, current])
          await observer.query(`UPDATE tenant_health_source_authorities
            SET current_snapshot_id = $1, current_observation_sequence = 1
            WHERE organization_id = $2 AND customer_tenant_id = $3`, [snapshot, org, current])
          await observer.query('COMMIT')
          const before = await readAuthorities()
          assert.equal(before.length, 2)
          const originalCurrent = before.find(row => row.customer_tenant_id === current)!
          assert.equal(originalCurrent.current_snapshot_id, snapshot)
          assert.equal(before.find(row => row.customer_tenant_id === overflowing)!.source_revision, '9223372036854775807')
          const snapshotsBefore = await readSnapshots()
          assert.equal(snapshotsBefore.length, 1)
          const historyBefore = await readMigrationHistory()
          let currentUpsertCompleted = false
          const observing = {
            $transaction: (callback: (tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0]) => Promise<unknown>,
              options: Parameters<typeof prisma.$transaction>[1]) => prisma.$transaction(async tx => {
              const transaction = {
                $queryRawUnsafe: tx.$queryRawUnsafe.bind(tx),
                $executeRawUnsafe: async (sql: string, ...values: unknown[]) => {
                  const count = await tx.$executeRawUnsafe(sql, ...values)
                  if (sql.startsWith('INSERT INTO public.tenant_health_source_authorities')) {
                    currentUpsertCompleted = true
                    const changed = await tx.$queryRawUnsafe<Array<{
                      incarnation: string; source_revision: bigint; current_snapshot_id: string | null
                    }>>(`SELECT incarnation::text, source_revision, current_snapshot_id::text
                         FROM public.tenant_health_source_authorities
                        WHERE organization_id = $1::uuid AND customer_tenant_id = $2::uuid`, org, current)
                    assert.equal(changed[0].source_revision, 8n)
                    assert.notEqual(changed[0].incarnation, originalCurrent.incarnation)
                    assert.equal(changed[0].current_snapshot_id, null)
                    assert.deepEqual(await readAuthorities(), before, 'Earlier repair is not externally visible')
                  }
                  return count
                },
              } as unknown as typeof tx
              return callback(transaction)
            }, options),
          } as unknown as Pick<PrismaService, '$transaction'>
          // Require actual numeric overflow, not an unrelated prerequisite,
          // timeout, connection, or synthetic observer assertion failure.
          await assert.rejects(reconcile(observing), isNumericOverflow)
          assert.equal(currentUpsertCompleted, overflowStage === 'orphan-tombstone',
            'Late overflow must follow an observed successful real current-authority UPSERT')
          await probe.query('BEGIN')
          try {
            await probe.query(`LOCK TABLE public.organizations, public.customer_tenants,
              public.directory_audit_logs, public.tenant_health_snapshots,
              public.tenant_health_source_authorities, public.tenant_health_reconciliation_generations
              IN EXCLUSIVE MODE NOWAIT`)
          } finally { await probe.query('ROLLBACK') }
          assert.deepEqual(await readAuthorities(), before)
          assert.deepEqual(await readSnapshots(), snapshotsBefore)
          assert.deepEqual(await readReceipt(), [], 'Overflow cannot leave a completion receipt')
          assert.deepEqual(await readMigrationHistory(), historyBefore)
        } finally {
          try { await probe.query('ROLLBACK') } finally { await probe.end() }
        }
      } finally {
        try {
          await observer.query('ROLLBACK')
          // Remove max-revision fixtures before tenant deletion can itself
          // overflow its tombstone trigger. This is disposable-test cleanup.
          await observer.query('DELETE FROM tenant_health_source_authorities WHERE organization_id = $1', [org])
          await observer.query('DELETE FROM organizations WHERE id = $1', [org])
        } finally { await prisma.$disconnect(); await observer.end() }
      }
    })
}

test('HAW-70 precommit database session loss rolls back repair and permits a fresh attempt',
  { skip: !RUN, timeout: 60_000 }, async () => {
    // This destructive fixture is hosted-CI-only; the shared parser validates
    // the exact provisioning workflow, job, database and role on this port.
    assert.equal(assertDisposableTestDatabase().port, '5432', 'Session termination is registered-CI-only')
    const observer = new pg.Client({ connectionString: URL!, statement_timeout: 3_000 })
    const prisma = new PrismaService()
    const recovery = new PrismaService()
    const [org, tenant, snapshot] = Array.from({ length: 3 }, () => randomUUID())
    const application = `haw70-loss-${randomUUID()}`
    const tables = ['organizations', 'customer_tenants', 'directory_audit_logs',
      'tenant_health_snapshots', 'tenant_health_source_authorities', 'tenant_health_reconciliation_generations']
    type Transaction = Parameters<Parameters<typeof prisma.$transaction>[0]>[0]
    const readAuthority = async () => (await observer.query(
      `SELECT incarnation::text, source_revision::text, live, current_snapshot_id::text,
              current_observation_sequence::text FROM public.tenant_health_source_authorities
        WHERE organization_id = $1 AND customer_tenant_id = $2`, [org, tenant])).rows
    const readSnapshots = async () => (await observer.query(
      `SELECT id::text, source_incarnation::text, source_revision::text,
              observation_sequence::text, payload, evaluated_at::text
         FROM public.tenant_health_snapshots WHERE organization_id = $1 ORDER BY id`, [org])).rows
    const readReceipt = async () => (await observer.query(
      `SELECT generation, protocol_fingerprint FROM public.tenant_health_reconciliation_generations
        WHERE generation = $1`, [repairGeneration])).rows
    const readMigrationHistory = async () => (await observer.query(
      `SELECT id, migration_name, checksum, started_at::text, finished_at::text,
              rolled_back_at::text, applied_steps_count, md5(COALESCE(logs, '')) AS log_digest
         FROM public._prisma_migrations ORDER BY id`)).rows
    const assertLocksFree = async () => {
      await observer.query('BEGIN')
      try {
        await observer.query(`LOCK TABLE public.organizations, public.customer_tenants,
          public.directory_audit_logs, public.tenant_health_snapshots,
          public.tenant_health_source_authorities, public.tenant_health_reconciliation_generations
          IN EXCLUSIVE MODE NOWAIT`)
      } finally { await observer.query('ROLLBACK') }
    }
    await observer.connect()
    try {
      await Promise.all([prisma.$connect(), recovery.$connect()])
      assert.deepEqual(await readReceipt(), [], 'Session-loss witness precedes committed generation success')
      await observer.query('BEGIN')
      await observer.query(`INSERT INTO organizations (id, name, slug, updated_at)
        VALUES ($1, 'HAW-70 session-loss fixture', $2, now())`, [org, `haw70-${org}`])
      await observer.query(`INSERT INTO customer_tenants (id, organization_id, microsoft_tenant_id, updated_at)
        VALUES ($1, $2, $3, now())`, [tenant, org, randomUUID()])
      await observer.query(`INSERT INTO tenant_health_snapshots
        (id, organization_id, customer_tenant_id, health_model_version, overall_status, payload,
         evaluated_at, source_incarnation, source_revision, observation_sequence)
        SELECT $1, organization_id, customer_tenant_id, 1, 'UNKNOWN', '{}'::jsonb,
               now(), incarnation, source_revision, 1 FROM tenant_health_source_authorities
         WHERE organization_id = $2 AND customer_tenant_id = $3`, [snapshot, org, tenant])
      await observer.query(`UPDATE tenant_health_source_authorities
        SET current_snapshot_id = $1, current_observation_sequence = 1
        WHERE organization_id = $2 AND customer_tenant_id = $3`, [snapshot, org, tenant])
      await observer.query('COMMIT')
      const before = await readAuthority()
      assert.equal(before.length, 1)
      assert.equal(before[0].current_snapshot_id, snapshot)
      const snapshotsBefore = await readSnapshots()
      const historyBefore = await readMigrationHistory()
      const assertUncommittedRepair = async (tx: Transaction) => {
        const [changed] = await tx.$queryRawUnsafe<Array<{
          incarnation: string; source_revision: bigint; current_snapshot_id: string | null
        }>>(`SELECT incarnation::text, source_revision, current_snapshot_id::text
             FROM public.tenant_health_source_authorities
            WHERE organization_id = $1::uuid AND customer_tenant_id = $2::uuid`, org, tenant)
        assert.notEqual(changed.incarnation, before[0].incarnation)
        assert.equal(changed.source_revision, BigInt(before[0].source_revision) + 1n)
        assert.equal(changed.current_snapshot_id, null)
        assert.deepEqual(await tx.$queryRawUnsafe(
          `SELECT generation, protocol_fingerprint FROM public.tenant_health_reconciliation_generations
            WHERE generation = $1`, repairGeneration),
        [{ generation: repairGeneration, protocol_fingerprint: repairFingerprint }])
        assert.deepEqual(await readAuthority(), before)
        assert.deepEqual(await readReceipt(), [])
      }
      let reachedRealCommitAfterLoss = false
      const disconnected = {
        $transaction: (callback: (tx: Transaction) => Promise<unknown>,
          options: Parameters<typeof prisma.$transaction>[1]) => prisma.$transaction(async tx => {
          await tx.$queryRawUnsafe("SELECT set_config('application_name', $1, true)", application)
          const result = await callback(tx)
          assert.deepEqual(result, { outcome: 'completed', generation: repairGeneration, fingerprint: repairFingerprint })
          await assertUncommittedRepair(tx)
          const [identity] = await tx.$queryRawUnsafe<Array<{ pid: number; started: string }>>(
            `SELECT pid, backend_start::text AS started FROM pg_catalog.pg_stat_activity
              WHERE pid = pg_backend_pid()`)
          assert.ok(Number.isInteger(identity.pid) && identity.pid > 0)
          // Exactly this test's transaction must still hold every repair lock.
          const held = await observer.query<{ relname: string }>(
            `SELECT c.relname FROM pg_catalog.pg_locks l
               JOIN pg_catalog.pg_class c ON c.oid = l.relation
               JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
               JOIN pg_catalog.pg_stat_activity a ON a.pid = l.pid
              WHERE a.pid = $1 AND a.backend_start = $2::timestamptz
                AND a.application_name = $3 AND a.datname = current_database() AND a.usename = current_user
                AND a.pid <> pg_backend_pid() AND n.nspname = 'public'
                AND c.relname = ANY($4::text[]) AND l.mode = 'ExclusiveLock' AND l.granted`,
            [identity.pid, identity.started, application, tables])
          assert.deepEqual(held.rows.map(row => row.relname).sort(), [...tables].sort())
          // Positive timeout waits for confirmed termination on PostgreSQL 16.
          // No other backend is selected; no synthetic error replaces loss.
          const terminated = await observer.query(
            `SELECT pg_terminate_backend(a.pid, 1000) AS terminated FROM pg_catalog.pg_stat_activity a
              WHERE a.pid = $1 AND a.backend_start = $2::timestamptz AND a.application_name = $3
                AND a.datname = current_database() AND a.usename = current_user AND a.pid <> pg_backend_pid()`,
            [identity.pid, identity.started, application])
          assert.deepEqual(terminated.rows, [{ terminated: true }])
          await observer.query('SELECT pg_stat_clear_snapshot()')
          assert.deepEqual((await observer.query(
            `SELECT pid FROM pg_catalog.pg_stat_activity WHERE pid = $1 AND backend_start = $2::timestamptz`,
            [identity.pid, identity.started])).rows, [])
          reachedRealCommitAfterLoss = true
          return result // Real Prisma commit must now reject on the lost session.
        }, options),
      } as unknown as Pick<PrismaService, '$transaction'>
      await assert.rejects(reconcile(disconnected))
      assert.equal(reachedRealCommitAfterLoss, true, 'A prerequisite or observer assertion must not count as session loss')
      await assertLocksFree()
      assert.deepEqual(await readAuthority(), before)
      assert.deepEqual(await readSnapshots(), snapshotsBefore)
      assert.deepEqual(await readReceipt(), [])
      assert.deepEqual(await readMigrationHistory(), historyBefore)

      // A new service can reach a complete repair. Deliberately roll it back to
      // preserve the immutable generation for the later committed-success case.
      const interrupted = new Error('rollback fresh recovery fixture before commit')
      const recovering = {
        $transaction: (callback: (tx: Transaction) => Promise<unknown>,
          options: Parameters<typeof recovery.$transaction>[1]) => recovery.$transaction(async tx => {
          assert.equal((await callback(tx) as { outcome: string }).outcome, 'completed')
          await assertUncommittedRepair(tx)
          throw interrupted
        }, options),
      } as unknown as Pick<PrismaService, '$transaction'>
      await assert.rejects(reconcile(recovering), error => error === interrupted)
      await assertLocksFree()
      assert.deepEqual(await readAuthority(), before)
      assert.deepEqual(await readSnapshots(), snapshotsBefore)
      assert.deepEqual(await readReceipt(), [])
      assert.deepEqual(await readMigrationHistory(), historyBefore)
    } finally {
      try {
        await observer.query('ROLLBACK')
        await observer.query('DELETE FROM organizations WHERE id = $1', [org])
      } finally {
        try { await Promise.all([prisma.$disconnect(), recovery.$disconnect()]) } finally { await observer.end() }
      }
    }
  })

test('HAW-70 competing reconciliation runners recover after rollback and do not repeat a committed repair',
  { skip: !RUN, timeout: 60_000 }, async () => {
    const client = new pg.Client({ connectionString: URL!, statement_timeout: 3_000 })
    const prisma = new PrismaService()
    const contender = new PrismaService()
    const [org, missing, current, deadCurrent, orphan, deadAbsent, snapshot] =
      Array.from({ length: 7 }, () => randomUUID())
    type Authority = { customer_tenant_id: string; incarnation: string; source_revision: string;
      live: boolean; current_snapshot_id: string | null; current_observation_sequence: string }
    const readAuthorities = async () => (await client.query<Authority>(
      `SELECT customer_tenant_id::text, incarnation::text, source_revision::text, live,
              current_snapshot_id::text, current_observation_sequence::text
         FROM public.tenant_health_source_authorities WHERE organization_id = $1
         ORDER BY customer_tenant_id`, [org])).rows
    const readReceipt = async () => (await client.query(
      `SELECT generation, protocol_fingerprint FROM public.tenant_health_reconciliation_generations
        WHERE generation = $1`, [repairGeneration])).rows
    await client.connect()
    try {
      await Promise.all([prisma.$connect(), contender.$connect()])
      assert.deepEqual(await readReceipt(), [], 'Each registered job needs a fresh disposable database')
      await client.query('BEGIN')
      await client.query(`INSERT INTO organizations (id, name, slug, updated_at)
        VALUES ($1, 'HAW-70 historical repair fixture', $2, now())`, [org, `haw70-${org}`])
      for (const tenant of [missing, current, deadCurrent]) {
        await client.query(`INSERT INTO customer_tenants (id, organization_id, microsoft_tenant_id, updated_at)
          VALUES ($1, $2, $3, now())`, [tenant, org, randomUUID()])
      }
      // Synthesize pre-trigger historical states without disabling any writer.
      await client.query(`DELETE FROM tenant_health_source_authorities
        WHERE organization_id = $1 AND customer_tenant_id = $2`, [org, missing])
      await client.query(`UPDATE tenant_health_source_authorities SET live = false, source_revision = 7
        WHERE organization_id = $1 AND customer_tenant_id = $2`, [org, deadCurrent])
      await client.query(`INSERT INTO tenant_health_source_authorities
        (organization_id, customer_tenant_id, source_revision, live)
        VALUES ($1, $2, 9, true), ($1, $3, 11, false)`, [org, orphan, deadAbsent])
      await client.query(`INSERT INTO tenant_health_snapshots
        (id, organization_id, customer_tenant_id, health_model_version, overall_status, payload,
         evaluated_at, source_incarnation, source_revision, observation_sequence)
        SELECT $1, organization_id, customer_tenant_id, 1, 'UNKNOWN', '{}'::jsonb,
               now(), incarnation, source_revision, 1 FROM tenant_health_source_authorities
         WHERE organization_id = $2 AND customer_tenant_id = $3`, [snapshot, org, current])
      await client.query(`UPDATE tenant_health_source_authorities
        SET current_snapshot_id = $1, current_observation_sequence = 1
        WHERE organization_id = $2 AND customer_tenant_id = $3`, [snapshot, org, current])
      await client.query('COMMIT')
      const before = await readAuthorities()
      const readSnapshots = async () => (await client.query(
        `SELECT id::text, source_incarnation::text, source_revision::text,
                observation_sequence::text, payload, evaluated_at::text
           FROM public.tenant_health_snapshots WHERE organization_id = $1 ORDER BY id`, [org])).rows
      const readMigrationHistory = async () => (await client.query(
        `SELECT id, migration_name, checksum, started_at::text, finished_at::text,
                rolled_back_at::text, applied_steps_count, md5(COALESCE(logs, '')) AS log_digest
           FROM public._prisma_migrations ORDER BY id`)).rows
      const snapshotsBefore = await readSnapshots()
      const historyBefore = await readMigrationHistory()
      type Transaction = Parameters<Parameters<typeof prisma.$transaction>[0]>[0]
      const assertOpponentDefers = async (holder: Transaction, opponent: PrismaService) => {
        const [owner] = await holder.$queryRawUnsafe<Array<{ pid: number }>>('SELECT pg_backend_pid() AS pid')
        const observing = {
          $transaction: (callback: (tx: Transaction) => Promise<unknown>,
            options: Parameters<typeof prisma.$transaction>[1]) => opponent.$transaction(async tx => {
            const [other] = await tx.$queryRawUnsafe<Array<{ pid: number }>>('SELECT pg_backend_pid() AS pid')
            assert.notEqual(other.pid, owner.pid, 'Contending attempts must use distinct database sessions')
            return callback(tx)
          }, options),
        } as unknown as Pick<PrismaService, '$transaction'>
        // The real NOWAIT source lock must reject the opponent. No fabricated
        // lock error or timing sleep is used to make the contender defer.
        assert.deepEqual(await reconcile(observing), { outcome: 'deferred', reason: 'source_lock_unavailable' })
        assert.deepEqual(await readAuthorities(), before, 'No uncommitted repair becomes externally visible')
        assert.deepEqual(await readReceipt(), [], 'No uncommitted receipt becomes externally visible')
      }
      const interrupted = new Error('injected rollback before commit')
      const aborting = {
        $transaction: (callback: (tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0]) => Promise<unknown>,
          options: Parameters<typeof prisma.$transaction>[1]) => prisma.$transaction(async tx => {
          assert.equal((await callback(tx) as { outcome: string }).outcome, 'completed')
          await assertOpponentDefers(tx, contender)
          throw interrupted
        }, options),
      } as unknown as Pick<PrismaService, '$transaction'>
      await assert.rejects(reconcile(aborting), error => error === interrupted)
      assert.deepEqual(await readAuthorities(), before)
      assert.deepEqual(await readReceipt(), [], 'An interrupted transaction records no completion')
      assert.deepEqual(await readSnapshots(), snapshotsBefore)
      assert.deepEqual(await readMigrationHistory(), historyBefore)
      await client.query('BEGIN')
      try {
        await client.query(`LOCK TABLE public.organizations, public.customer_tenants,
          public.directory_audit_logs, public.tenant_health_snapshots,
          public.tenant_health_source_authorities, public.tenant_health_reconciliation_generations
          IN EXCLUSIVE MODE NOWAIT`)
      } finally { await client.query('ROLLBACK') }

      const lostResult = new Error('injected loss of success result after confirmed commit')
      let committed = false
      const recovering = {
        $transaction: async (callback: (tx: Transaction) => Promise<unknown>,
          options: Parameters<typeof contender.$transaction>[1]) => {
          const result = await contender.$transaction(async tx => {
            const repaired = await callback(tx)
            assert.deepEqual(repaired, { outcome: 'completed',
              generation: repairGeneration, fingerprint: repairFingerprint })
            // B now owns the repair boundary; A must defer until B commits.
            await assertOpponentDefers(tx, prisma)
            return repaired
          }, options)
          assert.deepEqual(result, { outcome: 'completed',
            generation: repairGeneration, fingerprint: repairFingerprint })
          committed = true
          // This models a lost caller-visible result, not a real process crash,
          // lost network acknowledgment or uncertain database commit outcome.
          throw lostResult
        },
      } as unknown as Pick<PrismaService, '$transaction'>
      await assert.rejects(reconcile(recovering), error => error === lostResult)
      assert.equal(committed, true, 'The injected result loss must occur after successful real commit')
      const after = await readAuthorities()
      const byId = new Map(after.map(row => [row.customer_tenant_id, row]))
      assert.equal(after.length, 5)
      const fresh = byId.get(missing)!
      assert.equal(fresh.live, true)
      assert.equal(fresh.source_revision, '1')
      assert.equal(fresh.current_snapshot_id, null)
      assert.equal(fresh.current_observation_sequence, '0')
      assert.ok(fresh.incarnation)
      for (const tenant of [current, deadCurrent]) {
        const old = before.find(row => row.customer_tenant_id === tenant)!
        const repaired = byId.get(tenant)!
        assert.notEqual(repaired.incarnation, old.incarnation)
        assert.equal(BigInt(repaired.source_revision), BigInt(old.source_revision) + 1n)
        assert.equal(repaired.live, true)
        assert.equal(repaired.current_snapshot_id, null)
        assert.equal(repaired.current_observation_sequence, '0')
      }
      assert.deepEqual(byId.get(orphan), { ...before.find(row => row.customer_tenant_id === orphan)!,
        source_revision: '10', live: false, current_snapshot_id: null, current_observation_sequence: '0' })
      assert.deepEqual(byId.get(deadAbsent), before.find(row => row.customer_tenant_id === deadAbsent))
      assert.deepEqual(await readReceipt(), [{ generation: repairGeneration, protocol_fingerprint: repairFingerprint }])
      assert.deepEqual(await reconcile(prisma), { outcome: 'already_completed',
        generation: repairGeneration, fingerprint: repairFingerprint })
      assert.deepEqual(await readAuthorities(), after, 'A retry after commit must not rotate authority again')
      assert.deepEqual(await readReceipt(), [{ generation: repairGeneration, protocol_fingerprint: repairFingerprint }])
      assert.deepEqual(await readSnapshots(), snapshotsBefore)
      assert.deepEqual(await readMigrationHistory(), historyBefore)
    } finally {
      try {
        await client.query('ROLLBACK')
        await client.query('DELETE FROM organizations WHERE id = $1', [org])
        // Keep the immutable experimental receipt only in this disposable job.
      } finally {
        try { await Promise.all([prisma.$disconnect(), contender.$disconnect()]) } finally { await client.end() }
      }
    }
  })

test('HAW-70 private reconciliation receipts reject malformed identity and ordinary mutation',
  { skip: !RUN, timeout: 30_000 }, async () => {
    const client = new pg.Client({ connectionString: URL! })
    const generation = `ci-${randomUUID()}`
    const fingerprint = '1'.repeat(64)
    await client.connect()
    try {
      const migration = await client.query(
        `SELECT migration_name FROM _prisma_migrations
          WHERE migration_name = '20261113170000_tenant_health_reconciliation_marker'
            AND finished_at IS NOT NULL AND rolled_back_at IS NULL`)
      assert.equal(migration.rowCount, 1, 'The registered job must apply the marker migration')
      const privacy = await client.query<{ relrowsecurity: boolean; exposed: boolean }>(
        `SELECT relrowsecurity,
                EXISTS (SELECT 1 FROM aclexplode(COALESCE(relacl, acldefault('r', relowner))) a
                         LEFT JOIN pg_roles r ON r.oid = a.grantee
                         WHERE a.grantee = 0 OR r.rolname IN ('anon', 'authenticated')) AS exposed
           FROM pg_class WHERE oid = 'public.tenant_health_reconciliation_generations'::regclass`)
      assert.deepEqual(privacy.rows, [{ relrowsecurity: true, exposed: false }])

      await client.query('BEGIN')
      const inserted = await client.query<{ completed_at: Date }>(
        `INSERT INTO public.tenant_health_reconciliation_generations
           (generation, protocol_fingerprint) VALUES ($1, $2) RETURNING completed_at`,
        [generation, fingerprint])
      assert.ok(Number.isFinite(inserted.rows[0].completed_at.getTime()))

      const rejected = async (sql: string, values: string[], code: string) => {
        await client.query('SAVEPOINT rejected_marker_change')
        await assert.rejects(client.query(sql, values), sqlState(code))
        await client.query('ROLLBACK TO SAVEPOINT rejected_marker_change')
        await client.query('RELEASE SAVEPOINT rejected_marker_change')
      }
      for (const [invalidGeneration, invalidFingerprint] of [
        ['', fingerprint], ['Bad generation', fingerprint],
        [`ci-${randomUUID()}`, 'a'.repeat(63)], [`ci-${randomUUID()}`, 'G'.repeat(64)],
      ]) {
        await rejected(
          `INSERT INTO public.tenant_health_reconciliation_generations
             (generation, protocol_fingerprint) VALUES ($1, $2)`,
          [invalidGeneration, invalidFingerprint], '23514')
      }
      await rejected(
        `INSERT INTO public.tenant_health_reconciliation_generations
           (generation, protocol_fingerprint, completed_at) VALUES ($1, $2, 'infinity')`,
        [`ci-${randomUUID()}`, fingerprint], '23514')
      await rejected(
        `INSERT INTO public.tenant_health_reconciliation_generations
           (generation, protocol_fingerprint) VALUES ($1, $2)`,
        [generation, fingerprint], '23505')
      for (const sql of [
        `UPDATE public.tenant_health_reconciliation_generations SET generation = 'changed' WHERE generation = $1`,
        `UPDATE public.tenant_health_reconciliation_generations SET protocol_fingerprint = repeat('2', 64) WHERE generation = $1`,
        `UPDATE public.tenant_health_reconciliation_generations SET completed_at = now() WHERE generation = $1`,
        `UPDATE public.tenant_health_reconciliation_generations SET completed_at = now() WHERE generation = $1 AND false`,
        `DELETE FROM public.tenant_health_reconciliation_generations WHERE generation = $1`,
        `DELETE FROM public.tenant_health_reconciliation_generations WHERE generation = $1 AND false`,
      ]) await rejected(sql, [generation], '55000')
      await rejected('TRUNCATE public.tenant_health_reconciliation_generations', [], '55000')

      // A conflict must not replace the receipt. A future runner must SELECT
      // and compare this fingerprint, not infer success from DO NOTHING.
      const duplicate = await client.query(
        `INSERT INTO public.tenant_health_reconciliation_generations
           (generation, protocol_fingerprint) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [generation, '2'.repeat(64)])
      assert.equal(duplicate.rowCount, 0)
      const retained = await client.query<{ protocol_fingerprint: string; completed_at: Date }>(
        `SELECT protocol_fingerprint, completed_at FROM public.tenant_health_reconciliation_generations
          WHERE generation = $1`, [generation])
      assert.equal(retained.rows[0].protocol_fingerprint, fingerprint)
      assert.equal(retained.rows[0].completed_at.getTime(), inserted.rows[0].completed_at.getTime())
    } finally {
      try { await client.query('ROLLBACK') } finally { await client.end() }
    }
  })

test('HAW-70 reconciliation receipt and authority change commit or roll back together',
  { skip: !RUN, timeout: 30_000 }, async () => {
    // Schema coupling witness only: no production reconciliation runner exists.
    const writer = new pg.Client({ connectionString: URL! })
    const observer = new pg.Client({ connectionString: URL! })
    const [org, tenant, microsoftTenant] = Array.from({ length: 3 }, () => randomUUID())
    const generation = `ci-${randomUUID()}`
    const readAuthority = async (client: pg.Client) => (await client.query<{
      incarnation: string; source_revision: string
    }>(`SELECT incarnation::text, source_revision::text FROM public.tenant_health_source_authorities
         WHERE organization_id = $1 AND customer_tenant_id = $2`, [org, tenant])).rows
    const readReceipt = async () => (await observer.query(
      `SELECT generation, protocol_fingerprint FROM public.tenant_health_reconciliation_generations
        WHERE generation = $1`, [generation])).rows
    const changeAndRecord = async () => {
      await writer.query(
        `UPDATE public.tenant_health_source_authorities
            SET incarnation = gen_random_uuid(), source_revision = source_revision + 1,
                current_snapshot_id = NULL, current_observation_sequence = 0
          WHERE organization_id = $1 AND customer_tenant_id = $2`, [org, tenant])
      await writer.query(
        `INSERT INTO public.tenant_health_reconciliation_generations
           (generation, protocol_fingerprint) VALUES ($1, $2)`, [generation, '3'.repeat(64)])
    }
    await writer.connect()
    try {
      await observer.connect()
      try {
        await writer.query(
          `INSERT INTO organizations (id, name, slug, updated_at)
           VALUES ($1, 'HAW-70 marker witness', $2, now())`, [org, `haw70-${org}`])
        await writer.query(
          `INSERT INTO customer_tenants (id, organization_id, microsoft_tenant_id, updated_at)
           VALUES ($1, $2, $3, now())`, [tenant, org, microsoftTenant])
        const initial = await readAuthority(observer)
        assert.equal(initial.length, 1)
        await writer.query('BEGIN')
        await changeAndRecord()
        assert.notDeepEqual(await readAuthority(writer), initial)
        assert.deepEqual(await readAuthority(observer), initial)
        assert.deepEqual(await readReceipt(), [], 'No receipt is visible before commit')
        await writer.query('ROLLBACK')
        assert.deepEqual(await readAuthority(observer), initial)
        assert.deepEqual(await readReceipt(), [], 'Rollback retains no completion claim')

        await writer.query('BEGIN')
        await changeAndRecord()
        const changed = await readAuthority(writer)
        assert.notEqual(changed[0].incarnation, initial[0].incarnation)
        assert.equal(BigInt(changed[0].source_revision), BigInt(initial[0].source_revision) + 1n)
        assert.deepEqual(await readAuthority(observer), initial)
        assert.deepEqual(await readReceipt(), [])
        await writer.query('COMMIT')
        assert.deepEqual(await readAuthority(observer), changed)
        assert.deepEqual(await readReceipt(), [{ generation, protocol_fingerprint: '3'.repeat(64) }])
      } finally {
        await observer.end()
      }
    } finally {
      try {
        await writer.query('ROLLBACK')
        await writer.query('DELETE FROM organizations WHERE id = $1', [org])
        // The unique synthetic receipt is intentionally retained in disposable
        // CI: cleanup must not bypass the immutable-marker contract.
      } finally { await writer.end() }
    }
  })

test('HAW-70 six-phase migration has a valid exact key and enforced scope fences',
  { skip: !RUN, timeout: 30_000 }, async () => {
    const client = new pg.Client({ connectionString: URL! })
    await client.connect()
    try {
      const applied = await client.query<{
        migration_name: string; finished: boolean; rolled_back: boolean
      }>(`SELECT migration_name, finished_at IS NOT NULL AS finished,
                 rolled_back_at IS NOT NULL AS rolled_back
            FROM _prisma_migrations
           WHERE migration_name LIKE '20261109150%'
           ORDER BY migration_name`)
      assert.deepEqual(applied.rows.map(row => row.migration_name), migrations)
      assert.ok(applied.rows.every(row => row.finished && !row.rolled_back),
        'Every ordered phase must be applied by Prisma Migrate')

      const exactIndex = await client.query<{
        indisunique: boolean; indisvalid: boolean; indisready: boolean
      }>(`SELECT i.indisunique, i.indisvalid, i.indisready
            FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
           WHERE c.oid = 'tenant_health_snapshots_exact_source_key'::regclass`)
      assert.deepEqual(exactIndex.rows, [{ indisunique: true, indisvalid: true, indisready: true }],
        'Concurrent index must have completed and attached as a valid exact key')

      const constraints = await client.query<{
        conname: string; contype: string; convalidated: boolean;
        condeferrable: boolean; condeferred: boolean; confupdtype: string; confdeltype: string
      }>(`SELECT conname, contype, convalidated, condeferrable, condeferred,
                 confupdtype, confdeltype
            FROM pg_constraint
           WHERE conrelid IN ('tenant_health_snapshots'::regclass,
                              'tenant_health_source_authorities'::regclass)
             AND conname = ANY($1::text[])`, [[
        'tenant_health_snapshots_exact_source_key',
        'tenant_health_snapshots_source_tag_complete',
        'tenant_health_snapshots_organization_id_fkey',
        'tenant_health_snapshots_customer_tenant_id_organization_id_fkey',
        'tenant_health_source_authorities_exact_pointer_fkey',
      ]])
      const byName = new Map(constraints.rows.map(row => [row.conname, row]))
      assert.equal(byName.size, 5)
      assert.equal(byName.get('tenant_health_snapshots_exact_source_key')?.contype, 'u')
      for (const name of [
        'tenant_health_snapshots_source_tag_complete',
        'tenant_health_snapshots_organization_id_fkey',
        'tenant_health_snapshots_customer_tenant_id_organization_id_fkey',
      ]) assert.equal(byName.get(name)?.convalidated, true, name)
      for (const name of [
        'tenant_health_snapshots_organization_id_fkey',
        'tenant_health_snapshots_customer_tenant_id_organization_id_fkey',
      ]) {
        assert.equal(byName.get(name)?.confupdtype, 'r', name)
        assert.equal(byName.get(name)?.confdeltype, 'c', name)
      }
      const pointer = byName.get('tenant_health_source_authorities_exact_pointer_fkey')
      assert.equal(pointer?.contype, 'f')
      assert.equal(pointer?.condeferrable, true)
      assert.equal(pointer?.condeferred, true)
      assert.equal(pointer?.confdeltype, 'a')

      const authority = await client.query<{ relrowsecurity: boolean; public_grant: boolean }>(
        `SELECT relrowsecurity,
                EXISTS (SELECT 1 FROM aclexplode(COALESCE(relacl, acldefault('r', relowner)))
                         WHERE grantee = 0) AS public_grant
           FROM pg_class WHERE oid = 'tenant_health_source_authorities'::regclass`)
      assert.deepEqual(authority.rows, [{ relrowsecurity: true, public_grant: false }])
    } finally {
      await client.end()
    }
  })

test('HAW-70 exact pointer rejects stale tags and history blocks a tenant scope move',
  { skip: !RUN, timeout: 30_000 }, async () => {
    const client = new pg.Client({ connectionString: URL! })
    await client.connect()
    const [org, otherOrg, tenant, microsoftTenant, snapshot] =
      Array.from({ length: 5 }, () => randomUUID())
    await client.query('BEGIN')
    try {
      for (const id of [org, otherOrg]) {
        await client.query(
          `INSERT INTO organizations (id, name, slug, updated_at)
           VALUES ($1, 'HAW-70 CI fixture', $2, now())`,
          [id, `haw70-${id}`])
      }
      await client.query(
        `INSERT INTO customer_tenants (id, organization_id, microsoft_tenant_id, updated_at)
         VALUES ($1, $2, $3, now())`, [tenant, org, microsoftTenant])
      const created = await client.query<{ incarnation: string }>(
        `SELECT incarnation::text
           FROM tenant_health_source_authorities
          WHERE organization_id = $1 AND customer_tenant_id = $2`, [org, tenant])
      assert.equal(created.rowCount, 1)
      const { incarnation } = created.rows[0]
      await client.query(
        `INSERT INTO tenant_health_snapshots
           (id, organization_id, customer_tenant_id, health_model_version,
            overall_status, payload, evaluated_at, source_incarnation,
            source_revision, observation_sequence)
         VALUES ($1, $2, $3, 1, 'UNKNOWN', '{}'::jsonb, now(), $4, 1, 1)`,
        [snapshot, org, tenant, incarnation])
      await client.query(
        `UPDATE tenant_health_source_authorities
            SET current_snapshot_id = $1, current_observation_sequence = 1
          WHERE organization_id = $2 AND customer_tenant_id = $3`,
        [snapshot, org, tenant])
      await client.query('SET CONSTRAINTS ALL IMMEDIATE')

      await client.query('SAVEPOINT stale_pointer')
      await assert.rejects(
        client.query(`UPDATE tenant_health_source_authorities SET source_revision = 2
                       WHERE organization_id = $1 AND customer_tenant_id = $2`, [org, tenant]),
        sqlState('23503'))
      await client.query('ROLLBACK TO SAVEPOINT stale_pointer')

      await client.query('SAVEPOINT moved_tenant')
      await assert.rejects(
        client.query(`UPDATE customer_tenants SET organization_id = $1 WHERE id = $2`,
          [otherOrg, tenant]), sqlState('23503'))
      await client.query('ROLLBACK TO SAVEPOINT moved_tenant')

      await client.query('SAVEPOINT partial_tag')
      await assert.rejects(
        client.query(
          `INSERT INTO tenant_health_snapshots
             (id, organization_id, customer_tenant_id, health_model_version,
              overall_status, payload, evaluated_at, source_incarnation)
           VALUES ($1, $2, $3, 1, 'UNKNOWN', '{}'::jsonb, now(), $4)`,
          [randomUUID(), org, tenant, incarnation]), sqlState('23514'))
      await client.query('ROLLBACK TO SAVEPOINT partial_tag')
    } finally {
      try { await client.query('ROLLBACK') } finally { await client.end() }
    }
  })

test('HAW-70 tenant insert creates authority atomically and reused ID gets a new incarnation',
  { skip: !RUN, timeout: 30_000 }, async () => {
    const writer = new pg.Client({ connectionString: URL! })
    const observer = new pg.Client({ connectionString: URL! })
    const [org, tenant, firstMicrosoftTenant, secondMicrosoftTenant] =
      Array.from({ length: 4 }, () => randomUUID())
    // EFFECTIVE authority state, read from the folding view rather than the
    // row. 20261130190300 retrofitted the audit, sync-state and input-snapshot
    // invalidators onto the append log so that NO source takes the authority
    // row lock, which is what closes their multi-statement direct-DML cycle.
    // The view reports `source_revision + pending` and clears the pointer while
    // anything is pending, so every assertion below still observes exactly what
    // the row-updating bodies committed: one revision per invalidating
    // statement, current health cleared, in the source's own transaction.
    const authority = async (client: pg.Client) => {
      const result = await client.query<{
        incarnation: string; source_revision: string; live: boolean;
        current_snapshot_id: string | null; current_observation_sequence: string
      }>(`SELECT incarnation::text, source_revision::text, live,
                 current_snapshot_id::text, current_observation_sequence::text
            FROM tenant_health_source_authority_state
           WHERE organization_id = $1 AND customer_tenant_id = $2`, [org, tenant])
      return result.rows
    }

    await writer.connect()
    try {
      await observer.connect()
      try {
        await writer.query('BEGIN')
        await writer.query(
          `INSERT INTO organizations (id, name, slug, updated_at)
           VALUES ($1, 'HAW-70 tenant create witness', $2, now())`,
          [org, `haw70-${org}`])
        await writer.query(
          `INSERT INTO customer_tenants (id, organization_id, microsoft_tenant_id, updated_at)
           VALUES ($1, $2, $3, now())`, [tenant, org, firstMicrosoftTenant])
        const uncommitted = await authority(writer)
        assert.equal(uncommitted.length, 1)
        assert.deepEqual(uncommitted[0], {
          incarnation: uncommitted[0].incarnation,
          source_revision: '1', live: true,
          current_snapshot_id: null, current_observation_sequence: '0',
        })
        assert.deepEqual(await authority(observer), [],
          'A second client cannot see an uncommitted tenant authority')
        await writer.query('ROLLBACK')
        assert.deepEqual(await authority(observer), [],
          'Rolling back tenant creation also rolls back authority')

        await writer.query('BEGIN')
        await writer.query(
          `INSERT INTO organizations (id, name, slug, updated_at)
           VALUES ($1, 'HAW-70 tenant create witness', $2, now())`,
          [org, `haw70-${org}`])
        await writer.query(
          `INSERT INTO customer_tenants (id, organization_id, microsoft_tenant_id, updated_at)
           VALUES ($1, $2, $3, now())`, [tenant, org, firstMicrosoftTenant])
        await writer.query('COMMIT')
        const first = (await authority(observer))[0]
        assert.equal(first.live, true)
        assert.equal(first.source_revision, '1')

        await writer.query('BEGIN')
        await writer.query('DELETE FROM customer_tenants WHERE id = $1', [tenant])
        await writer.query('COMMIT')
        const tombstone = (await authority(observer))[0]
        assert.equal(tombstone.live, false)
        assert.equal(tombstone.current_snapshot_id, null)

        await writer.query('BEGIN')
        await writer.query(
          `INSERT INTO customer_tenants (id, organization_id, microsoft_tenant_id, updated_at)
           VALUES ($1, $2, $3, now())`, [tenant, org, secondMicrosoftTenant])
        await writer.query('COMMIT')
        const revived = (await authority(observer))[0]
        assert.equal(revived.live, true)
        assert.notEqual(revived.incarnation, first.incarnation,
          'A reused tenant ID must not inherit its old source incarnation')
        assert.equal(BigInt(revived.source_revision), BigInt(tombstone.source_revision) + 1n)
        assert.equal(revived.current_snapshot_id, null)
        assert.equal(revived.current_observation_sequence, '0')
      } finally {
        try {
          await writer.query('ROLLBACK')
          await writer.query('BEGIN')
          try {
            await writer.query('DELETE FROM customer_tenants WHERE id = $1', [tenant])
            await writer.query(
              `DELETE FROM tenant_health_source_authorities
                WHERE organization_id = $1 AND customer_tenant_id = $2`, [org, tenant])
            await writer.query('DELETE FROM organizations WHERE id = $1', [org])
            await writer.query('COMMIT')
          } catch (error) {
            await writer.query('ROLLBACK')
            throw error
          }
        } finally {
          await observer.end()
        }
      }
    } finally {
      await writer.end()
    }
  })

// This physical witness runs only in the registered disposable PostgreSQL job.
test('HAW-70 audit insert, update, and delete invalidate current health in the same transaction',
  {
    skip: !RUN || process.env.HAWKVIEW_HAW70_AUDIT_WRITER_WITNESS !== '1',
    timeout: 30_000,
  }, async () => {
    const writer = new pg.Client({ connectionString: URL! })
    const reader = new pg.Client({ connectionString: URL! })
    const [org, tenant, microsoftTenant, firstSnapshot,
      secondSnapshot, thirdSnapshot, auditLog, bulkAuditA, bulkAuditB,
      otherTenant, otherMicrosoftTenant, movedAudit,
      sourceMoveSnapshot, destinationMoveSnapshot] =
      Array.from({ length: 14 }, () => randomUUID())
    // SEMANTIC CURRENCY is the EFFECTIVE state, read from the folding view.
    // 20261130190300 retrofitted the audit invalidator onto the append log, so
    // an audit statement no longer mutates the authority row: it appends, and
    // `tenant_health_source_authority_state` reports `source_revision +
    // pending` and hides the pointer while anything is pending. That is exactly
    // what the row-updating body used to COMMIT, which is why every expectation
    // below is unchanged. Reading the raw row here would assert the old
    // mechanism rather than the contract.
    const current = async (client: pg.Client) => {
      const result = await client.query<{
        source_revision: string; current_snapshot_id: string | null
      }>(`SELECT source_revision::text, current_snapshot_id::text
            FROM tenant_health_source_authority_state
           WHERE organization_id = $1 AND customer_tenant_id = $2`, [org, tenant])
      assert.equal(result.rowCount, 1)
      return result.rows[0]
    }
    // The MECHANISM, separately: the committed row and the pending count. This
    // is what distinguishes "the row was updated" from "an append is pending",
    // and the append-only property is the whole point of the retrofit.
    const committed = async (client: pg.Client) => {
      const result = await client.query<{
        committed_source_revision: string; pending_invalidations: string
        raw_snapshot_id: string | null
      }>(`SELECT state.committed_source_revision::text,
                 state.pending_invalidations::text,
                 authority.current_snapshot_id::text AS raw_snapshot_id
            FROM tenant_health_source_authority_state AS state
            JOIN tenant_health_source_authorities AS authority
              ON authority.organization_id = state.organization_id
             AND authority.customer_tenant_id = state.customer_tenant_id
           WHERE state.organization_id = $1 AND state.customer_tenant_id = $2`,
      [org, tenant])
      assert.equal(result.rowCount, 1)
      return result.rows[0]
    }
    // Establishing current health now goes through the publisher's own entry
    // points, because a raw pointer UPDATE cannot do it any more: a source
    // statement leaves a PENDING append, and only a fold consumes it. Deleting
    // the appends by hand would assert nothing about the fold.
    const foldAndPoint = async (
      client: pg.Client, scopeTenant: string, snapshotId: string,
      sequence: number, revision: bigint,
    ) => {
      const begun = await client.query<{
        authority_found: boolean; authority_live: boolean
        revision: string; folded: string
      }>(`SELECT authority_found, authority_live,
                 authority_source_revision::text AS revision,
                 folded_appends::text AS folded
            FROM public.tenant_health_begin_publication($1::uuid, $2::uuid)`,
      [org, scopeTenant])
      assert.equal(begun.rowCount, 1)
      assert.equal(begun.rows[0].authority_found, true)
      assert.equal(begun.rows[0].authority_live, true)
      assert.equal(begun.rows[0].revision, revision.toString(),
        'the fold must land on exactly the revision the new pointer claims')
      // Tagged from the FOLDED row itself, so the tag cannot drift from the
      // authority the pointer is about to reference.
      const tagged = await client.query(
        `INSERT INTO tenant_health_snapshots
           (id, organization_id, customer_tenant_id, health_model_version,
            overall_status, payload, evaluated_at, source_incarnation,
            source_revision, observation_sequence)
         SELECT $1, organization_id, customer_tenant_id, 1, 'UNKNOWN', '{}'::jsonb,
                now(), incarnation, source_revision, $4
           FROM tenant_health_source_authorities
          WHERE organization_id = $2 AND customer_tenant_id = $3`,
        [snapshotId, org, scopeTenant, sequence])
      assert.equal(tagged.rowCount, 1)
      const published = await client.query<{ published: boolean }>(
        `SELECT public.tenant_health_publish_pointer($1::uuid, $2::uuid, $3::uuid, $4::bigint)
           AS published`, [org, scopeTenant, snapshotId, sequence])
      assert.equal(published.rows[0].published, true)
    }

    await writer.connect()
    try {
      await reader.connect()
      try {
        await writer.query('BEGIN')
        await writer.query(
          `INSERT INTO organizations (id, name, slug, updated_at)
           VALUES ($1, 'HAW-70 audit writer witness', $2, now())`, [org, `haw70-${org}`])
        await writer.query(
          `INSERT INTO customer_tenants (id, organization_id, microsoft_tenant_id, updated_at)
           VALUES ($1, $2, $3, now())`, [tenant, org, microsoftTenant])
        const seeded = await writer.query<{
          incarnation: string; source_revision: string
        }>(`SELECT incarnation::text, source_revision::text
              FROM tenant_health_source_authorities
             WHERE organization_id = $1 AND customer_tenant_id = $2`, [org, tenant])
        assert.equal(seeded.rowCount, 1)
        const { incarnation } = seeded.rows[0]
        const sourceRevision = BigInt(seeded.rows[0].source_revision)
        await foldAndPoint(writer, tenant, firstSnapshot, 1, sourceRevision)
        await writer.query('COMMIT')
        assert.deepEqual(await current(reader), {
          source_revision: sourceRevision.toString(), current_snapshot_id: firstSnapshot,
        })
        assert.deepEqual(await committed(reader), {
          committed_source_revision: sourceRevision.toString(),
          pending_invalidations: '0', raw_snapshot_id: firstSnapshot,
        }, 'a published pointer is on the row itself, with nothing pending')
        assert.deepEqual((await reader.query<{
          source_incarnation: string; source_revision: string; observation_sequence: string
        }>(`SELECT source_incarnation::text, source_revision::text, observation_sequence::text
              FROM tenant_health_snapshots WHERE id = $1`, [firstSnapshot])).rows, [{
          source_incarnation: incarnation, source_revision: sourceRevision.toString(),
          observation_sequence: '1',
        }], 'and the pointed row carries the incarnation the tenant insert minted')

        await writer.query('BEGIN')
        await writer.query(
          `INSERT INTO directory_audit_logs
             (id, organization_id, customer_tenant_id, microsoft_audit_id,
              event_date_time, activity_display_name, raw, expires_at)
           VALUES ($1, $2, $3, $4, now(), 'HAW-70 audit witness', '{}'::jsonb,
                   now() + interval '1 day')`,
          [auditLog, org, tenant, `haw70-${auditLog}`])
        assert.deepEqual(await current(writer), {
          source_revision: (sourceRevision + 1n).toString(), current_snapshot_id: null,
        }, 'The audit insert must invalidate the pointer before its transaction commits')
        // THE MECHANISM, in the same uncommitted transaction: the authority ROW
        // is untouched and still physically carries the old pointer, while one
        // append is pending. That is what makes the invalidator append-only --
        // it takes no authority row lock -- and it is the property that removes
        // the multi-statement direct-writer cycle.
        assert.deepEqual(await committed(writer), {
          committed_source_revision: sourceRevision.toString(),
          pending_invalidations: '1', raw_snapshot_id: firstSnapshot,
        }, 'the invalidator appended; it did not update the authority row')
        assert.deepEqual(await current(reader), {
          source_revision: sourceRevision.toString(), current_snapshot_id: firstSnapshot,
        }, 'A second client must not see an uncommitted revision')
        assert.deepEqual(await committed(reader), {
          committed_source_revision: sourceRevision.toString(),
          pending_invalidations: '0', raw_snapshot_id: firstSnapshot,
        }, 'nor an uncommitted append')
        await writer.query('COMMIT')
        assert.deepEqual(await current(reader), {
          source_revision: (sourceRevision + 1n).toString(), current_snapshot_id: null,
        })
        assert.deepEqual(await committed(reader), {
          committed_source_revision: sourceRevision.toString(),
          pending_invalidations: '1', raw_snapshot_id: firstSnapshot,
        }, 'after commit the append is visible and the row is still unchanged')

        await writer.query('BEGIN')
        await writer.query(
          `INSERT INTO directory_audit_logs
             (id, organization_id, customer_tenant_id, microsoft_audit_id,
              event_date_time, activity_display_name, raw, expires_at)
           VALUES ($1, $2, $3, $4, now(), 'HAW-70 duplicate witness', '{}'::jsonb,
                   now() + interval '1 day')
           ON CONFLICT (customer_tenant_id, microsoft_audit_id) DO NOTHING`,
          [randomUUID(), org, tenant, `haw70-${auditLog}`])
        assert.deepEqual(await current(writer), {
          source_revision: (sourceRevision + 1n).toString(), current_snapshot_id: null,
        }, 'A skipped duplicate must not advance source authority')
        await writer.query('COMMIT')

        await writer.query('BEGIN')
        await foldAndPoint(writer, tenant, secondSnapshot, 2, sourceRevision + 1n)
        await writer.query('COMMIT')
        assert.deepEqual(await committed(reader), {
          committed_source_revision: (sourceRevision + 1n).toString(),
          pending_invalidations: '0', raw_snapshot_id: secondSnapshot,
        }, 'the fold moved the audit append onto the row before pointing at it')

        await writer.query('BEGIN')
        await writer.query(
          `UPDATE directory_audit_logs SET activity_display_name = 'Corrected audit witness'
            WHERE id = $1`, [auditLog])
        assert.deepEqual(await current(writer), {
          source_revision: (sourceRevision + 2n).toString(), current_snapshot_id: null,
        }, 'An audit correction must invalidate the pointer before commit')
        assert.deepEqual(await current(reader), {
          source_revision: (sourceRevision + 1n).toString(), current_snapshot_id: secondSnapshot,
        }, 'A second client must not see an uncommitted audit correction')
        await writer.query('ROLLBACK')
        assert.deepEqual(await current(reader), {
          source_revision: (sourceRevision + 1n).toString(), current_snapshot_id: secondSnapshot,
        }, 'A rolled-back correction must preserve current authority')

        await writer.query('BEGIN')
        await writer.query(
          `UPDATE directory_audit_logs SET activity_display_name = 'Corrected audit witness'
            WHERE id = $1`, [auditLog])
        await writer.query('COMMIT')
        assert.deepEqual(await current(reader), {
          source_revision: (sourceRevision + 2n).toString(), current_snapshot_id: null,
        })

        await writer.query('BEGIN')
        await foldAndPoint(writer, tenant, thirdSnapshot, 3, sourceRevision + 2n)
        await writer.query('COMMIT')

        await writer.query('BEGIN')
        await writer.query('DELETE FROM directory_audit_logs WHERE id = $1', [auditLog])
        assert.deepEqual(await current(writer), {
          source_revision: (sourceRevision + 3n).toString(), current_snapshot_id: null,
        }, 'The audit delete must invalidate the pointer before its transaction commits')
        await writer.query('ROLLBACK')
        assert.deepEqual(await current(reader), {
          source_revision: (sourceRevision + 2n).toString(), current_snapshot_id: thirdSnapshot,
        }, 'A rolled-back audit delete must preserve the previous authority')
        const retained = await reader.query(
          'SELECT id FROM directory_audit_logs WHERE id = $1', [auditLog])
        assert.equal(retained.rowCount, 1)

        await writer.query('BEGIN')
        await writer.query('DELETE FROM directory_audit_logs WHERE id = $1', [auditLog])
        assert.deepEqual(await current(writer), {
          source_revision: (sourceRevision + 3n).toString(), current_snapshot_id: null,
        })
        await writer.query('COMMIT')
        assert.deepEqual(await current(reader), {
          source_revision: (sourceRevision + 3n).toString(), current_snapshot_id: null,
        })

        await writer.query('BEGIN')
        await writer.query(
          `INSERT INTO directory_audit_logs
             (id, organization_id, customer_tenant_id, microsoft_audit_id,
              event_date_time, activity_display_name, raw, expires_at)
           VALUES ($1, $2, $3, $4, now(), 'Bulk audit A', '{}'::jsonb, now() + interval '1 day'),
                  ($5, $2, $3, $6, now(), 'Bulk audit B', '{}'::jsonb, now() + interval '1 day')`,
          [bulkAuditA, org, tenant, `haw70-${bulkAuditA}`, bulkAuditB, `haw70-${bulkAuditB}`])
        assert.deepEqual(await current(writer), {
          source_revision: (sourceRevision + 4n).toString(), current_snapshot_id: null,
        }, 'One bulk insert must advance the tenant revision once')
        await writer.query('DELETE FROM directory_audit_logs WHERE id = ANY($1::uuid[])',
          [[bulkAuditA, bulkAuditB]])
        assert.deepEqual(await current(writer), {
          source_revision: (sourceRevision + 5n).toString(), current_snapshot_id: null,
        }, 'One bulk delete must advance the tenant revision once')
        await writer.query('COMMIT')

        await writer.query('BEGIN')
        await writer.query(
          `INSERT INTO customer_tenants (id, organization_id, microsoft_tenant_id, updated_at)
           VALUES ($1, $2, $3, now())`, [otherTenant, org, otherMicrosoftTenant])
        const destination = await writer.query<{ incarnation: string }>(
          `SELECT incarnation::text FROM tenant_health_source_authorities
            WHERE organization_id = $1 AND customer_tenant_id = $2`,
          [org, otherTenant])
        assert.equal(destination.rowCount, 1)
        await writer.query(
          `INSERT INTO directory_audit_logs
             (id, organization_id, customer_tenant_id, microsoft_audit_id,
              event_date_time, activity_display_name, raw, expires_at)
           VALUES ($1, $2, $3, $4, now(), 'Scope move witness', '{}'::jsonb,
                   now() + interval '1 day')`,
          [movedAudit, org, tenant, `haw70-${movedAudit}`])
        assert.equal((await current(writer)).source_revision,
          (sourceRevision + 6n).toString())
        // BOTH scopes are pointed through the fold, in this transaction, so
        // each pointer references the authority revision it actually claims.
        // The old form wrote the pointer with raw DML at a revision the ROW had
        // not reached, which the deferred exact-pointer key would have refused
        // at COMMIT had this block ever committed.
        await foldAndPoint(writer, tenant, sourceMoveSnapshot, 4, sourceRevision + 6n)
        await foldAndPoint(writer, otherTenant, destinationMoveSnapshot, 5, 1n)
        await writer.query(
          `UPDATE directory_audit_logs SET customer_tenant_id = $1 WHERE id = $2`,
          [otherTenant, movedAudit])
        assert.deepEqual(await current(writer), {
          source_revision: (sourceRevision + 7n).toString(), current_snapshot_id: null,
        },
          'A scope move must invalidate the old tenant')
        const moved = await writer.query<{
          source_revision: string; current_snapshot_id: string | null
        }>(
          `SELECT source_revision::text, current_snapshot_id::text
             FROM tenant_health_source_authority_state
            WHERE organization_id = $1 AND customer_tenant_id = $2`,
          [org, otherTenant])
        assert.deepEqual(moved.rows, [{
          source_revision: '2', current_snapshot_id: null,
        }],
          'A scope move must also invalidate the destination tenant')
        await writer.query('ROLLBACK')
        assert.deepEqual(await current(reader), {
          source_revision: (sourceRevision + 5n).toString(), current_snapshot_id: null,
        }, 'A rolled-back scope move must preserve original authority')
        const rolledBackDestination = await reader.query(
          `SELECT 1 FROM tenant_health_source_authorities
            WHERE organization_id = $1 AND customer_tenant_id = $2`,
          [org, otherTenant])
        assert.equal(rolledBackDestination.rowCount, 0)
      } finally {
        try {
          await writer.query('ROLLBACK')
          await writer.query('BEGIN')
          try {
            await writer.query(
              `UPDATE tenant_health_source_authorities SET current_snapshot_id = NULL
                WHERE organization_id = $1 AND customer_tenant_id = $2`, [org, tenant])
            await writer.query('DELETE FROM directory_audit_logs WHERE id = $1', [auditLog])
            await writer.query(
              'DELETE FROM tenant_health_snapshots WHERE organization_id = $1 AND customer_tenant_id = $2',
              [org, tenant])
            await writer.query('DELETE FROM customer_tenants WHERE id = $1', [tenant])
            await writer.query(
              'DELETE FROM tenant_health_source_authorities WHERE organization_id = $1 AND customer_tenant_id = $2',
              [org, tenant])
            await writer.query('DELETE FROM organizations WHERE id = $1', [org])
            await writer.query('COMMIT')
          } catch (error) {
            await writer.query('ROLLBACK')
            throw error
          }
        } finally {
          await reader.end()
        }
      }
    } finally {
      await writer.end()
    }
  })

// Deletion must retain one authority tombstone even when cascading audit rows
// and its health snapshot away in the same transaction.
test('HAW-70 tenant deletion clears current health and retains a dead authority',
  {
    skip: !RUN || process.env.HAWKVIEW_HAW70_TENANT_DELETE_WITNESS !== '1',
    timeout: 30_000,
  }, async () => {
    const client = new pg.Client({ connectionString: URL! })
    const [org, tenant, microsoftTenant, snapshot, auditLog] =
      Array.from({ length: 5 }, () => randomUUID())
    await client.connect()
    try {
      await client.query('BEGIN')
      await client.query(
        `INSERT INTO organizations (id, name, slug, updated_at)
         VALUES ($1, 'HAW-70 tenant delete witness', $2, now())`,
        [org, `haw70-${org}`])
      await client.query(
        `INSERT INTO customer_tenants (id, organization_id, microsoft_tenant_id, updated_at)
         VALUES ($1, $2, $3, now())`, [tenant, org, microsoftTenant])
      await client.query(
        `INSERT INTO directory_audit_logs
           (id, organization_id, customer_tenant_id, microsoft_audit_id,
            event_date_time, activity_display_name, raw, expires_at)
         VALUES ($1, $2, $3, $4, now(), 'HAW-70 cascade witness', '{}'::jsonb,
                 now() + interval '1 day')`,
        [auditLog, org, tenant, `haw70-${auditLog}`])
      const seeded = await client.query<{
        incarnation: string; source_revision: string
      }>(`SELECT incarnation::text, source_revision::text
            FROM tenant_health_source_authorities
           WHERE organization_id = $1 AND customer_tenant_id = $2`, [org, tenant])
      assert.equal(seeded.rowCount, 1)
      const { incarnation } = seeded.rows[0]
      const sourceRevision = BigInt(seeded.rows[0].source_revision)
      await client.query(
        `INSERT INTO tenant_health_snapshots
           (id, organization_id, customer_tenant_id, health_model_version,
            overall_status, payload, evaluated_at, source_incarnation,
            source_revision, observation_sequence)
         VALUES ($1, $2, $3, 1, 'HEALTHY', '{}'::jsonb, now(), $4, $5, 1)`,
        [snapshot, org, tenant, incarnation, sourceRevision.toString()])
      await client.query(
        `UPDATE tenant_health_source_authorities
            SET current_snapshot_id = $1, current_observation_sequence = 1
          WHERE organization_id = $2 AND customer_tenant_id = $3`,
        [snapshot, org, tenant])
      await client.query('COMMIT')

      // The EFFECTIVE state a reader could see immediately before the deletion,
      // so the tombstone can be checked against it exactly rather than against
      // a revision traced through the whole fixture.
      const effectiveState = async () => (await client.query<{
        source_revision: string; committed_source_revision: string
        pending_invalidations: string
      }>(`SELECT source_revision::text, committed_source_revision::text,
                 pending_invalidations::text
            FROM tenant_health_source_authority_state
           WHERE organization_id = $1 AND customer_tenant_id = $2`, [org, tenant])).rows[0]
      const beforeDeletion = await effectiveState()
      await client.query('BEGIN')
      await client.query('DELETE FROM customer_tenants WHERE id = $1', [tenant])
      const deleted = await client.query<{
        live: boolean; source_revision: string; current_snapshot_id: string | null
      }>(`SELECT live, source_revision::text, current_snapshot_id::text
            FROM tenant_health_source_authorities
           WHERE organization_id = $1 AND customer_tenant_id = $2`, [org, tenant])
      assert.equal(deleted.rowCount, 1)
      assert.equal(deleted.rows[0].live, false)
      assert.equal(deleted.rows[0].current_snapshot_id, null)
      // EXACTLY one past what was effective, with nothing left pending: the
      // tombstone counts the appends it discards, so an audit cascade that had
      // already invalidated this scope cannot be dropped uncounted.
      assert.equal(deleted.rows[0].source_revision,
        (BigInt(beforeDeletion.source_revision) + 1n).toString(),
        'Deletion must advance authority exactly one past the effective revision')
      assert.deepEqual(await effectiveState(), {
        source_revision: deleted.rows[0].source_revision,
        committed_source_revision: deleted.rows[0].source_revision,
        pending_invalidations: '0',
      }, 'the row and the fold agree, with nothing left pending')
      await client.query('COMMIT')

      const retained = await client.query<{
        live: boolean; current_snapshot_id: string | null
      }>(`SELECT live, current_snapshot_id::text
            FROM tenant_health_source_authorities
           WHERE organization_id = $1 AND customer_tenant_id = $2`, [org, tenant])
      assert.deepEqual(retained.rows, [{ live: false, current_snapshot_id: null }])
      const oldHistory = await client.query(
        'SELECT id FROM tenant_health_snapshots WHERE id = $1', [snapshot])
      assert.equal(oldHistory.rowCount, 0, 'The deleted tenant cannot leave current history behind')
      const oldAudit = await client.query(
        'SELECT id FROM directory_audit_logs WHERE id = $1', [auditLog])
      assert.equal(oldAudit.rowCount, 0, 'The deleted tenant cannot leave audit history behind')
    } finally {
      try {
        await client.query('ROLLBACK')
        await client.query('BEGIN')
        try {
          await client.query(
            `UPDATE tenant_health_source_authorities SET current_snapshot_id = NULL
              WHERE organization_id = $1 AND customer_tenant_id = $2`, [org, tenant])
          await client.query('DELETE FROM tenant_health_snapshots WHERE id = $1', [snapshot])
          await client.query('DELETE FROM customer_tenants WHERE id = $1', [tenant])
          await client.query(
            `DELETE FROM tenant_health_source_authorities
              WHERE organization_id = $1 AND customer_tenant_id = $2`, [org, tenant])
          await client.query('DELETE FROM organizations WHERE id = $1', [org])
          await client.query('COMMIT')
        } catch (error) {
          await client.query('ROLLBACK')
          throw error
        }
      } finally {
        await client.end()
      }
    }
  })

// Two real clients reproduce the old cycle: tenant deletion waits for an audit
// row while the audit writer must update the same tenant's source authority.
// The witness is gated to the registered disposable PostgreSQL CI job.
test('HAW-70 tenant deletion and audit writes cannot invert source-authority locks',
  {
    skip: !RUN || process.env.HAWKVIEW_HAW70_DELETE_LOCK_ORDER_WITNESS !== '1',
    timeout: 90_000,
  }, async () => {
    for (const mode of ['update', 'delete', 'tenant-rollback'] as const) {
      const auditWriter = new pg.Client({ connectionString: URL! })
      const tenantDeleter = new pg.Client({ connectionString: URL! })
      const [org, tenant, microsoftTenant, snapshot, auditLog] =
        Array.from({ length: 5 }, () => randomUUID())
      let deleteOutcome: Promise<{ result?: pg.QueryResult; error?: unknown }> | undefined
      let seeded = false

      await auditWriter.connect()
      try {
        await tenantDeleter.connect()
        await auditWriter.query('BEGIN')
        await auditWriter.query(
          `INSERT INTO organizations (id, name, slug, updated_at)
           VALUES ($1, 'HAW-70 lock-order witness', $2, now())`,
          [org, `haw70-${org}`])
        await auditWriter.query(
          `INSERT INTO customer_tenants (id, organization_id, microsoft_tenant_id, updated_at)
           VALUES ($1, $2, $3, now())`, [tenant, org, microsoftTenant])
        await auditWriter.query(
          `INSERT INTO directory_audit_logs
             (id, organization_id, customer_tenant_id, microsoft_audit_id,
              event_date_time, activity_display_name, raw, expires_at)
           VALUES ($1, $2, $3, $4, now(), 'HAW-70 lock-order witness', '{}'::jsonb,
                   now() + interval '1 day')`,
          [auditLog, org, tenant, `haw70-${auditLog}`])
        const authority = await auditWriter.query<{
          incarnation: string; source_revision: string
        }>(`SELECT incarnation::text, source_revision::text
              FROM tenant_health_source_authorities
             WHERE organization_id = $1 AND customer_tenant_id = $2`, [org, tenant])
        assert.equal(authority.rowCount, 1, mode)
        const { incarnation, source_revision: seededRevision } = authority.rows[0]
        // The seeding audit insert in this same transaction leaves a PENDING
        // append after 20261130190300, so current health has to be established
        // through the publisher's fold: a raw pointer UPDATE would be hidden by
        // the folding view for as long as anything stays pending, and it would
        // claim a revision the authority row has not reached.
        const begun = await auditWriter.query<{
          authority_found: boolean; authority_live: boolean
          revision: string; folded: string
        }>(`SELECT authority_found, authority_live,
                   authority_source_revision::text AS revision,
                   folded_appends::text AS folded
              FROM public.tenant_health_begin_publication($1::uuid, $2::uuid)`,
        [org, tenant])
        assert.equal(begun.rows[0].authority_found, true, mode)
        assert.equal(begun.rows[0].authority_live, true, mode)
        assert.equal(begun.rows[0].folded, '1',
          `${mode}: the seeding audit insert must be the one append this fold consumes`)
        const pointedRevision = begun.rows[0].revision
        assert.equal(pointedRevision, (BigInt(seededRevision) + 1n).toString(), mode)
        await auditWriter.query(
          `INSERT INTO tenant_health_snapshots
             (id, organization_id, customer_tenant_id, health_model_version,
              overall_status, payload, evaluated_at, source_incarnation,
              source_revision, observation_sequence)
           VALUES ($1, $2, $3, 1, 'HEALTHY', '{}'::jsonb, now(), $4, $5, 1)`,
          [snapshot, org, tenant, incarnation, pointedRevision])
        const published = await auditWriter.query<{ published: boolean }>(
          `SELECT public.tenant_health_publish_pointer($1::uuid, $2::uuid, $3::uuid, 1::bigint)
             AS published`, [org, tenant, snapshot])
        assert.equal(published.rows[0].published, true, mode)
        await auditWriter.query('COMMIT')
        seeded = true

        await auditWriter.query('BEGIN')
        await auditWriter.query("SET LOCAL lock_timeout = '8s'")
        await auditWriter.query("SET LOCAL statement_timeout = '12s'")
        const writerPid = (await auditWriter.query<{ pid: number }>(
          'SELECT pg_backend_pid() AS pid')).rows[0].pid
        const lockedAudit = await auditWriter.query(
          'SELECT id FROM directory_audit_logs WHERE id = $1 FOR UPDATE', [auditLog])
        assert.equal(lockedAudit.rowCount, 1, mode)

        await tenantDeleter.query('BEGIN')
        await tenantDeleter.query("SET LOCAL lock_timeout = '10s'")
        await tenantDeleter.query("SET LOCAL statement_timeout = '15s'")
        const deleterPid = (await tenantDeleter.query<{ pid: number }>(
          'SELECT pg_backend_pid() AS pid')).rows[0].pid
        deleteOutcome = tenantDeleter.query(
          'DELETE FROM customer_tenants WHERE id = $1', [tenant]
        ).then(result => ({ result }), error => ({ error }))

        const blockDeadline = Date.now() + 6_000
        let blockedOnWriter = false
        while (Date.now() < blockDeadline) {
          const blocked = await auditWriter.query<{ blocked: boolean }>(
            'SELECT $1::int = ANY(pg_blocking_pids($2::int)) AS blocked',
            [writerPid, deleterPid])
          if (blocked.rows[0].blocked) {
            blockedOnWriter = true
            break
          }
          await delay(25)
        }
        assert.equal(blockedOnWriter, true,
          `${mode}: tenant DELETE must reach the audit row held by the writer`)

        await auditWriter.query('SAVEPOINT authority_lock_probe')
        try {
          const unlockedAuthority = await auditWriter.query(
            `SELECT 1 FROM tenant_health_source_authorities
              WHERE organization_id = $1 AND customer_tenant_id = $2
              FOR UPDATE NOWAIT`, [org, tenant])
          assert.equal(unlockedAuthority.rowCount, 1, mode)
        } catch (error) {
          await auditWriter.query('ROLLBACK TO SAVEPOINT authority_lock_probe')
          throw error
        }

        if (mode === 'delete') {
          await auditWriter.query('DELETE FROM directory_audit_logs WHERE id = $1',
            [auditLog])
        } else {
          await auditWriter.query(
            `UPDATE directory_audit_logs
                SET activity_display_name = 'HAW-70 corrected audit witness'
              WHERE id = $1`, [auditLog])
        }
        // EFFECTIVE state: the audit write appends rather than updating the
        // row, and the folding view reports exactly what the row-updating body
        // used to commit. The raw row and the pending count are checked
        // separately below, because "the row did not move" is the property that
        // keeps the authority out of this transaction's lock set at all.
        const writerAuthority = await auditWriter.query<{
          live: boolean; source_revision: string; current_snapshot_id: string | null
          committed_source_revision: string; pending_invalidations: string
        }>(`SELECT live, source_revision::text, current_snapshot_id::text,
                   committed_source_revision::text, pending_invalidations::text
              FROM tenant_health_source_authority_state
             WHERE organization_id = $1 AND customer_tenant_id = $2`, [org, tenant])
        assert.equal(writerAuthority.rows[0].live, true, mode)
        assert.equal(writerAuthority.rows[0].current_snapshot_id, null, mode)
        assert.equal(writerAuthority.rows[0].source_revision,
          (BigInt(pointedRevision) + 1n).toString(),
          `${mode}: the audit write advances the effective revision by exactly one`)
        assert.equal(writerAuthority.rows[0].committed_source_revision, pointedRevision,
          `${mode}: the authority row itself is untouched by the audit write`)
        assert.equal(writerAuthority.rows[0].pending_invalidations, '1',
          `${mode}: exactly one append carries that invalidation`)
        await auditWriter.query('COMMIT')

        const deletion = await deleteOutcome
        if (deletion.error) throw deletion.error
        assert.equal(deletion.result?.rowCount, 1, mode)
        await tenantDeleter.query(mode === 'tenant-rollback' ? 'ROLLBACK' : 'COMMIT')

        const finalAuthority = await auditWriter.query<{
          live: boolean; source_revision: string; current_snapshot_id: string | null
          committed_source_revision: string; pending_invalidations: string
        }>(`SELECT live, source_revision::text, current_snapshot_id::text,
                   committed_source_revision::text, pending_invalidations::text
              FROM tenant_health_source_authority_state
             WHERE organization_id = $1 AND customer_tenant_id = $2`, [org, tenant])
        assert.equal(finalAuthority.rowCount, 1, mode)
        assert.equal(finalAuthority.rows[0].live, mode === 'tenant-rollback', mode)
        assert.equal(finalAuthority.rows[0].current_snapshot_id, null, mode)
        // THE EXACT state, per outcome, derived from the two committed triggers
        // rather than bounded. A rolled-back tenant delete leaves the audit
        // write's append pending against a live authority, so the row has not
        // moved and the fold reports one more than it. A committed delete
        // writes the tombstone, advancing the row by one PLUS the single append
        // it discards, so the row and the fold agree at two past the pointer's
        // revision and nothing is left pending.
        assert.deepEqual({
          effective: finalAuthority.rows[0].source_revision,
          committed: finalAuthority.rows[0].committed_source_revision,
          pending: finalAuthority.rows[0].pending_invalidations,
        }, mode === 'tenant-rollback'
          ? { effective: (BigInt(pointedRevision) + 1n).toString(),
            committed: pointedRevision, pending: '1' }
          : { effective: (BigInt(pointedRevision) + 2n).toString(),
            committed: (BigInt(pointedRevision) + 2n).toString(), pending: '0' },
        `${mode}: exact effective revision, committed revision and pending count`)
        const retainedTenant = await auditWriter.query(
          'SELECT id FROM customer_tenants WHERE id = $1', [tenant])
        assert.equal(retainedTenant.rowCount, mode === 'tenant-rollback' ? 1 : 0, mode)
        const retainedAudit = await auditWriter.query(
          'SELECT id FROM directory_audit_logs WHERE id = $1', [auditLog])
        assert.equal(retainedAudit.rowCount, mode === 'tenant-rollback' ? 1 : 0, mode)
      } finally {
        try {
          await auditWriter.query('ROLLBACK')
          if (deleteOutcome) await deleteOutcome
          await tenantDeleter.query('ROLLBACK')
          if (seeded) {
            await auditWriter.query('BEGIN')
            try {
              await auditWriter.query('DELETE FROM directory_audit_logs WHERE id = $1',
                [auditLog])
              await auditWriter.query('DELETE FROM customer_tenants WHERE id = $1', [tenant])
              await auditWriter.query(
                'DELETE FROM tenant_health_source_authorities WHERE organization_id = $1 AND customer_tenant_id = $2',
                [org, tenant])
              await auditWriter.query('DELETE FROM organizations WHERE id = $1', [org])
              await auditWriter.query('COMMIT')
            } catch (error) {
              await auditWriter.query('ROLLBACK')
              throw error
            }
          }
        } finally {
          await tenantDeleter.end()
          await auditWriter.end()
        }
      }
    }
  })

// Sync-state source participation is a separate, unpublished writer slice. These
// witnesses use only the already registered hosted disposable PostgreSQL suite.
async function syncStateAuthorityFixture(context: import('node:test').TestContext) {
  assert.equal(assertDisposableTestDatabase().port, '5432')
  const writer = new pg.Client({ connectionString: URL!, statement_timeout: 5_000 })
  const observer = new pg.Client({ connectionString: URL!, statement_timeout: 5_000 })
  const organizations = [randomUUID(), randomUUID()]
  const scopes = [
    { organizationId: organizations[0], tenantId: randomUUID() },
    { organizationId: organizations[0], tenantId: randomUUID() },
    { organizationId: organizations[1], tenantId: randomUUID() },
  ]
  context.after(async () => {
    try {
      await writer.query('ROLLBACK')
      await observer.query('ROLLBACK')
      // An overflow fixture must not poison cleanup's source/deletion triggers.
      await observer.query(`UPDATE tenant_health_source_authorities
        SET source_revision = 1, current_snapshot_id = NULL, current_observation_sequence = 0
        WHERE organization_id = ANY($1::uuid[])`, [organizations])
      await observer.query('DELETE FROM organizations WHERE id = ANY($1::uuid[])', [organizations])
      await observer.query('DELETE FROM tenant_health_source_authorities WHERE organization_id = ANY($1::uuid[])', [organizations])
    } finally { await Promise.all([writer.end(), observer.end()]) }
  })
  await Promise.all([writer.connect(), observer.connect()])
  assert.notEqual((await writer.query('SELECT pg_backend_pid() AS pid')).rows[0].pid,
    (await observer.query('SELECT pg_backend_pid() AS pid')).rows[0].pid)
  // EFFECTIVE authority state, read from the folding view rather than the row,
  // for the reason given on the other fixture's helper: after 20261130190300 no
  // source takes the authority row lock, and the view reports exactly what the
  // row-updating bodies used to commit.
  const authority = async (client: pg.Client, index: number) => {
    const scope = scopes[index]
    const result = await client.query<{
      incarnation: string; source_revision: string; live: boolean;
      current_snapshot_id: string | null; current_observation_sequence: string;
    }>(`SELECT incarnation::text, source_revision::text, live,
        current_snapshot_id::text, current_observation_sequence::text
        FROM tenant_health_source_authority_state
        WHERE organization_id = $1 AND customer_tenant_id = $2`, [scope.organizationId, scope.tenantId])
    return result.rows[0]
  }
  // The committed row and its pending-append count, read from the same view so
  // the mechanism can be checked separately from the semantics. `authority()`
  // above answers "what is current"; this answers "what moved".
  const committed = async (client: pg.Client, index: number) => {
    const scope = scopes[index]
    const result = await client.query<{
      committed_source_revision: string; pending_invalidations: string
    }>(`SELECT committed_source_revision::text, pending_invalidations::text
          FROM tenant_health_source_authority_state
         WHERE organization_id = $1 AND customer_tenant_id = $2`,
    [scope.organizationId, scope.tenantId])
    return result.rows[0]
  }
  // THE RESTRICTED READER'S REFUSAL, stated explicitly rather than inferred
  // from an empty result.
  //
  // `tenant_health_source_authority_state` is granted to NOBODY but the owner,
  // so a restricted role is refused outright: it never reads a filtered fold.
  // The authority TABLE is granted to these fixtures' role on purpose, and row
  // level security hides the row instead. Both halves are asserted, because
  // "no privilege" and "no visible row" fail closed for different reasons and a
  // widened view grant would silently replace one with the other.
  //
  // Privileged state verification stays with the observer; this only ever says
  // what the restricted client itself can see.
  const restrictedAuthorityHidden = async (client: pg.Client, index: number) => {
    const scope = scopes[index]
    const keys = [scope.organizationId, scope.tenantId]
    await client.query('SAVEPOINT restricted_authority_probe')
    try {
      await assert.rejects(client.query(
        `SELECT 1 FROM tenant_health_source_authority_state
          WHERE organization_id = $1 AND customer_tenant_id = $2`, keys), (error: unknown) => {
        assert.ok(sqlState('42501')(error) && error instanceof Error)
        assert.match(error.message,
          /permission denied for view tenant_health_source_authority_state/)
        return true
      })
    } finally {
      await client.query('ROLLBACK TO SAVEPOINT restricted_authority_probe')
      await client.query('RELEASE SAVEPOINT restricted_authority_probe')
    }
    assert.equal((await client.query(
      `SELECT 1 FROM tenant_health_source_authorities
        WHERE organization_id = $1 AND customer_tenant_id = $2`, keys)).rowCount, 0,
    'the authority row is granted to this role and hidden by RLS, not absent')
  }
  // ESTABLISHING CURRENT HEALTH GOES THROUGH THE PUBLISHER'S OWN FOLD.
  //
  // Before 20261130190300 the three integrated invalidators updated the
  // authority row, so an invalidation and a raw pointer UPDATE in sequence left
  // a pointed row. They now APPEND, and an append is only consumed by
  // `tenant_health_begin_publication`. A raw pointer UPDATE therefore cannot
  // make an evaluation current any more: the folding view hides the pointer for
  // as long as anything is pending, and the pointer would also claim a revision
  // the authority row has not reached, which the deferred exact-pointer key
  // refuses at COMMIT.
  //
  // So this tags the way the publisher does -- fold, record against the folded
  // row, point -- and then REQUIRES pending to be zero and the pointer to be
  // visible. Hand-deleting the appends instead would establish the same visible
  // state while asserting nothing about the fold, which is the one thing every
  // witness below depends on.
  const tag = async (index: number) => {
    const scope = scopes[index], snapshot = randomUUID()
    const keys = [scope.organizationId, scope.tenantId]
    // Read from the WRITER, not the observer: the fold below runs in the
    // writer's session, so this is exactly the set it will consume. An
    // observer's count would exclude appends this session has not committed.
    const pendingBefore = (await committed(writer, index)).pending_invalidations
    await writer.query('BEGIN')
    const begun = await writer.query<{
      authority_found: boolean; authority_live: boolean
      revision: string; folded: string
    }>(`SELECT authority_found, authority_live,
               authority_source_revision::text AS revision,
               folded_appends::text AS folded
          FROM public.tenant_health_begin_publication($1::uuid, $2::uuid)`, keys)
    assert.equal(begun.rowCount, 1)
    assert.equal(begun.rows[0].authority_found, true)
    assert.equal(begun.rows[0].authority_live, true)
    assert.equal(begun.rows[0].folded, pendingBefore,
      'the fold must consume exactly the appends that were pending')
    const tagged = await writer.query(`INSERT INTO tenant_health_snapshots
      (id, organization_id, customer_tenant_id, health_model_version, overall_status,
       payload, evaluated_at, source_incarnation, source_revision, observation_sequence)
      SELECT $1, organization_id, customer_tenant_id, 1, 'UNKNOWN', '{}'::jsonb,
        now(), incarnation, source_revision, 1 FROM tenant_health_source_authorities
        WHERE organization_id = $2 AND customer_tenant_id = $3`, [snapshot, ...keys])
    assert.equal(tagged.rowCount, 1)
    const published = await writer.query<{ published: boolean }>(
      `SELECT public.tenant_health_publish_pointer($1::uuid, $2::uuid, $3::uuid, 1::bigint)
         AS published`, [...keys, snapshot])
    assert.equal(published.rows[0].published, true)
    await writer.query('COMMIT')
    const result = await authority(observer, index)
    assert.equal(result.current_snapshot_id, snapshot)
    assert.equal(result.current_observation_sequence, '1')
    assert.deepEqual(await committed(observer, index), {
      committed_source_revision: begun.rows[0].revision, pending_invalidations: '0',
    }, 'a tagged scope has its revision on the row and nothing pending')
    return result
  }
  await writer.query('BEGIN')
  for (const org of organizations) await writer.query(`INSERT INTO organizations (id, name, slug, updated_at)
    VALUES ($1, 'HAW-70 sync-state witness', $2, now())`, [org, `haw70-sync-${org}`])
  for (const scope of scopes) await writer.query(`INSERT INTO customer_tenants
    (id, organization_id, microsoft_tenant_id, updated_at) VALUES ($1, $2, $3, now())`,
  [scope.tenantId, scope.organizationId, randomUUID()])
  await writer.query('COMMIT')
  for (let i = 0; i < scopes.length; i++) await tag(i)
  const insert = (client: pg.Client, index: number, resource = 'USERS', id = randomUUID()) => {
    const scope = scopes[index]
    return client.query(`INSERT INTO sync_states
      (id, organization_id, customer_tenant_id, resource_type, status, updated_at)
      VALUES ($1, $2, $3, $4::"SyncResourceType", 'IDLE', now())`,
    [id, scope.organizationId, scope.tenantId, resource])
  }
  const invalidated = (before: Awaited<ReturnType<typeof authority>>) => ({ ...before,
    source_revision: (BigInt(before.source_revision) + 1n).toString(),
    current_snapshot_id: null, current_observation_sequence: '0' })
  return { writer, observer, scopes, authority, committed, restrictedAuthorityHidden,
    tag, insert, invalidated }
}

test('HAW-70 sync-state create, claim, terminal outcomes and deletion invalidate only at their source commit',
  { skip: !RUN, timeout: 60_000 }, async context => {
    const f = await syncStateAuthorityFixture(context)
    const id = randomUUID()
    const untouched = await f.authority(f.observer, 1)
    const changes = [
      () => f.insert(f.writer, 0, 'USERS', id),
      () => f.writer.query(`UPDATE sync_states SET status = 'RUNNING', last_attempt_at = now() WHERE id = $1`, [id]),
      () => f.writer.query(`UPDATE sync_states SET status = 'SUCCEEDED', last_successful_at = now() WHERE id = $1`, [id]),
      () => f.writer.query(`UPDATE sync_states SET status = 'FAILED', last_error_code = 'SYNTHETIC',
        last_error_message = 'synthetic failure', consecutive_failures = 1 WHERE id = $1`, [id]),
      () => f.writer.query('UPDATE sync_states SET delta_link = delta_link WHERE id = $1', [id]),
      () => f.writer.query('DELETE FROM sync_states WHERE id = $1', [id]),
    ]
    for (let step = 0; step < changes.length; step++) {
      const before = await f.authority(f.observer, 0)
      const committedBefore = await f.committed(f.observer, 0)
      assert.equal(committedBefore.pending_invalidations, '0',
        'each step starts from a tagged scope with nothing pending')
      const sourceBefore = (await f.observer.query('SELECT * FROM sync_states WHERE id = $1', [id])).rows
      await f.writer.query('BEGIN')
      assert.equal((await changes[step]()).rowCount, 1)
      assert.deepEqual(await f.authority(f.writer, 0), f.invalidated(before))
      // THE MECHANISM: the sync-state statement APPENDED. It did not update the
      // authority row, so it never held authority(organization, tenant) and
      // cannot take part in the multi-statement direct-writer cycle. The
      // effective state above is what the row-updating body used to commit.
      assert.deepEqual(await f.committed(f.writer, 0), {
        committed_source_revision: committedBefore.committed_source_revision,
        pending_invalidations: '1',
      }, 'one append, authority row untouched')
      assert.deepEqual(await f.authority(f.observer, 0), before, 'an independent session still sees the old current pointer')
      assert.deepEqual(await f.committed(f.observer, 0), committedBefore,
        'nor the uncommitted append')
      assert.deepEqual((await f.observer.query('SELECT * FROM sync_states WHERE id = $1', [id])).rows, sourceBefore)
      await f.writer.query('COMMIT')
      assert.deepEqual(await f.authority(f.observer, 0), f.invalidated(before))
      assert.deepEqual(await f.committed(f.observer, 0), {
        committed_source_revision: committedBefore.committed_source_revision,
        pending_invalidations: '1',
      }, 'and after commit the append is what carries the invalidation')
      assert.deepEqual(await f.authority(f.observer, 1), untouched)
      const sourceAfter = (await f.observer.query('SELECT * FROM sync_states WHERE id = $1', [id])).rows
      if (step === 5) assert.deepEqual(sourceAfter, [])
      else assert.equal(sourceAfter[0].status, ['IDLE', 'RUNNING', 'SUCCEEDED', 'FAILED', 'FAILED'][step])
      if (step < changes.length - 1) await f.tag(0)
    }
  })

test('HAW-70 sync-state bulk, conflict, zero-row, rollback and cross-organization scope moves use exact affected pairs',
  { skip: !RUN, timeout: 60_000 }, async context => {
    const f = await syncStateAuthorityFixture(context)
    const before = await f.authority(f.observer, 0), otherBefore = await f.authority(f.observer, 1)
    const ids = [randomUUID(), randomUUID()], scope = f.scopes[0]
    await f.writer.query(`INSERT INTO sync_states
      (id, organization_id, customer_tenant_id, resource_type, updated_at)
      VALUES ($1, $3, $4, 'USERS', now()), ($2, $3, $4, 'GROUPS', now())`,
    [...ids, scope.organizationId, scope.tenantId])
    assert.deepEqual(await f.authority(f.observer, 0), f.invalidated(before), 'bulk rows coalesce per event')
    await f.tag(0)
    const tagged = await f.authority(f.observer, 0)
    await f.writer.query(`INSERT INTO sync_states
      (id, organization_id, customer_tenant_id, resource_type, updated_at)
      VALUES ($1, $2, $3, 'USERS', now()) ON CONFLICT (customer_tenant_id, resource_type) DO NOTHING`,
    [randomUUID(), scope.organizationId, scope.tenantId])
    await f.writer.query('UPDATE sync_states SET status = status WHERE id = $1', [randomUUID()])
    await f.writer.query('DELETE FROM sync_states WHERE id = $1', [randomUUID()])
    assert.deepEqual(await f.authority(f.observer, 0), tagged)
    await f.writer.query(`INSERT INTO sync_states
      (id, organization_id, customer_tenant_id, resource_type, status, updated_at)
      VALUES ($1, $2, $3, 'USERS', 'FAILED', now())
      ON CONFLICT (customer_tenant_id, resource_type) DO UPDATE SET status = EXCLUDED.status`,
    [randomUUID(), scope.organizationId, scope.tenantId])
    assert.deepEqual(await f.authority(f.observer, 0), f.invalidated(tagged), 'empty INSERT transition and actual UPDATE count once')
    await f.tag(0)
    const moveFrom = await f.authority(f.observer, 0), moveTo = await f.authority(f.observer, 2)
    const move = () => f.writer.query(`UPDATE sync_states SET organization_id = $2, customer_tenant_id = $3,
      resource_type = 'DEVICES' WHERE id = $1`, [ids[1], f.scopes[2].organizationId, f.scopes[2].tenantId])
    await f.writer.query('BEGIN')
    await move()
    assert.deepEqual(await f.authority(f.writer, 0), f.invalidated(moveFrom))
    assert.deepEqual(await f.authority(f.writer, 2), f.invalidated(moveTo))
    assert.deepEqual(await f.authority(f.observer, 0), moveFrom)
    assert.deepEqual(await f.authority(f.observer, 2), moveTo)
    await f.writer.query('ROLLBACK')
    assert.deepEqual(await f.authority(f.observer, 0), moveFrom)
    assert.deepEqual(await f.authority(f.observer, 2), moveTo)
    assert.equal((await f.observer.query('SELECT customer_tenant_id FROM sync_states WHERE id = $1', [ids[1]])).rows[0].customer_tenant_id, scope.tenantId)
    await move()
    assert.deepEqual(await f.authority(f.observer, 0), f.invalidated(moveFrom))
    assert.deepEqual(await f.authority(f.observer, 2), f.invalidated(moveTo))
    assert.equal((await f.observer.query('SELECT customer_tenant_id FROM sync_states WHERE id = $1', [ids[1]])).rows[0].customer_tenant_id, f.scopes[2].tenantId)
    assert.deepEqual(await f.authority(f.observer, 1), otherBefore)
  })

test('HAW-70 sync-state overflow rolls back its source and missing or dead authority never becomes trusted',
  { skip: !RUN, timeout: 60_000 }, async context => {
    const f = await syncStateAuthorityFixture(context)
    const first = f.scopes[0]
    await f.writer.query(`UPDATE tenant_health_source_authorities SET source_revision = 9223372036854775807,
      current_snapshot_id = NULL, current_observation_sequence = 0 WHERE organization_id = $1 AND customer_tenant_id = $2`,
    [first.organizationId, first.tenantId])
    const overflowBefore = await f.authority(f.observer, 0)
    await assert.rejects(f.insert(f.writer, 0), sqlState('22003'))
    assert.deepEqual(await f.authority(f.observer, 0), overflowBefore)
    assert.equal((await f.observer.query('SELECT count(*)::int AS n FROM sync_states WHERE customer_tenant_id = $1', [first.tenantId])).rows[0].n, 0)
    const missing = f.scopes[1], dead = f.scopes[2]
    await f.writer.query('DELETE FROM tenant_health_source_authorities WHERE organization_id = $1 AND customer_tenant_id = $2', [missing.organizationId, missing.tenantId])
    await f.writer.query(`UPDATE tenant_health_source_authorities SET live = false,
      current_snapshot_id = NULL, current_observation_sequence = 0 WHERE organization_id = $1 AND customer_tenant_id = $2`,
    [dead.organizationId, dead.tenantId])
    const deadBefore = await f.authority(f.observer, 2)
    await f.insert(f.writer, 1)
    await f.insert(f.writer, 2)
    assert.equal(await f.authority(f.observer, 1), undefined)
    assert.deepEqual(await f.authority(f.observer, 2), deadBefore)
    assert.equal((await f.observer.query('SELECT count(*)::int AS n FROM sync_states WHERE customer_tenant_id = ANY($1::uuid[])', [[missing.tenantId, dead.tenantId]])).rows[0].n, 2)
  })

function insertHealthInputSnapshot(
  f: Awaited<ReturnType<typeof syncStateAuthorityFixture>>,
  index: number, resource = 'AUTH_REGISTRATIONS', id = randomUUID(),
) {
  const scope = f.scopes[index]
  return f.writer.query(`INSERT INTO tenant_entra_snapshots
    (id, organization_id, customer_tenant_id, resource_type, payload, observed_at, updated_at)
    VALUES ($1, $2, $3, $4::"SyncResourceType", '[]'::jsonb, '2026-11-16T02:00:00Z', now())`,
  [id, scope.organizationId, scope.tenantId, resource])
}

test('HAW-70 saved-health snapshot inputs invalidate payload, observation, no-op and deletion only at commit',
  { skip: !RUN, timeout: 60_000 }, async context => {
    const f = await syncStateAuthorityFixture(context)
    const siblingBefore = await f.authority(f.observer, 1)
    for (const resource of ['AUTH_REGISTRATIONS', 'RISKY_USERS']) {
      const id = randomUUID()
      const read = async (client: pg.Client) => (await client.query(
        'SELECT payload, observed_at::text FROM tenant_entra_snapshots WHERE id = $1', [id])).rows
      const mutations = [
        () => insertHealthInputSnapshot(f, 0, resource, id),
        () => f.writer.query(`UPDATE tenant_entra_snapshots SET payload = '[{"changed":true}]'::jsonb WHERE id = $1`, [id]),
        () => f.writer.query(`UPDATE tenant_entra_snapshots SET observed_at = observed_at + interval '1 minute' WHERE id = $1`, [id]),
        () => f.writer.query('UPDATE tenant_entra_snapshots SET payload = payload WHERE id = $1', [id]),
        () => f.writer.query('DELETE FROM tenant_entra_snapshots WHERE id = $1', [id]),
      ]
      for (let step = 0; step < mutations.length; step++) {
        const before = await f.tag(0), sourceBefore = await read(f.observer)
        await f.writer.query('BEGIN')
        assert.equal((await mutations[step]()).rowCount, 1)
        assert.deepEqual(await f.authority(f.writer, 0), f.invalidated(before))
        const sourceAfter = await read(f.writer)
        if (step === 3) assert.deepEqual(sourceAfter, sourceBefore)
        else assert.notDeepEqual(sourceAfter, sourceBefore)
        assert.deepEqual(await f.authority(f.observer, 0), before)
        assert.deepEqual(await read(f.observer), sourceBefore)
        await f.writer.query('COMMIT')
        assert.deepEqual(await f.authority(f.observer, 0), f.invalidated(before))
        assert.deepEqual(await read(f.observer), sourceAfter)
        assert.deepEqual(await f.authority(f.observer, 1), siblingBefore)
      }
    }
  })

test('HAW-70 snapshot membership, upsert and scope transitions invalidate exactly the old and new relevant pairs',
  { skip: !RUN, timeout: 60_000 }, async context => {
    const f = await syncStateAuthorityFixture(context)
    const ids = [randomUUID(), randomUUID(), randomUUID()], scope = f.scopes[0]
    const transition = async (affected: number[], mutate: () => Promise<pg.QueryResult>) => {
      const before = []
      for (let i = 0; i < f.scopes.length; i++) before.push(await f.tag(i))
      await mutate()
      for (let i = 0; i < f.scopes.length; i++) assert.deepEqual(await f.authority(f.observer, i),
        affected.includes(i) ? f.invalidated(before[i]) : before[i])
    }
    await transition([0], () => f.writer.query(`INSERT INTO tenant_entra_snapshots
      (id, organization_id, customer_tenant_id, resource_type, updated_at)
      VALUES ($1, $4, $5, 'AUTH_REGISTRATIONS', now()), ($2, $4, $5, 'RISKY_USERS', now()),
        ($3, $6, $7, 'SECURE_SCORES', now())`,
    [...ids, scope.organizationId, scope.tenantId, f.scopes[1].organizationId, f.scopes[1].tenantId]))
    const upsert = (index: number, action: 'NOTHING' | 'UPDATE') => {
      const target = f.scopes[index]
      return f.writer.query(`INSERT INTO tenant_entra_snapshots
        (id, organization_id, customer_tenant_id, resource_type, payload, updated_at)
        VALUES ($1, $2, $3, 'AUTH_REGISTRATIONS', '[{"updated":true}]'::jsonb, now())
        ON CONFLICT (customer_tenant_id, resource_type) DO ${action === 'NOTHING' ? 'NOTHING' : 'UPDATE SET payload = EXCLUDED.payload'}`,
      [randomUUID(), target.organizationId, target.tenantId])
    }
    await transition([], () => upsert(0, 'NOTHING'))
    await transition([0], () => upsert(0, 'UPDATE'))
    await transition([1], () => upsert(1, 'UPDATE')) // Fresh INSERT path of the same statement.
    const mixedBefore = await f.tag(1), mixedId = randomUUID(), mixedScope = f.scopes[1]
    assert.equal((await f.writer.query(`INSERT INTO tenant_entra_snapshots
      (id, organization_id, customer_tenant_id, resource_type, payload, updated_at)
      VALUES ($1, $3, $4, 'AUTH_REGISTRATIONS', '[{"mixed":true}]'::jsonb, now()),
        ($2, $3, $4, 'RISKY_USERS', '[]'::jsonb, now())
      ON CONFLICT (customer_tenant_id, resource_type) DO UPDATE SET payload = EXCLUDED.payload`,
    [randomUUID(), mixedId, mixedScope.organizationId, mixedScope.tenantId])).rowCount, 2)
    assert.deepEqual(await f.authority(f.observer, 1), f.invalidated(f.invalidated(mixedBefore)),
      'One inserted row plus one updated row advance the same scope once per actual event')
    assert.equal((await f.writer.query('DELETE FROM tenant_entra_snapshots WHERE id = $1', [mixedId])).rowCount, 1)
    await transition([], () => f.writer.query('UPDATE tenant_entra_snapshots SET payload = payload WHERE id = $1', [randomUUID()]))
    await transition([], () => f.writer.query('DELETE FROM tenant_entra_snapshots WHERE id = $1', [randomUUID()]))
    for (const resource of ['SIGN_INS', 'DIRECTORY_ROLES', 'SECURITY_DEFAULTS', 'CONDITIONAL_ACCESS', 'SECURE_SCORES']) {
      const excludedId = randomUUID()
      await transition([], () => insertHealthInputSnapshot(f, 2, resource, excludedId))
      await transition([], () => f.writer.query('UPDATE tenant_entra_snapshots SET payload = payload WHERE id = $1', [excludedId]))
      await transition([], () => f.writer.query('DELETE FROM tenant_entra_snapshots WHERE id = $1', [excludedId]))
    }
    const move = (index: number, resource: string) => f.writer.query(`UPDATE tenant_entra_snapshots
      SET organization_id = $2, customer_tenant_id = $3, resource_type = $4::"SyncResourceType" WHERE id = $1`,
    [ids[1], f.scopes[index].organizationId, f.scopes[index].tenantId, resource])
    await transition([0], () => move(0, 'SECURE_SCORES')) // Included -> excluded, old membership counts.
    await transition([], () => move(0, 'CONDITIONAL_ACCESS'))
    await transition([2], () => move(2, 'RISKY_USERS')) // Excluded old scope is not invalidated.
    await transition([2, 1], () => move(1, 'RISKY_USERS'))
    await transition([1, 0], () => move(0, 'RISKY_USERS')) // Same organization, distinct tenants.
    await transition([0, 2], () => move(2, 'AUTH_REGISTRATIONS'))
    await transition([2], () => move(2, 'SECURE_SCORES'))
    await transition([0], () => move(0, 'RISKY_USERS'))
    const before = await f.tag(0), otherBefore = await f.tag(2)
    await f.writer.query('BEGIN')
    await move(2, 'RISKY_USERS')
    assert.deepEqual(await f.authority(f.writer, 0), f.invalidated(before))
    assert.deepEqual(await f.authority(f.writer, 2), f.invalidated(otherBefore))
    assert.deepEqual(await f.authority(f.observer, 0), before)
    assert.deepEqual(await f.authority(f.observer, 2), otherBefore)
    await f.writer.query('ROLLBACK')
    assert.deepEqual(await f.authority(f.observer, 0), before)
    assert.deepEqual(await f.authority(f.observer, 2), otherBefore)
    assert.equal((await f.observer.query('SELECT customer_tenant_id FROM tenant_entra_snapshots WHERE id = $1', [ids[1]])).rows[0].customer_tenant_id, scope.tenantId)
  })

test('HAW-70 snapshot authority overflow rolls back source changes without resurrecting absent or dead authority',
  { skip: !RUN, timeout: 60_000 }, async context => {
    const f = await syncStateAuthorityFixture(context)
    const id = randomUUID(), first = f.scopes[0]
    await insertHealthInputSnapshot(f, 0, 'AUTH_REGISTRATIONS', id)
    // FOLD FIRST, THEN SEED THE BOUNDARY. The seeding input write leaves a
    // pending append, and the effective revision is `row + pending`: setting
    // the ROW to bigint maximum while an append is still pending makes the
    // view's own addition overflow, so the fixture would raise 22003 on a READ
    // before the source refusal under test ever ran. Tagging consumes the
    // append, and the boundary is then seeded with pending at exactly zero.
    await f.tag(0)
    assert.equal((await f.committed(f.observer, 0)).pending_invalidations, '0')
    await f.writer.query(`UPDATE tenant_health_source_authorities SET source_revision = 9223372036854775807,
      current_snapshot_id = NULL, current_observation_sequence = 0 WHERE organization_id = $1 AND customer_tenant_id = $2`,
    [first.organizationId, first.tenantId])
    const before = await f.authority(f.observer, 0)
    assert.equal(before.source_revision, '9223372036854775807',
      'the effective revision is exactly exhausted, with nothing pending to add')
    const readSource = async () => (await f.observer.query(`SELECT * FROM tenant_entra_snapshots
      WHERE customer_tenant_id = $1 ORDER BY id`, [first.tenantId])).rows
    const sourceBefore = await readSource()
    for (const mutate of [() => insertHealthInputSnapshot(f, 0, 'RISKY_USERS'),
      () => f.writer.query(`UPDATE tenant_entra_snapshots SET payload = '[{"changed":true}]'::jsonb WHERE id = $1`, [id]),
      () => f.writer.query('DELETE FROM tenant_entra_snapshots WHERE id = $1', [id])]) {
      await assert.rejects(mutate(), sqlState('22003'))
      assert.deepEqual(await readSource(), sourceBefore)
      assert.deepEqual(await f.authority(f.observer, 0), before)
    }
    await insertHealthInputSnapshot(f, 0, 'SECURE_SCORES')
    assert.deepEqual(await f.authority(f.observer, 0), before, 'An unrelated snapshot must not touch exhausted authority')
    const missing = f.scopes[1], dead = f.scopes[2]
    await f.writer.query('DELETE FROM tenant_health_source_authorities WHERE organization_id = $1 AND customer_tenant_id = $2', [missing.organizationId, missing.tenantId])
    await f.writer.query(`UPDATE tenant_health_source_authorities SET live = false,
      current_snapshot_id = NULL, current_observation_sequence = 0 WHERE organization_id = $1 AND customer_tenant_id = $2`,
    [dead.organizationId, dead.tenantId])
    const deadBefore = await f.authority(f.observer, 2)
    await insertHealthInputSnapshot(f, 1)
    await insertHealthInputSnapshot(f, 2, 'RISKY_USERS')
    assert.equal(await f.authority(f.observer, 1), undefined)
    assert.deepEqual(await f.authority(f.observer, 2), deadBefore)
    assert.equal((await f.observer.query(`SELECT count(*)::int AS n FROM tenant_entra_snapshots
      WHERE customer_tenant_id = ANY($1::uuid[])`, [[missing.tenantId, dead.tenantId]])).rows[0].n, 2)
  })

// All participating child sources must be present: single-child coverage cannot establish
// ordering when a parent DELETE also cascades through other child sources.
// Do not infer a deadlock from nested SQL alone; require a real blocking edge.
for (const deleteTarget of ['tenant', 'organization'] as const) {
  test(`HAW-70 ${deleteTarget} cascades with audit, sync-state and health-input snapshot rows preserve source-before-authority ordering`,
    { skip: !RUN, timeout: 120_000 }, async context => {
      for (const heldSource of ['sync-state', 'audit', 'snapshot'] as const) {
        for (const mutation of ['update', 'delete'] as const) {
          for (const outcome of ['commit', 'rollback'] as const) {
            await context.test(`${heldSource} ${mutation}, ${deleteTarget} ${outcome}`, { timeout: 15_000 }, async subcontext => {
              const f = await syncStateAuthorityFixture(subcontext)
              const deleter = new pg.Client({ connectionString: URL!, statement_timeout: 10_000 })
              const scope = f.scopes[0], syncId = randomUUID(), auditId = randomUUID(), snapshotId = randomUUID()
              let deletion: Promise<{ result?: pg.QueryResult; error?: unknown }> | undefined
              await deleter.connect()
              try {
                await f.insert(f.writer, 0, 'USERS', syncId)
                await f.writer.query(`INSERT INTO directory_audit_logs
                  (id, organization_id, customer_tenant_id, microsoft_audit_id,
                   event_date_time, activity_display_name, raw, expires_at)
                  VALUES ($1, $2, $3, $4, now(), 'cascade before', '{}'::jsonb, now() + interval '1 day')`,
                [auditId, scope.organizationId, scope.tenantId, `haw70-cascade-${auditId}`])
                await insertHealthInputSnapshot(f, 0, 'RISKY_USERS', snapshotId)
                const before = await f.tag(0)
                const siblingBefore = await f.authority(f.observer, 1)
                const outsideBefore = await f.authority(f.observer, 2)
                const readOrganization = async (client: pg.Client) => ({
                  organization: (await client.query('SELECT id FROM organizations WHERE id = $1', [scope.organizationId])).rows,
                  tenants: (await client.query('SELECT id FROM customer_tenants WHERE organization_id = $1 ORDER BY id', [scope.organizationId])).rows,
                  snapshots: (await client.query('SELECT id FROM tenant_health_snapshots WHERE organization_id = $1 ORDER BY id', [scope.organizationId])).rows,
                })
                const organizationBefore = await readOrganization(f.observer)
                assert.equal(organizationBefore.organization.length, 1)
                assert.equal(organizationBefore.tenants.length, 2)
                assert.ok(organizationBefore.snapshots.length >= 2)
                if (deleteTarget === 'organization') {
                  // Direct authority deletion is an RI action, unlike the queued
                  // tenant tombstone. Inspect actual trigger names, never OIDs
                  // or migration timestamps, and do not alter their order.
                  const cascadeOrder = await f.observer.query<{ child: string; trigger_name: string }>(`
                    SELECT child.relname AS child, trigger.tgname AS trigger_name
                    FROM pg_catalog.pg_trigger AS trigger
                    JOIN pg_catalog.pg_constraint AS constraint_row ON constraint_row.oid = trigger.tgconstraint
                    JOIN pg_catalog.pg_proc AS procedure ON procedure.oid = trigger.tgfoid
                    JOIN pg_catalog.pg_class AS child ON child.oid = constraint_row.conrelid
                    WHERE trigger.tgrelid = 'public.organizations'::regclass
                      AND trigger.tgisinternal AND trigger.tgtype = 9 AND trigger.tgenabled = 'O'
                      AND procedure.proname = 'RI_FKey_cascade_del'
                      AND procedure.pronamespace = 'pg_catalog'::regnamespace
                      AND constraint_row.contype = 'f' AND constraint_row.confdeltype = 'c'
                      AND constraint_row.convalidated
                      AND constraint_row.confrelid = 'public.organizations'::regclass
                      AND child.oid IN ('public.customer_tenants'::regclass, 'public.sync_states'::regclass,
                        'public.directory_audit_logs'::regclass, 'public.tenant_entra_snapshots'::regclass,
                        'public.tenant_health_source_authorities'::regclass)
                    ORDER BY trigger.tgname COLLATE "C"`)
                  assert.deepEqual(cascadeOrder.rows.map(row => row.child).sort(),
                    ['customer_tenants', 'directory_audit_logs', 'sync_states', 'tenant_entra_snapshots', 'tenant_health_source_authorities'])
                  subcontext.diagnostic(`Relevant organization DELETE cascade order: ${JSON.stringify(cascadeOrder.rows)}`)
                }
                const readSources = async (client: pg.Client) => ({
                  sync: (await client.query('SELECT id, status FROM sync_states WHERE id = $1', [syncId])).rows,
                  audit: (await client.query('SELECT id, activity_display_name FROM directory_audit_logs WHERE id = $1', [auditId])).rows,
                  inputSnapshot: (await client.query('SELECT id, payload FROM tenant_entra_snapshots WHERE id = $1', [snapshotId])).rows,
                })
                const sourceBefore = await readSources(f.observer)
                assert.equal(sourceBefore.sync.length, 1)
                assert.equal(sourceBefore.audit.length, 1)
                assert.equal(sourceBefore.inputSnapshot.length, 1)
                const writerPid = (await f.writer.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid
                const observerPid = (await f.observer.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid
                const deleterPid = (await deleter.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid
                assert.equal(new Set([writerPid, observerPid, deleterPid]).size, 3)

                await f.writer.query('BEGIN')
                const locked = heldSource === 'sync-state'
                  ? await f.writer.query('SELECT id FROM sync_states WHERE id = $1 FOR UPDATE', [syncId])
                  : heldSource === 'audit'
                    ? await f.writer.query('SELECT id FROM directory_audit_logs WHERE id = $1 FOR UPDATE', [auditId])
                    : await f.writer.query('SELECT id FROM tenant_entra_snapshots WHERE id = $1 FOR UPDATE', [snapshotId])
                assert.equal(locked.rowCount, 1)
                await deleter.query('BEGIN')
                await deleter.query("SET LOCAL lock_timeout = '8s'")
                deletion = (deleteTarget === 'organization'
                  ? deleter.query('DELETE FROM organizations WHERE id = $1', [scope.organizationId])
                  : deleter.query('DELETE FROM customer_tenants WHERE id = $1', [scope.tenantId]))
                  .then(result => ({ result }), error => ({ error }))

                let blocked = false
                const deadline = Date.now() + 4_000
                while (Date.now() < deadline) {
                  blocked = (await f.observer.query<{ blocked: boolean }>(
                    'SELECT $1::int = ANY(pg_blocking_pids($2::int)) AS blocked', [writerPid, deleterPid])).rows[0].blocked
                  if (blocked) break
                  await delay(25)
                }
                assert.equal(blocked, true, `${deleteTarget} DELETE must actually wait on the held child source`)
                assert.deepEqual(await f.authority(f.observer, 0), before)
                assert.deepEqual(await readSources(f.observer), sourceBefore)
                // If a cascade already holds H while waiting for the child row,
                // reject immediately instead of hiding the cycle behind a retry.
                const available = await f.writer.query(`SELECT 1 FROM tenant_health_source_authorities
                  WHERE organization_id = $1 AND customer_tenant_id = $2 FOR UPDATE NOWAIT`,
                [scope.organizationId, scope.tenantId])
                assert.equal(available.rowCount, 1, 'authority must remain available to the held-source writer')

                const changed = heldSource === 'sync-state'
                  ? mutation === 'delete'
                    ? await f.writer.query('DELETE FROM sync_states WHERE id = $1', [syncId])
                    : await f.writer.query("UPDATE sync_states SET status = 'SUCCEEDED', last_successful_at = now() WHERE id = $1", [syncId])
                  : heldSource === 'audit'
                    ? mutation === 'delete'
                      ? await f.writer.query('DELETE FROM directory_audit_logs WHERE id = $1', [auditId])
                      : await f.writer.query("UPDATE directory_audit_logs SET activity_display_name = 'cascade after' WHERE id = $1", [auditId])
                    : mutation === 'delete'
                      ? await f.writer.query('DELETE FROM tenant_entra_snapshots WHERE id = $1', [snapshotId])
                      : await f.writer.query("UPDATE tenant_entra_snapshots SET payload = '[{\"changed\":true}]'::jsonb WHERE id = $1", [snapshotId])
                assert.equal(changed.rowCount, 1)
                const writerAuthority = f.invalidated(before)
                assert.deepEqual(await f.authority(f.writer, 0), writerAuthority)
                assert.deepEqual(await f.authority(f.observer, 0), before)
                assert.deepEqual(await readSources(f.observer), sourceBefore)
                const sourceAfterWriter = await readSources(f.writer)
                if (heldSource === 'sync-state') {
                  assert.deepEqual(sourceAfterWriter.sync, mutation === 'delete' ? [] : [{ id: syncId, status: 'SUCCEEDED' }])
                  assert.deepEqual(sourceAfterWriter.audit, sourceBefore.audit)
                  assert.deepEqual(sourceAfterWriter.inputSnapshot, sourceBefore.inputSnapshot)
                } else if (heldSource === 'audit') {
                  assert.deepEqual(sourceAfterWriter.audit, mutation === 'delete' ? [] : [{ id: auditId, activity_display_name: 'cascade after' }])
                  assert.deepEqual(sourceAfterWriter.sync, sourceBefore.sync)
                  assert.deepEqual(sourceAfterWriter.inputSnapshot, sourceBefore.inputSnapshot)
                } else {
                  assert.deepEqual(sourceAfterWriter.inputSnapshot, mutation === 'delete' ? [] : [{ id: snapshotId, payload: [{ changed: true }] }])
                  assert.deepEqual(sourceAfterWriter.sync, sourceBefore.sync)
                  assert.deepEqual(sourceAfterWriter.audit, sourceBefore.audit)
                }
                await f.writer.query('COMMIT')

                const result = await deletion
                if (result.error) throw result.error
                assert.equal(result.result?.rowCount, 1)
                const deletingAuthority = await f.authority(deleter, 0)
                if (deleteTarget === 'organization') {
                  assert.equal(deletingAuthority, undefined, 'organization deletion removes authority instead of retaining tombstones')
                  assert.equal(await f.authority(deleter, 1), undefined)
                  assert.deepEqual(await readOrganization(deleter), { organization: [], tenants: [], snapshots: [] })
                } else {
                  // EXACT, not an inequality. The tombstone advances the
                  // authority row by one PLUS the pending appends it discards,
                  // so whatever the writer left pending, the committed revision
                  // lands exactly ONE past the effective revision a reader
                  // could see, with nothing left pending and the row and the
                  // fold in agreement. A `>` here accepted any advance at all,
                  // including one that discarded a writer's append uncounted
                  // and so left the effective revision standing still.
                  assert.deepEqual(deletingAuthority, {
                    incarnation: before.incarnation, live: false,
                    source_revision: (BigInt(writerAuthority.source_revision) + 1n).toString(),
                    current_snapshot_id: null, current_observation_sequence: '0',
                  })
                  assert.deepEqual(await f.committed(deleter, 0), {
                    committed_source_revision: deletingAuthority.source_revision,
                    pending_invalidations: '0',
                  }, 'the tombstone discarded the appends it counted, and counted the ones it discarded')
                }
                assert.deepEqual(await readSources(deleter), { sync: [], audit: [], inputSnapshot: [] })
                // The cascade is still uncommitted, so only the writer's commit
                // may be visible through the independent observer connection.
                assert.deepEqual(await f.authority(f.observer, 0), writerAuthority)
                assert.deepEqual(await readSources(f.observer), sourceAfterWriter)
                assert.deepEqual(await readOrganization(f.observer), organizationBefore)
                assert.deepEqual(await f.authority(f.observer, 1), siblingBefore)
                await deleter.query(outcome === 'commit' ? 'COMMIT' : 'ROLLBACK')

                assert.deepEqual(await f.authority(f.observer, 0), outcome === 'commit' ? deletingAuthority : writerAuthority)
                assert.deepEqual(await readSources(f.observer), outcome === 'commit' ? { sync: [], audit: [], inputSnapshot: [] } : sourceAfterWriter)
                assert.equal((await f.observer.query('SELECT id FROM customer_tenants WHERE id = $1', [scope.tenantId])).rowCount,
                  outcome === 'commit' ? 0 : 1)
                assert.deepEqual(await f.authority(f.observer, 1),
                  deleteTarget === 'organization' && outcome === 'commit' ? undefined : siblingBefore)
                assert.deepEqual(await f.authority(f.observer, 2), outsideBefore)
                if (deleteTarget === 'organization') {
                  assert.deepEqual(await readOrganization(f.observer), outcome === 'commit'
                    ? { organization: [], tenants: [], snapshots: [] } : organizationBefore)
                }
              } finally {
                // Release the deliberately held source before waiting for the
                // competing statement; its transaction must end before cleanup.
                await f.writer.query('ROLLBACK')
                if (deletion) await deletion
                await deleter.query('ROLLBACK')
                await deleter.end()
              }
            })
          }
        }
      }
    })
}

const snapshotRaceVariants = [
  { name: 'insert', resource: 'AUTH_REGISTRATIONS', upsert: false, existing: false },
  { name: 'fresh upsert', resource: 'RISKY_USERS', upsert: true, existing: false },
  { name: 'conflicting upsert', resource: 'AUTH_REGISTRATIONS', upsert: true, existing: true },
] as const

// These are source-statement schedules. They do not inject locks/triggers or
// claim to exercise the complete collector's advisory/evidence transaction.
async function snapshotParentRaceFixture(
  context: import('node:test').TestContext,
  variant: typeof snapshotRaceVariants[number],
  deleteTarget: 'tenant' | 'organization',
) {
  const f = await syncStateAuthorityFixture(context)
  const scope = f.scopes[0], sourceId = randomUUID(), auditId = randomUUID()
  await f.insert(f.writer, 0)
  await f.writer.query(`INSERT INTO directory_audit_logs
    (id, organization_id, customer_tenant_id, microsoft_audit_id,
     event_date_time, activity_display_name, raw, expires_at)
    VALUES ($1, $2, $3, $4, now(), 'snapshot race', '{}'::jsonb, now() + interval '1 day')`,
  [auditId, scope.organizationId, scope.tenantId, `haw70-snapshot-race-${auditId}`])
  if (variant.existing) await insertHealthInputSnapshot(f, 0, variant.resource, sourceId)
  await f.tag(0)
  const read = async (client: pg.Client) => ({
    organization: (await client.query('SELECT id FROM organizations WHERE id = $1', [scope.organizationId])).rows,
    tenants: (await client.query('SELECT id FROM customer_tenants WHERE organization_id = $1 ORDER BY id', [scope.organizationId])).rows,
    source: (await client.query(`SELECT id, resource_type, payload, observed_at FROM tenant_entra_snapshots
      WHERE customer_tenant_id = $1 AND resource_type = $2::"SyncResourceType"`, [scope.tenantId, variant.resource])).rows,
    sync: (await client.query('SELECT id, status FROM sync_states WHERE customer_tenant_id = $1 ORDER BY id', [scope.tenantId])).rows,
    audit: (await client.query('SELECT id, activity_display_name FROM directory_audit_logs WHERE customer_tenant_id = $1 ORDER BY id', [scope.tenantId])).rows,
    histories: (await client.query(`SELECT id, customer_tenant_id FROM tenant_health_snapshots
      WHERE organization_id = $1 ORDER BY id`, [scope.organizationId])).rows,
    authorities: await Promise.all(f.scopes.map((_, index) => f.authority(client, index))),
  })
  const before = await read(f.observer)
  assert.equal(before.source.length, variant.existing ? 1 : 0)
  assert.equal(before.organization.length, 1)
  assert.equal(before.tenants.length, 2)
  assert.equal(before.sync.length, 1)
  assert.equal(before.audit.length, 1)
  assert.ok(before.histories.some(row => row.customer_tenant_id === f.scopes[1].tenantId))
  const write = () => f.writer.query(`INSERT INTO tenant_entra_snapshots
    (id, organization_id, customer_tenant_id, resource_type, payload, observed_at, updated_at)
    VALUES ($1, $2, $3, $4::"SyncResourceType", '[{"witness":"candidate"}]'::jsonb, '2026-11-16T03:45:00Z', now())
    ${variant.upsert ? `ON CONFLICT (customer_tenant_id, resource_type)
      DO UPDATE SET payload = EXCLUDED.payload, observed_at = EXCLUDED.observed_at` : ''}`,
  [variant.existing ? randomUUID() : sourceId, scope.organizationId, scope.tenantId, variant.resource])
  const deleteParent = (client: pg.Client) => deleteTarget === 'organization'
    ? client.query('DELETE FROM organizations WHERE id = $1', [scope.organizationId])
    : client.query('DELETE FROM customer_tenants WHERE id = $1', [scope.tenantId])
  const assertWritten = (state: Awaited<ReturnType<typeof read>>) => {
    assert.deepEqual(state.source, [{ id: sourceId, resource_type: variant.resource,
      payload: [{ witness: 'candidate' }], observed_at: new Date('2026-11-16T03:45:00Z') }])
    assert.deepEqual(state.authorities, [f.invalidated(before.authorities[0]), ...before.authorities.slice(1)])
    assert.deepEqual({ ...state, source: before.source, authorities: before.authorities }, before)
  }
  const assertDeleted = (state: Awaited<ReturnType<typeof read>>, prior: Awaited<ReturnType<typeof read>>) => {
    const authority = state.authorities[0]
    if (deleteTarget === 'organization') assert.equal(authority, undefined)
    else {
      // EXACTLY one past the effective revision that was visible before the
      // deletion, whether or not an append was pending: the tombstone advances
      // the row by one plus the appends it discards, so both schedules land on
      // the same rule and neither can pass by discarding a count.
      assert.equal(BigInt(authority.source_revision),
        BigInt(prior.authorities[0].source_revision) + 1n)
      assert.deepEqual({ ...authority, source_revision: prior.authorities[0].source_revision },
        { ...prior.authorities[0], live: false, current_snapshot_id: null, current_observation_sequence: '0' })
    }
    assert.deepEqual(state, { ...prior,
      organization: deleteTarget === 'organization' ? [] : prior.organization,
      tenants: deleteTarget === 'organization' ? [] : prior.tenants.filter(row => row.id !== scope.tenantId),
      source: [], sync: [], audit: [],
      histories: deleteTarget === 'organization' ? [] : prior.histories.filter(row => row.customer_tenant_id !== scope.tenantId),
      authorities: [authority, deleteTarget === 'organization' ? undefined : prior.authorities[1], prior.authorities[2]],
    })
  }
  return { ...f, before, read, write, deleteParent, assertWritten, assertDeleted }
}

async function snapshotRacePids(writer: pg.Client, observer: pg.Client, deleter: pg.Client) {
  const pids = await Promise.all([writer, observer, deleter].map(async client =>
    (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid))
  assert.equal(new Set(pids).size, 3)
  return { writerPid: pids[0], deleterPid: pids[2] }
}

async function assertSnapshotRaceBlocks(observer: pg.Client, holderPid: number, blockedPid: number) {
  const deadline = Date.now() + 4_000
  while (Date.now() < deadline) {
    const blocked = (await observer.query<{ blocked: boolean }>(
      'SELECT $1::int = ANY(pg_blocking_pids($2::int)) AS blocked', [holderPid, blockedPid])).rows[0].blocked
    if (blocked) return
    await delay(25)
  }
  assert.fail('The competing statement must actually block on the other session, not merely run later')
}

function captureSnapshotRaceQuery(query: Promise<pg.QueryResult>): Promise<{ result?: pg.QueryResult; error?: unknown }> {
  return query.then(result => ({ result }), error => ({ error }))
}

async function licenseCollectorAuthorityWitness(
  context: import('node:test').TestContext, owned: boolean, auditReceipt = false,
) {
  // This fixture checks the exact registered hosted port before constructing
  // either pg client. The shared guard additionally verifies workflow/job,
  // host, database and role for 5432; local 55432 is refused here.
  const f = await syncStateAuthorityFixture(context)
  let beforeFinal: ((transaction: any) => Promise<void>) | undefined
  let afterReceipt: { revision: bigint; observe: (transaction: any, count: number) => Promise<void> } | undefined
  let visitOwner: TenantVisitLeaseOwner | undefined
  const prisma = new PrismaService()
  try {
    const scope = f.scopes[0], sibling = f.scopes[1]
    if (auditReceipt) assert.equal(owned, true, 'An audit receipt requires the actual visit owner')
    visitOwner = owned ? (await tryAcquireTenantVisitLease(prisma, {
      organizationId: scope.organizationId, customerTenantId: scope.tenantId,
    }, TENANT_VISIT_DURATION_MS)) ?? undefined : undefined
    if (owned) assert.ok(visitOwner, 'The actual owner admission must acquire this isolated fixture')
    const [skuA, skuB, skuC, skuD, servicePlanId] = Array.from({ length: 5 }, () => randomUUID())
    const plan = { servicePlanId, servicePlanName: 'AAD_PREMIUM_P2', provisioningStatus: 'Success' }
    const oldA = { skuId: skuA, skuPartNumber: 'HAW70_OLD', consumedUnits: 1,
      prepaidUnits: { enabled: 2 }, capabilityStatus: 'Enabled', servicePlans: [plan] }
    const oldB = { ...oldA, skuId: skuB, skuPartNumber: 'HAW70_REMOVED' }
    const newA = { ...oldA, skuPartNumber: 'HAW70_CHANGED', prepaidUnits: { enabled: 3 } }
    const newC = { ...oldA, skuId: skuC, skuPartNumber: 'HAW70_NEW' }
    const newD = { ...oldA, skuId: skuD, skuPartNumber: 'HAW70_RETRY' }
    const initialRows = validatedLicenseRows([oldA, oldB])
    const responseOne = [newA, newC]
    const responseTwo = [oldA, newD]
    const evidenceBuilder = new ChangeEvidenceService(prisma)
    type Query = (sql: string, values: string[]) => Promise<any[]>
    const observerQuery: Query = async (sql, values) => (await f.observer.query(sql, values)).rows
    const receiptColumns = `organization_id::text, customer_tenant_id::text, resource_type::text,
      requested_revision::text, completed_revision::text,
      (last_completed_at AT TIME ZONE 'UTC')::text AS last_completed_at,
      (created_at AT TIME ZONE 'UTC')::text AS created_at,
      (updated_at AT TIME ZONE 'UTC')::text AS updated_at`
    const read = async (query: Query, tenantId: string) => {
      const values = [scope.organizationId, tenantId]
      const inventory = await query(`SELECT microsoft_sku_id::text AS sku, sku_part_number AS part,
        consumed_units, enabled_units, warning_units, suspended_units, locked_out_units,
        capability_status, service_plans::text AS service_plans, last_seen_at::text AS last_seen_at
        FROM tenant_licenses WHERE organization_id = $1::uuid AND customer_tenant_id = $2::uuid
        ORDER BY microsoft_sku_id`, values)
      const snapshot = await query(`SELECT id::text, payload::text, observed_at::text AS observed_at
        FROM tenant_entra_snapshots WHERE organization_id = $1::uuid AND customer_tenant_id = $2::uuid
        AND resource_type = 'LICENSES'`, values)
      const events = await query(`SELECT source_event_id, changed_fields::text AS changed_fields, target_id
        FROM change_evidence_events WHERE organization_id = $1::uuid AND customer_tenant_id = $2::uuid
        AND source = 'SNAPSHOT_DIFFERENCE' AND target_type = 'LICENSES' ORDER BY source_event_id`, values)
      const state = await query(`SELECT status::text, last_attempt_at::text AS last_attempt_at,
        last_successful_at::text AS last_successful_at FROM sync_states
        WHERE organization_id = $1::uuid AND customer_tenant_id = $2::uuid
        AND resource_type = 'LICENSES'`, values)
      // THE RAW ROW, which after 20261130190300 no participating source writer
      // touches at all.
      const authority = await query(`SELECT incarnation::text, source_revision::text,
        current_snapshot_id::text, current_observation_sequence::text, live
        FROM tenant_health_source_authorities WHERE organization_id = $1::uuid
        AND customer_tenant_id = $2::uuid`, values)
      // THE EFFECTIVE STATE a reader serves from, and the PER-OPERATION LEDGER
      // that explains the difference. The ledger is what makes "the collector
      // advanced the authority" a checkable statement about WHICH source
      // statements appended, rather than a bare count that silently absorbs a
      // newly participating writer.
      const effective = await query(`SELECT incarnation::text, source_revision::text,
        committed_source_revision::text, pending_invalidations::text,
        current_snapshot_id::text, current_observation_sequence::text, live
        FROM tenant_health_source_authority_state WHERE organization_id = $1::uuid
        AND customer_tenant_id = $2::uuid`, values)
      const ledger = await query(`SELECT source_table, count(*)::text AS appended
        FROM tenant_health_source_invalidations WHERE organization_id = $1::uuid
        AND customer_tenant_id = $2::uuid GROUP BY source_table ORDER BY source_table`, values)
      const receipt = auditReceipt ? await query(`SELECT ${receiptColumns}
        FROM tenant_audit_reconciliation_work WHERE organization_id = $1::uuid
        AND customer_tenant_id = $2::uuid AND resource_type = 'LICENSES'`, values) : []
      assert.equal(snapshot.length, 1)
      assert.equal(authority.length, 1)
      assert.equal(effective.length, 1)
      // The fold is the row plus what is pending, by construction, and every
      // append names a registered input relation.
      assert.equal(BigInt(effective[0].source_revision),
        BigInt(effective[0].committed_source_revision) + BigInt(effective[0].pending_invalidations))
      assert.equal(effective[0].committed_source_revision, authority[0].source_revision,
        'the fold reports the row it is folding')
      for (const row of ledger) {
        assert.ok(HAW70_REGISTERED_INPUT_RELATIONS.includes(row.source_table),
          `unregistered append source: ${row.source_table}`)
      }
      return { inventory, snapshot, events, state, authority, effective, ledger, receipt }
    }
    const readObserver = (tenantId = scope.tenantId) => read(observerQuery, tenantId)
    /**
     * The stored baseline row, with its observation compared to a timestamp
     * IN SQL.
     *
     * `observed_at` is `timestamptz(6)`, and a JavaScript `Date` carries
     * milliseconds, so a comparison performed in JavaScript silently truncates
     * the stored value before testing it. The database compares the two at the
     * column's own precision instead, so an exact match really is exact and a
     * stored value that carried sub-millisecond detail would be reported rather
     * than rounded into agreement.
     */
    const storedObservation = async (query: Query, expected: Date) => (await query(
      `SELECT snapshot.id::text AS id,
        (snapshot.observed_at AT TIME ZONE 'UTC')::text AS observed_at,
        snapshot.observed_at IS NOT DISTINCT FROM $3::timestamptz AS matches_request
        FROM tenant_entra_snapshots snapshot
        WHERE snapshot.organization_id = $1::uuid AND snapshot.customer_tenant_id = $2::uuid
          AND snapshot.resource_type = 'LICENSES'`,
      [scope.organizationId, scope.tenantId, expected.toISOString()]))[0]
    const businessRows = (inventory: any[]) => inventory.map(row => ({
      skuId: row.sku, skuPartNumber: row.part, consumedUnits: row.consumed_units,
      capabilityStatus: row.capability_status,
      prepaidUnits: { enabled: row.enabled_units, warning: row.warning_units,
        suspended: row.suspended_units, lockedOut: row.locked_out_units },
      servicePlans: row.service_plans === null ? null : JSON.parse(row.service_plans),
    })).sort((left, right) => left.skuId.localeCompare(right.skuId))
    let inventoryTransactionError: unknown
    // The KINDS of baseline operation a committed collection completed, so the
    // scenario's own expectation can be checked against what actually ran.
    let observedBaselineOperations: ('upsert' | 'observation')[] | undefined
    // The KINDS of scoped baseline operation a collection ENTERED, recorded
    // before the pre-final observer runs so that a precommit abort -- which
    // throws before the operation itself executes -- still names the branch the
    // real collector chose. An empty list therefore means no scoped baseline
    // operation was performed at all, which is a different failure from
    // performing the wrong one.
    let attemptedBaselineOperations: ('upsert' | 'observation')[] = []
    // The snapshot row this scenario read before the collection, so the
    // observation path can be pinned to that exact row rather than to any id.
    let expectedSnapshotRowId: string | undefined
    // The timestamp THIS collection issued for its scoped baseline operation,
    // taken from the actual request rather than read off a wall clock.
    //
    // `saveSnapshot` takes one plain `new Date()` at entry. That promises
    // neither a monotonic reading nor a distinct millisecond per call, so
    // "later than it was" is not a contract this suite may assert; "exactly
    // what the operation asked for" is. Recorded before the pre-final observer
    // runs, so an aborting scenario also names the timestamp it would have
    // written.
    let requestedObservedAt: Date | undefined
    /** Clear every per-scenario recorder, so nothing a previous scenario left
     *  behind can satisfy this one's oracles. */
    const resetScenarioRecorders = () => {
      attemptedBaselineOperations = []
      observedBaselineOperations = undefined
      requestedObservedAt = undefined
    }
    const serviceDb = new Proxy(prisma, {
      get(target, property) {
        if (property === '$transaction') return (work: (transaction: any) => Promise<unknown>, options?: unknown) => {
          assert.equal(typeof work, 'function', 'Collector witness requires callback-form transactions')
          // PER OUTER `$transaction` CALL, not per collection. `syncLicenses`
          // opens its two sync-state transitions through this same proxy and the
          // terminal one commits AFTER the snapshot transaction, so a committed
          // outcome recorded unconditionally at the end of every transaction
          // would be overwritten by that later, empty one.
          const baselineOperations: ('upsert' | 'observation')[] = []
          return target.$transaction(async transaction => {
            let baselineWrites = 0
            let receiptCalls = 0
            // THE REAL `saveSnapshot` HAS TWO LEGITIMATE BASELINE OPERATIONS,
            // and this fixture used to observe only one of them.
            //
            // `tenant-sync.service.ts` writes the full snapshot through `upsert`
            // when the document is absent, changed or undecidable, and records
            // an identical document through an exact-row `updateMany` that
            // carries ONLY `observedAt` -- released behaviour that avoids
            // retransmitting the payload. An empty array takes that second
            // path, so `unchanged empty` never reached the pre-final observer
            // and never incremented the baseline counter: the registered run
            // measured zero boundary hits in 313 and 314, and in 315 the
            // receipt wrapper's own "baseline before receipt" guard rejected
            // zero before the receipt delegate ran, which the service then
            // translated into a BadGateway.
            //
            // So both operations are modelled, each only for the exact LICENSES
            // row of the intended scope, and the KIND of each completed
            // operation is recorded -- so a wrong branch, a double write, a
            // wrong scope or a skipped baseline cannot satisfy the boundary by
            // accident. Zero licence appends is NOT used as a synonym for the
            // observation branch: numeric SKU documents fall back
            // conservatively to the full write, so each scenario names its own
            // expected operation.
            return work(new Proxy(transaction, {
              get(client, field) {
                if (field === 'tenantEntraSnapshot') return new Proxy(client.tenantEntraSnapshot, {
                  get(delegate, operation) {
                    if (operation === 'upsert') return async (args: any) => {
                      // Only the exact LICENSES row of the intended scope is
                      // this fixture's baseline, for the full write exactly as
                      // for the observation.
                      const mine = args.where?.customerTenantId_resourceType?.resourceType === 'LICENSES'
                        && args.where?.customerTenantId_resourceType?.customerTenantId === scope.tenantId
                      if (mine) {
                        // The full write is the branch that CARRIES the
                        // document, on its insert and its update side alike --
                        // which is what distinguishes it from the observation,
                        // checked here rather than inferred from a counter.
                        assert.equal('payload' in args.create, true,
                          'the full write creates the document it stores')
                        assert.equal('payload' in args.update, true,
                          'the full write re-sends the document it stores')
                        assert.ok(args.update.observedAt instanceof Date)
                        assert.equal(args.create.organizationId, scope.organizationId)
                        assert.equal(args.create.customerTenantId, scope.tenantId)
                        // One issued instant, named on both sides of the
                        // full write.
                        assert.ok(args.create.observedAt instanceof Date)
                        assert.equal(args.create.observedAt.getTime(), args.update.observedAt.getTime(),
                          'the full write names one issued observation on its create and update side')
                        requestedObservedAt = args.update.observedAt
                        attemptedBaselineOperations.push('upsert')
                        if (beforeFinal) await beforeFinal(client)
                      }
                      const result = await delegate.upsert(args)
                      if (mine) {
                        baselineWrites++
                        baselineOperations.push('upsert')
                      }
                      return result
                    }
                    if (operation === 'updateMany') return async (args: any) => {
                      // Only the exact LICENSES row of the intended scope is
                      // treated as this fixture's baseline observation.
                      const mine = args.where?.resourceType === 'LICENSES'
                        && args.where?.organizationId === scope.organizationId
                        && args.where?.customerTenantId === scope.tenantId
                      if (mine) {
                        // The exact filter, and data that carries the
                        // observation and nothing else: no payload in either.
                        // Checked BEFORE the observer runs, so an aborting
                        // scenario still pins the request it would have issued.
                        assert.deepEqual(Object.keys(args.where).sort(),
                          ['customerTenantId', 'id', 'organizationId', 'resourceType'],
                          'the observation must be scoped to the exact row it read')
                        assert.equal(args.where.id, expectedSnapshotRowId,
                          'the observation must target exactly the row this fixture read')
                        assert.deepEqual(Object.keys(args.data), ['observedAt'],
                          'the observation carries only observedAt')
                        assert.ok(args.data.observedAt instanceof Date)
                        assert.equal('payload' in args.data, false)
                        assert.equal('payload' in args.where, false)
                        requestedObservedAt = args.data.observedAt
                        attemptedBaselineOperations.push('observation')
                        if (beforeFinal) await beforeFinal(client)
                      }
                      const result = await delegate.updateMany(args)
                      if (mine) {
                        assert.equal(result.count, 1,
                          'the observation must match exactly the one row it read')
                        baselineWrites++
                        baselineOperations.push('observation')
                      }
                      return result
                    }
                    const value = Reflect.get(delegate, operation, delegate)
                    return typeof value === 'function' ? value.bind(delegate) : value
                  },
                })
                if (field === 'tenantAuditReconciliationWork' && afterReceipt) {
                  const hook = afterReceipt
                  return new Proxy(client.tenantAuditReconciliationWork, {
                    get(delegate, operation) {
                      if (operation === 'updateMany') return async (args: any) => {
                        assert.deepEqual(args.where, {
                          organizationId: scope.organizationId, customerTenantId: scope.tenantId,
                          resourceType: 'LICENSES', requestedRevision: hook.revision,
                          completedRevision: { lt: hook.revision },
                        }, 'The actual receipt delegate must match the exact fixture request')
                        assert.equal(args.data.completedRevision, hook.revision)
                        assert.equal(baselineWrites, 1,
                          'exactly one real baseline operation -- full write or observation -- '
                          + 'must finish before the receipt')
                        assert.equal(baselineOperations.length, 1,
                          `one completed baseline operation, saw ${baselineOperations.join(',')}`)
                        assert.equal(++receiptCalls, 1, 'Only one actual receipt update is expected')
                        const result = await delegate.updateMany(args)
                        await hook.observe(client, result.count)
                        return result
                      }
                      const value = Reflect.get(delegate, operation, delegate)
                      return typeof value === 'function' ? value.bind(delegate) : value
                    },
                  })
                }
                const value = Reflect.get(client, field, client)
                return typeof value === 'function' ? value.bind(client) : value
              },
            })).then(result => {
              if (baselineOperations.length > 0) observedBaselineOperations = [...baselineOperations]
              return result
            })
          }, options as any).catch(error => {
            inventoryTransactionError = error
            if (baselineOperations.length > 0) observedBaselineOperations = undefined
            throw error
          })
        }
        const value = Reflect.get(target, property, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    }) as PrismaService
    let resolved = 0
    let payload: unknown[] = []
    const service = new TenantSyncService(serviceDb, {} as any, {} as any,
      { resolveIncident: async () => { resolved++ }, publishIncident: async () => undefined } as any,
      evidenceBuilder, {} as any)
    ;(service as any).fetchGraphPage = async (url: string, token: string, label: string) => {
      assert.equal(url, 'https://graph.microsoft.com/v1.0/subscribedSkus')
      assert.equal(token, 'synthetic-token')
      assert.equal(label, 'license')
      return new Response(JSON.stringify({ value: payload }), { status: 200 })
    }
    // RECORDING, not silent. The service translates a precommit failure into a
    // user-facing BadGatewayException, so a witness assertion that throws
    // INSIDE the collector's own boundary hook reaches this test as that
    // message with its cause gone. The registered run showed three such
    // failures whose real reason was unreadable. Levels are recorded and
    // surfaced on rejection; anything that looks like a URL is redacted before
    // it is printed, so a datasource string cannot escape through a diagnostic.
    const logged: string[] = []
    const redact = (value: unknown) => String(value instanceof Error ? value.stack ?? value.message : value)
      .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s'"]*/gi, '<redacted-url>')
    const recordLog = (level: string) => (...args: unknown[]) => {
      logged.push(`${level}: ${args.map(redact).join(' ')}`.slice(0, 600))
    }
    ;(service as any).logger = {
      log: recordLog('log'), warn: recordLog('warn'), error: recordLog('error'),
      debug: recordLog('debug'), verbose: recordLog('verbose'),
    }
    await f.writer.query('BEGIN')
    for (const tenantId of [scope.tenantId, sibling.tenantId]) {
      for (const row of initialRows) await f.writer.query(`INSERT INTO tenant_licenses
        (id, organization_id, customer_tenant_id, microsoft_sku_id, sku_part_number,
         consumed_units, enabled_units, capability_status, service_plans, updated_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, now())`,
      [randomUUID(), scope.organizationId, tenantId, row.skuId, row.skuPartNumber,
        row.consumedUnits, row.prepaidUnits.enabled, row.capabilityStatus,
        JSON.stringify(row.servicePlans)])
      await f.writer.query(`INSERT INTO tenant_entra_snapshots
        (id, organization_id, customer_tenant_id, resource_type, payload, observed_at, updated_at)
        VALUES ($1, $2, $3, 'LICENSES', $4::jsonb, '2026-11-01T00:00:00Z', now())`,
      [randomUUID(), scope.organizationId, tenantId, JSON.stringify(initialRows)])
    }
    await f.writer.query(`INSERT INTO sync_states
      (id, organization_id, customer_tenant_id, resource_type, status,
       last_attempt_at, last_successful_at, updated_at)
      VALUES ($1, $2, $3, 'LICENSES', 'SUCCEEDED', '2026-11-01T00:00:00Z',
        '2026-11-01T00:00:00Z', now())`, [randomUUID(), scope.organizationId, scope.tenantId])
    await f.writer.query('COMMIT')
    if (auditReceipt) {
      for (const item of [
        ...f.scopes.map(item => ({ ...item, resource: 'LICENSES' })),
        { ...scope, resource: 'DOMAINS' },
      ]) await f.writer.query(`INSERT INTO tenant_audit_reconciliation_work
        (organization_id, customer_tenant_id, resource_type, requested_revision, completed_revision)
        VALUES ($1, $2, $3::"SyncResourceType", $4::bigint, 0)`,
      [item.organizationId, item.tenantId, item.resource,
        item.organizationId === scope.organizationId && item.tenantId === scope.tenantId && item.resource === 'LICENSES'
          ? '2' : '6']) // Controls match the final missing-row request's numeric revision.
    }
    const readControlReceipts = async () => auditReceipt ? (await f.observer.query(`SELECT ${receiptColumns}
      FROM tenant_audit_reconciliation_work WHERE organization_id = ANY($1::uuid[])
      AND NOT (organization_id = $2::uuid AND customer_tenant_id = $3::uuid AND resource_type = 'LICENSES')
      ORDER BY organization_id, customer_tenant_id, resource_type`,
    [f.scopes.map(item => item.organizationId), scope.organizationId, scope.tenantId])).rows : []
    const controlReceiptsBefore = await readControlReceipts()
    if (auditReceipt) assert.equal(controlReceiptsBefore.length, 3)
    await f.tag(0)
    const siblingBefore = await readObserver(sibling.tenantId)
    const outsideAuthorityBefore = await f.authority(f.observer, 2)
    assert.equal((await readObserver()).authority[0].current_snapshot_id === null, false)
    const observerPid = (await f.observer.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid
    const probePid = (await f.writer.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid
    const lockProbes = [
      { sql: 'SELECT id FROM organizations WHERE id = $1::uuid FOR UPDATE NOWAIT', values: [scope.organizationId] },
      // SHARE conflicts with the owner's NO KEY UPDATE, but not ordinary FK KEY SHARE.
      { sql: 'SELECT id FROM customer_tenants WHERE id = $1::uuid AND organization_id = $2::uuid FOR SHARE NOWAIT',
        values: [scope.tenantId, scope.organizationId] },
      { sql: 'SELECT generation FROM tenant_sync_visit_leases WHERE customer_tenant_id = $1::uuid AND organization_id = $2::uuid FOR NO KEY UPDATE NOWAIT',
        values: [scope.tenantId, scope.organizationId] },
    ]
    const probeOwnerLocks = async (held: boolean, includeReceipt = false) => {
      if (!owned) return
      const probes = includeReceipt ? [...lockProbes, {
        sql: `SELECT requested_revision FROM tenant_audit_reconciliation_work
          WHERE organization_id = $1::uuid AND customer_tenant_id = $2::uuid
          AND resource_type = 'LICENSES' FOR NO KEY UPDATE NOWAIT`,
        values: [scope.organizationId, scope.tenantId],
      }] : lockProbes
      await f.writer.query('BEGIN')
      try {
        for (const probe of probes) {
          await f.writer.query('SAVEPOINT owner_lock_probe')
          try {
            if (held) await assert.rejects(f.writer.query(probe.sql, probe.values), sqlState('55P03'))
            else assert.equal((await f.writer.query(probe.sql, probe.values)).rowCount, 1,
              'A free-lock control must find the exact fixture row, not pass on an empty scope')
          } finally {
            await f.writer.query('ROLLBACK TO SAVEPOINT owner_lock_probe')
            await f.writer.query('RELEASE SAVEPOINT owner_lock_probe')
          }
        }
      } finally { await f.writer.query('ROLLBACK') }
    }
    await probeOwnerLocks(false, auditReceipt)

    /**
     * `expectedLicenseAppends` is this SCENARIO'S OWN count of participating
     * licence statements, not a constant.
     *
     * `tenant-sync.service.ts` upserts each returned SKU and then deletes the
     * removed ones in one scoped statement, and 20261130190200 registers the
     * licence scope plus `enabled_units` and `service_plans`. So the count
     * follows from what the response actually changes:
     *
     *  - an upsert that INSERTS a SKU appends once;
     *  - an upsert whose registered columns are identical appends nothing,
     *    because the invalidator compares the registered projection;
     *  - the removal delete appends once when it removes any row, and nothing
     *    when it removes none, however many rows it takes with it, because one
     *    statement in one tenant scope is one append.
     *
     * Hence three for a two-SKU response with one removal, two for two fresh
     * inserts over an empty inventory, one for emptying a non-empty inventory,
     * and zero for replaying an identical response or emptying an already
     * empty one. The committed count is the same EXCEPT under an injected
     * abort, where the collector's own statements roll back and only the
     * sync-state transitions survive.
     */
    /**
     * `expectedBaselineOperation` is WHICH of `saveSnapshot`'s two real
     * completion operations this scenario performs.
     *
     * Every collection that reaches the boundary performs exactly one scoped
     * write, but not always the same one. Where the stored document is absent,
     * changed or undecidable the collector upserts the row, payload and
     * `observed_at` together. Where `identicalSnapshotDocument` PROVES the
     * document unchanged it keeps the released no-op optimisation and issues an
     * exact-row, `observed_at`-only `updateMany` instead: one row, no payload,
     * in either the data or the filter. So the boundary is reached exactly once
     * either way and `boundaryHits` is invariably one -- the earlier zero was
     * this fixture observing only the first operation, not the collector
     * skipping the boundary.
     *
     * WHICH branch is not derivable from the licence count. A zero licence
     * delta does not imply an identical document -- `current request after
     * stale selection` replays a document the invalidator's registered
     * projection finds unchanged, so it appends nothing, yet it still takes the
     * full write because `identicalSnapshotDocument` answers false for any
     * document containing a number anywhere, and every licence row carries
     * unit counts. Only the EMPTY document is decidably identical here. Hence
     * `observation` for the two empty replays and `upsert` everywhere else,
     * each scenario naming its own branch rather than inheriting one.
     */
    const run = async (name: string, graphRows: unknown[], expectedNewEvents: number,
      expectedLicenseAppends: number, expectedBaselineOperation: 'upsert' | 'observation',
      abort = false, audit?: { revision: bigint; count: 0 | 1 }) => {
      assert.equal(Boolean(audit), auditReceipt)
      // Nothing a previous scenario recorded may satisfy this one's oracle.
      resetScenarioRecorders()
      const before = await readObserver()
      assert.equal(before.snapshot.length, 1, `${name}: the fixture holds exactly one baseline row`)
      expectedSnapshotRowId = before.snapshot[0].id
      const normalized = validatedLicenseRows(graphRows)
      const expected = evidenceBuilder.buildSnapshotDifferenceEvidence({
        tenant: { id: scope.tenantId, organizationId: scope.organizationId },
        resourceType: 'LICENSES', previousPayload: JSON.parse(before.snapshot[0].payload),
        currentPayload: normalized, observedAt: new Date(),
        baselineObservedAt: new Date(before.snapshot[0].observed_at),
        expiresAt: new Date('2030-01-01T00:00:00Z'),
      })
      assert.equal(expected.length, expectedNewEvents, `${name}: the real builder must produce the intended evidence`)
      const expectedEventIds = [...before.events.map((row: any) => row.source_event_id),
        ...expected.map(row => row.sourceEventId)].sort()
      const resolvedBefore = resolved
      const injectedError = new Error('HAW70_KNOWN_PRECOMMIT_LICENSE_ABORT')
      inventoryTransactionError = undefined
      let boundaryHits = 0
      let injected = false
      let receiptAtBoundary: any[] | undefined
      payload = graphRows
      const inspectBoundary = async (transaction: any, count?: number) => {
        boundaryHits++
        if (audit) assert.equal(count, audit.count, `${name}: count must come from the real receipt update`)
        const transactionPid = (await transaction.$queryRawUnsafe('SELECT pg_backend_pid() AS pid'))[0].pid
        assert.notEqual(transactionPid, observerPid, 'The held writer and observer must be separate sessions')
        if (owned) {
          assert.equal(new Set([transactionPid, observerPid, probePid]).size, 3,
            'The real materialization, observer and lock probes require three distinct sessions')
          await probeOwnerLocks(true, audit?.count === 1)
        }
        const inside = await read((sql, values) => transaction.$queryRawUnsafe(sql, ...values), scope.tenantId)
        const outside = await readObserver()
        assert.deepEqual(outside.inventory, before.inventory, `${name}: uncommitted SKU changes are hidden`)
        assert.deepEqual(outside.snapshot, before.snapshot, `${name}: old baseline remains visible`)
        assert.deepEqual(outside.events, before.events, `${name}: uncommitted evidence is hidden`)
        assert.deepEqual(outside.receipt, before.receipt, `${name}: uncommitted receipt is hidden`)
        assert.equal(outside.state[0].status, 'RUNNING')
        assert.equal(outside.state[0].last_successful_at, before.state[0].last_successful_at)
        // THE RUNNING TRANSITION IS ITS OWN COMMITTED SOURCE CHANGE, and after
        // 20261130190300 it APPENDS rather than updating the authority row. So
        // the effective revision advances by exactly one while the row does not
        // move at all. The previous form asserted the advance on the RAW row,
        // which an appending writer never touches.
        assert.equal(BigInt(outside.effective[0].source_revision),
          BigInt(before.effective[0].source_revision) + 1n,
          `${name}: RUNNING changed the effective authority separately`)
        assert.equal(outside.authority[0].source_revision, before.authority[0].source_revision,
          `${name}: and it did so without taking the authority row`)
        assert.deepEqual(ledgerDelta(before.ledger, outside.ledger),
          [{ source_table: 'sync_states', appended: '1' }],
          `${name}: exactly one committed append since this step began, from the `
            + 'sync-state RUNNING transition')
        assert.equal(outside.effective[0].current_snapshot_id, null)
        // THE RAW ROW IS IDENTICAL INSIDE AND OUTSIDE the open collector
        // transaction, which is the actual claim the old "no installed license
        // invalidator" message was reaching for: there IS one now, installed by
        // 20261130190200, and it appends. Everything the collector has written
        // so far therefore shows up as ITS OWN pending appends and nowhere else.
        assert.deepEqual(inside.authority, outside.authority,
          `${name}: no participating source writer moves the authority row`)
        assert.equal(inside.effective[0].committed_source_revision,
          outside.effective[0].committed_source_revision, `${name}: nor the committed revision`)
        // THE TRANSACTION-LOCAL DELTA, exactly. The open collector has already
        // written its licence statements at this boundary, so its own view
        // CANNOT equal the observer's: it sees its uncommitted appends and the
        // observer does not. The difference is named rather than bounded -- a
        // `>=` here would pass for any number of extra appends, including ones
        // from a writer that should not have participated at all.
        const insideDelta = ledgerDelta(outside.ledger, inside.ledger)
        assert.deepEqual(insideDelta, expectedLicenseAppends === 0 ? []
          : [{ source_table: 'tenant_licenses', appended: String(expectedLicenseAppends) }],
        `${name}: exactly this scenario's ${expectedLicenseAppends} participating licence `
          + 'statements, and nothing else, are visible inside its transaction')
        assert.equal(BigInt(inside.effective[0].source_revision),
          BigInt(outside.effective[0].source_revision) + ledgerTotal(insideDelta),
          `${name}: the effective revision inside the transaction advances by exactly those`)
        // THE LEDGER IS REPORTED, not yet pinned to an exact multiset. The
        // registered run is what establishes which statements of this collector
        // append and how many times each does; pinning a number here before
        // measuring it is how the superseded +1/+2/+3 expectations were written
        // in the first place.
        context.diagnostic(`${name}: committed append ledger `
          + `${JSON.stringify(outside.ledger)}; in-transaction ledger `
          + `${JSON.stringify(inside.ledger)}; effective outside `
          + `${outside.effective[0].source_revision} inside `
          + `${inside.effective[0].source_revision}`)
        if (audit) {
          assert.deepEqual(JSON.parse(inside.snapshot[0].payload), normalized,
            `${name}: the real baseline is already written at this later boundary`)
          // AND IT IS THE SAME ROW, HOLDING EXACTLY THE REQUESTED OBSERVATION.
          //
          // On the observation path the payload is unchanged by construction,
          // so what the operation wrote is visible only in `observed_at`. The
          // supported claim is NOT that the stored value is later than it was:
          // `saveSnapshot` reads a plain `new Date()` and guarantees the write,
          // not a monotonic or distinct millisecond, so a strictly increasing
          // oracle would make this a timing-dependent test of a contract the
          // writer does not offer.
          //
          // That the operation RAN is established without any clock, by the
          // entered and completed kind lists and by the real `count` of one on
          // the observation path. What it WROTE is established here: the row
          // this transaction read now holds exactly the timestamp this
          // collection issued, compared by the database at the column's own
          // precision.
          const requestedInside = requestedObservedAt
          assert.ok(requestedInside instanceof Date,
            `${name}: the scoped baseline operation must have issued a timestamp`)
          assert.equal(inside.snapshot[0].id, before.snapshot[0].id,
            `${name}: the baseline row is observed, never replaced`)
          const insideObservation = await storedObservation(
            (sql, values) => transaction.$queryRawUnsafe(sql, ...values), requestedInside)
          assert.equal(insideObservation.id, before.snapshot[0].id)
          assert.equal(insideObservation.matches_request, true,
            `${name}: the stored observation must be exactly the issued `
              + `${requestedInside.toISOString()}, and is ${insideObservation.observed_at}`)
          if (audit.count === 1) {
            assert.equal(inside.receipt.length, 1)
            assert.equal(inside.receipt[0].completed_revision, audit.revision.toString())
            for (const key of ['organization_id', 'customer_tenant_id', 'resource_type', 'requested_revision', 'created_at']) {
              assert.equal(inside.receipt[0][key], before.receipt[0][key], `${name}: ${key} is unchanged`)
            }
            const timestamp = await transaction.$queryRawUnsafe(`SELECT
              work.last_completed_at IS NOT DISTINCT FROM snapshot.observed_at AS exact_match
              FROM tenant_audit_reconciliation_work work JOIN tenant_entra_snapshots snapshot
                ON snapshot.organization_id = work.organization_id
                AND snapshot.customer_tenant_id = work.customer_tenant_id
                AND snapshot.resource_type = work.resource_type
              WHERE work.organization_id = $1::uuid AND work.customer_tenant_id = $2::uuid
                AND work.resource_type = 'LICENSES'`, scope.organizationId, scope.tenantId)
            assert.deepEqual(timestamp, [{ exact_match: true }], `${name}: compare stored timestamp precision in SQL`)
          } else {
            assert.deepEqual(inside.receipt, before.receipt, `${name}: zero-count acknowledgment changes no ledger field`)
          }
          receiptAtBoundary = inside.receipt
          assert.deepEqual(await readControlReceipts(), controlReceiptsBefore)
        } else {
          assert.deepEqual(inside.snapshot, before.snapshot,
            `${name}: held before either final baseline operation, so neither the stored `
              + 'document nor its observation has moved yet')
        }
        assert.deepEqual(inside.events.map((row: any) => row.source_event_id), expectedEventIds)
        assert.deepEqual(businessRows(inside.inventory),
          [...normalized].sort((left, right) => left.skuId.localeCompare(right.skuId)))
        assert.ok(inside.inventory.every((row: any) => Number.isFinite(new Date(row.last_seen_at).getTime())))
        assert.equal(resolved, resolvedBefore, `${name}: recovery cannot precede collection commit`)
        if (abort) { injected = true; throw injectedError }
      }
      if (audit) afterReceipt = { revision: audit.revision, observe: inspectBoundary }
      else beforeFinal = inspectBoundary
      const collect = () => (service as any).syncLicenses(
        { id: scope.tenantId, organizationId: scope.organizationId }, 'synthetic-token', visitOwner ?? undefined,
        ...(audit ? [audit.revision] : []))
      try {
        if (abort) {
          // THE ABORT PATH HAS TO SAY WHY IT REJECTED. `assert.rejects` with no
          // matcher accepts ANY rejection, so an unrelated failure before the
          // injected precommit boundary satisfied it and only showed up two
          // assertions later as `injected !== abort` with no reason attached --
          // which is what the registered run at f1b7899 reported for this
          // witness. The rejection is now captured and its cause chain carried
          // into the failure message, and the injected error must be the one
          // that caused it.
          const rejected = await collect().then(
            () => undefined, (error: unknown) => error)
          assert.notEqual(rejected, undefined, `${name}: the injected abort must reject`)
          const chain: string[] = []
          for (let current: unknown = rejected, depth = 0; current !== undefined
            && current !== null && depth < 4; depth += 1) {
            chain.push(redact(current))
            current = (current as { cause?: unknown }).cause
          }
          assert.equal(injected, true,
            `${name}: the rejection must come from the injected precommit boundary. `
              + `rejected=${safeJson(chain).slice(0, 700)} `
              + `transactionThrew=${redact(String(inventoryTransactionError
                && (inventoryTransactionError as Error).stack
                  ? (inventoryTransactionError as Error).stack : inventoryTransactionError)).slice(0, 700)} `
              + `logged=${safeJson(logged.slice(-6))}`)
        } else {
          try {
            await collect()
          } catch (error) {
            // The pre-wrapper cause, as far as it survives: the recorded logger
            // output and the error's own cause chain. Without this the only
            // visible reason is the user-facing refresh message.
            const causes: string[] = []
            for (let current: unknown = error, depth = 0; current !== undefined
              && current !== null && depth < 4; depth += 1) {
              causes.push(redact(current))
              current = (current as { cause?: unknown }).cause
            }
            // THE ORIGINAL THROW IS ALREADY IN HAND. This witness's own
            // transaction proxy records whatever the collector's work function
            // rejected with before the service translates it, so the cause does
            // not have to be inferred from a sanitized BadGateway message -- it
            // only had to be reported, which it now is.
            assert.fail(`${name}: the real collector refused. `
              + `causes=${safeJson(causes).slice(0, 700)} `
              + `transactionThrew=${redact(String(inventoryTransactionError
                && (inventoryTransactionError as Error).stack
                  ? (inventoryTransactionError as Error).stack : inventoryTransactionError)).slice(0, 900)} `
              + `logged=${safeJson(logged.slice(-8))}`)
          }
        }
      } finally { beforeFinal = undefined; afterReceipt = undefined }
      assert.equal(boundaryHits, 1,
        `${name}: the actual saveSnapshot reaches the precommit boundary exactly once, `
          + 'whichever of its two completion operations it performs')
      // THE BRANCH, NOT THE COUNT. An empty list rejects a skipped baseline or
      // one written outside the intended scope; two entries reject a double
      // write; a different kind rejects the wrong branch. An adjusted hit count
      // cannot tell any of those apart from a correct run.
      assert.deepEqual(attemptedBaselineOperations, [expectedBaselineOperation],
        `${name}: exactly one scoped baseline operation of the named kind was entered, saw `
          + `[${attemptedBaselineOperations.join(',')}]`)
      assert.deepEqual(observedBaselineOperations, abort ? undefined : [expectedBaselineOperation],
        `${name}: the completed baseline operation survives exactly when its transaction commits`)
      // Clock-free, and it holds on a rolled-back run too: the operation was
      // entered, so it issued a timestamp. An absent one would mean the
      // fixture recognised no scoped operation at all.
      const issuedObservation: Date | undefined = requestedObservedAt
      assert.ok(issuedObservation instanceof Date,
        `${name}: the scoped baseline operation issued a timestamp, whatever its outcome`)
      assert.equal(injected, abort, `${name}: only the intended precommit boundary caused failure`)
      assert.equal(inventoryTransactionError, abort ? injectedError : undefined,
        `${name}: Prisma must preserve the known precommit cause before the wrapper translates it`)
      await probeOwnerLocks(false, audit?.count === 1)
      const after = await readObserver()
      assert.deepEqual(await readObserver(sibling.tenantId), siblingBefore)
      assert.deepEqual(await f.authority(f.observer, 2), outsideAuthorityBefore)
      if (audit) {
        // EVERY scenario completes a baseline operation, so every receipt
        // scenario reaches the in-boundary capture. The branch that excused an
        // absent capture existed only because the observation path was
        // invisible to this fixture.
        assert.ok(receiptAtBoundary)
        assert.deepEqual(after.receipt, abort ? before.receipt : receiptAtBoundary,
          `${name}: receipt and source publication share the transaction outcome`)
        assert.deepEqual(await readControlReceipts(), controlReceiptsBefore)
      }
      // THE ROW DOES NOT MOVE; THE FOLD DOES, BY EXACTLY WHAT THE LEDGER NAMES.
      //
      // This asserted a +2 advance on the RAW authority row -- the sync-state
      // RUNNING and terminal transitions -- which an appending writer never
      // touches, so the registered run measured no advance at all. The sources
      // that participate now are named rather than counted: the two sync-state
      // transitions always commit in their own transactions, and the
      // collector's own licence statements append only when its transaction
      // commits.
      assert.equal(after.authority[0].source_revision, before.authority[0].source_revision,
        `${name}: no participating source writer moves the authority row`)
      // THE PER-RUN DELTA, named from the service's own statements rather than
      // copied from a measurement.
      //
      // `tenant-sync.service.ts` upserts each returned SKU and deletes the
      // removed one, so a first collection of two returned SKUs over an
      // inventory holding one of them plus one removed SKU issues three
      // participating licence statements: two upserts and one non-empty delete.
      // The sync-state RUNNING and terminal transitions always append, because
      // each commits in its own transaction whatever the collection does. A
      // collection that does not commit contributes none of its own.
      //
      // Stated as a DELTA because the ledger is cumulative: an absolute tally
      // is only right for a fixture's first collection, and adding one to an
      // earlier effective revision double-counts every append before it.
      const stepDelta = ledgerDelta(before.ledger, after.ledger)
      context.diagnostic(`${name}: per-run append delta ${JSON.stringify(stepDelta)}`
        + ` over baseline ${JSON.stringify(before.ledger)}`)
      const committedLicenseAppends = abort ? 0 : expectedLicenseAppends
      assert.deepEqual(stepDelta, committedLicenseAppends === 0
        ? [{ source_table: 'sync_states', appended: '2' }]
        : [{ source_table: 'sync_states', appended: '2' },
          { source_table: 'tenant_licenses', appended: String(committedLicenseAppends) }],
      `${name}: two sync-state transitions always, because each commits in its own `
        + `transaction, plus this scenario's ${committedLicenseAppends} committed licence `
        + 'statements')
      assert.equal(BigInt(after.effective[0].source_revision),
        BigInt(before.effective[0].source_revision) + ledgerTotal(stepDelta),
      `${name}: the effective revision advanced by exactly this step's appends`)
      assert.equal(after.effective[0].current_snapshot_id, null)
      if (abort) {
        assert.deepEqual(after.inventory, before.inventory)
        assert.deepEqual(after.snapshot, before.snapshot)
        assert.deepEqual(after.events, before.events)
        assert.equal(after.state[0].status, 'FAILED')
        assert.equal(after.state[0].last_successful_at, before.state[0].last_successful_at)
        assert.equal(resolved, resolvedBefore)
      } else {
        assert.deepEqual(businessRows(after.inventory),
          [...normalized].sort((left, right) => left.skuId.localeCompare(right.skuId)))
        assert.ok(after.inventory.every((row: any) => Number.isFinite(new Date(row.last_seen_at).getTime())))
        assert.deepEqual(JSON.parse(after.snapshot[0].payload), normalized)
        assert.equal(after.snapshot[0].id, before.snapshot[0].id,
          `${name}: the committed baseline is the same row, not a replacement`)
        // AND THE COMMITTED OBSERVATION IS THE ISSUED ONE, exactly, compared at
        // the column's precision -- for the same reason as at the boundary: the
        // writer guarantees the requested write, not a clock that moved.
        const requestedCommitted = requestedObservedAt
        assert.ok(requestedCommitted instanceof Date,
          `${name}: a committed collection must have issued a baseline timestamp`)
        const committedObservation = await storedObservation(observerQuery, requestedCommitted)
        assert.equal(committedObservation.id, before.snapshot[0].id)
        assert.equal(committedObservation.matches_request, true,
          `${name}: the committed observation must be exactly the issued `
            + `${requestedCommitted.toISOString()}, and is ${committedObservation.observed_at}`)
        context.diagnostic(`${name}: baseline observation `
          + `${before.snapshot[0].observed_at} -> ${committedObservation.observed_at}`
          + `, issued ${requestedCommitted.toISOString()}`)
        assert.deepEqual(after.events.map((row: any) => row.source_event_id), expectedEventIds)
        assert.equal(after.state[0].status, 'SUCCEEDED')
        assert.ok(after.state[0].last_successful_at)
        assert.equal(resolved, resolvedBefore + 1)
      }
    }
    if (auditReceipt) {
      const request = async (revision: bigint) => assert.equal((await f.writer.query(
        `UPDATE tenant_audit_reconciliation_work SET requested_revision = $3::bigint
          WHERE organization_id = $1::uuid AND customer_tenant_id = $2::uuid AND resource_type = 'LICENSES'`,
        [scope.organizationId, scope.tenantId, revision.toString()])).rowCount, 1)
      // Fixture-only revision setup is not a competing real audit producer.
      await run('matching audit receipt', responseOne, 3, 3, 'upsert', false, { revision: 2n, count: 1 })
      await request(3n)
      await run('known post-receipt precommit rollback', responseTwo, 3, 3, 'upsert', true, { revision: 3n, count: 1 })
      await run('positive receipt retry', responseTwo, 3, 3, 'upsert', false, { revision: 3n, count: 1 })
      await request(4n)
      await run('stale selected request', responseOne, 3, 3, 'upsert', false, { revision: 3n, count: 0 })
      assert.deepEqual((await readObserver()).receipt.map(row => [row.requested_revision, row.completed_revision]), [['4', '3']])
      await run('current request after stale selection', responseOne, 0, 0, 'upsert', false, { revision: 4n, count: 1 })
      await run('already completed request', responseTwo, 3, 3, 'upsert', false, { revision: 4n, count: 0 })
      await request(5n)
      await run('complete empty receipt', [], 2, 1, 'upsert', false, { revision: 5n, count: 1 })
      await request(6n)
      await run('unchanged empty receipt', [], 0, 0, 'observation', false, { revision: 6n, count: 1 })
      await request(7n)
      // THE OBSERVATION PATH, ROLLED BACK AFTER ITS RECEIPT. The full write
      // already had this pair; the branch that actually failed the registered
      // run had neither, so an adjusted hit count would have left the receipt
      // ordering, the rollback and the retry of this branch unexercised.
      await run('unchanged empty post-receipt rollback', [], 0, 0, 'observation', true,
        { revision: 7n, count: 1 })
      await run('unchanged empty positive receipt retry', [], 0, 0, 'observation', false,
        { revision: 7n, count: 1 })
      assert.equal((await f.writer.query(`DELETE FROM tenant_audit_reconciliation_work
        WHERE organization_id = $1::uuid AND customer_tenant_id = $2::uuid AND resource_type = 'LICENSES'`,
      [scope.organizationId, scope.tenantId])).rowCount, 1)
      await run('missing exact request', responseOne, 2, 2, 'upsert', false, { revision: 6n, count: 0 })
    } else {
      await run('acknowledged commit', responseOne, 3, 3, 'upsert')
      await run('known precommit rollback', responseTwo, 3, 3, 'upsert', true)
      await run('positive retry', responseTwo, 3, 3, 'upsert')
      await run('complete empty', [], 2, 1, 'upsert')
      await run('unchanged empty', [], 0, 0, 'observation')
      // AND PRECOMMIT, where the observer throws before the observation itself
      // runs: the branch is still named, no baseline operation completes, and
      // the retry that follows proves the path recovers rather than having been
      // left in a state only a full write could leave.
      await run('unchanged empty precommit rollback', [], 0, 0, 'observation', true)
      await run('unchanged empty positive retry', [], 0, 0, 'observation')
    }
  } finally {
    beforeFinal = undefined
    afterReceipt = undefined
    try {
      if (visitOwner) assert.equal(await releaseTenantVisitLease(prisma, visitOwner), true,
        'The owned fixture must still release its exact lease; no takeover is part of this case')
    } finally { await prisma.$disconnect() }
  }
}

test('HAW-70 actual LICENSES collector keeps inventory, evidence and baseline atomic across commit and known rollback',
  { skip: !RUN, timeout: 60_000 }, context => licenseCollectorAuthorityWitness(context, false))

test('HAW-70 owned LICENSES collector preserves atomic outcomes with parent and lease locks',
  { skip: !RUN, timeout: 60_000 }, context => licenseCollectorAuthorityWitness(context, true))

test('HAW-70 owned LICENSES audit receipt shares the materialization outcome and preserves newer requests',
  { skip: !RUN, timeout: 60_000 }, context => licenseCollectorAuthorityWitness(context, true, true))

test('HAW-70 actual audit producer before LICENSES publication leaves newer work pending until the next replay',
  { skip: !RUN, timeout: 60_000 }, async context => {
    // Only the producer-first ordering. No transaction is held while waiting
    // on a conflicting producer; the opposite ordering is a separate witness.
    const f = await syncStateAuthorityFixture(context)
    const database = new PrismaService(), producer = new PrismaService()
    let owner: TenantVisitLeaseOwner | undefined
    try {
      const scope = f.scopes[0]
      const tenant = { id: scope.tenantId, organizationId: scope.organizationId }
      owner = (await tryAcquireTenantVisitLease(database, {
        organizationId: scope.organizationId, customerTenantId: scope.tenantId,
      }, TENANT_VISIT_DURATION_MS)) ?? undefined
      assert.ok(owner)
      const [oldSku, newSku, eventId] = [randomUUID(), randomUUID(), randomUUID()]
      const oldRows = validatedLicenseRows([{ skuId: oldSku, skuPartNumber: 'OLD_PRODUCER_SKU',
        consumedUnits: 1, prepaidUnits: { enabled: 2 }, servicePlans: [] }])
      const graphRows = [{ skuId: newSku, skuPartNumber: 'NEW_PRODUCER_SKU',
        consumedUnits: 1, prepaidUnits: { enabled: 3 }, servicePlans: [] }]
      const newRows = validatedLicenseRows(graphRows)
      for (const item of f.scopes) {
        await f.writer.query(`INSERT INTO tenant_audit_reconciliation_work
          (organization_id, customer_tenant_id, resource_type, requested_revision)
          VALUES ($1, $2, 'LICENSES', 2)`, [item.organizationId, item.tenantId])
        await f.writer.query(`INSERT INTO tenant_licenses
          (id, organization_id, customer_tenant_id, microsoft_sku_id, sku_part_number, consumed_units, enabled_units, service_plans, updated_at)
          VALUES ($1, $2, $3, $4, 'OLD_PRODUCER_SKU', 1, 2, '[]'::jsonb, now())`,
        [randomUUID(), item.organizationId, item.tenantId, oldSku])
        await f.writer.query(`INSERT INTO tenant_entra_snapshots
          (id, organization_id, customer_tenant_id, resource_type, payload, observed_at, updated_at)
          VALUES ($1, $2, $3, 'LICENSES', $4::jsonb, '2026-11-01T00:00:00Z', now())`,
        [randomUUID(), item.organizationId, item.tenantId, JSON.stringify(oldRows)])
      }
      await f.writer.query(`INSERT INTO sync_states
        (id, organization_id, customer_tenant_id, resource_type, status, last_successful_at, updated_at)
        VALUES ($1, $2, $3, 'LICENSES', 'SUCCEEDED', '2026-11-01T00:00:00Z', now())`,
      [randomUUID(), scope.organizationId, scope.tenantId])
      await f.tag(0)
      const read = async (index = 0) => {
        const item = f.scopes[index], values = [item.organizationId, item.tenantId]
        const inventory = (await f.observer.query(`SELECT microsoft_sku_id::text AS sku, sku_part_number,
          consumed_units, enabled_units FROM tenant_licenses
          WHERE organization_id = $1 AND customer_tenant_id = $2 ORDER BY microsoft_sku_id`, values)).rows
        const snapshots = (await f.observer.query(`SELECT payload, observed_at::text FROM tenant_entra_snapshots
          WHERE organization_id = $1 AND customer_tenant_id = $2 AND resource_type = 'LICENSES'`, values)).rows
        const work = (await f.observer.query(`SELECT organization_id::text, customer_tenant_id::text, resource_type::text,
          requested_revision::text, completed_revision::text, last_completed_at::text, created_at::text, updated_at::text
          FROM tenant_audit_reconciliation_work
          WHERE organization_id = $1 AND customer_tenant_id = $2 AND resource_type = 'LICENSES'`, values)).rows
        const state = (await f.observer.query(`SELECT status::text, last_successful_at::text,
          last_attempt_at::text, consecutive_failures FROM sync_states
          WHERE organization_id = $1 AND customer_tenant_id = $2 AND resource_type = 'LICENSES'`, values)).rows
        const raw = (await f.observer.query(`SELECT to_jsonb(a) AS row FROM directory_audit_logs a
          WHERE organization_id = $1 AND customer_tenant_id = $2 ORDER BY microsoft_audit_id`, values)).rows
        const evidence = (await f.observer.query(`SELECT source::text, source_event_id, to_jsonb(e) AS row
          FROM change_evidence_events e WHERE organization_id = $1 AND customer_tenant_id = $2
          ORDER BY source, source_event_id`, values)).rows
        return { inventory, snapshots, work, state, raw, evidence, authority: await f.authority(f.observer, index) }
      }
      const initial = await read(), sibling = await read(1), otherOrganization = await read(2)
      assert.equal(initial.work.length, 1)
      assert.equal(initial.snapshots.length, 1)
      assert.equal(initial.state.length, 1)
      assert.deepEqual(initial.raw, [])
      assert.deepEqual(initial.evidence, [])
      const observerPid = (await f.observer.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid
      const producerPids: number[] = []
      const producerDb = new Proxy(producer, {
        get(target, property) {
          if (property === '$transaction') return (work: (transaction: any) => Promise<unknown>, options?: any) =>
            target.$transaction(async transaction => {
              producerPids.push((await transaction.$queryRawUnsafe<Array<{ pid: number }>>('SELECT pg_backend_pid() AS pid'))[0].pid)
              return work(transaction)
            }, options)
          const value = Reflect.get(target, property, target)
          return typeof value === 'function' ? value.bind(target) : value
        },
      }) as PrismaService
      let expectedRevision = 2n, expectedCount = 0
      const receiptAttempts: Array<{ revision: bigint; count: number; pid: number }> = []
      const replayDb = new Proxy(database, {
        get(target, property) {
          if (property === '$transaction') return (work: (transaction: any) => Promise<unknown>, options?: any) =>
            target.$transaction(transaction => work(new Proxy(transaction, {
              get(client, field) {
                if (field === 'tenantAuditReconciliationWork') return new Proxy(client.tenantAuditReconciliationWork, {
                  get(delegate, operation) {
                    if (operation === 'updateMany') return async (args: any) => {
                      assert.deepEqual(args.where, { organizationId: scope.organizationId, customerTenantId: scope.tenantId,
                        resourceType: 'LICENSES', requestedRevision: expectedRevision,
                        completedRevision: { lt: expectedRevision } })
                      const result = await delegate.updateMany(args)
                      assert.equal(result.count, expectedCount)
                      const pid = (await client.$queryRawUnsafe<Array<{ pid: number }>>('SELECT pg_backend_pid() AS pid'))[0].pid
                      assert.equal(new Set([pid, producerPids[0], observerPid]).size, 3,
                        'Materialization, actual producer and committed observer must be separate sessions')
                      receiptAttempts.push({ revision: args.where.requestedRevision, count: result.count, pid })
                      return result
                    }
                    const value = Reflect.get(delegate, operation, delegate)
                    return typeof value === 'function' ? value.bind(delegate) : value
                  },
                })
                const value = Reflect.get(client, field, client)
                return typeof value === 'function' ? value.bind(client) : value
              },
            })), options)
          const value = Reflect.get(target, property, target)
          return typeof value === 'function' ? value.bind(target) : value
        },
      }) as PrismaService
      let resolved = 0
      const notifications = { resolveIncident: async () => { resolved++ },
        // THE INCIDENT PAYLOAD IS RECORDED TOO. The service translates a
        // precommit failure into a structured `microsoft_collection_failed`
        // warning and drops the cause, so the registered run could only say
        // HAWKVIEW_INTERNAL with no provider status. The incident it is
        // publishing carries its own reason, and that is the one place the
        // reason is still in scope. Redacted for URL-shaped text first, so no
        // datasource string can reach a diagnostic.
        publishIncident: async (...args: unknown[]) => assert.fail(
          'The complete synthetic source must not publish a failure. '
          + `incident=${redact(safeJson(args)).slice(0, 900)} `
          + `logged=${JSON.stringify(logged.slice(-8))}`),
        publishIncidentIfMissingInTransaction: async () => assert.fail('The exact license event is not a security notice') }
      const builder = new ChangeEvidenceService(database)
      const service = new TenantSyncService(replayDb, {} as any, {} as any, notifications as any, builder, {} as any) as any
      const producerService = new TenantSyncService(producerDb, {} as any, {} as any,
        notifications as any, new ChangeEvidenceService(producer), {} as any) as any
      // RECORDING, so a refusal inside the real collector is readable instead of
      // arriving only as a user-facing message. URL-shaped text is redacted
      // before it can reach a diagnostic.
      const logged: string[] = []
      const redact = (value: unknown) => String(value instanceof Error
        ? value.stack ?? value.message : value)
        .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s'"]*/gi, '<redacted-url>')
      const recordLog = (level: string) => (...args: unknown[]) => {
        logged.push(`${level}: ${args.map(redact).join(' ')}`.slice(0, 600))
      }
      const recordingLogger = { log: recordLog('log'), warn: recordLog('warn'),
        error: recordLog('error'), debug: recordLog('debug'), verbose: recordLog('verbose') }
      service.logger = producerService.logger = recordingLogger
      const now = new Date()
      const record = { organizationId: scope.organizationId, customerTenantId: scope.tenantId, microsoftAuditId: eventId,
        eventDateTime: now, activityDisplayName: 'Assign license to user', category: 'LicenseManagement',
        operationType: 'Update', result: 'success', resultReason: null, correlationId: null, loggedByService: 'Core Directory',
        initiatedBy: {}, targetResources: [], additionalDetails: [], raw: { id: eventId }, ingestedAt: now,
        expiresAt: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000) }
      assert.deepEqual(deriveAuditReconciliationResources([record]), ['LICENSES'])
      assert.equal(directoryAuditSecurityIncident(tenant, record), null)
      const expectedDifferences = builder.buildSnapshotDifferenceEvidence({ tenant, resourceType: 'LICENSES',
        previousPayload: initial.snapshots[0].payload, currentPayload: newRows, observedAt: now,
        baselineObservedAt: new Date(initial.snapshots[0].observed_at), expiresAt: record.expiresAt })
      assert.equal(expectedDifferences.length, 2)
      let providerCalls = 0
      let produced: Awaited<ReturnType<typeof read>> | undefined
      service.fetchGraphPage = async (url: string, token: string, label: string) => {
        assert.equal(url, 'https://graph.microsoft.com/v1.0/subscribedSkus')
        assert.equal(token, 'synthetic-token'); assert.equal(label, 'license')
        assert.ok(++providerCalls <= 2)
        if (providerCalls === 1) {
          // Durable selection chose revision 2 before entering this provider gap.
          // RUNNING is committed, but publication has not acquired its owner lock.
          const gap = await read()
          assert.equal(gap.state[0].status, 'RUNNING')
          assert.equal(gap.state[0].last_successful_at, initial.state[0].last_successful_at)
          assert.deepEqual(gap.inventory, initial.inventory)
          assert.deepEqual(gap.snapshots, initial.snapshots)
          assert.deepEqual(gap.work, initial.work)
          assert.equal(BigInt(gap.authority.source_revision), BigInt(initial.authority.source_revision) + 1n)
          assert.deepEqual(await producerService.persistDirectoryAuditRows(tenant, [record], owner, true),
            { count: 1, requestedResources: ['LICENSES'] })
          produced = await read()
          assert.deepEqual(produced.work.map(row => [row.requested_revision, row.completed_revision]), [['3', '0']])
          assert.equal(produced.work[0].last_completed_at, null)
          assert.equal(produced.raw.length, 1)
          assert.equal(produced.raw[0].row.microsoft_audit_id, eventId)
          assert.deepEqual(produced.evidence.map(row => [row.source, row.source_event_id]), [['DIRECTORY_AUDIT', eventId]])
          assert.deepEqual(produced.inventory, initial.inventory)
          assert.deepEqual(produced.snapshots, initial.snapshots)
          assert.equal(BigInt(produced.authority.source_revision), BigInt(gap.authority.source_revision) + 1n,
            'Raw audit insertion invalidates authority in its own committed transaction')
          assert.equal(produced.authority.current_snapshot_id, null)
          assert.deepEqual(await producerService.persistDirectoryAuditRows(tenant, [record], owner, true),
            { count: 0, requestedResources: [] })
          assert.deepEqual(await read(), produced, 'Duplicate raw/evidence input must not advance work or authority')
          assert.equal(producerPids.length, 2)
          assert.ok(producerPids.every(pid => pid !== observerPid))
        }
        return Response.json({ value: graphRows })
      }
      await assert.rejects(service.reconcileDirectoryAuditChanges(tenant, 'synthetic-token', [], owner), error => {
        assert.ok(error instanceof AuditReconciliationIncompleteError)
        assert.deepEqual(error.failedResources, [])
        assert.deepEqual(error.pendingResources, ['LICENSES'])
        return true
      })
      assert.ok(produced)
      assert.equal(providerCalls, 1)
      assert.deepEqual(receiptAttempts.map(({ revision, count }) => [revision, count]), [[2n, 0]])
      const pending = await read()
      assert.deepEqual(pending.work, produced.work, 'A stale receipt cannot alter any newer request field')
      assert.deepEqual(pending.snapshots[0].payload, newRows)
      assert.deepEqual(pending.inventory, [{ sku: newSku, sku_part_number: 'NEW_PRODUCER_SKU', consumed_units: 1, enabled_units: 3 }])
      assert.deepEqual(pending.evidence.filter(row => row.source === 'SNAPSHOT_DIFFERENCE').map(row => row.source_event_id).sort(),
        expectedDifferences.map(row => row.sourceEventId).sort())
      assert.deepEqual(pending.raw, produced.raw)
      assert.equal(pending.state[0].status, 'SUCCEEDED')
      assert.equal(pending.state[0].consecutive_failures, 0)
      assert.ok(pending.state[0].last_successful_at)
      assert.equal(resolved, 1, 'Resource recovery does not imply all replay work completed')
      // THE EXACT PER-SOURCE LEDGER, not a bare count. The old expectation of
      // +3 counted the three row-updating invalidators that existed when it was
      // written: the RUNNING transition, the raw audit insert and the terminal
      // state. Eight sources participate now, so the collector's own licence
      // statements append as well -- the registered run measured +5 -- and a
      // count alone cannot say which statements those were. Reading the
      // `source_table` tally makes the accounting explicit: two sync-state
      // transitions, one audit insert, and the collector's licence upsert and
      // licence delete.
      const ledger = async (index = 0) => (await f.observer.query<{
        source_table: string; appended: string
      }>(`SELECT source_table, count(*)::text AS appended
            FROM tenant_health_source_invalidations
           WHERE organization_id = $1 AND customer_tenant_id = $2
           GROUP BY source_table ORDER BY source_table`,
      [f.scopes[index].organizationId, f.scopes[index].tenantId])).rows
      const replayLedger = await ledger(0)
      context.diagnostic(`license replay append ledger: ${JSON.stringify(replayLedger)}`)
      assert.deepEqual(replayLedger, [
        { source_table: 'directory_audit_logs', appended: '1' },
        { source_table: 'sync_states', appended: '2' },
        { source_table: 'tenant_licenses', appended: '2' },
      ], 'RUNNING, the raw audit insert, the terminal state and the two licence '
        + 'statements each append exactly once')
      assert.equal(BigInt(pending.authority.source_revision), BigInt(initial.authority.source_revision)
        + replayLedger.reduce((total, row) => total + BigInt(row.appended), 0n),
      'the effective revision advanced by exactly the appends the ledger names')
      assert.deepEqual(await read(1), sibling); assert.deepEqual(await read(2), otherOrganization)

      // SUCCEEDED pending work is already eligible under the existing policy.
      // No forced resource, new event, clock edit or cooldown change is needed.
      expectedRevision = 3n; expectedCount = 1
      await service.reconcileDirectoryAuditChanges(tenant, 'synthetic-token', [], owner)
      const completed = await read()
      assert.equal(providerCalls, 2)
      assert.deepEqual(receiptAttempts.map(({ revision, count }) => [revision, count]), [[2n, 0], [3n, 1]])
      assert.deepEqual(completed.work.map(row => [row.requested_revision, row.completed_revision]), [['3', '3']])
      assert.deepEqual(completed.snapshots[0].payload, newRows)
      assert.deepEqual(completed.inventory, pending.inventory)
      assert.deepEqual(completed.evidence, pending.evidence, 'Unchanged replay cannot duplicate either evidence source')
      assert.deepEqual(completed.raw, pending.raw)
      assert.deepEqual((await f.observer.query(`SELECT work.last_completed_at IS NOT DISTINCT FROM snapshot.observed_at AS exact_match
        FROM tenant_audit_reconciliation_work work JOIN tenant_entra_snapshots snapshot
          ON snapshot.organization_id = work.organization_id AND snapshot.customer_tenant_id = work.customer_tenant_id
          AND snapshot.resource_type = work.resource_type
        WHERE work.organization_id = $1 AND work.customer_tenant_id = $2 AND work.resource_type = 'LICENSES'`,
      [scope.organizationId, scope.tenantId])).rows, [{ exact_match: true }])
      assert.equal(completed.state[0].status, 'SUCCEEDED')
      assert.equal(resolved, 2)
      // THE UNCHANGED REPLAY, NAMED. A total of plus two says nothing about
      // which sources moved; this says the only appends are the replay's own
      // sync-state RUNNING and terminal transitions, with NO licence append --
      // the response is identical, so every upsert leaves the registered
      // columns alone and the removal delete takes no rows -- and no audit
      // append either, because the replay introduces no new raw audit row.
      const replayDelta = ledgerDelta(replayLedger, await ledger(0))
      context.diagnostic(`unchanged replay append delta ${JSON.stringify(replayDelta)}`)
      assert.deepEqual(replayDelta, [{ source_table: 'sync_states', appended: '2' }],
        'an unchanged replay appends its two sync-state transitions and nothing else')
      assert.equal(BigInt(completed.authority.source_revision),
        BigInt(pending.authority.source_revision) + ledgerTotal(replayDelta))
      assert.deepEqual(await read(1), sibling); assert.deepEqual(await read(2), otherOrganization)
    } finally {
      try { if (owner) assert.equal(await releaseTenantVisitLease(database, owner), true) }
      finally { await Promise.all([database.$disconnect(), producer.$disconnect()]) }
    }
  })

test('HAW-70 actual LICENSES publication blocks its audit producer and leaves the next revision pending',
  { skip: !RUN, timeout: 60_000 }, async context => {
    // Observe a real blocking edge while publication holds its exact receipt.
    // The producer is never awaited inside the transaction that blocks it.
    const f = await syncStateAuthorityFixture(context)
    const database = new PrismaService(), producer = new PrismaService()
    let owner: TenantVisitLeaseOwner | undefined
    let producerOutcome: Promise<{ result?: any; error?: unknown }> | undefined
    try {
      const scope = f.scopes[0]
      const tenant = { id: scope.tenantId, organizationId: scope.organizationId }
      owner = (await tryAcquireTenantVisitLease(database, {
        organizationId: scope.organizationId, customerTenantId: scope.tenantId,
      }, TENANT_VISIT_DURATION_MS)) ?? undefined
      assert.ok(owner)
      await producer.$connect() // Keep client startup outside the held publication transaction.
      const [oldSku, newSku, eventId] = [randomUUID(), randomUUID(), randomUUID()]
      const oldRows = validatedLicenseRows([{ skuId: oldSku, skuPartNumber: 'OLD_PUBLICATION_SKU',
        consumedUnits: 1, prepaidUnits: { enabled: 2 }, servicePlans: [] }])
      const graphRows = [{ skuId: newSku, skuPartNumber: 'NEW_PUBLICATION_SKU',
        consumedUnits: 1, prepaidUnits: { enabled: 3 }, servicePlans: [] }]
      const newRows = validatedLicenseRows(graphRows)
      for (const item of f.scopes) {
        await f.writer.query(`INSERT INTO tenant_audit_reconciliation_work
          (organization_id, customer_tenant_id, resource_type, requested_revision)
          VALUES ($1, $2, 'LICENSES', 2)`, [item.organizationId, item.tenantId])
        await f.writer.query(`INSERT INTO tenant_licenses
          (id, organization_id, customer_tenant_id, microsoft_sku_id, sku_part_number, consumed_units, enabled_units, service_plans, updated_at)
          VALUES ($1, $2, $3, $4, 'OLD_PUBLICATION_SKU', 1, 2, '[]'::jsonb, now())`,
        [randomUUID(), item.organizationId, item.tenantId, oldSku])
        await f.writer.query(`INSERT INTO tenant_entra_snapshots
          (id, organization_id, customer_tenant_id, resource_type, payload, observed_at, updated_at)
          VALUES ($1, $2, $3, 'LICENSES', $4::jsonb, '2026-11-01T00:00:00Z', now())`,
        [randomUUID(), item.organizationId, item.tenantId, JSON.stringify(oldRows)])
      }
      await f.writer.query(`INSERT INTO sync_states
        (id, organization_id, customer_tenant_id, resource_type, status, last_successful_at, updated_at)
        VALUES ($1, $2, $3, 'LICENSES', 'SUCCEEDED', '2026-11-01T00:00:00Z', now())`,
      [randomUUID(), scope.organizationId, scope.tenantId])
      await f.tag(0)
      type Query = (sql: string, values: string[]) => Promise<any[]>
      const observerQuery: Query = async (sql, values) => (await f.observer.query(sql, values)).rows
      const read = async (query: Query, index = 0) => {
        const item = f.scopes[index], values = [item.organizationId, item.tenantId]
        const inventory = (await query(`SELECT microsoft_sku_id::text AS sku, sku_part_number,
          consumed_units, enabled_units FROM tenant_licenses
          WHERE organization_id = $1::uuid AND customer_tenant_id = $2::uuid ORDER BY microsoft_sku_id`, values))
        const snapshots = (await query(`SELECT payload, observed_at::text FROM tenant_entra_snapshots
          WHERE organization_id = $1::uuid AND customer_tenant_id = $2::uuid AND resource_type = 'LICENSES'`, values))
        const work = (await query(`SELECT organization_id::text, customer_tenant_id::text, resource_type::text,
          requested_revision::text, completed_revision::text, last_completed_at::text, created_at::text, updated_at::text
          FROM tenant_audit_reconciliation_work
          WHERE organization_id = $1::uuid AND customer_tenant_id = $2::uuid AND resource_type = 'LICENSES'`, values))
        const state = (await query(`SELECT status::text, last_successful_at::text,
          last_attempt_at::text, consecutive_failures FROM sync_states
          WHERE organization_id = $1::uuid AND customer_tenant_id = $2::uuid AND resource_type = 'LICENSES'`, values))
        const raw = (await query(`SELECT to_jsonb(a) AS row FROM directory_audit_logs a
          WHERE organization_id = $1::uuid AND customer_tenant_id = $2::uuid ORDER BY microsoft_audit_id`, values))
        const evidence = (await query(`SELECT source::text, source_event_id, to_jsonb(e) AS row
          FROM change_evidence_events e WHERE organization_id = $1::uuid AND customer_tenant_id = $2::uuid
          ORDER BY source, source_event_id`, values))
        // THE EFFECTIVE STATE, which is what `f.invalidated` describes and what
        // a reader serves from. This projected the RAW row and then expected a
        // source write to have advanced it; an appending writer never touches
        // it, so that expectation threw INSIDE the collector's own boundary
        // hook and the service reported it as a HAWKVIEW_INTERNAL collection
        // failure -- which is how the registered run surfaced it, as a refused
        // publication rather than as the assertion it was.
        const authority = (await query(`SELECT incarnation::text, source_revision::text, live,
          current_snapshot_id::text, current_observation_sequence::text
          FROM tenant_health_source_authority_state
          WHERE organization_id = $1::uuid AND customer_tenant_id = $2::uuid`, values))[0]
        // The row itself, kept separate, so "the invalidator appends" stays a
        // checkable statement rather than an assumption.
        const committedAuthority = (await query(`SELECT source_revision::text,
          current_snapshot_id::text
          FROM tenant_health_source_authorities
          WHERE organization_id = $1::uuid AND customer_tenant_id = $2::uuid`, values))[0]
        // And the per-source ledger, read through the SAME client, so an open
        // transaction's own appends are counted in its own view and nobody
        // else's.
        const ledger = (await query(`SELECT source_table, count(*)::text AS appended
          FROM tenant_health_source_invalidations
          WHERE organization_id = $1::uuid AND customer_tenant_id = $2::uuid
          GROUP BY source_table ORDER BY source_table`, values)) as AppendLedger
        return { inventory, snapshots, work, state, raw, evidence, authority,
          committedAuthority, ledger }
      }
      const readObserver = (index = 0) => read(observerQuery, index)
      const initial = await readObserver(), sibling = await readObserver(1), otherOrganization = await readObserver(2)
      assert.equal(initial.work.length, 1)
      assert.equal(initial.snapshots.length, 1)
      assert.equal(initial.state.length, 1)
      assert.deepEqual(initial.raw, [])
      assert.deepEqual(initial.evidence, [])
      const observerPid = (await f.observer.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid
      let signalProducer!: (pid: number) => void
      const producerReady = new Promise<number>(resolve => { signalProducer = resolve })
      let producerTransactions = 0, tenantChecksStarted = 0, tenantChecksFinished = 0, rawCalls = 0
      let producerSettled = false
      const producerDb = new Proxy(producer, {
        get(target, property) {
          if (property === '$transaction') return (work: (transaction: any) => Promise<unknown>, options?: any) =>
            target.$transaction(async transaction => {
              assert.equal(++producerTransactions, 1)
              signalProducer((await transaction.$queryRawUnsafe<Array<{ pid: number }>>('SELECT pg_backend_pid() AS pid'))[0].pid)
              return work(new Proxy(transaction, {
                get(client, field) {
                  if (field === '$queryRawUnsafe') return async (sql: string, ...values: unknown[]) => {
                    const tenantPrefix = sql === 'SELECT id FROM customer_tenants WHERE id=$1::uuid AND organization_id=$2::uuid FOR NO KEY UPDATE'
                    if (tenantPrefix) {
                      assert.deepEqual(values, [scope.tenantId, scope.organizationId])
                      tenantChecksStarted++
                    }
                    const rows = await client.$queryRawUnsafe(sql, ...values)
                    if (tenantPrefix) tenantChecksFinished++
                    return rows
                  }
                  if (field === 'directoryAuditLog') return new Proxy(client.directoryAuditLog, {
                    get(delegate, operation) {
                      if (operation === 'createManyAndReturn') return async (args: any) => {
                        rawCalls++
                        return delegate.createManyAndReturn(args)
                      }
                      const value = Reflect.get(delegate, operation, delegate)
                      return typeof value === 'function' ? value.bind(delegate) : value
                    },
                  })
                  const value = Reflect.get(client, field, client)
                  return typeof value === 'function' ? value.bind(client) : value
                },
              }))
            }, options)
          const value = Reflect.get(target, property, target)
          return typeof value === 'function' ? value.bind(target) : value
        },
      }) as PrismaService
      let expectedRevision = 2n
      let afterReceipt: ((transaction: any) => Promise<void>) | undefined
      const receiptAttempts: Array<{ revision: bigint; count: number; pid: number }> = []
      // THE ORIGINAL THROW, RECORDED AT THE TRANSACTION BOUNDARY.
      //
      // The service translates a precommit failure into a sanitized incident
      // and a structured `microsoft_collection_failed` warning, so neither the
      // log nor the incident payload is guaranteed to carry what actually went
      // wrong -- the registered run could only say HAWKVIEW_INTERNAL with a
      // null provider status. This is the last point at which the exception is
      // still itself: whatever the collector's work function rejects with,
      // including an assertion thrown by one of the hooks below, is recorded
      // with its stack and then RETHROWN UNCHANGED, so nothing is swallowed and
      // no control is affected. Redacted for URL-shaped text first.
      const transactionThrows: string[] = []
      const publicationDb = new Proxy(database, {
        get(target, property) {
          if (property === '$transaction') return (work: (transaction: any) => Promise<unknown>, options?: any) =>
            target.$transaction(transaction => {
              let baselineWrites = 0, receiptCalls = 0
              const record = (error: unknown): never => {
                const chain: string[] = []
                for (let current: unknown = error, depth = 0; current !== undefined
                  && current !== null && depth < 4; depth += 1) {
                  chain.push(redact(current))
                  current = (current as { cause?: unknown }).cause
                }
                transactionThrows.push(chain.join(' <- ').slice(0, 900))
                throw error
              }
              return Promise.resolve(work(new Proxy(transaction, {
                get(client, field) {
                  if (field === 'tenantEntraSnapshot') return new Proxy(client.tenantEntraSnapshot, {
                    get(delegate, operation) {
                      if (operation === 'upsert') return async (args: any) => {
                        assert.deepEqual(args.where, { customerTenantId_resourceType: {
                          customerTenantId: scope.tenantId, resourceType: 'LICENSES' } })
                        const result = await delegate.upsert(args)
                        baselineWrites++
                        return result
                      }
                      const value = Reflect.get(delegate, operation, delegate)
                      return typeof value === 'function' ? value.bind(delegate) : value
                    },
                  })
                  if (field === 'tenantAuditReconciliationWork') return new Proxy(client.tenantAuditReconciliationWork, {
                    get(delegate, operation) {
                      if (operation === 'updateMany') return async (args: any) => {
                        assert.deepEqual(args.where, { organizationId: scope.organizationId, customerTenantId: scope.tenantId,
                          resourceType: 'LICENSES', requestedRevision: expectedRevision,
                          completedRevision: { lt: expectedRevision } })
                        assert.equal(args.data.completedRevision, expectedRevision)
                        assert.equal(baselineWrites, 1, 'The actual baseline must precede its receipt')
                        assert.equal(++receiptCalls, 1)
                        const result = await delegate.updateMany(args)
                        assert.equal(result.count, 1)
                        const pid = (await client.$queryRawUnsafe<Array<{ pid: number }>>('SELECT pg_backend_pid() AS pid'))[0].pid
                        receiptAttempts.push({ revision: args.where.requestedRevision, count: result.count, pid })
                        if (afterReceipt) await afterReceipt(client)
                        return result
                      }
                      const value = Reflect.get(delegate, operation, delegate)
                      return typeof value === 'function' ? value.bind(delegate) : value
                    },
                  })
                  const value = Reflect.get(client, field, client)
                  return typeof value === 'function' ? value.bind(client) : value
                },
              }))).catch(record)
            }, options)
          const value = Reflect.get(target, property, target)
          return typeof value === 'function' ? value.bind(target) : value
        },
      }) as PrismaService
      let resolved = 0
      const notifications = { resolveIncident: async () => { resolved++ },
        // THE INCIDENT PAYLOAD IS RECORDED TOO. The service translates a
        // precommit failure into a structured `microsoft_collection_failed`
        // warning and drops the cause, so the registered run could only say
        // HAWKVIEW_INTERNAL with no provider status. The incident it is
        // publishing carries its own reason, and that is the one place the
        // reason is still in scope. Redacted for URL-shaped text first, so no
        // datasource string can reach a diagnostic.
        publishIncident: async (...args: unknown[]) => assert.fail(
          'The complete synthetic source must not publish a failure. '
          + `threw=${JSON.stringify(transactionThrows.slice(-2))} `
          + `incident=${redact(safeJson(args)).slice(0, 700)} `
          + `logged=${JSON.stringify(logged.slice(-8))}`),
        publishIncidentIfMissingInTransaction: async () => assert.fail('The exact license event is not a security notice') }
      const builder = new ChangeEvidenceService(database)
      const service = new TenantSyncService(publicationDb, {} as any, {} as any, notifications as any, builder, {} as any) as any
      const producerService = new TenantSyncService(producerDb, {} as any, {} as any,
        notifications as any, new ChangeEvidenceService(producer), {} as any) as any
      // RECORDING, so a refusal inside the real collector is readable instead of
      // arriving only as a user-facing message. URL-shaped text is redacted
      // before it can reach a diagnostic.
      const logged: string[] = []
      const redact = (value: unknown) => String(value instanceof Error
        ? value.stack ?? value.message : value)
        .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s'"]*/gi, '<redacted-url>')
      const recordLog = (level: string) => (...args: unknown[]) => {
        logged.push(`${level}: ${args.map(redact).join(' ')}`.slice(0, 600))
      }
      const recordingLogger = { log: recordLog('log'), warn: recordLog('warn'),
        error: recordLog('error'), debug: recordLog('debug'), verbose: recordLog('verbose') }
      service.logger = producerService.logger = recordingLogger
      const now = new Date()
      const record = { organizationId: scope.organizationId, customerTenantId: scope.tenantId, microsoftAuditId: eventId,
        eventDateTime: now, activityDisplayName: 'Assign license to user', category: 'LicenseManagement',
        operationType: 'Update', result: 'success', resultReason: null, correlationId: null, loggedByService: 'Core Directory',
        initiatedBy: {}, targetResources: [], additionalDetails: [], raw: { id: eventId }, ingestedAt: now,
        expiresAt: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000) }
      assert.deepEqual(deriveAuditReconciliationResources([record]), ['LICENSES'])
      assert.equal(directoryAuditSecurityIncident(tenant, record), null)
      const expectedDifferences = builder.buildSnapshotDifferenceEvidence({ tenant, resourceType: 'LICENSES',
        previousPayload: initial.snapshots[0].payload, currentPayload: newRows, observedAt: now,
        baselineObservedAt: new Date(initial.snapshots[0].observed_at), expiresAt: record.expiresAt })
      assert.equal(expectedDifferences.length, 2)
      const assertReceiptTimestamp = async (query: Query) => {
        assert.deepEqual(await query(`SELECT work.last_completed_at IS NOT DISTINCT FROM snapshot.observed_at AS exact_match
          FROM tenant_audit_reconciliation_work work JOIN tenant_entra_snapshots snapshot
            ON snapshot.organization_id = work.organization_id AND snapshot.customer_tenant_id = work.customer_tenant_id
            AND snapshot.resource_type = work.resource_type
          WHERE work.organization_id = $1::uuid AND work.customer_tenant_id = $2::uuid AND work.resource_type = 'LICENSES'`,
        [scope.organizationId, scope.tenantId]), [{ exact_match: true }])
      }
      let providerCalls = 0
      let gap: Awaited<ReturnType<typeof read>> | undefined
      service.fetchGraphPage = async (url: string, token: string, label: string) => {
        assert.equal(url, 'https://graph.microsoft.com/v1.0/subscribedSkus')
        assert.equal(token, 'synthetic-token'); assert.equal(label, 'license')
        assert.ok(++providerCalls <= 2)
        if (providerCalls === 1) {
          gap = await readObserver()
          assert.equal(gap.state[0].status, 'RUNNING')
          // THE LEDGER CHANGED HERE, so it has to be asserted before it can be
          // normalized away. Adding `ledger` to this view made the broad
          // other-fields-unchanged comparison below include a member that the
          // committed RUNNING transition necessarily moves, so it failed before
          // the publication and the producer race even began. That is a
          // regression I introduced by extending the view without auditing the
          // whole-object comparisons that read it; the fix is to state the
          // exact delta and the row invariance, and only then normalize the
          // fields already asserted.
          assert.deepEqual(ledgerDelta(initial.ledger, gap.ledger),
            [{ source_table: 'sync_states', appended: '1' }],
            'the committed RUNNING transition appended exactly one sync-state invalidation')
          assert.deepEqual(gap.committedAuthority, initial.committedAuthority,
            'and it did so without moving the authority row')
          assert.deepEqual(gap.authority, f.invalidated(initial.authority))
          assert.deepEqual({ ...gap, state: initial.state, authority: initial.authority,
            committedAuthority: initial.committedAuthority, ledger: initial.ledger }, initial,
          'nothing else in the pre-collection state moved')
          assert.equal(gap.state[0].last_successful_at, initial.state[0].last_successful_at)
        }
        return Response.json({ value: graphRows })
      }
      let blockedProducerPid: number | undefined
      afterReceipt = async transaction => {
        assert.ok(gap)
        const query: Query = (sql, values) => transaction.$queryRawUnsafe(sql, ...values)
        const inside = await read(query)
        assert.deepEqual(inside.inventory, [{ sku: newSku, sku_part_number: 'NEW_PUBLICATION_SKU', consumed_units: 1, enabled_units: 3 }])
        assert.deepEqual(inside.snapshots[0].payload, newRows)
        assert.deepEqual(inside.work.map(row => [row.requested_revision, row.completed_revision]), [['2', '2']])
        assert.deepEqual(inside.raw, [])
        assert.deepEqual(inside.evidence.map(row => row.source_event_id).sort(), expectedDifferences.map(row => row.sourceEventId).sort())
        assert.ok(inside.evidence.every(row => row.source === 'SNAPSHOT_DIFFERENCE'))
        assert.deepEqual(inside.state, gap.state)
        // THERE IS AN INSTALLED LICENCE INVALIDATOR -- 20261130190200 added it --
        // and it APPENDS, which splits this into two different claims.
        //
        // The authority ROW is untouched, inside the publishing transaction and
        // outside it, because no participating source writer takes it.
        assert.deepEqual(inside.committedAuthority, gap.committedAuthority,
          'the installed licence invalidator appends; it never moves the authority row')
        // The EFFECTIVE state cannot match, and asserting that it did was
        // wrong: this transaction has already written its licence changes, so
        // it sees its own uncommitted appends and the observer does not. The
        // difference is named -- `tenant-sync.service.ts` upserts each returned
        // SKU and deletes the removed one, and this fixture returns one new SKU
        // over an inventory holding one old one, so two participating licence
        // statements -- and the outside state is required to be unmoved.
        const publishedDelta = ledgerDelta(gap.ledger, inside.ledger)
        assert.deepEqual(publishedDelta,
          [{ source_table: 'tenant_licenses', appended: '2' }],
          'one SKU upsert and one removal delete, and nothing else, inside the publication')
        assert.equal(BigInt(inside.authority.source_revision),
          BigInt(gap.authority.source_revision) + ledgerTotal(publishedDelta),
          'the effective revision inside the publication advances by exactly those')
        assert.deepEqual({ ...inside.authority, source_revision: gap.authority.source_revision },
          gap.authority, 'and nothing else about the effective state moved')
        await assertReceiptTimestamp(query)
        assert.deepEqual(await readObserver(), gap, 'Publication and receipt are still uncommitted')

        // Attach both outcomes immediately, and do not await completion while
        // the collector owns the tenant prefix that this real producer needs.
        assert.equal(producerOutcome, undefined)
        producerOutcome = Promise.resolve(producerService.persistDirectoryAuditRows(tenant, [record], owner, true))
          .then(result => { producerSettled = true; return { result } }, error => { producerSettled = true; return { error } })
        const started = await Promise.race([
          producerReady.then(pid => ({ pid })),
          producerOutcome.then(outcome => ({ outcome })),
        ])
        assert.ok('pid' in started, 'The actual producer must enter its transaction before settling')
        blockedProducerPid = started.pid
        const materializerPid = receiptAttempts[0].pid
        assert.equal(new Set([materializerPid, blockedProducerPid, observerPid]).size, 3)
        await assertSnapshotRaceBlocks(f.observer, materializerPid, blockedProducerPid)
        assert.equal(tenantChecksStarted, 1)
        assert.equal(tenantChecksFinished, 0, 'The real tenant NO KEY UPDATE prefix has not returned')
        assert.equal(rawCalls, 0, 'No raw SQL write is reached before the blocked owner prefix')
        assert.equal(producerSettled, false)
        assert.deepEqual(await readObserver(), gap, 'Blocked producer and held publication expose neither partial source nor work')
        // Returning releases the callback. Real Prisma commit/rollback ends the
        // holder transaction; there is no second latch that can strand it.
      }
      // Call the actual collector directly: a first dispatcher's final pending
      // read would race the producer after commit and has no fixed outcome.
      await service.syncLicenses(tenant, 'synthetic-token', owner, 2n)
      afterReceipt = undefined
      assert.ok(producerOutcome)
      const outcome = await producerOutcome
      assert.equal(outcome.error, undefined)
      assert.deepEqual(outcome.result, { count: 1, requestedResources: ['LICENSES'] })
      assert.equal(producerTransactions, 1)
      assert.equal(tenantChecksStarted, 2, 'Raw and evidence writes both check the actual visit owner')
      assert.equal(tenantChecksFinished, 2)
      assert.equal(rawCalls, 1)
      assert.equal(providerCalls, 1)
      assert.ok(blockedProducerPid)
      assert.deepEqual(receiptAttempts.map(({ revision, count }) => [revision, count]), [[2n, 1]])
      const pending = await readObserver()
      assert.deepEqual(pending.work.map(row => [row.requested_revision, row.completed_revision]), [['3', '2']])
      assert.equal(pending.work[0].created_at, initial.work[0].created_at)
      assert.deepEqual(pending.snapshots[0].payload, newRows)
      assert.deepEqual(pending.inventory, [{ sku: newSku, sku_part_number: 'NEW_PUBLICATION_SKU', consumed_units: 1, enabled_units: 3 }])
      assert.equal(pending.raw.length, 1)
      assert.equal(pending.raw[0].row.microsoft_audit_id, eventId)
      assert.deepEqual(pending.evidence.filter(row => row.source === 'DIRECTORY_AUDIT').map(row => row.source_event_id), [eventId])
      assert.deepEqual(pending.evidence.filter(row => row.source === 'SNAPSHOT_DIFFERENCE').map(row => row.source_event_id).sort(),
        expectedDifferences.map(row => row.sourceEventId).sort())
      assert.equal(pending.evidence.length, 3)
      await assertReceiptTimestamp(observerQuery)
      assert.equal(pending.state[0].status, 'SUCCEEDED')
      assert.equal(pending.state[0].consecutive_failures, 0)
      assert.ok(pending.state[0].last_successful_at)
      assert.equal(resolved, 1)
      // THE LICENCE PUBLICATION DOES ADVANCE THE EFFECTIVE REVISION. It appends,
      // so the old claim that it "does not" was true only of the authority ROW.
      // The advance is the per-run delta from this step's baseline: the
      // sync-state RUNNING and terminal transitions, the raw audit insert, and
      // the publication's own SKU upsert and removal delete.
      const publishedRun = ledgerDelta(initial.ledger, pending.ledger)
      context.diagnostic(`license publication per-run append delta ${JSON.stringify(publishedRun)}`
        + ` over baseline ${JSON.stringify(initial.ledger)}`)
      assert.deepEqual(publishedRun, [
        { source_table: 'directory_audit_logs', appended: '1' },
        { source_table: 'sync_states', appended: '2' },
        { source_table: 'tenant_licenses', appended: '2' },
      ], 'RUNNING, the raw audit insert, the terminal state and the publication\'s two '
        + 'licence statements each append exactly once')
      assert.deepEqual(pending.authority, { ...f.invalidated(initial.authority),
        source_revision: (BigInt(initial.authority.source_revision)
          + ledgerTotal(publishedRun)).toString() },
      'and the effective revision advanced by exactly those appends, with the row untouched')
      assert.deepEqual(pending.committedAuthority, initial.committedAuthority,
        'no participating source writer moved the authority row')
      assert.deepEqual(await readObserver(1), sibling); assert.deepEqual(await readObserver(2), otherOrganization)
      assert.equal((await f.observer.query<{ blocked: boolean }>(
        'SELECT $1::int = ANY(pg_blocking_pids($2::int)) AS blocked', [receiptAttempts[0].pid, blockedProducerPid])).rows[0].blocked, false)

      // After both commits, existing SUCCEEDED pending-work eligibility selects
      // revision 3 normally, without a forced resource, new event or clock edit.
      expectedRevision = 3n
      await service.reconcileDirectoryAuditChanges(tenant, 'synthetic-token', [], owner)
      const completed = await readObserver()
      assert.equal(providerCalls, 2)
      assert.deepEqual(receiptAttempts.map(({ revision, count }) => [revision, count]), [[2n, 1], [3n, 1]])
      assert.deepEqual(completed.work.map(row => [row.requested_revision, row.completed_revision]), [['3', '3']])
      assert.deepEqual(completed.inventory, pending.inventory)
      assert.deepEqual(completed.snapshots[0].payload, pending.snapshots[0].payload)
      assert.deepEqual(completed.raw, pending.raw)
      assert.deepEqual(completed.evidence, pending.evidence)
      assert.equal(completed.state[0].status, 'SUCCEEDED')
      assert.equal(resolved, 2)
      // THE SAME CLAIM IN THE OTHER PRODUCER ORDERING, named rather than
      // totalled: two sync-state transitions, no licence append because the
      // replayed response changes no registered column and removes no row, and
      // no audit append because no new raw audit row arrives.
      const replayDelta = ledgerDelta(pending.ledger, completed.ledger)
      context.diagnostic(`unchanged replay append delta ${JSON.stringify(replayDelta)}`)
      assert.deepEqual(replayDelta, [{ source_table: 'sync_states', appended: '2' }],
        'an unchanged replay appends its two sync-state transitions and nothing else')
      assert.deepEqual(completed.committedAuthority, pending.committedAuthority,
        'and moves the authority row no more than any other source writer does')
      assert.deepEqual(completed.authority, { ...pending.authority,
        source_revision: (BigInt(pending.authority.source_revision)
          + ledgerTotal(replayDelta)).toString() })
      await assertReceiptTimestamp(observerQuery)
      assert.deepEqual(await readObserver(1), sibling); assert.deepEqual(await readObserver(2), otherOrganization)
    } finally {
      // Any failed held-boundary assertion unwinds the real collector callback
      // before this cleanup. Settle the competing transaction before releasing
      // its owner or letting the fixture delete parents, even on failure.
      try { if (producerOutcome) await producerOutcome }
      finally {
        try { if (owner) assert.equal(await releaseTenantVisitLease(database, owner), true) }
        finally { await Promise.all([database.$disconnect(), producer.$disconnect()]) }
      }
    }
  })

test('HAW-70 every authority-draining path locks the authority before its pending rows',
  { skip: !RUN, timeout: 60_000 }, async () => {
    // ONE LOCK ORDER, READ FROM THE INSTALLED BODIES, and the control that
    // fails on the regression this replaces.
    //
    // `tenant_health_begin_publication` locks the authority FOR UPDATE and then
    // drains that scope's pending invalidations. A counted tombstone that
    // drained FIRST -- a data-modifying CTE whose count the authority UPDATE
    // consumed -- necessarily took the pending row locks before the
    // authority's, and those two orders are a cycle: the publisher holds the
    // authority and wants the pending row, the deletion holds the pending row
    // and wants the authority. The publisher takes no tenant row, so holding
    // the parent does not serialize it. A body whose drain precedes its
    // authority lock is exactly that regression, and this fails on it.
    const client = new pg.Client({ connectionString: URL! })
    await client.connect()
    try {
      for (const name of ['tenant_health_begin_publication',
        'tenant_health_tombstone_on_tenant_delete',
        'tenant_health_authorize_on_tenant_insert'] as const) {
        const rows = (await client.query<{ body: string }>(
          `SELECT prosrc AS body FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname = 'public' AND p.proname = $1`, [name])).rows
        assert.equal(rows.length, 1, name)
        const source = rows[0].body
        const locksAuthority = source.search(/FOR UPDATE/i)
        const drainsPending = source.search(/DELETE FROM public\.tenant_health_source_invalidations/i)
        assert.ok(locksAuthority >= 0, `${name}: must lock the authority explicitly`)
        assert.ok(drainsPending >= 0, `${name}: must drain its scope's pending rows`)
        assert.ok(locksAuthority < drainsPending,
          `${name}: the authority lock must precede the pending drain`)
        assert.match(source.slice(0, locksAuthority), /public\.tenant_health_source_authorities/,
          `${name}: the first lock taken is the authority's`)
      }
      // And no OTHER protocol function drains the log at all, so this is the
      // complete set of paths the order has to hold across.
      const drainers = (await client.query<{ proname: string }>(
        `SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'public'
            AND p.prosrc LIKE '%DELETE FROM public.tenant_health_source_invalidations%'
          ORDER BY p.proname`)).rows.map(row => row.proname)
      assert.deepEqual(drainers, ['tenant_health_authorize_on_tenant_insert',
        'tenant_health_begin_publication', 'tenant_health_discard_on_organization_delete',
        'tenant_health_tombstone_on_tenant_delete'])
    } finally { await client.end() }
  })

for (const schedule of ['publisher-first', 'deletion-first'] as const) {
  for (const outcome of ['commit', 'rollback'] as const) {
    test(`HAW-70 ${schedule} publication and tenant deletion queue instead of cycling, tenant ${outcome}`,
      { skip: !RUN, timeout: 90_000 }, async context => {
        // A REAL two-client barrier schedule with a real pending row, in both
        // orders and both outcomes. Each combination gets its own fixture,
        // because a committed tombstone cannot be reused by the next one.
        const f = await syncStateAuthorityFixture(context)
        const scope = f.scopes[0], keys = [scope.organizationId, scope.tenantId]
        const publisher = new pg.Client({ connectionString: URL!, statement_timeout: 25_000 })
        const deleter = new pg.Client({ connectionString: URL!, statement_timeout: 25_000 })
        const pid = async (client: pg.Client) => (await client.query<{ pid: number }>(
          'SELECT pg_backend_pid() AS pid')).rows[0].pid
        const blockedOn = async (waiter: number, holder: number) => {
          const deadline = Date.now() + 10_000
          while (Date.now() < deadline) {
            if ((await f.observer.query<{ blocked: boolean }>(
              'SELECT $1::int = ANY(pg_blocking_pids($2::int)) AS blocked', [holder, waiter])
            ).rows[0].blocked) return
            await delay(25)
          }
          assert.fail('the waiter never queued behind the holder')
        }
        const publish = (client: pg.Client) => client.query<{
          authority_found: boolean; authority_live: boolean
          revision: string; folded: string
        }>(`SELECT authority_found, authority_live,
                   authority_source_revision::text AS revision,
                   folded_appends::text AS folded
              FROM public.tenant_health_begin_publication($1::uuid, $2::uuid)`, keys)

        await publisher.connect()
        try {
          await deleter.connect()
          // A tagged scope with exactly one committed pending append: the state
          // in which the two paths contend for the same rows.
          const tagged = await f.tag(0)
          await f.insert(f.writer, 0, 'USERS')
          const before = await f.authority(f.observer, 0)
          assert.deepEqual(before, f.invalidated(tagged))
          assert.deepEqual(await f.committed(f.observer, 0), {
            committed_source_revision: tagged.source_revision, pending_invalidations: '1',
          })
          const siblingBefore = await f.authority(f.observer, 1)
          const outsideBefore = await f.authority(f.observer, 2)
          const publisherPid = await pid(publisher)
          const deleterPid = await pid(deleter)

          if (schedule === 'publisher-first') {
            // THE OVERLAP HAS TO BE AT THE CRITICAL BOUNDARY, or the schedule
            // proves nothing about the installed order. Running the whole fold
            // before starting the deletion also queues under the OLD inverted
            // tombstone, because by then there is no pending row left to
            // contend for.
            //
            // So the publisher takes ONLY its first lock -- the authority row,
            // exactly the lock `tenant_health_begin_publication` takes first --
            // and leaves the real pending invalidation unconsumed. The real
            // tenant DELETE then starts and must WAIT on that authority before
            // it can touch a pending row. Only then does the real publication
            // function run, and it must still be able to drain.
            //
            // Under the previous log-before-authority tombstone the deletion
            // would not have waited here at all: it would have taken the
            // pending row first, and the real fold below would then have
            // blocked on it while the deletion blocked on the authority. This
            // case fails on that, which is what makes it a dynamic check of the
            // installed protocol rather than of a generic cycle.
            await publisher.query('BEGIN')
            await publisher.query("SET LOCAL lock_timeout = '20s'")
            assert.equal((await publisher.query(
              `SELECT 1 FROM tenant_health_source_authorities
                WHERE organization_id = $1 AND customer_tenant_id = $2 FOR UPDATE`, keys)).rowCount,
            1, 'the publisher holds the authority it is about to fold')
            assert.deepEqual(await f.committed(f.observer, 0), {
              committed_source_revision: tagged.source_revision, pending_invalidations: '1',
            }, 'and the pending invalidation is still there to contend for')

            await deleter.query('BEGIN')
            await deleter.query("SET LOCAL lock_timeout = '20s'")
            const deletion = deleter.query('DELETE FROM customer_tenants WHERE id = $1',
              [scope.tenantId]).then(result => ({ result }), (error: unknown) => ({ error }))
            await blockedOn(deleterPid, publisherPid)
            // STILL UNCONSUMED while the deletion waits: the corrected
            // tombstone reaches for the authority before any pending row.
            assert.deepEqual(await f.committed(f.observer, 0), {
              committed_source_revision: tagged.source_revision, pending_invalidations: '1',
            }, 'the waiting deletion has not taken the pending row')
            assert.deepEqual(await f.authority(f.observer, 0), before,
              'an independent reader still sees the pre-publication state')

            // The REAL function, at the overlap.
            const begun = await publish(publisher)
            assert.equal(begun.rows[0].authority_found, true)
            assert.equal(begun.rows[0].authority_live, true)
            assert.equal(begun.rows[0].folded, '1',
              'the publication fold completes while the deletion waits')
            assert.equal(begun.rows[0].revision, (BigInt(tagged.source_revision) + 1n).toString())
            assert.deepEqual(await f.authority(f.observer, 0), before,
              'and none of it is visible until it commits')

            await publisher.query('COMMIT')
            const settled = await deletion
            if ('error' in settled && settled.error) throw settled.error
            assert.equal(('result' in settled ? settled.result : undefined)?.rowCount, 1)
            await deleter.query(outcome === 'commit' ? 'COMMIT' : 'ROLLBACK')
          } else {
            await deleter.query('BEGIN')
            assert.equal((await deleter.query('DELETE FROM customer_tenants WHERE id = $1',
              [scope.tenantId])).rowCount, 1)
            await publisher.query('BEGIN')
            const begun = publish(publisher)
              .then(result => ({ result }), (error: unknown) => ({ error }))
            await blockedOn(publisherPid, deleterPid)
            assert.deepEqual(await f.authority(f.observer, 0), before)
            await deleter.query(outcome === 'commit' ? 'COMMIT' : 'ROLLBACK')
            const settled = await begun
            if ('error' in settled && settled.error) throw settled.error
            const row = ('result' in settled ? settled.result : undefined)!.rows[0]
            assert.equal(row.authority_found, true)
            if (outcome === 'commit') {
              // A tombstoned scope is REPORTED, never drained.
              assert.equal(row.authority_live, false)
              assert.equal(row.folded, '0', 'a dead authority is not drained')
            } else {
              assert.equal(row.authority_live, true)
              assert.equal(row.folded, '1', 'the publisher drained the append')
            }
            await publisher.query('COMMIT')
          }

          // ---- THE EXACT COMMITTED STATE ---------------------------------
          const folded = (BigInt(tagged.source_revision) + 1n).toString()
          if (outcome === 'commit') {
            // Either order lands the tombstone exactly one past the effective
            // revision that was visible: publisher-first drains and then the
            // tombstone counts nothing; deletion-first counts the one append.
            const after = await f.authority(f.observer, 0)
            assert.deepEqual(after, {
              incarnation: tagged.incarnation, live: false,
              source_revision: (BigInt(before.source_revision) + 1n).toString(),
              current_snapshot_id: null, current_observation_sequence: '0',
            }, 'exact tombstone')
            assert.deepEqual(await f.committed(f.observer, 0), {
              committed_source_revision: after.source_revision, pending_invalidations: '0',
            }, 'nothing left pending')
            assert.equal((await f.observer.query(
              'SELECT id FROM customer_tenants WHERE id = $1', [scope.tenantId])).rowCount, 0)
          } else {
            // The deletion rolled back; the publisher's fold stands, live.
            assert.deepEqual(await f.authority(f.observer, 0), {
              incarnation: tagged.incarnation, live: true, source_revision: folded,
              current_snapshot_id: null, current_observation_sequence: '0',
            }, "the publisher's fold survives the rolled-back deletion")
            assert.deepEqual(await f.committed(f.observer, 0), {
              committed_source_revision: folded, pending_invalidations: '0',
            })
            assert.equal((await f.observer.query(
              'SELECT id FROM customer_tenants WHERE id = $1', [scope.tenantId])).rowCount, 1)
          }
          assert.deepEqual(await f.authority(f.observer, 1), siblingBefore)
          assert.deepEqual(await f.authority(f.observer, 2), outsideBefore)
        } finally {
          try { await publisher.query('ROLLBACK') } catch { /* already settled */ }
          try { await deleter.query('ROLLBACK') } catch { /* already settled */ }
          await Promise.all([publisher.end(), deleter.end()])
        }
      })
  }
}

for (const outcome of ['commit', 'rollback'] as const) {
  test(`HAW-70 one deletion statement drains zero, one and many pending appends exactly, ${outcome}`,
    { skip: !RUN, timeout: 90_000 }, async context => {
      // THE GROUPED DRAIN, across several scopes in ONE statement.
      //
      // The tombstone consumes its DELETE's RETURNING rows through a grouped
      // per-scope count. An earlier form kept one array element per PENDING
      // INVALIDATION and unnested it only to group, so a single tenant deletion
      // allocated in proportion to a backlog that has no workload cap. This
      // checks the property the grouping has to preserve: each affected scope
      // advances by one plus ITS OWN drained count, zero, one or many, with
      // nothing left pending and no other scope touched.
      const f = await syncStateAuthorityFixture(context)
      const [none, many, outside] = f.scopes
      const one = randomUUID()
      assert.notEqual(none.organizationId, outside.organizationId)
      await f.writer.query(`INSERT INTO customer_tenants
        (id, organization_id, microsoft_tenant_id, updated_at) VALUES ($1, $2, $3, now())`,
      [one, none.organizationId, randomUUID()])
      const state = async (tenantId: string) => (await f.observer.query<{
        incarnation: string; live: boolean; source_revision: string
        committed_source_revision: string; pending_invalidations: string
        current_snapshot_id: string | null; current_observation_sequence: string
      }>(`SELECT incarnation::text, live, source_revision::text,
                 committed_source_revision::text, pending_invalidations::text,
                 current_snapshot_id::text, current_observation_sequence::text
            FROM tenant_health_source_authority_state
           WHERE organization_id = $1 AND customer_tenant_id = $2`,
      [none.organizationId, tenantId])).rows[0]
      const appendFor = (tenantId: string) => f.writer.query(`INSERT INTO sync_states
        (id, organization_id, customer_tenant_id, resource_type, status, updated_at)
        VALUES ($1, $2, $3, $4::"SyncResourceType", 'IDLE', now())`,
      [randomUUID(), none.organizationId, tenantId, 'USERS'])

      // ZERO for the first scope, ONE for the created scope, MANY -- three
      // separate statements, so three separate appends -- for the third.
      await f.tag(0)
      await appendFor(one)
      for (const resource of ['USERS', 'GROUPS', 'DEVICES']) {
        await f.writer.query(`INSERT INTO sync_states
          (id, organization_id, customer_tenant_id, resource_type, status, updated_at)
          VALUES ($1, $2, $3, $4::"SyncResourceType", 'IDLE', now())`,
        [randomUUID(), many.organizationId, many.tenantId, resource])
      }
      const expected = [
        { tenantId: none.tenantId, pending: '0' },
        { tenantId: one, pending: '1' },
        { tenantId: many.tenantId, pending: '3' },
      ]
      const before = new Map<string, Awaited<ReturnType<typeof state>>>()
      for (const scope of expected) {
        const observed = await state(scope.tenantId)
        assert.equal(observed.pending_invalidations, scope.pending,
          `${scope.tenantId}: the fixture must establish exactly this many pending appends`)
        assert.equal(observed.live, true)
        before.set(scope.tenantId, observed)
      }
      const outsideBefore = await f.authority(f.observer, 2)

      // ONE statement, three scopes, three different drain counts.
      await f.writer.query('BEGIN')
      try {
        assert.equal((await f.writer.query('DELETE FROM customer_tenants WHERE id = ANY($1::uuid[])',
          [expected.map(scope => scope.tenantId)])).rowCount, 3)
        for (const scope of expected) {
          const prior = before.get(scope.tenantId)!
          const after = (await f.writer.query<{
            incarnation: string; live: boolean; source_revision: string
            committed_source_revision: string; pending_invalidations: string
            current_snapshot_id: string | null; current_observation_sequence: string
          }>(`SELECT incarnation::text, live, source_revision::text,
                     committed_source_revision::text, pending_invalidations::text,
                     current_snapshot_id::text, current_observation_sequence::text
                FROM tenant_health_source_authority_state
               WHERE organization_id = $1 AND customer_tenant_id = $2`,
          [none.organizationId, scope.tenantId])).rows[0]
          assert.deepEqual(after, {
            incarnation: prior.incarnation, live: false,
            source_revision: (BigInt(prior.committed_source_revision) + 1n
              + BigInt(scope.pending)).toString(),
            committed_source_revision: (BigInt(prior.committed_source_revision) + 1n
              + BigInt(scope.pending)).toString(),
            pending_invalidations: '0',
            current_snapshot_id: null, current_observation_sequence: '0',
          }, `${scope.tenantId}: one plus its own ${scope.pending} drained appends`)
          // And exactly one past the effective revision that was visible.
          assert.equal(after.source_revision,
            (BigInt(prior.source_revision) + 1n).toString(),
            `${scope.tenantId}: exactly one past the effective revision`)
        }
        if (outcome === 'commit') await f.writer.query('COMMIT')
        else await f.writer.query('ROLLBACK')
      } catch (error) {
        await f.writer.query('ROLLBACK')
        throw error
      }

      if (outcome === 'commit') {
        for (const scope of expected) {
          const prior = before.get(scope.tenantId)!
          const after = await state(scope.tenantId)
          assert.equal(after.live, false, scope.tenantId)
          assert.equal(after.pending_invalidations, '0', scope.tenantId)
          assert.equal(after.source_revision,
            (BigInt(prior.source_revision) + 1n).toString(), scope.tenantId)
        }
        assert.equal((await f.observer.query(
          'SELECT id FROM customer_tenants WHERE id = ANY($1::uuid[])',
          [expected.map(scope => scope.tenantId)])).rowCount, 0)
      } else {
        // ROLLBACK restores every scope exactly, pending appends included.
        for (const scope of expected) {
          assert.deepEqual(await state(scope.tenantId), before.get(scope.tenantId),
            `${scope.tenantId}: a rolled-back deletion drains and advances nothing`)
        }
        assert.equal((await f.observer.query(
          'SELECT id FROM customer_tenants WHERE id = ANY($1::uuid[])',
          [expected.map(scope => scope.tenantId)])).rowCount, 3)
      }
      // The other organization's scope is untouched either way.
      assert.deepEqual(await f.authority(f.observer, 2), outsideBefore)
    })
}

test('HAW-70 the inverted lock order really does deadlock, which is why the installed one is checked',
  { skip: !RUN, timeout: 90_000 }, async context => {
    // THE POSITIVE CONTROL for the case above. "No deadlock was observed" is
    // not evidence unless the schedule it rules out is reachable at all, so
    // this models the regression explicitly -- raw statements in the order the
    // counted tombstone used before the correction -- and requires 40P01.
    // Nothing is installed, replaced or dropped; both transactions roll back.
    const f = await syncStateAuthorityFixture(context)
    const scope = f.scopes[0], keys = [scope.organizationId, scope.tenantId]
    await f.tag(0)
    await f.insert(f.writer, 0, 'USERS')
    const before = await f.authority(f.observer, 0)
    const pendingId = (await f.observer.query<{ id: string }>(
      `SELECT id::text FROM tenant_health_source_invalidations
        WHERE organization_id = $1 AND customer_tenant_id = $2`, keys)).rows
    assert.equal(pendingId.length, 1)

    const publisher = new pg.Client({ connectionString: URL!, statement_timeout: 25_000 })
    const inverted = new pg.Client({ connectionString: URL!, statement_timeout: 25_000 })
    await publisher.connect()
    try {
      await inverted.connect()
      for (const client of [publisher, inverted]) {
        await client.query('BEGIN')
        await client.query("SET LOCAL lock_timeout = '20s'")
        const detector = (await client.query<{ milliseconds: number }>(
          "SELECT (EXTRACT(epoch FROM current_setting('deadlock_timeout')::interval) * 1000)::float8 AS milliseconds"
        )).rows[0].milliseconds
        assert.ok(detector > 0 && detector <= 5_000, 'deadlock detection must precede the fixture timeout')
      }
      // P takes the authority, as the publisher does.
      assert.equal((await publisher.query(`SELECT 1 FROM tenant_health_source_authorities
        WHERE organization_id = $1 AND customer_tenant_id = $2 FOR UPDATE`, keys)).rowCount, 1)
      // D takes the pending row FIRST, as the inverted tombstone did.
      assert.equal((await inverted.query(`SELECT 1 FROM tenant_health_source_invalidations
        WHERE id = $1::bigint FOR UPDATE`, [pendingId[0].id])).rowCount, 1)
      // Now each wants what the other holds.
      const pWants = inverted.query(`UPDATE tenant_health_source_authorities
        SET source_revision = source_revision + 1
        WHERE organization_id = $1 AND customer_tenant_id = $2`, keys)
        .then(result => ({ result }), (error: unknown) => ({ error }))
      const dWants = publisher.query(`DELETE FROM tenant_health_source_invalidations
        WHERE organization_id = $1 AND customer_tenant_id = $2`, keys)
        .then(result => ({ result }), (error: unknown) => ({ error }))
      const outcomes = await Promise.all([pWants, dWants])
      const failed = outcomes.filter(outcome => 'error' in outcome && outcome.error !== undefined)
      assert.equal(failed.length, 1, 'exactly one participant must be the deadlock victim')
      assert.ok(sqlState('40P01')((failed[0] as { error: unknown }).error),
        'a lock or statement timeout is not deadlock evidence')
      await Promise.all([publisher.query('ROLLBACK'), inverted.query('ROLLBACK')])
      assert.deepEqual(await f.authority(f.observer, 0), before,
        'neither modelled transaction leaves committed state')
    } finally {
      try { await publisher.query('ROLLBACK') } catch { /* settled */ }
      try { await inverted.query('ROLLBACK') } catch { /* settled */ }
      await Promise.all([publisher.end(), inverted.end()])
    }
  })

test('HAW-70 organization deletion discards exactly its own pending appends without a parent lock',
  { skip: !RUN, timeout: 60_000 }, async context => {
    // The append log carries NO foreign key, so this trigger is what keeps the
    // table free of rows for a deleted organization. It replaced an
    // ON DELETE CASCADE whose referencing INSERT took a FOR KEY SHARE lock on
    // the parent organization row -- the lock that put an appending source
    // writer and a concurrent organization deletion into a real 40P01 cycle in
    // the registered run. So this witness has to establish both halves: that
    // the append no longer needs the parent row, and that the cleanup it
    // replaced still happens exactly, atomically and only for the right scope.
    const f = await syncStateAuthorityFixture(context)
    const [first, sibling, other] = f.scopes
    assert.notEqual(first.organizationId, other.organizationId)
    const pending = async (client: pg.Client, organizationId: string) => (await client.query<{
      customer_tenant_id: string; source_table: string
    }>(`SELECT customer_tenant_id::text, source_table
          FROM tenant_health_source_invalidations WHERE organization_id = $1
          ORDER BY customer_tenant_id, id`, [organizationId])).rows

    // One append in each organization, through the real invalidators.
    await f.insert(f.writer, 0, 'USERS')
    await f.insert(f.writer, 2, 'USERS')
    assert.deepEqual(await pending(f.observer, first.organizationId),
      [{ customer_tenant_id: first.tenantId, source_table: 'sync_states' }])
    assert.deepEqual(await pending(f.observer, other.organizationId),
      [{ customer_tenant_id: other.tenantId, source_table: 'sync_states' }])
    const otherBefore = await f.authority(f.observer, 2)
    const otherPending = await f.committed(f.observer, 2)

    // THE APPEND MUST NOT NEED THE PARENT ROW. The deleter takes the
    // organization row exclusively and then blocks on a child row the writer
    // holds; the writer then appends. Under the dropped foreign key this is the
    // exact ordering that deadlocked.
    const deleter = new pg.Client({ connectionString: URL!, statement_timeout: 20_000 })
    await deleter.connect()
    try {
      const held = randomUUID()
      await f.insert(f.writer, 0, 'GROUPS', held)
      await f.tag(0)
      const heldState = await f.authority(f.observer, 0)
      await f.writer.query('BEGIN')
      await f.writer.query("SET LOCAL lock_timeout = '15s'")
      assert.equal((await f.writer.query('SELECT id FROM sync_states WHERE id = $1 FOR UPDATE',
        [held])).rowCount, 1)

      await deleter.query('BEGIN')
      await deleter.query("SET LOCAL lock_timeout = '18s'")
      const writerPid = (await f.writer.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid
      const deleterPid = (await deleter.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid
      const deletion = deleter.query('DELETE FROM organizations WHERE id = $1', [first.organizationId])
        .then(result => ({ result }), (error: unknown) => ({ error }))
      const deadline = Date.now() + 8_000
      let blocked = false
      while (Date.now() < deadline) {
        if ((await f.writer.query<{ blocked: boolean }>(
          'SELECT $1::int = ANY(pg_blocking_pids($2::int)) AS blocked', [writerPid, deleterPid])
        ).rows[0].blocked) { blocked = true; break }
        await delay(25)
      }
      assert.equal(blocked, true, 'the organization DELETE must reach the child row the writer holds')

      // The append runs here, with the deleter already holding the parent row
      // exclusively. No 40P01, and no wait either.
      assert.equal((await f.writer.query(
        "UPDATE sync_states SET status = 'SUCCEEDED' WHERE id = $1", [held])).rowCount, 1)
      assert.deepEqual(await f.authority(f.writer, 0), f.invalidated(heldState))
      await f.writer.query('COMMIT')

      const outcome = await deletion
      if ('error' in outcome && outcome.error) throw outcome.error
      assert.equal(('result' in outcome ? outcome.result : undefined)?.rowCount, 1)

      // Inside the deleting transaction: this organization's log rows are gone
      // and the other organization's are untouched.
      assert.deepEqual(await pending(deleter, first.organizationId), [])
      assert.deepEqual(await pending(deleter, other.organizationId),
        [{ customer_tenant_id: other.tenantId, source_table: 'sync_states' }])
      // ROLLBACK restores them: the discard is part of the deletion, not a
      // separate committed effect.
      await deleter.query('ROLLBACK')
      assert.equal((await pending(f.observer, first.organizationId)).length > 0, true,
        'a rolled-back organization deletion discards nothing')
      assert.equal((await f.observer.query('SELECT id FROM organizations WHERE id = $1',
        [first.organizationId])).rowCount, 1)

      // And committed: no orphan row survives for the deleted organization,
      // its authorities are gone with it, and the other organization keeps both.
      await deleter.query('BEGIN')
      assert.equal((await deleter.query('DELETE FROM organizations WHERE id = $1',
        [first.organizationId])).rowCount, 1)
      await deleter.query('COMMIT')
      assert.deepEqual(await pending(f.observer, first.organizationId), [])
      assert.equal((await f.observer.query(`SELECT 1 FROM tenant_health_source_authorities
        WHERE organization_id = $1`, [first.organizationId])).rowCount, 0)
      assert.equal(await f.authority(f.observer, 0), undefined)
      assert.equal(await f.authority(f.observer, 1), undefined)
      assert.deepEqual(await pending(f.observer, other.organizationId),
        [{ customer_tenant_id: other.tenantId, source_table: 'sync_states' }])
      assert.deepEqual(await f.authority(f.observer, 2), otherBefore)
      assert.deepEqual(await f.committed(f.observer, 2), otherPending)
      void sibling
    } finally {
      try { await f.writer.query('ROLLBACK') } finally {
        try { await deleter.query('ROLLBACK') } finally { await deleter.end() }
      }
    }
  })

test('HAW-70 modeled license invalidation placement exposes the multi-row direct-writer lock cycle',
  { skip: !RUN, timeout: 60_000 }, async context => {
    // Explicit client-side simulation of a proposed AFTER-trigger position.
    // Real source/authority locks, but no trigger installation, collector call,
    // ordering correction, parent-deletion or production deadlock claim.
    const f = await syncStateAuthorityFixture(context)
    const direct = new pg.Client({ connectionString: URL!, statement_timeout: 25_000 })
    const scope = f.scopes[0], rowIds = Array.from({ length: 4 }, () => randomUUID())
    const organizations = [...new Set(f.scopes.map(s => s.organizationId))]
    const advisoryKey = `hawkview:snapshot:${scope.tenantId}:LICENSES`
    const licenseTriggers = async () => (await f.observer.query(`SELECT tgname, pg_get_triggerdef(oid) AS definition
      FROM pg_trigger WHERE tgrelid = 'public.tenant_licenses'::regclass AND NOT tgisinternal ORDER BY tgname`)).rows
    const read = async () => {
      const authorities = []
      for (let i = 0; i < f.scopes.length; i++) authorities.push(await f.authority(f.observer, i))
      return {
        licenses: (await f.observer.query(`SELECT to_jsonb(l) AS row FROM tenant_licenses l
          WHERE organization_id = ANY($1::uuid[]) ORDER BY id`, [organizations])).rows,
        histories: (await f.observer.query(`SELECT to_jsonb(h) AS row FROM tenant_health_snapshots h
          WHERE organization_id = ANY($1::uuid[]) ORDER BY id`, [organizations])).rows,
        authorities,
      }
    }
    const updateLicense = (client: pg.Client, id: string, marker: string) => client.query(
      'UPDATE tenant_licenses SET service_plans = $1::jsonb WHERE id = $2 AND organization_id = $3',
      [JSON.stringify([{ witness: marker }]), id, scope.organizationId])
    const invalidate = (client: pg.Client) => client.query(`UPDATE tenant_health_source_authorities
      SET source_revision = source_revision + 1, current_snapshot_id = NULL, current_observation_sequence = 0
      WHERE organization_id = $1 AND customer_tenant_id = $2 AND live`, [scope.organizationId, scope.tenantId])
    // EACH MODELLED STATEMENT PAIR ADVANCES THE EFFECTIVE REVISION TWICE, and
    // saying so is the point rather than an inconvenience: the INSTALLED
    // invalidator appends one invalidation for the license UPDATE, and this
    // model's own client-side authority UPDATE adds a second, row-locking one
    // on top. Collapsing them to a single expected step would hide exactly the
    // extra row-updating invalidation whose lock this witness exists to expose.
    const modelled = (state: Awaited<ReturnType<typeof f.authority>>, pairs: number) => {
      let projected = state
      for (let step = 0; step < pairs * 2; step++) projected = f.invalidated(projected)
      return projected
    }
    const begin = async (client: pg.Client) => {
      await client.query('BEGIN')
      // Cover both 4s observation windows plus the <=5s detector and margin.
      // Fixture timeouts bound failed synchronization; they are never acceptance.
      await client.query("SET LOCAL statement_timeout = '25s'")
      await client.query("SET LOCAL lock_timeout = '20s'")
      const detector = (await client.query<{ milliseconds: number }>(
        "SELECT (EXTRACT(epoch FROM current_setting('deadlock_timeout')::interval) * 1000)::float8 AS milliseconds"
      )).rows[0].milliseconds
      assert.ok(detector > 0 && detector <= 5_000, 'Deadlock detection must precede fixture timeouts')
    }
    let pendingDirect: ReturnType<typeof captureSnapshotRaceQuery> | undefined
    let pendingCollector: ReturnType<typeof captureSnapshotRaceQuery> | undefined
    await direct.connect()
    try {
      // The premise is no longer "no license invalidator exists": 20261130190200
      // installed one. It is that the INSTALLED invalidator does not take the
      // authority row lock, so the cycle below is produced entirely by this
      // model's own client-side authority UPDATE and not by a trigger. If an
      // installed trigger ever updated the authority again, this assertion
      // fails and the model stops being a model.
      const installedLicenseTriggers = await licenseTriggers()
      assert.deepEqual(installedLicenseTriggers.map(row => row.tgname).sort(), [
        'tenant_health_license_delete_invalidate',
        'tenant_health_license_insert_invalidate',
        'tenant_health_license_update_invalidate',
        'tenant_health_refuse_truncate',
      ])
      for (const row of installedLicenseTriggers) {
        assert.doesNotMatch(String(row.definition),
          /tenant_health_invalidate_on_(audit|sync_state|input_snapshot)_change/)
      }
      const appendOnly = (await f.observer.query<{ body: string }>(
        `SELECT prosrc AS body FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'public'
            AND p.proname = 'tenant_health_invalidate_on_tenant_input_change'`)).rows
      assert.equal(appendOnly.length, 1)
      assert.doesNotMatch(appendOnly[0].body, /UPDATE public\.tenant_health_source_authorities/,
        'the installed license invalidator must append, never lock the authority row')
      for (let i = 0; i < rowIds.length; i++) {
        const rowScope = f.scopes[i < 2 ? 0 : i - 1]
        await f.writer.query(`INSERT INTO tenant_licenses
          (id, organization_id, customer_tenant_id, microsoft_sku_id, sku_part_number, service_plans, updated_at)
          VALUES ($1, $2, $3, $4, 'HAW70_MODELED_CYCLE', '[{"witness":"baseline"}]'::jsonb, now())`,
        [rowIds[i], rowScope.organizationId, rowScope.tenantId, randomUUID()])
      }
      // RE-TAG AFTER SEEDING. Each baseline license INSERT is itself a
      // participating input write, so it appends and the folding view hides the
      // pointer. The precondition this witness needs is a POINTED scope, so the
      // seeded appends are folded through the publisher first -- the same
      // boundary production uses -- rather than the precondition being relaxed.
      for (let index = 0; index < f.scopes.length; index++) await f.tag(index)
      const before = await read()
      assert.equal(before.licenses.length, 4)
      assert.ok(before.authorities.every(a => a.live && a.current_snapshot_id !== null))
      for (let index = 0; index < f.scopes.length; index++) {
        assert.equal((await f.committed(f.observer, index)).pending_invalidations, '0',
          'the modeled cycle starts from a fully folded scope')
      }
      const { writerPid: collectorPid, deleterPid: directPid } = await snapshotRacePids(f.writer, f.observer, direct)

      await begin(f.writer)
      await f.writer.query('SELECT pg_advisory_xact_lock(hashtext($1))', [advisoryKey])
      assert.equal((await updateLicense(f.writer, rowIds[0], 'collector-first')).rowCount, 1)
      assert.equal((await invalidate(f.writer)).rowCount, 1)
      assert.deepEqual(await f.authority(f.writer, 0), modelled(before.authorities[0], 1))
      assert.deepEqual(await read(), before, 'The first source and authority changes are not committed')

      await begin(direct)
      assert.equal((await direct.query<{ acquired: boolean }>(
        'SELECT pg_try_advisory_xact_lock(hashtext($1)) AS acquired', [advisoryKey])).rows[0].acquired, false,
      'A cooperating collector would wait; the direct DML path proceeds without this lock')
      assert.equal((await updateLicense(direct, rowIds[1], 'direct-second')).rowCount, 1)
      pendingDirect = captureSnapshotRaceQuery(invalidate(direct))
      await assertSnapshotRaceBlocks(f.observer, collectorPid, directPid)

      // Prove the second source-row edge before starting the detector race.
      // Rolling back this savepoint preserves A's earlier source/authority locks.
      await f.writer.query('SAVEPOINT second_license_probe')
      await assert.rejects(f.writer.query('SELECT id FROM tenant_licenses WHERE id = $1 FOR UPDATE NOWAIT',
        [rowIds[1]]), sqlState('55P03'))
      await f.writer.query('ROLLBACK TO SAVEPOINT second_license_probe')
      await f.writer.query('RELEASE SAVEPOINT second_license_probe')
      await assertSnapshotRaceBlocks(f.observer, collectorPid, directPid)
      assert.deepEqual(await read(), before)

      pendingCollector = captureSnapshotRaceQuery(updateLicense(f.writer, rowIds[1], 'collector-second'))
      const outcomes = await Promise.all([pendingCollector, pendingDirect])
      const failed = outcomes.filter(outcome => outcome.error !== undefined)
      const succeeded = outcomes.filter(outcome => outcome.error === undefined)
      assert.equal(failed.length, 1, 'Exactly one cycle participant must be a deadlock victim')
      assert.ok(sqlState('40P01')(failed[0].error), 'Lock/statement timeout is not deadlock evidence')
      assert.equal(failed[0].result, undefined)
      assert.equal(succeeded.length, 1)
      assert.equal(succeeded[0].result?.rowCount, 1)
      // PostgreSQL may choose either victim. Never commit the surviving attempt.
      await Promise.all([f.writer.query('ROLLBACK'), direct.query('ROLLBACK')])
      assert.deepEqual(await read(), before, 'Both attempts, including the survivor, leave no committed change')

      await f.observer.query('BEGIN')
      try {
        assert.equal((await f.observer.query<{ acquired: boolean }>(
          'SELECT pg_try_advisory_xact_lock(hashtext($1)) AS acquired', [advisoryKey])).rows[0].acquired, true)
        assert.equal((await f.observer.query(`SELECT id FROM tenant_licenses
          WHERE organization_id = ANY($1::uuid[]) ORDER BY id FOR UPDATE NOWAIT`, [organizations])).rowCount, 4)
        assert.equal((await f.observer.query(`SELECT customer_tenant_id FROM tenant_health_source_authorities
          WHERE organization_id = ANY($1::uuid[]) ORDER BY organization_id, customer_tenant_id FOR UPDATE NOWAIT`,
        [organizations])).rowCount, 3)
      } finally { await f.observer.query('ROLLBACK') }

      // Positive control: the same source/authority operations work without a
      // competitor. This remains rollback-only, not a successful collector.
      await begin(f.writer)
      for (const id of rowIds.slice(0, 2)) {
        assert.equal((await updateLicense(f.writer, id, 'serialized-control')).rowCount, 1)
        assert.equal((await invalidate(f.writer)).rowCount, 1)
      }
      assert.deepEqual(await f.authority(f.writer, 0), modelled(before.authorities[0], 2))
      assert.deepEqual(await read(), before)
      await f.writer.query('ROLLBACK')
      assert.deepEqual(await read(), before)
      assert.deepEqual((await licenseTriggers()).map(row => row.tgname).sort(),
        installedLicenseTriggers.map(row => row.tgname).sort(),
        'the model installs and drops nothing')
    } finally {
      // Before A's second statement exists, A is the known blocker: release it
      // first. Once both are queued, server timeouts bound failure cleanup;
      // captured outcomes prevent an unhandled rejection from skipping rollback.
      try {
        if (!pendingCollector) await f.writer.query('ROLLBACK')
        await Promise.all([pendingCollector, pendingDirect])
      } finally {
        try { await Promise.all([f.writer.query('ROLLBACK'), direct.query('ROLLBACK')]) }
        finally { await direct.end() }
      }
    }
  })

for (const deleteTarget of ['tenant', 'organization'] as const) {
  test(`HAW-70 snapshot insert/upsert before ${deleteTarget} deletion preserves writer and deletion commit boundaries`,
    { skip: !RUN, timeout: 120_000 }, async context => {
      for (const variant of snapshotRaceVariants) {
        for (const writerOutcome of ['commit', 'rollback'] as const) {
          for (const deleteOutcome of ['commit', 'rollback'] as const) {
            await context.test(`${variant.name}, source ${writerOutcome}, parent ${deleteOutcome}`,
              { timeout: 15_000 }, async subcontext => {
                const f = await snapshotParentRaceFixture(subcontext, variant, deleteTarget)
                const deleter = new pg.Client({ connectionString: URL!, statement_timeout: 10_000 })
                let pendingDelete: ReturnType<typeof captureSnapshotRaceQuery> | undefined
                await deleter.connect()
                try {
                  const pids = await snapshotRacePids(f.writer, f.observer, deleter)
                  await f.writer.query('BEGIN')
                  assert.equal((await f.write()).rowCount, 1)
                  const written = await f.read(f.writer)
                  f.assertWritten(written)
                  assert.deepEqual(await f.read(f.observer), f.before)
                  await deleter.query('BEGIN')
                  await deleter.query("SET LOCAL lock_timeout = '8s'")
                  pendingDelete = captureSnapshotRaceQuery(f.deleteParent(deleter))
                  await assertSnapshotRaceBlocks(f.observer, pids.writerPid, pids.deleterPid)
                  assert.deepEqual(await f.read(f.observer), f.before)
                  await f.writer.query(writerOutcome === 'commit' ? 'COMMIT' : 'ROLLBACK')
                  const deletion = await pendingDelete
                  if (deletion.error) throw deletion.error
                  assert.equal(deletion.result?.rowCount, 1)
                  const visibleWriterState = writerOutcome === 'commit' ? written : f.before
                  const deleted = await f.read(deleter)
                  f.assertDeleted(deleted, visibleWriterState)
                  assert.deepEqual(await f.read(f.observer), visibleWriterState,
                    'Only the resolved writer transaction is visible while deletion is uncommitted')
                  await deleter.query(deleteOutcome === 'commit' ? 'COMMIT' : 'ROLLBACK')
                  assert.deepEqual(await f.read(f.observer), deleteOutcome === 'commit' ? deleted : visibleWriterState)
                } finally {
                  // The writer is the known blocker in this schedule. Release
                  // it before awaiting the queued DELETE or fixture cleanup.
                  await f.writer.query('ROLLBACK')
                  if (pendingDelete) await pendingDelete
                  await deleter.query('ROLLBACK')
                  await deleter.end()
                }
              })
          }
        }
      }
    })

  test(`HAW-70 snapshot insert/upsert after uncommitted ${deleteTarget} deletion rejects removed parents and preserves rollback`,
    { skip: !RUN, timeout: 120_000 }, async context => {
      for (const variant of snapshotRaceVariants) {
        for (const outcome of ['parent commits', 'parent rolls back, source commits', 'both roll back'] as const) {
          await context.test(`${variant.name}, ${outcome}`, { timeout: 15_000 }, async subcontext => {
            const f = await snapshotParentRaceFixture(subcontext, variant, deleteTarget)
            const deleter = new pg.Client({ connectionString: URL!, statement_timeout: 10_000 })
            let pendingWrite: ReturnType<typeof captureSnapshotRaceQuery> | undefined
            await deleter.connect()
            try {
              const pids = await snapshotRacePids(f.writer, f.observer, deleter)
              await deleter.query('BEGIN')
              assert.equal((await f.deleteParent(deleter)).rowCount, 1)
              const deleted = await f.read(deleter)
              f.assertDeleted(deleted, f.before)
              assert.deepEqual(await f.read(f.observer), f.before)
              await f.writer.query('BEGIN')
              pendingWrite = captureSnapshotRaceQuery(f.write())
              await assertSnapshotRaceBlocks(f.observer, pids.deleterPid, pids.writerPid)
              assert.deepEqual(await f.read(f.observer), f.before)
              await deleter.query(outcome === 'parent commits' ? 'COMMIT' : 'ROLLBACK')
              const write = await pendingWrite
              if (outcome === 'parent commits') {
                assert.ok(sqlState('23503')(write.error) && write.error instanceof Error)
                assert.ok('table' in write.error && write.error.table === 'tenant_entra_snapshots',
                  'The refused write must fail the snapshot parent FK, not unrelated fixture setup')
                assert.equal(write.result, undefined)
                await f.writer.query('ROLLBACK')
                assert.deepEqual(await f.read(f.observer), deleted)
              } else {
                if (write.error) throw write.error
                assert.equal(write.result?.rowCount, 1)
                const written = await f.read(f.writer)
                f.assertWritten(written)
                assert.deepEqual(await f.read(f.observer), f.before,
                  'Parent rollback does not make the still-uncommitted snapshot write visible')
                await f.writer.query(outcome === 'both roll back' ? 'ROLLBACK' : 'COMMIT')
                assert.deepEqual(await f.read(f.observer), outcome === 'both roll back' ? f.before : written)
              }
            } finally {
              // Reverse the release order: this schedule's completed but
              // uncommitted parent deletion is the source statement's blocker.
              await deleter.query('ROLLBACK')
              if (pendingWrite) await pendingWrite
              await f.writer.query('ROLLBACK')
              await deleter.end()
            }
          })
        }
      }
    })
}

// Alphabetical, because the query below orders by name. The two writers added
// by 20261130190200 belong here: they are invoker-side trigger functions that
// touch the authority scope, so the same prosecdef and row_security guards must
// hold for them, and leaving them out would have let two new writers escape the
// only assertion that checks those settings.
// EVERY `row_security = off` function the protocol installs, not only the
// invalidators. The append log's own statement guard and the organization
// discard run in the same write paths and carry the same setting, so leaving
// them out meant their owner, ACL, body and settings were never asserted --
// and, worse, that the negative controls below reset only PART of the path they
// claim to disarm. The registered physical run found that: seven restricted
// cases failed because the append raised from the headroom guard the control
// had not reset.
/**
 * THE EIGHT RELATIONS whose writes may appear as an append's `source_table`.
 * Used to check that every ledger entry names a registered input source, so a
 * stray or renamed writer shows up as an unregistered append rather than being
 * absorbed into a count.
 */
const HAW70_REGISTERED_INPUT_RELATIONS: readonly string[] = [
  'customer_tenants', 'directory_audit_logs', 'm365_activity_subscriptions',
  'sync_states', 'tenant_collection_field_states', 'tenant_connections',
  'tenant_entra_snapshots', 'tenant_licenses',
]

/**
 * THE APPEND LEDGER IS CUMULATIVE, so only DIFFERENCES mean anything.
 *
 * Nothing folds these fixtures' pending rows, so every append a case makes
 * stays in `tenant_health_source_invalidations` for the rest of that fixture's
 * life. An ABSOLUTE per-source tally is therefore only correct for the FIRST
 * collection of a run, and adding a whole absolute tally to an earlier
 * effective revision double-counts everything that came before it. Repeated
 * collections, retries and replays are exactly the cases this fixture exists
 * to cover, so the expectations below are stated as per-run deltas against the
 * state captured at the start of that step.
 */
type AppendLedger = readonly { source_table: string; appended: string }[]
const ledgerDelta = (before: AppendLedger, after: AppendLedger): AppendLedger => {
  const baseline = new Map(before.map(row => [row.source_table, BigInt(row.appended)]))
  const delta: { source_table: string; appended: string }[] = []
  for (const row of after) {
    const moved = BigInt(row.appended) - (baseline.get(row.source_table) ?? 0n)
    assert.ok(moved >= 0n,
      `${row.source_table}: an append ledger can only grow between folds, saw ${moved}`)
    if (moved > 0n) delta.push({ source_table: row.source_table, appended: moved.toString() })
  }
  for (const [table, count] of baseline) {
    assert.ok(after.some(row => row.source_table === table) || count === 0n,
      `${table}: appends disappeared without a fold`)
  }
  return delta.sort((left, right) => (left.source_table < right.source_table ? -1
    : left.source_table > right.source_table ? 1 : 0))
}
const ledgerTotal = (ledger: AppendLedger): bigint =>
  ledger.reduce((total, row) => total + BigInt(row.appended), 0n)

/**
 * A DIAGNOSTIC MUST NOT BECOME THE FAILURE. `JSON.stringify` throws
 * "Do not know how to serialize a BigInt", and the incident payloads these
 * witnesses print carry revision values as BigInt -- so the capture I added to
 * read the refusal reason REPLACED it with a TypeError from inside
 * `publishIncident`, which is exactly what the registered run at f1b7899
 * reported for the publication witness. Serialize through this instead.
 */
const safeJson = (value: unknown): string => {
  try {
    return JSON.stringify(value, (_key, entry) =>
      typeof entry === 'bigint' ? `${entry}n` : entry) ?? 'undefined'
  } catch (error) {
    return `<unserializable: ${(error as Error).name}>`
  }
}

const healthGuardFunctions = [
  'tenant_health_assert_fold_headroom',
  'tenant_health_authorize_on_tenant_insert',
  'tenant_health_discard_on_organization_delete',
  'tenant_health_invalidate_on_audit_change',
  'tenant_health_invalidate_on_input_snapshot_change',
  'tenant_health_invalidate_on_sync_state_change',
  'tenant_health_invalidate_on_tenant_input_change',
  'tenant_health_invalidate_on_tenant_update',
  'tenant_health_tombstone_on_tenant_delete',
] as const

/**
 * THE APPEND PATH HAS TWO GUARDS, so a control that disarms one disarms half a
 * path. An invalidator's INSERT into the append log fires
 * `tenant_health_assert_fold_headroom`, which also runs `row_security = off`
 * and also reads the authority, so an RLS-subject writer is refused there even
 * when the invalidator itself has been reset. Resetting both is what makes the
 * "unguarded body commits a stale source write while invalidating nothing"
 * control REACHABLE; it does not weaken it, because the whole point is that row
 * level security still hides the authority the append is filtered on.
 */
const pathGuards = (fn: string) => [fn, 'tenant_health_assert_fold_headroom']
const resetPathGuards = async (client: pg.Client, fn: string) => {
  for (const guard of pathGuards(fn)) {
    await client.query(`ALTER FUNCTION public.${guard}() RESET row_security`)
  }
}
const restorePathGuards = async (client: pg.Client, fn: string) => {
  for (const guard of pathGuards(fn)) {
    await client.query(`ALTER FUNCTION public.${guard}() SET row_security = off`)
  }
}

async function healthFunctionSettings(client: pg.Client) {
  return (await client.query(`SELECT p.proname, p.prosecdef, p.proowner::text,
      p.proacl::text, md5(p.prosrc) AS body_digest,
      ARRAY(SELECT setting FROM unnest(p.proconfig) AS setting ORDER BY setting) AS settings
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = ANY($1::text[]) AND p.pronargs = 0
    ORDER BY p.proname`, [healthGuardFunctions])).rows
}

// A synthetic effective-role probe, not proof that a production login cannot
// SET/RESET ROLE. All role/policy changes are confined to registered CI fixtures.
async function withRestrictedHealthWriter(
  f: Awaited<ReturnType<typeof syncStateAuthorityFixture>>,
  table: 'directory_audit_logs' | 'sync_states' | 'customer_tenants' | 'tenant_entra_snapshots',
  run: (beginRestricted: (sourcePolicy?: boolean) => Promise<void>, role: string) => Promise<void>,
  sourceOrganizations: readonly string[] = [f.scopes[0].organizationId],
) {
  const role = `haw70_rls_${randomUUID().replaceAll('-', '')}`
  const policy = `${role}_source`
  assert.ok(sourceOrganizations.includes(f.scopes[0].organizationId))
  for (const org of sourceOrganizations) assert.ok(f.scopes.some(scope => scope.organizationId === org))
  const policyOrganizations = [...new Set(sourceOrganizations)].map(org => `'${org}'::uuid`).join(', ')
  const settings = await healthFunctionSettings(f.writer)
  assert.deepEqual(settings.map(row => row.proname), healthGuardFunctions)
  for (const row of settings) {
    // The organization discard alone runs with its owner's rights, with
    // pg_temp searched last; every other guard runs as its invoker.
    const ownerRights = row.proname === 'tenant_health_discard_on_organization_delete'
    assert.equal(row.prosecdef, ownerRights, row.proname)
    assert.deepEqual(row.settings, ['row_security=off',
      ownerRights ? 'search_path=pg_catalog, pg_temp' : 'search_path=pg_catalog'], row.proname)
  }
  const beginRestricted = async (sourcePolicy = true) => {
    await f.writer.query('BEGIN')
    await f.writer.query("SET LOCAL lock_timeout = '2s'")
    await f.writer.query('SET LOCAL row_security = on')
    if (!sourcePolicy) await f.writer.query(`DROP POLICY "${policy}" ON public.${table}`)
    await f.writer.query(`SET LOCAL ROLE "${role}"`)
    const identities = (await f.writer.query(`SELECT current_user AS effective_role,
        r.rolsuper, r.rolbypassrls, r.rolinherit, r.rolcanlogin,
        pg_has_role(current_user, c.relowner, 'USAGE') AS owner_rights,
        row_security_active(c.oid) AS rls_active
      FROM pg_roles r CROSS JOIN pg_class c
      WHERE r.rolname = current_user
        AND c.oid IN ($1::regclass, 'public.tenant_health_source_authorities'::regclass)`,
    [`public.${table}`])).rows
    assert.equal(identities.length, 2)
    for (const row of identities) assert.deepEqual(row, {
      effective_role: role, rolsuper: false, rolbypassrls: false, rolinherit: false,
      rolcanlogin: false, owner_rights: false, rls_active: true,
    })
  }
  try {
    await f.writer.query('BEGIN')
    await f.writer.query(`CREATE ROLE "${role}" NOLOGIN NOSUPERUSER NOBYPASSRLS
      NOINHERIT NOCREATEDB NOCREATEROLE NOREPLICATION`)
    await f.writer.query(`GRANT USAGE ON SCHEMA public TO "${role}"`)
    await f.writer.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON public.${table} TO "${role}"`)
    await f.writer.query(`GRANT SELECT, INSERT, UPDATE ON public.tenant_health_source_authorities TO "${role}"`)
    // THE APPEND LOG IS GRANTED FOR THE SAME REASON THE AUTHORITY TABLE IS.
    //
    // After 20261130190300 the participating invalidators append, so an
    // unguarded body reaches `tenant_health_source_invalidations` as well.
    // Without these grants the negative control below would stop on a plain
    // table ACL error, and the thing it exists to demonstrate -- that an
    // RLS-subject writer commits a source change while SILENTLY invalidating
    // nothing, because row level security hides the authority its append is
    // filtered on -- would never be reached. Granting them is what makes the
    // control discriminating: if RLS did not hide the authority, the append
    // would succeed and the witness would see the invalidation.
    //
    // This is a role created and dropped inside this fixture. No production
    // grant is widened, and the folding view stays granted to nobody.
    await f.writer.query(`GRANT SELECT, INSERT, UPDATE, DELETE
      ON public.tenant_health_source_invalidations TO "${role}"`)
    await f.writer.query(`GRANT USAGE
      ON SEQUENCE public.tenant_health_source_invalidations_id_seq TO "${role}"`)
    // AND THE RESERVE FUNCTION THE HEADROOM GUARD CALLS. With the guard's own
    // row_security reset, the append statement is issued and its AFTER INSERT
    // statement trigger runs, which calls
    // `tenant_health_fold_headroom_reserve()`. Without EXECUTE the control
    // stopped there on a FUNCTION ACL -- the registered run measured
    // "permission denied for function tenant_health_fold_headroom_reserve"
    // seven times -- and never reached the row-level-security behaviour it
    // exists to demonstrate. Fixture-only, and dropped with the role.
    await f.writer.query(`GRANT EXECUTE
      ON FUNCTION public.tenant_health_fold_headroom_reserve() TO "${role}"`)
    // UUID and identifiers are generated in this fixture, never caller input.
    await f.writer.query(`CREATE POLICY "${policy}" ON public.${table} FOR ALL TO "${role}"
      USING (organization_id IN (${policyOrganizations}))
      WITH CHECK (organization_id IN (${policyOrganizations}))`)
    await f.writer.query('COMMIT')
    await run(beginRestricted, role)
  } finally {
    await f.writer.query('ROLLBACK')
    await f.writer.query('RESET ROLE')
    if ((await f.writer.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role])).rowCount) {
      await f.writer.query(`DROP POLICY IF EXISTS "${policy}" ON public.${table}`)
      await f.writer.query(`REVOKE ALL ON public.${table}, public.tenant_health_source_authorities,
        public.tenant_health_source_invalidations FROM "${role}"`)
      await f.writer.query(`REVOKE ALL
        ON SEQUENCE public.tenant_health_source_invalidations_id_seq FROM "${role}"`)
      await f.writer.query(`REVOKE ALL
        ON FUNCTION public.tenant_health_fold_headroom_reserve() FROM "${role}"`)
      await f.writer.query(`REVOKE ALL ON SCHEMA public FROM "${role}"`)
      await f.writer.query(`DROP ROLE "${role}"`)
    }
    assert.deepEqual(await healthFunctionSettings(f.writer), settings,
      'Negative controls must not commit weaker function settings or change bodies/owners/ACLs')
  }
}

function authorityRlsError(functionName: typeof healthGuardFunctions[number]) {
  return (error: unknown): boolean => {
    assert.ok(sqlState('42501')(error))
    assert.ok(error instanceof Error)
    // EITHER PROTOCOL TABLE IS CORRECT, and which one appears is not this
    // control's business. An appending invalidator reaches the append log and
    // the authority table in ONE statement, and `row_security = off` raises
    // during rewrite on whichever RLS-dependent relation the rewriter resolves
    // first. Both relations are private to this protocol and carry RLS with no
    // policies, so binding the error CLASS plus the ORIGIN function is the
    // precise claim; binding a relation name would bind the rewrite order.
    assert.match(error.message,
      /row-level security.*tenant_health_source_(authorities|invalidations)/)
    assert.ok('where' in error && String(error.where).includes(`${functionName}()`),
      'The intended authority-writing trigger must reject, not an unrelated source ACL/policy')
    return true
  }
}

/**
 * A DELETE PATH REFUSES AT ITS PARENT READ. Each statement-level DELETE path
 * leaves out a scope whose organization the same statement deleted, by reading
 * `public.organizations` before it names any protocol object. That read runs
 * with `row_security = off`, so a role row level security applies to is
 * refused there whatever its grants or policies ('rls'): PostgreSQL checks row
 * security while it rewrites the query, before the executor checks the ACL. A
 * role exempt from row level security but without SELECT is refused by the
 * table ACL ('acl'). Either way the refusal names `organizations` and comes
 * from the guard function, so nothing protocol-side was planned.
 */
function parentReadError(functionName: typeof healthGuardFunctions[number], cause: 'rls' | 'acl') {
  return (error: unknown): boolean => {
    assert.ok(sqlState('42501')(error))
    assert.ok(error instanceof Error)
    assert.equal(error.message, cause === 'rls'
      ? 'query would be affected by row-level security policy for table "organizations"'
      : 'permission denied for table organizations')
    assert.ok('where' in error && String(error.where).includes(`${functionName}()`),
      'The DELETE path\'s parent read must refuse, not an unrelated source ACL/policy')
    return true
  }
}

for (const source of ['audit', 'sync-state'] as const) {
  test(`HAW-70 ${source} authority RLS guard rejects real restricted writes and preserves owner invalidation`,
    { skip: !RUN, timeout: 60_000 }, async context => {
      const f = await syncStateAuthorityFixture(context)
      const table = source === 'audit' ? 'directory_audit_logs' : 'sync_states'
      const fn = source === 'audit'
        ? 'tenant_health_invalidate_on_audit_change' : 'tenant_health_invalidate_on_sync_state_change'
      const [id, extraId] = [randomUUID(), randomUUID()], scope = f.scopes[0]
      const insert = (newId: ReturnType<typeof randomUUID>) => source === 'audit'
        ? f.writer.query(`INSERT INTO directory_audit_logs
            (id, organization_id, customer_tenant_id, microsoft_audit_id,
             event_date_time, activity_display_name, raw, expires_at)
            VALUES ($1, $2, $3, $4, now(), 'initial', '{}'::jsonb, now() + interval '1 day')`,
        [newId, scope.organizationId, scope.tenantId, `haw70-rls-${newId}`])
        : f.insert(f.writer, 0, newId === id ? 'USERS' : 'GROUPS', newId)
      const update = (value: string) => f.writer.query(source === 'audit'
        ? 'UPDATE directory_audit_logs SET activity_display_name = $2 WHERE id = $1'
        : 'UPDATE sync_states SET delta_link = $2 WHERE id = $1', [id, value])
      const readSource = async (client = f.observer) => (await client.query(
        `SELECT * FROM public.${table} WHERE id = ANY($1::uuid[]) ORDER BY id`, [[id, extraId]])).rows
      await insert(id)
      const before = await f.tag(0), siblingBefore = await f.authority(f.observer, 1)
      const sourceBefore = await readSource()
      await withRestrictedHealthWriter(f, table, async (beginRestricted, role) => {
        // No source policy: zero changes or an authority-RLS error from the
        // statement trigger are both valid. Neither reproduces a stale write.
        await beginRestricted(false)
        assert.deepEqual(await readSource(f.writer), [])
        try { assert.equal((await update('source-denied')).rowCount, 0) }
        catch (error) { authorityRlsError(fn)(error) }
        await f.writer.query('ROLLBACK')
        assert.deepEqual(await readSource(), sourceBefore)
        assert.deepEqual(await f.authority(f.observer, 0), before)

        // Temporarily recover the exact unguarded body inside one transaction.
        // Restore its guard before COMMIT: only the fixture mutation commits.
        const settings = await healthFunctionSettings(f.writer)
        await f.writer.query('BEGIN')
        await resetPathGuards(f.writer, fn)
        await f.writer.query('SET LOCAL row_security = on')
        await f.writer.query(`SET LOCAL ROLE "${role}"`)
        assert.equal((await readSource(f.writer)).length, 1)
        await f.restrictedAuthorityHidden(f.writer, 0)
        assert.equal((await update('unguarded-committed')).rowCount, 1)
        await f.writer.query('RESET ROLE')
        assert.deepEqual(await f.authority(f.writer, 0), before)
        assert.deepEqual(await readSource(), sourceBefore, 'The observer must not see uncommitted source data')
        await restorePathGuards(f.writer, fn)
        assert.deepEqual(await healthFunctionSettings(f.writer), settings)
        await f.writer.query('COMMIT')
        const staleSource = await readSource()
        assert.equal(staleSource.length, 1)
        assert.equal(staleSource[0][source === 'audit' ? 'activity_display_name' : 'delta_link'], 'unguarded-committed')
        assert.deepEqual(await f.authority(f.observer, 0), before,
          'The committed negative control must retain the old current pointer for a privileged reader')

        // The DELETE is refused one read EARLIER than the others, at its
        // parent organization, which row level security would filter.
        for (const [mutation, refusal] of [[() => update('guarded'), authorityRlsError(fn)],
          [() => insert(extraId), authorityRlsError(fn)],
          [() => f.writer.query(`DELETE FROM public.${table} WHERE id = $1`, [id]), parentReadError(fn, 'rls')],
        ] as const) {
          await beginRestricted()
          assert.equal((await readSource(f.writer)).length, 1)
          await f.restrictedAuthorityHidden(f.writer, 0)
          await assert.rejects(mutation(), refusal)
          await f.writer.query('ROLLBACK')
          assert.deepEqual(await readSource(), staleSource)
          assert.deepEqual(await f.authority(f.observer, 0), before)
        }

        // Separate ACL denial from the earlier rewrite-time RLS guard. The
        // temporary guard reset and failed write both roll back together.
        await f.writer.query(`REVOKE SELECT, INSERT, UPDATE ON public.tenant_health_source_authorities FROM "${role}"`)
        await f.writer.query('BEGIN')
        await resetPathGuards(f.writer, fn)
        await f.writer.query('SET LOCAL row_security = on')
        await f.writer.query(`SET LOCAL ROLE "${role}"`)
        await assert.rejects(update('no-authority-acl'), error => {
          assert.ok(sqlState('42501')(error) && error instanceof Error)
          assert.match(error.message, /permission denied for table tenant_health_source_authorities/)
          return true
        })
        await f.writer.query('ROLLBACK')
        assert.deepEqual(await healthFunctionSettings(f.writer), settings)
        assert.deepEqual(await readSource(), staleSource)
        assert.deepEqual(await f.authority(f.observer, 0), before)

        await f.writer.query('BEGIN')
        assert.equal((await update('owner-committed')).rowCount, 1)
        assert.deepEqual(await f.authority(f.writer, 0), f.invalidated(before))
        assert.deepEqual(await f.authority(f.observer, 0), before)
        await f.writer.query('COMMIT')
        assert.equal((await readSource())[0][source === 'audit' ? 'activity_display_name' : 'delta_link'], 'owner-committed')
        assert.deepEqual(await f.authority(f.observer, 0), f.invalidated(before))
        assert.deepEqual(await f.authority(f.observer, 1), siblingBefore)
      })
    })
}

for (const source of ['audit', 'sync-state'] as const) {
  test(`HAW-70 ${source} restricted scope moves cannot retain old and new tenant health pointers`,
    { skip: !RUN, timeout: 120_000 }, async context => {
      for (const destination of [1, 2] as const) {
        await context.test(destination === 1 ? 'same organization' : 'different organization',
          { timeout: 30_000 }, async subcontext => {
            const f = await syncStateAuthorityFixture(subcontext)
            const table = source === 'audit' ? 'directory_audit_logs' : 'sync_states'
            const fn = source === 'audit'
              ? 'tenant_health_invalidate_on_audit_change' : 'tenant_health_invalidate_on_sync_state_change'
            const id = randomUUID(), from = f.scopes[0], to = f.scopes[destination]
            if (source === 'audit') await f.writer.query(`INSERT INTO directory_audit_logs
              (id, organization_id, customer_tenant_id, microsoft_audit_id,
               event_date_time, activity_display_name, raw, expires_at)
              VALUES ($1, $2, $3, $4, now(), 'restricted move', '{}'::jsonb, now() + interval '1 day')`,
            [id, from.organizationId, from.tenantId, `haw70-move-${id}`])
            else await f.insert(f.writer, 0, 'USERS', id)
            await f.tag(0)
            const readSource = async (client: pg.Client) => (await client.query(
              `SELECT * FROM public.${table} WHERE id = $1`, [id])).rows
            const readAuthorities = (client: pg.Client) => Promise.all(f.scopes.map((_, index) => f.authority(client, index)))
            const readSnapshots = async (client: pg.Client) => (await client.query(`SELECT * FROM tenant_health_snapshots
              WHERE customer_tenant_id = ANY($1::uuid[]) ORDER BY id`, [f.scopes.map(scope => scope.tenantId)])).rows
            const move = (origin: number, target: number) => f.writer.query(`UPDATE public.${table}
              SET organization_id = $4, customer_tenant_id = $5
              WHERE id = $1 AND organization_id = $2 AND customer_tenant_id = $3`,
            [id, f.scopes[origin].organizationId, f.scopes[origin].tenantId,
              f.scopes[target].organizationId, f.scopes[target].tenantId])
            const before = await readAuthorities(f.observer), sourceBefore = await readSource(f.observer)
            const snapshotsBefore = await readSnapshots(f.observer)
            assert.equal(sourceBefore.length, 1)
            assert.equal(sourceBefore[0].organization_id, from.organizationId)
            assert.equal(sourceBefore[0].customer_tenant_id, from.tenantId)
            for (const authority of before) assert.ok(authority.live && authority.current_snapshot_id)
            const movedSource = [{ ...sourceBefore[0], organization_id: to.organizationId, customer_tenant_id: to.tenantId }]
            await withRestrictedHealthWriter(f, table, async (beginRestricted, role) => {
              const settings = await healthFunctionSettings(f.writer)
              // The source policy permits BOTH endpoints. Remove only the matching
              // authority guard, commit a real move, and restore settings first.
              await beginRestricted()
              try {
                await f.writer.query('RESET ROLE')
                await resetPathGuards(f.writer, fn)
                await f.writer.query(`SET LOCAL ROLE "${role}"`)
                assert.deepEqual(await readSource(f.writer), sourceBefore)
                await f.restrictedAuthorityHidden(f.writer, 0)
                await f.restrictedAuthorityHidden(f.writer, destination)
                assert.equal((await move(0, destination)).rowCount, 1)
                assert.deepEqual(await readSource(f.writer), movedSource)
                await f.writer.query('RESET ROLE')
                assert.deepEqual(await readAuthorities(f.writer), before)
                assert.deepEqual(await readSource(f.observer), sourceBefore)
                await restorePathGuards(f.writer, fn)
                assert.deepEqual(await healthFunctionSettings(f.writer), settings)
                await f.writer.query('COMMIT')
              } finally { await f.writer.query('ROLLBACK') }
              assert.deepEqual(await readSource(f.observer), movedSource)
              assert.deepEqual(await readAuthorities(f.observer), before,
                'The committed unguarded move must leave both old pointers visible to an independent reader')

              // Reverse the actual committed move, not a no-op at its destination.
              await beginRestricted()
              try {
                assert.deepEqual(await readSource(f.writer), movedSource)
                await f.restrictedAuthorityHidden(f.writer, 0)
                await f.restrictedAuthorityHidden(f.writer, destination)
                await assert.rejects(move(destination, 0), authorityRlsError(fn))
              } finally { await f.writer.query('ROLLBACK') }
              assert.deepEqual(await readSource(f.observer), movedSource)
              assert.deepEqual(await readAuthorities(f.observer), before)
              assert.deepEqual(await readSnapshots(f.observer), snapshotsBefore)

              const invalidated = before.map((authority, index) => index === 0 || index === destination
                ? f.invalidated(authority) : authority)
              await f.writer.query('BEGIN')
              try {
                assert.equal((await move(destination, 0)).rowCount, 1)
                assert.deepEqual(await readSource(f.writer), sourceBefore)
                assert.deepEqual(await readAuthorities(f.writer), invalidated)
                assert.deepEqual(await readSource(f.observer), movedSource)
                assert.deepEqual(await readAuthorities(f.observer), before)
                await f.writer.query('COMMIT')
              } finally { await f.writer.query('ROLLBACK') }
              assert.deepEqual(await readSource(f.observer), sourceBefore)
              assert.deepEqual(await readAuthorities(f.observer), invalidated,
                'Owner movement invalidates each endpoint exactly once and leaves the third scope unchanged')
              assert.deepEqual(await readSnapshots(f.observer), snapshotsBefore)
            }, [from.organizationId, to.organizationId])
          })
      }
    })
}

test('HAW-70 tenant lifecycle authority writes reject an RLS-dependent source writer atomically',
  { skip: !RUN, timeout: 60_000 }, async context => {
    const f = await syncStateAuthorityFixture(context), scope = f.scopes[0], newTenant = randomUUID()
    const before = await f.authority(f.observer, 0)
    const readTenants = async () => (await f.observer.query(
      'SELECT id FROM customer_tenants WHERE organization_id = $1 ORDER BY id', [scope.organizationId])).rows
    const tenantsBefore = await readTenants()
    await withRestrictedHealthWriter(f, 'customer_tenants', async beginRestricted => {
      // The tombstone reads the deleted tenant's parent organization before
      // the authority, and is refused there.
      for (const [mutation, refusal] of [
        [() => f.writer.query(`INSERT INTO customer_tenants
          (id, organization_id, microsoft_tenant_id, updated_at) VALUES ($1, $2, $3, now())`,
        [newTenant, scope.organizationId, randomUUID()]), authorityRlsError('tenant_health_authorize_on_tenant_insert')],
        [() => f.writer.query('DELETE FROM customer_tenants WHERE id = $1', [scope.tenantId]),
          parentReadError('tenant_health_tombstone_on_tenant_delete', 'rls')],
      ] as const) {
        await beginRestricted()
        assert.equal((await f.writer.query('SELECT id FROM customer_tenants WHERE id = $1', [scope.tenantId])).rowCount, 1)
        await f.restrictedAuthorityHidden(f.writer, 0)
        await assert.rejects(mutation(), refusal)
        await f.writer.query('ROLLBACK')
        assert.deepEqual(await readTenants(), tenantsBefore)
        assert.deepEqual(await f.authority(f.observer, 0), before)
        assert.equal((await f.observer.query(`SELECT 1 FROM tenant_health_source_authorities
          WHERE organization_id = $1 AND customer_tenant_id = $2`, [scope.organizationId, newTenant])).rowCount, 0)
      }
    })
  })

test('HAW-70 snapshot RLS and authority permissions fail closed while unrelated resources remain writable',
  { skip: !RUN, timeout: 60_000 }, async context => {
    const f = await syncStateAuthorityFixture(context)
    const id = randomUUID(), excludedId = randomUUID()
    await insertHealthInputSnapshot(f, 0, 'AUTH_REGISTRATIONS', id)
    await insertHealthInputSnapshot(f, 0, 'SECURE_SCORES', excludedId)
    const before = await f.tag(0)
    const readSource = async () => (await f.observer.query(`SELECT * FROM tenant_entra_snapshots
      WHERE customer_tenant_id = $1 ORDER BY id`, [f.scopes[0].tenantId])).rows
    const sourceBefore = await readSource()
    const update = () => f.writer.query(`UPDATE tenant_entra_snapshots
      SET observed_at = observed_at + interval '1 minute' WHERE id = $1`, [id])
    await withRestrictedHealthWriter(f, 'tenant_entra_snapshots', async (beginRestricted, role) => {
      const authorityRefusal = authorityRlsError('tenant_health_invalidate_on_input_snapshot_change')
      // The DELETE is refused one read earlier, at its parent organization.
      const mutations = [[update, authorityRefusal], [() => insertHealthInputSnapshot(f, 0, 'RISKY_USERS'), authorityRefusal],
        [() => f.writer.query('DELETE FROM tenant_entra_snapshots WHERE id = $1', [id]),
          parentReadError('tenant_health_invalidate_on_input_snapshot_change', 'rls')],
        [() => f.writer.query(`UPDATE tenant_entra_snapshots SET resource_type = 'SECURITY_DEFAULTS' WHERE id = $1`, [id]),
          authorityRefusal],
        [() => f.writer.query(`UPDATE tenant_entra_snapshots SET resource_type = 'RISKY_USERS' WHERE id = $1`, [excludedId]),
          authorityRefusal]] as const
      for (const [mutate, refusal] of mutations) {
        await beginRestricted()
        assert.equal((await f.writer.query('SELECT id FROM tenant_entra_snapshots WHERE id = $1', [id])).rowCount, 1)
        await f.restrictedAuthorityHidden(f.writer, 0)
        await assert.rejects(mutate(), refusal)
        await f.writer.query('ROLLBACK')
        assert.deepEqual(await readSource(), sourceBefore)
        assert.deepEqual(await f.authority(f.observer, 0), before)
      }
      await f.writer.query(`REVOKE SELECT, INSERT, UPDATE ON public.tenant_health_source_authorities FROM "${role}"`)
      // Isolate ACL denial from the RLS rewrite guard; reset only inside this
      // rollback-only transaction, as in the existing audit/sync witnesses.
      await f.writer.query('BEGIN')
      await resetPathGuards(f.writer, 'tenant_health_invalidate_on_input_snapshot_change')
      await f.writer.query('SET LOCAL row_security = on')
      await f.writer.query(`SET LOCAL ROLE "${role}"`)
      await assert.rejects(update(), error => {
        assert.ok(sqlState('42501')(error) && error instanceof Error)
        assert.match(error.message, /permission denied for table tenant_health_source_authorities/)
        return true
      })
      await f.writer.query('ROLLBACK')
      assert.deepEqual(await readSource(), sourceBefore)
      assert.deepEqual(await f.authority(f.observer, 0), before)
      await beginRestricted()
      assert.equal((await f.writer.query('UPDATE tenant_entra_snapshots SET payload = payload WHERE id = $1', [excludedId])).rowCount, 1)
      await f.writer.query('COMMIT')
      assert.deepEqual(await readSource(), sourceBefore)
      assert.deepEqual(await f.authority(f.observer, 0), before, 'Excluded transitions never access authority')
    })
  })

test('HAW-70 truncation refuses source, parent cascade and multi-table operations without committing fixture loss',
  { skip: !RUN, timeout: 120_000 }, async context => {
    const f = await syncStateAuthorityFixture(context)
    const tables = ['customer_tenants', 'directory_audit_logs', 'organizations',
      'sync_states', 'tenant_entra_snapshots', 'tenant_health_snapshots', 'tenant_health_source_authorities'] as const
    const organizations = [...new Set(f.scopes.map(scope => scope.organizationId))]
    const role = `haw70_truncate_${randomUUID().replaceAll('-', '')}`
    const triggerState = async () => (await f.writer.query(`SELECT c.relname, t.tgenabled,
        t.tgtype::int, t.tgisinternal, p.proname, p.prosecdef, p.proconfig
      FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_proc p ON p.oid = t.tgfoid
      WHERE n.nspname = 'public' AND c.relname = ANY($1::text[])
        AND t.tgname = 'tenant_health_refuse_truncate' ORDER BY c.relname`, [tables])).rows
    const readState = async (client: pg.Client) => {
      const state: Record<string, unknown[]> = {}
      for (const table of tables) state[table] = (await client.query(`SELECT to_jsonb(source) AS row
        FROM public.${table} AS source WHERE ${table === 'organizations' ? 'id' : 'organization_id'} = ANY($1::uuid[])
        ORDER BY to_jsonb(source)::text`, [organizations])).rows
      state.receipts = (await client.query(`SELECT generation, protocol_fingerprint, completed_at::text
        FROM tenant_health_reconciliation_generations ORDER BY generation`)).rows
      return state
    }
    const refuses = (firstTable: typeof tables[number]) => (error: unknown): boolean => {
      assert.ok(sqlState('55000')(error) && error instanceof Error)
      assert.equal(error.message, 'TENANT_HEALTH_TRUNCATE_REQUIRES_VERSIONED_DELETE')
      assert.ok('schema' in error && error.schema === 'public')
      assert.ok('table' in error && error.table === firstTable)
      return true
    }
    for (let index = 0; index < f.scopes.length; index++) {
      await f.insert(f.writer, index)
      await insertHealthInputSnapshot(f, index)
      const scope = f.scopes[index], auditId = randomUUID()
      await f.writer.query(`INSERT INTO directory_audit_logs
        (id, organization_id, customer_tenant_id, microsoft_audit_id,
         event_date_time, activity_display_name, raw, expires_at)
        VALUES ($1, $2, $3, $4, now(), 'truncate fixture', '{}'::jsonb, now() + interval '1 day')`,
      [auditId, scope.organizationId, scope.tenantId, `haw70-truncate-${auditId}`])
      await f.tag(index)
    }
    const before = await readState(f.observer), guards = await triggerState()
    assert.equal(before.directory_audit_logs.length, 3)
    assert.equal(before.sync_states.length, 3)
    assert.equal(before.tenant_entra_snapshots.length, 3)
    assert.equal(before.tenant_health_source_authorities.length, 3)
    assert.deepEqual(guards.map(row => row.relname), tables)
    for (const guard of guards) assert.deepEqual(guard, {
      relname: guard.relname, tgenabled: 'A', tgtype: 34, tgisinternal: false,
      proname: 'tenant_health_refuse_truncate', prosecdef: false, proconfig: ['search_path=pg_catalog'],
    }, 'Every installed guard must be BEFORE STATEMENT TRUNCATE and ENABLE ALWAYS')
    await f.writer.query('CREATE TEMP TABLE haw70_truncate_sentinel (value text NOT NULL)')
    await f.writer.query("INSERT INTO haw70_truncate_sentinel VALUES ('unchanged')")
    try {
      // Negative control is rollback-only, never a committed truncation. It
      // proves DELETE invalidation is absent without losing shared CI data.
      assert.equal((await f.writer.query(`SELECT 1 FROM pg_constraint
        WHERE contype = 'f' AND confrelid = 'public.directory_audit_logs'::regclass`)).rowCount, 0)
      assert.equal((await f.writer.query(`SELECT 1 FROM pg_trigger t
        WHERE t.tgrelid = 'public.directory_audit_logs'::regclass
          AND t.tgname = 'tenant_health_audit_delete_invalidate'
          AND t.tgtype = 8 AND t.tgenabled IN ('O', 'A')
          AND t.tgfoid = 'public.tenant_health_invalidate_on_audit_change()'::regprocedure`)).rowCount, 1)
      await f.writer.query('BEGIN')
      try {
        await f.writer.query("SET LOCAL lock_timeout = '2s'")
        await f.writer.query("SET LOCAL session_replication_role = 'origin'")
        await f.writer.query('ALTER TABLE public.directory_audit_logs DISABLE TRIGGER tenant_health_refuse_truncate')
        await f.writer.query('TRUNCATE public.directory_audit_logs')
        assert.equal((await f.writer.query('SELECT 1 FROM directory_audit_logs')).rowCount, 0)
        for (let index = 0; index < f.scopes.length; index++) {
          const authority = await f.authority(f.writer, index)
          assert.ok(authority.current_snapshot_id)
        }
        const unguarded = await readState(f.writer)
        assert.deepEqual(unguarded, { ...before, directory_audit_logs: [] })
      } finally { await f.writer.query('ROLLBACK') }
      assert.deepEqual(await triggerState(), guards)
      assert.deepEqual(await readState(f.observer), before)

      const commands: Array<{ sql: string; first: typeof tables[number] }> = [
        ...tables.map(table => ({ first: table,
          sql: `TRUNCATE public.${table}${['customer_tenants', 'organizations', 'tenant_health_snapshots'].includes(table) ? ' CASCADE' : ''}` })),
        { sql: 'TRUNCATE public.directory_audit_logs, public.sync_states', first: 'directory_audit_logs' },
        { sql: 'TRUNCATE public.sync_states, public.directory_audit_logs', first: 'sync_states' },
        { sql: 'TRUNCATE pg_temp.haw70_truncate_sentinel, public.directory_audit_logs RESTART IDENTITY', first: 'directory_audit_logs' },
      ]
      for (const mode of ['origin', 'local', 'replica'] as const) {
        for (const command of commands) {
          await f.writer.query('BEGIN')
          try {
            await f.writer.query("SET LOCAL lock_timeout = '2s'")
            await f.writer.query(`SET LOCAL session_replication_role = '${mode}'`)
            await f.writer.query("UPDATE haw70_truncate_sentinel SET value = 'must roll back'")
            await assert.rejects(f.writer.query(command.sql), refuses(command.first))
          } finally { await f.writer.query('ROLLBACK') }
          assert.deepEqual((await f.writer.query('SELECT value FROM haw70_truncate_sentinel')).rows, [{ value: 'unchanged' }])
          assert.deepEqual(await readState(f.observer), before)
        }
      }

      // Explicit TRUNCATE privileges reach the installed guard even though this
      // effective role sees no source rows under RLS. This is not login proof.
      await f.writer.query('BEGIN')
      await f.writer.query(`CREATE ROLE "${role}" NOLOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT NOCREATEROLE NOCREATEDB NOREPLICATION`)
      await f.writer.query(`GRANT USAGE ON SCHEMA public TO "${role}"`)
      await f.writer.query(`GRANT SELECT, TRUNCATE ON public.directory_audit_logs, public.sync_states, public.tenant_entra_snapshots TO "${role}"`)
      await f.writer.query('COMMIT')
      for (const command of commands.filter(value =>
        !value.sql.includes('pg_temp') && ['directory_audit_logs', 'sync_states', 'tenant_entra_snapshots'].includes(value.first))) {
        await f.writer.query('BEGIN')
        try {
          await f.writer.query("SET LOCAL lock_timeout = '2s'")
          await f.writer.query('SET LOCAL row_security = on')
          await f.writer.query(`SET LOCAL ROLE "${role}"`)
          const access = (await f.writer.query(`SELECT c.relname,
              has_table_privilege(current_user, c.oid, 'TRUNCATE') AS can_truncate,
              row_security_active(c.oid) AS rls_active,
              pg_has_role(current_user, c.relowner, 'USAGE') AS owner_rights
            FROM pg_class c WHERE c.oid IN ('public.directory_audit_logs'::regclass, 'public.sync_states'::regclass, 'public.tenant_entra_snapshots'::regclass)
            ORDER BY c.relname`)).rows
          assert.deepEqual(access, ['directory_audit_logs', 'sync_states', 'tenant_entra_snapshots'].map(relname => ({
            relname, can_truncate: true, rls_active: true, owner_rights: false,
          })))
          assert.equal((await f.writer.query('SELECT 1 FROM directory_audit_logs')).rowCount, 0)
          assert.equal((await f.writer.query('SELECT 1 FROM sync_states')).rowCount, 0)
          assert.equal((await f.writer.query('SELECT 1 FROM tenant_entra_snapshots')).rowCount, 0)
          await assert.rejects(f.writer.query(command.sql), refuses(command.first))
        } finally { await f.writer.query('ROLLBACK') }
        assert.deepEqual(await readState(f.observer), before)
      }

      // CASCADE checks privileges on dependent tables before BEFORE triggers.
      // Grant the catalog-derived ordinary-table closure inside each rollback-only
      // attempt so an unrelated ACL failure cannot masquerade as guard refusal.
      const cascades = commands.filter(command => command.sql.endsWith(' CASCADE'))
      assert.equal(cascades.length, 3)
      for (const command of cascades) {
        const closure = (await f.writer.query(`WITH RECURSIVE affected(oid) AS (
            SELECT $1::regclass::oid
            UNION
            SELECT fk.conrelid FROM pg_constraint fk
            JOIN affected parent ON fk.confrelid = parent.oid WHERE fk.contype = 'f'
          ) SELECT c.oid::int AS oid, n.nspname, c.relname, c.relkind, c.relispartition,
            EXISTS (SELECT 1 FROM pg_inherits i WHERE i.inhrelid = c.oid OR i.inhparent = c.oid) AS inherited
          FROM affected a JOIN pg_class c ON c.oid = a.oid
          JOIN pg_namespace n ON n.oid = c.relnamespace ORDER BY c.oid`, [`public.${command.first}`])).rows
        assert.ok(closure.length > 1)
        assert.equal(closure.filter(row => row.relname === command.first).length, 1)
        for (const relation of closure) {
          assert.equal(relation.nspname, 'public')
          assert.equal(relation.relkind, 'r', 'This bounded witness supports ordinary tables only')
          assert.equal(relation.relispartition, false)
          assert.equal(relation.inherited, false, 'Partition/inheritance closure requires a separate witness')
          assert.notEqual(relation.relname, 'tenant_health_reconciliation_generations')
        }
        const relationIds = closure.map(row => row.oid)
        const privileges = async () => (await f.writer.query(`SELECT c.oid::int AS oid,
            has_table_privilege($2::name, c.oid, 'TRUNCATE') AS can_truncate
          FROM pg_class c WHERE c.oid = ANY($1::oid[]) ORDER BY c.oid`, [relationIds, role])).rows
        const priorPrivileges = await privileges()
        const rootId = closure.find(row => row.relname === command.first)!.oid
        assert.equal(priorPrivileges.find(row => row.oid === rootId)?.can_truncate, false)
        context.diagnostic(`${command.first} CASCADE privilege closure: ${closure.map(row => row.relname).join(', ')}`)
        const quoteIdentifier = (value: string) => `"${value.replaceAll('"', '""')}"`
        const relations = closure.map(row => `${quoteIdentifier(row.nspname)}.${quoteIdentifier(row.relname)}`).join(', ')
        await f.writer.query('BEGIN')
        try {
          await f.writer.query("SET LOCAL lock_timeout = '2s'")
          await f.writer.query("SET LOCAL session_replication_role = 'origin'")
          await f.writer.query(`GRANT TRUNCATE ON TABLE ${relations} TO "${role}"`)
          await f.writer.query(`GRANT SELECT ON public.${command.first} TO "${role}"`)
          await f.writer.query("UPDATE haw70_truncate_sentinel SET value = 'must roll back'")
          await f.writer.query('SET LOCAL row_security = on')
          await f.writer.query(`SET LOCAL ROLE "${role}"`)
          assert.deepEqual((await f.writer.query(`SELECT rolname, rolsuper, rolbypassrls, rolinherit
            FROM pg_roles WHERE rolname = current_user`)).rows,
          [{ rolname: role, rolsuper: false, rolbypassrls: false, rolinherit: false }])
          assert.deepEqual(await privileges(), relationIds.map(oid => ({ oid, can_truncate: true })))
          assert.equal((await f.writer.query(`SELECT 1 FROM pg_class c WHERE c.oid = ANY($1::oid[])
            AND pg_has_role(current_user, c.relowner, 'USAGE')`, [relationIds])).rowCount, 0)
          assert.equal((await f.writer.query('SELECT row_security_active($1::oid) AS active', [rootId])).rows[0].active, true)
          assert.equal((await f.writer.query(`SELECT 1 FROM public.${command.first}`)).rowCount, 0)
          await assert.rejects(f.writer.query(command.sql), refuses(command.first))
        } finally { await f.writer.query('ROLLBACK') }
        assert.deepEqual(await privileges(), priorPrivileges, 'Temporary cascade grants must also roll back')
        assert.deepEqual((await f.writer.query('SELECT value FROM haw70_truncate_sentinel')).rows, [{ value: 'unchanged' }])
        assert.deepEqual(await readState(f.observer), before)
      }
    } finally {
      await f.writer.query('ROLLBACK')
      await f.writer.query('RESET ROLE')
      if ((await f.writer.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role])).rowCount) {
        await f.writer.query(`REVOKE ALL ON public.directory_audit_logs, public.sync_states, public.tenant_entra_snapshots FROM "${role}"`)
        await f.writer.query(`REVOKE ALL ON SCHEMA public FROM "${role}"`)
        await f.writer.query(`DROP ROLE "${role}"`)
      }
      assert.deepEqual(await triggerState(), guards)
    }
  })

/* ============ HAW-70 provider default grants on the private protocol objects ============ */
//
// A hosted provider can give the role that creates objects default privileges
// that grant each new table, view, sequence and function in `public` to its
// `service_role`, which bypasses row level security. Every HAW-70 migration
// that creates a private protocol object therefore removes that grant from what
// it creates INSIDE ITS OWN TRANSACTION, before it commits, so no committed
// state -- and no state a later failed migration leaves -- exposes the object.
// The registered database is a stock PostgreSQL with no such role, so every
// block took its absent-role branch here. These cases model the provider
// INSIDE ONE ROLLED-BACK TRANSACTION -- the role, its default privileges, the
// modelled identities and every grant -- and replay each block from its
// migration's committed bytes. Nothing they create survives the transaction,
// and they assert so. The staged upgrade observes the real commit boundaries.
//
// TWO PURE HELPERS ARE ALLOWLISTED, not restricted: the input invalidators
// call the column helper on every firing, zero-row statements included, and
// the projection helper for each updated row, so restricting them refused
// harmless provider writes. They keep exactly the provider's default EXECUTE, which
// reaches no row and no private state; their creating transaction checks the
// exact reviewed body and properties first. Every other private object --
// every table, view, sequence and mutating function -- is restricted.

const MIGRATIONS_DIRECTORY = fileURLToPath(new globalThis.URL('../../prisma/migrations/', import.meta.url))
const RESTRICTION_BEGIN = '-- haw70:provider-restriction:begin\n'
const RESTRICTION_END = '-- haw70:provider-restriction:end\n'
const ALLOWLIST_BEGIN = '-- haw70:provider-allowlist:begin\n'
const ALLOWLIST_END = '-- haw70:provider-allowlist:end\n'
/** The two pure helpers that keep the provider default, written out. */
const ALLOWLISTED = [
  'function:public.tenant_health_input_columns(regclass)',
  'function:public.tenant_health_input_projection(jsonb, text[])',
] as const

/** The thirteen HAW-70 transactions that create a private protocol object, in deployment order. */
const RESTRICTING_MIGRATIONS = [
  '20261109150300_tenant_health_source_authority_table',
  '20261113021500_tenant_health_tenant_deletion_tombstone',
  '20261113031300_tenant_health_audit_source_revision',
  '20261113144000_tenant_health_authority_on_tenant_insert',
  '20261113170000_tenant_health_reconciliation_marker',
  '20261114191500_tenant_health_sync_state_source_revision',
  '20261115003500_tenant_health_truncate_refusal',
  '20261116024500_tenant_health_input_snapshot_source_revision',
  '20261130190000_tenant_health_source_invalidation_log',
  '20261130190200_tenant_health_remaining_input_writers',
  '20261130190300_tenant_health_fold_coherence_and_retrofit',
  '20261130190400_tenant_health_fold_headroom_reserve',
  '20261203120000_tenant_health_fold_headroom_floor',
] as const

interface ProviderRestriction {
  readonly migration: string
  readonly bytes: Buffer
  readonly block: string
  readonly targets: readonly string[]
}

/**
 * Every migration's restriction, cut from its committed bytes at the two
 * markers, read from the WHOLE directory so a block outside the expected set
 * is found too.
 */
function providerRestrictions(): readonly ProviderRestriction[] {
  const found: ProviderRestriction[] = []
  for (const migration of readdirSync(MIGRATIONS_DIRECTORY).filter(name => /^\d{14}_/.test(name)).sort()) {
    const bytes = readFileSync(`${MIGRATIONS_DIRECTORY}${migration}/migration.sql`)
    const sql = bytes.toString('utf8')
    const begins = sql.split(RESTRICTION_BEGIN).length - 1
    const ends = sql.split(RESTRICTION_END).length - 1
    if (begins === 0 && ends === 0) continue
    assert.equal(begins, 1, `${migration}: exactly one begin marker`)
    assert.equal(ends, 1, `${migration}: exactly one end marker`)
    const marked = sql.slice(sql.indexOf(RESTRICTION_BEGIN), sql.indexOf(RESTRICTION_END))
    const block = marked.slice(marked.indexOf('DO $$\n')).trimEnd()
    assert.match(block, /^DO \$\$\n/)
    assert.match(block, /\nEND \$\$;$/)
    const targets = [...block.matchAll(/^ {4}\['(table|view|sequence|function)', '([^']+)'\],?$/gm)]
      .map(match => `${match[1]}:${match[2]}`)
    assert.ok(targets.length > 0, `${migration}: names its targets`)
    assert.equal(new Set(targets).size, targets.length, `${migration}: no target twice`)
    found.push({ migration, bytes, block, targets })
  }
  assert.deepEqual(found.map(entry => entry.migration), [...RESTRICTING_MIGRATIONS])
  return found
}

/** The union of every block's targets: the 22 restricted private protocol objects. */
function restrictedTargets(restrictions: readonly ProviderRestriction[]): string[] {
  const targets = [...new Set(restrictions.flatMap(entry => entry.targets))].sort()
  assert.equal(targets.length, 22, 'the blocks together name the 22 restricted private objects')
  for (const key of ALLOWLISTED) assert.ok(!targets.includes(key), `${key} is allowlisted, not restricted`)
  return targets
}

interface ProviderAllowlist {
  readonly migration: string
  readonly block: string
  readonly entries: readonly string[]
}

/**
 * The one allowlist guard, cut from its committed bytes at its markers and
 * read from the WHOLE directory: in the migration that creates both helpers,
 * directly before that migration's restriction, naming exactly the two.
 */
function providerAllowlist(): ProviderAllowlist {
  const found: ProviderAllowlist[] = []
  for (const migration of readdirSync(MIGRATIONS_DIRECTORY).filter(name => /^\d{14}_/.test(name)).sort()) {
    const sql = readFileSync(`${MIGRATIONS_DIRECTORY}${migration}/migration.sql`, 'utf8')
    const begins = sql.split(ALLOWLIST_BEGIN).length - 1
    const ends = sql.split(ALLOWLIST_END).length - 1
    if (begins === 0 && ends === 0) continue
    assert.equal(begins, 1, `${migration}: exactly one allowlist begin marker`)
    assert.equal(ends, 1, `${migration}: exactly one allowlist end marker`)
    assert.equal(sql.indexOf(ALLOWLIST_END) + ALLOWLIST_END.length, sql.indexOf(RESTRICTION_BEGIN),
      `${migration}: the guard sits directly before the restriction`)
    const marked = sql.slice(sql.indexOf(ALLOWLIST_BEGIN), sql.indexOf(ALLOWLIST_END))
    const block = marked.slice(marked.indexOf('DO $$\n')).trimEnd()
    assert.match(block, /^DO \$\$\n/)
    assert.match(block, /\nEND \$\$;$/)
    const entries = [...block.matchAll(/^ {4}\['(public\.[^']+)', '[0-9a-f]{64}'\],?$/gm)]
      .map(match => `function:${match[1]}`)
    found.push({ migration, block, entries })
  }
  assert.deepEqual(found.map(entry => entry.migration), ['20261130190200_tenant_health_remaining_input_writers'])
  assert.deepEqual([...found[0].entries].sort(), [...ALLOWLISTED])
  return found[0]
}

/**
 * The private set DERIVED FROM THE CATALOG, independently of the block: every
 * `tenant_health_` relation and function in `public` except the pre-existing
 * snapshot table. Indexes are not privilege-bearing and are not listed.
 */
const PRIVATE_FROM_CATALOG = `
  SELECT CASE c.relkind WHEN 'S' THEN 'sequence' WHEN 'v' THEN 'view'
           WHEN 'm' THEN 'materialized view' ELSE 'table' END || ':public.' || c.relname AS key
    FROM pg_class c
   WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
     AND starts_with(c.relname, 'tenant_health_') AND c.relname <> 'tenant_health_snapshots'
  UNION ALL
  SELECT 'function:public.' || p.proname || '(' || pg_catalog.oidvectortypes(p.proargtypes) || ')'
    FROM pg_proc p
   WHERE p.pronamespace = 'public'::regnamespace AND starts_with(p.proname, 'tenant_health_')
   ORDER BY 1`

/**
 * What ONE ROLE holds on every relation and function in `public`: its grant
 * entries from any grantor, its column grants, and its EFFECTIVE access by any
 * route -- a direct grant, PUBLIC, an inherited membership or a predefined
 * role such as pg_read_all_data.
 */
const ACCESS_FOR_ROLE = `
  WITH target AS (SELECT oid FROM pg_roles WHERE rolname = $1::name),
  objects AS (
    SELECT CASE c.relkind WHEN 'S' THEN 'sequence' WHEN 'v' THEN 'view'
             WHEN 'm' THEN 'materialized view' ELSE 'table' END || ':public.' || c.relname AS key,
           c.oid, false AS is_function, c.relkind = 'S' AS is_sequence,
           pg_get_userbyid(c.relowner) AS owner,
           COALESCE(c.relacl, acldefault(CASE c.relkind WHEN 'S' THEN 's'::"char" ELSE 'r'::"char" END,
             c.relowner)) AS acl
      FROM pg_class c
     WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
    UNION ALL
    SELECT 'function:public.' || p.proname || '(' || pg_catalog.oidvectortypes(p.proargtypes) || ')',
           p.oid, true, false, pg_get_userbyid(p.proowner),
           COALESCE(p.proacl, acldefault('f'::"char", p.proowner))
      FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace)
  SELECT o.key, o.owner,
    COALESCE((SELECT string_agg(a.privilege_type || '/' || pg_get_userbyid(a.grantor), ','
                ORDER BY a.privilege_type COLLATE "C")
              FROM aclexplode(o.acl) a WHERE a.grantee = (SELECT oid FROM target)), '') AS entries,
    CASE WHEN o.is_function THEN 0 ELSE (SELECT count(*) FROM pg_attribute att
      CROSS JOIN LATERAL aclexplode(att.attacl) a
      WHERE att.attrelid = o.oid AND att.attacl IS NOT NULL
        AND a.grantee = (SELECT oid FROM target)) END::int AS column_entries,
    CASE
      WHEN o.is_function THEN has_function_privilege($1::name, o.oid, 'EXECUTE')
      WHEN o.is_sequence THEN has_sequence_privilege($1::name, o.oid, 'USAGE')
        OR has_sequence_privilege($1::name, o.oid, 'SELECT')
        OR has_sequence_privilege($1::name, o.oid, 'UPDATE')
      ELSE has_table_privilege($1::name, o.oid, 'SELECT') OR has_table_privilege($1::name, o.oid, 'INSERT')
        OR has_table_privilege($1::name, o.oid, 'UPDATE') OR has_table_privilege($1::name, o.oid, 'DELETE')
        OR has_table_privilege($1::name, o.oid, 'TRUNCATE')
        OR has_table_privilege($1::name, o.oid, 'REFERENCES')
        OR has_table_privilege($1::name, o.oid, 'TRIGGER')
        OR has_any_column_privilege($1::name, o.oid, 'SELECT')
        OR has_any_column_privilege($1::name, o.oid, 'INSERT')
        OR has_any_column_privilege($1::name, o.oid, 'UPDATE')
        OR has_any_column_privilege($1::name, o.oid, 'REFERENCES')
    END AS effective
  FROM objects o ORDER BY o.key`

const DEFAULT_ACL = `SELECT defaclrole::regrole::text AS role, defaclnamespace::regnamespace::text AS schema,
    defaclobjtype::text AS type, defaclacl::text AS acl
  FROM pg_default_acl ORDER BY 1, 2, 3, 4`

type ObjectAccess = { key: string; owner: string; entries: string; column_entries: number; effective: boolean }

/** The provider default, per object kind, from `grantor`. PostgreSQL 16 privilege names. */
function providerDefault(key: string, grantor: string): string {
  const kind = key.slice(0, key.indexOf(':'))
  const privileges = kind === 'function' ? ['EXECUTE']
    : kind === 'sequence' ? ['SELECT', 'UPDATE', 'USAGE']
      : ['DELETE', 'INSERT', 'REFERENCES', 'SELECT', 'TRIGGER', 'TRUNCATE', 'UPDATE']
  return privileges.map(privilege => `${privilege}/${grantor}`).join(',')
}

test('HAW-70 every creation transaction carries its provider restriction, applied here from these bytes and inert without the role',
  { skip: !RUN, timeout: 60_000 }, async () => {
    const client = new pg.Client({ connectionString: URL! })
    await client.connect()
    try {
      const restrictions = providerRestrictions()
      const targets = restrictedTargets(restrictions)
      const allowlist = providerAllowlist()
      for (const { migration, bytes } of restrictions) {
        const applied = await client.query<{ checksum: string }>(`SELECT checksum FROM _prisma_migrations
           WHERE migration_name = $1 AND finished_at IS NOT NULL AND rolled_back_at IS NULL`, [migration])
        assert.equal(applied.rowCount, 1, `the registered job applied ${migration}`)
        // Prisma records the SHA-256 of the file it ran: these bytes, block included.
        assert.equal(applied.rows[0].checksum, createHash('sha256').update(bytes).digest('hex'),
          `${migration} was applied from the bytes that carry its restriction`)
      }
      // The disposable database has no provider role, so each block took its
      // absent-role branch when its migration was applied.
      assert.equal((await client.query(`SELECT 1 FROM pg_roles WHERE rolname = 'service_role'`)).rowCount, 0)
      assert.deepEqual((await client.query<{ key: string }>(PRIVATE_FROM_CATALOG)).rows
        .map(row => row.key).sort(), [...targets, ...ALLOWLISTED].sort(),
      'the blocks and the allowlist together name exactly the private objects the catalog holds')

      // Replayed with the role absent, they change nothing at all, and the
      // guard -- which checks the helpers whether or not the role exists --
      // accepts the helpers the registered job created.
      await client.query('BEGIN')
      const everyone = async () => ({
        access: (await client.query(ACCESS_FOR_ROLE, ['pg_database_owner'])).rows,
        acl: (await client.query(`SELECT c.oid::regclass::text AS name, c.relacl::text AS acl FROM pg_class c
            WHERE c.relnamespace = 'public'::regnamespace ORDER BY 1`)).rows,
        functions: (await client.query(`SELECT p.oid::regprocedure::text AS name, p.proacl::text AS acl
            FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace ORDER BY 1`)).rows,
        defaults: (await client.query(DEFAULT_ACL)).rows,
      })
      const before = await everyone()
      assert.ok(before.acl.length > 0 && before.functions.length > 0)
      for (const { migration, block } of restrictions) {
        if (migration === allowlist.migration) await client.query(allowlist.block)
        await client.query(block)
      }
      assert.deepEqual(await everyone(), before)
    } finally {
      try { await client.query('ROLLBACK') } finally { await client.end() }
    }
  })

test('HAW-70 each creation transaction\'s restriction removes a provider-like default grant from exactly the objects it lists, and nothing else loses access',
  { skip: !RUN, timeout: 240_000 }, async t => {
    const client = new pg.Client({ connectionString: URL! })
    await client.connect()
    const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
    const roles = {
      // A modelled API identity that holds the OWNER'S rights and is ALSO a
      // member of service_role, as the creating role is on the provider.
      owner: `haw70_provider_owner_${suffix}`,
      // A non-owner that inherits service_role's rights.
      inheritor: `haw70_provider_inheritor_${suffix}`,
      // A NOINHERIT login-side role that can only SET ROLE to service_role.
      authenticator: `haw70_provider_authenticator_${suffix}`,
      // A pg_read_all_data reader: a residual no object grant can remove.
      reader: `haw70_provider_reader_${suffix}`,
      // Holds one direct grant and is then granted TO service_role, for the
      // inherited-access control.
      holder: `haw70_provider_holder_${suffix}`,
      // Owns a modelled authentication schema outside `public`, as a hosted
      // provider's auth service owns its own, and grants it to service_role.
      authAdmin: `haw70_provider_auth_admin_${suffix}`,
      // Holds EXECUTE on the two allowlisted helpers and NO privilege on any
      // relation: what the helpers can do without reading a row.
      bare: `haw70_provider_bare_${suffix}`,
      // Exempt from row level security, may DELETE from every source table,
      // and may NOT read `organizations`: whose zero-row DELETE the emptiness
      // checks keep free of the parent read.
      parentless: `haw70_provider_parentless_${suffix}`,
    }
    const authSchema = `haw70_provider_auth_${suffix}`
    const probes = {
      table: `haw70_provider_probe_${suffix}`,
      view: `haw70_provider_probe_view_${suffix}`,
      fn: `haw70_provider_probe_fn_${suffix}`,
    }
    const id = (name: string) => client.escapeIdentifier(name)
    const organizationId = randomUUID()
    // An organization that never had a tenant, and one whose only tenant was
    // deleted -- a dead authority, and an append committed after the
    // tombstone's drain still in the log. Deleting either is preserved.
    const emptyOrganizationId = randomUUID()
    const historicalOrganizationId = randomUUID()
    const historicalTenantId = randomUUID()
    const tenantId = randomUUID()
    const connectionId = randomUUID()
    // A second live tenant, in an organization no statement here deletes: the
    // tenant a mixed statement deletes directly.
    const survivingOrganizationId = randomUUID()
    const survivingTenantId = randomUUID()
    // Matches no row: the zero-row statements.
    const absentId = randomUUID()
    const authUserId = randomUUID()
    const startingDefaults = (await client.query(DEFAULT_ACL)).rows
    try {
      const applier = (await client.query<{ name: string; superuser: boolean }>(
        `SELECT current_user AS name, rolsuper AS superuser FROM pg_roles WHERE rolname = current_user`)).rows[0]
      assert.equal(applier.superuser, true, 'only a superuser can model the provider role')
      assert.equal((await client.query(`SELECT 1 FROM pg_roles WHERE rolname = 'service_role'`)).rowCount, 0)
      const restrictions = providerRestrictions()
      const targets = restrictedTargets(restrictions)
      const allowlist = providerAllowlist()
      const allowlisted: readonly string[] = allowlist.entries
      const privateKeys = new Set([...targets, ...allowlisted])
      const restriction = (migration: typeof RESTRICTING_MIGRATIONS[number]) =>
        restrictions.find(entry => entry.migration === migration)!

      await client.query('BEGIN')
      try {
        await client.query(`INSERT INTO organizations (id, name, slug, updated_at)
          VALUES ($1, 'HAW-70 provider grant fixture', $2, now())`, [organizationId, `haw70-provider-${suffix}`])
        await client.query(`INSERT INTO customer_tenants (id, organization_id, microsoft_tenant_id, updated_at)
          VALUES ($1, $2, $3, now())`, [tenantId, organizationId, randomUUID()])
        await client.query(`INSERT INTO tenant_connections (id, organization_id, customer_tenant_id, updated_at)
          VALUES ($1, $2, $3, now())`, [connectionId, organizationId, tenantId])
        await client.query(`INSERT INTO organizations (id, name, slug, updated_at)
          VALUES ($1, 'HAW-70 provider never-tenanted fixture', $2, now())`,
        [emptyOrganizationId, `haw70-provider-empty-${suffix}`])
        await client.query(`INSERT INTO organizations (id, name, slug, updated_at)
          VALUES ($1, 'HAW-70 provider historical fixture', $2, now())`,
        [historicalOrganizationId, `haw70-provider-historical-${suffix}`])
        await client.query(`INSERT INTO customer_tenants (id, organization_id, microsoft_tenant_id, updated_at)
          VALUES ($1, $2, $3, now())`, [historicalTenantId, historicalOrganizationId, randomUUID()])
        await client.query('DELETE FROM customer_tenants WHERE id = $1', [historicalTenantId])
        await client.query(`INSERT INTO public.tenant_health_source_invalidations
            (organization_id, customer_tenant_id, source_table) VALUES ($1, $2, 'directory_audit_logs')`,
        [historicalOrganizationId, historicalTenantId])
        await client.query(`INSERT INTO organizations (id, name, slug, updated_at)
          VALUES ($1, 'HAW-70 provider surviving fixture', $2, now())`,
        [survivingOrganizationId, `haw70-provider-surviving-${suffix}`])
        await client.query(`INSERT INTO customer_tenants (id, organization_id, microsoft_tenant_id, updated_at)
          VALUES ($1, $2, $3, now())`, [survivingTenantId, survivingOrganizationId, randomUUID()])

        // ---- THE PROVIDER MODEL ------------------------------------------
        await client.query('CREATE ROLE service_role NOLOGIN NOSUPERUSER NOINHERIT BYPASSRLS')
        await client.query('GRANT USAGE ON SCHEMA public TO service_role')
        await client.query(`CREATE ROLE ${id(roles.owner)} NOLOGIN NOSUPERUSER INHERIT BYPASSRLS`)
        await client.query(`GRANT ${id(applier.name)} TO ${id(roles.owner)}`)
        await client.query(`GRANT service_role TO ${id(roles.owner)}`)
        await client.query(`CREATE ROLE ${id(roles.inheritor)} NOLOGIN NOSUPERUSER INHERIT BYPASSRLS`)
        await client.query(`GRANT service_role TO ${id(roles.inheritor)}`)
        await client.query(`CREATE ROLE ${id(roles.authenticator)} NOLOGIN NOSUPERUSER NOINHERIT`)
        await client.query(`GRANT service_role TO ${id(roles.authenticator)}`)
        await client.query(`CREATE ROLE ${id(roles.reader)} NOLOGIN NOSUPERUSER INHERIT`)
        await client.query(`GRANT pg_read_all_data TO ${id(roles.reader)}`)
        // The modelled authentication service: its own owner, its own schema,
        // its own grant to service_role. Nothing HAW-70 does may touch it.
        await client.query(`CREATE ROLE ${id(roles.authAdmin)} NOLOGIN NOSUPERUSER`)
        await client.query(`CREATE SCHEMA ${id(authSchema)} AUTHORIZATION ${id(roles.authAdmin)}`)
        await client.query(`SET LOCAL ROLE ${id(roles.authAdmin)}`)
        await client.query(`CREATE TABLE ${id(authSchema)}.users (id uuid PRIMARY KEY, email text NOT NULL)`)
        await client.query(`INSERT INTO ${id(authSchema)}.users VALUES ($1, 'provider-model@example.test')`,
          [authUserId])
        await client.query(`GRANT USAGE ON SCHEMA ${id(authSchema)} TO service_role`)
        await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${id(authSchema)}.users TO service_role`)
        await client.query('RESET ROLE')

        // The default mechanism itself: objects created from here on carry it.
        await client.query('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO service_role')
        await client.query('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO service_role')
        await client.query('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO service_role')
        const modelledDefaults = (await client.query(DEFAULT_ACL)).rows
        await client.query(`CREATE TABLE public.${id(probes.table)} (id bigserial PRIMARY KEY)`)
        await client.query(`CREATE VIEW public.${id(probes.view)} AS SELECT id FROM public.${id(probes.table)}`)
        await client.query(`CREATE FUNCTION public.${id(probes.fn)}() RETURNS integer LANGUAGE sql AS 'SELECT 1'`)
        const access = async (role: string): Promise<Map<string, ObjectAccess>> =>
          new Map((await client.query<ObjectAccess>(ACCESS_FOR_ROLE, [role])).rows.map(row => [row.key, row]))
        const created = await access('service_role')
        for (const key of [`table:public.${probes.table}`, `sequence:public.${probes.table}_id_seq`,
          `view:public.${probes.view}`, `function:public.${probes.fn}()`]) {
          assert.equal(created.get(key)?.entries, providerDefault(key, applier.name), `default reaches ${key}`)
        }

        // Every EXISTING object receives the identical entry the default would
        // have given it at creation. The probes above show the two are the same.
        await client.query('GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role')
        await client.query('GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO service_role')
        await client.query('GRANT ALL ON ALL FUNCTIONS IN SCHEMA public TO service_role')
        const exposed = await access('service_role')
        for (const [key, row] of exposed) {
          assert.equal(row.entries, providerDefault(key, row.owner), `provider-equivalent grant on ${key}`)
          assert.equal(row.effective, true, key)
        }
        // NON-VACUITY: every private object is reachable before any block runs.
        for (const key of privateKeys) assert.equal(exposed.get(key)?.effective, true, `exposed ${key}`)

        // ---- THE PROBE MATRIX --------------------------------------------
        const pending = async () => (await client.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM public.tenant_health_source_invalidations
            WHERE organization_id = $1 AND customer_tenant_id = $2`, [organizationId, tenantId])).rows[0].n
        // `appends`: a semantic input write, which must append exactly one
        // invalidation. `counts`: a write that must append NONE. `unrelated`:
        // not the protocol's to refuse. `allowlisted`: an allowlisted helper.
        // Everything else names private state, or is a lifecycle change that
        // must retire or create it.
        const operations: readonly { name: string; sql: string; params: unknown[]; appends?: true
          counts?: true; unrelated?: true; allowlisted?: true }[] = [
          { name: 'authority read', params: [tenantId],
            sql: 'SELECT count(*) FROM public.tenant_health_source_authorities WHERE customer_tenant_id = $1' },
          { name: 'effective state read', params: [tenantId],
            sql: 'SELECT count(*) FROM public.tenant_health_source_authority_state WHERE customer_tenant_id = $1' },
          { name: 'append log read', params: [tenantId],
            sql: 'SELECT count(*) FROM public.tenant_health_source_invalidations WHERE customer_tenant_id = $1' },
          { name: 'reconciliation marker read', params: [],
            sql: 'SELECT count(*) FROM public.tenant_health_reconciliation_generations' },
          { name: 'observation sequence draw', params: [],
            sql: `SELECT nextval('public.tenant_health_observation_sequence')` },
          { name: 'append id sequence read', params: [],
            sql: 'SELECT last_value FROM public.tenant_health_source_invalidations_id_seq' },
          { name: 'authority write', params: [tenantId],
            sql: 'UPDATE public.tenant_health_source_authorities SET live = live WHERE customer_tenant_id = $1' },
          { name: 'publication function', params: [organizationId, tenantId],
            sql: 'SELECT authority_found FROM public.tenant_health_begin_publication($1::uuid, $2::uuid)' },
          { name: 'input helper', params: [], allowlisted: true,
            sql: `SELECT public.tenant_health_input_columns('public.customer_tenants'::regclass)` },
          { name: 'input projection helper', params: [], allowlisted: true,
            sql: `SELECT public.tenant_health_input_projection('{"status": "CONNECTED"}'::jsonb, ARRAY['status'])` },
          { name: 'tenant input write', params: [tenantId, organizationId], appends: true,
            sql: `UPDATE public.customer_tenants SET display_name = 'HAW-70 provider probe'
                   WHERE id = $1 AND organization_id = $2` },
          // LIFECYCLE: a tenant created or deleted must create or retire its
          // state, so each is the protocol's -- also beside an organization's
          // deletion in the same statement, when the tenant's own organization
          // survives that statement.
          { name: 'tenant insert', params: [organizationId],
            sql: `INSERT INTO public.customer_tenants (id, organization_id, microsoft_tenant_id, updated_at)
                  VALUES (gen_random_uuid(), $1, gen_random_uuid(), now())` },
          { name: 'tenant delete', params: [tenantId, organizationId],
            sql: 'DELETE FROM public.customer_tenants WHERE id = $1 AND organization_id = $2' },
          { name: 'tenant delete beside another organization delete', params: [emptyOrganizationId, tenantId],
            sql: `WITH organization AS (DELETE FROM public.organizations WHERE id = $1 RETURNING id)
                  DELETE FROM public.customer_tenants WHERE id = $2` },
          { name: 'organization delete beside a surviving tenant delete', params: [organizationId, survivingTenantId],
            sql: `WITH organization AS (DELETE FROM public.organizations WHERE id = $1 RETURNING id)
                  DELETE FROM public.customer_tenants WHERE id = $2` },
          // PRESERVED: deleting an organization with no live tenant. Its
          // cleanup -- nothing for the never-tenanted one; a dead authority
          // and a post-drain append for the historical one -- is what the
          // dropped cascade did, and runs with the discard owner's rights.
          { name: 'never-tenanted organization delete', params: [emptyOrganizationId], unrelated: true,
            sql: 'DELETE FROM public.organizations WHERE id = $1' },
          { name: 'historical organization delete', params: [historicalOrganizationId], unrelated: true,
            sql: 'DELETE FROM public.organizations WHERE id = $1' },
          // PRESERVED: deleting an organization WITH its live tenant, alone or
          // beside a direct deletion of that same tenant. The authority goes
          // by its validated foreign key to the organization and the discard
          // takes the appends, so every DELETE path the cascade reaches leaves
          // out a scope whose organization this statement deleted and plans no
          // protocol access for it.
          { name: 'organization delete', params: [organizationId], unrelated: true,
            sql: 'DELETE FROM public.organizations WHERE id = $1' },
          { name: 'organization delete with its own tenant', params: [tenantId, organizationId], unrelated: true,
            sql: `WITH tenant AS (DELETE FROM public.customer_tenants WHERE id = $1 RETURNING id)
                  DELETE FROM public.organizations WHERE id = $2` },
          // HARMLESS SOURCE WRITES, on the same tenant row and its connection:
          // an unregistered column, and a statement that matches no row.
          { name: 'harmless tenant write', params: [tenantId, organizationId], counts: true, unrelated: true,
            sql: `UPDATE public.customer_tenants SET updated_at = updated_at + interval '1 second'
                   WHERE id = $1 AND organization_id = $2` },
          { name: 'harmless connection write', params: [connectionId], counts: true, unrelated: true,
            sql: `UPDATE public.tenant_connections SET last_error_message = 'HAW-70 provider probe' WHERE id = $1` },
          { name: 'zero-row tenant input write', params: [absentId], counts: true, unrelated: true,
            sql: `UPDATE public.customer_tenants SET display_name = 'HAW-70 provider probe' WHERE id = $1` },
          { name: 'zero-row tenant delete', params: [absentId], counts: true, unrelated: true,
            sql: 'DELETE FROM public.customer_tenants WHERE id = $1' },
          { name: 'zero-row organization delete', params: [absentId], counts: true, unrelated: true,
            sql: 'DELETE FROM public.organizations WHERE id = $1' },
          // UNRELATED: main's own tables, and the modelled authentication schema.
          { name: 'unrelated read', params: [organizationId], unrelated: true,
            sql: 'SELECT count(*) FROM public.organizations WHERE id = $1' },
          { name: 'unrelated write', params: [organizationId], unrelated: true,
            sql: 'UPDATE public.organizations SET name = name WHERE id = $1' },
          { name: 'auth read', params: [authUserId], unrelated: true,
            sql: `SELECT count(*) FROM ${id(authSchema)}.users WHERE id = $1` },
          { name: 'auth write', params: [authUserId], unrelated: true,
            sql: `UPDATE ${id(authSchema)}.users SET email = email WHERE id = $1` },
        ]
        // Each operation runs inside a savepoint that is always rolled back,
        // which also undoes the SET LOCAL ROLE chain. Sequences are the one
        // non-transactional effect, so nothing here calls setval.
        const attempt = async (chain: readonly string[], operation: typeof operations[number]) => {
          await client.query('SAVEPOINT provider_probe')
          try {
            const before = operation.appends || operation.counts ? await pending() : null
            for (const role of chain) await client.query(`SET LOCAL ROLE ${id(role)}`)
            await client.query(operation.sql, operation.params)
            if (before === null) return 'ok'
            await client.query('RESET ROLE')
            const appended = BigInt(await pending()) - BigInt(before)
            return appended === 0n ? 'ok' : appended === 1n ? 'ok+append' : `ok+${appended}`
          } catch (error) {
            const code = (error as { code?: unknown }).code
            return code === '42501' ? 'denied' : `error:${String(code)}`
          } finally {
            await client.query('ROLLBACK TO SAVEPOINT provider_probe')
            await client.query('RELEASE SAVEPOINT provider_probe')
          }
        }
        const identities: Record<string, readonly string[]> = {
          'service_role': ['service_role'],
          'inheritor of service_role': [roles.inheritor],
          'authenticator (NOINHERIT)': [roles.authenticator],
          'authenticator SET ROLE service_role': [roles.authenticator, 'service_role'],
          'owner-rights API identity': [roles.owner],
          'pg_read_all_data reader': [roles.reader],
        }
        const matrix = async () => {
          const result: Record<string, Record<string, string>> = {}
          for (const [label, chain] of Object.entries(identities)) {
            result[label] = {}
            for (const operation of operations) result[label][operation.name] = await attempt(chain, operation)
          }
          return result
        }
        // `onPrivate` for the HAW-70 private objects and lifecycle changes,
        // `onUnrelated` for the rest, `onAllowlisted` for the two helpers.
        const profile = (onPrivate: string, onUnrelated: string, onAllowlisted = onPrivate) =>
          Object.fromEntries(operations.map(operation =>
            [operation.name, operation.unrelated ? onUnrelated : operation.allowlisted ? onAllowlisted
              : operation.appends && onPrivate === 'ok' ? 'ok+append' : onPrivate]))
        const readerResidual = {
          'authority read': 'ok', 'effective state read': 'ok', 'append log read': 'ok',
          'reconciliation marker read': 'ok', 'observation sequence draw': 'denied',
          'append id sequence read': 'ok', 'authority write': 'denied', 'publication function': 'denied',
          'input helper': 'denied', 'input projection helper': 'denied', 'tenant input write': 'denied',
          'tenant insert': 'denied', 'tenant delete': 'denied',
          'tenant delete beside another organization delete': 'denied',
          'organization delete beside a surviving tenant delete': 'denied', 'organization delete': 'denied',
          'organization delete with its own tenant': 'denied',
          'never-tenanted organization delete': 'denied', 'historical organization delete': 'denied',
          'harmless tenant write': 'denied',
          'harmless connection write': 'denied', 'zero-row tenant input write': 'denied',
          'zero-row tenant delete': 'denied', 'zero-row organization delete': 'denied',
          'unrelated read': 'ok', 'unrelated write': 'denied', 'auth read': 'ok', 'auth write': 'denied',
        }
        const exposedMatrix = await matrix()
        t.diagnostic(`provider matrix BEFORE any restriction: ${JSON.stringify(exposedMatrix)}`)
        // THE NEGATIVE CONTROL: under the provider default, service_role -- and
        // anything that inherits or SETs to it -- reaches every private object.
        assert.deepEqual(exposedMatrix, {
          'service_role': profile('ok', 'ok'),
          'inheritor of service_role': profile('ok', 'ok'),
          'authenticator (NOINHERIT)': profile('denied', 'denied'),
          'authenticator SET ROLE service_role': profile('ok', 'ok'),
          'owner-rights API identity': profile('ok', 'ok'),
          'pg_read_all_data reader': readerResidual,
        })

        // ---- MUTATION CONTROLS, each confirmed applied, each rolled back ---
        // A textual mutation must change the block, or its control proves nothing.
        const edited = (label: string, original: string, from: string | RegExp, to: string) => {
          const sql = original.replace(from, to)
          assert.notEqual(sql, original, `${label}: the mutation changed the block`)
          return sql
        }
        const mutated = async (label: string, sql: string, setup?: () => Promise<void>) => {
          await client.query('SAVEPOINT provider_mutation')
          try {
            if (setup !== undefined) await setup()
            await client.query(sql)
            return { label, outcome: 'completed', code: undefined, detail: undefined,
              keys: (await access('service_role')) }
          } catch (error) {
            return { label, outcome: String((error as Error).message),
              code: (error as { code?: string }).code, detail: (error as { detail?: string }).detail, keys: null }
          } finally {
            await client.query('ROLLBACK TO SAVEPOINT provider_mutation')
            await client.query('RELEASE SAVEPOINT provider_mutation')
          }
        }
        const authority = restriction('20261109150300_tenant_health_source_authority_table')
        const ledger = restriction('20261130190000_tenant_health_source_invalidation_log')
        const writers = restriction('20261130190200_tenant_health_remaining_input_writers')
        // Every refusal is asserted with its SQLSTATE and the target it names
        // (the superuser refusal names none), so it is the listed object -- not
        // an earlier one -- that tripped the stated arm.
        const refusal = (result: { label: string; outcome: string; code?: string; detail?: string }) => {
          assert.equal(result.code, '42501', `${result.label}: refused with insufficient_privilege`)
          return [result.outcome, result.detail]
        }
        // (a) A target its block forgets stays exposed, and only that one: the
        // catalog-derived set and the staged upgrade's boundary check find it.
        // This control is a completion, not a refusal.
        const omittedLine = "    ['function', 'public.tenant_health_invalidate_on_tenant_input_change()'],\n"
        assert.equal(writers.block.split(omittedLine).length, 2, 'the omitted target line exists once')
        const omission = await mutated('omitted target', edited('omitted target', writers.block, omittedLine, ''))
        assert.equal(omission.outcome, 'completed', 'the block cannot see what it does not list')
        assert.deepEqual(writers.targets.filter(key => {
          const row = omission.keys!.get(key)!
          return row.entries !== '' || row.effective
        }), ['function:public.tenant_health_invalidate_on_tenant_input_change()'])
        // (b) With the revoke disabled, the block's own postcondition refuses,
        // at its first target.
        const revoke = /^ {4}EXECUTE pg_catalog\.format\('REVOKE ALL PRIVILEGES ON %s %s FROM service_role',\n[^;]*;\n/m
        assert.equal(authority.block.match(new RegExp(revoke.source, 'gm'))?.length, 1)
        assert.deepEqual(refusal(await mutated('revoke disabled',
          edited('revoke disabled', authority.block, revoke, '    NULL;\n'))),
        ['TENANT_HEALTH_PROVIDER_GRANT_SURVIVES', 'public.tenant_health_source_authorities'])
        // (c) Access INHERITED through a membership survives any object revoke,
        // and the effective postcondition refuses it.
        assert.deepEqual(refusal(await mutated('inherited access', authority.block, async () => {
          await client.query(`CREATE ROLE ${id(roles.holder)} NOLOGIN`)
          await client.query(`GRANT SELECT ON public.tenant_health_source_authorities TO ${id(roles.holder)}`)
          await client.query(`GRANT ${id(roles.holder)} TO service_role WITH INHERIT TRUE`)
        })), ['TENANT_HEALTH_PROVIDER_ACCESS_SURVIVES', 'public.tenant_health_source_authorities'])
        // (d) A superuser provider role cannot be contained by object grants.
        assert.deepEqual(refusal(await mutated('superuser provider', authority.block, async () => {
          await client.query('ALTER ROLE service_role SUPERUSER')
        })), ['TENANT_HEALTH_PROVIDER_ROLE_IS_SUPERUSER', undefined])
        // (e) A non-owner applying it would only WARN on each revoke; it refuses.
        assert.deepEqual(refusal(await mutated('non-owner applier', authority.block, async () => {
          await client.query(`SET LOCAL ROLE ${id(roles.inheritor)}`)
        })), ['TENANT_HEALTH_PROVIDER_TARGET_UNRESTRICTABLE', 'public.tenant_health_source_authorities'])
        // (f) A target of another kind than listed is refused, not revoked as it.
        assert.deepEqual(refusal(await mutated('kind mismatch', edited('kind mismatch', ledger.block,
          "['view', 'public.tenant_health_source_authority_state']",
          "['table', 'public.tenant_health_source_authority_state']"))),
        ['TENANT_HEALTH_PROVIDER_TARGET_UNRESTRICTABLE', 'public.tenant_health_source_authority_state'])
        // (g) A missing target is refused rather than skipped.
        assert.deepEqual(refusal(await mutated('missing target', edited('missing target', authority.block,
          "'public.tenant_health_observation_sequence'", "'public.tenant_health_observation_sequence_absent'"))),
        ['TENANT_HEALTH_PROVIDER_TARGET_UNRESTRICTABLE', 'public.tenant_health_observation_sequence_absent'])
        // (h) A target the PROVIDER owns is refused: an owner keeps every right
        // whatever is revoked. The applier is a superuser here, so neither the
        // missing-object nor the non-owner arm can be what refuses.
        assert.deepEqual(refusal(await mutated('provider-owned target', writers.block, async () => {
          await client.query('ALTER FUNCTION public.tenant_health_invalidate_on_tenant_input_change() OWNER TO service_role')
        })), ['TENANT_HEALTH_PROVIDER_TARGET_UNRESTRICTABLE',
          'public.tenant_health_invalidate_on_tenant_input_change()'])
        // (i) and (j): the effective postcondition on a FUNCTION and on a
        // SEQUENCE target, each through access inherited from a holder.
        assert.deepEqual(refusal(await mutated('inherited function access', writers.block, async () => {
          await client.query(`CREATE ROLE ${id(roles.holder)} NOLOGIN`)
          await client.query(`GRANT EXECUTE ON FUNCTION public.tenant_health_invalidate_on_tenant_update() TO ${id(roles.holder)}`)
          await client.query(`GRANT ${id(roles.holder)} TO service_role WITH INHERIT TRUE`)
        })), ['TENANT_HEALTH_PROVIDER_ACCESS_SURVIVES', 'public.tenant_health_invalidate_on_tenant_update()'])
        assert.deepEqual(refusal(await mutated('inherited sequence access', authority.block, async () => {
          await client.query(`CREATE ROLE ${id(roles.holder)} NOLOGIN`)
          await client.query(`GRANT USAGE ON SEQUENCE public.tenant_health_observation_sequence TO ${id(roles.holder)}`)
          await client.query(`GRANT ${id(roles.holder)} TO service_role WITH INHERIT TRUE`)
        })), ['TENANT_HEALTH_PROVIDER_ACCESS_SURVIVES', 'public.tenant_health_observation_sequence'])
        // (k) A COLUMN grant from another grantor survives the owner's revoke --
        // a REVOKE removes only its own grantor's entries -- and the grant
        // postcondition refuses it before any effective check runs.
        assert.deepEqual(refusal(await mutated('column grant from another grantor', authority.block, async () => {
          await client.query(`CREATE ROLE ${id(roles.holder)} NOLOGIN`)
          await client.query(`GRANT USAGE ON SCHEMA public TO ${id(roles.holder)}`)
          await client.query(`GRANT SELECT (organization_id) ON public.tenant_health_source_authorities
            TO ${id(roles.holder)} WITH GRANT OPTION`)
          await client.query(`SET LOCAL ROLE ${id(roles.holder)}`)
          await client.query('GRANT SELECT (organization_id) ON public.tenant_health_source_authorities TO service_role')
          await client.query('RESET ROLE')
        })), ['TENANT_HEALTH_PROVIDER_GRANT_SURVIVES', 'public.tenant_health_source_authorities'])
        // (l) The COLUMN arm of the effective postcondition: a column grant
        // INHERITED from a holder gives no table-level privilege, so only
        // `has_any_column_privilege` can see it -- and (l') with that arm
        // removed, the same access commits unseen, so the arm is load-bearing.
        const inheritedColumn = async () => {
          await client.query(`CREATE ROLE ${id(roles.holder)} NOLOGIN`)
          await client.query(`GRANT SELECT (organization_id) ON public.tenant_health_source_authorities TO ${id(roles.holder)}`)
          await client.query(`GRANT ${id(roles.holder)} TO service_role WITH INHERIT TRUE`)
        }
        assert.deepEqual(refusal(await mutated('inherited column access', authority.block, inheritedColumn)),
          ['TENANT_HEALTH_PROVIDER_ACCESS_SURVIVES', 'public.tenant_health_source_authorities'])
        const columnArm = /\n {11}OR pg_catalog\.has_any_column_privilege\(provider_oid, target_oid,\n {16}'SELECT, INSERT, UPDATE, REFERENCES'\)/
        assert.equal(authority.block.match(new RegExp(columnArm.source, 'g'))?.length, 1)
        const unseen = await mutated('column arm removed',
          edited('column arm removed', authority.block, columnArm, ''), inheritedColumn)
        assert.equal(unseen.outcome, 'completed')
        assert.equal(unseen.keys!.get('table:public.tenant_health_source_authorities')?.effective, true)

        // ---- THE ALLOWLIST GUARD, each property it checks ----------------
        // The real helpers pass it; each weakening below is refused with the
        // helper it names, inside the creating transaction, before COMMIT.
        assert.equal((await mutated('allowlist as committed', allowlist.block)).outcome, 'completed')
        const helperDigest = async (identity: string) => (await client.query<{ digest: string }>(
          `SELECT encode(sha256(convert_to(prosrc, 'UTF8')), 'hex') AS digest FROM pg_proc
            WHERE oid = $1::regprocedure`, [identity])).rows[0].digest
        for (const [label, setup, refused] of [
          ['a volatile helper', 'ALTER FUNCTION public.tenant_health_input_columns(regclass) VOLATILE',
            'public.tenant_health_input_columns(regclass)'],
          ['a SECURITY DEFINER helper',
            'ALTER FUNCTION public.tenant_health_input_projection(jsonb, text[]) SECURITY DEFINER',
            'public.tenant_health_input_projection(jsonb, text[])'],
          ['a widened search_path',
            'ALTER FUNCTION public.tenant_health_input_columns(regclass) SET search_path = public, pg_catalog',
            'public.tenant_health_input_columns(regclass)'],
          ['a changed body', `CREATE OR REPLACE FUNCTION public.tenant_health_input_projection(row_data jsonb, relevant text[])
            RETURNS jsonb LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog AS $body$
            BEGIN RETURN row_data; END $body$`, 'public.tenant_health_input_projection(jsonb, text[])'],
          ['a grant option to the provider',
            'GRANT EXECUTE ON FUNCTION public.tenant_health_input_columns(regclass) TO service_role WITH GRANT OPTION',
            'public.tenant_health_input_columns(regclass)'],
        ] as const) {
          assert.deepEqual(refusal(await mutated(label, allowlist.block, async () => { await client.query(setup) })),
            ['TENANT_HEALTH_PROVIDER_ALLOWLIST_VIOLATION', refused], label)
        }
        // Neither the provider nor a superuser applier is special: a grant
        // option held by ANY role, and a helper owned by any role but the
        // applying one -- which a superuser applier can act as -- are refused.
        for (const [label, statement, refused] of [
          ['a grant option to another role',
            'GRANT EXECUTE ON FUNCTION public.tenant_health_input_columns(regclass) TO %s WITH GRANT OPTION',
            'public.tenant_health_input_columns(regclass)'],
          ['a helper owned by another role',
            'ALTER FUNCTION public.tenant_health_input_projection(jsonb, text[]) OWNER TO %s',
            'public.tenant_health_input_projection(jsonb, text[])'],
        ] as const) {
          assert.deepEqual(refusal(await mutated(label, allowlist.block, async () => {
            await client.query(`CREATE ROLE ${id(roles.holder)} NOLOGIN`)
            await client.query(statement.replace('%s', id(roles.holder)))
          })), ['TENANT_HEALTH_PROVIDER_ALLOWLIST_VIOLATION', refused], label)
        }
        // A MUTATING helper cannot be allowlisted even with its exact digest:
        // it is volatile, so the guard refuses it.
        const mutating = 'public.tenant_health_invalidate_on_tenant_update()'
        assert.deepEqual(refusal(await mutated('a mutating helper allowlisted', edited('a mutating helper allowlisted',
          allowlist.block, "  allowlisted CONSTANT text[] := ARRAY[\n",
          `  allowlisted CONSTANT text[] := ARRAY[\n    ['${mutating}', '${await helperDigest(mutating)}'],\n`))),
        ['TENANT_HEALTH_PROVIDER_ALLOWLIST_VIOLATION', mutating])

        // ---- EACH TRANSACTION'S BLOCK, in deployment order ----------------
        // Replayed against the real objects, after each block exactly the
        // objects THAT BLOCK AND ITS PREDECESSORS LIST are restricted; those
        // listed later are untouched and still carry the default; the two
        // allowlisted helpers hold exactly the default throughout, and their
        // guard runs where their transaction runs it; nothing outside the
        // private set moved. That each list is exactly what its
        // own transaction creates is read from the bytes by the runner suite's
        // static check, and the committed boundaries of a real deployment are
        // observed by the staged upgrade; this replay does not itself observe
        // a boundary or main's interleaved migrations.
        const untouched = [...exposed.values()].filter(row => !privateKeys.has(row.key))
        assert.ok(untouched.some(row => row.key === 'table:public.tenant_audit_reconciliation_work'))
        assert.ok(untouched.some(row =>
          row.key === 'function:public.tenant_audit_reconciliation_revision_monotonic()'))
        assert.ok(untouched.some(row => row.key === 'table:public.customer_tenants'))
        assert.ok(untouched.some(row => row.key === 'table:public.tenant_health_snapshots'))
        const restricted = new Set<string>()
        for (const { migration, block, targets: own } of restrictions) {
          if (migration === allowlist.migration) await client.query(allowlist.block)
          await client.query(block)
          for (const key of own) restricted.add(key)
          const now = await access('service_role')
          for (const key of allowlisted) {
            const row = now.get(key)
            assert.ok(row !== undefined, key)
            assert.equal(row.entries, providerDefault(key, applier.name), `${migration}: ${key} keeps exactly the default`)
            assert.equal(row.column_entries, 0, `${migration}: ${key}`)
            assert.equal(row.effective, true, `${migration}: ${key} stays executable`)
            assert.equal(row.owner, applier.name, `${migration}: ${key} is owned by the applying role`)
          }
          for (const key of targets) {
            const row = now.get(key)
            assert.ok(row !== undefined, key)
            if (restricted.has(key)) {
              assert.equal(row.entries, '', `${migration}: no service_role entry on ${key}`)
              assert.equal(row.column_entries, 0, `${migration}: ${key}`)
              assert.equal(row.effective, false, `${migration}: no effective service_role access to ${key}`)
              assert.equal(row.owner, applier.name, `${migration}: ${key} is owned by the applying role`)
            } else {
              assert.equal(row.entries, providerDefault(key, row.owner), `${migration}: ${key} not yet its turn`)
              assert.equal(row.effective, true, `${migration}: ${key} not yet its turn`)
            }
          }
          assert.deepEqual([...now.values()].filter(row => !privateKeys.has(row.key)), untouched,
            `${migration}: every other object keeps exactly what service_role held`)
        }
        assert.deepEqual([...restricted].sort(), targets)
        assert.deepEqual((await client.query(DEFAULT_ACL)).rows, modelledDefaults,
          'no default privilege changed')
        assert.deepEqual((await client.query<{ key: string }>(PRIVATE_FROM_CATALOG)).rows
          .map(row => row.key).sort(), [...privateKeys].sort())
        for (const [label, role] of [['inheritor', roles.inheritor],
          ['authenticator', roles.authenticator]] as const) {
          const reach = await access(role)
          for (const key of targets) assert.equal(reach.get(key)?.effective, false, `${label}: ${key}`)
          for (const key of allowlisted) {
            assert.equal(reach.get(key)?.effective, role === roles.inheritor, `${label}: ${key}`)
          }
        }

        // ---- THE ALLOWLIST GRANTS NO PRIVATE-STATE AUTHORITY --------------
        // Of all 24 private objects, service_role reaches exactly the two
        // helpers, by EXECUTE alone.
        const providerReach = await access('service_role')
        assert.deepEqual([...privateKeys].filter(key => providerReach.get(key)!.effective).sort(), [...ALLOWLISTED])
        // What the catalog says each helper is: a plain function, not
        // set-returning, non-volatile, SECURITY INVOKER, pinned to pg_catalog,
        // in sql or plpgsql, owned by the applying role.
        assert.deepEqual((await client.query(`SELECT p.oid::regprocedure::text AS identity, p.prokind::text AS kind,
            p.proretset AS set_returning, p.provolatile::text AS volatility, p.prosecdef AS definer,
            p.proconfig::text AS config, l.lanname AS language, pg_get_userbyid(p.proowner) AS owner
          FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
          WHERE p.oid IN ('public.tenant_health_input_columns(regclass)'::regprocedure,
                          'public.tenant_health_input_projection(jsonb, text[])'::regprocedure)
          ORDER BY 1`)).rows, [
          { identity: 'tenant_health_input_columns(regclass)', kind: 'f', set_returning: false, volatility: 's',
            definer: false, config: '{search_path=pg_catalog}', language: 'sql', owner: applier.name },
          { identity: 'tenant_health_input_projection(jsonb,text[])', kind: 'f', set_returning: false,
            volatility: 'i', definer: false, config: '{search_path=pg_catalog}', language: 'plpgsql',
            owner: applier.name },
        ])
        // ---- THE HELPERS READ NO ROW ---------------------------------------
        // A role holding EXECUTE on the two helpers and NO privilege on any
        // relation runs both -- deterministically, twice -- while it cannot
        // read a customer or a protocol row. Being SECURITY INVOKER, a helper
        // that read a row would need that role's privilege and fail here.
        await client.query(`CREATE ROLE ${id(roles.bare)} NOLOGIN NOSUPERUSER NOINHERIT`)
        await client.query(`GRANT USAGE ON SCHEMA public TO ${id(roles.bare)}`)
        await client.query(`GRANT EXECUTE ON FUNCTION public.tenant_health_input_columns(regclass),
          public.tenant_health_input_projection(jsonb, text[]) TO ${id(roles.bare)}`)
        await client.query('SAVEPOINT allowlist_bare')
        try {
          await client.query(`SET LOCAL ROLE ${id(roles.bare)}`)
          const helperCalls = `SELECT public.tenant_health_input_columns('public.customer_tenants'::regclass)::text AS columns,
              public.tenant_health_input_columns('public.organizations'::regclass)::text AS unregistered,
              public.tenant_health_input_projection('{"status": "CONNECTED", "other": 1}'::jsonb,
                ARRAY['status'])::text AS projection`
          const first = (await client.query(helperCalls)).rows
          assert.deepEqual(first, [{
            columns: '{organization_id,id,microsoft_tenant_id,display_name,primary_domain,status}',
            unregistered: null, projection: '{"status": "CONNECTED"}' }])
          assert.deepEqual((await client.query(helperCalls)).rows, first)
          for (const relation of ['public.customer_tenants', 'public.tenant_health_source_authorities',
            'public.tenant_health_source_invalidations']) {
            await client.query('SAVEPOINT allowlist_bare_read')
            await assert.rejects(client.query(`SELECT 1 FROM ${relation} LIMIT 1`),
              (error: { code?: string }) => error.code === '42501', relation)
            await client.query('ROLLBACK TO SAVEPOINT allowlist_bare_read')
          }
        } finally {
          await client.query('ROLLBACK TO SAVEPOINT allowlist_bare')
          await client.query('RELEASE SAVEPOINT allowlist_bare')
        }

        // ---- A NO-OP STATEMENT ON EVERY PARTICIPATING TRIGGER CLASS --------
        // Each source table's statement-level HAW-70 triggers still fire on a
        // statement that changes no row, with empty transition tables. Every
        // one must return before naming private state, so service_role keeps
        // them all.
        const sourceTriggers = (await client.query<{ table: string; event: string; fn: string }>(`
          SELECT c.relname AS table, e.event, p.proname AS fn
            FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_proc p ON p.oid = t.tgfoid
            CROSS JOIN LATERAL (VALUES (4, 'INSERT'), (8, 'DELETE'), (16, 'UPDATE')) AS e(bit, event)
           WHERE NOT t.tgisinternal AND c.relnamespace = 'public'::regnamespace
             AND starts_with(p.proname, 'tenant_health_') AND NOT starts_with(c.relname, 'tenant_health_')
             AND t.tgtype & e.bit = e.bit AND t.tgtype & 1 = 0 AND t.tgtype & 2 = 0
           ORDER BY 1, 2, 3`)).rows
        const sourceTables = ['customer_tenants', 'directory_audit_logs', 'm365_activity_subscriptions', 'organizations',
          'sync_states', 'tenant_collection_field_states', 'tenant_connections', 'tenant_entra_snapshots', 'tenant_licenses']
        assert.deepEqual([...new Set(sourceTriggers.map(row => row.table))].sort(), sourceTables,
          'every source table carrying a HAW-70 statement trigger is probed')
        assert.deepEqual([...new Set(sourceTriggers.map(row => row.fn))].sort(), [
          'tenant_health_discard_on_organization_delete', 'tenant_health_invalidate_on_audit_change',
          'tenant_health_invalidate_on_input_snapshot_change', 'tenant_health_invalidate_on_sync_state_change',
          'tenant_health_invalidate_on_tenant_input_change', 'tenant_health_invalidate_on_tenant_update',
          'tenant_health_tombstone_on_tenant_delete'], 'every statement-level trigger function class is reached')
        const noOp = (table: string, event: string) => event === 'INSERT'
          ? `INSERT INTO public.${id(table)} SELECT * FROM public.${id(table)} WHERE false`
          : event === 'UPDATE' ? `UPDATE public.${id(table)} SET id = id WHERE false`
            : `DELETE FROM public.${id(table)} WHERE false`
        const asProvider = async (chain: readonly string[], sql: string, params: unknown[] = []) => {
          await client.query('SAVEPOINT provider_no_op')
          try {
            for (const role of chain) await client.query(`SET LOCAL ROLE ${id(role)}`)
            return { code: 'ok', rows: (await client.query(sql, params)).rowCount, message: '' }
          } catch (error) {
            return { code: String((error as { code?: unknown }).code),
              rows: null, message: String((error as Error).message) }
          } finally {
            await client.query('ROLLBACK TO SAVEPOINT provider_no_op')
            await client.query('RELEASE SAVEPOINT provider_no_op')
          }
        }
        for (const [label, chain] of [['service_role', ['service_role']],
          ['inheritor of service_role', [roles.inheritor]],
          ['authenticator SET ROLE service_role', [roles.authenticator, 'service_role']]] as const) {
          for (const { table, event } of sourceTriggers) {
            assert.deepEqual(await asProvider(chain, noOp(table, event)), { code: 'ok', rows: 0, message: '' },
              `${label}: no-op ${event} on ${table}`)
          }
        }
        // NEGATIVE CONTROLS: each early return, and the allowlist, is what
        // keeps a no-op or harmless statement free of private state. Without
        // it the SAME statement is refused on a private object. The discard
        // runs with its owner's rights, so its early return guards a zero-row
        // statement only when it runs as the invoker: its control removes both.
        // The tombstone's emptiness check is backed by its return when no
        // deleted tenant's organization survives -- an empty statement leaves
        // none -- so its control removes both of those.
        const withoutEarlyReturn = async (fn: string, transition: string) => {
          const definition = (await client.query<{ sql: string }>(
            'SELECT pg_get_functiondef($1::regprocedure) AS sql', [fn])).rows[0].sql
          const emptiness = edited(`${fn} without its early return`, definition, new RegExp(String.raw`\n  IF NOT EXISTS \(SELECT 1 FROM ${transition}\) THEN\n    RETURN NULL;\n  END IF;`), '')
          const survival = new RegExp(String.raw`\n  IF NOT EXISTS \(SELECT 1 FROM ${transition} AS deleted\n +WHERE EXISTS \(SELECT 1 FROM public\.organizations AS parent WHERE parent\.id = deleted\.organization_id\)\) THEN\n    RETURN NULL;\n  END IF;`)
          const replaced = survival.test(emptiness)
            ? edited(`${fn} without its survival return`, emptiness, survival, '') : emptiness
          return replaced.includes('\n SECURITY DEFINER\n')
            ? edited(`${fn} as the invoker`, replaced, '\n SECURITY DEFINER\n', '\n SECURITY INVOKER\n') : replaced
        }
        for (const [fn, transition, statement] of [
          ['public.tenant_health_discard_on_organization_delete()', 'organization_deleted_rows',
            'DELETE FROM public.organizations WHERE false'],
          ['public.tenant_health_tombstone_on_tenant_delete()', 'tenant_deleted_rows',
            'DELETE FROM public.customer_tenants WHERE false'],
        ] as const) {
          const replaced = await withoutEarlyReturn(fn, transition)
          await client.query('SAVEPOINT early_return_control')
          try {
            await client.query(replaced)
            const refused = await asProvider(['service_role'], statement)
            assert.equal(refused.code, '42501', `${fn}: without its early return a no-op is refused`)
            assert.match(refused.message, /^permission denied for (table|sequence|view) tenant_health_/)
          } finally {
            await client.query('ROLLBACK TO SAVEPOINT early_return_control')
            await client.query('RELEASE SAVEPOINT early_return_control')
          }
        }
        // ---- EVERY VERSION A STOPPED DEPLOYMENT CAN LEAVE INSTALLED --------
        // Between two committed migrations the source triggers run whatever
        // version of each function the last commit installed, not the final
        // one. Each version of each statement-level source function, replayed
        // from its migration's committed bytes, keeps every no-op statement
        // free of private state. Where a version names private state before
        // it reads a transition row, its early returns are load-bearing -- the
        // same no-op is refused without them -- and the version still refuses
        // its semantic change. The versions that touch the authority only
        // inside a loop over the transition rows, or only for scopes collected
        // from them, need none: an empty statement never plans that access.
        //
        // EVERY DELETE PATH, IN EVERY VERSION, also leaves out a scope whose
        // organization the statement deleted, by one exact read of
        // `organizations`, before any protocol access. So in each version the
        // populated organization's cascade applies for service_role, and is
        // refused with that version's read neutralized; a DELETE whose
        // organization survives is still refused; and a zero-row DELETE by a
        // role that cannot read `organizations` applies, because an emptiness
        // check runs before the read -- without those checks it is refused at
        // the read. This replays function bodies against the final relations
        // and grants, not at their committed stops. The staged upgrade
        // observes ACLs and history at the boundaries and runs no DML there;
        // the upgrade-stop test at the end of this file runs DML after each
        // committed stop.
        const versionPattern = /^CREATE (?:OR REPLACE )?FUNCTION public\.(tenant_health_\w+)\(\)\nRETURNS trigger\n[\s\S]*?\n\$\$;$/gm
        const statementFunctions = new Set(sourceTriggers.map(row => row.fn))
        const versions = readdirSync(MIGRATIONS_DIRECTORY).filter(name => /^\d{14}_/.test(name)).sort()
          .flatMap(migration => [...readFileSync(`${MIGRATIONS_DIRECTORY}${migration}/migration.sql`, 'utf8')
            .matchAll(versionPattern)].filter(match => statementFunctions.has(match[1])).map(match => ({
            migration, fn: match[1],
            sql: match[0].replace(/^CREATE (?:OR REPLACE )?FUNCTION/, 'CREATE OR REPLACE FUNCTION') })))
        assert.deepEqual(versions.map(version => `${version.migration.slice(0, 14)} ${version.fn}`), [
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
        const PARENT = 'EXISTS (SELECT 1 FROM public.organizations AS parent WHERE parent.id = deleted.organization_id)'
        const emptinessChecks = /\n *IF NOT EXISTS \(SELECT 1 FROM \w+_rows(?:\n *WHERE resource_type IN \('AUTH_REGISTRATIONS', 'RISKY_USERS'\))?\) THEN\n *RETURN NULL;\n *END IF;/g
        const survivalReturns = /\n *IF NOT EXISTS \(SELECT 1 FROM \w+_rows AS deleted\n *WHERE EXISTS \(SELECT 1 FROM public\.organizations AS parent WHERE parent\.id = deleted\.organization_id\)\) THEN\n *RETURN NULL;\n *END IF;/g
        const triggersOf = (fn: string) => sourceTriggers.filter(row => row.fn === fn)
        const versionLabel = (version: typeof versions[number]) => `${version.migration.slice(0, 14)} ${version.fn}`
        const filtered = versions.filter(version => version.sql.includes(PARENT)).map(versionLabel)
        assert.deepEqual(filtered, versions.filter(version => version.fn !== 'tenant_health_discard_on_organization_delete'
          && triggersOf(version.fn).some(row => row.event === 'DELETE')).map(versionLabel),
        'every version of every DELETE path the cascade reaches reads the parent organization')
        assert.deepEqual(filtered, [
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
        const semanticChange: Record<string, { sql: string; params: unknown[] }> = {
          tenant_health_tombstone_on_tenant_delete: { params: [tenantId, organizationId],
            sql: 'DELETE FROM public.customer_tenants WHERE id = $1 AND organization_id = $2' },
          tenant_health_invalidate_on_audit_change: { params: [organizationId, tenantId],
            sql: `INSERT INTO public.directory_audit_logs (id, organization_id, customer_tenant_id,
                    microsoft_audit_id, event_date_time, activity_display_name, raw, expires_at)
                  VALUES (gen_random_uuid(), $1, $2, gen_random_uuid()::text, now(), 'HAW-70 provider probe',
                    '{}'::jsonb, now() + interval '1 day')` },
        }
        // A DELETE of a row whose organization survives, one per family.
        const survivingDelete: Record<string, { sql: string; params: unknown[] }> = {
          tenant_health_tombstone_on_tenant_delete: { params: [tenantId],
            sql: 'DELETE FROM public.customer_tenants WHERE id = $1' },
          tenant_health_invalidate_on_audit_change: { params: [tenantId],
            sql: 'DELETE FROM public.directory_audit_logs WHERE customer_tenant_id = $1' },
          tenant_health_invalidate_on_sync_state_change: { params: [tenantId],
            sql: 'DELETE FROM public.sync_states WHERE customer_tenant_id = $1' },
          tenant_health_invalidate_on_input_snapshot_change: { params: [tenantId],
            sql: 'DELETE FROM public.tenant_entra_snapshots WHERE customer_tenant_id = $1' },
          tenant_health_invalidate_on_tenant_input_change: { params: [connectionId],
            sql: 'DELETE FROM public.tenant_connections WHERE id = $1' },
        }
        // One row of every family under the populated organization, so its
        // cascade reaches each DELETE path. Seeded by the owner inside the
        // replay's own savepoint, before a version is installed.
        const seedFamilies = async () => {
          await client.query(`INSERT INTO public.directory_audit_logs (id, organization_id, customer_tenant_id,
              microsoft_audit_id, event_date_time, activity_display_name, raw, expires_at)
            VALUES (gen_random_uuid(), $1, $2, gen_random_uuid()::text, now(), 'HAW-70 provider cascade',
              '{}'::jsonb, now() + interval '1 day')`, [organizationId, tenantId])
          await client.query(`INSERT INTO public.sync_states (id, organization_id, customer_tenant_id, resource_type, updated_at)
            VALUES (gen_random_uuid(), $1, $2, 'USERS', now())`, [organizationId, tenantId])
          await client.query(`INSERT INTO public.tenant_entra_snapshots (id, organization_id, customer_tenant_id,
              resource_type, payload, observed_at, updated_at)
            VALUES (gen_random_uuid(), $1, $2, 'AUTH_REGISTRATIONS', '[]'::jsonb, now(), now())`,
          [organizationId, tenantId])
        }
        const deleteTables = [...new Set(sourceTriggers.filter(row => row.event === 'DELETE'
          && row.table !== 'organizations').map(row => row.table))]
        await client.query(`CREATE ROLE ${id(roles.parentless)} NOLOGIN NOSUPERUSER NOINHERIT BYPASSRLS`)
        await client.query(`GRANT USAGE ON SCHEMA public TO ${id(roles.parentless)}`)
        await client.query(`GRANT DELETE ON ${deleteTables.map(table => `public.${id(table)}`).join(', ')}
          TO ${id(roles.parentless)}`)
        await client.query(`GRANT EXECUTE ON FUNCTION public.tenant_health_input_columns(regclass),
          public.tenant_health_input_projection(jsonb, text[]) TO ${id(roles.parentless)}`)
        const privateRefusal = /^permission denied for (table|sequence|view) tenant_health_/
        // The function a provider refusal came from: the innermost PL/pgSQL
        // frame of its context. A surviving deletion also cascades to child
        // rows whose own invalidators refuse the provider, so the code and
        // message alone cannot show that the version under test refused it.
        const refusalOrigin = async (sql: string, params: unknown[]) => {
          await client.query('SAVEPOINT provider_refusal')
          try {
            await client.query('SET LOCAL ROLE service_role')
            await client.query(sql, params)
            return null
          } catch (error) {
            const where = (error as { where?: unknown }).where
            return /PL\/pgSQL function (?:public\.)?(\w+)\(/.exec(typeof where === 'string' ? where : '')?.[1] ?? null
          } finally {
            await client.query('ROLLBACK TO SAVEPOINT provider_refusal')
            await client.query('RELEASE SAVEPOINT provider_refusal')
          }
        }
        const strippedRefusals: Record<string, string[]> = {}
        for (const version of versions) {
          const name = versionLabel(version)
          await client.query('SAVEPOINT installed_version')
          try {
            await seedFamilies()
            await client.query(version.sql)
            for (const { table, event } of triggersOf(version.fn)) {
              assert.deepEqual(await asProvider(['service_role'], noOp(table, event)),
                { code: 'ok', rows: 0, message: '' }, `${name}: no-op ${event} on ${table}`)
            }
            if (version.sql.includes(PARENT)) {
              const direct = survivingDelete[version.fn]
              const refused = await asProvider(['service_role'], direct.sql, direct.params)
              assert.equal(refused.code, '42501', `${name}: a DELETE whose organization survives`)
              assert.match(refused.message, privateRefusal, name)
              assert.equal(await refusalOrigin(direct.sql, direct.params), version.fn,
                `${name}: refused by the replayed version itself, not by a cascaded family's guard`)
              assert.deepEqual(await asProvider(['service_role'], 'DELETE FROM public.organizations WHERE id = $1',
                [organizationId]), { code: 'ok', rows: 1, message: '' }, `${name}: the populated organization's cascade`)
              for (const { table } of triggersOf(version.fn).filter(row => row.event === 'DELETE')) {
                assert.deepEqual(await asProvider([roles.parentless], noOp(table, 'DELETE')),
                  { code: 'ok', rows: 0, message: '' }, `${name}: a zero-row DELETE on ${table} reads no organization`)
              }
              await client.query(edited(`${name} with its parent read neutralized`, version.sql,
                new RegExp(PARENT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), 'true'))
              const unfiltered = await asProvider(['service_role'], 'DELETE FROM public.organizations WHERE id = $1',
                [organizationId])
              assert.equal(unfiltered.code, '42501', `${name} neutralized: the cascade reaches protocol state`)
              assert.match(unfiltered.message, privateRefusal, name)
              await client.query(edited(`${name} without its emptiness checks`, version.sql, emptinessChecks, ''))
              for (const { table } of triggersOf(version.fn).filter(row => row.event === 'DELETE')) {
                assert.deepEqual(await asProvider([roles.parentless], noOp(table, 'DELETE')),
                  { code: '42501', rows: null, message: 'permission denied for table organizations' },
                  `${name} without its emptiness checks: a zero-row DELETE on ${table}`)
              }
            }
            const stripped = version.sql.replace(emptinessChecks, '').replace(survivalReturns, '')
            if (stripped === version.sql) continue
            await client.query(stripped)
            const refusedEvents: string[] = []
            for (const { table, event } of triggersOf(version.fn)) {
              const outcome = await asProvider(['service_role'], noOp(table, event))
              if (outcome.code === 'ok') continue
              assert.deepEqual([outcome.code, outcome.message],
                ['42501', 'permission denied for table tenant_health_source_authorities'],
                `${name} without its early returns: no-op ${event} on ${table}`)
              refusedEvents.push(`${event} ${table}`)
            }
            if (refusedEvents.length === 0) continue
            strippedRefusals[name] = refusedEvents
            await client.query(version.sql)
            const change = semanticChange[version.fn]
            const semantic = await asProvider(['service_role'], change.sql, change.params)
            assert.deepEqual([semantic.code, semantic.message],
              ['42501', 'permission denied for table tenant_health_source_authorities'], `${name}: semantic change`)
          } finally {
            await client.query('ROLLBACK TO SAVEPOINT installed_version')
            await client.query('RELEASE SAVEPOINT installed_version')
          }
        }
        assert.deepEqual(strippedRefusals, {
          '20261113021500 tenant_health_tombstone_on_tenant_delete': ['DELETE customer_tenants'],
          '20261113031300 tenant_health_invalidate_on_audit_change':
            ['DELETE directory_audit_logs', 'INSERT directory_audit_logs', 'UPDATE directory_audit_logs'],
          '20261130190100 tenant_health_tombstone_on_tenant_delete': ['DELETE customer_tenants'],
          '20261203120000 tenant_health_tombstone_on_tenant_delete': ['DELETE customer_tenants'],
        })

        await client.query('SAVEPOINT allowlist_control')
        try {
          await client.query('REVOKE EXECUTE ON FUNCTION public.tenant_health_input_columns(regclass) FROM service_role')
          for (const sql of [noOp('tenant_connections', 'UPDATE'), `UPDATE public.customer_tenants
              SET updated_at = updated_at + interval '1 second' WHERE id = $1`]) {
            const refused = await asProvider(['service_role'], sql, sql.includes('$1') ? [tenantId] : [])
            assert.deepEqual([refused.code, refused.message],
              ['42501', 'permission denied for function tenant_health_input_columns'], sql)
          }
        } finally {
          await client.query('ROLLBACK TO SAVEPOINT allowlist_control')
          await client.query('RELEASE SAVEPOINT allowlist_control')
        }

        const restrictedMatrix = await matrix()
        t.diagnostic(`provider matrix AFTER every restriction: ${JSON.stringify(restrictedMatrix)}`)
        // service_role -- and what inherits or SETs to it -- keeps every
        // harmless and unrelated write, the two pure helpers and the deletion
        // of an organization, with or without a live tenant, and is refused
        // every private object and every tenant lifecycle change, a tenant
        // whose organization survives the statement included.
        assert.deepEqual(restrictedMatrix, {
          'service_role': profile('denied', 'ok', 'ok'),
          'inheritor of service_role': profile('denied', 'ok', 'ok'),
          'authenticator (NOINHERIT)': profile('denied', 'denied'),
          'authenticator SET ROLE service_role': profile('denied', 'ok', 'ok'),
          'owner-rights API identity': profile('ok', 'ok'),
          // A residual the restriction does not claim to remove, unchanged by it.
          'pg_read_all_data reader': readerResidual,
        })
        t.diagnostic(`ownership: ${targets.length} private objects owned by the applying role; `
          + 'the modelled API identity holds the owner role\'s rights by INHERIT membership and is also '
          + 'a member of service_role, which after the restriction confers nothing on the private objects')

        // ---- PAIRED ON ONE FIXTURE: HARMLESS SUCCEEDS, SEMANTIC IS REFUSED WHOLE
        // The SAME role, on the SAME tenant row. A write to an unregistered
        // column applies -- so service_role keeps its write on customer_tenants
        // -- and appends nothing; a write to a registered column is refused as
        // a whole. Atomicity is PostgreSQL's: the refused statement's tenant
        // row, authority revision and append log are rolled back with it, which
        // the comparison below restates. What it adds is the two sequences,
        // which no rollback restores: neither advanced, so the refusal came
        // before any append or observation was drawn.
        const sourceState = async () => (await client.query(`SELECT t.display_name, t.updated_at::text AS updated,
            a.incarnation::text, a.source_revision::text, a.live, a.current_snapshot_id::text AS pointer,
            (SELECT count(*) FROM public.tenant_health_source_invalidations i
              WHERE i.organization_id = t.organization_id AND i.customer_tenant_id = t.id)::text AS pending,
            (SELECT last_value::text || '/' || is_called::text
               FROM public.tenant_health_source_invalidations_id_seq) AS append_ids,
            (SELECT last_value::text || '/' || is_called::text
               FROM public.tenant_health_observation_sequence) AS observations,
            (SELECT count(*) FROM public.organizations WHERE id = ANY($3::uuid[]))::text AS organizations
          FROM public.customer_tenants t
          JOIN public.tenant_health_source_authorities a
            ON a.organization_id = t.organization_id AND a.customer_tenant_id = t.id
          WHERE t.id = $1 AND t.organization_id = $2`, [tenantId, organizationId,
          [organizationId, emptyOrganizationId]])).rows
        const beforeWrite = await sourceState()
        assert.equal(beforeWrite.length, 1)
        assert.equal(beforeWrite[0].organizations, '2')
        const asServiceRole = async (sql: string, params: unknown[]) => {
          await client.query('SAVEPOINT untrusted_source_write')
          try {
            await client.query('SET LOCAL ROLE service_role')
            const rows = (await client.query(sql, params)).rowCount
            await client.query('RESET ROLE')
            return { outcome: 'applied', rows, message: '', state: await sourceState() }
          } catch (error) {
            return { outcome: String((error as { code?: unknown }).code), rows: null,
              message: String((error as Error).message), state: null }
          } finally {
            await client.query('ROLLBACK TO SAVEPOINT untrusted_source_write')
            await client.query('RELEASE SAVEPOINT untrusted_source_write')
          }
        }
        const harmless = await asServiceRole(`UPDATE public.customer_tenants
            SET updated_at = updated_at + interval '1 second' WHERE id = $1 AND organization_id = $2`,
        [tenantId, organizationId])
        assert.equal(harmless.outcome, 'applied', harmless.message)
        assert.equal(harmless.rows, 1)
        assert.notEqual(harmless.state![0].updated, beforeWrite[0].updated, 'the harmless write really applied')
        assert.deepEqual({ ...harmless.state![0], updated: beforeWrite[0].updated }, beforeWrite[0],
          'and changed nothing the protocol reads: no append, no revision, no sequence drawn')
        const untrusted = await asServiceRole(`UPDATE public.customer_tenants
            SET display_name = 'HAW-70 untrusted source write' WHERE id = $1 AND organization_id = $2`,
        [tenantId, organizationId])
        assert.equal(untrusted.outcome, '42501', 'refused as a whole, not applied without its invalidation')
        // Refused by the PROTOCOL, not by the tenant table -- the harmless write
        // above, same role and row, applied -- so the denial names a private
        // object the invalidator had to reach.
        assert.match(untrusted.message, /^permission denied for (table|sequence|view) tenant_health_/)
        assert.deepEqual(await sourceState(), beforeWrite)
        // ---- TENANT LIFECYCLE CHANGES ARE THE PROTOCOL'S, refused whole -------
        // Creating or deleting a tenant must create or retire its state, so
        // service_role is refused each, atomically, on a private object. A
        // statement that also deletes an organization changes nothing for a
        // tenant whose own organization survives it: that scope still takes
        // the invoker path at the TENANT TOMBSTONE, and the statement is
        // refused whole, the never-tenanted organization's deletion included.
        for (const [label, sql, params, message] of [
          ['tenant insert', `INSERT INTO public.customer_tenants (id, organization_id, microsoft_tenant_id, updated_at)
             VALUES (gen_random_uuid(), $1, gen_random_uuid(), now())`, [organizationId], null],
          ['tenant delete', 'DELETE FROM public.customer_tenants WHERE id = $1 AND organization_id = $2',
            [tenantId, organizationId], 'permission denied for table tenant_health_source_authorities'],
          ['tenant delete beside another organization delete', `WITH organization AS (
              DELETE FROM public.organizations WHERE id = $1 RETURNING id)
            DELETE FROM public.customer_tenants WHERE id = $2`, [emptyOrganizationId, tenantId],
          'permission denied for table tenant_health_source_authorities'],
        ] as const) {
          const refused = await asServiceRole(sql, [...params])
          assert.equal(refused.outcome, '42501', `${label}: ${refused.message}`)
          assert.match(refused.message, /^permission denied for (table|sequence|view) tenant_health_/, label)
          if (message !== null) assert.equal(refused.message, message, label)
          assert.deepEqual(await sourceState(), beforeWrite, `${label}: nothing changed`)
        }

        // ---- PRESERVED: DELETING AN ORGANIZATION WITH NO LIVE TENANT -------
        // service_role deletes both fixtures, and exactly what the dropped
        // cascade retired is retired -- the dead authority by its foreign key,
        // the post-drain append by the discard -- while the live fixture does
        // not move. Run as the invoker, the discard refuses the same deletions
        // at the log, so its owner's rights are load-bearing. And it is no
        // callable function: refused to service_role for want of EXECUTE, and
        // to its owner because PostgreSQL calls a trigger function only as a
        // trigger.
        const organizationState = async (org: string) => (await client.query<{
          organizations: number; authorities: number; live: number; pending: number }>(`SELECT
            (SELECT count(*) FROM public.organizations WHERE id = $1)::int AS organizations,
            (SELECT count(*) FROM public.tenant_health_source_authorities WHERE organization_id = $1)::int AS authorities,
            (SELECT count(*) FROM public.tenant_health_source_authorities WHERE organization_id = $1 AND live)::int AS live,
            (SELECT count(*) FROM public.tenant_health_source_invalidations WHERE organization_id = $1)::int AS pending`,
        [org])).rows[0]
        const deleteOrganizationAsServiceRole = async (org: string, invoker: boolean, shadow: string | null = null) => {
          await client.query('SAVEPOINT preserved_organization_delete')
          try {
            if (invoker) {
              await client.query('ALTER FUNCTION public.tenant_health_discard_on_organization_delete() SECURITY INVOKER')
            }
            let shadowRead: string[] | null = null
            if (shadow !== null) {
              // Planted by the caller, in its own temporary schema, readable by
              // every role, under the transition table's name.
              await client.query('SET LOCAL ROLE service_role')
              await client.query('CREATE TEMP TABLE organization_deleted_rows (id uuid NOT NULL)')
              await client.query('INSERT INTO pg_temp.organization_deleted_rows (id) VALUES ($1)', [shadow])
              await client.query('GRANT SELECT ON pg_temp.organization_deleted_rows TO PUBLIC')
              await client.query('RESET ROLE')
              // On the discard's own path, as its owner, that name reaches the plant.
              await client.query('SAVEPOINT shadow_precondition')
              try {
                await client.query('SET LOCAL search_path = pg_catalog, pg_temp')
                shadowRead = (await client.query<{ id: string }>(
                  'SELECT id::text AS id FROM organization_deleted_rows')).rows.map(row => row.id)
              } finally {
                await client.query('ROLLBACK TO SAVEPOINT shadow_precondition')
                await client.query('RELEASE SAVEPOINT shadow_precondition')
              }
            }
            await client.query('SAVEPOINT preserved_organization_statement')
            try {
              await client.query('SET LOCAL ROLE service_role')
              const rows = (await client.query('DELETE FROM public.organizations WHERE id = $1', [org])).rowCount
              await client.query('RESET ROLE')
              return { outcome: 'applied', rows, message: '', after: await organizationState(org),
                live: await sourceState(), shadowRead,
                shadowed: shadow === null ? null : await organizationState(shadow) }
            } catch (error) {
              await client.query('ROLLBACK TO SAVEPOINT preserved_organization_statement')
              return { outcome: String((error as { code?: unknown }).code), rows: null,
                message: String((error as Error).message), after: await organizationState(org), live: null,
                shadowRead, shadowed: shadow === null ? null : await organizationState(shadow) }
            }
          } finally {
            await client.query('ROLLBACK TO SAVEPOINT preserved_organization_delete')
            await client.query('RELEASE SAVEPOINT preserved_organization_delete')
          }
        }
        const retired = { organizations: 0, authorities: 0, live: 0, pending: 0 }
        for (const [label, org, before] of [
          ['never-tenanted', emptyOrganizationId, { organizations: 1, authorities: 0, live: 0, pending: 0 }],
          ['historical', historicalOrganizationId, { organizations: 1, authorities: 1, live: 0, pending: 1 }],
        ] as const) {
          assert.deepEqual(await organizationState(org), before, `${label}: the fixture as built`)
          const preserved = await deleteOrganizationAsServiceRole(org, false)
          assert.deepEqual({ outcome: preserved.outcome, rows: preserved.rows, after: preserved.after },
            { outcome: 'applied', rows: 1, after: retired }, `${label}: ${preserved.message}`)
          // `organizations` counts the live fixture's organization and the
          // never-tenanted one, so only that deletion lowers it.
          assert.deepEqual(preserved.live, [{ ...beforeWrite[0],
            organizations: org === emptyOrganizationId ? '1' : '2' }], `${label}: the live fixture does not move`)
          const invoker = await deleteOrganizationAsServiceRole(org, true)
          assert.deepEqual({ outcome: invoker.outcome, message: invoker.message, after: invoker.after },
            { outcome: '42501', message: 'permission denied for table tenant_health_source_invalidations', after: before },
            `${label}: the discard as the invoker`)
          assert.deepEqual(await organizationState(org), before, `${label}: rolled back`)
        }
        // NOR IS AN OBJECT THE CALLER PLANTS READ IN PLACE OF ITS DELETION. A
        // table named like the transition table, in service_role's own
        // temporary schema, readable by every role and naming the historical
        // organization -- which has a pending append -- is not what the
        // discard reads when service_role deletes the never-tenanted one: an
        // unqualified name in a trigger body resolves to the statement's
        // transition table before any schema is searched. The precondition is
        // that the plant is real: on the discard's own path, as its owner, the
        // same name reaches it.
        const historicalBefore = { organizations: 1, authorities: 1, live: 0, pending: 1 }
        const planted = await deleteOrganizationAsServiceRole(emptyOrganizationId, false, historicalOrganizationId)
        assert.deepEqual(planted.shadowRead, [historicalOrganizationId], 'the plant is readable by name on that path')
        assert.deepEqual({ outcome: planted.outcome, rows: planted.rows, after: planted.after, shadowed: planted.shadowed },
          { outcome: 'applied', rows: 1, after: retired, shadowed: historicalBefore }, planted.message)
        assert.deepEqual(await organizationState(historicalOrganizationId), historicalBefore)

        // ---- PRESERVED: DELETING AN ORGANIZATION WITH ITS LIVE TENANT -------
        // PostgreSQL runs a foreign key action's own query as the referencing
        // table's owner, but fires the AFTER triggers that query queues at the
        // end of the outer statement, as the caller -- so every DELETE path the
        // cascade reaches runs as service_role. Each leaves out a scope whose
        // organization this statement deleted -- its authority already gone by
        // the validated foreign key, its appends taken by the discard -- so
        // none plans protocol access, and service_role retires exactly what the
        // owner does. Two organizations in one statement, and the tenant
        // deleted directly beside its own organization, are the same deletion.
        const fixtureOrganizations = [organizationId, emptyOrganizationId, historicalOrganizationId,
          survivingOrganizationId]
        const lifecycleState = async () => ({
          organizations: (await client.query(`SELECT
              (SELECT count(*) FROM public.organizations WHERE id = o.id)::int AS organization,
              (SELECT count(*) FROM public.customer_tenants WHERE organization_id = o.id)::int AS tenants,
              (SELECT count(*) FROM public.tenant_connections WHERE organization_id = o.id)::int AS connections,
              (SELECT count(*) FROM public.tenant_health_source_authorities
                WHERE organization_id = o.id)::int AS authorities,
              (SELECT count(*) FROM public.tenant_health_source_authorities
                WHERE organization_id = o.id AND live)::int AS live,
              (SELECT count(*) FROM public.tenant_health_source_invalidations
                WHERE organization_id = o.id)::int AS pending
            FROM unnest($1::uuid[]) WITH ORDINALITY AS o(id, position) ORDER BY o.position`,
          [fixtureOrganizations])).rows,
          sequences: (await client.query(`SELECT
              (SELECT last_value::text || '/' || is_called::text
                 FROM public.tenant_health_source_invalidations_id_seq) AS append_ids,
              (SELECT last_value::text || '/' || is_called::text
                 FROM public.tenant_health_observation_sequence) AS observations`)).rows[0],
        })
        const asLifecycleRole = async (role: string | null, sql: string, params: unknown[]) => {
          await client.query('SAVEPOINT organization_lifecycle')
          try {
            if (role !== null) await client.query(`SET LOCAL ROLE ${id(role)}`)
            const rows = (await client.query(sql, params)).rowCount
            await client.query('RESET ROLE')
            return { outcome: 'applied', rows, message: '', state: await lifecycleState() }
          } catch (error) {
            return { outcome: String((error as { code?: unknown }).code), rows: null,
              message: String((error as Error).message), state: null }
          } finally {
            await client.query('ROLLBACK TO SAVEPOINT organization_lifecycle')
            await client.query('RELEASE SAVEPOINT organization_lifecycle')
          }
        }
        const lifecycleBefore = await lifecycleState()
        const gone = { organization: 0, tenants: 0, connections: 0, authorities: 0, live: 0, pending: 0 }
        const [, neverTenanted, historicalScope, survivingScope] = lifecycleBefore.organizations
        assert.deepEqual(lifecycleBefore.organizations, [
          { organization: 1, tenants: 1, connections: 1, authorities: 1, live: 1, pending: 1 },
          { organization: 1, tenants: 0, connections: 0, authorities: 0, live: 0, pending: 0 },
          { organization: 1, tenants: 0, connections: 0, authorities: 1, live: 0, pending: 1 },
          { organization: 1, tenants: 1, connections: 0, authorities: 1, live: 1, pending: 0 },
        ], 'the fixture as built: a live tenant with its connection\'s append, never-tenanted, historical, surviving')
        for (const [label, sql, params, expected] of [
          ['populated organization', 'DELETE FROM public.organizations WHERE id = $1', [organizationId],
            [gone, neverTenanted, historicalScope, survivingScope]],
          ['two organizations', 'DELETE FROM public.organizations WHERE id = ANY($1::uuid[])',
            [[organizationId, historicalOrganizationId]], [gone, neverTenanted, gone, survivingScope]],
          ['tenant beside its own organization', `WITH tenant AS (
              DELETE FROM public.customer_tenants WHERE id = $1 RETURNING id)
            DELETE FROM public.organizations WHERE id = $2`, [tenantId, organizationId],
          [gone, neverTenanted, historicalScope, survivingScope]],
        ] as const) {
          const owner = await asLifecycleRole(null, sql, [...params])
          const provider = await asLifecycleRole('service_role', sql, [...params])
          assert.equal(provider.outcome, 'applied', `${label}: ${provider.message}`)
          assert.deepEqual(provider, owner, `${label}: service_role retires exactly what the owner does`)
          assert.deepEqual(provider.state, { organizations: expected, sequences: lifecycleBefore.sequences },
            `${label}: the organization is retired whole, nothing else moves, no append or observation is drawn`)
          assert.deepEqual(await lifecycleState(), lifecycleBefore, `${label}: rolled back whole`)
        }
        // A tenant of a SURVIVING organization deleted in the same statement as
        // the populated organization keeps the invoker path: the statement is
        // refused whole, at the tombstone, the populated organization included.
        // The owner-rights identity applies the same statement in the probe
        // matrix, so the refusal is the role's.
        const refusedMixed = await asLifecycleRole('service_role', `WITH organization AS (
            DELETE FROM public.organizations WHERE id = $1 RETURNING id)
          DELETE FROM public.customer_tenants WHERE id = $2`, [organizationId, survivingTenantId])
        assert.deepEqual([refusedMixed.outcome, refusedMixed.message],
          ['42501', 'permission denied for table tenant_health_source_authorities'])
        assert.deepEqual(await lifecycleState(), lifecycleBefore, 'refused whole, drawing nothing')
        assert.deepEqual(await sourceState(), beforeWrite)
        const discard = (await client.query<{ definer: boolean; config: string[]; grants: string[] }>(`SELECT p.prosecdef AS definer,
            ARRAY(SELECT setting FROM unnest(p.proconfig) AS setting ORDER BY setting) AS config,
            ARRAY(SELECT pg_get_userbyid(a.grantee)::text || ':' || a.privilege_type || ':' || a.is_grantable::text
                    FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) AS a ORDER BY 1) AS grants
          FROM pg_proc p WHERE p.oid = 'public.tenant_health_discard_on_organization_delete()'::regprocedure`)).rows[0]
        assert.deepEqual(discard, { definer: true,
          config: ['row_security=off', 'search_path=pg_catalog, pg_temp'],
          grants: [`${applier.name}:EXECUTE:false`] })
        const directCall = await asServiceRole('SELECT public.tenant_health_discard_on_organization_delete()', [])
        assert.deepEqual([directCall.outcome, directCall.message],
          ['42501', 'permission denied for function tenant_health_discard_on_organization_delete'])
        // Nor can it attach the discard to a table it owns: CREATE TRIGGER
        // checks EXECUTE on the function, which the provider does not hold.
        await client.query('SAVEPOINT discard_attach')
        try {
          await client.query('SET LOCAL ROLE service_role')
          await client.query('CREATE TEMPORARY TABLE haw70_discard_attach (id uuid)')
          await assert.rejects(client.query(`CREATE TRIGGER haw70_discard_attach
              AFTER DELETE ON pg_temp.haw70_discard_attach REFERENCING OLD TABLE AS organization_deleted_rows
              FOR EACH STATEMENT EXECUTE FUNCTION public.tenant_health_discard_on_organization_delete()`),
          // CREATE TRIGGER names the function as the statement wrote it.
          (error: { code?: string; message?: string }) => error.code === '42501'
            && error.message === 'permission denied for function public.tenant_health_discard_on_organization_delete')
        } finally {
          await client.query('ROLLBACK TO SAVEPOINT discard_attach')
          await client.query('RELEASE SAVEPOINT discard_attach')
        }
        await client.query('SAVEPOINT discard_direct_call')
        try {
          await assert.rejects(client.query('SELECT public.tenant_health_discard_on_organization_delete()'),
            (error: { code?: string; message?: string }) => error.code === '0A000'
              && error.message === 'trigger functions can only be called as triggers')
        } finally {
          await client.query('ROLLBACK TO SAVEPOINT discard_direct_call')
          await client.query('RELEASE SAVEPOINT discard_direct_call')
        }
        assert.deepEqual(await sourceState(), beforeWrite)

        // ---- LEGITIMATE PROTOCOL EXECUTION, by the owner-rights identity ---
        // The real capture and the real publisher, through a pg binding whose
        // transactions are savepoints inside this rolled-back transaction.
        await client.query(`SET LOCAL ROLE ${id(roles.owner)}`)
        assert.equal((await client.query(`UPDATE public.customer_tenants SET display_name = 'HAW-70 provider owner write'
          WHERE id = $1 AND organization_id = $2`, [tenantId, organizationId])).rowCount, 1)
        const scope: HealthSourceScope = { organizationId, customerTenantId: tenantId }
        const query = async <Row>(sql: string, params: readonly unknown[]) =>
          (await client.query(sql, [...params])).rows as Row[]
        const evaluation = `SELECT overall_status AS "overallStatus", evaluated_at AS "evaluatedAt", payload,
            health_model_version AS "healthModelVersion" FROM public.tenant_health_snapshots`
        let savepoints = 0
        const store: HealthPublicationStore = {
          query,
          transaction: async work => {
            const name = `provider_publication_${savepoints++}`
            await client.query(`SAVEPOINT ${name}`)
            try {
              const tx: HealthPublicationTx = {
                query,
                pointed: async pointer => ((await client.query(`${evaluation}
                    WHERE id = $1 AND organization_id = $2 AND customer_tenant_id = $3
                      AND source_incarnation = $4 AND source_revision = $5 AND observation_sequence = $6`,
                [pointer.snapshotId, organizationId, tenantId, pointer.incarnation,
                  pointer.sourceRevision.toString(), pointer.observationSequence.toString()])).rows[0]
                  ?? null) as PreviousHealthEvaluation,
                latestOfClass: async tag => ((await client.query(tag === null
                  ? `${evaluation} WHERE organization_id = $1 AND customer_tenant_id = $2
                       AND source_incarnation IS NULL ORDER BY created_at DESC LIMIT 1`
                  : `${evaluation} WHERE organization_id = $1 AND customer_tenant_id = $2
                       AND source_incarnation = $3 AND source_revision = $4
                     ORDER BY observation_sequence DESC LIMIT 1`,
                tag === null ? [organizationId, tenantId]
                  : [organizationId, tenantId, tag.incarnation, tag.sourceRevision.toString()])).rows[0]
                  ?? null) as PreviousHealthEvaluation,
                record: async tag => {
                  const snapshotId = randomUUID()
                  await client.query(`INSERT INTO public.tenant_health_snapshots
                      (id, organization_id, customer_tenant_id, health_model_version, overall_status, payload,
                       evaluated_at, source_incarnation, source_revision, observation_sequence)
                    VALUES ($1, $2, $3, 1, 'UNKNOWN', '{}'::jsonb, now(), $4, $5, $6)`,
                  [snapshotId, organizationId, tenantId, tag?.incarnation ?? null,
                    tag?.sourceRevision.toString() ?? null, tag?.observationSequence.toString() ?? null])
                  return snapshotId
                },
              }
              const result = await work(tx)
              await client.query(`RELEASE SAVEPOINT ${name}`)
              return result
            } catch (error) {
              await client.query(`ROLLBACK TO SAVEPOINT ${name}`)
              throw error
            }
          },
        }
        const observation = await captureSourceObservation(store, scope)
        assert.ok(observation !== null && observation.live, 'the owner identity observes its live authority')
        assert.equal(observation.sourceRevision, 3n,
          'committed 1 plus two pending appends: the fixture connection and the owner write')
        const outcome = await publishTenantHealthObservation(store, scope, observation, () => true)
        assert.equal(outcome.action, 'published')
        assert.equal(outcome.currency.current, true)
        assert.equal(outcome.foldedAppends, 2n)
        await client.query('RESET ROLE')
        const pointed = (await client.query<{ current_snapshot_id: string; pending: string }>(
          `SELECT current_snapshot_id::text, pending_invalidations::text AS pending
             FROM public.tenant_health_source_authority_state
            WHERE organization_id = $1 AND customer_tenant_id = $2`, [organizationId, tenantId])).rows
        assert.deepEqual(pointed, [{ current_snapshot_id: outcome.snapshotId, pending: '0' }])
      } finally {
        await client.query('ROLLBACK')
      }
      // NOTHING SURVIVES: no role, no default privilege, no probe, no model.
      assert.equal((await client.query(`SELECT 1 FROM pg_roles WHERE rolname = 'service_role'
         OR rolname = ANY($1::text[])`, [Object.values(roles)])).rowCount, 0)
      assert.deepEqual((await client.query(DEFAULT_ACL)).rows, startingDefaults)
      assert.equal((await client.query(`SELECT 1 FROM pg_class WHERE relnamespace = 'public'::regnamespace
         AND starts_with(relname, 'haw70_provider_probe_')`)).rowCount, 0)
      assert.equal((await client.query('SELECT 1 FROM pg_namespace WHERE nspname = $1', [authSchema])).rowCount, 0)
      assert.equal((await client.query('SELECT 1 FROM customer_tenants WHERE id = $1', [tenantId])).rowCount, 0)
    } finally {
      await client.end()
    }
  })

/* ============ HAW-70 provider-modelled DML at every committed upgrade stop ============ */
//
// WHAT THIS ADDS. The provider cases above replay each function body from its
// committed bytes on the FINAL schema, and the staged upgrade observes ACLs and
// history at its three deployment stages. Neither drives DML at the committed
// stops an upgrade actually passes through. This case does, on this registered
// disposable PostgreSQL 16 service:
//
// - A SCRATCH DATABASE whose name it generates, on the same service, so the
//   registered database every suite above uses is never migrated twice or
//   modelled. It skips in the reserved local profile, refuses to run anywhere
//   but the hosted service, and refuses if a provider role name already
//   exists: nothing found is adopted or dropped. It removes exactly the
//   database and the roles it created and then, on failure as well as success,
//   proves the database gone, the cluster's role set as found and the
//   registered database's history unchanged. The original failure is reported
//   first, then every cleanup or postcondition failure, then each session's
//   connection errors, in the message CI's TAP log prints: each with its
//   cause, a database error's fields and, for the innermost failure of each
//   chain, up to three labelled `location:` lines naming this file's frames
//   on its stack. A location is text, not a frame, and any other line of the
//   message (as TAP splits lines, at \n or \r\n) that begins with four spaces
//   and "at " gets one more space, so TAP's stack block shows only the stack
//   of the error the case throws. A lone assertion with nothing behind it and
//   no such line in its message is thrown as itself, located by its own stack.
//   Every step of the stop driver runs inside one boundary (the preflight,
//   released main, each stop, the cross-stop validation and the final
//   committed cascade); a failure there that does not begin with its boundary
//   is wrapped with it. A cleanup, postcondition or connection failure is
//   labelled with its step or session; any other failure of the case (its
//   setup, the provider session's identity or a check after the driver
//   returns) is reported as raised, with no label. A node:test timeout reports
//   only the timeout: cleanup and postconditions still run after it,
//   unreported.
// - THE EXACT BYTES. Released main's migrations, each hashed against the
//   reviewed source manifest's released-main entry, applied as one deployment;
//   then the twenty candidate migrations, each hashed against its candidate
//   entry, applied one at a time in the order an upgrade applies them, each
//   committed before anything is observed. Each file's bytes run as one SQL
//   script; the `_prisma_migrations` row around it is MODELLED. This is not the
//   Prisma CLI: the staged upgrade is the only layer that runs Prisma itself
//   through the upgrade stops.
// - THE PROVIDER, MODELLED BEFORE THE FIRST MIGRATION: anon, authenticated and a
//   NOINHERIT, BYPASSRLS service_role, with the default privileges that hand
//   them every object the applying role creates in `public`. Every guarded
//   block in every migration therefore takes its provider branch here.
// - AN INDEPENDENT SESSION: a separate connection, as the CI service user, that
//   takes a NOINHERIT authenticator's identity by SET SESSION AUTHORIZATION and
//   then SETs ROLE service_role. The authenticator is NOLOGIN, so this SIMULATES
//   the provider's authenticator login; none of the four modelled roles logs
//   in. It sees only what each stop committed.
//
// At released main and after every committed stop it records, and compares with
// an expectation derived from where each family's DELETE guard is installed:
// zero-row DELETEs succeed; deleting the populated organization (every
// source family populated), a never-tenanted one, a historical one, a retired
// one, two at once, and one beside its own tenant succeeds; a direct DELETE of a
// surviving organization's row is refused once its family's guard is installed
// and applied before; the same row deleted beside the populated organization's
// deletion refuses the statement whole; and an RLS-subject writer that may not
// see the parent is refused by the parent read. The installed DELETE guards and
// their versions must match, and an owner-side digest of every source and
// protocol row and sequence must be unchanged around every probe. At each stop
// that installs a tombstone version, two clients show the cascade waiting on its
// own scope's authority, and a direct delete waiting on an uncommitted deletion
// of its parent and still refused when that deletion rolls back. After the last
// stop the provider session deletes the populated organization and commits, and
// every source family's rows, its authority and its pending appends are gone
// while nothing else moved.

const UPGRADE_SOURCE_MANIFEST = fileURLToPath(
  new globalThis.URL('../../scripts/haw70-upgrade-source-manifest.json', import.meta.url))
const RELEASED_MAIN_COMMIT = '8acedbf42fffa9e9933d454280a7567589c33507'

/** The candidate migrations an upgrade from released main applies, in the order it applies them. */
const UPGRADE_STOPS = [
  '20261109150000_tenant_health_source_authority_foundation',
  '20261109150100_tenant_health_exact_source_index',
  '20261109150200_tenant_health_attach_source_key',
  '20261109150300_tenant_health_source_authority_table',
  '20261109150400_tenant_health_source_authority_backfill',
  '20261109150500_tenant_health_snapshot_constraint_validation',
  '20261113021500_tenant_health_tenant_deletion_tombstone',
  '20261113031300_tenant_health_audit_source_revision',
  '20261113144000_tenant_health_authority_on_tenant_insert',
  '20261113170000_tenant_health_reconciliation_marker',
  '20261114191500_tenant_health_sync_state_source_revision',
  '20261114233000_tenant_health_writer_row_security_guard',
  '20261115003500_tenant_health_truncate_refusal',
  '20261116024500_tenant_health_input_snapshot_source_revision',
  '20261130190000_tenant_health_source_invalidation_log',
  '20261130190100_tenant_health_lifecycle_discards_pending',
  '20261130190200_tenant_health_remaining_input_writers',
  '20261130190300_tenant_health_fold_coherence_and_retrofit',
  '20261130190400_tenant_health_fold_headroom_reserve',
  '20261203120000_tenant_health_fold_headroom_floor',
] as const
type UpgradeStop = typeof UPGRADE_STOPS[number]
/** Released main, then every candidate stop. */
type StopLabel = 'released main' | UpgradeStop

/** The source tables an organization's deletion cascades into, each with a statement-level DELETE guard. */
const STOP_TABLES = ['customer_tenants', 'directory_audit_logs', 'sync_states', 'tenant_entra_snapshots',
  'tenant_connections', 'tenant_licenses', 'tenant_collection_field_states', 'm365_activity_subscriptions'] as const
type StopTable = typeof STOP_TABLES[number]

/** Each family's DELETE guard: its trigger function and the stop that first installs it. */
const DELETE_GUARDS: Readonly<Record<StopTable, { fn: string; from: UpgradeStop }>> = {
  customer_tenants: { fn: 'tenant_health_tombstone_on_tenant_delete',
    from: '20261113021500_tenant_health_tenant_deletion_tombstone' },
  directory_audit_logs: { fn: 'tenant_health_invalidate_on_audit_change',
    from: '20261113031300_tenant_health_audit_source_revision' },
  sync_states: { fn: 'tenant_health_invalidate_on_sync_state_change',
    from: '20261114191500_tenant_health_sync_state_source_revision' },
  tenant_entra_snapshots: { fn: 'tenant_health_invalidate_on_input_snapshot_change',
    from: '20261116024500_tenant_health_input_snapshot_source_revision' },
  tenant_connections: { fn: 'tenant_health_invalidate_on_tenant_input_change',
    from: '20261130190200_tenant_health_remaining_input_writers' },
  tenant_licenses: { fn: 'tenant_health_invalidate_on_tenant_input_change',
    from: '20261130190200_tenant_health_remaining_input_writers' },
  tenant_collection_field_states: { fn: 'tenant_health_invalidate_on_tenant_input_change',
    from: '20261130190200_tenant_health_remaining_input_writers' },
  m365_activity_subscriptions: { fn: 'tenant_health_invalidate_on_tenant_input_change',
    from: '20261130190200_tenant_health_remaining_input_writers' },
}
const ORGANIZATION_DISCARD = { fn: 'tenant_health_discard_on_organization_delete',
  from: '20261130190000_tenant_health_source_invalidation_log' } as const

/** The stops at which each guard function's body or settings change: the versions a stop exercises. */
const GUARD_VERSIONS: Readonly<Record<string, readonly UpgradeStop[]>> = {
  tenant_health_tombstone_on_tenant_delete: ['20261113021500_tenant_health_tenant_deletion_tombstone',
    '20261130190100_tenant_health_lifecycle_discards_pending', '20261203120000_tenant_health_fold_headroom_floor'],
  tenant_health_invalidate_on_audit_change: ['20261113031300_tenant_health_audit_source_revision',
    '20261130190300_tenant_health_fold_coherence_and_retrofit'],
  tenant_health_invalidate_on_sync_state_change: ['20261114191500_tenant_health_sync_state_source_revision',
    '20261130190300_tenant_health_fold_coherence_and_retrofit'],
  tenant_health_invalidate_on_input_snapshot_change: ['20261116024500_tenant_health_input_snapshot_source_revision',
    '20261130190300_tenant_health_fold_coherence_and_retrofit'],
  tenant_health_invalidate_on_tenant_input_change: ['20261130190200_tenant_health_remaining_input_writers'],
  tenant_health_discard_on_organization_delete: ['20261130190000_tenant_health_source_invalidation_log'],
}

const STOP_INDEX = (stop: StopLabel): number => stop === 'released main' ? -1 : UPGRADE_STOPS.indexOf(stop)
const guardInstalled = (table: StopTable, stop: StopLabel): boolean =>
  STOP_INDEX(stop) >= UPGRADE_STOPS.indexOf(DELETE_GUARDS[table].from)

/** The fixture, seeded on released main before the upgrade, as production data would be. */
const STOP_FIXTURE = {
  // Every source family populated: the cascade under test.
  populated: { organization: 'a0000000-0000-4000-8000-00000000000a', tenant: 'a0000000-0000-4000-8000-0000000000a1' },
  // Every source family populated, never deleted: the direct and mixed targets.
  surviving: { organization: 'b0000000-0000-4000-8000-00000000000b', tenant: 'b0000000-0000-4000-8000-0000000000b1' },
  // Its only tenant was deleted on released main, before any authority existed.
  historical: { organization: 'c0000000-0000-4000-8000-00000000000c', tenant: 'c0000000-0000-4000-8000-0000000000c1' },
  // Its only tenant is deleted by the owner once the tombstone is installed: a dead authority.
  retired: { organization: 'd0000000-0000-4000-8000-00000000000d', tenant: 'd0000000-0000-4000-8000-0000000000d1' },
  // Never had a tenant.
  empty: { organization: 'e0000000-0000-4000-8000-00000000000e' },
  // Matches no row: the zero-row statements.
  absent: 'f0000000-0000-4000-8000-00000000000f',
} as const

type StopQueryable = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }> }
/** A refusal names the private object it hit and the innermost PL/pgSQL function that raised it. */
type StopOutcome = { code: 'ok'; rows: number } | { code: string; message: string; origin: string | null }

function stopOutcome(error: unknown): StopOutcome {
  const value = error as { code?: unknown; message?: unknown; where?: unknown }
  if (typeof value?.code !== 'string' || typeof value.message !== 'string') throw error
  const origin = /PL\/pgSQL function (?:public\.)?(\w+)\(/.exec(typeof value.where === 'string' ? value.where : '')
  return { code: value.code, message: value.message, origin: origin ? origin[1] : null }
}

/** One deterministic source row per family for a tenant, written as the applying role. */
async function seedStopSources(owner: StopQueryable, organization: string, tenant: string, tag: string): Promise<void> {
  const row = (family: number) => `${tenant.slice(0, 33)}${family.toString(16).padStart(3, '0')}`
  await owner.query(`INSERT INTO public.directory_audit_logs (id, organization_id, customer_tenant_id,
      microsoft_audit_id, event_date_time, activity_display_name, raw, expires_at)
    VALUES ($1, $2, $3, $4, '2026-12-01T00:00:00Z', 'HAW-70 stop fixture', '{}'::jsonb, '2027-12-01T00:00:00Z')`,
  [row(1), organization, tenant, `haw70-stop-${tag}`])
  await owner.query(`INSERT INTO public.sync_states (id, organization_id, customer_tenant_id, resource_type, updated_at)
    VALUES ($1, $2, $3, 'USERS', '2026-12-01T00:00:00Z')`, [row(2), organization, tenant])
  await owner.query(`INSERT INTO public.tenant_entra_snapshots (id, organization_id, customer_tenant_id, resource_type,
      updated_at) VALUES ($1, $2, $3, 'AUTH_REGISTRATIONS', '2026-12-01T00:00:00Z')`, [row(3), organization, tenant])
  await owner.query(`INSERT INTO public.tenant_connections (id, organization_id, customer_tenant_id, updated_at)
    VALUES ($1, $2, $3, '2026-12-01T00:00:00Z')`, [row(4), organization, tenant])
  await owner.query(`INSERT INTO public.tenant_licenses (id, organization_id, customer_tenant_id, microsoft_sku_id,
      sku_part_number, updated_at) VALUES ($1, $2, $3, $4, 'HAW70_STOP_SKU', '2026-12-01T00:00:00Z')`,
  [row(5), organization, tenant, row(0x5f)])
  await owner.query(`INSERT INTO public.tenant_collection_field_states (id, organization_id, customer_tenant_id,
      field_key, state, updated_at) VALUES ($1, $2, $3, 'haw70.stop', 'COLLECTED', '2026-12-01T00:00:00Z')`,
  [row(6), organization, tenant])
  await owner.query(`INSERT INTO public.m365_activity_subscriptions (id, organization_id, customer_tenant_id,
      content_type, updated_at) VALUES ($1, $2, $3, 'Audit.AzureActiveDirectory', '2026-12-01T00:00:00Z')`,
  [row(7), organization, tenant])
}

async function seedStopFixture(owner: StopQueryable): Promise<void> {
  const organizations = [STOP_FIXTURE.populated, STOP_FIXTURE.surviving, STOP_FIXTURE.historical,
    STOP_FIXTURE.retired, STOP_FIXTURE.empty]
  for (const [index, { organization }] of organizations.entries()) {
    await owner.query(`INSERT INTO public.organizations (id, name, slug, updated_at)
      VALUES ($1, 'HAW-70 upgrade stop fixture', $2, '2026-12-01T00:00:00Z')`, [organization, `haw70-stop-${index}`])
  }
  for (const [index, { organization, tenant }] of [STOP_FIXTURE.populated, STOP_FIXTURE.surviving,
    STOP_FIXTURE.historical, STOP_FIXTURE.retired].entries()) {
    await owner.query(`INSERT INTO public.customer_tenants (id, organization_id, microsoft_tenant_id, updated_at)
      VALUES ($1, $2, $3, '2026-12-01T00:00:00Z')`, [tenant, organization, `${tenant.slice(0, 9)}1111-4111-8111-11111111111${index}`])
  }
  await seedStopSources(owner, STOP_FIXTURE.populated.organization, STOP_FIXTURE.populated.tenant, 'populated')
  await seedStopSources(owner, STOP_FIXTURE.surviving.organization, STOP_FIXTURE.surviving.tenant, 'surviving')
  assert.equal((await owner.query('DELETE FROM public.customer_tenants WHERE id = $1',
    [STOP_FIXTURE.historical.tenant])).rowCount, 1)
}

/**
 * The owner's digest of everything a probe could move: every source table and
 * every protocol table (each row as JSON), and every protocol sequence.
 */
async function stopDigest(owner: StopQueryable): Promise<Record<string, string>> {
  const relations = (await owner.query(`SELECT c.relname::text AS name FROM pg_catalog.pg_class AS c
     WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
       AND (c.relname = ANY($1::text[]) OR starts_with(c.relname, 'tenant_health_'))
     ORDER BY 1`, [['organizations', ...STOP_TABLES]])).rows.map(row => row.name as string)
  const digest: Record<string, string> = {}
  if (relations.length > 0) {
    const rows = (await owner.query(relations.map(name => `SELECT '${name}' AS relation, count(*)::text AS n,
        COALESCE(md5(string_agg(to_jsonb(r)::text, '|' ORDER BY to_jsonb(r)::text)), '') AS h FROM public.${name} AS r`)
      .join(' UNION ALL '))).rows
    for (const row of rows) digest[row.relation] = `${row.n}:${row.h}`
  }
  for (const row of (await owner.query(`SELECT sequencename::text AS name, COALESCE(last_value::text, 'unset') AS v
      FROM pg_catalog.pg_sequences WHERE schemaname = 'public' AND starts_with(sequencename, 'tenant_health_')
     ORDER BY 1`)).rows) digest[`sequence:${row.name}`] = row.v
  return digest
}

/**
 * The owner's digest of every row stopDigest covers that does NOT belong to
 * `organization`: organizations other than it, and each source or protocol
 * table's rows of other organizations (a table without `organization_id`
 * whole). Used around the final committed cascade, which may remove only that
 * organization's rows.
 */
async function stopDigestOutside(owner: StopQueryable, organization: string): Promise<Record<string, string>> {
  const relations = (await owner.query(`SELECT c.relname::text AS name,
       EXISTS (SELECT 1 FROM pg_catalog.pg_attribute AS a WHERE a.attrelid = c.oid
                AND a.attname = 'organization_id' AND NOT a.attisdropped) AS scoped
       FROM pg_catalog.pg_class AS c
     WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
       AND (c.relname = ANY($1::text[]) OR starts_with(c.relname, 'tenant_health_'))
     ORDER BY 1`, [['organizations', ...STOP_TABLES]])).rows as { name: string; scoped: boolean }[]
  const digest: Record<string, string> = {}
  for (const { name, scoped } of relations) {
    const outside = name === 'organizations' ? 'r.id::text <> $1::text'
      : scoped ? 'r.organization_id::text IS DISTINCT FROM $1::text' : '$1::text IS NOT NULL'
    const row = (await owner.query(`SELECT count(*)::text AS n, COALESCE(md5(string_agg(to_jsonb(r)::text, '|'
        ORDER BY to_jsonb(r)::text)), '') AS h FROM public.${name} AS r WHERE ${outside}`, [organization])).rows[0]
    digest[name] = `${row.n}:${row.h}`
  }
  return digest
}

/** Rows each fixture organization holds per source table, as any reader with SELECT sees them. */
async function stopFootprint(session: StopQueryable): Promise<Record<string, string>> {
  const rows = (await session.query(['organizations', ...STOP_TABLES].map(table => `SELECT '${table}' AS relation,
      ${table === 'organizations' ? 'id' : 'organization_id'}::text AS organization, count(*)::int AS n
      FROM public.${table} GROUP BY 2`).join(' UNION ALL ') + ' ORDER BY 1, 2')).rows
  const names = new Map<string, string>(Object.entries(STOP_FIXTURE).flatMap(([name, value]) =>
    typeof value === 'string' ? [] : [[value.organization, name] as [string, string]]))
  return Object.fromEntries(rows.map(row => [`${row.relation}:${names.get(row.organization) ?? 'other'}`, String(row.n)]))
}

/** The rows a direct DELETE of the populated organization's source takes, per family. */
const POPULATED_ROW: Readonly<Record<StopTable, string>> = Object.fromEntries(STOP_TABLES.map(table =>
  [table, table === 'customer_tenants' ? `id = '${STOP_FIXTURE.populated.tenant}'`
    : `customer_tenant_id = '${STOP_FIXTURE.populated.tenant}'`])) as Record<StopTable, string>

/** The rows a direct DELETE of the surviving organization's source takes, per family. */
const SURVIVING_ROW: Readonly<Record<StopTable, string>> = Object.fromEntries(STOP_TABLES.map(table =>
  [table, table === 'customer_tenants' ? `id = '${STOP_FIXTURE.surviving.tenant}'`
    : `customer_tenant_id = '${STOP_FIXTURE.surviving.tenant}'`])) as Record<StopTable, string>

/** What each probe of one stop observed, in the shape the expectation is written in. */
interface StopObservation {
  guards: string[]
  zeroRow: Record<'organizations' | StopTable, StopOutcome>
  /** Relation locks the provider session holds on any `tenant_health_` object after each zero-row statement. */
  zeroRowLocks: Record<'organizations' | StopTable, Record<string, string>>
  organizationDeletes: Record<string, StopOutcome>
  cascadeFootprint: Record<string, string>
  direct: Record<StopTable, StopOutcome>
  mixed: Record<StopTable, StopOutcome>
  /** One DELETE whose transition table holds the dying and the surviving organization's row. */
  combined: Record<StopTable, StopOutcome>
  /** The surviving row deleted in a CTE, the populated organization in the main statement. */
  reverse: Record<StopTable, StopOutcome>
  rlsHiddenParent: Record<StopTable, StopOutcome>
  parentlessZeroRow: Record<StopTable, StopOutcome>
  ownerMixedParent: Record<StopTable, OwnerMixedOutcome>
  ownerMixedTombstoneDraw: number | null
}

/** One owner statement deleting a dying and a surviving organization's row of one family. */
interface OwnerMixedOutcome {
  outcome: StopOutcome
  /** Every write but a deletion that named the dying organization's authority or log. */
  deadParentWrites: string[]
  /** Whether any write but a deletion named the surviving organization's authority or log. */
  survivingWritten: boolean
}

/**
 * How far the owner's mixed tenant statement draws the invalidation sequence.
 * Null before the log exists. Then zero, for a reason that depends on the stop:
 * at `20261130190000` nothing installed appends (the tombstone is still its
 * first version, and no source guard appends yet); from `20261130190100` the
 * second tombstone version retires and drains without drawing; from
 * `20261130190200`, when source guards append, the ones on the cascaded child
 * rows append nothing, because PostgreSQL fires the AFTER triggers a foreign
 * key action's query queues at the end of the outer statement, after the
 * tombstone has retired the surviving scope, and an append names only a live
 * authority. From the headroom floor on: one, the surviving scope's lifecycle
 * unit. The dying scope is never charged.
 */
const OWNER_MIXED_TOMBSTONE_DRAW = (stop: StopLabel): number | null =>
  STOP_INDEX(stop) < UPGRADE_STOPS.indexOf('20261130190000_tenant_health_source_invalidation_log') ? null
    : STOP_INDEX(stop) >= UPGRADE_STOPS.indexOf('20261203120000_tenant_health_fold_headroom_floor') ? 1 : 0

const RLS_HIDDEN_PARENT = 'query would be affected by row-level security policy for table "organizations"'

/**
 * The expectation for one stop, derived only from where each guard is installed
 * and from what a private-object refusal names.
 */
function expectedStop(stop: StopLabel, privateRefusal: (table: StopTable, stop: StopLabel) => string,
  footprint: Record<string, string>): StopObservation {
  const guards = STOP_TABLES.filter(table => guardInstalled(table, stop))
    .map(table => `${table}:${DELETE_GUARDS[table].fn}`)
  if (STOP_INDEX(stop) >= UPGRADE_STOPS.indexOf(ORGANIZATION_DISCARD.from)) {
    guards.push(`organizations:${ORGANIZATION_DISCARD.fn}`)
  }
  const each = <T>(value: (table: StopTable) => T) =>
    Object.fromEntries(STOP_TABLES.map(table => [table, value(table)])) as Record<StopTable, T>
  const surviving = (table: StopTable) => Number(footprint[`${table}:surviving`])
  const populated = (table: StopTable) => Number(footprint[`${table}:populated`])
  // Every refusal comes from the family's own DELETE path, never from another
  // family's guard reached through a cascade.
  const refused = (table: StopTable, message: string): StopOutcome =>
    ({ code: '42501', message, origin: DELETE_GUARDS[table].fn })
  const refusedOr = (table: StopTable, rows: number): StopOutcome => guardInstalled(table, stop)
    ? refused(table, privateRefusal(table, stop)) : { code: 'ok', rows }
  return {
    guards: guards.sort(),
    zeroRow: { organizations: { code: 'ok', rows: 0 }, ...each(() => ({ code: 'ok', rows: 0 }) as StopOutcome) },
    // A statement that deleted nothing returns before any protocol object is named.
    zeroRowLocks: { organizations: {}, ...each(() => ({})) },
    organizationDeletes: {
      populated: { code: 'ok', rows: 1 },
      'two at once': { code: 'ok', rows: 2 },
      'never tenanted': { code: 'ok', rows: 1 },
      historical: { code: 'ok', rows: 1 },
      retired: { code: 'ok', rows: 1 },
      'beside its own tenant': { code: 'ok', rows: 1 },
    },
    // Inside the provider's own transaction: the populated organization's rows
    // are gone from every source family and nothing of the surviving one moved.
    cascadeFootprint: Object.fromEntries(Object.entries(footprint)
      .filter(([key]) => !key.endsWith(':populated'))),
    direct: each(table => refusedOr(table, surviving(table))),
    mixed: each(table => refusedOr(table, surviving(table))),
    combined: each(table => refusedOr(table, populated(table) + surviving(table))),
    reverse: each(table => refusedOr(table, 1)),
    rlsHiddenParent: each(table => guardInstalled(table, stop)
      ? refused(table, RLS_HIDDEN_PARENT) : { code: 'ok', rows: surviving(table) }),
    parentlessZeroRow: each(() => ({ code: 'ok', rows: 0 }) as StopOutcome),
    ownerMixedParent: each(table => ({
      outcome: { code: 'ok', rows: populated(table) + surviving(table) },
      deadParentWrites: [],
      survivingWritten: guardInstalled(table, stop),
    })),
    ownerMixedTombstoneDraw: OWNER_MIXED_TOMBSTONE_DRAW(stop),
  }
}

interface StopSessions {
  /** The applying role's deployment session for released main; closed before the upgrade. */
  readonly mainDeploy: StopQueryable
  /** The applying role's deployment session for the candidate, as one `migrate deploy` holds. */
  readonly upgradeDeploy: StopQueryable
  /** The applying role, as the API: seeds and retires fixture rows and takes every digest. */
  readonly owner: StopQueryable
  /** The independent provider session: authenticator session authorization (simulated; NOLOGIN), SET ROLE service_role. */
  readonly provider: StopQueryable
}

interface StopHooks {
  /** Closes the released-main deployment session, as that deployment's process ends. */
  readonly afterMainDeploy: () => Promise<void>
  /** Two-client controls, run at each stop that installs a tombstone version. */
  readonly atTombstoneStop: (stop: UpgradeStop) => Promise<void>
}

/** The exact migration bytes, checked against the reviewed source manifest. */
function upgradeMigrationBytes(migrationsDirectory: string): { main: [string, Buffer][]; upgrade: [UpgradeStop, Buffer][] } {
  const manifest = JSON.parse(readFileSync(UPGRADE_SOURCE_MANIFEST, 'utf8')) as {
    baselineCommit: string
    baselineFiles: { path: string; sha256: string }[]
    candidateFiles: { path: string; sha256: string }[]
  }
  assert.equal(manifest.baselineCommit, RELEASED_MAIN_COMMIT, 'the manifest pins released main')
  const migrationOf = (files: { path: string; sha256: string }[]) => new Map(files
    .filter(file => /^backend\/prisma\/migrations\/\d{14}_[a-z0-9_]+\/migration\.sql$/.test(file.path))
    .map(file => [file.path.split('/')[3], file.sha256]))
  const released = migrationOf(manifest.baselineFiles)
  const candidate = migrationOf(manifest.candidateFiles)
  const present = readdirSync(migrationsDirectory).filter(name => /^\d{14}_/.test(name)).sort()
  assert.deepEqual(present, [...candidate.keys()].sort(), 'the checkout holds exactly the candidate migrations')
  for (const [name, sha256] of released) {
    assert.equal(candidate.get(name), sha256, `${name}: released main's bytes are unchanged in the candidate`)
  }
  assert.deepEqual(present.filter(name => !released.has(name)), [...UPGRADE_STOPS],
    'an upgrade from released main applies exactly these, in this order')
  const read = (name: string) => {
    const bytes = readFileSync(`${migrationsDirectory}${name}/migration.sql`)
    assert.equal(createHash('sha256').update(bytes).digest('hex'), candidate.get(name), `${name}: exact reviewed bytes`)
    return bytes
  }
  return {
    main: present.filter(name => released.has(name)).map(name => [name, read(name)]),
    upgrade: UPGRADE_STOPS.map(name => [name, read(name)]),
  }
}

/** One migration: a modelled history row, the file's exact bytes as one script, finish. Not the Prisma CLI. */
async function applyStopMigration(session: StopQueryable, name: string, bytes: Buffer): Promise<void> {
  const id = randomUUID()
  await session.query(`INSERT INTO public._prisma_migrations (id, checksum, migration_name, started_at)
    VALUES ($1, $2, $3, now())`, [id, createHash('sha256').update(bytes).digest('hex'), name])
  try { await session.query(bytes.toString('utf8')) } catch (error) {
    throw new Error(`${name}: the migration script failed`, { cause: error })
  }
  await session.query(`UPDATE public._prisma_migrations SET finished_at = now(), applied_steps_count = 1
    WHERE id = $1`, [id])
}

/** The provider model a hosted project starts with, installed before the first migration. */
async function installStopProvider(owner: StopQueryable): Promise<void> {
  await owner.query(`CREATE TABLE public._prisma_migrations (id VARCHAR(36) PRIMARY KEY NOT NULL,
    checksum VARCHAR(64) NOT NULL, finished_at TIMESTAMPTZ, migration_name VARCHAR(255) NOT NULL, logs TEXT,
    rolled_back_at TIMESTAMPTZ, started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    applied_steps_count INTEGER NOT NULL DEFAULT 0)`)
  await owner.query('GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role')
  for (const kind of ['TABLES', 'SEQUENCES', 'FUNCTIONS']) {
    await owner.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON ${kind} TO anon, authenticated, service_role`)
  }
}

/**
 * Deploys released main, seeds the fixture, then applies every candidate stop
 * and probes released main and each committed stop from the provider session.
 * Returns what each stop observed and the final committed cascade's footprint.
 */
async function driveUpgradeStops(sessions: StopSessions, hooks: StopHooks, migrationsDirectory: string,
  privateRefusal: (table: StopTable, stop: StopLabel) => string, restrictedRole: string) {
  const { mainDeploy, upgradeDeploy, owner, provider } = sessions
  // WHERE A FAILURE HAPPENED. Every step below runs inside one boundary: the
  // preflight, released main, each stop, the cross-stop validation and the
  // final committed cascade. A failure whose message does not already begin
  // with its boundary (a database error from one of these queries, any other
  // raw error, or an assertion that names no boundary) is wrapped with the
  // boundary it came from, so CI's log names it; nothing is caught and kept.
  const at = async <T>(where: string, step: () => Promise<T>): Promise<T> => {
    try { return await step() } catch (error) {
      if (error instanceof Error && error.message.startsWith(`${where}: `)) throw error
      throw new Error(`${where}: failed here`, { cause: error })
    }
  }
  // The restricted role's generated name, then the manifest and the exact bytes.
  const bytes = await at('preflight', async () => {
    assert.match(restrictedRole, /^haw70_stop_restricted_[0-9a-f]{12}$/)
    return upgradeMigrationBytes(migrationsDirectory)
  })
  await at('released main', async () => {
    await installStopProvider(owner)
    for (const [name, file] of bytes.main) await applyStopMigration(mainDeploy, name, file)
    await hooks.afterMainDeploy()
    await seedStopFixture(owner)
    const seeded = await stopFootprint(owner)
    // A footprint row exists for every family of both populated organizations.
    for (const table of STOP_TABLES) {
      for (const name of ['populated', 'surviving']) assert.equal(seeded[`${table}:${name}`], '1', `${table}:${name}`)
    }
  })

  /** Runs one provider statement in its own transaction, always rolled back; the digest must not move. */
  const probe = async (sql: string, inspect?: () => Promise<Record<string, string>>) => {
    const before = await stopDigest(owner)
    let outcome: StopOutcome
    let inspected: Record<string, string> | undefined
    await provider.query('BEGIN')
    try {
      try {
        const result = await provider.query(sql)
        outcome = { code: 'ok', rows: result.rowCount ?? 0 }
        if (inspect) inspected = await inspect()
      } catch (error) {
        outcome = stopOutcome(error)
      }
    } finally {
      await provider.query('ROLLBACK')
    }
    assert.deepEqual(await stopDigest(owner), before, `rolled back whole: ${sql}`)
    return { outcome, inspected }
  }

  /** Relation locks the provider session holds on `tenant_health_` objects, read inside its own transaction. */
  const privateLocks = async (): Promise<Record<string, string>> => Object.fromEntries((await provider.query(`
      SELECT c.relname::text AS relation, string_agg(l.mode, ',' ORDER BY l.mode) AS modes
        FROM pg_catalog.pg_locks AS l JOIN pg_catalog.pg_class AS c ON c.oid = l.relation
       WHERE l.locktype = 'relation' AND l.pid = pg_catalog.pg_backend_pid()
         AND starts_with(c.relname, 'tenant_health_')
       GROUP BY 1 ORDER BY 1`)).rows.map(row => [row.relation as string, row.modes as string]))

  /** Exactly what the provider keeps on the two allowlisted pure helpers, once they exist. */
  const grantHelpers = async (role: string) => {
    if ((await owner.query(`SELECT 1 FROM pg_catalog.pg_proc
        WHERE oid = to_regprocedure('public.tenant_health_input_columns(regclass)')`)).rowCount === 1) {
      await owner.query(`GRANT EXECUTE ON FUNCTION public.tenant_health_input_columns(regclass),
        public.tenant_health_input_projection(jsonb, text[]) TO ${role}`)
    }
  }

  /**
   * A writer exempt from row level security that may DELETE and read every
   * source table but may NOT read `organizations`: its zero-row statements
   * must still succeed, because each guard's bare emptiness check returns
   * before the parent is read.
   */
  const parentlessZeroRow = async (): Promise<Record<StopTable, StopOutcome>> => {
    const before = await stopDigest(owner)
    const outcomes = {} as Record<StopTable, StopOutcome>
    await owner.query('BEGIN')
    try {
      await owner.query(`CREATE ROLE ${restrictedRole} NOLOGIN NOSUPERUSER NOINHERIT BYPASSRLS`)
      await owner.query(`GRANT USAGE ON SCHEMA public TO ${restrictedRole}`)
      for (const table of STOP_TABLES) await owner.query(`GRANT SELECT, DELETE ON public.${table} TO ${restrictedRole}`)
      await grantHelpers(restrictedRole)
      await owner.query(`SET LOCAL ROLE ${restrictedRole}`)
      for (const table of STOP_TABLES) {
        await owner.query('SAVEPOINT parentless')
        try {
          const result = await owner.query(`DELETE FROM public.${table} WHERE id = '${STOP_FIXTURE.absent}'`)
          outcomes[table] = { code: 'ok', rows: result.rowCount ?? 0 }
          await owner.query('RELEASE SAVEPOINT parentless')
        } catch (error) {
          outcomes[table] = stopOutcome(error)
          await owner.query('ROLLBACK TO SAVEPOINT parentless')
        }
      }
    } finally {
      await owner.query('ROLLBACK')
      assert.deepEqual(await stopDigest(owner), before, 'rolled back whole: the parentless writer')
      assert.equal((await owner.query('SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1',
        [restrictedRole])).rowCount, 0, 'the parentless writer never outlives its transaction')
    }
    return outcomes
  }

  /** How far the invalidation sequence has been drawn, or null before the sequence exists. */
  const invalidationDraw = async (): Promise<number | null> => {
    const result = await owner.query(`SELECT COALESCE(last_value, start_value - increment_by)::text AS drawn
        FROM pg_catalog.pg_sequences
       WHERE schemaname = 'public' AND sequencename = 'tenant_health_source_invalidations_id_seq'`)
    return result.rowCount === 1 ? Number(result.rows[0].drawn) : null
  }

  /**
   * The owner's own multi-action statements: for each family, ONE DELETE whose
   * transition table holds the populated organization's row, whose
   * organization the same statement's CTE deletes, and the surviving
   * organization's row. A test-local witness, created and rolled back inside
   * that transaction, records every row written to the authorities and the
   * invalidation log: no write but a deletion may name the dying
   * organization, and an installed guard must still write for the surviving
   * one. For the tenant family, how far the invalidation sequence moved shows
   * that only the surviving scope was charged. A sequence draw is not
   * transactional, so every other digest entry must roll back whole.
   */
  const ownerMixedParent = async (): Promise<Pick<StopObservation, 'ownerMixedParent' | 'ownerMixedTombstoneDraw'>> => {
    const { populated, surviving } = STOP_FIXTURE
    const withoutSequences = (digest: Record<string, string>) =>
      Object.fromEntries(Object.entries(digest).filter(([key]) => !key.startsWith('sequence:')))
    const outcomes = {} as Record<StopTable, OwnerMixedOutcome>
    let tombstoneDraw: number | null = null
    for (const table of STOP_TABLES) {
      const before = await stopDigest(owner)
      const drawBefore = await invalidationDraw()
      let outcome: StopOutcome
      let witnessed: { relation: string; op: string; organization: string | null }[] = []
      await owner.query('BEGIN')
      try {
        await owner.query(`CREATE TEMPORARY TABLE haw70_stop_witnessed
          (relation text NOT NULL, op text NOT NULL, organization uuid) ON COMMIT DROP`)
        await owner.query(`CREATE FUNCTION public.haw70_stop_witness() RETURNS trigger
            LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $witness$
          BEGIN
            IF TG_OP = 'DELETE' THEN
              INSERT INTO pg_temp.haw70_stop_witnessed VALUES (TG_TABLE_NAME, TG_OP, OLD.organization_id);
            ELSE
              INSERT INTO pg_temp.haw70_stop_witnessed VALUES (TG_TABLE_NAME, TG_OP, NEW.organization_id);
            END IF;
            RETURN NULL;
          END
          $witness$`)
        for (const relation of ['tenant_health_source_authorities', 'tenant_health_source_invalidations']) {
          if ((await owner.query('SELECT to_regclass($1) IS NOT NULL AS present', [`public.${relation}`])).rows[0].present) {
            await owner.query(`CREATE TRIGGER haw70_stop_witness AFTER INSERT OR UPDATE OR DELETE
              ON public.${relation} FOR EACH ROW EXECUTE FUNCTION public.haw70_stop_witness()`)
          }
        }
        await owner.query('SAVEPOINT statement')
        try {
          const result = await owner.query(`WITH organization AS (DELETE FROM public.organizations
              WHERE id = '${populated.organization}' RETURNING id)
            DELETE FROM public.${table} WHERE ${POPULATED_ROW[table]} OR ${SURVIVING_ROW[table]}`)
          outcome = { code: 'ok', rows: result.rowCount ?? 0 }
          witnessed = (await owner.query(`SELECT relation, op, organization::text AS organization
              FROM pg_temp.haw70_stop_witnessed`)).rows
          if (table === 'customer_tenants') {
            const drawAfter = await invalidationDraw()
            if (drawBefore !== null && drawAfter !== null) tombstoneDraw = drawAfter - drawBefore
          }
        } catch (error) {
          outcome = stopOutcome(error)
          await owner.query('ROLLBACK TO SAVEPOINT statement')
        }
      } finally {
        await owner.query('ROLLBACK')
      }
      assert.deepEqual(withoutSequences(await stopDigest(owner)), withoutSequences(before),
        `rolled back whole: the owner's mixed-parent ${table} statement`)
      assert.equal((await owner.query(`SELECT 1 FROM pg_catalog.pg_proc
          WHERE proname = 'haw70_stop_witness' UNION ALL SELECT 1 FROM pg_catalog.pg_trigger
          WHERE tgname = 'haw70_stop_witness'`)).rowCount, 0, 'the witness never outlives its transaction')
      outcomes[table] = {
        outcome,
        deadParentWrites: witnessed.filter(row => row.organization === populated.organization && row.op !== 'DELETE')
          .map(row => `${row.relation}:${row.op}`).sort(),
        survivingWritten: witnessed.some(row => row.organization === surviving.organization && row.op !== 'DELETE'),
      }
    }
    return { ownerMixedParent: outcomes, ownerMixedTombstoneDraw: tombstoneDraw }
  }

  /** The RLS-hidden parent: a writer subject to row level security that may see the row but not its parent. */
  const rlsHiddenParent = async (table: StopTable): Promise<StopOutcome> => {
    const before = await stopDigest(owner)
    await owner.query('BEGIN')
    try {
      await owner.query(`CREATE ROLE ${restrictedRole} NOLOGIN NOSUPERUSER NOINHERIT NOBYPASSRLS`)
      await owner.query(`GRANT USAGE ON SCHEMA public TO ${restrictedRole}`)
      await owner.query(`GRANT SELECT ON public.organizations TO ${restrictedRole}`)
      await owner.query(`GRANT SELECT, DELETE ON public.${table} TO ${restrictedRole}`)
      // Without the helpers the tenant-input guard refuses this writer earlier,
      // at the helper, and the parent read is never reached.
      await grantHelpers(restrictedRole)
      await owner.query(`CREATE POLICY haw70_stop_visible ON public.${table} FOR ALL TO ${restrictedRole}
        USING (true)`)
      await owner.query(`SET LOCAL ROLE ${restrictedRole}`)
      try {
        const result = await owner.query(`DELETE FROM public.${table} WHERE ${SURVIVING_ROW[table]}`)
        return { code: 'ok', rows: result.rowCount ?? 0 }
      } catch (error) {
        return stopOutcome(error)
      }
    } finally {
      await owner.query('ROLLBACK')
      assert.deepEqual(await stopDigest(owner), before, `rolled back whole: the restricted ${table} writer`)
      assert.equal((await owner.query('SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1',
        [restrictedRole])).rowCount, 0, 'the restricted writer never outlives its transaction')
    }
  }

  const installedGuards = async () => (await owner.query(`SELECT c.relname::text || ':' || p.proname::text AS guard
      FROM pg_catalog.pg_trigger AS tg
      JOIN pg_catalog.pg_class AS c ON c.oid = tg.tgrelid
      JOIN pg_catalog.pg_proc AS p ON p.oid = tg.tgfoid
     WHERE NOT tg.tgisinternal AND c.relnamespace = 'public'::regnamespace
       AND (tg.tgtype & 8) <> 0 AND (tg.tgtype & 67) = 0
       AND starts_with(p.proname, 'tenant_health_')
     ORDER BY 1`)).rows.map(row => row.guard as string)
  const guardVersions = async () => Object.fromEntries((await owner.query(`SELECT p.proname::text AS name,
        md5(p.prosrc) || ':' || COALESCE(array_to_string(p.proconfig, ','), '') || ':' || p.prosecdef::text AS version
      FROM pg_catalog.pg_proc AS p
     WHERE p.pronamespace = 'public'::regnamespace AND p.proname = ANY($1::text[])`,
  [Object.keys(GUARD_VERSIONS)])).rows.map(row => [row.name as string, row.version as string]))

  const observe = async (stop: StopLabel): Promise<StopObservation> => {
    const { populated, historical, retired, empty, absent } = STOP_FIXTURE
    const zeroRow = {} as StopObservation['zeroRow']
    const zeroRowLocks = {} as StopObservation['zeroRowLocks']
    for (const target of ['organizations', ...STOP_TABLES] as const) {
      const { outcome, inspected } = await probe(`DELETE FROM public.${target} WHERE id = '${absent}'`, privateLocks)
      zeroRow[target] = outcome
      zeroRowLocks[target] = inspected ?? { unobserved: 'the statement failed' }
    }
    const cascade = await probe(`DELETE FROM public.organizations WHERE id = '${populated.organization}'`,
      () => stopFootprint(provider))
    const organizationDeletes: Record<string, StopOutcome> = { populated: cascade.outcome }
    for (const [label, sql] of [
      ['two at once', `DELETE FROM public.organizations WHERE id IN ('${populated.organization}', '${empty.organization}')`],
      ['never tenanted', `DELETE FROM public.organizations WHERE id = '${empty.organization}'`],
      ['historical', `DELETE FROM public.organizations WHERE id = '${historical.organization}'`],
      ['retired', `DELETE FROM public.organizations WHERE id = '${retired.organization}'`],
      ['beside its own tenant', `WITH organization AS (DELETE FROM public.organizations
          WHERE id = '${populated.organization}' RETURNING id)
        DELETE FROM public.customer_tenants WHERE id = '${populated.tenant}'`],
    ] as const) organizationDeletes[label] = (await probe(sql)).outcome
    const direct = {} as Record<StopTable, StopOutcome>
    const mixed = {} as Record<StopTable, StopOutcome>
    const combined = {} as Record<StopTable, StopOutcome>
    const reverse = {} as Record<StopTable, StopOutcome>
    const hidden = {} as Record<StopTable, StopOutcome>
    for (const table of STOP_TABLES) {
      direct[table] = (await probe(`DELETE FROM public.${table} WHERE ${SURVIVING_ROW[table]}`)).outcome
      mixed[table] = (await probe(`WITH organization AS (DELETE FROM public.organizations
          WHERE id = '${populated.organization}' RETURNING id)
        DELETE FROM public.${table} WHERE ${SURVIVING_ROW[table]}`)).outcome
      // The populated organization's row and the surviving one, deleted by ONE
      // ModifyTable whose CTE deletes the populated organization: one firing
      // holds a scope whose organization is gone and one whose organization
      // survives. Only the surviving scope may decide the outcome.
      combined[table] = (await probe(`WITH organization AS (DELETE FROM public.organizations
          WHERE id = '${populated.organization}' RETURNING id)
        DELETE FROM public.${table} WHERE ${POPULATED_ROW[table]} OR ${SURVIVING_ROW[table]}`)).outcome
      reverse[table] = (await probe(`WITH source AS (DELETE FROM public.${table}
          WHERE ${SURVIVING_ROW[table]} RETURNING 1)
        DELETE FROM public.organizations WHERE id = '${populated.organization}'`)).outcome
      hidden[table] = await rlsHiddenParent(table)
    }
    return { guards: await installedGuards(), zeroRow, zeroRowLocks, organizationDeletes,
      cascadeFootprint: cascade.inspected ?? {}, direct, mixed, combined, reverse, rlsHiddenParent: hidden,
      parentlessZeroRow: await parentlessZeroRow(), ...await ownerMixedParent() }
  }

  const observations: { stop: StopLabel; observed: StopObservation; expected: StopObservation }[] = []
  const versions: Record<string, StopLabel[]> = Object.fromEntries(Object.keys(GUARD_VERSIONS).map(name => [name, []]))
  let previous = await at('released main', guardVersions)
  const record = async (stop: StopLabel) => {
    const footprint = await stopFootprint(owner)
    const observed = await observe(stop)
    const expected = expectedStop(stop, privateRefusal, footprint)
    assert.deepEqual(observed, expected, `${stop}: the provider session's DML matches the installed guards`)
    observations.push({ stop, observed, expected })
  }
  await at('released main', () => record('released main'))
  for (const [stop, file] of bytes.upgrade) await at(stop, async () => {
    await applyStopMigration(upgradeDeploy, stop, file)
    const current = await guardVersions()
    for (const name of Object.keys(GUARD_VERSIONS)) {
      if (current[name] !== previous[name]) versions[name].push(stop)
    }
    previous = current
    await record(stop)
    if (GUARD_VERSIONS.tenant_health_tombstone_on_tenant_delete.includes(stop)) await hooks.atTombstoneStop(stop)
    if (stop === DELETE_GUARDS.tenant_licenses.from) {
      // The owner writes a second license for the populated and the surviving
      // tenant through the newly installed input guard: a pending append for
      // each live scope. The final committed cascade below must discard the
      // populated organization's alone. The per-stop probes roll back; their
      // owner witness records the discard's deletes from the log but asserts
      // only non-deletion writes, so the discard's clearing of pending entries
      // is asserted at the final cascade alone. Its installation and its
      // owner's-rights outcome are asserted at every stop from the one that
      // installs it; its version once, over all stops, after the last.
      for (const { organization, tenant } of [STOP_FIXTURE.populated, STOP_FIXTURE.surviving]) {
        await owner.query(`INSERT INTO public.tenant_licenses (id, organization_id, customer_tenant_id,
            microsoft_sku_id, sku_part_number, updated_at)
          VALUES ($1, $2, $3, $4, 'HAW70_STOP_SKU_2', '2026-12-02T00:00:00Z')`,
        [`${tenant.slice(0, 33)}0a5`, organization, tenant, `${tenant.slice(0, 33)}5a5`])
      }
      assert.deepEqual((await owner.query(`SELECT organization_id::text AS organization, count(*)::int AS n
          FROM public.tenant_health_source_invalidations
         WHERE organization_id = ANY($1::uuid[]) GROUP BY 1 ORDER BY 1`,
      [[STOP_FIXTURE.populated.organization, STOP_FIXTURE.surviving.organization]])).rows,
      [{ organization: STOP_FIXTURE.populated.organization, n: 1 },
        { organization: STOP_FIXTURE.surviving.organization, n: 1 }], 'one pending append per live scope')
    }
    if (stop === DELETE_GUARDS.customer_tenants.from) {
      // The owner retires the retired organization's only tenant through the
      // newly installed tombstone: a dead authority every later stop deletes.
      assert.equal((await owner.query('DELETE FROM public.customer_tenants WHERE id = $1',
        [STOP_FIXTURE.retired.tenant])).rowCount, 1)
      assert.deepEqual((await owner.query(`SELECT live FROM public.tenant_health_source_authorities
         WHERE organization_id = $1 AND customer_tenant_id = $2`,
      [STOP_FIXTURE.retired.organization, STOP_FIXTURE.retired.tenant])).rows, [{ live: false }])
    }
  })
  await at('cross-stop validation', async () =>
    assert.deepEqual(versions, GUARD_VERSIONS, 'each guard version is installed at exactly its own stop'))

  // ---- THE FINAL FIXTURE: the populated cascade, committed by the provider --
  return at('the final committed cascade', async () => {
    const committedBefore = await stopFootprint(owner)
    const digestBefore = await stopDigest(owner)
    const outsideBefore = await stopDigestOutside(owner, STOP_FIXTURE.populated.organization)
    const pendingBefore = (await owner.query(`SELECT organization_id::text AS organization, count(*)::int AS n
        FROM public.tenant_health_source_invalidations GROUP BY 1 ORDER BY 1`)).rows
    assert.ok(pendingBefore.some(row => row.organization === STOP_FIXTURE.populated.organization)
      && pendingBefore.some(row => row.organization === STOP_FIXTURE.surviving.organization),
    'the populated and the surviving organization each hold a pending append before the cascade')
    const authoritiesBefore = (await owner.query(`SELECT organization_id::text AS organization,
        customer_tenant_id::text AS tenant, live FROM public.tenant_health_source_authorities ORDER BY 1, 2`)).rows
    const committed = await provider.query('DELETE FROM public.organizations WHERE id = $1',
      [STOP_FIXTURE.populated.organization])
    assert.equal(committed.rowCount, 1, 'the provider session deletes the populated organization and commits')
    const committedAfter = await stopFootprint(owner)
    assert.deepEqual(committedAfter, Object.fromEntries(Object.entries(committedBefore)
      .filter(([key]) => !key.endsWith(':populated'))), 'every source family of that organization, and nothing else')
    assert.deepEqual((await owner.query(`SELECT organization_id::text AS organization,
        customer_tenant_id::text AS tenant, live FROM public.tenant_health_source_authorities ORDER BY 1, 2`)).rows,
    authoritiesBefore.filter(row => row.organization !== STOP_FIXTURE.populated.organization),
    'its authority went with it by the validated foreign key, and no other authority moved')
    assert.deepEqual((await owner.query(`SELECT organization_id::text AS organization, count(*)::int AS n
        FROM public.tenant_health_source_invalidations GROUP BY 1 ORDER BY 1`)).rows,
    pendingBefore.filter(row => row.organization !== STOP_FIXTURE.populated.organization),
    'its pending appends were discarded, and no other organization\'s')
    const digestAfter = await stopDigest(owner)
    for (const [key, value] of Object.entries(digestBefore)) {
      if (key.startsWith('sequence:')) assert.equal(digestAfter[key], value, `${key}: no append or observation drawn`)
    }
    assert.deepEqual(await stopDigestOutside(owner, STOP_FIXTURE.populated.organization), outsideBefore,
      'nothing outside the populated organization moved: every other row of every source and protocol table')
    return { observations, versions, committedBefore, committedAfter, pendingBefore, authoritiesBefore }
  })
}

/**
 * The private object a surviving scope's DELETE is refused at, from the
 * guard's own body at that stop: the tombstone retires the authority in every
 * version; the audit, sync-state and snapshot guards update the authority until
 * the retrofit makes them append to the invalidation log; the tenant-input
 * guard appends from its first version.
 */
function stopPrivateRefusal(table: StopTable, stop: StopLabel): string {
  assert.ok(guardInstalled(table, stop), `${table} has no guard at ${stop}`)
  const appends = table !== 'customer_tenants' && (DELETE_GUARDS[table].fn === 'tenant_health_invalidate_on_tenant_input_change'
    || STOP_INDEX(stop) >= UPGRADE_STOPS.indexOf('20261130190300_tenant_health_fold_coherence_and_retrofit'))
  return `permission denied for table ${appends ? 'tenant_health_source_invalidations' : 'tenant_health_source_authorities'}`
}

/**
 * The two-client cases at a stop that installs a tombstone version, as data:
 * what the owner holds, what the provider runs, and the provider's outcome once
 * the owner rolls back. That outcome is the one the provider gets with no hold
 * at all, which is how the offline harness replays these exact expectations.
 *
 * 1. The provider's cascade of the populated organization WAITS on the owner's
 *    FOR UPDATE lock on that scope's authority, which the validated foreign key
 *    deletes (ON DELETE CASCADE) inside the provider's statement, and applies
 *    once the lock is released. The wait is the foreign key's, not the
 *    tombstone version's.
 * 2. The provider's direct delete of the surviving tenant WAITS on the row lock
 *    the owner's uncommitted deletion of its organization cascaded onto that
 *    tenant, and, after the owner rolls back, is refused by that stop's
 *    tombstone, raised by the tombstone function itself. The statement-level
 *    trigger and its parent read run only after the wait, so this control shows
 *    the wait and the refusal, not what a parent read sees mid-transaction.
 */
function stopTwoClientCases(stop: UpgradeStop) {
  return [
    { label: 'cascade waits on its own authority',
      hold: [`SELECT 1 FROM public.tenant_health_source_authorities
          WHERE organization_id = $1 AND customer_tenant_id = $2 FOR UPDATE`,
      [STOP_FIXTURE.populated.organization, STOP_FIXTURE.populated.tenant]] as const,
      statement: 'DELETE FROM public.organizations WHERE id = $1',
      params: [STOP_FIXTURE.populated.organization] as string[],
      expected: { code: 'ok', rows: 1 } as StopOutcome },
    { label: 'direct delete waits on an uncommitted parent deletion, then is refused',
      hold: ['DELETE FROM public.organizations WHERE id = $1', [STOP_FIXTURE.surviving.organization]] as const,
      statement: 'DELETE FROM public.customer_tenants WHERE id = $1',
      params: [STOP_FIXTURE.surviving.tenant] as string[],
      expected: { code: '42501', message: stopPrivateRefusal('customer_tenants', stop),
        origin: DELETE_GUARDS.customer_tenants.fn } as StopOutcome },
  ]
}

/**
 * One failure as text. CI's TAP reporter prints a thrown error's message,
 * name, code (the runner's ERR_TEST_FAILURE when it has none) and stack (and
 * an assertion's actual and expected) but not an error's
 * `cause`, an aggregate's members, a database error's other fields or the
 * stack of any error inside a report. So a report carries them in its
 * message: an assertion's actual and expected (not for `assert.fail`, which
 * has neither; a pattern as its own text), a database error's fields, and,
 * for the innermost failure of each chain, up to three `location:` lines,
 * this file's frames on its stack, which name the line it came from (pg
 * points a query's error at the line that awaited it). A location is
 * labelled text, never a line that begins with "at ", so the reporter cannot
 * take it for a frame of the thrown error. An aggregate contributes its
 * first line and then each member once.
 */
function stopFailureText(error: unknown, depth = 0): string {
  const show = (value: unknown) => {
    if (value instanceof RegExp) return String(value)
    try { return JSON.stringify(value) ?? String(value) } catch { return String(value) }
  }
  if (!(error instanceof Error)) return show(error)
  const lines = [`${error.name}: ${error instanceof AggregateError ? error.message.split('\n')[0] : error.message}`]
  const fields = error as unknown as Record<string, unknown>
  if (fields.code === 'ERR_ASSERTION') {
    if (fields.operator !== 'fail') lines.push(`actual: ${show(fields.actual)}`, `expected: ${show(fields.expected)}`)
  } else if (typeof fields.code === 'string') lines.push(`code: ${fields.code}`)
  for (const key of STOP_DATABASE_ERROR_FIELDS) {
    const value = fields[key]
    if (typeof value === 'string' && value !== '') lines.push(`${key}: ${value.replaceAll('\n', '\n  ')}`)
  }
  if (error.cause === undefined && !(error instanceof AggregateError)) {
    lines.push(...stopOwnFrames(error).map(frame => `location: ${frame}`))
  }
  const nested = (inner: unknown) => stopFailureText(inner, depth + 1).replaceAll('\n', '\n  ')
  if (depth < 4) {
    if (error instanceof AggregateError) {
      for (const [index, member] of error.errors.entries()) lines.push(`[${index + 1}] ${nested(member)}`)
    }
    if (error.cause !== undefined) lines.push(`cause: ${nested(error.cause)}`)
  }
  return lines.join('\n  ')
}

/** The fields of a database error a report prints when present, by pg 8.22's names. */
const STOP_DATABASE_ERROR_FIELDS = ['detail', 'hint', 'where', 'position', 'internalPosition', 'internalQuery',
  'schema', 'table', 'column', 'dataType', 'constraint'] as const

/** This file's frames on an error's stack, innermost first, at most three, each without V8's leading "at ". */
function stopOwnFrames(error: Error): string[] {
  const own = [fileURLToPath(import.meta.url), import.meta.url]
  return (error.stack ?? '').split('\n').map(line => line.trim())
    .filter(line => line.startsWith('at ') && own.some(path => line.includes(path))).slice(0, 3)
    .map(line => line.slice('at '.length))
}

/**
 * What a case throws for its collected failures: a lone assertion with nothing
 * behind it as itself, so TAP prints its message and any actual and expected;
 * otherwise an aggregate whose message is the heading and then every failure
 * as stopFailureText writes it. TAP's reporter splits the thrown error's stack
 * at each \n or \r\n (not at a bare CR) and takes every line that begins with
 * exactly four spaces and "at " and has text after it for a frame, and that
 * stack begins with the error's name and message. So no line of a thrown
 * message may begin that way: in a report, such a line (a database field's or
 * another error's text) gets one more space, and a lone assertion whose
 * message has one is reported instead. No assertion here compares Error
 * values: TAP would print an Error-valued actual or expected with a stack of
 * its own.
 */
function stopFailureReport(failures: readonly unknown[], heading: string): unknown {
  const [only] = failures
  if (failures.length === 1 && only instanceof assert.AssertionError && only.cause === undefined
    && !only.message.includes('\n    at ')) return only
  return new AggregateError(failures,
    [heading, ...failures.map((failure, index) => `[${index + 1}] ${stopFailureText(failure)}`)].join('\n')
      .replaceAll('\n    at ', '\n     at '))
}

/** Runs the two-client cases with real lock waits, on two sessions and a watcher. */
async function stopTwoClientControls(stop: UpgradeStop, owner: pg.Client, provider: pg.Client,
  watcher: pg.Client): Promise<void> {
  const ownerPid = (await owner.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid
  const providerPid = (await provider.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid
  const waitsOnOwner = async (label: string) => {
    for (let attempt = 0; attempt < 400; attempt += 1) {
      const blockers = (await watcher.query<{ pids: number[] }>('SELECT pg_blocking_pids($1) AS pids',
        [providerPid])).rows[0].pids
      if (blockers.includes(ownerPid)) return
      await delay(25)
    }
    assert.fail(`${stop}: ${label}: the provider statement never waited on the owner`)
  }
  const before = await stopDigest(watcher)
  for (const control of stopTwoClientCases(stop)) {
    const label = `${stop}: ${control.label}`
    // FAILURES, in order: the control's own failure first, if it failed; every
    // release step after it is still attempted, and each failure appended.
    const failures: unknown[] = []
    let controlFailed = false
    // Only a transaction whose BEGIN succeeded is rolled back, and only once.
    let ownerOpen = false
    let providerOpen = false
    // The provider's statement is OBSERVED the moment it is issued: its outcome
    // or any rejection, PostgreSQL or not, is captured, so nothing is ever left
    // as an unobserved rejection, and it is drained whatever happens.
    type Settled = { outcome: StopOutcome } | { error: unknown }
    let pending: Promise<Settled> | null = null
    const rollback = async (session: pg.Client, which: string) => {
      try { await session.query('ROLLBACK') } catch (error) {
        failures.push(new Error(`${label}: the ${which} rollback failed`, { cause: error }))
      }
    }
    try {
      await owner.query('BEGIN')
      ownerOpen = true
      await provider.query('BEGIN')
      providerOpen = true
      await provider.query(`SET LOCAL lock_timeout = '30s'`)
      assert.equal((await owner.query(control.hold[0], [...control.hold[1]])).rowCount, 1, label)
      pending = provider.query(control.statement, [...control.params]).then(
        (result): Settled => ({ outcome: { code: 'ok', rows: result.rowCount ?? 0 } }),
        (error: unknown): Settled => {
          try { return { outcome: stopOutcome(error) } } catch (other) { return { error: other } }
        })
      await waitsOnOwner(control.label)
      // Release the owner's lock BEFORE draining the provider's statement.
      ownerOpen = false
      try { await owner.query('ROLLBACK') } catch (error) {
        throw new Error(`${label}: the owner rollback failed`, { cause: error })
      }
      const settled = await pending
      pending = null
      if ('error' in settled) throw new Error(`${label}: the provider statement failed`, { cause: settled.error })
      assert.deepEqual(settled.outcome, control.expected, label)
    } catch (error) {
      controlFailed = true
      // Every failure names its stop and control: an assertion's message and a
      // failure labelled above already do; anything raw is wrapped.
      failures.push(error instanceof assert.AssertionError
        || (error instanceof Error && error.message.startsWith(`${label}: `))
        ? error : new Error(`${label}: the control failed`, { cause: error }))
    }
    // RELEASE, each step independent of the others: the owner's lock first, so
    // a provider statement still waiting on it can finish; then that statement
    // is drained; then the provider's transaction ends.
    if (ownerOpen) {
      ownerOpen = false
      await rollback(owner, 'owner')
    }
    if (pending !== null) {
      const settled = await pending
      pending = null
      if ('error' in settled) failures.push(new Error(`${label}: the provider statement failed`, { cause: settled.error }))
      else {
        // The control failed before this statement settled, and its outcome
        // may be the only sign of why (it never waited because it had already
        // returned, or been refused), so it is kept unless it is the expected one.
        try {
          assert.deepEqual(settled.outcome, control.expected, `${label}: the provider statement, drained after the failure`)
        } catch (error) { failures.push(error) }
      }
    }
    if (providerOpen) {
      providerOpen = false
      await rollback(provider, 'provider')
    }
    if (failures.length > 0) {
      throw stopFailureReport(failures, controlFailed
        ? `${label}: ${failures.length} failure(s); the first is the original, any after it a release step`
        : `${label}: ${failures.length} release failure(s); the control itself passed`)
    }
  }
  assert.deepEqual(await stopDigest(watcher), before, `${stop}: both two-client controls rolled back whole`)
}

// The shared boundary above admits the registered hosted service and the
// reserved local profile (port 55432). This case SKIPS in that local profile
// only; every other admitted connection reaches the exact hosted guard below,
// which fails closed. The shared boundary itself is unchanged.
const STOP_LOCAL_PROFILE = RUN && new globalThis.URL(URL!).port === '55432'

test('HAW-70 provider-modelled DML at every committed upgrade stop, from an independent session on a guarded scratch database',
  { skip: !RUN || STOP_LOCAL_PROFILE, timeout: 600_000 }, async t => {
    // ONLY the registered hosted service: the shared boundary's hosted branch
    // (its CI markers, re-checked here) and then its exact service.
    assert.equal(assertDisposableTestDatabase().port, '5432', 'the registered hosted service only')
    const service = new globalThis.URL(URL!)
    // A boolean, so a mismatch prints no supplied host, port, database or user.
    assert.ok(service.hostname === '127.0.0.1' && service.port === '5432' && service.pathname === '/hawkview_ci'
      && decodeURIComponent(service.username) === 'hawkview_ci', 'the registered hosted service only')
    const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
    const database = `hawkview_ci_haw70_stops_${suffix}`
    const authenticator = `haw70_stop_authenticator_${suffix}`
    const restricted = `haw70_stop_restricted_${suffix}`
    const PROVIDER_ROLES = ['anon', 'authenticated', 'service_role'] as const
    // FAILURES, in order: the original (setup or body) first, if there is one;
    // every cleanup step and postcondition after it is still attempted, and
    // each failure appended.
    const failures: unknown[] = []
    let originalFailed = false
    const attempt = async (label: string, step: () => Promise<unknown>) => {
      try { await step() } catch (error) { failures.push(new Error(label, { cause: error })) }
    }
    // CONNECTION ERRORS. pg emits 'error' on a connected client whose
    // connection fails or is lost, often more than once for one loss, and with
    // no listener that is an uncaught exception that ends the case before
    // anything is reported; a failed connect() rejects instead. Every client
    // records them, before it connects. Its queries still reject: a rejection
    // with a string code (PostgreSQL's, or a socket error's) may be recorded
    // as a statement's outcome; any other failure reaches a boundary of the
    // stop driver, a two-client control or release step, the case's catches,
    // or a cleanup or postcondition step. Each session's errors are reported
    // together, once, after the cleanup and postconditions.
    const connectionErrors = new Map<string, unknown[]>()
    const recordConnectionErrors = (client: pg.Client, which: string) => {
      client.on('error', error => { connectionErrors.set(which, [...(connectionErrors.get(which) ?? []), error]) })
      return client
    }
    const admin = recordConnectionErrors(new pg.Client({ connectionString: URL!, statement_timeout: 60_000 }), 'admin')
    try {
      await admin.connect()
      const id = (name: string) => admin.escapeIdentifier(name)
      const roleNames = async () => (await admin.query<{ name: string }>(
        'SELECT rolname::text AS name FROM pg_catalog.pg_roles ORDER BY 1')).rows.map(row => row.name)
      const registeredHistory = async () => (await admin.query<{ digest: string }>(`SELECT md5(COALESCE(string_agg(
          id || ':' || migration_name || ':' || checksum || ':' || COALESCE(finished_at::text, '') || ':'
            || applied_steps_count::text, '|' ORDER BY id), '')) AS digest FROM public._prisma_migrations`)).rows[0].digest
      // Snapshots BEFORE anything is created. If either fails, nothing has been
      // created, so nothing is dropped; the admin still closes below.
      const rolesBefore = await roleNames()
      const historyBefore = await registeredHistory()
      // Only what THIS case created is ever dropped: each entry is recorded right
      // after its own CREATE succeeds, and a name found beforehand is refused,
      // never adopted.
      const created = { database: false, roles: [] as string[] }
      const opened: pg.Client[] = []
      try {
        const applier = (await admin.query<{ name: string; superuser: boolean }>(`SELECT current_user::text AS name,
            rolsuper AS superuser FROM pg_catalog.pg_roles WHERE rolname = current_user`)).rows[0]
        assert.equal(applier.superuser, true, 'only the service superuser can model the provider')
        for (const name of [...PROVIDER_ROLES, authenticator, restricted]) {
          assert.ok(!rolesBefore.includes(name), `${name} must not already exist: nothing is adopted`)
        }
        assert.equal((await admin.query('SELECT 1 FROM pg_catalog.pg_database WHERE datname = $1', [database])).rowCount, 0)
        // The provider's roles, as a hosted project has them before any migration.
        for (const [name, options] of [['anon', 'NOLOGIN NOINHERIT'], ['authenticated', 'NOLOGIN NOINHERIT'],
          ['service_role', 'NOLOGIN NOSUPERUSER NOINHERIT BYPASSRLS'],
          [authenticator, 'NOLOGIN NOSUPERUSER NOINHERIT NOCREATEDB NOCREATEROLE NOBYPASSRLS']] as const) {
          await admin.query(`CREATE ROLE ${id(name)} ${options}`)
          created.roles.push(name)
        }
        await admin.query(`GRANT anon, authenticated, service_role TO ${id(authenticator)}`)
        await admin.query(`CREATE DATABASE ${id(database)} TEMPLATE template0 ENCODING 'UTF8'`)
        created.database = true
        const connect = async (which: string) => {
          const client = recordConnectionErrors(new pg.Client({ host: service.hostname, port: Number(service.port),
            database, user: decodeURIComponent(service.username), password: decodeURIComponent(service.password),
            statement_timeout: 60_000 }), which)
          opened.push(client)
          await client.connect()
          return client
        }
        const [mainDeploy, upgradeDeploy, owner, watcher, provider] =
          [await connect('main deployment'), await connect('upgrade deployment'), await connect('owner'),
            await connect('watcher'), await connect('provider')]
        // The independent provider session: its own connection, the NOLOGIN
        // authenticator's identity by session authorization (a simulated
        // login), then service_role, as the provider's API.
        await provider.query(`SET SESSION AUTHORIZATION ${id(authenticator)}`)
        await provider.query('SET ROLE service_role')
        assert.deepEqual((await provider.query(`SELECT current_user::text AS current, session_user::text AS session,
            (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = current_user) AS superuser,
            (SELECT rolbypassrls FROM pg_catalog.pg_roles WHERE rolname = current_user) AS bypass,
            current_database()::text AS database`)).rows,
        [{ current: 'service_role', session: authenticator, superuser: false, bypass: true, database }])
        let mainOpen = true
        const result = await driveUpgradeStops({ mainDeploy, upgradeDeploy, owner, provider }, {
          afterMainDeploy: async () => { await mainDeploy.end(); mainOpen = false },
          atTombstoneStop: stop => stopTwoClientControls(stop, owner, provider, watcher),
        }, MIGRATIONS_DIRECTORY, stopPrivateRefusal, restricted)
        assert.equal(mainOpen, false, 'released main deployed in its own session')
        assert.equal(result.observations.length, UPGRADE_STOPS.length + 1)
        for (const { stop, observed } of result.observations) {
          const refused = STOP_TABLES.filter(table => observed.direct[table].code !== 'ok')
          t.diagnostic(`${stop}: guards ${observed.guards.length}, direct refused [${refused.join(' ')}]`)
        }
        t.diagnostic(`committed cascade: ${JSON.stringify(result.committedBefore)} -> ${JSON.stringify(result.committedAfter)}`)
      } catch (error) {
        originalFailed = true
        failures.push(error)
      }
      // CLEANUP, whatever happened: every session, then exactly what was created,
      // each step attempted even when an earlier one failed.
      for (const client of opened) await attempt('a scratch session did not close', () => client.end())
      if (created.database) {
        await attempt('the scratch database was not dropped',
          () => admin.query(`DROP DATABASE IF EXISTS ${id(database)} WITH (FORCE)`))
      }
      for (const name of [...created.roles].reverse()) {
        await attempt(`role ${name} was not dropped`, () => admin.query(`DROP ROLE IF EXISTS ${id(name)}`))
      }
      // POSTCONDITIONS, on success AND on failure: the scratch database is gone,
      // the cluster's role set is exactly as found, and the registered
      // database's own migration history never moved.
      await attempt('the scratch database still exists', async () => assert.equal(
        (await admin.query('SELECT 1 FROM pg_catalog.pg_database WHERE datname = $1', [database])).rowCount, 0))
      await attempt('the service role set changed',
        async () => assert.deepEqual(await roleNames(), rolesBefore, 'the service role set is exactly as found'))
      await attempt('the registered history changed', async () => assert.equal(
        await registeredHistory(), historyBefore, 'the registered database was never migrated here'))
    } catch (error) {
      // A setup failure: the connection or a snapshot, before anything was created.
      originalFailed = true
      failures.push(error)
    } finally {
      await attempt('the admin session did not close', () => admin.end())
    }
    for (const [which, errors] of connectionErrors) {
      failures.push(errors.length === 1
        ? new Error(`the ${which} session raised a connection error`, { cause: errors[0] })
        : new AggregateError(errors, `the ${which} session raised ${errors.length} connection errors`))
    }
    if (failures.length > 0) {
      throw stopFailureReport(failures, originalFailed
        ? `${failures.length} failure(s); the first is the original, any after it cleanup, postconditions or connection errors`
        : `${failures.length} cleanup, postcondition or connection failure(s); setup and body passed`)
    }
  })
