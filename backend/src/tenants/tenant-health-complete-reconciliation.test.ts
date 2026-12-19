import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { HISTORICAL_RECONCILIATION_GENERATION } from './tenant-health-historical-reconciliation.js'
import {
  BACKEND_XMIN_SHOWN_TO_ALL_MAJORS,
  COMPLETE_RECONCILIATION_APPENDING_SOURCES,
  COMPLETE_RECONCILIATION_BARRIER_TRANSACTION,
  COMPLETE_RECONCILIATION_FINGERPRINT,
  COMPLETE_RECONCILIATION_FUNCTIONS,
  COMPLETE_RECONCILIATION_GENERATION,
  COMPLETE_RECONCILIATION_LOCK_ORDER,
  COMPLETE_RECONCILIATION_MIGRATIONS,
  COMPLETE_RECONCILIATION_SETTINGS,
  COMPLETE_RECONCILIATION_SQL,
  COMPLETE_RECONCILIATION_TRANSACTION,
  COMPLETE_RECONCILIATION_TRIGGERS,
  COMPLETE_RECONCILIATION_VERIFY_TRANSACTION,
  attemptCompleteReconciliation,
  backendXminShownToEveryCaller,
  barrierMarkOf,
  checkSnapshotBarrier,
  classifySnapshotBarrier,
  functionKey,
  sqlStateOf,
  triggerKey,
  verifyCompleteReconciliation,
  type BarrierSession,
  type CompleteReconciliationAttempt,
  type ReconciliationDatabase,
  type ReconciliationTransactionOptions,
  type ReconciliationTx,
} from './tenant-health-complete-reconciliation.js'

/*
 * OFFLINE. No server is opened: every transaction below is a scripted fake
 * that answers each reviewed statement by identity and records the order.
 * What SQL does to rows is proved only by the registered physical suite
 * (tenant-health-complete-reconciliation.database-integration.test.ts). This
 * file proves the decision logic, the classification of every outcome, the
 * statement order, and that every pin matches the repository's own bytes.
 */

const MIGRATIONS_DIRECTORY = fileURLToPath(new URL('../../prisma/migrations/', import.meta.url))
const UPGRADE_SOURCE_MANIFEST = fileURLToPath(new URL('../../scripts/haw70-upgrade-source-manifest.json', import.meta.url))
const MODULE_SOURCE = readFileSync(new URL('./tenant-health-complete-reconciliation.ts', import.meta.url), 'utf8')
const SQL = COMPLETE_RECONCILIATION_SQL
const GENERATION = COMPLETE_RECONCILIATION_GENERATION
const FINGERPRINT = COMPLETE_RECONCILIATION_FINGERPRINT
const OWN_RECEIPT = { generation: GENERATION, fingerprint: FINGERPRINT }
const WRITES = ['rotate', 'insert', 'retire', 'receipt'] as const

type Row = Record<string, unknown>
type Label = keyof typeof SQL | 'setting' | 'read-only'
type Responses = {
  migrations: Row[]
  triggers: Row[]
  functions: Row[]
  scope: Row[]
  /** Successive reads of the receipt table: the decision, then the readback. */
  receipts: Row[][]
  structure: Row[]
  before: Row[]
  rotate: Row[]
  insert: Row[]
  retire: Row[]
  after: Row[]
  barrierSessions: Row[]
  barrierPrepared: Row[]
  receiptInsert: number
}
type Faults = {
  /** Throw this error when the labelled statement runs. */
  at?: { label: Label; error: unknown }
  /** Reject AFTER the body resolved: the commit's outcome is unknown. */
  commit?: unknown
  /** Called when the body resolved and the commit is accepted (a stateful fake commits here). */
  onCommit?: () => void
}

const LABELS = new Map<string, Label>(Object.entries(SQL).map(([label, text]) => [text, label as Label]))

/** Answers only the reviewed statements, by identity; anything else fails the test. */
class FakeDatabase implements ReconciliationDatabase {
  readonly statements: Label[] = []
  readonly values: { label: Label; values: unknown[] }[] = []
  readonly options: ReconciliationTransactionOptions[] = []
  readonly outcomes: ('COMMIT' | 'ROLLBACK' | 'COMMIT_UNKNOWN')[] = []

  constructor(private readonly responses: () => Responses, private readonly faults: Faults = {}) {}

  private label(query: string): Label {
    if ((COMPLETE_RECONCILIATION_SETTINGS as readonly string[]).includes(query)) return 'setting'
    if (query === 'SET TRANSACTION READ ONLY') return 'read-only'
    if (query === "SET LOCAL statement_timeout = '5s'" || query === 'SET LOCAL row_security = off') return 'setting'
    const label = LABELS.get(query)
    if (label === undefined) throw new Error(`unreviewed statement: ${query.slice(0, 60)}`)
    return label
  }

  async $transaction<Result>(work: (tx: ReconciliationTx) => Promise<Result>,
    options: ReconciliationTransactionOptions): Promise<Result> {
    this.options.push(options)
    const responses = this.responses()
    let receiptReads = 0
    const run = (query: string, values: unknown[]): Label => {
      const label = this.label(query)
      this.statements.push(label)
      this.values.push({ label, values })
      if (this.faults.at?.label === label) throw this.faults.at.error
      return label
    }
    const tx: ReconciliationTx = {
      $executeRawUnsafe: async (query: string, ...values: unknown[]): Promise<number> => {
        const label = run(query, values)
        return label === 'receipt' ? responses.receiptInsert : 0
      },
      $queryRawUnsafe: async <Shape = unknown>(query: string, ...values: unknown[]): Promise<Shape> => {
        const label = run(query, values)
        if (label === 'receipts') {
          const read = responses.receipts[Math.min(receiptReads, responses.receipts.length - 1)]
          receiptReads += 1
          return read as Shape
        }
        if (label === 'setting' || label === 'read-only' || label === 'lock' || label === 'receipt') {
          throw new Error(`${label} is not a query`)
        }
        return responses[label] as Shape
      },
    }
    let result: Result
    try {
      result = await work(tx)
    } catch (error) {
      this.outcomes.push('ROLLBACK')
      throw error
    }
    if (this.faults.commit !== undefined) {
      this.faults.onCommit?.()
      this.outcomes.push('COMMIT_UNKNOWN')
      throw this.faults.commit
    }
    this.faults.onCommit?.()
    this.outcomes.push('COMMIT')
    return result
  }
}

const migrationRows = (): Row[] => COMPLETE_RECONCILIATION_MIGRATIONS.map(([name, checksum]) =>
  ({ migration_name: name, checksum, finished: true, rolled_back: false }))
const triggerRows = (): Row[] => COMPLETE_RECONCILIATION_TRIGGERS.map(pin => ({ key: triggerKey(pin) }))
const functionRows = (): Row[] => COMPLETE_RECONCILIATION_FUNCTIONS.map(pin => ({ key: functionKey(pin) }))
const retiredPairs = (count: number) => JSON.stringify(Array.from({ length: count }, (_, index) => ({
  organization_id: `00000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`,
  customer_tenant_id: `10000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`,
})))

/**
 * A consistent fixture: `withAuthority` current pairs with an authority (live,
 * dead or a predecessor's), `withoutAuthority` gap tenants, `orphans` live
 * orphans and one absent tombstone; pending appends split between them.
 */
function healthy(shape = { withAuthority: 3, withoutAuthority: 2, orphans: 1, tombstones: 1,
  pendingCurrent: 3, pendingOrphan: 1, pendingTombstone: 2 }): Responses {
  const tenants = shape.withAuthority + shape.withoutAuthority
  const authorities = shape.withAuthority + shape.orphans + shape.tombstones
  return {
    migrations: migrationRows(),
    triggers: triggerRows(),
    functions: functionRows(),
    scope: [{ authority_key: 'organization_id,customer_tenant_id', exact_pointer_key: 1, exact_source_index: 1,
      protocol_rls: 3 }],
    receipts: [[], [OWN_RECEIPT]],
    // The receipt's own transaction id, and the xmax of the snapshot that saw it.
    structure: [{ unauthorized: '0', live_orphans: '0', pending_without_authority: '0',
      receipt_xid: '1000', snapshot_xmax: '1005' }],
    before: [{ current_with_authority: `${shape.withAuthority}`, current_without_authority: `${shape.withoutAuthority}`,
      live_orphans: `${shape.orphans}`, absent_tombstones: `${shape.tombstones}`, tombstone_digest: 'digest-before',
      pending_missing: '0', pending_current: `${shape.pendingCurrent}`, pending_orphan: `${shape.pendingOrphan}`,
      pending_tombstone: `${shape.pendingTombstone}`,
      pending: `${shape.pendingCurrent + shape.pendingOrphan + shape.pendingTombstone}`, authorities: `${authorities}`,
      tenants: `${tenants}` }],
    rotate: [{ changed: `${shape.withAuthority}`, same_incarnation: '0', wrong_revision: '0',
      drained: `${shape.pendingCurrent}` }],
    insert: [{ changed: `${shape.withoutAuthority}` }],
    retire: [{ changed: `${shape.orphans}`, changed_incarnation: '0', wrong_revision: '0',
      drained: `${shape.pendingOrphan}`, retired_pairs: retiredPairs(shape.orphans) }],
    after: [{ unreconciled: '0', live_orphans: '0', pointers: '0', pending_missing: '0', pending_current: '0',
      pending: `${shape.pendingTombstone}`, authorities: `${authorities + shape.withoutAuthority}`, tenants: `${tenants}`,
      tombstone_digest: 'digest-before' }],
    barrierSessions: [{ fence: '1010', server_version_num: '160004', sessions: '[]' }],
    barrierPrepared: [{ prepared: '0' }],
    receiptInsert: 1,
  }
}

const withChanges = (change: (responses: Responses) => void) => () => {
  const responses = healthy()
  change(responses)
  return responses
}

const COMPLETED_ORDER: Label[] = ['setting', 'setting', 'setting', 'setting', 'lock', 'migrations', 'triggers',
  'functions', 'scope', 'receipts', 'before', 'rotate', 'insert', 'retire', 'after', 'receipt', 'receipts']

const noWrites = (database: FakeDatabase) =>
  assert.deepEqual(database.statements.filter(label => (WRITES as readonly string[]).includes(label)), [],
    'nothing is written, charged or receipted')

