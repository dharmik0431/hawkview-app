import { createHash } from 'node:crypto'

/**
 * HAW-70 COMPLETE HISTORICAL RECONCILIATION, generation
 * `haw70-complete-reconciliation-r2`.
 *
 * WHY IT EXISTS. The upgrade from released main applies twenty migrations in
 * order while the old API keeps writing. The one-time backfill
 * (20261109150400) scans `customer_tenants` long before the tenant-insert
 * trigger exists (20261113144000), and the tombstone (20261113021500) arrives
 * between them. A released process can therefore leave, with no error:
 *   - a tenant created after the scan with NO authority. c65467f answers
 *     SOURCE_UNAUTHORIZED for it on every read, and nothing creates one;
 *   - a tenant deleted and recreated under the same id before the tombstone,
 *     whose authority stays live with its PREDECESSOR's identity;
 *   - a tenant deleted and recreated after the tombstone but before the insert
 *     trigger, whose authority stays DEAD although the tenant exists, so the
 *     publisher refuses it (SOURCE_NOT_LIVE) and records no history at all;
 *   - a tenant deleted before the tombstone, whose authority stays live with no
 *     tenant (a live orphan).
 * Migration history is frozen (the manifest pins 20261113144000 and the stop
 * driver enforces all 101 scripts), so this repairs the state after schema
 * deployment, in ONE ordinary application transaction. It never runs inside
 * Prisma Migrate and never reads or writes migration history except to verify
 * it.
 *
 * THE BOUNDARY. Every participating source and every protocol table is locked
 * in ONE statement, in a fixed order, IN EXCLUSIVE MODE NOWAIT (see
 * COMPLETE_RECONCILIATION_LOCK_ORDER). EXCLUSIVE admits plain reads and
 * refuses every writer, every row lock and every publication. NOWAIT means
 * this transaction never waits on anyone, so it cannot join a lock cycle; it
 * rolls back whole and reports `deferred` instead. The sources are locked
 * TOGETHER because a writer whose trigger ran while its scope had no authority
 * appended nothing. If that writer could still commit after the fill, the new
 * authority would describe a source state it never saw. Holding every source
 * means each such writer that has WRITTEN has already committed or rolled
 * back, and every later one whose snapshot follows this commit finds a live
 * authority and appends. A writer whose snapshot is older but which has not
 * written yet is not visible to any lock: see THE SNAPSHOT BARRIER below. The
 * experimental v2 runner locked six tables (not `sync_states`) and admitted
 * the written-writer race; the registered witness drives it as the negative
 * control.
 *
 * WHAT IT DOES under the locks, and only after every prerequisite and the
 * receipt decision pass:
 *   1. every CURRENT pair that has an authority (live, dead or a predecessor's)
 *      is rotated: fresh incarnation, its pending appends drained and folded,
 *      revision := R + 1 + drained with the +1 charged against the headroom
 *      floor, live, pointer cleared. Rotating all of them is deliberate: a
 *      same-id reuse may be unobservable. A dead authority's LATE appends (an
 *      append committed after its deletion's drain, which 20261130190100
 *      leaves pending and never folds) are folded here exactly as the
 *      tenant-insert trigger folds them on reuse;
 *   2. every current pair with NO authority gets a fresh one at revision 1;
 *      the insert trigger anchors its headroom floors;
 *   3. every LIVE authority with no current pair is retired: drained, +1
 *      charged, dead, pointer cleared, incarnation kept;
 *   4. already-dead absent tombstones are left exactly as they were, AND their
 *      late appends: both stay pending, so each tombstone's effective revision
 *      is unchanged, and a later reuse of that id folds them as usual.
 * The invariants are then checked and the immutable receipt is inserted in the
 * same transaction, so the repair and the receipt commit together or not at
 * all.
 *
 * WHAT IT REFUSES, always before any authority write, headroom charge or
 * receipt: an unverified migration, trigger, function or scope prerequisite; a
 * receipt of this generation with another fingerprint; a receipt of ANY other
 * generation (the experimental v1 and v2 included), even beside this
 * generation's exact receipt; and a pending append whose scope has NO
 * authority row at all, which no reviewed writer produces and no revision
 * accounts for. A pending append on a DEAD authority is valid and is never a
 * reason to refuse, before or after the receipt.
 *
 * OUTCOMES. `completed` and `already_completed` are returned only when the
 * transaction that produced them committed. `deferred` is returned only for the
 * lock statement's own lock-unavailable error, after the rejection shows the
 * whole transaction rolled back. `refused` and `failed` were rolled back. A
 * rejection after the transaction body finished is `unknown`: the commit may or
 * may not have happened, and only a later read of the receipt can tell. Nothing
 * here retries; the gate does, within fixed bounds.
 *
 * NOT TRUST ON ITS OWN. A receipt does not authorize a reader. `verify...`
 * re-reads the prerequisites, the receipt and the structural invariants, and
 * `checkSnapshotBarrier` must then pass, before a reader may trust currency.
 *
 * THE SNAPSHOT BARRIER. Waiting out DML is not enough. A transaction whose
 * snapshot was taken BEFORE this commit (released main's sync claim takes one
 * with `SELECT current_setting('TimeZone')` before it updates a sync row)
 * holds no source lock yet, so NOWAIT never sees it. Under REPEATABLE READ or
 * SERIALIZABLE its trigger's `EXISTS (... authority.live)` reads that old
 * snapshot, finds no live authority for a scope this transaction filled or
 * revived, and appends nothing; a publication made in between would stay
 * current over a changed source. Under READ COMMITTED each trigger statement
 * reads a fresh snapshot, so the hazard is conditional on isolation, which
 * this code cannot constrain.
 *
 * THE ADMISSION CONTRACT: SUPPORTED WRITERS ONLY. A supported writer writes
 * only under snapshots it took itself: it never imports one (`SET TRANSACTION
 * SNAPSHOT`, or a replication connection's exported snapshot). The
 * application is one: released main, the candidate and their installed
 * drivers export or import no snapshot, and the offline suite pins the
 * backend to that. Nothing in the database tells a supported writer from an
 * importer, so the deployment declares the contract (the gate's `admission`);
 * without that declaration the gate never opens and names the prerequisite.
 *
 * For a supported writer, ONE sample of its own backend at any instant after
 * the receipt's transaction R committed decides it for good. The verifier
 * reads R (the receipt's `xmin`) in the snapshot that saw it committed and
 * returns the full 64-bit id, rounded UP when the epoch is ambiguous (see
 * `barrierMarkOf`). Then:
 *   - a snapshot that does not see R has an xmin at or below R; its session
 *     published that xmin (`backend_xmin`, from the process array, whatever
 *     its activity tracking) before R's commit could complete, and keeps it
 *     published while it holds that snapshot;
 *   - every snapshot a supported writer takes after R committed sees R;
 * so a sample showing `backend_xmin` above R, or none, proves that session
 * holds no snapshot missing R and never will. The argument is per session:
 * the barrier reads pg_stat_activity backend by backend, not at one instant,
 * and for supported writers that is enough. For an importer it is NOT: one
 * sampled idle can install a pre-R snapshot from a live exporter (the import
 * checks only that the exporter still runs and still holds it), and the
 * exporter can end before its own sample. PostgreSQL 16 offers no SQL read of
 * every backend's xmin at one instant, and repeating a non-atomic read cannot
 * exclude a relay either (each import needs only a live holder at its own
 * moment), so the contract excludes importers instead of re-scanning.
 *
 * `classifySnapshotBarrier`, session by session:
 *   - `backend_xmin` above R clears it; at or below R it is `older` (wait and
 *     retry);
 *   - no `backend_xmin` clears it only where that absence is SHOWN to this
 *     reader. PostgreSQL 16 shows `backend_xmin` to every caller (only the
 *     activity columns need the statistics privilege); the barrier verifies
 *     that from `server_version_num`, which needs no privilege. On any other
 *     server version only a row this role holds the statistics privilege for
 *     counts (pg_read_all_stats, or the privileges of the session's role): a
 *     conservative fallback, not a statement about visibility. Otherwise the
 *     session is `unknown`, an unmet prerequisite: closed and named;
 *   - every prepared transaction in this database is waited out, whatever its
 *     PREPARE time (nothing records when its snapshot was taken), counted in
 *     a SECOND statement after the sessions were read: PREPARE marks the
 *     prepared transaction valid before it clears its backend's entry, so a
 *     transaction passing from one to the other is seen in at least one.
 * Every session counts, whatever its login role: a role can switch (SET ROLE,
 * SECURITY DEFINER) and a column privilege is not a table privilege. A
 * transaction that took an old snapshot, wrote with it and committed before
 * the barrier passed is harmless: no observation could be captured while it
 * ran, and every evaluation after the barrier reads its committed rows.
 *
 * Owner-level DDL, `session_replication_role = replica`, and direct writes to
 * the protocol tables by privileged roles are outside this boundary, as they
 * are for every protocol trigger.
 */
export const COMPLETE_RECONCILIATION_GENERATION = 'haw70-complete-reconciliation-r2'

/** A raw transaction boundary. The installed Prisma client satisfies it. */
export type ReconciliationTx = {
  $executeRawUnsafe(query: string, ...values: unknown[]): Promise<number>
  $queryRawUnsafe<Row = unknown>(query: string, ...values: unknown[]): Promise<Row>
}

export type ReconciliationTransactionOptions = {
  isolationLevel: 'ReadCommitted' | 'RepeatableRead'
  maxWait: number
  timeout: number
}

export type ReconciliationDatabase = {
  $transaction<Result>(
    work: (tx: ReconciliationTx) => Promise<Result>,
    options: ReconciliationTransactionOptions,
  ): Promise<Result>
}

/**
 * The twenty migrations an upgrade from released main applies, at their exact
 * reviewed bytes. Each must have exactly one applied, not rolled back history
 * row with this checksum, and no other row.
 */
