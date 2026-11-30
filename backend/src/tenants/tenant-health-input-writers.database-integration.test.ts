import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import pg from 'pg'
import { assertDisposableTestDatabase } from '../prisma/native-alert-test-database.js'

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
      // One unit further down, a single append is admitted, so the refusal is a
      // boundary rather than a blanket refusal.
      await setRevision(MAX - reserve - 2n)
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