const lockUnavailable = () => Object.assign(new Error('could not obtain lock on relation'), { code: '55P03' })
/** The envelope the installed Prisma client raises for a raw statement the adapter rejected. */
const prismaRawError = (code: string) => Object.assign(new Error('Raw query failed.'), {
  code: 'P2010',
  meta: { driverAdapterError: { cause: { kind: 'postgres', code, originalCode: code } } },
})

// ---------------------------------------------------------------------------
// Pins, re-derived from the repository's own bytes
// ---------------------------------------------------------------------------

test('the twenty pinned migrations are exactly what the frozen manifest adds over released main, at its bytes', () => {
  const manifest = JSON.parse(readFileSync(UPGRADE_SOURCE_MANIFEST, 'utf8')) as {
    baselineCommit: string
    baselineFiles: { path: string; sha256: string }[]
    candidateFiles: { path: string; sha256: string }[]
  }
  assert.equal(manifest.baselineCommit, '8acedbf42fffa9e9933d454280a7567589c33507')
  const migrationOf = (files: { path: string; sha256: string }[]) => new Map(files
    .filter(file => /^backend\/prisma\/migrations\/\d{14}_[a-z0-9_]+\/migration\.sql$/.test(file.path))
    .map(file => [file.path.split('/')[3], file.sha256]))
  const released = migrationOf(manifest.baselineFiles)
  const candidate = migrationOf(manifest.candidateFiles)
  assert.equal(released.size, 81)
  assert.equal(candidate.size, 101)
  const added = [...candidate.keys()].filter(name => !released.has(name)).sort()
  assert.deepEqual(COMPLETE_RECONCILIATION_MIGRATIONS.map(([name]) => name), added,
    'an upgrade from released main applies exactly these, in this order')
  for (const [name, checksum] of COMPLETE_RECONCILIATION_MIGRATIONS) {
    assert.equal(candidate.get(name), checksum, `${name}: the manifest's reviewed bytes`)
    const bytes = readFileSync(`${MIGRATIONS_DIRECTORY}${name}/migration.sql`)
    assert.equal(createHash('sha256').update(bytes).digest('hex'), checksum, `${name}: the file's bytes`)
  }
  const present = readdirSync(MIGRATIONS_DIRECTORY).filter(name => /^\d{14}_/.test(name)).sort()
  assert.deepEqual(present, [...candidate.keys()].sort(), 'the tree holds exactly the 101 candidate migrations')
})

/** Every `public.tenant_health_*` function as its last definition leaves it (CREATE OR REPLACE resets its settings). */
function deriveFunctionKeys(): string[] {
  const normalizeType = (type: string) => {
    const collapsed = type.toLowerCase().split(/\s+/).filter(Boolean).join(' ')
    return ({ int8: 'bigint', int4: 'integer', int: 'integer', bool: 'boolean' } as Record<string, string>)[collapsed]
      ?? collapsed
  }
  const functions = new Map<string, { signature: string; language: string; definer: boolean; volatility: string;
    config: string[]; body: string }>()
  const names = readdirSync(MIGRATIONS_DIRECTORY).filter(name => /^\d{14}_/.test(name)).sort()
  for (const name of names) {
    const sql = readFileSync(`${MIGRATIONS_DIRECTORY}${name}/migration.sql`, 'utf8')
    type Event = { at: number; apply: () => void }
    const events: Event[] = []
    for (const match of sql.matchAll(/CREATE (?:OR REPLACE )?FUNCTION public\.(tenant_health_[a-z0-9_]+)\(/g)) {
      events.push({ at: match.index, apply: () => {
        let index = match.index + match[0].length
        let depth = 1
        while (depth > 0) {
          if (sql[index] === '(') depth += 1
          if (sql[index] === ')') depth -= 1
          index += 1
        }
        const args = sql.slice(match.index + match[0].length, index - 1)
        const opener = /\$([A-Za-z_]*)\$/.exec(sql.slice(index))
        assert.ok(opener, `${match[1]}: a dollar-quoted body`)
        const header = sql.slice(index, index + opener.index)
        const bodyStart = index + opener.index + opener[0].length
        const bodyEnd = sql.indexOf(opener[0], bodyStart)
        const identity = args.split(',').map(part => part.trim()).filter(Boolean).map(part => {
          const [argument, ...type] = part.replace(/\s+DEFAULT\s+[\s\S]*$/i, '').split(/\s+/)
          return `${argument} ${normalizeType(type.join(' '))}`
        })
        const language = /LANGUAGE\s+([a-z]+)/i.exec(header)
        assert.ok(language, `${match[1]}: a language`)
        functions.set(match[1], {
          signature: `public.${match[1]}(${identity.join(', ')})`,
          language: language[1].toLowerCase(),
          definer: /SECURITY DEFINER/.test(header),
          volatility: /\bIMMUTABLE\b/.test(header) ? 'i' : /\bSTABLE\b/.test(header) ? 's' : 'v',
          config: [...header.matchAll(/^\s*SET\s+([a-z_]+\s*=\s*[^\n]+?)\s*$/gm)]
            .map(setting => setting[1].replace(/\s+/g, '')),
          body: sql.slice(bodyStart, bodyEnd),
        })
      } })
    }
    for (const match of sql.matchAll(/ALTER FUNCTION public\.(tenant_health_[a-z0-9_]+)\(([^)]*)\)\s*SET\s+([a-z_]+)\s*=\s*([^;\n]+);/g)) {
      events.push({ at: match.index, apply: () => {
        const existing = functions.get(match[1])
        assert.ok(existing, `${match[1]}: altered after it exists`)
        existing.config = [...existing.config.filter(setting => !setting.startsWith(`${match[3]}=`)),
          `${match[3]}=${match[4].replace(/\s+/g, '')}`]
      } })
    }
    for (const match of sql.matchAll(/DROP FUNCTION (?:IF EXISTS )?public\.(tenant_health_[a-z0-9_]+)\(/g)) {
      events.push({ at: match.index, apply: () => { functions.delete(match[1]) } })
    }
    for (const event of events.sort((left, right) => left.at - right.at)) event.apply()
  }
  return [...functions.values()].map(fn => functionKey([fn.signature, fn.language, fn.definer, fn.volatility,
    [...fn.config].sort().join(';'), createHash('sha256').update(fn.body, 'utf8').digest('hex')])).sort()
}

test('every tenant_health function pin is the final definition the migrations leave, body hash included', () => {
  const derived = deriveFunctionKeys()
  assert.equal(derived.length, 18)
  assert.deepEqual([...COMPLETE_RECONCILIATION_FUNCTIONS.map(functionKey)].sort(), derived)
})

type TriggerPin = Parameters<typeof triggerKey>[0]

/** Every `tenant_health_*` trigger the migrations leave, with its enable mode. */
function deriveTriggerKeys(): string[] {
  const statement = new RegExp([
    String.raw`(CREATE(?: OR REPLACE)? TRIGGER\s+(tenant_health_\w+)\s+(BEFORE|AFTER)\s+([\s\S]+?)\s+ON\s+public\.(\w+)\s+([\s\S]*?)EXECUTE FUNCTION\s+public\.(\w+)\(\)\s*;)`,
    String.raw`(DROP TRIGGER(?: IF EXISTS)?\s+(tenant_health_\w+)\s+ON\s+public\.(\w+))`,
    String.raw`(ALTER TABLE\s+public\.(\w+)\s+(ENABLE ALWAYS|ENABLE REPLICA|ENABLE|DISABLE)\s+TRIGGER\s+(tenant_health_\w+))`,
  ].join('|'), 'g')
  const triggers = new Map<string, TriggerPin>()
  const names = readdirSync(MIGRATIONS_DIRECTORY).filter(name => /^\d{14}_/.test(name)).sort()
  for (const name of names) {
    const sql = readFileSync(`${MIGRATIONS_DIRECTORY}${name}/migration.sql`, 'utf8').replace(/--[^\n]*/g, '')
    for (const match of sql.matchAll(statement)) {
      if (match[1] !== undefined) {
        const rest = match[6].split(/\s+/).join(' ')
        const events = match[4].split(/\s+/).join(' ').split(' OR ') as TriggerPin[4] extends readonly (infer E)[]
          ? E[] : never
        triggers.set(`${match[5]}|${match[2]}`, [match[5], match[2], match[3] as 'BEFORE' | 'AFTER',
          rest.includes('FOR EACH ROW') ? 'ROW' : 'STATEMENT', events, `public.${match[7]}()`,
          /OLD TABLE AS (\w+)/.exec(rest)?.[1] ?? null, /NEW TABLE AS (\w+)/.exec(rest)?.[1] ?? null, 'O'])
      } else if (match[8] !== undefined) {
        triggers.delete(`${match[10]}|${match[9]}`)
      } else {
        const key = `${match[12]}|${match[14]}`
        const existing = triggers.get(key)
        assert.ok(existing, `${key}: enabled after it exists`)
        const mode = ({ 'ENABLE ALWAYS': 'A', ENABLE: 'O' } as Record<string, 'A' | 'O'>)[match[13]]
        assert.ok(mode, `${key}: only ENABLE and ENABLE ALWAYS are modelled`)
        triggers.set(key, [existing[0], existing[1], existing[2], existing[3], existing[4], existing[5], existing[6],
          existing[7], mode])
      }
    }
  }
  return [...triggers.values()].map(triggerKey).sort()
}

test('every tenant_health trigger pin is what the migrations leave, enable mode included', () => {
  const derived = deriveTriggerKeys()
  assert.equal(derived.length, 40)
  assert.equal(derived.filter(key => key.includes('|tenant_health_refuse_truncate|')).length, 12)
  assert.ok(derived.filter(key => key.includes('|tenant_health_refuse_truncate|')).every(key => key.includes('|A|')),
    'every truncate refusal fires ALWAYS')
  assert.deepEqual([...COMPLETE_RECONCILIATION_TRIGGERS.map(triggerKey)].sort(), derived)
})

test('the boundary locks every table that carries a tenant_health trigger, once, in the fixed order', () => {
  const lock = SQL.lock
  assert.match(lock, /^LOCK TABLE [\s\S]+\n  IN EXCLUSIVE MODE NOWAIT$/)
  const locked = lock.replace(/^LOCK TABLE /, '').replace(/\s+IN EXCLUSIVE MODE NOWAIT$/, '').split(', ')
  assert.deepEqual(locked, COMPLETE_RECONCILIATION_LOCK_ORDER.map(table => `public.${table}`))
  assert.equal(new Set(locked).size, 13)
  const triggered = new Set(COMPLETE_RECONCILIATION_TRIGGERS.map(([table]) => table))
  assert.deepEqual([...triggered].sort(), [...COMPLETE_RECONCILIATION_LOCK_ORDER].sort(),
    'the locked set is exactly the participating set: the parent, the eight appending sources, the protocol tables')
  // Parent before child, sources before the protocol tables they append to.
  const position = (table: string) => COMPLETE_RECONCILIATION_LOCK_ORDER.indexOf(table as never)
  assert.ok(position('organizations') < position('customer_tenants'))
  for (const source of ['directory_audit_logs', 'sync_states', 'tenant_entra_snapshots', 'tenant_connections',
    'tenant_licenses', 'tenant_collection_field_states', 'm365_activity_subscriptions']) {
    assert.ok(position('customer_tenants') < position(source) && position(source) < position('tenant_health_snapshots'),
      source)
  }
  assert.ok(position('tenant_health_source_invalidations') < position('tenant_health_source_authorities'))
  assert.equal(position('tenant_health_reconciliation_generations'), 12, 'the receipt table last')
})

// ---------------------------------------------------------------------------
// What the statements are, read as text (the physical suite proves the rows)
// ---------------------------------------------------------------------------

test('every revision increase the module writes is charged against the headroom floor; nothing resets to 1', () => {
  const assignments = [...MODULE_SOURCE.matchAll(/\bsource_revision\s*=\s*([^\n]+)/g)].map(match => match[1].trim())
  assert.deepEqual(assignments, [
    'authority.source_revision + public.tenant_health_charge_headroom_unit(',
    'authority.source_revision + public.tenant_health_charge_headroom_unit(',
  ], 'exactly two revision writes, both charged, both relative to the existing revision')
  assert.doesNotMatch(MODULE_SOURCE, /source_revision\s*=\s*1\b/)
  assert.doesNotMatch(MODULE_SOURCE, /ON CONFLICT/, 'an insert conflict aborts instead of resetting a row')
  // The floor the charge reads is the reviewed one.
  const floor = COMPLETE_RECONCILIATION_MIGRATIONS.find(([name]) => name.endsWith('_tenant_health_fold_headroom_floor'))
  assert.ok(floor)
  const bytes = readFileSync(`${MIGRATIONS_DIRECTORY}${floor[0]}/migration.sql`)
  assert.equal(createHash('sha256').update(bytes).digest('hex'), floor[1])
})

test('rotation covers every current pair whatever its liveness; insertion fills only missing pairs at revision 1', () => {
  const rotate = SQL.rotate
  assert.match(rotate, /current_pair AS \(\n\s+SELECT tenant\.organization_id, tenant\.id AS customer_tenant_id\n\s+FROM public\.customer_tenants AS tenant\n\s+\)/,
    'every current tenant, unfiltered')
  const rotation = rotate.slice(rotate.indexOf('rotated AS ('), rotate.indexOf('RETURNING', rotate.indexOf('rotated AS (')))
  assert.doesNotMatch(rotation, /WHERE[\s\S]*\blive\b/, 'no liveness filter: dead and predecessor authorities rotate too')
  assert.match(rotation, /SET incarnation = gen_random_uuid\(\)/)
  assert.match(rotation, /live = true/)
  assert.match(rotation, /current_snapshot_id = NULL/)
  assert.match(rotation, /\+ COALESCE\(counted\.appended, 0::bigint\)/, 'drained appends are folded, not lost')
  assert.match(rotate, /DELETE FROM public\.tenant_health_source_invalidations[\s\S]+USING current_pair/)

  const insert = SQL.insert
  assert.match(insert, /gen_random_uuid\(\), 1, true, NULL, 0/)
  assert.match(insert, /WHERE NOT EXISTS \(SELECT 1 FROM public\.tenant_health_source_authorities AS authority\n\s+WHERE authority\.organization_id = tenant\.organization_id\n\s+AND authority\.customer_tenant_id = tenant\.id\)/)
})

test('retirement touches only LIVE orphans and keeps their incarnation; absent tombstones are never matched', () => {
  const retire = SQL.retire
  assert.match(retire, /WHERE authority\.live AND NOT EXISTS \(SELECT 1 FROM public\.customer_tenants AS tenant/)
  const update = retire.slice(retire.indexOf('retired AS ('), retire.indexOf('RETURNING', retire.indexOf('retired AS (')))
  assert.doesNotMatch(update, /incarnation\s*=/, 'a retired orphan keeps its identity')
  assert.match(update, /live = false/)
  assert.match(update, /current_snapshot_id = NULL/)
  // Only rows THIS statement retired are returned, from its own RETURNING.
  assert.match(retire, /'organization_id', retired\.organization_id, 'customer_tenant_id', retired\.customer_tenant_id\)\n\s+ORDER BY retired\.organization_id, retired\.customer_tenant_id\), '\[\]'::jsonb\)::text AS retired_pairs\n\s+FROM retired\n/)
})