export const COMPLETE_RECONCILIATION_MIGRATIONS = [
  ['20261109150000_tenant_health_source_authority_foundation',
    'ce0df409a71bcaae640557748e4b023fce897b12ed3859472bb6693b14dc06c7'],
  ['20261109150100_tenant_health_exact_source_index',
    '426dab1e008e8188fa5c7196ab1a571bc8442712512b00a48f66d81e81622646'],
  ['20261109150200_tenant_health_attach_source_key',
    '6b84872e74f195bca528c22e2eca3e06bf1c7cc9f3778a0cd8669962fc058635'],
  ['20261109150300_tenant_health_source_authority_table',
    '8e1f5a41f44e157628bbae851511e34e4e3da8d6193ea257b57c0871cc2364b3'],
  ['20261109150400_tenant_health_source_authority_backfill',
    'ca7d4907b2db96076209b305442ae59ce234b85c9912ad48438281114b4a4917'],
  ['20261109150500_tenant_health_snapshot_constraint_validation',
    '7ff0babbe4bfbaa61ecc9233d96cbd5ecbe0b95cbaab2c29b62ac12346566f70'],
  ['20261113021500_tenant_health_tenant_deletion_tombstone',
    'e8ea4e1eed85ba0b46aa2d6be3f978c24093c4b8331022318deb79ea9b84f127'],
  ['20261113031300_tenant_health_audit_source_revision',
    'db6114320d6967d3366987b5730c3ae2ca849dd3dbe50fba5df754eb04188f3b'],
  ['20261113144000_tenant_health_authority_on_tenant_insert',
    '9c77445aab00277ef70415316aae8e5435c07adf7f7fa2bb982826ff02131ee2'],
  ['20261113170000_tenant_health_reconciliation_marker',
    '7ae8fb81a1ca8d7f4ef2b20c6d65ffd3fbd47836519f742485a9a7dc1fafec2e'],
  ['20261114191500_tenant_health_sync_state_source_revision',
    '938a0b6d3152ed3925f81ee8327edb42480db33f50f4bcd701bf4fd58d4fad75'],
  ['20261114233000_tenant_health_writer_row_security_guard',
    '226cbffabea76f7b02e07143ab2cddbc6f0cc51164f737b85aeabadf7a304fda'],
  ['20261115003500_tenant_health_truncate_refusal',
    'c62a5d954eb1f35f2d6695c2bcd63a12a8ac716670d389e5126e8c3c17918896'],
  ['20261116024500_tenant_health_input_snapshot_source_revision',
    '8edc37db95b7d148c754784c695e3e1f29fb7b9e5b069aaa89cd9409690bf84b'],
  ['20261130190000_tenant_health_source_invalidation_log',
    '57340af85deeae6315d703a3549f3966333a7f531e3cebbcc70da4ec8656f468'],
  ['20261130190100_tenant_health_lifecycle_discards_pending',
    '38e32e19623bc987333e88ef602a8993a6971ceda6cfde9a7e4484f140a2bcaa'],
  ['20261130190200_tenant_health_remaining_input_writers',
    '4b4fc37b4aefb27bd86b0257e91aab9385f3ae0d177154f5eb9a27b970588d97'],
  ['20261130190300_tenant_health_fold_coherence_and_retrofit',
    '48c67234be8afed9dfb54be1f972ca1456353ce354547df0d3b7eeb985452e0e'],
  ['20261130190400_tenant_health_fold_headroom_reserve',
    '634415d9b7453e89a0f38f3dc34d44e6005bfccbc667348f5ca1d8dc39b1f1f2'],
  ['20261203120000_tenant_health_fold_headroom_floor',
    '2715ecbcb858e39e719c0c661065506b276f781cd64088ba5d6c2454bff1496b'],
] as const satisfies readonly (readonly [string, string])[]

type TriggerEvent = 'INSERT' | 'DELETE' | 'UPDATE' | 'TRUNCATE'
/** table, trigger, timing, level, events, function, old table, new table, enabled ('O' origin, 'A' always). */
type TriggerPin = readonly [string, string, 'BEFORE' | 'AFTER', 'ROW' | 'STATEMENT',
  readonly TriggerEvent[], string, string | null, string | null, 'O' | 'A']

const statementInvalidators = (table: string, prefix: string, fn: string,
  oldTable: string, newTable: string): TriggerPin[] => [
  [table, `tenant_health_${prefix}_insert_invalidate`, 'AFTER', 'STATEMENT', ['INSERT'], fn, null, newTable, 'O'],
  [table, `tenant_health_${prefix}_delete_invalidate`, 'AFTER', 'STATEMENT', ['DELETE'], fn, oldTable, null, 'O'],
  [table, `tenant_health_${prefix}_update_invalidate`, 'AFTER', 'STATEMENT', ['UPDATE'], fn, oldTable, newTable, 'O'],
]
const refuseTruncate = (table: string): TriggerPin =>
  [table, 'tenant_health_refuse_truncate', 'BEFORE', 'STATEMENT', ['TRUNCATE'],
    'public.tenant_health_refuse_truncate()', null, null, 'A']
const TENANT_INPUT = 'public.tenant_health_invalidate_on_tenant_input_change()'

/**
 * EVERY `tenant_health_%` trigger in the database, exactly. A missing,
 * disabled, re-pointed, conditional or extra one refuses: the reconciliation is
 * only meaningful if every writer that runs after it participates.
 */
export const COMPLETE_RECONCILIATION_TRIGGERS: readonly TriggerPin[] = [
  ['customer_tenants', 'tenant_health_authorize_on_tenant_insert', 'AFTER', 'ROW', ['INSERT'],
    'public.tenant_health_authorize_on_tenant_insert()', null, null, 'O'],
  ['customer_tenants', 'tenant_health_tombstone_on_tenant_delete', 'AFTER', 'STATEMENT', ['DELETE'],
    'public.tenant_health_tombstone_on_tenant_delete()', 'tenant_deleted_rows', null, 'O'],
  // The scope-change writer: a tenant may not move organization, and a
  // health-relevant column change appends.
  ['customer_tenants', 'tenant_health_tenant_update_invalidate', 'AFTER', 'STATEMENT', ['UPDATE'],
    'public.tenant_health_invalidate_on_tenant_update()', 'tenant_updated_old_rows', 'tenant_updated_new_rows', 'O'],
  refuseTruncate('customer_tenants'),
  ...statementInvalidators('directory_audit_logs', 'audit',
    'public.tenant_health_invalidate_on_audit_change()', 'audit_old_rows', 'audit_new_rows'),
  refuseTruncate('directory_audit_logs'),
  ...statementInvalidators('sync_states', 'sync_state',
    'public.tenant_health_invalidate_on_sync_state_change()', 'sync_state_old_rows', 'sync_state_new_rows'),
  refuseTruncate('sync_states'),
  ...statementInvalidators('tenant_entra_snapshots', 'input_snapshot',
    'public.tenant_health_invalidate_on_input_snapshot_change()',
    'health_input_snapshot_old_rows', 'health_input_snapshot_new_rows'),
  refuseTruncate('tenant_entra_snapshots'),
  ...statementInvalidators('tenant_connections', 'connection', TENANT_INPUT,
    'health_source_old_rows', 'health_source_new_rows'),
  refuseTruncate('tenant_connections'),
  ...statementInvalidators('tenant_licenses', 'license', TENANT_INPUT,
    'health_source_old_rows', 'health_source_new_rows'),
  refuseTruncate('tenant_licenses'),
  ...statementInvalidators('tenant_collection_field_states', 'field_state', TENANT_INPUT,
    'health_source_old_rows', 'health_source_new_rows'),
  refuseTruncate('tenant_collection_field_states'),
  ...statementInvalidators('m365_activity_subscriptions', 'subscription', TENANT_INPUT,
    'health_source_old_rows', 'health_source_new_rows'),
  refuseTruncate('m365_activity_subscriptions'),
  ['organizations', 'tenant_health_discard_organization_invalidations', 'AFTER', 'STATEMENT', ['DELETE'],
    'public.tenant_health_discard_on_organization_delete()', 'organization_deleted_rows', null, 'O'],
  refuseTruncate('organizations'),
  refuseTruncate('tenant_health_snapshots'),
  ['tenant_health_source_authorities', 'tenant_health_anchor_headroom_floor', 'BEFORE', 'ROW', ['INSERT'],
    'public.tenant_health_anchor_headroom_floor()', null, null, 'O'],
  refuseTruncate('tenant_health_source_authorities'),
  ['tenant_health_source_invalidations', 'tenant_health_assert_fold_headroom', 'AFTER', 'STATEMENT', ['INSERT'],
    'public.tenant_health_assert_fold_headroom()', null, 'appended_rows', 'O'],
  refuseTruncate('tenant_health_source_invalidations'),
  ['tenant_health_reconciliation_generations', 'tenant_health_preserve_reconciliation_generation', 'BEFORE',
    'STATEMENT', ['UPDATE', 'DELETE', 'TRUNCATE'],
    'public.tenant_health_preserve_reconciliation_generation()', null, null, 'O'],
]

/** PostgreSQL's pg_trigger.tgtype bits. */
export function triggerType(pin: TriggerPin): number {
  const [, , timing, level, events] = pin
  const bits: Record<TriggerEvent, number> = { INSERT: 4, DELETE: 8, UPDATE: 16, TRUNCATE: 32 }
  return (level === 'ROW' ? 1 : 0) + (timing === 'BEFORE' ? 2 : 0)
    + events.reduce((sum, event) => sum + bits[event], 0)
}

/** One comparable line per trigger; the catalog query renders the same shape. */
export function triggerKey(pin: TriggerPin): string {
  const [table, name, , , , fn, oldTable, newTable, enabled] = pin
  return [`public.${table}`, name, triggerType(pin), fn, oldTable ?? '', newTable ?? '', enabled,
    'args=0', 'when=none', 'columns=none', 'constraint=none'].join('|')
}

