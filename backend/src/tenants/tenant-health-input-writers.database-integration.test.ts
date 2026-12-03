import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import pg from 'pg'
import { assertDisposableTestDatabase } from '../prisma/native-alert-test-database.js'
import { PrismaService } from '../prisma/prisma.service.js'
import {
  attemptHistoricalHealthReconciliation,
  HISTORICAL_RECONCILIATION_FINGERPRINT,
  HISTORICAL_RECONCILIATION_GENERATION,
} from './tenant-health-historical-reconciliation.js'

/**
 * The five saved-health input writers added by
 * `20261130190200_tenant_health_remaining_input_writers`, against real
 * PostgreSQL.
 *
 * What only real PostgreSQL can establish here, and what the ordinary-suite
 * control in `tenant-health-input-writer-registration.test.ts` cannot:
 *
 *  - the triggers and functions are actually INSTALLED, with the statement
 *    scope, transition tables and function settings the migration declares;
 *  - the registered column set is what the installed function returns, not
 *    what the committed SQL text says;
 *  - an irrelevant-column write really appends nothing, which is a claim about
 *    `to_jsonb` of a live row rather than about a regex;
 *  - an appending source really takes no authority lock. The negative control
 *    runs the SAME interleaving with the row-updating placement substituted and
 *    requires a 40P01 victim, so a passing positive case cannot be an artifact
 *    of an interleaving that never contended.
 *
 * The registered backend CI applies committed migrations before this suite.
 * Only the registered hosted disposable job may exercise this migration
 * witness.
 */
const RUN = process.env.HAWKVIEW_RUN_DATABASE_INTEGRATION_TESTS === '1'
  && process.env.HAWKVIEW_CI_DISPOSABLE_POSTGRES === '1'
const URL = RUN ? assertDisposableTestDatabase().toString() : undefined

function sqlState(expected: string) {
  return (error: unknown): boolean =>
    typeof error === 'object' && error !== null && 'code' in error && error.code === expected
}

/** The five sources, with the one write each kind of case needs. */
const SOURCES = [
  {
    table: 'tenant_connections',
    insert: (id: string, organizationId: string, tenantId: string) => ({
      sql: `INSERT INTO tenant_connections (id, organization_id, customer_tenant_id, updated_at)
            VALUES ($1, $2, $3, now())`,
      values: [id, organizationId, tenantId],
    }),
    relevant: `UPDATE tenant_connections SET status = 'CONNECTED' WHERE id = $1`,
    irrelevant: `UPDATE tenant_connections SET credential_reference = $2 WHERE id = $1`,
  },
  {
    table: 'tenant_licenses',
    insert: (id: string, organizationId: string, tenantId: string) => ({
      sql: `INSERT INTO tenant_licenses (id, organization_id, customer_tenant_id,
              microsoft_sku_id, sku_part_number, updated_at)
            VALUES ($1, $2, $3, $4, 'HAW70_INPUT_WRITER', now())`,
      values: [id, organizationId, tenantId, randomUUID()],
    }),
    relevant: `UPDATE tenant_licenses SET service_plans = '[{"witness":"relevant"}]'::jsonb WHERE id = $1`,
    // Written on every LICENSES poll. Folding it in would clear a current
    // pointer that no saved input changed.
    irrelevant: `UPDATE tenant_licenses SET last_seen_at = now() WHERE id = $1 AND $2::text = $2::text`,
  },
  {
    table: 'tenant_collection_field_states',
    insert: (id: string, organizationId: string, tenantId: string) => ({
      sql: `INSERT INTO tenant_collection_field_states (id, organization_id, customer_tenant_id,
              field_key, state, updated_at)
            VALUES ($1, $2, $3, 'sharepoint.usage-projection', 'AVAILABLE', now())`,
      values: [id, organizationId, tenantId],
    }),
    relevant: `UPDATE tenant_collection_field_states SET state = 'FAILED' WHERE id = $1`,
    irrelevant: `UPDATE tenant_collection_field_states SET message = $2 WHERE id = $1`,
  },
  {
    table: 'm365_activity_subscriptions',
    insert: (id: string, organizationId: string, tenantId: string) => ({
      sql: `INSERT INTO m365_activity_subscriptions (id, organization_id, customer_tenant_id,
              content_type, updated_at)
            VALUES ($1, $2, $3, 'Audit.AzureActiveDirectory', now())`,
      values: [id, organizationId, tenantId],
    }),
    relevant: `UPDATE m365_activity_subscriptions SET status = 'ACTIVE' WHERE id = $1`,
    irrelevant: `UPDATE m365_activity_subscriptions SET last_content_poll_at = now() WHERE id = $1 AND $2::text = $2::text`,
  },
] as const

/** The columns the migration registers, as the INSTALLED function returns them. */
const REGISTERED: Record<string, string[]> = {
  customer_tenants: ['display_name', 'id', 'microsoft_tenant_id', 'organization_id',
    'primary_domain', 'status'],
  tenant_connections: ['connection_mode', 'consented_permissions', 'customer_tenant_id',
    'last_error_code', 'last_verified_at', 'onboarding_completed_at', 'organization_id', 'status'],
  tenant_licenses: ['customer_tenant_id', 'enabled_units', 'organization_id', 'service_plans'],
  tenant_collection_field_states: ['customer_tenant_id', 'field_key', 'organization_id',
    'reason_code', 'state'],
  m365_activity_subscriptions: ['content_type', 'customer_tenant_id', 'last_error',
    'last_start_requested_at', 'last_successful_poll_at', 'last_verified_at',
    'organization_id', 'status'],
}

async function inputWriterFixture(context: import('node:test').TestContext) {
  assert.equal(assertDisposableTestDatabase().port, '5432')
  const writer = new pg.Client({ connectionString: URL!, statement_timeout: 25_000 })
  const observer = new pg.Client({ connectionString: URL!, statement_timeout: 25_000 })
  const organizationId = randomUUID()
  const tenants = [randomUUID(), randomUUID()]
  context.after(async () => {
    try {
      await writer.query('ROLLBACK').catch(() => undefined)
      await observer.query('ROLLBACK').catch(() => undefined)
      await observer.query('DELETE FROM organizations WHERE id = $1', [organizationId])
      await observer.query('DELETE FROM tenant_health_source_invalidations WHERE organization_id = $1',
        [organizationId])
      await observer.query('DELETE FROM tenant_health_source_authorities WHERE organization_id = $1',
        [organizationId])
    } finally { await Promise.all([writer.end(), observer.end()]) }
  })
  await Promise.all([writer.connect(), observer.connect()])
  const pid = async (client: pg.Client) =>
    Number((await client.query<{ pid: string }>('SELECT pg_backend_pid() AS pid')).rows[0].pid)
  const writerPid = await pid(writer)
  const observerPid = await pid(observer)
  assert.notEqual(writerPid, observerPid)

  await writer.query('BEGIN')
  await writer.query(`INSERT INTO organizations (id, name, slug, updated_at)
    VALUES ($1, 'HAW-70 input-writer witness', $2, now())`, [organizationId, `haw70-inputs-${organizationId}`])
  for (const tenantId of tenants) {
    await writer.query(`INSERT INTO customer_tenants (id, organization_id, microsoft_tenant_id, updated_at)
      VALUES ($1, $2, $3, now())`, [tenantId, organizationId, randomUUID()])
  }
  await writer.query('COMMIT')

  /** Effective state from the folded view, which is what any reader sees. */
  const state = async (client: pg.Client, tenantId: string) => (await client.query<{
    incarnation: string; live: boolean; source_revision: string;
    current_snapshot_id: string | null; current_observation_sequence: string;
    committed_source_revision: string; pending_invalidations: string;
  }>(`SELECT incarnation::text, live, source_revision::text, current_snapshot_id::text,
        current_observation_sequence::text, committed_source_revision::text,
        pending_invalidations::text
      FROM tenant_health_source_authority_state
      WHERE organization_id = $1 AND customer_tenant_id = $2`, [organizationId, tenantId])).rows[0]

  const appends = async (client: pg.Client, tenantId: string) => (await client.query<{
    source_table: string; count: string;
  }>(`SELECT source_table, count(*)::text AS count FROM tenant_health_source_invalidations
      WHERE organization_id = $1 AND customer_tenant_id = $2
      GROUP BY source_table ORDER BY source_table`, [organizationId, tenantId])).rows

  /** Point the authority at a tagged snapshot, so clearing it is observable. */
  const point = async (tenantId: string) => {
    const snapshot = randomUUID()
    await writer.query('BEGIN')
    await writer.query(`DELETE FROM tenant_health_source_invalidations
      WHERE organization_id = $1 AND customer_tenant_id = $2`, [organizationId, tenantId])
    await writer.query(`INSERT INTO tenant_health_snapshots
      (id, organization_id, customer_tenant_id, health_model_version, overall_status,
       payload, evaluated_at, source_incarnation, source_revision, observation_sequence)
      SELECT $1, organization_id, customer_tenant_id, 1, 'UNKNOWN', '{}'::jsonb,
        now(), incarnation, source_revision, nextval('tenant_health_observation_sequence')
        FROM tenant_health_source_authorities
       WHERE organization_id = $2 AND customer_tenant_id = $3`, [snapshot, organizationId, tenantId])
    await writer.query(`UPDATE tenant_health_source_authorities AS authority
         SET current_snapshot_id = snapshot.id,
             current_observation_sequence = snapshot.observation_sequence
        FROM tenant_health_snapshots AS snapshot
       WHERE snapshot.id = $1 AND authority.organization_id = $2
         AND authority.customer_tenant_id = $3`, [snapshot, organizationId, tenantId])
    await writer.query('COMMIT')
    const pointed = await state(observer, tenantId)
    assert.equal(pointed.current_snapshot_id, snapshot, 'the fixture must start from a current pointer')
    assert.equal(pointed.pending_invalidations, '0')
    return pointed
  }

  return { writer, observer, writerPid, observerPid, organizationId, tenants, state, appends, point }
}