/** The one balanced `(SELECT COALESCE(md5(string_agg(...` expression in a statement. */
function tombstoneDigestOf(statement: string): string {
  const head = '(SELECT COALESCE(pg_catalog.md5(pg_catalog.string_agg('
  const start = statement.indexOf(head)
  assert.ok(start >= 0, 'the statement carries the tombstone digest')
  assert.equal(statement.indexOf(head, start + 1), -1, 'exactly one digest')
  let depth = 0
  for (let index = start; index < statement.length; index += 1) {
    if (statement[index] === '(') depth += 1
    if (statement[index] === ')') depth -= 1
    if (depth === 0) return statement.slice(start, index + 1)
  }
  throw new Error('unbalanced digest')
}

test('the tombstone digest covers every dead absent authority WITH its ordered late appends, on both sides', () => {
  const before = tombstoneDigestOf(SQL.before)
  const after = tombstoneDigestOf(SQL.after)
  for (const [side, digest] of [['before', before], ['after', after]] as const) {
    // Each authority row, then its OWN pending appends in id order: a late
    // append on a tombstone that is lost, added or reordered changes the digest.
    assert.match(digest, /pg_catalog\.to_jsonb\(authority\)::text \|\| '#' \|\| COALESCE\(\(\n\s+SELECT pg_catalog\.string_agg\(pg_catalog\.to_jsonb\(invalidation\)::text, ',' ORDER BY invalidation\.id\)\n\s+FROM public\.tenant_health_source_invalidations AS invalidation\n\s+WHERE authority\.organization_id = invalidation\.organization_id\n\s+AND authority\.customer_tenant_id = invalidation\.customer_tenant_id\), ''\)/,
      `${side}: every authority with its own appends, in id order`)
    assert.match(digest, /'\|' ORDER BY authority\.organization_id, authority\.customer_tenant_id\)\), ''\)/,
      `${side}: authorities in key order`)
    assert.match(digest, /FROM public\.tenant_health_source_authorities AS authority\n\s+WHERE NOT authority\.live\n\s+AND NOT EXISTS \(SELECT 1 FROM public\.customer_tenants AS tenant WHERE tenant\.organization_id = authority\.organization_id\n\s+AND tenant\.id = authority\.customer_tenant_id\)/,
      `${side}: dead authorities with no current tenant, and nothing else`)
  }
  // The two sides are the SAME expression; `after` adds exactly one predicate,
  // which removes exactly the pairs this run retired (they were live before,
  // so outside `before`, and are dead and absent after).
  assert.ok(after.startsWith(before.slice(0, -1)), 'after extends before')
  assert.ok(after.endsWith(')'))
  assert.match(after.slice(before.length - 1, -1),
    /^\n\s+AND NOT EXISTS \(SELECT 1 FROM pg_catalog\.jsonb_to_recordset\(\$1::text::jsonb\)\n\s+AS retired\(organization_id uuid, customer_tenant_id uuid\)\n\s+WHERE authority\.organization_id = retired\.organization_id\n\s+AND authority\.customer_tenant_id = retired\.customer_tenant_id\)$/)
  assert.equal(SQL.after.split('$1').length - 1, 1, '$1 appears only in that exclusion')
  assert.ok(!SQL.before.includes('$1'), 'before excludes nothing')
})

test('the exclusion is fed exactly the retired pairs this run returned, and a changed digest rolls back', async () => {
  const pairs = JSON.stringify([
    { organization_id: '00000000-0000-4000-8000-00000000000a', customer_tenant_id: '10000000-0000-4000-8000-00000000000b' },
    { organization_id: '00000000-0000-4000-8000-00000000000c', customer_tenant_id: '10000000-0000-4000-8000-00000000000d' },
  ])
  const two = new FakeDatabase(() => {
    const responses = healthy({ withAuthority: 3, withoutAuthority: 2, orphans: 2, tombstones: 1,
      pendingCurrent: 3, pendingOrphan: 1, pendingTombstone: 2 })
    responses.retire[0].retired_pairs = pairs
    return responses
  })
  assert.equal((await attemptCompleteReconciliation(two)).outcome, 'completed')
  const afterCall = two.values.filter(call => call.label === 'after')
  assert.equal(afterCall.length, 1)
  assert.equal(afterCall[0].values.length, 1)
  assert.equal(afterCall[0].values[0], pairs, 'verbatim, not re-encoded')

  const none = new FakeDatabase(() => healthy({ withAuthority: 3, withoutAuthority: 2, orphans: 0, tombstones: 1,
    pendingCurrent: 3, pendingOrphan: 0, pendingTombstone: 2 }))
  assert.equal((await attemptCompleteReconciliation(none)).outcome, 'completed')
  assert.deepEqual(none.values.find(call => call.label === 'after')?.values, ['[]'])

  // A late append on a tombstone lost, reordered or added changes the digest.
  const moved = new FakeDatabase(withChanges(r => { r.after[0].tombstone_digest = 'digest-after' }))
  assert.deepEqual(await attemptCompleteReconciliation(moved),
    { outcome: 'refused', reason: 'INVARIANT_FAILED', detail: ['absent_tombstones_preserved'] })
  assert.deepEqual(moved.outcomes, ['ROLLBACK'])
  assert.ok(!moved.statements.includes('receipt'), 'no receipt')
})

