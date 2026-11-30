import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { TenantsService } from './tenants.service.js'

/**
 * The registered saved-health input columns in
 * `20261130190200_tenant_health_remaining_input_writers` must be exactly the
 * columns the tenant read selects, plus the scope key.
 *
 * This is the control that makes the migration's INCLUDE list safe to be an
 * include list. A column added to `tenantSelect()` can reach the saved
 * projection; if it is not also registered, its writes stop invalidating and
 * nothing else in the system notices. An exclude list would have failed the
 * other way, silently invalidating on every poll of a high-churn column.
 *
 * It reads the migration TEXT on purpose. The installed function is only
 * observable against real PostgreSQL, so the registered CI physical witness
 * checks the installed definition; this checks that the committed source says
 * the same thing, which is what fails fast in the ordinary suite.
 */

const migrationsRoot = fileURLToPath(new URL('../../prisma/migrations/', import.meta.url))

const migration = readFileSync(join(migrationsRoot,
  '20261130190200_tenant_health_remaining_input_writers', 'migration.sql'), 'utf8')

/**
 * Every committed migration, concatenated. The truncate refusal is cumulative:
 * `customer_tenants` was guarded by 20261115003500 and must NOT be guarded
 * twice, so the guard is asserted over the whole history rather than over the
 * one migration that happens to add four of the five.
 */
const allMigrations = readdirSync(migrationsRoot, { withFileTypes: true })
  .filter(entry => entry.isDirectory())
  .map(entry => readFileSync(join(migrationsRoot, entry.name, 'migration.sql'), 'utf8'))
  .join('\n')

function registeredColumns(): Map<string, string[]> {
  const body = migration.slice(
    migration.indexOf('CREATE FUNCTION public.tenant_health_input_columns'),
    migration.indexOf('CREATE FUNCTION public.tenant_health_input_projection'))
  assert.ok(body.length > 0, 'the registered-column function must be present')
  const registered = new Map<string, string[]>()
  const pattern = /WHEN 'public\.([a-z0-9_]+)'::regclass THEN\s*\n\s*ARRAY\[([^\]]*)\]/g
  for (const match of body.matchAll(pattern)) {
    const columns = [...match[2].matchAll(/'([a-z0-9_]+)'/g)].map(entry => entry[1])
    assert.equal(new Set(columns).size, columns.length, `${match[1]} registers a column twice`)
    registered.set(match[1], columns)
  }
  return registered
}

/** The actual selector, called rather than parsed. */
function tenantSelect(): Record<string, unknown> {
  const service = new TenantsService({} as never, {} as never, {} as never)
  return (service as unknown as { tenantSelect(): Record<string, unknown> }).tenantSelect()
}