test('HAW-70 the installed registration matches the committed migration',
  { skip: !RUN, timeout: 60_000 }, async context => {
    const f = await inputWriterFixture(context)
    for (const [table, columns] of Object.entries(REGISTERED)) {
      const installed = (await f.observer.query<{ columns: string[] }>(
        'SELECT public.tenant_health_input_columns($1::regclass) AS columns', [`public.${table}`])).rows[0]
      assert.deepEqual([...installed.columns].sort(), columns,
        `${table}: the installed registration must equal the reviewed set`)
      // Every registered name must be a real column of that table, or the
      // projection would silently drop it from the comparison.
      const present = (await f.observer.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = $1 AND column_name = ANY($2::text[])`,
        [table, columns])).rows.map(row => row.column_name).sort()
      assert.deepEqual(present, columns, `${table}: every registered column must exist`)
    }
    // An unregistered source yields NULL, which every caller treats as a
    // refusal rather than as "no columns".
    assert.equal((await f.observer.query<{ columns: string[] | null }>(
      'SELECT public.tenant_health_input_columns($1::regclass) AS columns',
      ['public.tenant_domains'])).rows[0].columns, null)

    const triggers = (await f.observer.query<{
      relname: string; tgname: string; tgtype: number; tgenabled: string;
      proname: string; prosecdef: boolean; settings: string[]; definition: string;
    }>(`SELECT c.relname, t.tgname, t.tgtype::int, t.tgenabled, p.proname, p.prosecdef,
          ARRAY(SELECT setting FROM unnest(p.proconfig) AS setting ORDER BY setting) AS settings,
          pg_get_triggerdef(t.oid) AS definition
        FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_proc p ON p.oid = t.tgfoid
        WHERE n.nspname = 'public' AND NOT t.tgisinternal
          AND p.proname IN ('tenant_health_invalidate_on_tenant_input_change',
                            'tenant_health_invalidate_on_tenant_update')
        ORDER BY c.relname, t.tgname`)).rows
    // Four child sources x three operations, plus the tenant row's UPDATE.
    assert.equal(triggers.length, 13)
    assert.deepEqual([...new Set(triggers.map(row => row.relname))].sort(),
      ['customer_tenants', 'm365_activity_subscriptions', 'tenant_collection_field_states',
        'tenant_connections', 'tenant_licenses'])
    for (const row of triggers) {
      assert.equal(row.prosecdef, false, `${row.tgname}: never SECURITY DEFINER`)
      assert.deepEqual(row.settings, ['row_security=off', 'search_path=pg_catalog'],
        `${row.tgname}: RLS must not hide the authority from an invoker trigger`)
      assert.match(row.definition, /AFTER (INSERT|DELETE|UPDATE) ON/, row.tgname)
      assert.match(row.definition, /FOR EACH STATEMENT/,
        `${row.tgname}: a per-row trigger cannot coalesce a bulk statement`)
      assert.match(row.definition, /REFERENCING/,
        `${row.tgname}: the affected scopes come from transition tables`)
    }
  })

test('HAW-70 each added source appends exactly for a saved-health change and nothing otherwise',
  { skip: !RUN, timeout: 120_000 }, async context => {
    const f = await inputWriterFixture(context)
    for (const source of SOURCES) {
      await context.test(source.table, { timeout: 30_000 }, async () => {
        const tenantId = f.tenants[0]
        const before = await f.point(tenantId)
        const rowId = randomUUID()
        const created = source.insert(rowId, f.organizationId, tenantId)

        // INSERT. One append, the pointer cleared, the committed revision on
        // the row untouched: an appending source never writes the authority.
        await f.writer.query(created.sql, created.values)
        let now = await f.state(f.observer, tenantId)
        assert.equal(now.pending_invalidations, '1', `${source.table}: insert must append once`)
        assert.equal(now.source_revision, String(BigInt(before.source_revision) + 1n))
        assert.equal(now.committed_source_revision, before.committed_source_revision,
          `${source.table}: the authority row must not be written by a source statement`)
        assert.equal(now.current_snapshot_id, null, `${source.table}: the pointer is cleared`)
        assert.equal(now.current_observation_sequence, '0')
        assert.deepEqual(await f.appends(f.observer, tenantId),
          [{ source_table: source.table, count: '1' }])

        // An IRRELEVANT column change appends nothing. This is the whole point
        // of the registered set: a high-churn column that the tenant read never
        // selects cannot clear a current pointer.
        const pointed = await f.point(tenantId)
        const affected = await f.writer.query(source.irrelevant, [rowId, 'haw70-irrelevant'])
        assert.equal(affected.rowCount, 1, `${source.table}: the irrelevant write must hit the row`)
        now = await f.state(f.observer, tenantId)
        assert.equal(now.pending_invalidations, '0',
          `${source.table}: an unselected column is not a saved-health change`)
        assert.equal(now.current_snapshot_id, pointed.current_snapshot_id,
          `${source.table}: the pointer survives an unselected-column write`)

        // A RELEVANT column change appends once.
        assert.equal((await f.writer.query(source.relevant, [rowId])).rowCount, 1)
        now = await f.state(f.observer, tenantId)
        assert.equal(now.pending_invalidations, '1', `${source.table}: a selected column appends`)
        assert.equal(now.current_snapshot_id, null)

        // DELETE appends once.
        await f.point(tenantId)
        assert.equal((await f.writer.query(
          `DELETE FROM ${source.table} WHERE id = $1`, [rowId])).rowCount, 1)
        now = await f.state(f.observer, tenantId)
        assert.equal(now.pending_invalidations, '1', `${source.table}: delete must append once`)
        assert.equal(now.current_snapshot_id, null)
      })
    }
  })

test('HAW-70 the tenant row update appends for a selected column and refuses a scope move',
  { skip: !RUN, timeout: 60_000 }, async context => {
    const f = await inputWriterFixture(context)
    const [tenantId, otherTenantId] = f.tenants
    const before = await f.point(tenantId)

    // `updated_at` is not selected by the tenant read.
    assert.equal((await f.writer.query(
      'UPDATE customer_tenants SET updated_at = now() WHERE id = $1', [tenantId])).rowCount, 1)
    assert.equal((await f.state(f.observer, tenantId)).pending_invalidations, '0')
    assert.equal((await f.state(f.observer, tenantId)).current_snapshot_id,
      before.current_snapshot_id)

    assert.equal((await f.writer.query(
      `UPDATE customer_tenants SET status = 'ACTIVE' WHERE id = $1`, [tenantId])).rowCount, 1)
    const invalidated = await f.state(f.observer, tenantId)
    assert.equal(invalidated.pending_invalidations, '1')
    assert.equal(invalidated.current_snapshot_id, null)
    assert.equal(invalidated.committed_source_revision, before.committed_source_revision)

    // One statement over BOTH tenants appends once per tenant, not once per row
    // and not once for the statement.
    await f.point(tenantId)
    await f.point(otherTenantId)
    assert.equal((await f.writer.query(
      `UPDATE customer_tenants SET display_name = 'HAW-70 bulk' WHERE organization_id = $1`,
      [f.organizationId])).rowCount, 2)
    for (const scope of f.tenants) {
      assert.equal((await f.state(f.observer, scope)).pending_invalidations, '1',
        'a bulk statement coalesces to one append per affected scope')
    }

    // A scope or identity change is REFUSED. The authority is keyed on the
    // scope and has no tenant foreign key, so a move would leave its
    // incarnation and pointer behind under the old scope, where a later move
    // into that scope would inherit them.
    //
    // The probes run on a tenant with NO history row, because that is exactly
    // the gap this refusal closes. A tenant that already has history is refused
    // one layer earlier, by the snapshot foreign key's ON UPDATE RESTRICT,
    // which fires as an internal AFTER ROW trigger before any statement-level
    // trigger; both layers are asserted, in the order they apply.
    const freshTenantId = randomUUID()
    const otherOrganizationId = randomUUID()
    await f.writer.query('BEGIN')
    try {
      await f.writer.query(`INSERT INTO organizations (id, name, slug, updated_at)
        VALUES ($1, 'HAW-70 move destination', $2, now())`,
      [otherOrganizationId, `haw70-move-${otherOrganizationId}`])
      await f.writer.query(`INSERT INTO customer_tenants
        (id, organization_id, microsoft_tenant_id, updated_at) VALUES ($1, $2, $3, now())`,
      [freshTenantId, f.organizationId, randomUUID()])
      assert.equal((await f.writer.query(`SELECT 1 FROM tenant_health_snapshots
        WHERE customer_tenant_id = $1`, [freshTenantId])).rowCount, 0,
      'the move probes must exercise the no-history case')
      for (const statement of [
        { sql: 'UPDATE customer_tenants SET organization_id = $2 WHERE id = $1',
          values: [freshTenantId, otherOrganizationId] },
        { sql: 'UPDATE customer_tenants SET id = $2 WHERE id = $1',
          values: [freshTenantId, randomUUID()] },
      ]) {
        await f.writer.query('SAVEPOINT move_probe')
        await assert.rejects(f.writer.query(statement.sql, statement.values), (error: unknown) => {
          assert.ok(sqlState('55000')(error) && error instanceof Error)
          assert.equal(error.message, 'TENANT_HEALTH_TENANT_SCOPE_MOVE_REFUSED')
          return true
        })
        await f.writer.query('ROLLBACK TO SAVEPOINT move_probe')
      }
      // The tenant that HAS history is refused by the foreign key first. This
      // is the pre-existing layer, recorded here so the two are not confused.
      await f.writer.query('SAVEPOINT history_probe')
      await assert.rejects(f.writer.query(
        'UPDATE customer_tenants SET organization_id = $2 WHERE id = $1',
        [tenantId, otherOrganizationId]), sqlState('23503'))
      await f.writer.query('ROLLBACK TO SAVEPOINT history_probe')
    } finally { await f.writer.query('ROLLBACK') }
    // Nothing of the refused work committed.
    assert.equal((await f.observer.query(
      'SELECT 1 FROM organizations WHERE id = $1', [otherOrganizationId])).rowCount, 0)
    assert.equal((await f.observer.query(
      'SELECT 1 FROM customer_tenants WHERE id = $1', [freshTenantId])).rowCount, 0)
    assert.equal((await f.observer.query(
      'SELECT organization_id::text AS organization_id FROM customer_tenants WHERE id = $1',
      [tenantId])).rows[0].organization_id, f.organizationId)
  })

test('HAW-70 a missing or dead authority records nothing and never becomes trusted',
  { skip: !RUN, timeout: 60_000 }, async context => {
    const f = await inputWriterFixture(context)
    const tenantId = f.tenants[0]
    await f.point(tenantId)

    // DEAD. Liveness lives on the row and is never folded, so an append for a
    // tombstoned scope would be a record no reader could act on.
    await f.observer.query(`UPDATE tenant_health_source_authorities
      SET live = false, current_snapshot_id = NULL, current_observation_sequence = 0
      WHERE organization_id = $1 AND customer_tenant_id = $2`, [f.organizationId, tenantId])
    const dead = await f.state(f.observer, tenantId)
    assert.equal(dead.live, false)
    const license = randomUUID()
    await f.writer.query(`INSERT INTO tenant_licenses (id, organization_id, customer_tenant_id,
        microsoft_sku_id, sku_part_number, updated_at)
      VALUES ($1, $2, $3, $4, 'HAW70_DEAD', now())`, [license, f.organizationId, tenantId, randomUUID()])
    assert.equal((await f.state(f.observer, tenantId)).pending_invalidations, '0',
      'a dead authority records nothing')

    // MISSING. The source write still succeeds; there is simply no authority to
    // invalidate, and the scope stays untrusted.
    await f.observer.query(`DELETE FROM tenant_health_source_authorities
      WHERE organization_id = $1 AND customer_tenant_id = $2`, [f.organizationId, tenantId])
    assert.equal((await f.observer.query(`SELECT 1 FROM tenant_health_source_authority_state
      WHERE organization_id = $1 AND customer_tenant_id = $2`, [f.organizationId, tenantId])).rowCount, 0)
    assert.equal((await f.writer.query(
      `UPDATE tenant_licenses SET service_plans = '[]'::jsonb WHERE id = $1`, [license])).rowCount, 1)
    assert.equal((await f.observer.query(`SELECT 1 FROM tenant_health_source_invalidations
      WHERE organization_id = $1 AND customer_tenant_id = $2`, [f.organizationId, tenantId])).rowCount, 0,
    'a missing authority records nothing')
  })

test('HAW-70 tenant deletion and re-creation discard the scope pending appends',
  { skip: !RUN, timeout: 60_000 }, async context => {
    const f = await inputWriterFixture(context)
    const tenantId = f.tenants[0]
    await f.point(tenantId)
    const license = randomUUID()
    await f.writer.query(`INSERT INTO tenant_licenses (id, organization_id, customer_tenant_id,
        microsoft_sku_id, sku_part_number, updated_at)
      VALUES ($1, $2, $3, $4, 'HAW70_LIFECYCLE', now())`, [license, f.organizationId, tenantId, randomUUID()])
    const pending = await f.state(f.observer, tenantId)
    assert.equal(pending.pending_invalidations, '1')

    await f.writer.query('DELETE FROM customer_tenants WHERE id = $1', [tenantId])
    const tombstoned = await f.state(f.observer, tenantId)
    assert.equal(tombstoned.live, false, 'the authority survives the tenant as a tombstone')
    assert.equal(tombstoned.pending_invalidations, '0',
      'appends for a dead scope would keep advancing a revision no reader can use')
    assert.equal(tombstoned.current_snapshot_id, null)
    // The row's OWN revision advanced, which is the tombstone's whole record.
    assert.equal(BigInt(tombstoned.committed_source_revision)
      > BigInt(pending.committed_source_revision), true)

    // Re-creating under the SAME identifier starts a fresh incarnation and must
    // not inherit the previous incarnation's pending appends.
    await f.writer.query(`INSERT INTO customer_tenants (id, organization_id, microsoft_tenant_id, updated_at)
      VALUES ($1, $2, $3, now())`, [tenantId, f.organizationId, randomUUID()])
    const reborn = await f.state(f.observer, tenantId)
    assert.equal(reborn.live, true)
    assert.notEqual(reborn.incarnation, tombstoned.incarnation)
    assert.equal(reborn.pending_invalidations, '0')
    assert.equal(reborn.current_snapshot_id, null)
  })

test('HAW-70 an appending source takes no authority lock, and the row-updating placement deadlocks',
  { skip: !RUN, timeout: 120_000 }, async context => {
    const f = await inputWriterFixture(context)
    const tenantId = f.tenants[0]
    const competitor = new pg.Client({ connectionString: URL!, statement_timeout: 25_000 })
    await competitor.connect()
    const competitorPid = Number((await competitor.query<{ pid: string }>(
      'SELECT pg_backend_pid() AS pid')).rows[0].pid)
    try {
      const rows = [randomUUID(), randomUUID()]
      for (const id of rows) {
        await f.writer.query(`INSERT INTO tenant_licenses (id, organization_id, customer_tenant_id,
            microsoft_sku_id, sku_part_number, service_plans, updated_at)
          VALUES ($1, $2, $3, $4, 'HAW70_NO_LOCK', '[{"witness":"baseline"}]'::jsonb, now())`,
        [id, f.organizationId, tenantId, randomUUID()])
      }
      const begin = async (client: pg.Client) => {
        await client.query('BEGIN')
        await client.query("SET LOCAL statement_timeout = '25s'")
        await client.query("SET LOCAL lock_timeout = '20s'")
        const detector = (await client.query<{ milliseconds: number }>(
          "SELECT (EXTRACT(epoch FROM current_setting('deadlock_timeout')::interval) * 1000)::float8 AS milliseconds"
        )).rows[0].milliseconds
        assert.ok(detector > 0 && detector <= 5_000, 'deadlock detection must precede fixture timeouts')
      }
      const update = (client: pg.Client, id: string, marker: string) => client.query(
        `UPDATE tenant_licenses SET service_plans = $1::jsonb WHERE id = $2`,
        [JSON.stringify([{ witness: marker }]), id])
      const blockedBy = async (blocked: number, blocker: number) => {
        for (let attempt = 0; attempt < 200; attempt += 1) {
          const pids = (await f.observer.query<{ blocking: number[] }>(
            'SELECT pg_blocking_pids($1) AS blocking', [blocked])).rows[0].blocking
          if (pids.includes(blocker)) return
          await new Promise(resolve => setTimeout(resolve, 50))
        }
        assert.fail(`${blocked} never blocked on ${blocker}`)
      }

      // THE POSITIVE CASE, interleaved exactly as the modeled row-updating
      // placement is: A takes row 0, B takes row 1, then A reaches for row 1.
      const before = await f.point(tenantId)
      await begin(f.writer)
      await begin(competitor)
      assert.equal((await update(f.writer, rows[0], 'a-first')).rowCount, 1)
      assert.equal((await update(competitor, rows[1], 'b-first')).rowCount, 1)
      const contended = update(f.writer, rows[1], 'a-second')
      // Ordinary row contention, in ONE direction: B holds a row A wants, and B
      // wants nothing A holds, because neither took the authority.
      await blockedBy(f.writerPid, competitorPid)
      assert.deepEqual((await f.observer.query<{ blocking: number[] }>(
        'SELECT pg_blocking_pids($1) AS blocking', [competitorPid])).rows[0].blocking, [],
      'the appending competitor waits for nothing')
      await competitor.query('COMMIT')
      assert.equal((await contended).rowCount, 1, 'no deadlock victim')
      await f.writer.query('COMMIT')

      const settled = await f.state(f.observer, tenantId)
      // Three invalidating statements committed, so three appends.
      assert.equal(settled.pending_invalidations, '3')
      assert.equal(settled.source_revision, String(BigInt(before.source_revision) + 3n))
      assert.equal(settled.committed_source_revision, before.committed_source_revision)
      assert.equal(settled.current_snapshot_id, null)

      // THE NEGATIVE CONTROL. The same interleaving, with the row-updating
      // placement substituted for the append. If this did not deadlock, the
      // positive case above would prove nothing: it would mean the interleaving
      // never contended in the first place.
      const invalidateRow = (client: pg.Client) => client.query(
        `UPDATE tenant_health_source_authorities
            SET source_revision = source_revision + 1, current_snapshot_id = NULL,
                current_observation_sequence = 0
          WHERE organization_id = $1 AND customer_tenant_id = $2 AND live`,
        [f.organizationId, tenantId])
      const capture = async (pending: Promise<pg.QueryResult>) => {
        try { return { error: undefined, result: await pending } }
        catch (error) { return { error, result: undefined } }
      }
      const reference = await f.state(f.observer, tenantId)
      await begin(f.writer)
      await begin(competitor)
      assert.equal((await update(f.writer, rows[0], 'control-a')).rowCount, 1)
      assert.equal((await invalidateRow(f.writer)).rowCount, 1)
      assert.equal((await update(competitor, rows[1], 'control-b')).rowCount, 1)
      const pendingCompetitor = capture(invalidateRow(competitor))
      await blockedBy(competitorPid, f.writerPid)
      const pendingWriter = capture(update(f.writer, rows[1], 'control-a-second'))
      const outcomes = await Promise.all([pendingWriter, pendingCompetitor])
      const failed = outcomes.filter(outcome => outcome.error !== undefined)
      assert.equal(failed.length, 1, 'exactly one cycle participant must be a deadlock victim')
      assert.ok(sqlState('40P01')(failed[0].error),
        'a lock or statement timeout is not deadlock evidence')
      // Never commit the survivor: the control is rollback-only.
      await Promise.all([f.writer.query('ROLLBACK'), competitor.query('ROLLBACK')])
      assert.deepEqual(await f.state(f.observer, tenantId), reference,
        'the control leaves no committed change, including from the survivor')
    } finally {
      await competitor.query('ROLLBACK').catch(() => undefined)
      await competitor.end()
    }
  })

test('HAW-70 truncation of an added source or of the log is refused in every replication mode',
  { skip: !RUN, timeout: 120_000 }, async context => {
    const f = await inputWriterFixture(context)
    const tenantId = f.tenants[0]
    await f.point(tenantId)
    const license = randomUUID()
    await f.writer.query(`INSERT INTO tenant_licenses (id, organization_id, customer_tenant_id,
        microsoft_sku_id, sku_part_number, updated_at)
      VALUES ($1, $2, $3, $4, 'HAW70_TRUNCATE', now())`, [license, f.organizationId, tenantId, randomUUID()])
    const before = await f.state(f.observer, tenantId)
    assert.equal(before.pending_invalidations, '1')

    const guarded = ['tenant_connections', 'tenant_licenses', 'tenant_collection_field_states',
      'm365_activity_subscriptions', 'tenant_health_source_invalidations'] as const
    const guards = (await f.observer.query<{ relname: string; tgenabled: string; tgtype: number }>(
      `SELECT c.relname, t.tgenabled, t.tgtype::int FROM pg_trigger t
         JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = ANY($1::text[])
          AND t.tgname = 'tenant_health_refuse_truncate' ORDER BY c.relname`, [guarded])).rows
    assert.deepEqual(guards.map(row => row.relname), [...guarded].sort())
    for (const guard of guards) {
      // 'A' is ENABLE ALWAYS; 34 is BEFORE STATEMENT TRUNCATE.
      assert.equal(guard.tgenabled, 'A', `${guard.relname}: refusal must survive replica mode`)
      assert.equal(guard.tgtype, 34, `${guard.relname}: BEFORE STATEMENT TRUNCATE`)
    }

    for (const mode of ['origin', 'local', 'replica'] as const) {
      for (const table of guarded) {
        await f.writer.query('BEGIN')
        try {
          await f.writer.query("SET LOCAL lock_timeout = '2s'")
          await f.writer.query(`SET LOCAL session_replication_role = '${mode}'`)
          await assert.rejects(f.writer.query(`TRUNCATE public.${table}`), (error: unknown) => {
            assert.ok(sqlState('55000')(error) && error instanceof Error)
            assert.equal(error.message, 'TENANT_HEALTH_TRUNCATE_REQUIRES_VERSIONED_DELETE')
            assert.ok('table' in error && error.table === table)
            return true
          })
        } finally { await f.writer.query('ROLLBACK') }
      }
    }
    // Nothing was lost by any refused attempt: truncating the log would have
    // silently restored a stale pointer for every pending scope at once.
    assert.deepEqual(await f.state(f.observer, tenantId), before)
    assert.equal((await f.observer.query('SELECT 1 FROM tenant_licenses WHERE id = $1',
      [license])).rowCount, 1)
  })

test('HAW-70 concurrent same-scope appends cannot pass the overflow headroom together',
  { skip: !RUN, timeout: 120_000 }, async context => {
    const f = await inputWriterFixture(context)
    const tenantId = f.tenants[0]
    const competitor = new pg.Client({ connectionString: URL!, statement_timeout: 20_000 })
    await competitor.connect()
    try {
      const reserve = BigInt((await f.observer.query<{ reserve: string }>(
        'SELECT public.tenant_health_fold_headroom_reserve()::text AS reserve')).rows[0].reserve)
      // Read from the installed function rather than transcribing it, so the
      // witness and the guard cannot disagree.
      assert.ok(reserve > 1n)
      const MAX = 9223372036854775807n

      const license = async (client: pg.Client) => client.query(
        `INSERT INTO tenant_licenses (id, organization_id, customer_tenant_id,
            microsoft_sku_id, sku_part_number, service_plans, updated_at)
          VALUES (gen_random_uuid(), $1, $2, gen_random_uuid(), 'HAW70_HEADROOM',
                  '[{"witness":"headroom"}]'::jsonb, now())`,
        [f.organizationId, tenantId])
      const setRevision = (value: bigint) => f.observer.query(
        `UPDATE tenant_health_source_authorities SET source_revision = $3::bigint
          WHERE organization_id = $1 AND customer_tenant_id = $2`,
        [f.organizationId, tenantId, value.toString()])
      const overflow = (error: unknown): boolean => {
        assert.ok(sqlState('22003')(error) && error instanceof Error)
        assert.equal(error.message, 'TENANT_HEALTH_SOURCE_REVISION_OVERFLOW')
        return true
      }

      // ---- THE RACE, with the reserve in place ---------------------------
      //
      // At MAX-1 the previous guard counted only the appends each transaction
      // could SEE: the other's was uncommitted and invisible, so both found
      // exactly one unit of room, both passed, and the effective revision
      // overflowed afterwards. Sequential witnesses cannot observe that.
      //
      // Both transactions must now be refused, and refused INDEPENDENTLY --
      // neither waits for the other, because the guard takes no per-scope lock
      // and therefore cannot reintroduce the authority/source lock inversion.
      await setRevision(MAX - 1n)
      await f.writer.query('BEGIN')
      await competitor.query('BEGIN')
      const both = await Promise.all([
        f.writer.query('SELECT 1').then(() => license(f.writer)).catch(error => ({ error })),
        competitor.query('SELECT 1').then(() => license(competitor)).catch(error => ({ error })),
      ])
      for (const outcome of both) {
        assert.ok('error' in outcome, 'both concurrent appends must be refused at MAX-1')
        assert.ok(overflow((outcome as { error: unknown }).error))
      }
      await Promise.all([f.writer.query('ROLLBACK'), competitor.query('ROLLBACK')])

      // ---- THE RESERVE BOUNDARY, exactly -----------------------------------
      // At MAX minus the reserve, any append is refused: the guard leaves the
      // reserve unspent, which is what absorbs an under-count by the invisible
      // append race.
      await setRevision(MAX - reserve)
      await assert.rejects(license(f.writer), overflow)
      // EXACTLY one unit further down, a single append is admitted, so the
      // refusal is a boundary rather than a blanket refusal. The guard refuses
      // when R > MAX - reserve - visible, and the append itself is visible to
      // its own statement, so MAX - reserve - 1 is the largest admitted value.
      // (This read MAX - reserve - 2 under a comment saying "one unit", which
      // left the exact boundary unwitnessed.)
      await setRevision(MAX - reserve - 1n)
      assert.equal((await license(f.writer)).rowCount, 1)
      assert.equal((await f.state(f.observer, tenantId)).pending_invalidations, '1')

      // ---- AND THE ORDINARY CASE IS UNAFFECTED -----------------------------
      await setRevision(1n)
      await f.observer.query(`DELETE FROM tenant_health_source_invalidations
        WHERE organization_id = $1 AND customer_tenant_id = $2`, [f.organizationId, tenantId])
      await f.writer.query('BEGIN')
      await competitor.query('BEGIN')
      assert.equal((await license(f.writer)).rowCount, 1)
      assert.equal((await license(competitor)).rowCount, 1)
      await Promise.all([f.writer.query('COMMIT'), competitor.query('COMMIT')])
      assert.equal((await f.state(f.observer, tenantId)).pending_invalidations, '2',
        'two concurrent appends at a normal revision both commit')
    } finally {
      await competitor.query('ROLLBACK').catch(() => undefined)
      await competitor.end()
    }
  })

/* ===================== THE AGGREGATE HEADROOM FLOOR =======================
 *
 * `20261203120000_tenant_health_fold_headroom_floor`. Every unit of revision
 * growth consumes one value v from the append log's id sequence and is admitted
 * only while v - headroom_id_floor <= MAX - headroom_revision_floor (and
 * v > headroom_id_floor). Because values never repeat, committed R + P cannot
 * pass MAX however the units are spread across transactions, statements and
 * savepoints. The 2^20 reserve check is kept alongside it.
 *
 * Several witnesses below seed floors that no protocol path would produce
 * (a low committed revision under a nearly exhausted window). That isolates
 * the FLOOR term: with the revision low, the reserve check cannot be the
 * refusing term, so a refusal can only come from the floor.
 */
const HEADROOM_MAX = 9223372036854775807n
const SEQUENCE = 'public.tenant_health_source_invalidations_id_seq'

function headroomTools(f: Awaited<ReturnType<typeof inputWriterFixture>>) {
  /** Consume and return one value, so the window starts at the sequence's present position. */
  const sequenceNow = async () => BigInt((await f.observer.query<{ v: string }>(
    `SELECT nextval('${SEQUENCE}'::regclass)::text AS v`)).rows[0].v)
  /** Exactly `units` values above the current position are admissible. */
  const setWindow = async (tenantId: string, units: bigint, revision?: bigint) => {
    const base = await sequenceNow()
    const updated = await f.observer.query(`UPDATE tenant_health_source_authorities
         SET headroom_revision_floor = $3::bigint, headroom_id_floor = $4::bigint,
             source_revision = COALESCE($5::bigint, source_revision)
       WHERE organization_id = $1 AND customer_tenant_id = $2`,
    [f.organizationId, tenantId, (HEADROOM_MAX - units).toString(), base.toString(),
      revision === undefined ? null : revision.toString()])
    assert.equal(updated.rowCount, 1)
    return base
  }
  const floors = async (tenantId: string) => (await f.observer.query<{
    revision_floor: string; id_floor: string; source_revision: string; live: boolean;
  }>(`SELECT headroom_revision_floor::text AS revision_floor, headroom_id_floor::text AS id_floor,
        source_revision::text, live
      FROM tenant_health_source_authorities WHERE organization_id = $1 AND customer_tenant_id = $2`,
  [f.organizationId, tenantId])).rows[0]
  const license = (client: pg.Client, tenantId: string) => client.query(
    `INSERT INTO tenant_licenses (id, organization_id, customer_tenant_id,
        microsoft_sku_id, sku_part_number, service_plans, updated_at)
      VALUES (gen_random_uuid(), $1, $2, gen_random_uuid(), 'HAW70_FLOOR',
              '[{"witness":"floor"}]'::jsonb, now())`, [f.organizationId, tenantId])
  const pendingIds = async (tenantId: string) => (await f.observer.query<{ id: string }>(
    `SELECT id::text FROM tenant_health_source_invalidations
      WHERE organization_id = $1 AND customer_tenant_id = $2 ORDER BY id`,
    [f.organizationId, tenantId])).rows.map(row => BigInt(row.id))
  const clearPending = (tenantId: string) => f.observer.query(
    `DELETE FROM tenant_health_source_invalidations
      WHERE organization_id = $1 AND customer_tenant_id = $2`, [f.organizationId, tenantId])
  const overflow = (error: unknown): boolean => {
    assert.ok(sqlState('22003')(error) && error instanceof Error, String(error))
    assert.equal(error.message, 'TENANT_HEALTH_SOURCE_REVISION_OVERFLOW')
    return true
  }
  /**
   * Re-anchor every scope of the fixture organization consistently, exactly
   * as the migration's backfill does. The fixture's own cleanup deletes the
   * organization, which cascades to its tenants. Each tombstone and each
   * cascaded source append is charged, so a window a witness left exhausted
   * would refuse the cleanup itself.
   */
  const relax = () => f.observer.query(`UPDATE tenant_health_source_authorities AS authority
       SET headroom_revision_floor = authority.source_revision
             + (SELECT count(*) FROM tenant_health_source_invalidations AS pending
                 WHERE pending.organization_id = authority.organization_id
                   AND pending.customer_tenant_id = authority.customer_tenant_id),
           headroom_id_floor = nextval('${SEQUENCE}'::regclass)
     WHERE authority.organization_id = $1`, [f.organizationId])
  return { sequenceNow, setWindow, floors, license, pendingIds, clearPending, overflow, relax }
}

test('HAW-70 the headroom floor refuses the two-transaction aggregate the reserve alone admitted',
  { skip: !RUN, timeout: 300_000 }, async context => {
    // THE SMALLEST COUNTEREXAMPLE TO 20261130190400, executed at full scale.
    // R = MAX - reserve - (reserve + 1), consistent floors, nothing pending.
    // T1 and T2 each append reserve + 1 units to the same scope while the
    // other is open. Each reserve check sees only its own transaction's rows,
    // so each finds R <= MAX - reserve - (reserve + 1) and admits. Under the
    // old guard both commit and the effective revision is MAX + 1.
    //
    // A bulk INSERT into the log stands in for reserve + 1 single-scope source
    // statements. The guard is an AFTER STATEMENT trigger over the transition
    // table, and it cannot tell one statement of N rows from N statements of
    // one row: both are N appended rows for one scope, visible to the guard
    // in the same way. A million statements would only make the run slower.
    const f = await inputWriterFixture(context)
    const h = headroomTools(f)
    const tenantId = f.tenants[0]
    const t1 = new pg.Client({ connectionString: URL!, statement_timeout: 120_000 })
    const t2 = new pg.Client({ connectionString: URL!, statement_timeout: 120_000 })
    await Promise.all([t1.connect(), t2.connect()])
    const reserve = BigInt((await f.observer.query<{ reserve: string }>(
      'SELECT public.tenant_health_fold_headroom_reserve()::text AS reserve')).rows[0].reserve)
    const perTransaction = reserve + 1n
    const start = HEADROOM_MAX - reserve - perTransaction
    const bulk = (client: pg.Client) => client.query(
      `INSERT INTO tenant_health_source_invalidations (organization_id, customer_tenant_id, source_table)
       SELECT $1, $2, 'haw70_headroom_aggregate' FROM generate_series(1::bigint, $3::bigint)`,
      [f.organizationId, tenantId, perTransaction.toString()])
    const effective = async () => (await f.observer.query<{ source_revision: string; pending: string }>(
      `SELECT source_revision::text, pending_invalidations::text AS pending
         FROM tenant_health_source_authority_state
        WHERE organization_id = $1 AND customer_tenant_id = $2`, [f.organizationId, tenantId])).rows[0]
    const guardIdentity = async () => (await f.observer.query<{ digest: string; settings: string[] }>(
      `SELECT md5(p.prosrc) AS digest,
              ARRAY(SELECT setting FROM unnest(p.proconfig) AS setting ORDER BY setting) AS settings
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.proname = 'tenant_health_assert_fold_headroom'
          AND p.pronargs = 0`)).rows
    try {
      // The EXACT id-order assertions below (first admitted value = anchor + 1,
      // last = anchor + N) rely on the disposable default CACHE 1 and on this
      // serial suite being the sequence's only consumer. The safety claim does
      // not: it needs only values that never repeat. So the precondition is
      // asserted here, where a different cache would otherwise read as a
      // floor defect.
      assert.equal((await f.observer.query<{ seqcache: string }>(
        `SELECT seqcache::text FROM pg_sequence WHERE seqrelid = '${SEQUENCE}'::regclass`)).rows[0].seqcache,
      '1', 'the exact-order assertions assume CACHE 1; the bound does not')
      // ---- THE FLOOR: T1 admitted, T2 refused, T1's units commit ----------
      await h.clearPending(tenantId)
      const base = await h.setWindow(tenantId, HEADROOM_MAX - start, start)
      await t1.query('BEGIN')
      await t2.query('BEGIN')
      assert.equal((await bulk(t1)).rowCount, Number(perTransaction), 'T1 fits the window')
      // T1 is still OPEN here. T2's reserve check cannot see T1's rows.
      await assert.rejects(bulk(t2), h.overflow,
        'T2 exceeds the aggregate window by one unit and must be refused')
      await t2.query('ROLLBACK')
      await t1.query('COMMIT')
      const admitted = await effective()
      assert.equal(admitted.pending, perTransaction.toString())
      assert.equal(admitted.source_revision, (start + perTransaction).toString())
      assert.ok(start + perTransaction <= HEADROOM_MAX)
      const span = (await f.observer.query<{ low: string; high: string; count: string }>(
        `SELECT min(id)::text AS low, max(id)::text AS high, count(*)::text AS count
           FROM tenant_health_source_invalidations
          WHERE organization_id = $1 AND customer_tenant_id = $2`, [f.organizationId, tenantId])).rows[0]
      assert.equal(span.low, (base + 1n).toString(), 'the first admitted value is the first above the anchor')
      assert.equal(span.high, (base + perTransaction).toString())
      assert.equal(span.count, perTransaction.toString())
      context.diagnostic(`floor witness: reserve=${reserve} start=MAX-${HEADROOM_MAX - start} `
        + `admitted=${perTransaction} refused=${perTransaction} effective=MAX-${HEADROOM_MAX - start - perTransaction}`)

      // ---- THE MUTATION CONTROL: the committed 20261130190400 body ---------
      // Executed from the migration's own bytes, not a transcription, and
      // restored from the installed definition held in memory.
      const before = await guardIdentity()
      assert.equal(before.length, 1)
      const installed = (await f.observer.query<{ definition: string }>(
        `SELECT pg_get_functiondef('public.tenant_health_assert_fold_headroom()'::regprocedure)
           AS definition`)).rows[0].definition
      const reserveMigration = readFileSync(fileURLToPath(new globalThis.URL(
        '../../prisma/migrations/20261130190400_tenant_health_fold_headroom_reserve/migration.sql',
        import.meta.url)), 'utf8')
      const from = reserveMigration.indexOf('CREATE OR REPLACE FUNCTION public.tenant_health_assert_fold_headroom()')
      const to = reserveMigration.indexOf('\n$$;', from)
      assert.ok(from >= 0 && to > from)
      const reserveOnly = reserveMigration.slice(from, to + '\n$$;'.length)
      assert.doesNotMatch(reserveOnly, /headroom_id_floor/, 'the control must be the reserve-only body')
      await h.clearPending(tenantId)
      await h.setWindow(tenantId, HEADROOM_MAX - start, start)
      try {
        await f.observer.query(reserveOnly)
        await t1.query('BEGIN')
        await t2.query('BEGIN')
        assert.equal((await bulk(t1)).rowCount, Number(perTransaction))
        assert.equal((await bulk(t2)).rowCount, Number(perTransaction),
          'the reserve-only guard admits T2, which is the defect')
        await t1.query('COMMIT')
        await t2.query('COMMIT')
        // Both committed: the effective revision is MAX + 1, so the folded
        // view overflows at READ time, which is the failure the source-side
        // guard exists to prevent.
        await assert.rejects(effective(), sqlState('22003'))
      } finally {
        await t1.query('ROLLBACK').catch(() => undefined)
        await t2.query('ROLLBACK').catch(() => undefined)
        await h.clearPending(tenantId)
        await f.observer.query(installed)
      }
      assert.deepEqual(await guardIdentity(), before, 'the installed guard is restored byte for byte')
      assert.equal((await effective()).pending, '0')
    } finally {
      await t1.query('ROLLBACK').catch(() => undefined)
      await t2.query('ROLLBACK').catch(() => undefined)
      await Promise.all([t1.end(), t2.end()])
      await h.clearPending(tenantId)
      await h.relax()
    }
  })

test('HAW-70 concurrent multi-statement appends with savepoints spend one shared window',
  { skip: !RUN, timeout: 120_000 }, async context => {
    // REAL source statements (licence inserts fire the installed appender),
    // alternating between two open transactions, each in its own savepoint.
    // The window holds six values. The first six attempts are admitted IN
    // GLOBAL ORDER whichever transaction makes them. One admitted append is
    // then rolled back to its savepoint, and its value stays spent, which is
    // the conservative direction. Every later attempt is refused.
    const f = await inputWriterFixture(context)
    const h = headroomTools(f)
    const tenantId = f.tenants[0]
    const competitor = new pg.Client({ connectionString: URL!, statement_timeout: 20_000 })
    await competitor.connect()
    try {
      await h.clearPending(tenantId)
      const committedBefore = (await h.floors(tenantId)).source_revision
      const base = await h.setWindow(tenantId, 6n)
      await f.writer.query('BEGIN')
      await competitor.query('BEGIN')
      const outcomes: string[] = []
      for (let attempt = 0; attempt < 10; attempt++) {
        const client = attempt % 2 === 0 ? f.writer : competitor
        await client.query('SAVEPOINT haw70_floor')
        try {
          assert.equal((await h.license(client, tenantId)).rowCount, 1)
          if (attempt === 2) {
            await client.query('ROLLBACK TO SAVEPOINT haw70_floor')
            outcomes.push('admitted-then-rolled-back')
          } else {
            await client.query('RELEASE SAVEPOINT haw70_floor')
            outcomes.push('admitted')
          }
        } catch (error) {
          assert.ok(h.overflow(error))
          await client.query('ROLLBACK TO SAVEPOINT haw70_floor')
          outcomes.push('refused')
        }
      }
      assert.deepEqual(outcomes, ['admitted', 'admitted', 'admitted-then-rolled-back',
        'admitted', 'admitted', 'admitted', 'refused', 'refused', 'refused', 'refused'])
      await Promise.all([f.writer.query('COMMIT'), competitor.query('COMMIT')])
      const ids = await h.pendingIds(tenantId)
      assert.equal(ids.length, 5, 'five committed; the rolled-back unit is spent, not returned')
      for (const id of ids) assert.ok(id > base && id <= base + 6n, `id ${id} lies in the window`)
      assert.equal((await h.floors(tenantId)).source_revision, committedBefore,
        'appends never touch the authority row')
      context.diagnostic(`savepoint witness: base=${base} ids=${ids.map(id => id - base).join(',')}`)
    } finally {
      await f.writer.query('ROLLBACK').catch(() => undefined)
      await competitor.query('ROLLBACK').catch(() => undefined)
      await competitor.end()
      await h.relax()
    }
  })

test('HAW-70 a bulk multi-scope statement is refused atomically when one scope has no room',
  { skip: !RUN, timeout: 60_000 }, async context => {
    // One statement appends one row for EACH affected scope. If any one of
    // them falls outside its window the whole statement fails, so the other
    // scope gets neither its source row nor its append.
    const f = await inputWriterFixture(context)
    const h = headroomTools(f)
    const [full, roomy] = f.tenants
    try {
    await h.clearPending(full)
    await h.clearPending(roomy)
    await h.setWindow(full, 0n)
    const licences = async () => (await f.observer.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM tenant_licenses WHERE organization_id = $1`,
      [f.organizationId])).rows[0].count
    const before = await licences()
    await assert.rejects(f.writer.query(
      `INSERT INTO tenant_licenses (id, organization_id, customer_tenant_id,
          microsoft_sku_id, sku_part_number, service_plans, updated_at)
        VALUES (gen_random_uuid(), $1, $2, gen_random_uuid(), 'HAW70_FLOOR_BULK', '[]'::jsonb, now()),
               (gen_random_uuid(), $1, $3, gen_random_uuid(), 'HAW70_FLOOR_BULK', '[]'::jsonb, now())`,
      [f.organizationId, full, roomy]), h.overflow)
    assert.equal(await licences(), before, 'neither source row committed')
    assert.deepEqual(await h.pendingIds(roomy), [], 'the scope with room got no append either')
    assert.deepEqual(await h.pendingIds(full), [])
    // The same statement for the roomy scope alone is admitted, so the
    // refusal belonged to the full scope.
    assert.equal((await h.license(f.writer, roomy)).rowCount, 1)
    assert.equal((await h.pendingIds(roomy)).length, 1)
    } finally { await h.relax() }
  })