/**
 * EVERY `public.tenant_health_%` function, exactly: identity signature,
 * language, security definer, volatility, its settings (whitespace removed,
 * sorted) and the SHA-256 of its installed body. Derived from the final
 * definition each migration leaves; the offline test re-derives them.
 */
export const COMPLETE_RECONCILIATION_FUNCTIONS = [
  ['public.tenant_health_anchor_headroom_floor()',
    'plpgsql', false, 'v', 'row_security=off;search_path=pg_catalog',
    '2f9ce4ced9c4e1d1a0c752a889a4af40fae6f3dcf4e79aabe38b62f453c16f91'],
  ['public.tenant_health_assert_fold_headroom()',
    'plpgsql', false, 'v', 'row_security=off;search_path=pg_catalog',
    'f0520bfcd6eda7387517e209e6e77893aefd6ff103df78882575d02e328d0cb8'],
  ['public.tenant_health_authorize_on_tenant_insert()',
    'plpgsql', false, 'v', 'row_security=off;search_path=pg_catalog',
    '6574d42acd9df0f3316907c195d59cd837e94f5de54fd3ff1cd9a5e1cc2da5e8'],
  ['public.tenant_health_begin_publication(p_organization_id uuid, p_customer_tenant_id uuid)',
    'plpgsql', false, 'v', 'row_security=off;search_path=pg_catalog',
    '371aa1d6948b65d6fbf1d22c852af3d844eeff9ae9669056f0c7eea1f13d19c8'],
  ['public.tenant_health_charge_headroom_unit(p_headroom_id_floor bigint, p_headroom_revision_floor bigint)',
    'plpgsql', false, 'v', 'row_security=off;search_path=pg_catalog',
    '0c92c53e3bc9d7cca2907e7a00ee2d74585981cf6110c65b355285aadfc1f6df'],
  ['public.tenant_health_discard_on_organization_delete()',
    'plpgsql', true, 'v', 'row_security=off;search_path=pg_catalog,pg_temp',
    '15fdee0be94ada4c54f1a341b9d28848edb0b7debf7ea423e653e50b97049416'],
  ['public.tenant_health_fold_headroom_reserve()',
    'sql', false, 'i', 'search_path=pg_catalog',
    'c59aa66416fdb6f04d6e65b333c783d3c8a0d951a9c3da58c5ff9a8fbab9cf02'],
  ['public.tenant_health_input_columns(source regclass)',
    'sql', false, 's', 'search_path=pg_catalog',
    '48ca3af764efd4444673b341a46966d62bbba4d2055285447b965ce87af4d32a'],
  ['public.tenant_health_input_projection(row_data jsonb, relevant text[])',
    'plpgsql', false, 'i', 'search_path=pg_catalog',
    '5f1794546909002f975b70ef5133d87a0a27e73242d0840aa6b97177cc5694d1'],
  ['public.tenant_health_invalidate_on_audit_change()',
    'plpgsql', false, 'v', 'row_security=off;search_path=pg_catalog',
    '4be2131e65c9e68ddbe6544403e1445e6ec3ca08fbccbd7107e7dac76a459f55'],
  ['public.tenant_health_invalidate_on_input_snapshot_change()',
    'plpgsql', false, 'v', 'row_security=off;search_path=pg_catalog',
    '504b7d3ed8947a034482c1c71064ad0aad11b4dcb5844f93fb2f76c5b9e6ea34'],
  ['public.tenant_health_invalidate_on_sync_state_change()',
    'plpgsql', false, 'v', 'row_security=off;search_path=pg_catalog',
    '4d1e178e17d22cef00ed4ce4a3be60c77e145b386addaf3809c94b5e5b15a43a'],
  ['public.tenant_health_invalidate_on_tenant_input_change()',
    'plpgsql', false, 'v', 'row_security=off;search_path=pg_catalog',
    '817637eecf9224305a023215a7d933d3fccd765b2e8ee0ef5728d67b148db3ca'],
  ['public.tenant_health_invalidate_on_tenant_update()',
    'plpgsql', false, 'v', 'row_security=off;search_path=pg_catalog',
    '885013d49919df9287439ca3cf6d2023977f04d930196a81b7dd45f965bd60a0'],
  ['public.tenant_health_preserve_reconciliation_generation()',
    'plpgsql', false, 'v', 'search_path=pg_catalog',
    'fd3ff1d85c4846f2b621d5e8ccdea88a6cfb93d9f866556188be45055a474907'],
  ['public.tenant_health_publish_pointer(p_organization_id uuid, p_customer_tenant_id uuid, p_snapshot_id uuid, p_observation_sequence bigint)',
    'plpgsql', false, 'v', 'row_security=off;search_path=pg_catalog',
    'ccff697168ff6f3a7a3d1a5638219591720d88c978d7f6e06c9ee2f12c2b695a'],
  ['public.tenant_health_refuse_truncate()',
    'plpgsql', false, 'v', 'search_path=pg_catalog',
    '60eb63fe536b0fbe11eaf68e4576e116dda145f0b14dc78f630f96585e946b5a'],
  ['public.tenant_health_tombstone_on_tenant_delete()',
    'plpgsql', false, 'v', 'row_security=off;search_path=pg_catalog',
    '11ae17b38c3751b78ce4bd628320e68dfaf312457d585c1eb4432d69232551f1'],
] as const satisfies readonly (readonly [string, string, boolean, 'v' | 's' | 'i', string, string])[]

export function functionKey(pin: readonly [string, string, boolean, string, string, string]): string {
  return pin.join('|')
}

/** Lock order: parent, tenant, the eight appending sources, then the protocol tables. */
export const COMPLETE_RECONCILIATION_LOCK_ORDER = [
  'organizations',
  'customer_tenants',
  'directory_audit_logs',
  'sync_states',
  'tenant_entra_snapshots',
  'tenant_connections',
  'tenant_licenses',
  'tenant_collection_field_states',
  'm365_activity_subscriptions',
  'tenant_health_snapshots',
  'tenant_health_source_invalidations',
  'tenant_health_source_authorities',
  'tenant_health_reconciliation_generations',
] as const

/**
 * Exploratory bounds for registered CI and capacity measurement, not a
 * measured production budget. The lock wait is NOWAIT; `lock_timeout` only
 * bounds a wait that should be impossible once every table is held, and its
 * 55P03 is classified as a failure, not a deferral.
 */
export const COMPLETE_RECONCILIATION_SETTINGS = [
  "SET LOCAL statement_timeout = '10s'",
  "SET LOCAL lock_timeout = '1s'",
  "SET LOCAL idle_in_transaction_session_timeout = '15s'",
  // An RLS-subject caller is refused instead of silently seeing no rows.
  'SET LOCAL row_security = off',
] as const
export const COMPLETE_RECONCILIATION_TRANSACTION = Object.freeze({
  isolationLevel: 'ReadCommitted', maxWait: 2_000, timeout: 20_000,
} as const satisfies ReconciliationTransactionOptions)
export const COMPLETE_RECONCILIATION_VERIFY_TRANSACTION = Object.freeze({
  isolationLevel: 'RepeatableRead', maxWait: 2_000, timeout: 10_000,
} as const satisfies ReconciliationTransactionOptions)
/** The barrier reads live session state, not a table snapshot: its own short transaction. */
export const COMPLETE_RECONCILIATION_BARRIER_TRANSACTION = Object.freeze({
  isolationLevel: 'ReadCommitted', maxWait: 2_000, timeout: 10_000,
} as const satisfies ReconciliationTransactionOptions)

/** `tenant` is a customer_tenants row; `alias` carries (organization_id, customer_tenant_id). */
const tenantMatches = (alias: string) => `tenant.organization_id = ${alias}.organization_id
         AND tenant.id = ${alias}.customer_tenant_id`
const authorityMatches = (alias: string) => `authority.organization_id = ${alias}.organization_id
         AND authority.customer_tenant_id = ${alias}.customer_tenant_id`
const authorityOfTenant = `authority.organization_id = tenant.organization_id
         AND authority.customer_tenant_id = tenant.id`

/**
 * The eight sources whose writers append (the tenant table included), all
 * locked by the boundary. The snapshot barrier deliberately does NOT narrow
 * sessions by privilege on these tables.
 */
export const COMPLETE_RECONCILIATION_APPENDING_SOURCES = [
  'customer_tenants',
  'directory_audit_logs',
  'sync_states',
  'tenant_entra_snapshots',
  'tenant_connections',
  'tenant_licenses',
  'tenant_collection_field_states',
  'm365_activity_subscriptions',
] as const

/**
 * Absent tombstones (dead, no current tenant) WITH their pending appends: an
 * append committed after a deletion's drain stays pending against the dead
 * authority and is never folded (20261130190100), so it is part of the
 * tombstone's effective revision and must survive byte for byte.
 */
const tombstoneDigest = (exclusion: string) => `(SELECT COALESCE(pg_catalog.md5(pg_catalog.string_agg(
        pg_catalog.to_jsonb(authority)::text || '#' || COALESCE((
          SELECT pg_catalog.string_agg(pg_catalog.to_jsonb(invalidation)::text, ',' ORDER BY invalidation.id)
            FROM public.tenant_health_source_invalidations AS invalidation
           WHERE ${authorityMatches('invalidation')}), ''),
        '|' ORDER BY authority.organization_id, authority.customer_tenant_id)), '')
       FROM public.tenant_health_source_authorities AS authority
      WHERE NOT authority.live
        AND NOT EXISTS (SELECT 1 FROM public.customer_tenants AS tenant WHERE ${tenantMatches('authority')})${exclusion})`
const hasAuthority = (alias: string, live: '' | ' AND authority.live' | ' AND NOT authority.live') =>
  `EXISTS (SELECT 1 FROM public.tenant_health_source_authorities AS authority
                     WHERE ${authorityMatches(alias)}${live})`
const isCurrent = (alias: string) => `EXISTS (SELECT 1 FROM public.customer_tenants AS tenant
                     WHERE ${tenantMatches(alias)})`