// ---------------------------------------------------------------------------
// Decisions and outcomes
// ---------------------------------------------------------------------------

test('a consistent database completes: settings, one lock, prerequisites, receipt decision, repair, invariants, receipt', async () => {
  const database = new FakeDatabase(() => healthy())
  const result = await attemptCompleteReconciliation(database)
  assert.deepEqual(result, { outcome: 'completed', generation: GENERATION, fingerprint: FINGERPRINT,
    counts: { rotated: 3n, inserted: 2n, retired: 1n, drained: 4n, preservedTombstones: 1n,
      preservedTombstoneAppends: 2n } })
  assert.deepEqual(database.statements, COMPLETED_ORDER)
  assert.deepEqual(database.options, [COMPLETE_RECONCILIATION_TRANSACTION])
  assert.deepEqual(COMPLETE_RECONCILIATION_TRANSACTION,
    { isolationLevel: 'ReadCommitted', maxWait: 2_000, timeout: 20_000 })
  assert.deepEqual(database.outcomes, ['COMMIT'])
  assert.deepEqual(database.values.find(call => call.label === 'receipt')?.values, [GENERATION, FINGERPRINT])
  assert.deepEqual(database.values.find(call => call.label === 'migrations')?.values,
    [COMPLETE_RECONCILIATION_MIGRATIONS.map(([name]) => name)])
  assert.deepEqual(database.values.find(call => call.label === 'after')?.values, [retiredPairs(1)])
})

test('the receipt generation is new, valid for the receipt table, and fingerprints every pin, setting and statement', () => {
  assert.match(GENERATION, /^[a-z0-9][a-z0-9._-]{0,119}$/)
  assert.equal(GENERATION, 'haw70-complete-reconciliation-r2', 'a new generation: an r1 receipt is foreign')
  assert.notEqual(GENERATION, HISTORICAL_RECONCILIATION_GENERATION)
  assert.equal(HISTORICAL_RECONCILIATION_GENERATION, 'experimental-haw70-lifecycle-audit-v2',
    'the experimental v2 generation is untouched')
  assert.match(FINGERPRINT, /^[0-9a-f]{64}$/)
  const recomputed = createHash('sha256').update(JSON.stringify({
    generation: GENERATION,
    migrations: COMPLETE_RECONCILIATION_MIGRATIONS,
    triggers: COMPLETE_RECONCILIATION_TRIGGERS.map(triggerKey),
    functions: COMPLETE_RECONCILIATION_FUNCTIONS.map(functionKey),
    scope: { authorityKey: 'organization_id,customer_tenant_id', exactPointerKey: 1, exactSourceIndex: 1, protocolRls: 3 },
    settings: COMPLETE_RECONCILIATION_SETTINGS,
    transaction: COMPLETE_RECONCILIATION_TRANSACTION,
    sql: SQL,
    receipts: 'none: reconcile; exact alone: already_completed after structure; own mismatch or any foreign: refuse',
    pending: 'missing authority: refuse; current pair: fold; live orphan: fold and retire; absent tombstone: preserve',
    appendingSources: COMPLETE_RECONCILIATION_APPENDING_SOURCES,
    admission: 'supported writers only (no snapshot import), declared by the deployment;'
      + ' mark: receipt xmin widened below the seeing snapshot xmax;'
      + ' every other session in this database, one sample each: backend_xmin above mark clears,'
      + ' absent clears where the server shows backend_xmin to every caller (PostgreSQL 16) or with the statistics'
      + ' privilege, absent otherwise unknown, else older;'
      + ' then every prepared transaction in this database waits; unknown before waiting before passed',
  })).digest('hex')
  assert.equal(FINGERPRINT, recomputed)
})

test('only the lock statement\'s own lock-unavailable error defers, in every envelope, after a full rollback', async () => {
  const envelopes: [string, unknown][] = [
    ['direct pg error', lockUnavailable()],
    ['Prisma raw wrapper, nested code and originalCode', prismaRawError('55P03')],
    ['Prisma raw wrapper, nested originalCode only', Object.assign(new Error('Raw query failed.'),
      { code: 'P2010', meta: { driverAdapterError: { cause: { kind: 'postgres', originalCode: '55P03' } } } })],
    ['Prisma raw wrapper, meta.code', Object.assign(new Error('Raw query failed.'), { code: 'P2010', meta: { code: '55P03' } })],
    ['bare adapter error', Object.assign(new Error('x'), { name: 'DriverAdapterError',
      cause: { kind: 'postgres', code: '55P03', originalCode: '55P03' } })],
    ['the same code in every place', Object.assign(new Error('x'), { code: '55P03',
      meta: { code: '55P03', driverAdapterError: { cause: { code: '55P03', originalCode: '55P03' } } } })],
  ]
  for (const [label, error] of envelopes) {
    const database = new FakeDatabase(() => healthy(), { at: { label: 'lock', error } })
    assert.deepEqual(await attemptCompleteReconciliation(database), { outcome: 'deferred', reason: 'source_lock_unavailable' },
      label)
    assert.deepEqual(database.statements, ['setting', 'setting', 'setting', 'setting', 'lock'], label)
    assert.deepEqual(database.outcomes, ['ROLLBACK'], label)
  }
  // The same code from any later statement is a failure, never a deferral:
  // under the held locks no wait is expected, so one is not "contention".
  for (const label of ['migrations', 'receipts', 'before', 'rotate', 'insert', 'retire', 'after', 'receipt'] as const) {
    const database = new FakeDatabase(() => healthy(), { at: { label, error: prismaRawError('55P03') } })
    assert.deepEqual(await attemptCompleteReconciliation(database), { outcome: 'failed', code: '55P03' }, label)
    assert.deepEqual(database.outcomes, ['ROLLBACK'])
  }
  // At the lock: an AMBIGUOUS error (two different codes), a missing code, a
  // wrapper code alone, and any other code fail; none of them defers.
  const failing: [string, unknown, string | null][] = [
    ['ambiguous: wrapper says 55P03, the driver another code', Object.assign(new Error('x'), { code: 'P2010',
      meta: { code: '55P03', driverAdapterError: { cause: { kind: 'postgres', code: '40001', originalCode: '40001' } } } }),
    null],
    ['ambiguous: direct and nested differ', Object.assign(new Error('x'), { code: '55P03',
      cause: { originalCode: '57014' } }), null],
    ['no code anywhere', new Error('could not obtain lock'), null],
    ['the wrapper code alone', Object.assign(new Error('Raw query failed.'), { code: 'P2010' }), null],
    ['a socket failure', Object.assign(new Error('x'), { name: 'DriverAdapterError', cause: { kind: 'ConnectionClosed' } }),
      null],
    ['a missing privilege', prismaRawError('42501'), '42501'],
  ]
  for (const [label, error, code] of failing) {
    const database = new FakeDatabase(() => healthy(), { at: { label: 'lock', error } })
    assert.deepEqual(await attemptCompleteReconciliation(database), { outcome: 'failed', code }, label)
    assert.deepEqual(database.outcomes, ['ROLLBACK'], label)
  }
})

test('every unverified prerequisite refuses before anything is written, naming objects only', async () => {
  const pinned = (name: string) => COMPLETE_RECONCILIATION_MIGRATIONS.findIndex(([migration]) => migration === name)
  const tombstone = '20261113021500_tenant_health_tenant_deletion_tombstone'
  const cases: [string, (responses: Responses) => void, string, string][] = [
    ['a missing history row', r => { r.migrations.splice(pinned(tombstone), 1) }, 'MIGRATIONS_UNVERIFIED',
      `unverified:${tombstone}`],
    ['another checksum', r => { r.migrations[pinned(tombstone)].checksum = '0'.repeat(64) }, 'MIGRATIONS_UNVERIFIED',
      `unverified:${tombstone}`],
    ['a second applied row', r => { r.migrations.push({ ...r.migrations[pinned(tombstone)] }) }, 'MIGRATIONS_UNVERIFIED',
      `unverified:${tombstone}`],
    ['a rolled-back row beside the applied one', r => {
      r.migrations.push({ ...r.migrations[pinned(tombstone)], finished: false, rolled_back: true })
    }, 'MIGRATIONS_UNVERIFIED', `unverified:${tombstone}`],
    ['only a rolled-back row', r => {
      r.migrations[pinned(tombstone)] = { ...r.migrations[pinned(tombstone)], rolled_back: true }
    }, 'MIGRATIONS_UNVERIFIED', `unverified:${tombstone}`],
    ['an unfinished later migration', r => {
      r.migrations.push({ migration_name: '20261219000000_later', checksum: 'f'.repeat(64), finished: false,
        rolled_back: false })
    }, 'MIGRATIONS_UNVERIFIED', 'unfinished:20261219000000_later'],
    ['a missing trigger', r => { r.triggers.splice(3, 1) }, 'TRIGGERS_UNVERIFIED', 'missing:'],
    ['a disabled trigger', r => {
      r.triggers[0] = { key: String(r.triggers[0].key).replace('|O|args=', '|D|args=') }
    }, 'TRIGGERS_UNVERIFIED', 'unexpected:'],
    ['a conditional trigger', r => {
      r.triggers[1] = { key: String(r.triggers[1].key).replace('when=none', 'when=present') }
    }, 'TRIGGERS_UNVERIFIED', 'unexpected:'],
    ['an extra trigger', r => {
      r.triggers.push({ key: 'public.tenant_licenses|tenant_health_shadow|4|public.f()||||O|args=0|when=none|columns=none|constraint=none' })
    }, 'TRIGGERS_UNVERIFIED', 'unexpected:public.tenant_licenses|tenant_health_shadow'],
    ['a replaced function body', r => {
      r.functions[0] = { key: String(r.functions[0].key).replace(/[0-9a-f]{64}$/, '0'.repeat(64)) }
    }, 'FUNCTIONS_UNVERIFIED', 'missing:'],
    ['a security-definer flip', r => {
      r.functions[2] = { key: String(r.functions[2].key).replace('|false|', '|true|') }
    }, 'FUNCTIONS_UNVERIFIED', 'unexpected:'],
    ['an extra function', r => {
      r.functions.push({ key: 'public.tenant_health_shadow()|sql|false|v||'.concat('0'.repeat(64)) })
    }, 'FUNCTIONS_UNVERIFIED', 'unexpected:public.tenant_health_shadow()|sql'],
    ['another authority key', r => { r.scope[0].authority_key = 'customer_tenant_id' }, 'SCOPE_UNVERIFIED', 'authority_key'],
    ['an invalid exact-source index', r => { r.scope[0].exact_source_index = 0 }, 'SCOPE_UNVERIFIED', 'exact_source_index'],
    ['an immediate pointer key', r => { r.scope[0].exact_pointer_key = 0 }, 'SCOPE_UNVERIFIED', 'exact_pointer_key'],
    ['row security off a protocol table', r => { r.scope[0].protocol_rls = 2 }, 'SCOPE_UNVERIFIED', 'protocol_rls'],
  ]
  for (const [label, change, reason, detail] of cases) {
    const database = new FakeDatabase(withChanges(change))
    const result = await attemptCompleteReconciliation(database)
    assert.equal(result.outcome, 'refused', label)
    assert.ok(result.outcome === 'refused')
    assert.equal(result.reason, reason, label)
    assert.ok(result.detail.some(entry => entry.startsWith(detail)), `${label}: ${result.detail.join(',')}`)
    assert.ok(result.detail.every(entry => !/[0-9a-f]{64}/.test(entry)), `${label}: names only, never a digest`)
    noWrites(database)
    assert.deepEqual(database.outcomes, ['ROLLBACK'], label)
  }
})