test('HAW-70 tenant deletion and identifier reuse each charge one unit and refuse at the boundary',
  { skip: !RUN, timeout: 120_000 }, async context => {
    // A FRESH tenant with no child rows, so the only revision growth on its
    // deletion is the tombstone's own +1, not a cascaded source append.
    const f = await inputWriterFixture(context)
    const h = headroomTools(f)
    const tenantId = randomUUID()
    const before = await h.sequenceNow()
    await f.writer.query(`INSERT INTO customer_tenants (id, organization_id, microsoft_tenant_id, updated_at)
      VALUES ($1, $2, $3, now())`, [tenantId, f.organizationId, randomUUID()])
    const fresh = await h.floors(tenantId)
    // A fresh authority is anchored at its own starting revision, above any
    // value the sequence had already issued.
    assert.equal(fresh.revision_floor, fresh.source_revision)
    assert.equal(fresh.source_revision, '1')
    assert.ok(BigInt(fresh.id_floor) > before)
    const tenantExists = async () => (await f.observer.query(
      'SELECT 1 FROM customer_tenants WHERE id = $1', [tenantId])).rowCount
    const deleteTenant = () => f.writer.query('DELETE FROM customer_tenants WHERE id = $1', [tenantId])
    const insertTenant = () => f.writer.query(`INSERT INTO customer_tenants
        (id, organization_id, microsoft_tenant_id, updated_at) VALUES ($1, $2, $3, now())`,
    [tenantId, f.organizationId, randomUUID()])

    try {
    // ---- tombstone: no room, refused; one unit, admitted ------------------
    await h.setWindow(tenantId, 0n)
    const refusedAt = await h.floors(tenantId)
    await assert.rejects(deleteTenant(), h.overflow)
    assert.equal(await tenantExists(), 1, 'a refused tombstone deletes nothing')
    assert.deepEqual(await h.floors(tenantId), refusedAt)
    const base = await h.setWindow(tenantId, 1n)
    assert.equal((await deleteTenant()).rowCount, 1)
    const tombstoned = await h.floors(tenantId)
    assert.equal(tombstoned.live, false)
    assert.equal(tombstoned.source_revision, (BigInt(refusedAt.source_revision) + 1n).toString())
    assert.equal(tombstoned.id_floor, base.toString(), 'the lifecycle path never moves the floor')

    // ---- reuse: the tombstone spent the only unit, so reuse is refused ----
    await assert.rejects(insertTenant(), h.overflow)
    assert.equal(await tenantExists(), 0, 'a refused reuse inserts nothing')
    assert.deepEqual(await h.floors(tenantId), tombstoned)
    const reuseBase = await h.setWindow(tenantId, 1n)
    assert.equal((await insertTenant()).rowCount, 1)
    const reused = await h.floors(tenantId)
    assert.equal(reused.live, true)
    assert.equal(reused.source_revision, (BigInt(tombstoned.source_revision) + 1n).toString())
    // The proposed row's BEFORE INSERT anchor consumed a value too, but the
    // ON CONFLICT branch keeps the existing row's floors: a reuse never
    // re-anchors, so it cannot forget values already admitted.
    assert.equal(reused.id_floor, reuseBase.toString())
    assert.equal(reused.revision_floor, (HEADROOM_MAX - 1n).toString())
    } finally { await h.relax() }
    assert.equal((await f.writer.query('DELETE FROM customer_tenants WHERE id = $1', [tenantId])).rowCount, 1)
  })