export const COMPLETE_RECONCILIATION_SQL = Object.freeze({
  lock: `LOCK TABLE ${COMPLETE_RECONCILIATION_LOCK_ORDER.map(name => `public.${name}`).join(', ')}
  IN EXCLUSIVE MODE NOWAIT`,

  migrations: `SELECT migration_name, checksum,
         finished_at IS NOT NULL AS finished, rolled_back_at IS NOT NULL AS rolled_back
    FROM public._prisma_migrations
   WHERE migration_name = ANY($1::text[])
      OR (finished_at IS NULL AND rolled_back_at IS NULL)
   ORDER BY migration_name, started_at`,

  triggers: `SELECT n.nspname || '.' || c.relname || '|' || t.tgname || '|' || t.tgtype::int::text || '|'
         || fn.nspname || '.' || p.proname || '(' || pg_catalog.pg_get_function_identity_arguments(p.oid) || ')'
         || '|' || COALESCE(t.tgoldtable::text, '') || '|' || COALESCE(t.tgnewtable::text, '')
         || '|' || t.tgenabled::text
         || '|args=' || t.tgnargs::text
         || '|when=' || CASE WHEN t.tgqual IS NULL THEN 'none' ELSE 'present' END
         || '|columns=' || CASE WHEN t.tgattr::text = '' THEN 'none' ELSE t.tgattr::text END
         || '|constraint=' || CASE WHEN t.tgconstraint = 0 THEN 'none' ELSE 'present' END AS key
    FROM pg_catalog.pg_trigger AS t
    JOIN pg_catalog.pg_class AS c ON c.oid = t.tgrelid
    JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
    JOIN pg_catalog.pg_proc AS p ON p.oid = t.tgfoid
    JOIN pg_catalog.pg_namespace AS fn ON fn.oid = p.pronamespace
   WHERE NOT t.tgisinternal AND t.tgname LIKE 'tenant\\_health\\_%'
   ORDER BY 1`,

  functions: `SELECT n.nspname || '.' || p.proname || '(' || pg_catalog.pg_get_function_identity_arguments(p.oid) || ')'
         || '|' || l.lanname::text || '|' || CASE WHEN p.prosecdef THEN 'true' ELSE 'false' END
         || '|' || p.provolatile::text
         || '|' || COALESCE((SELECT pg_catalog.string_agg(setting, ';' ORDER BY setting COLLATE "C")
                               FROM (SELECT pg_catalog.regexp_replace(raw, '\\s+', '', 'g') AS setting
                                       FROM pg_catalog.unnest(p.proconfig) AS raw) AS normalized), '')
         || '|' || pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p.prosrc, 'UTF8')), 'hex') AS key
    FROM pg_catalog.pg_proc AS p
    JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
    JOIN pg_catalog.pg_language AS l ON l.oid = p.prolang
   WHERE p.proname LIKE 'tenant\\_health\\_%'
   ORDER BY 1`,

  // The scope the repair relies on: the pair key the upsert targets, the
  // deferred exact-pointer key that makes a rotated scope's old snapshots
  // unpointable, the exact-source index behind it (150100 is concurrent and a
  // failed build can leave it invalid), and RLS on the protocol tables.
  scope: `SELECT
    (SELECT pg_catalog.array_to_string(pg_catalog.array_agg(attribute.attname::text ORDER BY key.position), ',')
       FROM pg_catalog.pg_constraint AS con
      CROSS JOIN LATERAL pg_catalog.unnest(con.conkey) WITH ORDINALITY AS key(attnum, position)
       JOIN pg_catalog.pg_attribute AS attribute
         ON attribute.attrelid = con.conrelid AND attribute.attnum = key.attnum
      WHERE con.conrelid = pg_catalog.to_regclass('public.tenant_health_source_authorities')
        AND con.contype = 'p') AS authority_key,
    (SELECT pg_catalog.count(*)::int FROM pg_catalog.pg_constraint AS con
      WHERE con.conrelid = pg_catalog.to_regclass('public.tenant_health_source_authorities')
        AND con.conname = 'tenant_health_source_authorities_exact_pointer_fkey'
        AND con.contype = 'f' AND con.convalidated AND con.condeferrable AND con.condeferred
        AND con.confrelid = pg_catalog.to_regclass('public.tenant_health_snapshots')) AS exact_pointer_key,
    (SELECT pg_catalog.count(*)::int FROM pg_catalog.pg_index AS idx
      WHERE idx.indexrelid = pg_catalog.to_regclass('public.tenant_health_snapshots_exact_source_key')
        AND idx.indisvalid AND idx.indisready AND idx.indisunique) AS exact_source_index,
    (SELECT pg_catalog.count(*)::int FROM pg_catalog.pg_class AS c
      WHERE c.oid IN (pg_catalog.to_regclass('public.tenant_health_source_authorities'),
                      pg_catalog.to_regclass('public.tenant_health_source_invalidations'),
                      pg_catalog.to_regclass('public.tenant_health_reconciliation_generations'))
        AND c.relrowsecurity) AS protocol_rls`,

  // Every receipt, not only this generation's: a foreign one refuses.
  receipts: `SELECT generation::text AS generation, protocol_fingerprint::text AS fingerprint
    FROM public.tenant_health_reconciliation_generations ORDER BY generation`,

  // Holds after completion for as long as every writer participates: a tenant
  // and its authority are created and retired in one transaction, and a
  // writer appends only where an authority exists. A pending append on a DEAD
  // authority is valid (a late append after a deletion's drain) and is not
  // counted here; only an append with no authority row at all is. Read in one
  // statement, so one snapshot. `receipt_xid` is the transaction id that
  // inserted THIS generation's receipt, and `snapshot_xmax` bounds every id
  // that snapshot could see: together they give the barrier mark.
  structure: `SELECT
    (SELECT pg_catalog.count(*) FROM public.customer_tenants AS tenant
      WHERE NOT EXISTS (SELECT 1 FROM public.tenant_health_source_authorities AS authority
                         WHERE authority.organization_id = tenant.organization_id
                           AND authority.customer_tenant_id = tenant.id AND authority.live))::text AS unauthorized,
    (SELECT pg_catalog.count(*) FROM public.tenant_health_source_authorities AS authority
      WHERE authority.live AND NOT EXISTS (SELECT 1 FROM public.customer_tenants AS tenant
                                            WHERE ${tenantMatches('authority')}))::text AS live_orphans,
    (SELECT pg_catalog.count(*) FROM public.tenant_health_source_invalidations AS invalidation
      WHERE NOT ${hasAuthority('invalidation', '')})::text AS pending_without_authority,
    (SELECT receipt.xmin::text FROM public.tenant_health_reconciliation_generations AS receipt
      WHERE receipt.generation = $1) AS receipt_xid,
    pg_catalog.pg_snapshot_xmax(pg_catalog.pg_current_snapshot())::text AS snapshot_xmax`,

  // Every pending append falls in exactly one class: no authority row at all
  // (refused), a current pair's (rotated and folded, a dead authority's late
  // appends included: same-id reuse), a live orphan's (retired and folded), or
  // an absent tombstone's (preserved, never folded).
  before: `SELECT
    (SELECT pg_catalog.count(*) FROM public.customer_tenants AS tenant
      WHERE EXISTS (SELECT 1 FROM public.tenant_health_source_authorities AS authority
                     WHERE ${authorityOfTenant}))::text AS current_with_authority,
    (SELECT pg_catalog.count(*) FROM public.customer_tenants AS tenant
      WHERE NOT EXISTS (SELECT 1 FROM public.tenant_health_source_authorities AS authority
                         WHERE ${authorityOfTenant}))::text AS current_without_authority,
    (SELECT pg_catalog.count(*) FROM public.tenant_health_source_authorities AS authority
      WHERE authority.live AND NOT EXISTS (SELECT 1 FROM public.customer_tenants AS tenant
                                            WHERE ${tenantMatches('authority')}))::text AS live_orphans,
    (SELECT pg_catalog.count(*) FROM public.tenant_health_source_authorities AS authority
      WHERE NOT authority.live AND NOT EXISTS (SELECT 1 FROM public.customer_tenants AS tenant
                                                WHERE ${tenantMatches('authority')}))::text AS absent_tombstones,
    ${tombstoneDigest('')} AS tombstone_digest,
    (SELECT pg_catalog.count(*) FROM public.tenant_health_source_invalidations AS invalidation
      WHERE NOT ${hasAuthority('invalidation', '')})::text AS pending_missing,
    (SELECT pg_catalog.count(*) FROM public.tenant_health_source_invalidations AS invalidation
      WHERE ${hasAuthority('invalidation', '')} AND ${isCurrent('invalidation')})::text AS pending_current,
    (SELECT pg_catalog.count(*) FROM public.tenant_health_source_invalidations AS invalidation
      WHERE ${hasAuthority('invalidation', ' AND authority.live')}
        AND NOT ${isCurrent('invalidation')})::text AS pending_orphan,
    (SELECT pg_catalog.count(*) FROM public.tenant_health_source_invalidations AS invalidation
      WHERE ${hasAuthority('invalidation', ' AND NOT authority.live')}
        AND NOT ${isCurrent('invalidation')})::text AS pending_tombstone,
    (SELECT pg_catalog.count(*) FROM public.tenant_health_source_invalidations)::text AS pending,
    (SELECT pg_catalog.count(*) FROM public.tenant_health_source_authorities)::text AS authorities,
    (SELECT pg_catalog.count(*) FROM public.customer_tenants)::text AS tenants`,

  // 1. ROTATE every current pair that has an authority, live or not. All the
  //    CTEs and the outer query share one snapshot, so `prior` reads the rows
  //    as they were before `rotated` changed them.
  rotate: `WITH current_pair AS (
    SELECT tenant.organization_id, tenant.id AS customer_tenant_id
      FROM public.customer_tenants AS tenant
  ), drained AS (
    DELETE FROM public.tenant_health_source_invalidations AS invalidation
     USING current_pair
     WHERE invalidation.organization_id = current_pair.organization_id
       AND invalidation.customer_tenant_id = current_pair.customer_tenant_id
    RETURNING invalidation.organization_id, invalidation.customer_tenant_id
  ), counted AS (
    SELECT drained.organization_id, drained.customer_tenant_id, pg_catalog.count(*)::bigint AS appended
      FROM drained GROUP BY drained.organization_id, drained.customer_tenant_id
  ), prior AS (
    SELECT authority.organization_id, authority.customer_tenant_id,
           authority.incarnation, authority.source_revision
      FROM public.tenant_health_source_authorities AS authority
      JOIN current_pair ON current_pair.organization_id = authority.organization_id
                       AND current_pair.customer_tenant_id = authority.customer_tenant_id
  ), rotated AS (
    UPDATE public.tenant_health_source_authorities AS authority
       SET incarnation = gen_random_uuid(),
           source_revision = authority.source_revision + public.tenant_health_charge_headroom_unit(
               authority.headroom_id_floor, authority.headroom_revision_floor)
             + COALESCE(counted.appended, 0::bigint),
           live = true,
           current_snapshot_id = NULL,
           current_observation_sequence = 0
      FROM current_pair
      LEFT JOIN counted
        ON counted.organization_id = current_pair.organization_id
       AND counted.customer_tenant_id = current_pair.customer_tenant_id
     WHERE authority.organization_id = current_pair.organization_id
       AND authority.customer_tenant_id = current_pair.customer_tenant_id
    RETURNING authority.organization_id, authority.customer_tenant_id,
              authority.incarnation, authority.source_revision
  )
  SELECT pg_catalog.count(*)::text AS changed,
         pg_catalog.count(*) FILTER (WHERE rotated.incarnation = prior.incarnation)::text AS same_incarnation,
         pg_catalog.count(*) FILTER (WHERE rotated.source_revision
           <> prior.source_revision + 1 + COALESCE(counted.appended, 0::bigint))::text AS wrong_revision,
         COALESCE(pg_catalog.sum(counted.appended), 0)::text AS drained
    FROM rotated
    JOIN prior USING (organization_id, customer_tenant_id)
    LEFT JOIN counted USING (organization_id, customer_tenant_id)`,

  // 2. INSERT an authority for every current pair that has none.
  insert: `WITH inserted AS (
    INSERT INTO public.tenant_health_source_authorities
      (organization_id, customer_tenant_id, incarnation, source_revision,
       live, current_snapshot_id, current_observation_sequence)
    SELECT tenant.organization_id, tenant.id, gen_random_uuid(), 1, true, NULL, 0
      FROM public.customer_tenants AS tenant
     WHERE NOT EXISTS (SELECT 1 FROM public.tenant_health_source_authorities AS authority
                        WHERE ${authorityOfTenant})
     ORDER BY tenant.organization_id, tenant.id
    RETURNING organization_id, customer_tenant_id
  )
  SELECT pg_catalog.count(*)::text AS changed FROM inserted`,

  // 3. RETIRE every live authority with no current pair. Already-dead absent
  //    tombstones do not match `authority.live` and are never touched.
  retire: `WITH orphan AS (
    SELECT authority.organization_id, authority.customer_tenant_id
      FROM public.tenant_health_source_authorities AS authority
     WHERE authority.live AND NOT EXISTS (SELECT 1 FROM public.customer_tenants AS tenant
                                           WHERE ${tenantMatches('authority')})
  ), drained AS (
    DELETE FROM public.tenant_health_source_invalidations AS invalidation
     USING orphan
     WHERE invalidation.organization_id = orphan.organization_id
       AND invalidation.customer_tenant_id = orphan.customer_tenant_id
    RETURNING invalidation.organization_id, invalidation.customer_tenant_id
  ), counted AS (
    SELECT drained.organization_id, drained.customer_tenant_id, pg_catalog.count(*)::bigint AS appended
      FROM drained GROUP BY drained.organization_id, drained.customer_tenant_id
  ), prior AS (
    SELECT authority.organization_id, authority.customer_tenant_id,
           authority.incarnation, authority.source_revision
      FROM public.tenant_health_source_authorities AS authority
      JOIN orphan ON orphan.organization_id = authority.organization_id
                 AND orphan.customer_tenant_id = authority.customer_tenant_id
  ), retired AS (
    UPDATE public.tenant_health_source_authorities AS authority
       SET source_revision = authority.source_revision + public.tenant_health_charge_headroom_unit(
               authority.headroom_id_floor, authority.headroom_revision_floor)
             + COALESCE(counted.appended, 0::bigint),
           live = false,
           current_snapshot_id = NULL,
           current_observation_sequence = 0
      FROM orphan
      LEFT JOIN counted
        ON counted.organization_id = orphan.organization_id
       AND counted.customer_tenant_id = orphan.customer_tenant_id
     WHERE authority.organization_id = orphan.organization_id
       AND authority.customer_tenant_id = orphan.customer_tenant_id
    RETURNING authority.organization_id, authority.customer_tenant_id,
              authority.incarnation, authority.source_revision
  )
  SELECT pg_catalog.count(*)::text AS changed,
         pg_catalog.count(*) FILTER (WHERE retired.incarnation <> prior.incarnation)::text AS changed_incarnation,
         pg_catalog.count(*) FILTER (WHERE retired.source_revision
           <> prior.source_revision + 1 + COALESCE(counted.appended, 0::bigint))::text AS wrong_revision,
         COALESCE(pg_catalog.sum(counted.appended), 0)::text AS drained,
         -- Handed back verbatim as one text parameter, so no array encoding
         -- depends on the driver.
         COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
             'organization_id', retired.organization_id, 'customer_tenant_id', retired.customer_tenant_id)
           ORDER BY retired.organization_id, retired.customer_tenant_id), '[]'::jsonb)::text AS retired_pairs
    FROM retired
    JOIN prior USING (organization_id, customer_tenant_id)
    LEFT JOIN counted USING (organization_id, customer_tenant_id)`,

  // The tombstone digest excludes exactly the rows step 3 retired, so it
  // compares the pre-existing absent tombstones, and their late appends, with
  // themselves.
  after: `SELECT
    (SELECT pg_catalog.count(*) FROM public.customer_tenants AS tenant
       LEFT JOIN public.tenant_health_source_authorities AS authority
         ON ${authorityOfTenant}
      WHERE authority.customer_tenant_id IS NULL OR NOT authority.live
         OR authority.current_snapshot_id IS NOT NULL
         OR authority.current_observation_sequence <> 0)::text AS unreconciled,
    (SELECT pg_catalog.count(*) FROM public.tenant_health_source_authorities AS authority
      WHERE authority.live AND NOT EXISTS (SELECT 1 FROM public.customer_tenants AS tenant
                                            WHERE ${tenantMatches('authority')}))::text AS live_orphans,
    (SELECT pg_catalog.count(*) FROM public.tenant_health_source_authorities AS authority
      WHERE authority.current_snapshot_id IS NOT NULL)::text AS pointers,
    (SELECT pg_catalog.count(*) FROM public.tenant_health_source_invalidations AS invalidation
      WHERE NOT ${hasAuthority('invalidation', '')})::text AS pending_missing,
    (SELECT pg_catalog.count(*) FROM public.tenant_health_source_invalidations AS invalidation
      WHERE ${isCurrent('invalidation')})::text AS pending_current,
    (SELECT pg_catalog.count(*) FROM public.tenant_health_source_invalidations)::text AS pending,
    (SELECT pg_catalog.count(*) FROM public.tenant_health_source_authorities)::text AS authorities,
    (SELECT pg_catalog.count(*) FROM public.customer_tenants)::text AS tenants,
    ${tombstoneDigest(`
        AND NOT EXISTS (SELECT 1 FROM pg_catalog.jsonb_to_recordset($1::text::jsonb)
                          AS retired(organization_id uuid, customer_tenant_id uuid)
                         WHERE ${authorityMatches('retired')})`)} AS tombstone_digest`,

  // THE SNAPSHOT BARRIER's raw evidence: two statements in one read-only
  // transaction, in this order (see the module header for what one
  // non-atomic read can and cannot prove). FIRST every other session
  // connected to this database, with no privilege, role, state or clock
  // FILTER: whether this role holds the statistics privilege for it (the
  // server's own test for showing a row in full) and its `backend_xmin` (null
  // when it holds no snapshot), read backend by backend on this transaction's
  // first access to pg_stat_activity. `fence` is this statement's own
  // snapshot xmax, the reference for widening the 32-bit xids;
  // `server_version_num`, which no session can set, decides whether this
  // server shows `backend_xmin` to every caller. This statement's own
  // parallel workers share its snapshot and are left out. THEN every prepared
  // transaction in this database, whatever its PREPARE time.
  barrierSessions: `SELECT pg_catalog.pg_snapshot_xmax(pg_catalog.pg_current_snapshot())::text AS fence,
    pg_catalog.current_setting('server_version_num') AS server_version_num,
    COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_array(
                COALESCE(pg_catalog.pg_has_role(CURRENT_USER, 'pg_read_all_stats', 'USAGE')
                  OR (activity.usesysid IS NOT NULL
                      AND pg_catalog.pg_has_role(CURRENT_USER, activity.usesysid, 'USAGE')), false),
                activity.backend_xmin::text) ORDER BY activity.pid)
               FROM pg_catalog.pg_stat_activity AS activity
              WHERE activity.datname = pg_catalog.current_database()
                AND activity.pid <> pg_catalog.pg_backend_pid()
                AND activity.leader_pid IS DISTINCT FROM pg_catalog.pg_backend_pid()), '[]'::jsonb)::text
      AS sessions`,
  barrierPrepared: `SELECT pg_catalog.count(*)::text AS prepared FROM pg_catalog.pg_prepared_xacts AS prepared
    WHERE prepared.database = pg_catalog.current_database()`,

  receipt: `INSERT INTO public.tenant_health_reconciliation_generations
    (generation, protocol_fingerprint) VALUES ($1, $2)`,
})