test('the receipt table decides: absent reconciles, exact alone is credited only with its state, anything else refuses', async () => {
  const foreign = { generation: HISTORICAL_RECONCILIATION_GENERATION, fingerprint: 'a'.repeat(64) }
  const cases: [string, Row[], Row, string][] = [
    ['the experimental v2 receipt alone', [foreign], {}, 'FOREIGN_GENERATION'],
    ['v2 beside this generation\'s exact receipt', [OWN_RECEIPT, foreign], {}, 'FOREIGN_GENERATION'],
    ['this generation with another fingerprint', [{ generation: GENERATION, fingerprint: 'b'.repeat(64) }], {},
      'GENERATION_MISMATCH'],
    ['two rows for this generation', [OWN_RECEIPT, OWN_RECEIPT], {}, 'RECEIPT_UNVERIFIED'],
    ['the exact receipt over an unauthorized tenant', [OWN_RECEIPT], { unauthorized: '1' }, 'COMPLETED_STATE_DIVERGED'],
    ['the exact receipt over a live orphan', [OWN_RECEIPT], { live_orphans: '1' }, 'COMPLETED_STATE_DIVERGED'],
    ['the exact receipt over an append with no authority row', [OWN_RECEIPT], { pending_without_authority: '2' },
      'COMPLETED_STATE_DIVERGED'],
  ]
  for (const [label, receipts, structure, reason] of cases) {
    const database = new FakeDatabase(withChanges(r => {
      r.receipts = [receipts]
      r.structure = [{ ...r.structure[0], ...structure }]
    }))
    const result = await attemptCompleteReconciliation(database)
    assert.equal(result.outcome, 'refused', label)
    assert.ok(result.outcome === 'refused')
    assert.equal(result.reason, reason, label)
    noWrites(database)
    assert.deepEqual(database.outcomes, ['ROLLBACK'])
  }
  const exact = new FakeDatabase(withChanges(r => { r.receipts = [[OWN_RECEIPT]] }))
  assert.deepEqual(await attemptCompleteReconciliation(exact),
    { outcome: 'already_completed', generation: GENERATION, fingerprint: FINGERPRINT })
  noWrites(exact)
  assert.deepEqual(exact.statements.slice(-2), ['receipts', 'structure'], 'credited only after the structure re-read')
})

test('only an append with NO authority row is ambiguous; a dead authority\'s late append is admitted', async () => {
  const missing = new FakeDatabase(withChanges(r => {
    r.before[0].pending_missing = '1'
    r.before[0].pending = String(Number(r.before[0].pending) + 1)
  }))
  assert.deepEqual(await attemptCompleteReconciliation(missing),
    { outcome: 'refused', reason: 'PENDING_WITHOUT_AUTHORITY', detail: [] })
  noWrites(missing)
  // FIRST RUN over absent tombstones carrying late appends (an append that
  // committed after the deletion's drain): admitted, left pending, counted.
  const lateOnly = new FakeDatabase(() => healthy({ withAuthority: 1, withoutAuthority: 0, orphans: 0, tombstones: 3,
    pendingCurrent: 0, pendingOrphan: 0, pendingTombstone: 5 }))
  assert.deepEqual(await attemptCompleteReconciliation(lateOnly), { outcome: 'completed', generation: GENERATION,
    fingerprint: FINGERPRINT, counts: { rotated: 1n, inserted: 0n, retired: 0n, drained: 0n, preservedTombstones: 3n,
      preservedTombstoneAppends: 5n } })
  // POST-RECEIPT: the same late appends neither block crediting the receipt nor verification.
  const credited = new FakeDatabase(withChanges(r => { r.receipts = [[OWN_RECEIPT]] }))
  assert.equal((await attemptCompleteReconciliation(credited)).outcome, 'already_completed')
  const verified = new FakeDatabase(withChanges(r => { r.receipts = [[OWN_RECEIPT]] }))
  assert.equal((await verifyCompleteReconciliation(verified)).state, 'ready')
})