test('HAW-70 a fold leaves the floors unchanged and never makes an appender wait',
  { skip: !RUN, timeout: 90_000 }, async context => {
    const f = await inputWriterFixture(context)
    const h = headroomTools(f)
    const tenantId = f.tenants[0]
    const publisher = new pg.Client({ connectionString: URL!, statement_timeout: 20_000 })
    await publisher.connect()
    try {
      await h.clearPending(tenantId)
      assert.equal((await h.license(f.writer, tenantId)).rowCount, 1)
      assert.equal((await h.license(f.writer, tenantId)).rowCount, 1)
      const floorsBefore = await h.floors(tenantId)
      await publisher.query('BEGIN')
      const folded = (await publisher.query<{ folded_appends: string; authority_source_revision: string }>(
        `SELECT folded_appends::text, authority_source_revision::text
           FROM public.tenant_health_begin_publication($1, $2)`, [f.organizationId, tenantId])).rows[0]
      assert.equal(folded.folded_appends, '2')
      // The publisher now HOLDS the authority row. An appending source must
      // not wait for it: lock_timeout turns any wait into a failure.
      await f.writer.query('BEGIN')
      await f.writer.query("SET LOCAL lock_timeout = '2s'")
      assert.equal((await h.license(f.writer, tenantId)).rowCount, 1)
      await f.writer.query('COMMIT')
      await publisher.query('COMMIT')
      const floorsAfter = await h.floors(tenantId)
      assert.equal(floorsAfter.revision_floor, floorsBefore.revision_floor, 'a fold never re-anchors')
      assert.equal(floorsAfter.id_floor, floorsBefore.id_floor)
      assert.equal(floorsAfter.source_revision,
        (BigInt(floorsBefore.source_revision) + 2n).toString(), 'the fold moved two units from P to R')
      assert.equal((await h.pendingIds(tenantId)).length, 1, 'the concurrent append survived the fold')
    } finally {
      await publisher.query('ROLLBACK').catch(() => undefined)
      await f.writer.query('ROLLBACK').catch(() => undefined)
      await publisher.end()
      await h.relax()
    }
  })