const snake = (name: string) => name.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`)

function selectedColumns(select: unknown): string[] {
  const entries = (select as { select: Record<string, true> }).select
  return Object.keys(entries).map(snake).sort()
}

/**
 * The five sources this migration adds, each with the relation that supplies it
 * and the scope key its rows carry. `customer_tenants` is the tenant row
 * itself, so its scope key is `id`, not `customer_tenant_id`.
 */
const SOURCES = [
  { table: 'customer_tenants', relation: null, key: ['organization_id', 'id'] },
  { table: 'tenant_connections', relation: 'connection', key: ['organization_id', 'customer_tenant_id'] },
  { table: 'tenant_licenses', relation: 'tenantLicenses', key: ['organization_id', 'customer_tenant_id'] },
  { table: 'tenant_collection_field_states', relation: 'collectionFieldStates', key: ['organization_id', 'customer_tenant_id'] },
  { table: 'm365_activity_subscriptions', relation: 'm365ActivitySubscriptions', key: ['organization_id', 'customer_tenant_id'] },
] as const

test('HAW-70 every registered input source registers exactly its selected columns', () => {
  const registered = registeredColumns()
  const select = tenantSelect()
  assert.deepEqual([...registered.keys()].sort(), SOURCES.map(source => source.table).sort(),
    'the registered sources and the five added sources must be the same set')
  for (const source of SOURCES) {
    const selected = source.relation === null
      // The tenant row's own scalar selections. `organization` is a relation
      // that resolves to the organizations table, not a tenant column.
      ? Object.entries(select)
        .filter(([name, value]) => value === true && name !== 'organization')
        .map(([name]) => snake(name)).sort()
      : selectedColumns(select[source.relation])
    assert.ok(selected.length > 0, `${source.table}: the selector must select something`)
    const expected = [...new Set([...source.key, ...selected])].sort()
    assert.deepEqual(registered.get(source.table)!.slice().sort(), expected,
      `${source.table}: registered columns must equal the selected columns plus the scope key`)
  }
})

test('HAW-70 the earlier sources keep their own invalidators and are not re-registered', () => {
  const registered = registeredColumns()
  for (const table of ['sync_states', 'tenant_entra_snapshots', 'directory_audit_logs']) {
    assert.equal(registered.has(table), false,
      `${table} has its own integrated invalidator; registering it here would install a second one`)
  }
})

test('HAW-70 each added source invalidates on insert, update and delete, and refuses truncate', () => {
  for (const source of SOURCES) {
    const operations = source.table === 'customer_tenants'
      // INSERT and DELETE already have dedicated lifecycle functions; only the
      // missing UPDATE is added here.
      ? ['UPDATE']
      : ['INSERT', 'UPDATE', 'DELETE']
    for (const operation of operations) {
      const trigger = new RegExp(
        `AFTER ${operation} ON public\\.${source.table}\\n` +
        `REFERENCING [^\\n]*\\n` +
        `FOR EACH STATEMENT`)
      assert.match(migration, trigger, `${source.table}: missing AFTER ${operation} statement invalidator`)
    }
    const guard = new RegExp(`BEFORE TRUNCATE ON public\\.${source.table}\\n?\\s*FOR EACH STATEMENT`, 'g')
    assert.equal([...allMigrations.matchAll(guard)].length, 1,
      `${source.table}: exactly one TRUNCATE refusal, because TRUNCATE runs no DELETE invalidator`)
    assert.match(allMigrations,
      new RegExp(`ALTER TABLE public\\.${source.table}\\s*\\n?\\s*ENABLE ALWAYS TRIGGER tenant_health_refuse_truncate`),
      `${source.table}: the truncate refusal must survive replica mode`)
  }
})

test('HAW-70 appending sources take no authority row lock', () => {
  const body = migration.slice(migration.indexOf('CREATE FUNCTION public.tenant_health_input_columns'))
  // The whole reason these five can exist is that they never acquire
  // authority(organization, tenant) inside a source statement. An UPDATE or a
  // FOR UPDATE against the authority table here would reintroduce the
  // multi-row direct-writer lock cycle the modeled license case demonstrates.
  assert.doesNotMatch(body, /UPDATE public\.tenant_health_source_authorities/,
    'an appending source must not update the authority row')
  assert.doesNotMatch(body, /tenant_health_source_authorities[\s\S]{0,200}?FOR (NO KEY )?UPDATE/,
    'an appending source must not lock the authority row')
  assert.match(body, /INSERT INTO public\.tenant_health_source_invalidations/,
    'an appending source must append')
})

test('HAW-70 the tenant scope key cannot be changed under an authority', () => {
  // The authority is keyed on the scope and deliberately has no tenant foreign
  // key, so a move would leave its incarnation and pointer behind under the old
  // scope. The snapshot foreign keys already refuse the move once history
  // exists; this refusal covers a tenant that has no history row yet.
  assert.match(migration, /TENANT_HEALTH_TENANT_SCOPE_MOVE_REFUSED/)
  assert.match(migration, /FULL JOIN tenant_updated_new_rows/)
})

test('HAW-70 an unregistered source or a vanished column fails the source transaction', () => {
  // Fail closed in both directions: a trigger installed on a table nobody
  // registered, and a registered column the row does not have.
  assert.match(migration, /TENANT_HEALTH_UNREGISTERED_INPUT_SOURCE/)
  assert.match(migration, /TENANT_HEALTH_INPUT_COLUMN_ABSENT/)
  assert.match(migration, /WHERE NOT row_data \? name/)
})

/**
 * The EFFECTIVE definition of a function: the last one the migration sequence
 * installs. Reading the first would check a body that a later migration has
 * already replaced, which is exactly wrong for a correction migration.
 */
function effectiveFunction(name: string): string {
  const ordered = readdirSync(migrationsRoot, { withFileTypes: true })
    .filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
  let found: string | null = null
  for (const directory of ordered) {
    const sql = readFileSync(join(migrationsRoot, directory, 'migration.sql'), 'utf8')
    for (const match of sql.matchAll(
      new RegExp(`CREATE (?:OR REPLACE )?FUNCTION public\\.${name}\\(`, 'g'))) {
      const body = sql.slice(match.index ?? 0)
      const end = body.indexOf('\n$$;')
      found = end >= 0 ? body.slice(0, end) : body
    }
  }
  assert.ok(found !== null, `${name} must be installed by some migration`)
  return found
}

test('HAW-70 the publisher cannot be silently filtered by row-level security', () => {
  // Both the authority table and the append log have RLS enabled with no
  // policies. A publisher that issued the fold as plain statements would, under
  // an RLS-subject role, delete zero rows and report success -- and then find
  // its captured revision unchanged and publish a pointer over sources it never
  // accounted for. `row_security = off` REJECTS such access rather than
  // bypassing it, which is the same choice 20261114233000 made for the writers.
  for (const name of ['tenant_health_begin_publication', 'tenant_health_publish_pointer']) {
    const body = effectiveFunction(name)
    const header = body.slice(0, body.indexOf('AS $$'))
    assert.match(header, /SET row_security = off/, `${name}: RLS must fail closed, not filter`)
    assert.match(header, /SET search_path = pg_catalog/, name)
  }
  // Writing no row is an exception, never a success.
  assert.match(allMigrations, /TENANT_HEALTH_AUTHORITY_FOLD_FAILED/)
  assert.match(allMigrations, /TENANT_HEALTH_POINTER_WRITE_REFUSED/)

  // `RETURNS TABLE` declares every output as a plpgsql variable, so an output
  // named `found` SHADOWS the status variable: `IF NOT FOUND` would then test an
  // uninitialised NULL, yield NULL, take neither branch, and let a missing
  // authority fall straight through to the fold. That was a real defect in the
  // first version of this function. Two conditions keep it out: no output may be
  // named after a plpgsql status variable, and these functions take their row
  // counts from GET DIAGNOSTICS, which cannot be shadowed.
  const shadowable = ['found', 'row_count', 'sqlstate', 'sqlerrm']
  for (const match of allMigrations.matchAll(/RETURNS TABLE \(([\s\S]*?)\)\n/g)) {
    for (const column of match[1].split(',')) {
      const name = column.trim().split(/\s+/)[0].toLowerCase()
      assert.equal(shadowable.includes(name), false,
        `RETURNS TABLE output "${name}" shadows a plpgsql status variable`)
    }
  }
  const fold = effectiveFunction('tenant_health_begin_publication')
  assert.equal([...fold.matchAll(/GET DIAGNOSTICS [a-z_]+ = ROW_COUNT;/g)].length, 3,
    'the authority lookup, the fold delete and the fold update each take their count from ROW_COUNT')
  assert.equal(
    [...effectiveFunction('tenant_health_publish_pointer')
      .matchAll(/GET DIAGNOSTICS [a-z_]+ = ROW_COUNT;/g)].length, 1)
  assert.doesNotMatch(fold, /IF NOT FOUND THEN/,
    'the publication path must not depend on a variable an output can shadow')

  // And the publisher actually goes through them: no bare fold, no bare pointer
  // write. This is the check that would have caught the original defect.
  const publisher = readFileSync(fileURLToPath(new URL(
    './tenant-health-source-publication.ts', import.meta.url)), 'utf8')
  assert.match(publisher, /public\.tenant_health_begin_publication\(/)
  assert.match(publisher, /public\.tenant_health_publish_pointer\(/)
  assert.doesNotMatch(publisher, /DELETE FROM public\.tenant_health_source_invalidations/,
    'the fold must not be a bare statement issued by the caller')
  assert.doesNotMatch(publisher, /UPDATE public\.tenant_health_source_authorities/,
    'the pointer write must not be a bare statement issued by the caller')
})

test('HAW-70 a consuming fold clears the pointer and a non-consuming fold preserves it', () => {
  // The exact-pointer foreign key INCLUDES source_revision and is DEFERRABLE
  // INITIALLY DEFERRED. Advancing the revision while keeping a pointer that
  // references the previous revision violated it at COMMIT and rolled back both
  // the fold and the history row -- on the NORMAL second publication, not an
  // edge case. The physical witness proves the committed state; this proves the
  // committed SQL says so, in the ordinary suite where it fails fast.
  const fold = effectiveFunction('tenant_health_begin_publication')
  assert.match(fold, /current_snapshot_id = CASE WHEN discarded > 0 THEN NULL/)
  assert.match(fold, /ELSE authority\.current_snapshot_id END/,
    'consuming nothing must leave a valid pointer standing')
  assert.match(fold, /current_observation_sequence = CASE WHEN discarded > 0 THEN 0/)
  // The publisher needs the pointer to bind its dedupe predecessor to it.
  assert.match(fold, /authority_snapshot_id/)
})

test('HAW-70 no participating source takes the authority row lock', () => {
  // This is the owner-approved whole-writer requirement, and the closure of the
  // multi-statement direct-DML cycle the modeled license case demonstrates. It
  // is a property of ALL EIGHT sources, not only the five added later: the three
  // integrated invalidators were retrofitted onto the append log by
  // 20261130190300 precisely so that no source statement can hold
  // authority(organization, tenant) while acquiring another source row.
  const invalidators = [
    'tenant_health_invalidate_on_audit_change',
    'tenant_health_invalidate_on_sync_state_change',
    'tenant_health_invalidate_on_input_snapshot_change',
    'tenant_health_invalidate_on_tenant_input_change',
    'tenant_health_invalidate_on_tenant_update',
  ]
  for (const name of invalidators) {
    const body = effectiveFunction(name)
    assert.doesNotMatch(body, /UPDATE public\.tenant_health_source_authorities/,
      `${name}: a source statement must not update the authority row`)
    assert.doesNotMatch(body, /FOR (NO KEY )?UPDATE/,
      `${name}: a source statement must not lock the authority row`)
    assert.match(body, /INSERT INTO public\.tenant_health_source_invalidations/,
      `${name}: every participating source appends`)
    assert.match(body, /SET row_security = off/, `${name}: RLS must fail closed`)
  }
  // Only tenant lifecycle keeps the row lock, and legitimately: both paths
  // already hold the parent tenant row exclusively before they reach it.
  for (const name of ['tenant_health_authorize_on_tenant_insert',
    'tenant_health_tombstone_on_tenant_delete']) {
    const body = effectiveFunction(name)
    assert.match(body, /tenant_health_source_authorities/, name)
  }
})

test('HAW-70 overflow still fails the source transaction rather than moving to the reader', () => {
  // The row-updating bodies raised 22003 at the source when source_revision sat
  // at bigint maximum. An append cannot discover that by overflowing, which
  // would have moved overflow to the fold and to every read of the folding
  // view. One statement-level guard on the log keeps the detection point where
  // the existing overflow controls expect it.
  const guard = effectiveFunction('tenant_health_assert_fold_headroom')
  assert.match(guard, /9223372036854775807::bigint/)
  assert.match(guard, /TENANT_HEALTH_SOURCE_REVISION_OVERFLOW/)
  assert.match(guard, /USING ERRCODE = '22003'/)
  assert.match(guard, /SET row_security = off/)
  assert.match(allMigrations,
    /AFTER INSERT ON public\.tenant_health_source_invalidations\nREFERENCING NEW TABLE AS appended_rows\nFOR EACH STATEMENT/,
    'the guard covers every append, whichever invalidator produced it')

  // THE RESERVE, and why it is a reserve rather than a lock. Counting pending
  // rows is not serialized: two concurrent same-scope transactions each see
  // only their own append, so at MAX-1 both found one unit of room and both
  // passed. Serializing the guard would mean taking a per-scope lock inside a
  // source statement, which is the authority/source lock inversion the whole
  // append design exists to avoid. The guard instead refuses while 2^20 units
  // remain, which no realistic number of concurrent transactions can span.
  assert.match(guard, /public\.tenant_health_fold_headroom_reserve\(\)/,
    'the guard must subtract the reserve')
  const reserve = effectiveFunction('tenant_health_fold_headroom_reserve')
  assert.match(reserve, /1048576::bigint/)
  assert.match(reserve, /IMMUTABLE/)
  // No coordination primitive of any kind inside the guard.
  assert.doesNotMatch(guard, /pg_advisory/,
    'the guard must not take an advisory lock')
  assert.doesNotMatch(guard, /FOR (NO KEY )?UPDATE|FOR SHARE/,
    'the guard must not lock the authority or the source')
  assert.doesNotMatch(guard, /LOCK TABLE/)
})