test('the classes are defined by authority EXISTENCE, not liveness; a dead current pair\'s appends fold on reuse', () => {
  // Missing means no authority row at all, in the admission check and in the post-receipt structure.
  for (const statement of [SQL.before, SQL.after, SQL.structure]) {
    assert.match(statement, /WHERE NOT EXISTS \(SELECT 1 FROM public\.tenant_health_source_authorities AS authority\n\s+WHERE authority\.organization_id = invalidation\.organization_id\n\s+AND authority\.customer_tenant_id = invalidation\.customer_tenant_id\)\)::text AS pending_(?:missing|without_authority)/)
  }
  assert.doesNotMatch(SQL.structure, /authority\.live\)\)::text AS pending/, 'a dead authority\'s append is never divergence')
  // SAME ID: a current tenant whose authority is DEAD (deleted, then re-created
  // before the insert trigger existed) carries its late appends in the current
  // class, and rotation drains and folds them: R + 1 + appended, as reuse does.
  assert.match(SQL.before, /WHERE EXISTS \(SELECT 1 FROM public\.tenant_health_source_authorities AS authority\n\s+WHERE authority\.organization_id = invalidation\.organization_id\n\s+AND authority\.customer_tenant_id = invalidation\.customer_tenant_id\) AND EXISTS \(SELECT 1 FROM public\.customer_tenants AS tenant/)
  assert.match(SQL.before, /AND NOT authority\.live\)\n\s+AND NOT EXISTS \(SELECT 1 FROM public\.customer_tenants AS tenant\n\s+WHERE tenant\.organization_id = invalidation\.organization_id\n\s+AND tenant\.id = invalidation\.customer_tenant_id\)\)::text AS pending_tombstone/)
  // A tombstone's digest carries its own pending rows, so a lost or folded late append is detected.
  for (const statement of [SQL.before, SQL.after]) {
    assert.match(statement, /pg_catalog\.to_jsonb\(authority\)::text \|\| '#' \|\| COALESCE\(\(\n\s+SELECT pg_catalog\.string_agg\(pg_catalog\.to_jsonb\(invalidation\)::text, ',' ORDER BY invalidation\.id\)/)
  }
  // Retirement drains only orphans that are LIVE; a dead tombstone's appends are never in its DELETE.
  assert.match(SQL.retire, /orphan AS \(\n\s+SELECT authority\.organization_id, authority\.customer_tenant_id\n\s+FROM public\.tenant_health_source_authorities AS authority\n\s+WHERE authority\.live AND NOT EXISTS/)
  assert.match(SQL.retire, /DELETE FROM public\.tenant_health_source_invalidations AS invalidation\n\s+USING orphan/)
})

test('every post-condition is checked before the receipt, and any miss rolls the whole repair back', async () => {
  const cases: [string, (responses: Responses) => void, string][] = [
    ['tenants do not partition', r => { r.before[0].tenants = '6' }, 'tenant_partition'],
    ['a pair not rotated', r => { r.rotate[0].changed = '2' }, 'rotated_count'],
    ['an incarnation kept', r => { r.rotate[0].same_incarnation = '1' }, 'rotated_incarnation'],
    ['a revision not advanced by exactly 1 + drained', r => { r.rotate[0].wrong_revision = '1' }, 'rotated_revision'],
    ['a gap tenant not filled', r => { r.insert[0].changed = '1' }, 'inserted_count'],
    ['an orphan not retired', r => { r.retire[0].changed = '0' }, 'retired_count'],
    ['an orphan re-identified', r => { r.retire[0].changed_incarnation = '1' }, 'retired_incarnation'],
    ['an orphan revision not advanced', r => { r.retire[0].wrong_revision = '1' }, 'retired_revision'],
    ['an unreadable retired list', r => { r.retire[0].retired_pairs = '{}' }, 'retired_pairs'],
    ['a current pair\'s append not folded', r => { r.rotate[0].drained = '2' }, 'rotated_drained'],
    ['an orphan\'s append not folded', r => { r.retire[0].drained = '0' }, 'retired_drained'],
    ['the pending classes do not partition', r => { r.before[0].pending = '7' }, 'pending_partition'],
    ['a current append survives', r => { r.after[0].pending_current = '1' }, 'current_appends_folded'],
    ['an append without authority appears', r => { r.after[0].pending_missing = '1' }, 'no_unauthorized_append'],
    ['a tombstone\'s late append lost', r => { r.after[0].pending = '1' }, 'tombstone_appends_preserved'],
    ['a current pair left unreconciled', r => { r.after[0].unreconciled = '1' }, 'current_pairs_reconciled'],
    ['a live orphan left', r => { r.after[0].live_orphans = '1' }, 'no_live_orphan'],
    ['a pointer survives', r => { r.after[0].pointers = '1' }, 'no_pointer_survives'],
    ['an authority appeared or vanished', r => { r.after[0].authorities = '9' }, 'authority_count'],
    ['a tenant appeared', r => { r.after[0].tenants = '6' }, 'tenant_count'],
    ['an absent tombstone changed', r => { r.after[0].tombstone_digest = 'digest-after' }, 'absent_tombstones_preserved'],
    ['the receipt insert wrote nothing', r => { r.receiptInsert = 0 }, 'receipt_inserted'],
    ['a non-canonical count', r => { r.before[0].pending = '04' }, 'unreadable:pending'],
    ['a numeric count', r => { r.insert[0].changed = 2 as unknown as string }, 'unreadable:inserted'],
    ['a two-row statement', r => { r.after = [r.after[0], r.after[0]] }, 'rows:after'],
  ]
  for (const [label, change, detail] of cases) {
    const database = new FakeDatabase(withChanges(change))
    const result = await attemptCompleteReconciliation(database)
    assert.deepEqual(result, { outcome: 'refused', reason: 'INVARIANT_FAILED', detail: [detail] }, label)
    assert.deepEqual(database.outcomes, ['ROLLBACK'], label)
  }
  const readback = new FakeDatabase(withChanges(r => {
    r.receipts = [[], [OWN_RECEIPT, { generation: 'other', fingerprint: 'c'.repeat(64) }]]
  }))
  assert.deepEqual(await attemptCompleteReconciliation(readback),
    { outcome: 'refused', reason: 'RECEIPT_UNVERIFIED', detail: ['readback'] })
})

test('a failure inside the body is failed with its SQLSTATE only; a rejection after the body is unknown', async () => {
  const overflow = new FakeDatabase(() => healthy(), { at: { label: 'rotate', error: Object.assign(
    new Error('Raw query failed. value "9223372036854775808" is out of range'),
    { code: 'P2010', meta: { driverAdapterError: { cause: { kind: 'ValueOutOfRange', originalCode: '22003' } } } }) } })
  assert.deepEqual(await attemptCompleteReconciliation(overflow), { outcome: 'failed', code: '22003' })
  assert.deepEqual(overflow.outcomes, ['ROLLBACK'])
  const opaque = new FakeDatabase(() => healthy(), { at: { label: 'insert', error: new Error('socket closed') } })
  assert.deepEqual(await attemptCompleteReconciliation(opaque), { outcome: 'failed', code: null })

  const lostReply = new FakeDatabase(() => healthy(), { commit: Object.assign(new Error('Connection terminated'),
    { code: '08006' }) })
  assert.deepEqual(await attemptCompleteReconciliation(lostReply), { outcome: 'unknown', code: '08006' })
  assert.deepEqual(lostReply.statements, COMPLETED_ORDER, 'the body finished; only the commit is in doubt')
  const lostAfterCredit = new FakeDatabase(withChanges(r => { r.receipts = [[OWN_RECEIPT]] }),
    { commit: new Error('transaction already closed') })
  assert.deepEqual(await attemptCompleteReconciliation(lostAfterCredit), { outcome: 'unknown', code: null })
  // One unambiguous SQLSTATE, from wherever the client and driver put it.
  assert.equal(sqlStateOf({ code: '40001' }), '40001', 'direct')
  assert.equal(sqlStateOf({ code: 'P2010', meta: { code: '40001' } }), '40001', 'meta.code')
  assert.equal(sqlStateOf({ code: 'not-a-state' }), null)
  assert.equal(sqlStateOf(null), null)
  assert.equal(sqlStateOf('55P03'), null, 'a string is not an error')
  assert.equal(sqlStateOf({}), null, 'missing')
  assert.equal(sqlStateOf({ code: 22003 }), null, 'a number is not a SQLSTATE')
  assert.equal(sqlStateOf({ code: 'EPIPE' }), null, 'a Node code has the shape but no SQLSTATE class')
  assert.equal(sqlStateOf({ code: 'XX000' }), 'XX000')
  assert.equal(sqlStateOf({ code: '55P03', meta: { driverAdapterError: { cause: { originalCode: '55P03', code: '55P03' } } } }),
    '55P03', 'the same code in several places is one code')
  // Two different codes are AMBIGUOUS: never a guess, in any combination.
  assert.equal(sqlStateOf({ code: '55P03', meta: { code: '40001' } }), null)
  assert.equal(sqlStateOf({ code: 'P2010', meta: { driverAdapterError: { cause: { originalCode: '22003', code: '23505' } } } }),
    null)
  assert.equal(sqlStateOf({ code: '57014', cause: { originalCode: '08006' } }), null)
  assert.equal(sqlStateOf({ code: 'P2010', meta: { code: '42501', driverAdapterError: { cause: { originalCode: '42501' } } },
    cause: { code: '22003' } }), null)
  const ambiguous = new FakeDatabase(() => healthy(), { at: { label: 'retire', error: Object.assign(new Error('x'),
    { code: 'P2010', meta: { code: '22003', driverAdapterError: { cause: { originalCode: '23505' } } } }) } })
  assert.deepEqual(await attemptCompleteReconciliation(ambiguous), { outcome: 'failed', code: null })
  const ambiguousCommit = new FakeDatabase(() => healthy(), { commit: Object.assign(new Error('x'),
    { name: 'DriverAdapterError', code: '40001', cause: { originalCode: '08006' } }) })
  assert.deepEqual(await attemptCompleteReconciliation(ambiguousCommit), { outcome: 'unknown', code: null })
  // The wrapper's own code is never reported as the database's.
  assert.equal(sqlStateOf({ code: 'P2010', meta: { driverAdapterError: { cause: { originalCode: '22003' } } } }), '22003')
  assert.equal(sqlStateOf({ code: 'P2010', meta: { driverAdapterError: { cause: { kind: 'postgres', code: '55P03' } } } }),
    '55P03')
  assert.equal(sqlStateOf({ code: 'P1017' }), null)
  assert.equal(sqlStateOf({ code: 'P2010' }), null)
  assert.equal(sqlStateOf({ code: 'P2010', meta: { code: 'P2002' } }), null, 'two wrapper codes are still no SQLSTATE')
  assert.equal(sqlStateOf({ code: 'P2010', meta: { code: 'P2002', driverAdapterError: { cause: { originalCode: '23505' } } } }),
    '23505', 'wrapper codes never compete with the database\'s')
  // PostgreSQL's own P class (PL/pgSQL) is a SQLSTATE.
  assert.equal(sqlStateOf({ code: 'P0001' }), 'P0001')
  // The bare adapter error a failed COMMIT rejects with.
  assert.equal(sqlStateOf(Object.assign(new Error('x'), { name: 'DriverAdapterError',
    cause: { kind: 'postgres', originalCode: '40P01', code: '40P01' } })), '40P01')
  assert.equal(sqlStateOf(Object.assign(new Error('x'), { name: 'DriverAdapterError',
    cause: { kind: 'ConnectionClosed' } })), null)
})

test('a lost reply is safe to repeat: the retry reads the committed receipt and does not rotate again', async () => {
  // One stateful database: the first attempt's commit lands, then its reply is lost.
  let committed = false
  const state = () => {
    const responses = healthy()
    if (committed) responses.receipts = [[OWN_RECEIPT]]
    return responses
  }
  const first = new FakeDatabase(state, { commit: Object.assign(new Error('Connection terminated unexpectedly'),
    { code: '57P01' }), onCommit: () => { committed = true } })
  const firstResult: CompleteReconciliationAttempt = await attemptCompleteReconciliation(first)
  assert.deepEqual(firstResult, { outcome: 'unknown', code: '57P01' })
  const retry = new FakeDatabase(state)
  assert.deepEqual(await attemptCompleteReconciliation(retry),
    { outcome: 'already_completed', generation: GENERATION, fingerprint: FINGERPRINT })
  noWrites(retry)
  // And if the first commit had NOT landed, the retry repairs from scratch.
  committed = false
  const unlanded = new FakeDatabase(state)
  assert.equal((await attemptCompleteReconciliation(unlanded)).outcome, 'completed')
})

test('1,001 tenants take the same fixed statement sequence: no per-tenant round trip', async () => {
  const large = new FakeDatabase(() => healthy({ withAuthority: 900, withoutAuthority: 101, orphans: 37,
    tombstones: 12, pendingCurrent: 2_002, pendingOrphan: 74, pendingTombstone: 9 }))
  const result = await attemptCompleteReconciliation(large)
  assert.deepEqual(result, { outcome: 'completed', generation: GENERATION, fingerprint: FINGERPRINT,
    counts: { rotated: 900n, inserted: 101n, retired: 37n, drained: 2_076n, preservedTombstones: 12n,
      preservedTombstoneAppends: 9n } })
  assert.deepEqual(large.statements, COMPLETED_ORDER)
})

test('verification is one read-only snapshot and reports ready, absent or a refusal; it never writes', async () => {
  const ready = new FakeDatabase(withChanges(r => { r.receipts = [[OWN_RECEIPT]] }))
  assert.deepEqual(await verifyCompleteReconciliation(ready), { state: 'ready', generation: GENERATION,
    fingerprint: FINGERPRINT, barrierMark: '1000' })
  assert.deepEqual(ready.values.find(call => call.label === 'structure')?.values, [GENERATION],
    'the mark is THIS generation\'s receipt')
  assert.deepEqual(ready.options, [COMPLETE_RECONCILIATION_VERIFY_TRANSACTION])
  assert.equal(COMPLETE_RECONCILIATION_VERIFY_TRANSACTION.isolationLevel, 'RepeatableRead')
  assert.deepEqual(ready.statements, ['read-only', 'setting', 'setting', 'migrations', 'triggers', 'functions', 'scope',
    'receipts', 'structure'])
  assert.ok(!ready.statements.includes('lock'), 'verification takes no table lock')

  const absent = new FakeDatabase(() => healthy())
  assert.deepEqual(await verifyCompleteReconciliation(absent), { state: 'absent' })
  noWrites(absent)

  const foreign = new FakeDatabase(withChanges(r => {
    r.receipts = [[{ generation: HISTORICAL_RECONCILIATION_GENERATION, fingerprint: 'a'.repeat(64) }]]
  }))
  assert.deepEqual(await verifyCompleteReconciliation(foreign), { state: 'refused', reason: 'FOREIGN_GENERATION',
    detail: [] })

  const diverged = new FakeDatabase(withChanges(r => {
    r.receipts = [[OWN_RECEIPT]]
    r.structure = [{ ...r.structure[0], unauthorized: '1' }]
  }))
  assert.deepEqual(await verifyCompleteReconciliation(diverged), { state: 'refused', reason: 'COMPLETED_STATE_DIVERGED',
    detail: ['unauthorized'] })

  const unverified = new FakeDatabase(withChanges(r => { r.triggers.pop() }))
  const refused = await verifyCompleteReconciliation(unverified)
  assert.equal(refused.state, 'refused')

  const broken = new FakeDatabase(() => healthy(), { at: { label: 'scope', error: new Error('network') } })
  await assert.rejects(verifyCompleteReconciliation(broken), /network/, 'an error is not a verdict')
})

// ---------------------------------------------------------------------------
// The snapshot barrier: writers whose snapshot predates the receipt
// ---------------------------------------------------------------------------

test('the appending sources are exactly the tables whose triggers append', () => {
  const appending = new Set(COMPLETE_RECONCILIATION_TRIGGERS
    .filter(pin => /^public\.tenant_health_invalidate_on_/.test(pin[5])).map(pin => pin[0]))
  assert.equal(appending.size, 8)
  assert.deepEqual([...appending].sort(), [...COMPLETE_RECONCILIATION_APPENDING_SOURCES].sort())
})

test('the barrier reads EVERY other session in this database, unfiltered by role, privilege, state or clock, THEN every prepared transaction', () => {
  const sessions = SQL.barrierSessions
  const prepared = SQL.barrierPrepared
  assert.match(sessions, /FROM pg_catalog\.pg_stat_activity AS activity\n\s+WHERE activity\.datname = pg_catalog\.current_database\(\)\n\s+AND activity\.pid <> pg_catalog\.pg_backend_pid\(\)\n\s+AND activity\.leader_pid IS DISTINCT FROM pg_catalog\.pg_backend_pid\(\)\), '\[\]'::jsonb\)::text\n\s+AS sessions$/,
    'the only filters: this database, not this backend or its own parallel workers')
  // R1 narrowed to login roles with table privileges and compared xact_start
  // with a clock mark. A role switch (SET ROLE, SECURITY DEFINER), a column
  // privilege, disabled activity tracking (NULL xact_start) and a PREPARE
  // after the mark each escaped that filter. None of those inputs remain.
  for (const statement of [sessions, prepared]) {
    for (const escaped of [/has_table_privilege/, /has_column_privilege/, /xact_start/, /query_start/, /state_change/,
      /\bstate\b/, /backend_type/, /usename/, /prepared\.prepared/, /clock_timestamp/, /now\(\)/, /\$1/]) {
      assert.doesNotMatch(statement, escaped, `${escaped}`)
    }
  }
  // The evidence: the server's own statistics-privilege test, backend_xmin, and
  // the server version (which no session can set) that decides whether
  // backend_xmin is shown to every caller.
  assert.match(sessions, /COALESCE\(pg_catalog\.pg_has_role\(CURRENT_USER, 'pg_read_all_stats', 'USAGE'\)\n\s+OR \(activity\.usesysid IS NOT NULL\n\s+AND pg_catalog\.pg_has_role\(CURRENT_USER, activity\.usesysid, 'USAGE'\)\), false\),\n\s+activity\.backend_xmin::text\) ORDER BY activity\.pid\)/)
  assert.match(sessions, /^SELECT pg_catalog\.pg_snapshot_xmax\(pg_catalog\.pg_current_snapshot\(\)\)::text AS fence,\n\s+pg_catalog\.current_setting\('server_version_num'\) AS server_version_num,\n/)
  // TWO statements, the sessions first: PREPARE marks the prepared transaction
  // valid before it clears its backend's entry, so a transaction passing from
  // one to the other is seen in at least one of them.
  assert.doesNotMatch(sessions, /pg_prepared_xacts/)
  assert.doesNotMatch(prepared, /pg_stat_activity/)
  assert.equal(prepared, 'SELECT pg_catalog.count(*)::text AS prepared FROM pg_catalog.pg_prepared_xacts AS prepared'
    + '\n    WHERE prepared.database = pg_catalog.current_database()', 'every prepared transaction here, whatever its PREPARE time')
  assert.deepEqual(Object.keys(SQL).filter(key => key.startsWith('barrier')), ['barrierSessions', 'barrierPrepared'])
  // The mark: this generation's receipt xid and the seeing snapshot's xmax, in the verification snapshot.
  assert.match(SQL.structure, /\(SELECT receipt\.xmin::text FROM public\.tenant_health_reconciliation_generations AS receipt\n\s+WHERE receipt\.generation = \$1\) AS receipt_xid,\n\s+pg_catalog\.pg_snapshot_xmax\(pg_catalog\.pg_current_snapshot\(\)\)::text AS snapshot_xmax$/)
})