test('HAW-70 the floor is installed as declared and its backfill counts what is pending',
  { skip: !RUN, timeout: 90_000 }, async context => {
    const f = await inputWriterFixture(context)
    const h = headroomTools(f)
    const tenantId = f.tenants[0]
    const columns = (await f.observer.query<{ column_name: string; data_type: string; is_nullable: string }>(
      `SELECT column_name, data_type, is_nullable FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'tenant_health_source_authorities'
          AND column_name LIKE 'headroom_%' ORDER BY column_name`)).rows
    assert.deepEqual(columns, [
      { column_name: 'headroom_id_floor', data_type: 'bigint', is_nullable: 'NO' },
      { column_name: 'headroom_revision_floor', data_type: 'bigint', is_nullable: 'NO' },
    ])
    const trigger = (await f.observer.query<{
      tgtype: number; tgenabled: string; proname: string; prosecdef: boolean; settings: string[];
    }>(`SELECT t.tgtype::int, t.tgenabled, p.proname, p.prosecdef,
          ARRAY(SELECT setting FROM unnest(p.proconfig) AS setting ORDER BY setting) AS settings
        FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
       WHERE t.tgrelid = 'public.tenant_health_source_authorities'::regclass
         AND t.tgname = 'tenant_health_anchor_headroom_floor'`)).rows
    // 7 = ROW (1) + BEFORE (2) + INSERT (4); 'O' like every other writer trigger.
    assert.deepEqual(trigger, [{ tgtype: 7, tgenabled: 'O',
      proname: 'tenant_health_anchor_headroom_floor', prosecdef: false,
      settings: ['row_security=off', 'search_path=pg_catalog'] }])
    // The proof needs values that never repeat, and nothing more: a CACHE
    // above one only makes an old value arrive late, and a value at or below
    // the floor is refused. So NO CYCLE and a positive increment are
    // asserted, and the cache size is reported.
    const sequence = (await f.observer.query<{ seqcycle: boolean; seqincrement: string; seqcache: string }>(
      `SELECT seqcycle, seqincrement::text, seqcache::text FROM pg_sequence
        WHERE seqrelid = '${SEQUENCE}'::regclass`)).rows
    assert.equal(sequence.length, 1)
    assert.equal(sequence[0].seqcycle, false)
    assert.ok(BigInt(sequence[0].seqincrement) > 0n)
    const prepared = (await f.observer.query<{ max_prepared_transactions: string }>(
      'SHOW max_prepared_transactions')).rows[0].max_prepared_transactions
    // Diagnostic only. PREPARE TRANSACTION is unavailable when this is 0, so a
    // prepared appender is covered by the argument (its values are consumed
    // like any other) and by the migration failing closed on its lock, not by
    // an executed prepared transaction.
    context.diagnostic(`floor catalog: sequence cache=${sequence[0].seqcache} `
      + `max_prepared_transactions=${prepared}`)

    // ---- THE BACKFILL, replayed from the migration's own bytes ------------
    // Rollback-only: the committed floors of every row are untouched.
    const floorMigration = readFileSync(fileURLToPath(new globalThis.URL(
      '../../prisma/migrations/20261203120000_tenant_health_fold_headroom_floor/migration.sql',
      import.meta.url)), 'utf8')
    const from = floorMigration.indexOf('DO $$\nDECLARE\n  anchor bigint')
    const to = floorMigration.indexOf('\nEND $$;', from)
    assert.ok(from >= 0 && to > from)
    const backfill = floorMigration.slice(from, to + '\nEND $$;'.length)
    await h.clearPending(tenantId)
    assert.equal((await h.license(f.writer, tenantId)).rowCount, 1)
    assert.equal((await h.license(f.writer, tenantId)).rowCount, 1)
    const pending = await h.pendingIds(tenantId)
    const committed = BigInt((await h.floors(tenantId)).source_revision)
    await f.observer.query('BEGIN')
    try {
      await f.observer.query(backfill)
      const replayed = await h.floors(tenantId)
      assert.equal(replayed.revision_floor, (committed + 2n).toString(), 'R plus what is pending')
      assert.ok(BigInt(replayed.id_floor) > pending.at(-1)!, 'the anchor lies above every counted id')
    } finally { await f.observer.query('ROLLBACK') }
    // And an existing overflow is reported, not clamped.
    await f.observer.query('BEGIN')
    try {
      await f.observer.query(`UPDATE tenant_health_source_authorities SET source_revision = $3::bigint
        WHERE organization_id = $1 AND customer_tenant_id = $2`,
      [f.organizationId, tenantId, (HEADROOM_MAX - 1n).toString()])
      await assert.rejects(f.observer.query(backfill), (error: unknown) => {
        assert.ok(sqlState('22003')(error) && error instanceof Error)
        assert.equal(error.message, 'TENANT_HEALTH_HEADROOM_FLOOR_BACKFILL_OVERFLOW')
        return true
      })
    } finally { await f.observer.query('ROLLBACK') }
    assert.equal((await h.floors(tenantId)).source_revision, committed.toString())
  })