export const COMPLETE_RECONCILIATION_FINGERPRINT = createHash('sha256').update(JSON.stringify({
  generation: COMPLETE_RECONCILIATION_GENERATION,
  migrations: COMPLETE_RECONCILIATION_MIGRATIONS,
  triggers: COMPLETE_RECONCILIATION_TRIGGERS.map(triggerKey),
  functions: COMPLETE_RECONCILIATION_FUNCTIONS.map(functionKey),
  scope: { authorityKey: 'organization_id,customer_tenant_id', exactPointerKey: 1, exactSourceIndex: 1, protocolRls: 3 },
  settings: COMPLETE_RECONCILIATION_SETTINGS,
  transaction: COMPLETE_RECONCILIATION_TRANSACTION,
  sql: COMPLETE_RECONCILIATION_SQL,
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

export type ReconciliationRefusalReason =
  | 'MIGRATIONS_UNVERIFIED'
  | 'TRIGGERS_UNVERIFIED'
  | 'FUNCTIONS_UNVERIFIED'
  | 'SCOPE_UNVERIFIED'
  | 'GENERATION_MISMATCH'
  | 'FOREIGN_GENERATION'
  /** A pending append whose scope has no authority row at all. A DEAD authority's append is valid. */
  | 'PENDING_WITHOUT_AUTHORITY'
  | 'INVARIANT_FAILED'
  | 'RECEIPT_UNVERIFIED'
  | 'COMPLETED_STATE_DIVERGED'

export type ReconciliationCounts = {
  readonly rotated: bigint
  readonly inserted: bigint
  readonly retired: bigint
  /** Appends folded: current pairs' (same-id reuse of a dead authority included) and live orphans'. */
  readonly drained: bigint
  readonly preservedTombstones: bigint
  /** Late appends on absent tombstones, left pending and never folded. */
  readonly preservedTombstoneAppends: bigint
}

export type CompleteReconciliationAttempt =
  | { readonly outcome: 'completed'; readonly generation: string; readonly fingerprint: string;
      readonly counts: ReconciliationCounts }
  | { readonly outcome: 'already_completed'; readonly generation: string; readonly fingerprint: string }
  | { readonly outcome: 'deferred'; readonly reason: 'source_lock_unavailable' }
  | { readonly outcome: 'refused'; readonly reason: ReconciliationRefusalReason; readonly detail: readonly string[] }
  /** The body failed before commit was requested; it was rolled back. SQLSTATE only, never a message. */
  | { readonly outcome: 'failed'; readonly code: string | null }
  /** The body finished and the transaction still rejected: commit outcome unknown. */
  | { readonly outcome: 'unknown'; readonly code: string | null }

export type CompleteReconciliationVerification =
  /**
   * `barrierMark`: the receipt's own transaction id as a full 64-bit decimal,
   * never below the true id (see `barrierMarkOf`).
   */
  | { readonly state: 'ready'; readonly generation: string; readonly fingerprint: string; readonly barrierMark: string }
  | { readonly state: 'absent' }
  | { readonly state: 'refused'; readonly reason: ReconciliationRefusalReason; readonly detail: readonly string[] }

export type SnapshotBarrier =
  | { readonly state: 'passed' }
  /** Sessions still holding a snapshot that may predate the mark, or prepared transactions. */
  | { readonly state: 'waiting'; readonly older: bigint; readonly prepared: bigint }
  /**
   * UNMET PREREQUISITE: sessions that show no snapshot where that absence is
   * not shown to this reader: the server is not one verified to show
   * `backend_xmin` to every caller (PostgreSQL 16), and this role holds no
   * statistics privilege for those rows (pg_read_all_stats, or the privileges
   * of every role connected to this database). Readers stay closed.
   */
  | { readonly state: 'unobservable'; readonly sessions: bigint }

class ReconciliationRefusal extends Error {
  constructor(readonly reason: ReconciliationRefusalReason, readonly detail: readonly string[] = []) {
    super(`TENANT_HEALTH_COMPLETE_RECONCILIATION_${reason}`)
  }
}

/**
 * PostgreSQL's SQLSTATE classes (Appendix A, PostgreSQL 16). A five-character
 * code outside them is not taken as a SQLSTATE: Prisma's own codes (P1000 to
 * P9999, e.g. the P2010 raw-query wrapper) and Node's (EPIPE, EPERM) have the
 * same shape. PL/pgSQL's P0 class is a real class.
 */
const SQLSTATE_CLASSES = new Set(['00', '01', '02', '03', '08', '09', '0A', '0B', '0F', '0L', '0P', '0Z',
  '20', '21', '22', '23', '24', '25', '26', '27', '28', '2B', '2D', '2F', '34', '38', '39', '3B', '3D', '3F',
  '40', '42', '44', '53', '54', '55', '57', '58', '72', 'F0', 'HV', 'P0', 'XX'])
const isSqlState = (candidate: unknown): candidate is string => typeof candidate === 'string'
  && /^[0-9A-Z]{5}$/.test(candidate) && SQLSTATE_CLASSES.has(candidate.slice(0, 2))

/**
 * The ONE SQLSTATE an error carries, or null. Read from every place the
 * installed client and driver put one: the error itself (a pg error), Prisma's
 * `meta.code`, a raw statement's wrapped adapter error
 * (`meta.driverAdapterError.cause`, under P2010), and the bare adapter error a
 * failed COMMIT rejects with (`cause`). Wrapper codes are never taken. When
 * two places disagree the answer is AMBIGUOUS and null, never a guess.
 */
export function sqlStateOf(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null
  const value = error as { code?: unknown; cause?: unknown; meta?: { code?: unknown;
    driverAdapterError?: { cause?: { code?: unknown; originalCode?: unknown } } } }
  const found = new Set<string>()
  const offer = (candidate: unknown) => { if (isSqlState(candidate)) found.add(candidate) }
  offer(value.code)
  offer(value.meta?.code)
  const wrapped = value.meta?.driverAdapterError?.cause
  offer(wrapped?.originalCode)
  offer(wrapped?.code)
  if (typeof value.cause === 'object' && value.cause !== null) {
    const bare = value.cause as { code?: unknown; originalCode?: unknown }
    offer(bare.originalCode)
    offer(bare.code)
  }
  return found.size === 1 ? [...found][0] : null
}

/** Deferral is decided by the one unambiguous SQLSTATE, and only for the lock statement (see the caller). */
function isLockUnavailable(error: unknown): boolean {
  return sqlStateOf(error) === '55P03'
}

/** One text count, refusing anything that is not a canonical non-negative integer. */
function count(value: unknown, label: string): bigint {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value)) {
    throw new ReconciliationRefusal('INVARIANT_FAILED', [`unreadable:${label}`])
  }
  return BigInt(value)
}

async function single<Row>(tx: ReconciliationTx, sql: string, label: string, ...values: unknown[]): Promise<Row> {
  const rows = await tx.$queryRawUnsafe<Row[]>(sql, ...values)
  if (!Array.isArray(rows) || rows.length !== 1) throw new ReconciliationRefusal('INVARIANT_FAILED', [`rows:${label}`])
  return rows[0]
}

function difference(expected: readonly string[], installed: readonly string[]): string[] {
  const want = new Set(expected)
  const have = new Set(installed)
  return [
    ...expected.filter(key => !have.has(key)).map(key => `missing:${key.split('|').slice(0, 2).join('|')}`),
    ...installed.filter(key => !want.has(key)).map(key => `unexpected:${key.split('|').slice(0, 2).join('|')}`),
  ]
}

/** Every prerequisite, read inside the caller's transaction. Refuses with names only. */
async function checkPrerequisites(tx: ReconciliationTx): Promise<void> {
  const applied = await tx.$queryRawUnsafe<Array<{
    migration_name: string; checksum: string; finished: boolean; rolled_back: boolean
  }>>(COMPLETE_RECONCILIATION_SQL.migrations, COMPLETE_RECONCILIATION_MIGRATIONS.map(([name]) => name))
  const migrationProblems: string[] = []
  for (const [name, checksum] of COMPLETE_RECONCILIATION_MIGRATIONS) {
    const rows = applied.filter(row => row.migration_name === name)
    if (rows.length !== 1 || rows[0].finished !== true || rows[0].rolled_back !== false
      || rows[0].checksum !== checksum) migrationProblems.push(`unverified:${name}`)
  }
  for (const row of applied) {
    if (row.finished !== true && row.rolled_back !== true) migrationProblems.push(`unfinished:${row.migration_name}`)
  }
  if (migrationProblems.length > 0) throw new ReconciliationRefusal('MIGRATIONS_UNVERIFIED', migrationProblems)

  const triggers = await tx.$queryRawUnsafe<Array<{ key: string }>>(COMPLETE_RECONCILIATION_SQL.triggers)
  const triggerProblems = difference(COMPLETE_RECONCILIATION_TRIGGERS.map(triggerKey), triggers.map(row => row.key))
  if (triggerProblems.length > 0) throw new ReconciliationRefusal('TRIGGERS_UNVERIFIED', triggerProblems)

  const functions = await tx.$queryRawUnsafe<Array<{ key: string }>>(COMPLETE_RECONCILIATION_SQL.functions)
  const functionProblems = difference(COMPLETE_RECONCILIATION_FUNCTIONS.map(functionKey), functions.map(row => row.key))
  if (functionProblems.length > 0) throw new ReconciliationRefusal('FUNCTIONS_UNVERIFIED', functionProblems)

  const scope = await single<{
    authority_key: string | null; exact_pointer_key: number; exact_source_index: number; protocol_rls: number
  }>(tx, COMPLETE_RECONCILIATION_SQL.scope, 'scope')
  const scopeProblems = [
    scope.authority_key === 'organization_id,customer_tenant_id' ? null : 'authority_key',
    scope.exact_pointer_key === 1 ? null : 'exact_pointer_key',
    scope.exact_source_index === 1 ? null : 'exact_source_index',
    scope.protocol_rls === 3 ? null : 'protocol_rls',
  ].filter((problem): problem is string => problem !== null)
  if (scopeProblems.length > 0) throw new ReconciliationRefusal('SCOPE_UNVERIFIED', scopeProblems)
}

/**
 * The receipt decision table, read under the caller's locks or snapshot:
 *   none                                   -> 'none'
 *   exactly this generation's exact receipt -> 'exact'
 *   this generation, another fingerprint    -> GENERATION_MISMATCH
 *   any other generation, alone or beside   -> FOREIGN_GENERATION
 */
async function receiptDecision(tx: ReconciliationTx): Promise<'none' | 'exact'> {
  const receipts = await tx.$queryRawUnsafe<Array<{ generation: string; fingerprint: string }>>(
    COMPLETE_RECONCILIATION_SQL.receipts)
  const own = receipts.filter(row => row.generation === COMPLETE_RECONCILIATION_GENERATION)
  if (own.some(row => row.fingerprint !== COMPLETE_RECONCILIATION_FINGERPRINT)) {
    throw new ReconciliationRefusal('GENERATION_MISMATCH')
  }
  if (receipts.length > own.length) throw new ReconciliationRefusal('FOREIGN_GENERATION')
  if (own.length > 1) throw new ReconciliationRefusal('RECEIPT_UNVERIFIED', ['duplicate'])
  return own.length === 1 ? 'exact' : 'none'
}

/** The completed state, re-read before a receipt is credited. Returns the barrier mark. */
async function checkStructure(tx: ReconciliationTx): Promise<string> {
  const structure = await single<{ unauthorized: string; live_orphans: string; pending_without_authority: string;
    receipt_xid: unknown; snapshot_xmax: unknown }>(tx, COMPLETE_RECONCILIATION_SQL.structure, 'structure',
    COMPLETE_RECONCILIATION_GENERATION)
  const diverged = (['unauthorized', 'live_orphans', 'pending_without_authority'] as const)
    .filter(label => count(structure[label], label) !== 0n)
  if (diverged.length > 0) throw new ReconciliationRefusal('COMPLETED_STATE_DIVERGED', diverged)
  const mark = barrierMarkOf(structure.receipt_xid, structure.snapshot_xmax)
  if (mark === null) throw new ReconciliationRefusal('INVARIANT_FAILED', ['unreadable:barrier_mark'])
  return mark
}

const XID_SPACE = 1n << 32n
const HALF_XID_SPACE = 1n << 31n
const DECIMAL = /^(0|[1-9][0-9]*)$/
const MAX_FULL_XID = (1n << 63n) - 1n

/**
 * The receipt's full 64-bit transaction id, from its 32-bit `xmin` and the
 * xmax of the snapshot that saw it committed (so the receipt's id is below
 * it): the LARGEST id below that xmax with those low 32 bits. That is exact
 * while the receipt is younger than 2^32 transactions, and otherwise ABOVE the
 * true id, which only makes the barrier wait longer. (A receipt that old is
 * frozen, older than every live snapshot, so no safety depends on it.) Null for
 * anything that is not a canonical id.
 */
export function barrierMarkOf(receiptXid: unknown, snapshotXmax: unknown): string | null {
  if (typeof receiptXid !== 'string' || !DECIMAL.test(receiptXid)) return null
  if (typeof snapshotXmax !== 'string' || !DECIMAL.test(snapshotXmax)) return null
  const low = BigInt(receiptXid)
  const xmax = BigInt(snapshotXmax)
  if (low === 0n || low >= XID_SPACE || xmax < 2n || xmax > MAX_FULL_XID) return null
  const below = xmax - 1n
  const mark = below - ((((below - low) % XID_SPACE) + XID_SPACE) % XID_SPACE)
  return mark >= 1n ? mark.toString() : null
}

/** One session as the barrier lists it: [statistics privilege held, backend_xmin or null]. */
export type BarrierSession = readonly [privileged: boolean, backendXmin: string | null]

/** The barrier's raw evidence: the sessions, read first, then the prepared transactions. */
export type SnapshotBarrierEvidence = {
  /** The sessions statement's own snapshot xmax: the reference for widening 32-bit xids. */
  readonly fence: bigint
  /** Whether this server shows `backend_xmin` to every caller (`backendXminShownToEveryCaller`). */
  readonly backendXminShownToAll: boolean
  readonly sessions: readonly BarrierSession[]
  readonly prepared: bigint
}

/**
 * Server major versions verified to show `backend_xmin` to EVERY caller:
 * PostgreSQL 16 sets `backend_xid` and `backend_xmin` among the values
 * available to all callers (pgstatfuncs.c:329-339), and only the activity
 * columns sit behind the statistics privilege (:581-608). On these a missing
 * `backend_xmin` is the server saying "no snapshot", whoever reads it. A
 * version not listed is not verified here; the privilege fallback applies.
 */
export const BACKEND_XMIN_SHOWN_TO_ALL_MAJORS: readonly number[] = Object.freeze([16])

/** True only for a `server_version_num` whose major version is listed above. */
export function backendXminShownToEveryCaller(serverVersionNum: number): boolean {
  return Number.isSafeInteger(serverVersionNum) && serverVersionNum >= 100_000
    && BACKEND_XMIN_SHOWN_TO_ALL_MAJORS.includes(Math.floor(serverVersionNum / 10_000))
}

/**
 * THE ADMISSION RULE, pure, one session at a time (see the module header for
 * why that suffices for supported writers and only for them). `mark` is a
 * verification's `barrierMark`. A 32-bit `backend_xmin` is widened to the full
 * id nearest the fence: a live snapshot's xmin is within 2^31 of the next id,
 * so the widening is exact for every session that can be listed.
 */
export function classifySnapshotBarrier(mark: bigint, evidence: SnapshotBarrierEvidence): SnapshotBarrier {
  const { fence, backendXminShownToAll, sessions, prepared } = evidence
  if (mark < 1n || fence <= mark || prepared < 0n) throw new Error('TENANT_HEALTH_RECONCILIATION_BARRIER_INCOHERENT')
  let unknown = 0n
  let older = 0n
  for (const [privileged, backendXmin] of sessions) {
    if (backendXmin === null) {
      if (!backendXminShownToAll && !privileged) unknown += 1n
      continue
    }
    const low = BigInt(backendXmin)
    const delta = ((((low - (fence % XID_SPACE)) % XID_SPACE) + XID_SPACE + HALF_XID_SPACE) % XID_SPACE)
      - HALF_XID_SPACE
    if (fence + delta <= mark) older += 1n
  }
  if (unknown > 0n) return { state: 'unobservable', sessions: unknown }
  if (older > 0n || prepared > 0n) return { state: 'waiting', older, prepared }
  return { state: 'passed' }
}

function invariant(condition: boolean, label: string): void {
  if (!condition) throw new ReconciliationRefusal('INVARIANT_FAILED', [label])
}

/** The retire statement's JSON pair list, counted; anything else is unreadable. */
function retiredPairCount(value: unknown): bigint {
  if (typeof value !== 'string') return -1n
  try {
    const pairs: unknown = JSON.parse(value)
    if (!Array.isArray(pairs)) return -1n
    const wellFormed = pairs.every(pair => typeof pair === 'object' && pair !== null
      && typeof (pair as Record<string, unknown>).organization_id === 'string'
      && typeof (pair as Record<string, unknown>).customer_tenant_id === 'string')
    return wellFormed ? BigInt(pairs.length) : -1n
  } catch {
    return -1n
  }
}

async function reconcile(tx: ReconciliationTx): Promise<ReconciliationCounts> {
  const before = await single<Record<string, string>>(tx, COMPLETE_RECONCILIATION_SQL.before, 'before')
  const withAuthority = count(before.current_with_authority, 'current_with_authority')
  const withoutAuthority = count(before.current_without_authority, 'current_without_authority')
  const liveOrphans = count(before.live_orphans, 'live_orphans')
  const absentTombstones = count(before.absent_tombstones, 'absent_tombstones')
  const pendingMissing = count(before.pending_missing, 'pending_missing')
  const pendingCurrent = count(before.pending_current, 'pending_current')
  const pendingOrphan = count(before.pending_orphan, 'pending_orphan')
  const pendingTombstone = count(before.pending_tombstone, 'pending_tombstone')
  const pending = count(before.pending, 'pending')
  const authorities = count(before.authorities, 'authorities')
  const tenants = count(before.tenants, 'tenants')
  // The only ambiguous append: no authority row exists for its scope, so no
  // revision anywhere accounts for it. A dead authority's late append is not
  // this case; it is preserved (absent tenant) or folded (current tenant).
  if (pendingMissing !== 0n) throw new ReconciliationRefusal('PENDING_WITHOUT_AUTHORITY')
  invariant(withAuthority + withoutAuthority === tenants, 'tenant_partition')
  invariant(pendingCurrent + pendingOrphan + pendingTombstone === pending, 'pending_partition')

  const rotated = await single<Record<string, string>>(tx, COMPLETE_RECONCILIATION_SQL.rotate, 'rotate')
  invariant(count(rotated.changed, 'rotated') === withAuthority, 'rotated_count')
  invariant(count(rotated.same_incarnation, 'rotated_same_incarnation') === 0n, 'rotated_incarnation')
  invariant(count(rotated.wrong_revision, 'rotated_wrong_revision') === 0n, 'rotated_revision')
  invariant(count(rotated.drained, 'rotated_drained') === pendingCurrent, 'rotated_drained')

  const inserted = await single<Record<string, string>>(tx, COMPLETE_RECONCILIATION_SQL.insert, 'insert')
  invariant(count(inserted.changed, 'inserted') === withoutAuthority, 'inserted_count')

  const retired = await single<Record<string, string>>(tx, COMPLETE_RECONCILIATION_SQL.retire, 'retire')
  invariant(count(retired.changed, 'retired') === liveOrphans, 'retired_count')
  invariant(count(retired.changed_incarnation, 'retired_changed_incarnation') === 0n, 'retired_incarnation')
  invariant(count(retired.wrong_revision, 'retired_wrong_revision') === 0n, 'retired_revision')
  invariant(count(retired.drained, 'retired_drained') === pendingOrphan, 'retired_drained')
  invariant(retiredPairCount(retired.retired_pairs) === liveOrphans, 'retired_pairs')

  const after = await single<Record<string, string>>(tx, COMPLETE_RECONCILIATION_SQL.after, 'after',
    retired.retired_pairs)
  invariant(count(after.unreconciled, 'unreconciled') === 0n, 'current_pairs_reconciled')
  invariant(count(after.live_orphans, 'after_live_orphans') === 0n, 'no_live_orphan')
  invariant(count(after.pointers, 'pointers') === 0n, 'no_pointer_survives')
  invariant(count(after.pending_missing, 'after_pending_missing') === 0n, 'no_unauthorized_append')
  invariant(count(after.pending_current, 'after_pending_current') === 0n, 'current_appends_folded')
  invariant(count(after.pending, 'after_pending') === pendingTombstone, 'tombstone_appends_preserved')
  invariant(count(after.authorities, 'after_authorities') === authorities + withoutAuthority, 'authority_count')
  invariant(count(after.tenants, 'after_tenants') === tenants, 'tenant_count')
  invariant(after.tombstone_digest === before.tombstone_digest, 'absent_tombstones_preserved')

  return { rotated: withAuthority, inserted: withoutAuthority, retired: liveOrphans,
    drained: pendingCurrent + pendingOrphan, preservedTombstones: absentTombstones,
    preservedTombstoneAppends: pendingTombstone }
}

/**
 * One bounded attempt. Never retries, never writes migration history, and
 * returns `completed` or `already_completed` only from a committed transaction.
 */
export async function attemptCompleteReconciliation(
  database: ReconciliationDatabase,
): Promise<CompleteReconciliationAttempt> {
  let lockConflict: unknown
  let refusal: ReconciliationRefusal | undefined
  let bodyFinished = false
  try {
    const result = await database.$transaction(async (tx): Promise<CompleteReconciliationAttempt> => {
      for (const setting of COMPLETE_RECONCILIATION_SETTINGS) await tx.$executeRawUnsafe(setting)
      try {
        await tx.$executeRawUnsafe(COMPLETE_RECONCILIATION_SQL.lock)
      } catch (error) {
        if (isLockUnavailable(error)) lockConflict = error
        throw error // leave the transaction before classifying a deferral
      }
      try {
        await checkPrerequisites(tx)
        if (await receiptDecision(tx) === 'exact') {
          // Not trust on the receipt alone: the completed state must still
          // hold, or the receipt is not credited.
          await checkStructure(tx)
          bodyFinished = true
          return { outcome: 'already_completed', generation: COMPLETE_RECONCILIATION_GENERATION,
            fingerprint: COMPLETE_RECONCILIATION_FINGERPRINT }
        }
        const counts = await reconcile(tx)
        const recorded = await tx.$executeRawUnsafe(COMPLETE_RECONCILIATION_SQL.receipt,
          COMPLETE_RECONCILIATION_GENERATION, COMPLETE_RECONCILIATION_FINGERPRINT)
        invariant(recorded === 1, 'receipt_inserted')
        const receipts = await tx.$queryRawUnsafe<Array<{ generation: string; fingerprint: string }>>(
          COMPLETE_RECONCILIATION_SQL.receipts)
        if (receipts.length !== 1 || receipts[0].generation !== COMPLETE_RECONCILIATION_GENERATION
          || receipts[0].fingerprint !== COMPLETE_RECONCILIATION_FINGERPRINT) {
          throw new ReconciliationRefusal('RECEIPT_UNVERIFIED', ['readback'])
        }
        bodyFinished = true
        return { outcome: 'completed', generation: COMPLETE_RECONCILIATION_GENERATION,
          fingerprint: COMPLETE_RECONCILIATION_FINGERPRINT, counts }
      } catch (error) {
        if (error instanceof ReconciliationRefusal) refusal = error
        throw error
      }
    }, COMPLETE_RECONCILIATION_TRANSACTION)
    return result
  } catch (error) {
    if (lockConflict !== undefined && error === lockConflict) {
      return { outcome: 'deferred', reason: 'source_lock_unavailable' }
    }
    if (refusal !== undefined && error === refusal) {
      return { outcome: 'refused', reason: refusal.reason, detail: refusal.detail }
    }
    // A rejection after the body returned is a commit (or post-commit) failure:
    // the receipt may exist. Never relabel it as a rollback or as success.
    if (bodyFinished) return { outcome: 'unknown', code: sqlStateOf(error) }
    return { outcome: 'failed', code: sqlStateOf(error) }
  }
}

/**
 * Lock-free verification in one read-only REPEATABLE READ snapshot: the exact
 * prerequisites, the receipt decision and the structural invariants. This, not
 * an attempt's own answer, is what a reader may trust, and only together with
 * `checkSnapshotBarrier`. Errors other than a refusal propagate to the caller,
 * which must treat them as not ready.
 */
export async function verifyCompleteReconciliation(
  database: ReconciliationDatabase,
): Promise<CompleteReconciliationVerification> {
  let refusal: ReconciliationRefusal | undefined
  try {
    return await database.$transaction(async (tx): Promise<CompleteReconciliationVerification> => {
      await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY')
      await tx.$executeRawUnsafe("SET LOCAL statement_timeout = '5s'")
      await tx.$executeRawUnsafe('SET LOCAL row_security = off')
      try {
        await checkPrerequisites(tx)
        if (await receiptDecision(tx) === 'none') return { state: 'absent' }
        const barrierMark = await checkStructure(tx)
        return { state: 'ready', generation: COMPLETE_RECONCILIATION_GENERATION,
          fingerprint: COMPLETE_RECONCILIATION_FINGERPRINT, barrierMark }
      } catch (error) {
        if (error instanceof ReconciliationRefusal) refusal = error
        throw error
      }
    }, COMPLETE_RECONCILIATION_VERIFY_TRANSACTION)
  } catch (error) {
    if (refusal !== undefined && error === refusal) {
      return { state: 'refused', reason: refusal.reason, detail: refusal.detail }
    }
    throw error
  }
}

/**
 * The barrier's raw evidence, read-only, in its own transaction: every other
 * session first, then every prepared transaction (that order is what lets a
 * transaction passing from its backend to PREPARE be seen in at least one).
 * Unreadable evidence throws; it is never a pass.
 */
export async function readSnapshotBarrierEvidence(database: ReconciliationDatabase): Promise<SnapshotBarrierEvidence> {
  return database.$transaction(async (tx): Promise<SnapshotBarrierEvidence> => {
    await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY')
    await tx.$executeRawUnsafe("SET LOCAL statement_timeout = '5s'")
    const unreadable = () => new Error('TENANT_HEALTH_RECONCILIATION_BARRIER_UNREADABLE')
    const read = await tx.$queryRawUnsafe<Array<{ fence: unknown; server_version_num: unknown; sessions: unknown }>>(
      COMPLETE_RECONCILIATION_SQL.barrierSessions)
    if (!Array.isArray(read) || read.length !== 1) throw unreadable()
    const { fence, server_version_num: serverVersionNum, sessions } = read[0]
    if (typeof fence !== 'string' || !DECIMAL.test(fence) || typeof sessions !== 'string'
      || typeof serverVersionNum !== 'string' || !/^[1-9][0-9]{5}$/.test(serverVersionNum)) throw unreadable()
    let listed: unknown
    try { listed = JSON.parse(sessions) } catch { throw unreadable() }
    if (!Array.isArray(listed)) throw unreadable()
    const rows: BarrierSession[] = listed.map(entry => {
      if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'boolean') throw unreadable()
      const xmin = entry[1]
      if (xmin !== null && (typeof xmin !== 'string' || !DECIMAL.test(xmin) || BigInt(xmin) >= XID_SPACE
        || BigInt(xmin) === 0n)) throw unreadable()
      return [entry[0], xmin] as const
    })
    const counted = await tx.$queryRawUnsafe<Array<{ prepared: unknown }>>(COMPLETE_RECONCILIATION_SQL.barrierPrepared)
    if (!Array.isArray(counted) || counted.length !== 1) throw unreadable()
    const { prepared } = counted[0]
    if (typeof prepared !== 'string' || !DECIMAL.test(prepared)) throw unreadable()
    return { fence: BigInt(fence), backendXminShownToAll: backendXminShownToEveryCaller(Number(serverVersionNum)),
      sessions: rows, prepared: BigInt(prepared) }
  }, COMPLETE_RECONCILIATION_BARRIER_TRANSACTION)
}

/**
 * The snapshot barrier for a mark a verification returned: the evidence,
 * classified by `classifySnapshotBarrier`. UNDER THE ADMISSION CONTRACT a pass
 * is final: no supported writer then holds a snapshot older than the mark,
 * and none can take one again. It is not final for a session that imports a
 * snapshot, which the contract excludes (see the module header). Errors,
 * unreadable evidence and an incoherent mark (a mark at or above the fence)
 * propagate and mean "not passed".
 */
export async function checkSnapshotBarrier(
  database: ReconciliationDatabase,
  mark: string,
): Promise<SnapshotBarrier> {
  if (typeof mark !== 'string' || !DECIMAL.test(mark) || BigInt(mark) < 1n || BigInt(mark) > MAX_FULL_XID) {
    throw new Error('TENANT_HEALTH_RECONCILIATION_BARRIER_MARK_INVALID')
  }
  return classifySnapshotBarrier(BigInt(mark), await readSnapshotBarrierEvidence(database))
}