test('supported writers: no backend source exports or imports a snapshot (the admission contract\'s exclusion)', () => {
  const BACKEND = fileURLToPath(new URL('../../', import.meta.url))
  const IMPORT_OR_EXPORT = /pg_export_snapshot|SET\s+TRANSACTION\s+SNAPSHOT|EXPORT_SNAPSHOT|USE_SNAPSHOT|\bSNAPSHOT\s+'(?:export|use)'/gi
  // The matcher is live for every form a writer could use to export or import one...
  for (const form of ["SET TRANSACTION SNAPSHOT '00000003-0000001B-1'", 'set  transaction\n    snapshot $1',
    'SELECT pg_catalog.pg_export_snapshot()', 'CREATE_REPLICATION_SLOT s LOGICAL pgoutput EXPORT_SNAPSHOT',
    'CREATE_REPLICATION_SLOT s LOGICAL pgoutput USE_SNAPSHOT', "CREATE_REPLICATION_SLOT s LOGICAL pgoutput (SNAPSHOT 'export')",
    "(SNAPSHOT 'use')"]) {
    assert.equal([...form.matchAll(IMPORT_OR_EXPORT)].length, 1, form)
  }
  // ...and silent for isolation levels and snapshot reads.
  for (const form of ['SET TRANSACTION ISOLATION LEVEL REPEATABLE READ', "isolationLevel: 'Serializable'",
    'pg_catalog.pg_current_snapshot()', "(SNAPSHOT 'nothing')"]) {
    assert.equal([...form.matchAll(IMPORT_OR_EXPORT)].length, 0, form)
  }
  const scanned: string[] = []
  const hits: string[] = []
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = `${directory}${entry.name}`
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules') walk(`${path}/`)
        continue
      }
      if (!/\.(?:[cm]?[jt]s|sql|json)$/.test(entry.name) || /\.test\.[cm]?[jt]s$/.test(entry.name)) continue
      scanned.push(path.slice(BACKEND.length))
      const text = readFileSync(path, 'utf8')
      for (const match of text.matchAll(IMPORT_OR_EXPORT)) {
        const line = text.slice(0, match.index).split('\n').length
        hits.push(`${path.slice(BACKEND.length)}:${line}: ${text.split('\n')[line - 1].trim()}`)
      }
    }
  }
  for (const root of ['src/', 'prisma/', 'scripts/']) walk(`${BACKEND}${root}`)
  assert.ok(scanned.length > 300, `the walk read the backend's writers (${scanned.length} files)`)
  for (const writer of ['src/tenants/tenant-sync.service.ts', 'src/identity-risk/risk-utc-session.ts',
    'src/prisma/prisma.service.ts', 'src/tenants/tenant-health-complete-reconciliation.ts']) {
    assert.ok(scanned.includes(writer), `${writer} is scanned`)
  }
  assert.ok(scanned.some(path => /^prisma\/migrations\/\d{14}_[a-z0-9_]+\/migration\.sql$/.test(path)),
    'the migrations are scanned')
  // Only this package's own documentation may name one, on a comment line.
  const documentation = /^src\/tenants\/tenant-health-(?:complete-reconciliation|reconciliation-gate)\.ts:\d+: (?:\*|\/\/)/
  assert.deepEqual(hits.filter(hit => !documentation.test(hit)), [],
    'no backend writer exports or imports a snapshot: the application is a supported writer')
})

test('the barrier mark is the receipt\'s full transaction id, never below it', () => {
  const EPOCH = 1n << 32n
  assert.equal(barrierMarkOf('1000', '1005'), '1000')
  assert.equal(barrierMarkOf('1004', '1005'), '1004', 'the newest id the snapshot can see')
  assert.equal(barrierMarkOf('5', `${EPOCH + 10n}`), `${EPOCH + 5n}`, 'widened into the current epoch')
  assert.equal(barrierMarkOf('4294967290', `${EPOCH + 3n}`), '4294967290', 'just before the wrap stays in epoch 0')
  // Older than 2^32 transactions: ABOVE the true id, never below; the barrier only waits longer.
  assert.equal(barrierMarkOf('7', `${2n * EPOCH + 100n}`), `${2n * EPOCH + 7n}`)
  for (const [xid, xmax] of [['1005', '1005'], ['1006', '1005']] as const) {
    assert.equal(barrierMarkOf(xid, xmax), null, `an id at or after xmax (${xid}, ${xmax}) cannot be a visible receipt`)
  }
  for (const [xid, xmax] of [[null, '1005'], ['1000', null], ['0', '1005'], ['01000', '1005'], ['-1', '1005'],
    ['1000', '1005.0'], [1000, '1005'], ['4294967296', `${EPOCH * 2n}`], ['1000', '1'], ['1000', `${1n << 63n}`]] as const) {
    assert.equal(barrierMarkOf(xid, xmax), null, `${String(xid)} ${String(xmax)}`)
  }
})