test('HAW-70 the historical reconciliation is charged and refused at an exhausted window',
  { skip: !RUN, timeout: 90_000 }, async context => {
    // The experimental runner has no application caller, but that is a
    // deployment claim. Its +1 statements now consume a value each through
    // `tenant_health_charge_headroom_unit`. This drives the ACTUAL runner
    // against a live scope whose window is empty. Its reuse statement
    // advances every live tenant, so it must be refused, roll back, and
    // record no receipt.
    //
    // ORDER: this file sorts before tenant-health-source-authority, whose
    // registered reconciliation test is the one that completes the
    // generation's single immutable receipt. The precondition is asserted, so
    // a reordering fails here instead of passing vacuously on
    // `already_completed`.
    const f = await inputWriterFixture(context)
    const h = headroomTools(f)
    const tenantId = f.tenants[0]
    const receipt = async () => (await f.observer.query(
      `SELECT generation FROM tenant_health_reconciliation_generations WHERE generation = $1`,
      [HISTORICAL_RECONCILIATION_GENERATION])).rows
    assert.deepEqual(await receipt(), [], 'no reconciliation has completed in this disposable job yet')
    const describe = (error: unknown) => {
      const value = error as { message?: unknown; meta?: unknown }
      try {
        return `${String(value?.message ?? '')} ${JSON.stringify(value?.meta ?? null,
          (_key, entry) => typeof entry === 'bigint' ? entry.toString() : entry)}`
      } catch { return String(value?.message ?? '') }
    }
    const prisma = new PrismaService()
    try {
      await prisma.$connect()
      await h.setWindow(tenantId, 0n)
      const before = await h.floors(tenantId)
      await assert.rejects(attemptHistoricalHealthReconciliation(prisma), (error: unknown) => {
        assert.match(describe(error), /TENANT_HEALTH_SOURCE_REVISION_OVERFLOW/)
        return true
      })
      assert.deepEqual(await receipt(), [], 'a refused reconciliation records no completion')
      assert.deepEqual(await h.floors(tenantId), before, 'and rotates nothing')

      // The helper's own boundary, directly: one unit admitted (returning the
      // one unit the caller adds), the next refused.
      await h.setWindow(tenantId, 1n)
      const charge = () => f.observer.query<{ unit: string }>(
        `SELECT public.tenant_health_charge_headroom_unit(headroom_id_floor, headroom_revision_floor)::text AS unit
           FROM tenant_health_source_authorities WHERE organization_id = $1 AND customer_tenant_id = $2`,
        [f.organizationId, tenantId])
      assert.equal((await charge()).rows[0].unit, '1')
      await assert.rejects(charge(), h.overflow)
    } finally {
      await prisma.$disconnect()
      await h.relax()
    }
  })

