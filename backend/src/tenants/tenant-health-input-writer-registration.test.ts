import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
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

  // THE RESERVE, and why it is not the bound. Counting pending rows is not
  // serialized: two concurrent same-scope transactions each see only their own
  // appends. 20261130190400 answered that with a 2^20 reserve and claimed no
  // realistic number of concurrent transactions could span it. That claim was
  // FALSE: each check sees its own transaction's earlier appends, so two
  // transactions of 2^20 + 1 single-scope statements each, starting at
  // MAX - 2^21 - 1, are both admitted and commit MAX + 1. The reserve is kept
  // verbatim (every revision it refused is still refused), but the aggregate
  // bound is now the floor below.
  assert.match(guard, /public\.tenant_health_fold_headroom_reserve\(\)/,
    'the guard must still subtract the reserve')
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

test('HAW-70 every unit of revision growth consumes a distinct value inside its scope window', () => {
  // THE AGGREGATE BOUND, read from the effective SQL. Committed R + P for a
  // scope starts at headroom_revision_floor when the floor is anchored. It then
  // grows by exactly one per committed append and per lifecycle +1, and folds
  // move units from P to R without changing the sum. Each of those units must
  // consume a sequence value v and be admitted only while
  // v - headroom_id_floor <= MAX - headroom_revision_floor. Values never
  // repeat, so the sum can never pass MAX however many transactions,
  // statements, savepoints or prepared transactions hold appends open.
  const floor = readFileSync(join(migrationsRoot,
    '20261203120000_tenant_health_fold_headroom_floor', 'migration.sql'), 'utf8')
  const window = /([a-z_.]+) - ([a-z_.]*)(?:headroom_id_floor|floor_id)\s+> 9223372036854775807::bigint - [a-z_.]*(?:headroom_revision_floor|floor_revision)/
  const atOrBelow = /([a-z_.]+) <= [a-z_.]*(?:headroom_id_floor|floor_id)/

  // 1. Appends: the guard checks EVERY appended row's own id. Its id is the
  //    consumed value, so the check is per row and not per distinct scope.
  const guard = effectiveFunction('tenant_health_assert_fold_headroom')
  assert.match(guard, /FROM appended_rows AS appended\s+JOIN public\.tenant_health_source_authorities/,
    'the floor check must range over every appended row')
  assert.equal(guard.match(window)?.[1], 'appended.id', 'an append is charged by its own id')
  assert.equal(guard.match(atOrBelow)?.[1], 'appended.id',
    'an id at or below the anchor is refused, never trusted')

  // 2. The tombstone and tenant reuse each add one, and each consumes its own
  //    value from the SAME sequence, so lifecycle units and appends can never
  //    share a value.
  const sequence = /nextval\('public\.tenant_health_source_invalidations_id_seq'::regclass\)/
  const tombstone = effectiveFunction('tenant_health_tombstone_on_tenant_delete')
  assert.match(tombstone, sequence)
  assert.equal(tombstone.match(window)?.[1], 'charged.charge')
  assert.equal(tombstone.match(atOrBelow)?.[1], 'charged.charge')
  // Charged AFTER the authority lock and BEFORE the drain, so the floors it
  // reads cannot move and a refusal leaves nothing drained.
  const locked = tombstone.search(/FOR UPDATE;/)
  const charged = tombstone.search(sequence)
  const drained = tombstone.search(/DELETE FROM public\.tenant_health_source_invalidations/)
  assert.ok(locked >= 0 && locked < charged && charged < drained,
    'tombstone: lock, then charge, then drain')
  // One value per locked authority. count() consumes every row, so EXISTS or
  // LIMIT short-circuiting cannot skip a charge.
  assert.match(tombstone, /SELECT count\(\*\) FILTER \(/)
  assert.match(tombstone, /source_revision = authority\.source_revision \+ 1 \+ scope\.appended/,
    'the tombstone still advances by one plus what it drains')

  const reuse = effectiveFunction('tenant_health_authorize_on_tenant_insert')
  assert.match(reuse, sequence)
  assert.equal(reuse.match(window)?.[1], 'charge')
  assert.equal(reuse.match(atOrBelow)?.[1], 'charge')
  assert.match(reuse, /IF existing > 0 THEN\s+charge := nextval/,
    'only an existing authority (the ON CONFLICT branch) is charged')
  const reuseLocked = reuse.search(/FOR UPDATE;/)
  assert.ok(reuseLocked >= 0 && reuseLocked < reuse.search(sequence)
    && reuse.search(sequence) < reuse.search(/DELETE FROM public\.tenant_health_source_invalidations/),
  'reuse: lock, then charge, then drain')
  assert.match(reuse, /source_revision = public\.tenant_health_source_authorities\.source_revision\s+\+ 1 \+ discarded/)

  // 2b. The historical reconciliation's two +1 statements are the same unit.
  //     Callerless is a deployment claim, not an enforcement, so each advanced
  //     row is charged through the set-based helper, and the runner refuses a
  //     schema without the floor by naming this migration, at its exact bytes,
  //     among the migrations it verifies before writing.
  const unit = effectiveFunction('tenant_health_charge_headroom_unit')
  assert.match(unit, sequence)
  assert.equal(unit.match(window)?.[1], 'charge')
  assert.equal(unit.match(/([a-z_.]+) <= p_headroom_id_floor/)?.[1], 'charge')
  assert.match(unit, /RETURN 1;/, 'the helper charges exactly one unit')
  assert.match(unit, /TENANT_HEALTH_SOURCE_REVISION_OVERFLOW' USING ERRCODE = '22003'/)
  const reconciliation = readFileSync(fileURLToPath(new URL(
    './tenant-health-historical-reconciliation.ts', import.meta.url)), 'utf8')
  assert.doesNotMatch(reconciliation, /source_revision \+ 1\b/,
    'no reconciliation statement may add an uncharged unit')
  assert.equal([...reconciliation.matchAll(/source_revision\s+\+ public\.tenant_health_charge_headroom_unit\(/g)].length, 2,
    'both reconciliation +1 statements are charged')
  const pinned = reconciliation.match(
    /\['20261203120000_tenant_health_fold_headroom_floor', '([0-9a-f]{64})'\]/)
  assert.ok(pinned, 'the reconciliation must verify the floor migration before it writes')
  assert.equal(pinned[1], createHash('sha256').update(floor).digest('hex'),
    'and at the exact committed bytes')

  // 3. A NEW authority is anchored at its own starting revision with a fresh
  //    value. Whatever the inserter supplied is overwritten.
  const anchor = effectiveFunction('tenant_health_anchor_headroom_floor')
  assert.match(anchor, /NEW\.headroom_revision_floor := NEW\.source_revision;/)
  assert.match(anchor, /NEW\.headroom_id_floor := nextval\('public\.tenant_health_source_invalidations_id_seq'::regclass\);/)
  assert.match(anchor, /SET row_security = off/)
  assert.match(floor, /CREATE TRIGGER tenant_health_anchor_headroom_floor\nBEFORE INSERT ON public\.tenant_health_source_authorities\nFOR EACH ROW EXECUTE FUNCTION public\.tenant_health_anchor_headroom_floor\(\);/)

  // 4. Nothing else writes the floors. A fold that re-anchored them would
  //    forget the values already admitted against the old window.
  for (const name of ['tenant_health_begin_publication', 'tenant_health_publish_pointer',
    'tenant_health_invalidate_on_audit_change', 'tenant_health_invalidate_on_sync_state_change',
    'tenant_health_invalidate_on_input_snapshot_change',
    'tenant_health_invalidate_on_tenant_input_change', 'tenant_health_invalidate_on_tenant_update']) {
    assert.doesNotMatch(effectiveFunction(name), /headroom_/, `${name} must not read or write the floors`)
  }
  for (const body of [guard, tombstone, reuse, unit, reconciliation]) {
    assert.doesNotMatch(body, /headroom_(?:id|revision)_floor\s*=(?!=)/,
      'no protocol path assigns a floor')
  }

  // 5. Still no coordination primitive on any charging path, and the source
  //    side still takes no authority row lock.
  for (const body of [guard, anchor, unit]) {
    assert.doesNotMatch(body, /pg_advisory|FOR (NO KEY )?UPDATE|FOR SHARE|LOCK TABLE/)
  }
  for (const body of [tombstone, reuse]) {
    assert.doesNotMatch(body, /pg_advisory|LOCK TABLE|FOR SHARE/)
  }

  // 6. The backfill counts under the authority table's ACCESS EXCLUSIVE lock
  //    (the ALTER is the first statement), anchors AFTER it, refuses an
  //    existing overflow, and makes both floors NOT NULL.
  const alter = floor.search(/ALTER TABLE public\.tenant_health_source_authorities\n  ADD COLUMN headroom_revision_floor bigint,/)
  const anchorTaken = floor.search(/anchor bigint := nextval/)
  assert.ok(alter >= 0 && alter < anchorTaken, 'the anchor is taken after the lock')
  assert.match(floor, /TENANT_HEALTH_HEADROOM_FLOOR_BACKFILL_OVERFLOW/)
  assert.match(floor, /ALTER COLUMN headroom_revision_floor SET NOT NULL,\n  ALTER COLUMN headroom_id_floor SET NOT NULL;/)
  // And the migration corrects the earlier proof on the record.
  assert.match(floor, /is bounded by the number of concurrent\n-- transactions". That is false\./)
})