test('admission: only a snapshot provably newer than the receipt, or a SHOWN absence, clears a session', () => {
  const mark = 1_000n
  const fence = 1_010n
  // A server NOT verified to show backend_xmin to every caller: the conservative privilege fallback.
  const at = (sessions: BarrierSession[], prepared = 0n) =>
    classifySnapshotBarrier(mark, { fence, backendXminShownToAll: false, sessions, prepared })
  assert.deepEqual(at([]), { state: 'passed' }, 'nobody else connected')
  assert.deepEqual(at([[true, '1001'], [false, '1009']]), { state: 'passed' }, 'every held snapshot began after R')
  assert.deepEqual(at([[true, '1000']]), { state: 'waiting', older: 1n, prepared: 0n },
    'xmin = R: R was still running for that snapshot')
  assert.deepEqual(at([[true, '999']]), { state: 'waiting', older: 1n, prepared: 0n }, 'the ordinary older writer')
  assert.deepEqual(at([[false, '999']]), { state: 'waiting', older: 1n, prepared: 0n },
    'a value shown without the privilege is still a value')
  // True idle vs unknown, where visibility is not verified: no snapshot counts only with the privilege.
  assert.deepEqual(at([[true, null]]), { state: 'passed' }, 'true idle: no snapshot, and this role may see it')
  assert.deepEqual(at([[false, null]]), { state: 'unobservable', sessions: 1n }, 'unknown: absence not shown')
  // Prepared transactions wait whatever their PREPARE time: no snapshot record survives PREPARE.
  assert.deepEqual(at([], 1n), { state: 'waiting', older: 0n, prepared: 1n })
  assert.deepEqual(at([[true, '999'], [true, null]], 2n), { state: 'waiting', older: 1n, prepared: 2n })
  // An unmet prerequisite outranks waiting: retrying cannot clear it.
  assert.deepEqual(at([[false, null], [false, null], [true, '999']], 3n), { state: 'unobservable', sessions: 2n })
  // A snapshot taken after this statement's fence is newer still.
  assert.deepEqual(at([[true, '1012']]), { state: 'passed' })

  // PostgreSQL 16 shows backend_xmin to EVERY caller, so a missing one is the
  // server's own "no snapshot", privilege or not; values are judged as before.
  const shown = (sessions: BarrierSession[], prepared = 0n) =>
    classifySnapshotBarrier(mark, { fence, backendXminShownToAll: true, sessions, prepared })
  assert.deepEqual(shown([[false, null]]), { state: 'passed' }, 'idle, shown without any privilege')
  assert.deepEqual(shown([[false, '999'], [false, null]]), { state: 'waiting', older: 1n, prepared: 0n })
  assert.deepEqual(shown([[false, null]], 1n), { state: 'waiting', older: 0n, prepared: 1n })
  for (const version of [160000, 160004, 169999]) {
    assert.equal(backendXminShownToEveryCaller(version), true, `${version}`)
  }
  for (const version of [150008, 159999, 170000, 170002, 90624, 0, -160004, 160004.5, Number.NaN]) {
    assert.equal(backendXminShownToEveryCaller(version), false, `${version} is not verified here`)
  }
  assert.deepEqual(BACKEND_XMIN_SHOWN_TO_ALL_MAJORS, [16])

  // WHAT ONE SAMPLE PER SESSION CANNOT SEE: an importer B sampled idle, which
  // then imports exporter A's pre-receipt snapshot, and A ending before its own
  // sample. Both samples are true, and the per-session rule passes; read at one
  // instant, one of them would have held it. This is why the contract admits
  // supported writers only (they never import), and why no re-read is offered.
  const importerSampledIdle: BarrierSession = [true, null]
  const exporterSampledAfterItsEnd: BarrierSession = [true, null]
  assert.deepEqual(shown([importerSampledIdle, exporterSampledAfterItsEnd]), { state: 'passed' })
  assert.deepEqual(shown([[true, '999'], [true, null]]), { state: 'waiting', older: 1n, prepared: 0n },
    'either holder, sampled while it holds the snapshot, waits')

  // Wraparound: 32-bit values widened against the fence's epoch.
  const EPOCH = 1n << 32n
  const wrapped = (low: string) => classifySnapshotBarrier(EPOCH + 2n,
    { fence: EPOCH + 5n, backendXminShownToAll: false, sessions: [[true, low]], prepared: 0n })
  assert.deepEqual(wrapped('3'), { state: 'passed' }, 'epoch 1, id 3 > mark')
  assert.deepEqual(wrapped('2'), { state: 'waiting', older: 1n, prepared: 0n })
  assert.deepEqual(wrapped('4294967286'), { state: 'waiting', older: 1n, prepared: 0n }, 'epoch 0, before the wrap')
  assert.deepEqual(wrapped('7'), { state: 'passed' }, 'slightly ahead of the fence')

  for (const [badMark, badFence] of [[1_010n, 1_010n], [1_011n, 1_010n], [0n, 1_010n]] as const) {
    for (const backendXminShownToAll of [false, true]) {
      assert.throws(() => classifySnapshotBarrier(badMark,
        { fence: badFence, backendXminShownToAll, sessions: [], prepared: 0n }), /BARRIER_INCOHERENT/)
    }
  }
  assert.throws(() => classifySnapshotBarrier(mark,
    { fence, backendXminShownToAll: true, sessions: [], prepared: -1n }), /BARRIER_INCOHERENT/)
})

test('the barrier reads the sessions, THEN the prepared transactions, read-only; malformed evidence or an invalid mark is never a pass', async () => {
  const run = async (row: Row, counted: Row[] = [{ prepared: '0' }], mark = '1000') => {
    const database = new FakeDatabase(withChanges(r => { r.barrierSessions = [row]; r.barrierPrepared = counted }))
    try {
      return await checkSnapshotBarrier(database, mark)
    } finally {
      assert.deepEqual(database.statements.slice(0, 3), ['read-only', 'setting', 'barrierSessions'])
      assert.ok(database.statements.length <= 4 && database.statements.slice(3).every(label => label === 'barrierPrepared'),
        `the prepared transactions are counted only after the sessions were read: ${database.statements.join()}`)
      for (const call of database.values.filter(value => value.label.startsWith('barrier'))) {
        assert.deepEqual(call.values, [], 'no parameter: no clock mark')
      }
      assert.deepEqual(database.options, [COMPLETE_RECONCILIATION_BARRIER_TRANSACTION])
      noWrites(database)
    }
  }
  const V16 = '160004'
  const V15 = '150008'
  const sessions = (...rows: [boolean, string | null][]) => JSON.stringify(rows)
  const both = async (row: Row, counted?: Row[]) => {
    const database = new FakeDatabase(withChanges(r => { r.barrierSessions = [row]; if (counted) r.barrierPrepared = counted }))
    const result = await checkSnapshotBarrier(database, '1000')
    assert.deepEqual(database.statements, ['read-only', 'setting', 'barrierSessions', 'barrierPrepared'])
    return result
  }
  assert.deepEqual(await both({ fence: '1010', server_version_num: V16, sessions: '[]' }), { state: 'passed' })
  assert.deepEqual(await run({ fence: '1010', server_version_num: V15, sessions: sessions([true, '1001'], [true, null]) }),
    { state: 'passed' })
  assert.deepEqual(await run({ fence: '1010', server_version_num: V16, sessions: sessions([true, '999']) }),
    { state: 'waiting', older: 1n, prepared: 0n })
  assert.deepEqual(await both({ fence: '1010', server_version_num: V16, sessions: '[]' }, [{ prepared: '1' }]),
    { state: 'waiting', older: 0n, prepared: 1n })
  // An unprivileged row with no snapshot: shown on PostgreSQL 16, unknown on a server not verified here.
  assert.deepEqual(await run({ fence: '1010', server_version_num: V16, sessions: sessions([false, null], [true, '1001']) }),
    { state: 'passed' })
  assert.deepEqual(await run({ fence: '1010', server_version_num: V15, sessions: sessions([false, null], [true, '999']) }),
    { state: 'unobservable', sessions: 1n })
  for (const row of [
    { fence: null, server_version_num: V16, sessions: '[]' },
    { fence: '01010', server_version_num: V16, sessions: '[]' },
    { fence: '1010', server_version_num: null, sessions: '[]' },
    { fence: '1010', server_version_num: 160004, sessions: '[]' },
    { fence: '1010', server_version_num: '16', sessions: '[]' },
    { fence: '1010', server_version_num: '16.4', sessions: '[]' },
    { fence: '1010', server_version_num: '0160004', sessions: '[]' },
    { fence: '1010', server_version_num: V16, sessions: 'not json' },
    { fence: '1010', server_version_num: V16, sessions: '{}' },
    { fence: '1010', server_version_num: V16, sessions: '[[true]]' },
    { fence: '1010', server_version_num: V16, sessions: '[["true", "999"]]' },
    { fence: '1010', server_version_num: V16, sessions: '[[null, null]]' },
    { fence: '1010', server_version_num: V16, sessions: '[[true, 999]]' },
    { fence: '1010', server_version_num: V16, sessions: '[[true, "0999"]]' },
    { fence: '1010', server_version_num: V16, sessions: '[[true, "0"]]' },
    { fence: '1010', server_version_num: V16, sessions: '[[true, "4294967296"]]' },
    { fence: '1010', server_version_num: V16, sessions: [[true, null]] as unknown as string },
  ]) {
    await assert.rejects(run(row), /BARRIER_UNREADABLE/, JSON.stringify(row))
  }
  for (const counted of [[], [{ prepared: null }], [{ prepared: '01' }], [{ prepared: 1 }], [{ prepared: '-1' }],
    [{ prepared: '0' }, { prepared: '0' }]]) {
    await assert.rejects(run({ fence: '1010', server_version_num: V16, sessions: '[]' }, counted), /BARRIER_UNREADABLE/,
      JSON.stringify(counted))
  }
  await assert.rejects(run({ fence: '1000', server_version_num: V16, sessions: '[]' }), /BARRIER_INCOHERENT/,
    'a mark at or after the fence is not from a snapshot that saw the receipt')
  const nothing = new FakeDatabase(() => healthy())
  for (const mark of ['2026-12-18T10:00:00.123456Z', '0', '01000', '-1', '', `${1n << 63n}`]) {
    await assert.rejects(checkSnapshotBarrier(nothing, mark), /MARK_INVALID/, mark)
  }
  assert.deepEqual(nothing.statements, [], 'an invalid mark never opens a transaction')
  // A verification without a readable mark is not ready.
  for (const change of [{ receipt_xid: null }, { snapshot_xmax: null }, { receipt_xid: '1005' }, { receipt_xid: 'x' }]) {
    const noMark = new FakeDatabase(withChanges(r => {
      r.receipts = [[OWN_RECEIPT]]
      r.structure = [{ ...r.structure[0], ...change }]
    }))
    assert.deepEqual(await verifyCompleteReconciliation(noMark),
      { state: 'refused', reason: 'INVARIANT_FAILED', detail: ['unreadable:barrier_mark'] }, JSON.stringify(change))
  }
})