test('HAW-70 the receipt decision table holds inside the actual runner transaction',
  { skip: !RUN, timeout: 60_000 }, async context => {
    // Charging the floor made the runner a new generation (v2). This drives
    // the ACTUAL runner on a real Prisma transaction whose first statements
    // insert the receipts a case names: the exact e40c826 v1 receipt, an exact
    // v2 receipt, or a v2-named receipt with v1's fingerprint. The runner's
    // receipt read sees them exactly as committed rows, and each vanishes with
    // that transaction's rollback.
    //
    //   [v1]                -> FOREIGN_GENERATION
    //   [exact v2, v1]      -> FOREIGN_GENERATION (never "already completed")
    //   [mismatched v2]     -> GENERATION_MISMATCH
    //   [exact v2]          -> already_completed with no write; rolled back
    //                          here by an injected throw after the answer
    //
    // QUALIFIED: every receipt here is UNCOMMITTED. The marker table is
    // immutable, so a committed receipt would survive cleanup and change the
    // inherited completion case in tenant-health-source-authority, which runs
    // later in this same disposable database. This is not a committed-
    // predecessor upgrade; that state has no released producer (8acedbf ships
    // neither the runner nor the marker table).
    const f = await inputWriterFixture(context)
    const V1 = 'experimental-haw70-lifecycle-audit-v1'
    const V1_FINGERPRINT = '37d9b9795b655323bd30b800bd1c35ce37b0ad59528b7f5c502ea1b8041d1b91'
    const v1 = [V1, V1_FINGERPRINT] as const
    const exactV2 = [HISTORICAL_RECONCILIATION_GENERATION, HISTORICAL_RECONCILIATION_FINGERPRINT] as const
    const mismatchedV2 = [HISTORICAL_RECONCILIATION_GENERATION, V1_FINGERPRINT] as const
    const receipts = async () => (await f.observer.query(
      `SELECT generation, protocol_fingerprint FROM tenant_health_reconciliation_generations
        WHERE generation = ANY($1::text[]) ORDER BY generation`,
      [[V1, HISTORICAL_RECONCILIATION_GENERATION]])).rows
    const authorities = async () => (await f.observer.query(
      `SELECT customer_tenant_id::text, incarnation::text, source_revision::text, live,
              headroom_id_floor::text, headroom_revision_floor::text
         FROM tenant_health_source_authorities WHERE organization_id = $1
        ORDER BY customer_tenant_id`, [f.organizationId])).rows
    const sequence = async () => (await f.observer.query(
      `SELECT last_value::text, is_called FROM public.tenant_health_source_invalidations_id_seq`)).rows[0]
    assert.deepEqual(await receipts(), [], 'neither generation has a receipt in this disposable job yet')
    const before = await authorities()
    assert.ok(before.length > 0, 'the fixture scopes exist, so a rotation would be observable')

    const prisma = new PrismaService()
    const injected = new Error('injected rollback after the exact-receipt answer')
    try {
      await prisma.$connect()
      type Transaction = Parameters<Parameters<typeof prisma.$transaction>[0]>[0]
      const withReceipts = (rows: ReadonlyArray<readonly [string, string]>, seen: { visible: number },
        rollBackAnswer = false) => ({
        $transaction: (callback: (tx: Transaction) => Promise<unknown>,
          options: Parameters<typeof prisma.$transaction>[1]) => prisma.$transaction(async tx => {
          for (const [generation, fingerprint] of rows) {
            await tx.$executeRawUnsafe(`INSERT INTO public.tenant_health_reconciliation_generations
              (generation, protocol_fingerprint) VALUES ($1, $2)`, generation, fingerprint)
          }
          const [row] = await tx.$queryRawUnsafe<Array<{ n: number }>>(
            `SELECT count(*)::int AS n FROM public.tenant_health_reconciliation_generations
              WHERE generation = ANY($1::text[])`, [V1, HISTORICAL_RECONCILIATION_GENERATION])
          seen.visible = row.n
          const answer = await callback(tx)
          if (rollBackAnswer) {
            assert.deepEqual(answer, { outcome: 'already_completed',
              generation: HISTORICAL_RECONCILIATION_GENERATION, fingerprint: HISTORICAL_RECONCILIATION_FINGERPRINT })
            throw injected
          }
          return answer
        }, options),
      }) as unknown as Pick<PrismaService, '$transaction'>
      const refusedAs = (message: string) => (error: unknown) => {
        assert.ok(error instanceof Error)
        assert.equal(error.message, message)
        return true
      }
      for (const [label, rows, expectation] of [
        ['v1 alone', [v1], 'TENANT_HEALTH_RECONCILIATION_FOREIGN_GENERATION'],
        ['exact v2 beside v1', [exactV2, v1], 'TENANT_HEALTH_RECONCILIATION_FOREIGN_GENERATION'],
        ['mismatched v2', [mismatchedV2], 'TENANT_HEALTH_RECONCILIATION_GENERATION_MISMATCH'],
        ['exact v2 alone', [exactV2], 'already_completed'],
      ] as const) {
        const sequenceBefore = await sequence()
        const seen = { visible: -1 }
        if (expectation === 'already_completed') {
          await assert.rejects(attemptHistoricalHealthReconciliation(withReceipts(rows, seen, true)),
            (error: unknown) => error === injected, label)
        } else {
          await assert.rejects(attemptHistoricalHealthReconciliation(withReceipts(rows, seen)),
            refusedAs(expectation), label)
        }
        assert.equal(seen.visible, rows.length, `${label}: the receipts were visible inside the runner transaction`)
        assert.deepEqual(await receipts(), [], `${label}: nothing committed to the receipt table`)
        assert.deepEqual(await authorities(), before, `${label}: no incarnation, revision or floor changed`)
        // Decided before either +1 statement, so no headroom unit was consumed.
        assert.deepEqual(await sequence(), sequenceBefore, `${label}: no headroom unit charged`)
        // Every lock the runner took was released with the rollback.
        await f.observer.query('BEGIN')
        try {
          await f.observer.query(`LOCK TABLE public.organizations, public.customer_tenants,
            public.directory_audit_logs, public.tenant_health_snapshots,
            public.tenant_health_source_authorities, public.tenant_health_reconciliation_generations
            IN EXCLUSIVE MODE NOWAIT`)
        } finally { await f.observer.query('ROLLBACK') }
      }
    } finally {
      await prisma.$disconnect()
    }
  })
