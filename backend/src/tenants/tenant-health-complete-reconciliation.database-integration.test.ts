import assert from 'node:assert/strict'
import { createHash, createHmac, pbkdf2Sync, randomBytes, randomUUID } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import pg from 'pg'
import { PrismaPg } from '@prisma/adapter-pg'
import type { AuthenticatedIdentity } from '../auth/auth.types.js'
import { PrismaClient } from '../generated/prisma/client.js'
import { assertDisposableTestDatabase } from '../prisma/native-alert-test-database.js'
import { createAdapter } from '../prisma/prisma.service.js'
import { TENANT_SYNC_LEASE_MS } from './scheduled-sync-selection.js'
import {
  COMPLETE_RECONCILIATION_BARRIER_TRANSACTION,
  COMPLETE_RECONCILIATION_FINGERPRINT,
  COMPLETE_RECONCILIATION_GENERATION,
  COMPLETE_RECONCILIATION_LOCK_ORDER,
  COMPLETE_RECONCILIATION_MIGRATIONS,
  COMPLETE_RECONCILIATION_SETTINGS,
  COMPLETE_RECONCILIATION_SQL,
  COMPLETE_RECONCILIATION_TRANSACTION,
  COMPLETE_RECONCILIATION_TRIGGERS,
  attemptCompleteReconciliation,
  checkSnapshotBarrier,
  classifySnapshotBarrier,
  readSnapshotBarrierEvidence,
  sqlStateOf,
  verifyCompleteReconciliation,
  type CompleteReconciliationAttempt,
  type ReconciliationDatabase,
  type ReconciliationTx,
  type SnapshotBarrier,
} from './tenant-health-complete-reconciliation.js'
import {
  RECONCILIATION_GATE_POLICY,
  SUPPORTED_WRITERS_ONLY,
  TenantHealthReconciliationGate,
} from './tenant-health-reconciliation-gate.js'
import { TenantsService } from './tenants.service.js'
import {
  attemptHistoricalHealthReconciliation,
  HISTORICAL_RECONCILIATION_GENERATION,
} from './tenant-health-historical-reconciliation.js'
import {
  captureSourceObservation, publishTenantHealthObservation,
  type HealthPublicationStore, type HealthPublicationTx, type HealthSourceScope, type PreviousHealthEvaluation,
} from './tenant-health-source-publication.js'

/*
 * HAW-70 COMPLETE RECONCILIATION -- REGISTERED PHYSICAL WITNESS.
 *
 * Only the registered hosted disposable service, and inside it only scratch
 * databases this file creates and drops: released main's 81 migrations and
 * the twenty upgrade stops are applied from their exact reviewed bytes to a
 * template, with the backfill gap, same-id reuse, orphans and tombstones
 * produced BETWEEN the stops by the stops' own triggers; every case then runs
 * on its own clone. As in the source-authority suite, the provider is MODELLED
 * by the service superuser, which also runs the reconciliation: privileges and
 * row security of the production role are not exercised here.
 *
 * THE REGISTERED DATABASE ITSELF is read, never written. It is read for its
 * catalogs (the role list, the superuser flag, leftover scratch database
 * names) and for one metadata digest of its migration history
 * (`_prisma_migrations`: id, name, checksum, finish time and step count),
 * taken before the run and required unchanged after it; no other table of it
 * is read. What the file writes through that connection is cluster-level and
 * scratch only: CREATE and DROP of the databases it names with this run's
 * prefix and of the scratch roles below, and role grants to those roles.
 * Every connection that reads or writes a fixture table is opened to a scratch
 * database this run created, and `scratch` refuses any other.
 *
 * What a fixture produces by a direct protocol-table write rather than through
 * a reviewed writer is named MODELLED where it is written. The source change
 * every race uses is released main's sync claim, not a timestamp touch: its
 * lease predicate and columns in one scoped statement (`claimSyncRow`) and, in
 * the serving cases, in released main's own two steps, a lookup and then an
 * update by the row id it read (`lookUpUsersRow`, `claimSyncRowById`).
 * `captureAndPublish` is PROTOCOL LEVEL ONLY: the real capture and publisher
 * with a constant UNKNOWN evaluation and an empty payload. The serving paths
 * are proved separately, through the real TenantsService list and single reads
 * with an injected gate, on rows whose served and persisted content the claim
 * changes: each path ALONE, on its own clone, as the first publisher onto a
 * known empty pointer. Each is entered at a public in-process entrypoint of a
 * private seam that public callers not driven here share.
 *
 * Every injected fault is proved from OUTSIDE the attempt it disturbs: that it
 * fired, where, and with what effect. Nothing the harness can throw is ever
 * the result a case accepts; a timeout or missing evidence fails the case.
 *
 * Scratch roles this file creates (the provider model, a switching login, an
 * unprivileged reader) are dropped with the run and the service's role set is
 * checked afterwards. The login's password is random per run, never logged or
 * stored, and only its SCRAM verifier reaches the server.
 *
 * THE ADMISSION CONTRACT (supported writers only: no session imports a
 * snapshot) holds on these scratch databases, and every enforcing gate here
 * declares it, except where a case drives the excluded class on purpose: one
 * case IMPORTS a pre-receipt snapshot, with no gate, to show why importers are
 * excluded. What PostgreSQL 16 actually shows an unprivileged reader
 * (`backend_xmin`) and withholds (the activity columns) is read directly.
 */

const RUN = process.env.HAWKVIEW_RUN_DATABASE_INTEGRATION_TESTS === '1'
  && process.env.HAWKVIEW_CI_DISPOSABLE_POSTGRES === '1'
const URL = RUN ? assertDisposableTestDatabase().toString() : undefined
const LOCAL_PROFILE = RUN && new globalThis.URL(URL!).port === '55432'

const MIGRATIONS_DIRECTORY = fileURLToPath(new globalThis.URL('../../prisma/migrations/', import.meta.url))
const UPGRADE_SOURCE_MANIFEST = fileURLToPath(
  new globalThis.URL('../../scripts/haw70-upgrade-source-manifest.json', import.meta.url))
const RELEASED_MAIN_COMMIT = '8acedbf42fffa9e9933d454280a7567589c33507'
const STOPS = COMPLETE_RECONCILIATION_MIGRATIONS.map(([name]) => name)
const STOP = {
  backfill: '20261109150400_tenant_health_source_authority_backfill',
  tombstone: '20261113021500_tenant_health_tenant_deletion_tombstone',
  insertTrigger: '20261113144000_tenant_health_authority_on_tenant_insert',
} as const

function sqlState(expected: string) {
  return (error: unknown): boolean =>
    typeof error === 'object' && error !== null && 'code' in error && error.code === expected
}

/** Released main's and the twenty stops' exact bytes, checked against the manifest AND the runner's own pins. */
function migrationBytes(): { main: [string, Buffer][]; stops: [string, Buffer][] } {
  const manifest = JSON.parse(readFileSync(UPGRADE_SOURCE_MANIFEST, 'utf8')) as {
    baselineCommit: string
    baselineFiles: { path: string; sha256: string }[]
    candidateFiles: { path: string; sha256: string }[]
  }
  assert.equal(manifest.baselineCommit, RELEASED_MAIN_COMMIT)
  const migrationOf = (files: { path: string; sha256: string }[]) => new Map(files
    .filter(file => /^backend\/prisma\/migrations\/\d{14}_[a-z0-9_]+\/migration\.sql$/.test(file.path))
    .map(file => [file.path.split('/')[3], file.sha256]))
  const released = migrationOf(manifest.baselineFiles)
  const candidate = migrationOf(manifest.candidateFiles)
  const present = readdirSync(MIGRATIONS_DIRECTORY).filter(name => /^\d{14}_/.test(name)).sort()
  assert.deepEqual(present, [...candidate.keys()].sort())
  assert.equal(released.size, 81)
  assert.deepEqual(present.filter(name => !released.has(name)), STOPS, 'the runner pins exactly the upgrade stops')
  const read = (name: string) => {
    const bytes = readFileSync(`${MIGRATIONS_DIRECTORY}${name}/migration.sql`)
    assert.equal(createHash('sha256').update(bytes).digest('hex'), candidate.get(name), `${name}: reviewed bytes`)
    return bytes
  }
  for (const [name, checksum] of COMPLETE_RECONCILIATION_MIGRATIONS) assert.equal(candidate.get(name), checksum, name)
  return {
    main: present.filter(name => released.has(name)).map(name => [name, read(name)]),
    stops: STOPS.map(name => [name, read(name)]),
  }
}

/** One migration as Prisma records it: a history row, the exact bytes as one script, finished. */
async function applyMigration(session: pg.Client, name: string, bytes: Buffer): Promise<void> {
  const id = randomUUID()
  await session.query(`INSERT INTO public._prisma_migrations (id, checksum, migration_name, started_at)
    VALUES ($1, $2, $3, now())`, [id, createHash('sha256').update(bytes).digest('hex'), name])
  try { await session.query(bytes.toString('utf8')) } catch (error) {
    throw new Error(`${name}: the migration script failed`, { cause: error })
  }
  await session.query(`UPDATE public._prisma_migrations SET finished_at = now(), applied_steps_count = 1
    WHERE id = $1`, [id])
}

/** The provider model a hosted project starts with (as the source-authority suite installs it). */
async function installProvider(owner: pg.Client): Promise<void> {
  await owner.query(`CREATE TABLE public._prisma_migrations (id VARCHAR(36) PRIMARY KEY NOT NULL,
    checksum VARCHAR(64) NOT NULL, finished_at TIMESTAMPTZ, migration_name VARCHAR(255) NOT NULL, logs TEXT,
    rolled_back_at TIMESTAMPTZ, started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    applied_steps_count INTEGER NOT NULL DEFAULT 0)`)
  await owner.query('GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role')
  for (const kind of ['TABLES', 'SEQUENCES', 'FUNCTIONS']) {
    await owner.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON ${kind} TO anon, authenticated, service_role`)
  }
}

// ---------------------------------------------------------------------------
// Fixture identities. One organization; each tenant is one history.
// ---------------------------------------------------------------------------
const ORG = '7a700000-0000-4000-8000-000000000001'
const TENANT = {
  /** Backfilled, never deleted; given a pointer and a pending append in the case. */
  A: '7a700000-0000-4000-8000-0000000000a1',
  /** Deleted after the backfill, BEFORE the tombstone: a live orphan. */
  D1: '7a700000-0000-4000-8000-0000000000d1',
  /** Deleted and re-created before the tombstone: live with its predecessor's identity. */
  R1: '7a700000-0000-4000-8000-0000000000e1',
  /** Deleted after the tombstone: an absent tombstone. */
  D2: '7a700000-0000-4000-8000-0000000000d2',
  /** Deleted after the tombstone and re-created before the insert trigger: DEAD although current. */
  R2: '7a700000-0000-4000-8000-0000000000e2',
  /** Deleted after the tombstone; receives a late append: an absent tombstone with a pending append. */
  T1: '7a700000-0000-4000-8000-0000000000f1',
  /** Created in the backfill gap, with a sync row: no authority. */
  G1: '7a700000-0000-4000-8000-000000000091',
  /** Created in the backfill gap, bare: no authority. */
  G2: '7a700000-0000-4000-8000-000000000092',
  /** Created after the insert trigger: an ordinary authority. */
  N1: '7a700000-0000-4000-8000-000000000081',
} as const
const scope = (tenant: string): HealthSourceScope => ({ organizationId: ORG, customerTenantId: tenant })

async function insertTenant(owner: pg.Client, tenant: string): Promise<void> {
  await owner.query(`INSERT INTO public.customer_tenants (id, organization_id, microsoft_tenant_id, updated_at)
    VALUES ($1, $2, gen_random_uuid(), now())`, [tenant, ORG])
}
async function deleteTenant(owner: pg.Client, tenant: string): Promise<void> {
  assert.equal((await owner.query('DELETE FROM public.customer_tenants WHERE id = $1', [tenant])).rowCount, 1)
}
/** A USERS sync row as a failed, forbidden collection leaves it: exactly what the claim below changes. */
async function insertSyncRow(owner: pg.Client, tenant: string): Promise<void> {
  await owner.query(`INSERT INTO public.sync_states (id, organization_id, customer_tenant_id, resource_type, status,
      last_attempt_at, last_error_code, last_error_message, consecutive_failures, updated_at)
    VALUES (gen_random_uuid(), $1, $2, 'USERS', 'FAILED', '2026-12-01T00:00:00Z', '403', 'Forbidden', 1,
      '2026-12-01T00:00:00Z')`, [ORG, tenant])
}
/**
 * A SCOPED FORM OF RELEASED MAIN'S SYNC CLAIM (8acedbf backend/src/tenants/tenant-sync.service.ts:487-500): the
 * same lease predicate (not RUNNING, never attempted, or a lease older than TENANT_SYNC_LEASE_MS) and the same
 * columns, as one UPDATE; Prisma's @updatedAt writes updated_at with it. NOT the same row filter: released main
 * reads the row first, in its own transaction, by customer tenant and resource type (:482-484), and then updates
 * by the id it read (:489); this form selects the row by organization, tenant and USERS in the UPDATE itself. The
 * two name the same row whenever the row read still exists when the UPDATE runs, because (customer_tenant_id,
 * resource_type) is unique and every fixture row is in ORG. They differ only if the row is deleted, or deleted
 * and re-created, in between: released main then updates nothing, where this form would claim a re-created
 * row. No case here deletes or re-creates a sync row, and the serving cases use released main's own two steps
 * (`lookUpUsersRow`, `claimSyncRowById`). The UTC session check (:476-481 through risk-utc-session.ts:20-23) is
 * `beginClaim`. NOT modelled: the optional visit-lease check and the optional delta-link reset. Any UPDATE of
 * the row fires the reviewed sync-state invalidator; a claim turns a served PERMISSION_REQUIRED USERS failure
 * into RUNNING.
 */
const CLAIM_SYNC_ROW = `UPDATE public.sync_states
    SET status = 'RUNNING', last_attempt_at = $3::timestamptz, last_error_code = NULL,
        last_error_message = NULL, updated_at = $3::timestamptz
  WHERE organization_id = $1 AND customer_tenant_id = $2 AND resource_type = 'USERS'
    AND (status <> 'RUNNING' OR last_attempt_at IS NULL OR last_attempt_at < $4::timestamptz)`
async function claimSyncRow(writer: pg.Client, tenant: string): Promise<number | null> {
  const claimedAt = new Date()
  return (await writer.query(CLAIM_SYNC_ROW, [ORG, tenant, claimedAt.toISOString(),
    new Date(claimedAt.getTime() - TENANT_SYNC_LEASE_MS).toISOString()])).rowCount
}
/** The claim's transaction opening: BEGIN, then the UTC check whose SELECT fixes a REPEATABLE READ snapshot. */
async function beginClaim(writer: pg.Client, isolation: 'REPEATABLE READ' | 'READ COMMITTED'): Promise<void> {
  await writer.query(`BEGIN ISOLATION LEVEL ${isolation}`)
  await writer.query("SET LOCAL TIME ZONE 'UTC'")
  assert.deepEqual((await writer.query(`SELECT current_setting('TimeZone') AS timezone`)).rows,
    [{ timezone: 'UTC' }])
}
/**
 * RELEASED MAIN'S LOOKUP (8acedbf tenant-sync.service.ts:482-484): its own UTC transaction, reading the USERS row
 * by customer tenant and resource type, committed before the claim's transaction begins. It also shows that,
 * here, the row it reads is the one the scoped form selects.
 */
async function lookUpUsersRow(writer: pg.Client, tenant: string): Promise<string> {
  await beginClaim(writer, 'READ COMMITTED')
  const rows = (await writer.query<{ id: string; organization: string }>(`SELECT id::text AS id,
      organization_id::text AS organization FROM public.sync_states
     WHERE customer_tenant_id = $1 AND resource_type = 'USERS'`, [tenant])).rows
  await writer.query('COMMIT')
  assert.equal(rows.length, 1)
  assert.equal(rows[0].organization, ORG, 'the scoped form selects the same row')
  return rows[0].id
}
/** RELEASED MAIN'S CLAIM (:487-500): the update by the id the lookup read, with the same predicate and columns. */
const CLAIM_SYNC_ROW_BY_ID = `UPDATE public.sync_states
    SET status = 'RUNNING', last_attempt_at = $2::timestamptz, last_error_code = NULL,
        last_error_message = NULL, updated_at = $2::timestamptz
  WHERE id = $1::uuid
    AND (status <> 'RUNNING' OR last_attempt_at IS NULL OR last_attempt_at < $3::timestamptz)`
async function claimSyncRowById(writer: pg.Client, row: string): Promise<number | null> {
  const claimedAt = new Date()
  return (await writer.query(CLAIM_SYNC_ROW_BY_ID, [row, claimedAt.toISOString(),
    new Date(claimedAt.getTime() - TENANT_SYNC_LEASE_MS).toISOString()])).rowCount
}
type UsersSync = { status: string; code: string | null; message: string | null }
async function usersSyncOf(client: pg.Client, tenant: string): Promise<UsersSync> {
  const rows = (await client.query<UsersSync>(`SELECT status::text AS status, last_error_code AS code,
      last_error_message AS message FROM public.sync_states
     WHERE organization_id = $1 AND customer_tenant_id = $2 AND resource_type = 'USERS'`, [ORG, tenant])).rows
  assert.equal(rows.length, 1)
  return rows[0]
}
const FAILED_FORBIDDEN: UsersSync = { status: 'FAILED', code: '403', message: 'Forbidden' }
const CLAIMED: UsersSync = { status: 'RUNNING', code: null, message: null }
/** The same two states as a served or persisted USERS entry carries them. */
type UsersEntry = { status: string | null; code: string | null }
const FORBIDDEN_ENTRY: UsersEntry = { status: 'PERMISSION_REQUIRED', code: '403' }
const RUNNING_ENTRY: UsersEntry = { status: 'RUNNING', code: null }
/**
 * MODELLED for current pairs and live orphans; REACHABLE for an absent
 * tombstone (20261130190100 keeps an append committed after the deletion's
 * drain pending against the dead authority and never folds it). Written as the
 * source-authority suite writes it.
 */
async function lateAppend(owner: pg.Client, tenant: string): Promise<void> {
  await owner.query(`INSERT INTO public.tenant_health_source_invalidations
      (organization_id, customer_tenant_id, source_table) VALUES ($1, $2, 'directory_audit_logs')`, [ORG, tenant])
}

type Plan = {
  main?: (owner: pg.Client) => Promise<void>
  after?: Partial<Record<string, (owner: pg.Client) => Promise<void>>>
}

/** Every anomaly a released process can leave, produced across the stops by the stops' own triggers. */
const MATRIX_PLAN: Plan = {
  main: async owner => {
    await owner.query(`INSERT INTO public.organizations (id, name, slug, updated_at)
      VALUES ($1, 'HAW-70 complete reconciliation fixture', 'haw70-complete-reconciliation', now())`, [ORG])
    for (const tenant of [TENANT.A, TENANT.D1, TENANT.R1, TENANT.D2, TENANT.R2, TENANT.T1]) await insertTenant(owner, tenant)
    await insertSyncRow(owner, TENANT.A)
  },
  after: {
    [STOP.backfill]: async owner => {
      await insertTenant(owner, TENANT.G1)
      await insertSyncRow(owner, TENANT.G1)
      await insertTenant(owner, TENANT.G2)
      await deleteTenant(owner, TENANT.D1)
      await deleteTenant(owner, TENANT.R1)
      await insertTenant(owner, TENANT.R1)
    },
    [STOP.tombstone]: async owner => {
      await deleteTenant(owner, TENANT.D2)
      await deleteTenant(owner, TENANT.R2)
      await insertTenant(owner, TENANT.R2)
      await deleteTenant(owner, TENANT.T1)
    },
    [STOP.insertTrigger]: async owner => {
      await insertTenant(owner, TENANT.N1)
    },
  },
}

/** 1,001 current tenants: 901 backfilled (37 orphans and 12 tombstones beside them) and 100 in the gap. */
const SCALE_PLAN: Plan = {
  main: async owner => {
    await owner.query(`INSERT INTO public.organizations (id, name, slug, updated_at)
      VALUES ($1, 'HAW-70 complete reconciliation scale fixture', 'haw70-complete-reconciliation-scale', now())`, [ORG])
    await owner.query(`INSERT INTO public.customer_tenants (id, organization_id, microsoft_tenant_id, updated_at)
      SELECT gen_random_uuid(), $1, gen_random_uuid(), now() FROM generate_series(1, 950)`, [ORG])
  },
  after: {
    [STOP.backfill]: async owner => {
      assert.equal((await owner.query(`DELETE FROM public.customer_tenants WHERE id IN (
        SELECT id FROM public.customer_tenants ORDER BY id LIMIT 37)`)).rowCount, 37)
      await owner.query(`INSERT INTO public.customer_tenants (id, organization_id, microsoft_tenant_id, updated_at)
        SELECT gen_random_uuid(), $1, gen_random_uuid(), now() FROM generate_series(1, 100)`, [ORG])
    },
    [STOP.tombstone]: async owner => {
      assert.equal((await owner.query(`DELETE FROM public.customer_tenants WHERE id IN (
        SELECT tenant.id FROM public.customer_tenants AS tenant
          JOIN public.tenant_health_source_authorities AS authority
            ON authority.organization_id = tenant.organization_id AND authority.customer_tenant_id = tenant.id
         ORDER BY tenant.id LIMIT 12)`)).rowCount, 12)
    },
  },
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------
type Authority = { incarnation: string; revision: string; live: boolean; pointer: string | null; sequence: string;
  effective: string; pending: string }
async function authorityOf(client: pg.Client, tenant: string): Promise<Authority | null> {
  const rows = (await client.query<Authority>(`SELECT authority.incarnation::text AS incarnation,
      authority.source_revision::text AS revision, authority.live, authority.current_snapshot_id::text AS pointer,
      authority.current_observation_sequence::text AS sequence, state.source_revision::text AS effective,
      state.pending_invalidations::text AS pending
    FROM public.tenant_health_source_authorities AS authority
    JOIN public.tenant_health_source_authority_state AS state
      ON state.organization_id = authority.organization_id AND state.customer_tenant_id = authority.customer_tenant_id
   WHERE authority.organization_id = $1 AND authority.customer_tenant_id = $2`, [ORG, tenant])).rows
  assert.ok(rows.length <= 1)
  return rows[0] ?? null
}
async function rowOf(client: pg.Client, tenant: string): Promise<string | null> {
  return (await client.query<{ row: string }>(`SELECT pg_catalog.to_jsonb(authority)::text AS row
    FROM public.tenant_health_source_authorities AS authority
   WHERE authority.organization_id = $1 AND authority.customer_tenant_id = $2`, [ORG, tenant])).rows[0]?.row ?? null
}
async function pendingRowsOf(client: pg.Client, tenant: string): Promise<string[]> {
  return (await client.query<{ row: string }>(`SELECT pg_catalog.to_jsonb(invalidation)::text AS row
    FROM public.tenant_health_source_invalidations AS invalidation
   WHERE invalidation.organization_id = $1 AND invalidation.customer_tenant_id = $2 ORDER BY invalidation.id`,
  [ORG, tenant])).rows.map(row => row.row)
}
/** Everything a refused or deferred attempt must leave untouched, the headroom sequence included. */
async function protocolDigest(client: pg.Client): Promise<Record<string, string>> {
  return (await client.query<Record<string, string>>(`SELECT
    (SELECT COALESCE(md5(string_agg(to_jsonb(a)::text, '|' ORDER BY a.organization_id, a.customer_tenant_id)), '')
       FROM public.tenant_health_source_authorities AS a) AS authorities,
    (SELECT COALESCE(md5(string_agg(to_jsonb(i)::text, '|' ORDER BY i.id)), '')
       FROM public.tenant_health_source_invalidations AS i) AS invalidations,
    (SELECT COALESCE(md5(string_agg(to_jsonb(g)::text, '|' ORDER BY g.generation)), '')
       FROM public.tenant_health_reconciliation_generations AS g) AS receipts,
    (SELECT last_value::text || ':' || is_called::text FROM public.tenant_health_source_invalidations_id_seq) AS headroom`))
    .rows[0]
}

/** The scratch database's own migration history: no attempt may touch it. */
async function historyDigest(client: pg.Client): Promise<string> {
  return (await client.query<{ digest: string }>(`SELECT md5(COALESCE(string_agg(id || ':' || migration_name || ':'
      || checksum || ':' || COALESCE(finished_at::text, '') || ':' || COALESCE(rolled_back_at::text, '') || ':'
      || applied_steps_count::text, '|' ORDER BY id), '')) AS digest FROM public._prisma_migrations`)).rows[0].digest
}

/**
 * PROTOCOL LEVEL ONLY: the real capture and publisher, over a pg session with
 * real transactions, recording a constant UNKNOWN evaluation with an empty
 * payload. It proves pointer, currency and fold behaviour, never what a reader
 * is served; the serving paths have their own cases below.
 */
function publicationStore(client: pg.Client, target: HealthSourceScope): HealthPublicationStore {
  const query = async <Row>(sql: string, params: readonly unknown[]) => (await client.query(sql, [...params])).rows as Row[]
  const evaluation = `SELECT overall_status AS "overallStatus", evaluated_at AS "evaluatedAt", payload,
      health_model_version AS "healthModelVersion" FROM public.tenant_health_snapshots`
  return {
    query,
    transaction: async work => {
      await client.query('BEGIN')
      try {
        const tx: HealthPublicationTx = {
          query,
          pointed: async pointer => ((await client.query(`${evaluation}
              WHERE id = $1 AND organization_id = $2 AND customer_tenant_id = $3
                AND source_incarnation = $4 AND source_revision = $5 AND observation_sequence = $6`,
          [pointer.snapshotId, target.organizationId, target.customerTenantId, pointer.incarnation,
            pointer.sourceRevision.toString(), pointer.observationSequence.toString()])).rows[0]
            ?? null) as PreviousHealthEvaluation,
          latestOfClass: async tag => ((await client.query(tag === null
            ? `${evaluation} WHERE organization_id = $1 AND customer_tenant_id = $2
                 AND source_incarnation IS NULL ORDER BY created_at DESC LIMIT 1`
            : `${evaluation} WHERE organization_id = $1 AND customer_tenant_id = $2
                 AND source_incarnation = $3 AND source_revision = $4
               ORDER BY observation_sequence DESC LIMIT 1`,
          tag === null ? [target.organizationId, target.customerTenantId]
            : [target.organizationId, target.customerTenantId, tag.incarnation, tag.sourceRevision.toString()])).rows[0]
            ?? null) as PreviousHealthEvaluation,
          record: async tag => {
            const snapshotId = randomUUID()
            await client.query(`INSERT INTO public.tenant_health_snapshots
                (id, organization_id, customer_tenant_id, health_model_version, overall_status, payload,
                 evaluated_at, source_incarnation, source_revision, observation_sequence)
              VALUES ($1, $2, $3, 1, 'UNKNOWN', '{}'::jsonb, now(), $4, $5, $6)`,
            [snapshotId, target.organizationId, target.customerTenantId, tag?.incarnation ?? null,
              tag?.sourceRevision.toString() ?? null, tag?.observationSequence.toString() ?? null])
            return snapshotId
          },
        }
        const result = await work(tx)
        await client.query('COMMIT')
        return result
      } catch (error) {
        await client.query('ROLLBACK')
        throw error
      }
    },
  }
}
async function captureAndPublish(client: pg.Client, tenant: string) {
  const store = publicationStore(client, scope(tenant))
  const observation = await captureSourceObservation(store, scope(tenant))
  return { observation, outcome: await publishTenantHealthObservation(store, scope(tenant), observation, () => true) }
}

/** A database whose transaction runs the real client, with one statement replaced by a fault. */
function withFault(database: ReconciliationDatabase, statement: string, fault: (tx: ReconciliationTx) => Promise<never>):
  ReconciliationDatabase {
  return {
    $transaction: (work, options) => database.$transaction(tx => work({
      $executeRawUnsafe: (query, ...values) => query === statement ? fault(tx) : tx.$executeRawUnsafe(query, ...values),
      $queryRawUnsafe: <Row>(query: string, ...values: unknown[]) =>
        query === statement ? fault(tx) : tx.$queryRawUnsafe<Row>(query, ...values),
    }), options),
  }
}

/** A database whose transaction runs the real client and calls `observe` just before one statement. */
function withObserver(database: ReconciliationDatabase, statement: string, observe: () => Promise<void>):
  ReconciliationDatabase {
  return {
    $transaction: (work, options) => database.$transaction(tx => work({
      $executeRawUnsafe: async (query, ...values) => {
        if (query === statement) await observe()
        return tx.$executeRawUnsafe(query, ...values)
      },
      $queryRawUnsafe: async <Row>(query: string, ...values: unknown[]) => {
        if (query === statement) await observe()
        return tx.$queryRawUnsafe<Row>(query, ...values)
      },
    }), options),
  }
}

// ---------------------------------------------------------------------------
// Harness: every wait is bounded, every piece of evidence is required.
// ---------------------------------------------------------------------------
const show = (value: unknown) => JSON.stringify(value, (_key, item: unknown) =>
  typeof item === 'bigint' ? `${item}n` : item)
const sleepMs = (milliseconds: number) => new Promise<void>(resolve => { setTimeout(resolve, milliseconds) })

/** The promise's answer, or a failure naming what did not answer. Never a pass by timeout. */
async function within<T>(promise: Promise<T>, milliseconds: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([promise, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => { reject(new Error(`${label}: no answer within ${milliseconds} ms`)) }, milliseconds)
    })])
  } finally {
    clearTimeout(timer)
  }
}
/** Polls until `predicate` holds; fails, naming the evidence, if it never does. */
async function waitUntil(predicate: () => Promise<boolean> | boolean, milliseconds: number, label: string):
  Promise<void> {
  const deadline = Date.now() + milliseconds
  while (!(await predicate())) {
    if (Date.now() >= deadline) assert.fail(`${label}: not observed within ${milliseconds} ms`)
    await sleepMs(50)
  }
}
function latch<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail })
  promise.catch(() => undefined)
  return { promise, resolve, reject }
}

/**
 * A database that runs the real client and, ONCE, holds just before
 * `statement`: it hands out its own backend pid and every statement sent so
 * far, waits for `resume()`, then sends the real statement. The harness throws
 * nothing into the attempt; `state.statementError` is what the real statement
 * did. If the hold point is never reached, `reached` never settles and the
 * caller's bound fails the case.
 */
function pauseBefore(database: ReconciliationDatabase, statement: string) {
  const seen: string[] = []
  const reached = latch<{ pid: number; seen: readonly string[] }>()
  const resumed = latch<void>()
  const state: { held: boolean; statementSettled: boolean; statementError: unknown } =
    { held: false, statementSettled: false, statementError: undefined }
  const run = async <T>(tx: ReconciliationTx, query: string, send: () => Promise<T>): Promise<T> => {
    if (query !== statement || state.held) {
      seen.push(query)
      return send()
    }
    state.held = true
    try {
      const [{ pid }] = await tx.$queryRawUnsafe<{ pid: number }[]>('SELECT pg_catalog.pg_backend_pid() AS pid')
      reached.resolve({ pid, seen: [...seen] })
    } catch (error) {
      reached.reject(error)
      throw error
    }
    await resumed.promise
    try {
      return await send()
    } catch (error) {
      state.statementError = error
      throw error
    } finally {
      state.statementSettled = true
    }
  }
  const wrapped: ReconciliationDatabase = {
    $transaction: (work, options) => database.$transaction(tx => work({
      $executeRawUnsafe: (query, ...values) => run(tx, query, () => tx.$executeRawUnsafe(query, ...values)),
      $queryRawUnsafe: <Row>(query: string, ...values: unknown[]) =>
        run(tx, query, () => tx.$queryRawUnsafe<Row>(query, ...values)),
    }), options),
  }
  return { database: wrapped, state, reached: reached.promise, resume: () => { resumed.resolve() } }
}

/** The held backend is inside the reconciliation's open, writing transaction, between retire and after. */
async function assertAtWriteStage(observer: pg.Client, pid: number, seen: readonly string[]): Promise<void> {
  const sql = COMPLETE_RECONCILIATION_SQL
  assert.equal(seen.at(-1), sql.retire, 'the last statement sent was the retire step')
  for (const step of [sql.lock, sql.before, sql.rotate, sql.insert]) assert.ok(seen.includes(step), 'a write step was sent')
  assert.ok(!seen.includes(sql.after) && !seen.includes(sql.receipt), 'neither the after check nor the receipt was sent')
  assert.deepEqual((await observer.query<{ state: string; writing: boolean }>(`SELECT state,
      backend_xid IS NOT NULL AS writing FROM pg_catalog.pg_stat_activity WHERE pid = $1`, [pid])).rows,
  [{ state: 'idle in transaction', writing: true }], `backend ${pid}: an open transaction that has written`)
  assert.equal((await observer.query<{ n: number }>(`SELECT count(DISTINCT relation)::int AS n FROM pg_catalog.pg_locks
     WHERE pid = $1 AND granted AND locktype = 'relation' AND mode = 'ExclusiveLock'
       AND relation = ANY($2::regclass[])`, [pid, COMPLETE_RECONCILIATION_LOCK_ORDER.map(name => `public.${name}`)]))
    .rows[0].n, COMPLETE_RECONCILIATION_LOCK_ORDER.length, `backend ${pid} holds every source lock`)
}

/** A retry sleep the case releases by hand, so a retry is proved, not raced. */
function parkingSleep() {
  const requested: number[] = []
  const sleepers: (() => void)[] = []
  const waiters: (() => void)[] = []
  let released = false
  return {
    requested,
    sleep: (milliseconds: number) => new Promise<void>(resolve => {
      requested.push(milliseconds)
      if (released) { resolve(); return }
      sleepers.push(resolve)
      for (const waiter of waiters.splice(0)) waiter()
    }),
    parked: () => sleepers.length > 0 ? Promise.resolve() : new Promise<void>(resolve => { waiters.push(resolve) }),
    wake: () => {
      assert.equal(sleepers.length, 1, 'exactly one retry was parked')
      sleepers.splice(0)[0]()
    },
    release: () => { released = true; for (const sleeper of sleepers.splice(0)) sleeper() },
  }
}

async function pidOf(client: pg.Client): Promise<number> {
  return (await client.query<{ pid: number }>('SELECT pg_catalog.pg_backend_pid() AS pid')).rows[0].pid
}
/** The receipt's barrier mark, from a fresh verification that must be ready. */
async function markOf(database: ReconciliationDatabase): Promise<string> {
  const verification = await verifyCompleteReconciliation(database)
  if (verification.state !== 'ready') assert.fail(`verification is ${show(verification)}, not ready`)
  return verification.barrierMark
}
/**
 * Polls the real barrier until it reports `state`. Only for states the case
 * EXPECTS to reach: a passing barrier can be briefly held by a maintenance
 * worker's snapshot, never the reverse, so a wait is never what makes a
 * closed state pass.
 */
async function barrierReaches(database: ReconciliationDatabase, mark: string, state: SnapshotBarrier['state'],
  label: string,
  check: (database: ReconciliationDatabase, mark: string) => Promise<SnapshotBarrier> = checkSnapshotBarrier,
): Promise<SnapshotBarrier> {
  let last: SnapshotBarrier | undefined
  for (let poll = 0; poll < 50; poll += 1) {
    last = await check(database, mark)
    if (last.state === state) return last
    await sleepMs(200)
  }
  assert.fail(`${label}: the barrier never reported ${state}; last ${show(last)}`)
}
async function opensWithin(gate: TenantHealthReconciliationGate, advance: () => void, label: string): Promise<void> {
  for (let tries = 0; tries < 50; tries += 1) {
    advance()
    if (await gate.ready()) return
    await sleepMs(200)
  }
  assert.fail(`${label}: the gate never opened`)
}
/**
 * Session `pid` holds a snapshot that the R2 classification places before the
 * receipt, judged on that one session alone. Returns what pg_stat_activity
 * shows of it.
 */
async function assertHoldsOlderSnapshot(observer: pg.Client, pid: number, mark: string):
  Promise<{ state: string | null; xactStartHidden: boolean }> {
  const rows = (await observer.query<{ state: string | null; hidden: boolean; xmin: string | null; fence: string }>(
    `SELECT activity.state, activity.xact_start IS NULL AS hidden, activity.backend_xmin::text AS xmin,
            pg_catalog.pg_snapshot_xmax(pg_catalog.pg_current_snapshot())::text AS fence
       FROM pg_catalog.pg_stat_activity AS activity WHERE activity.pid = $1`, [pid])).rows
  assert.equal(rows.length, 1, `session ${pid} is connected`)
  const [{ state, hidden, xmin, fence }] = rows
  assert.ok(xmin !== null, `session ${pid} holds a snapshot`)
  assert.deepEqual(classifySnapshotBarrier(BigInt(mark),
    { fence: BigInt(fence), backendXminShownToAll: true, sessions: [[true, xmin]], prepared: 0n }),
  { state: 'waiting', older: 1n, prepared: 0n }, `session ${pid}'s snapshot predates the receipt`)
  return { state, xactStartHidden: hidden }
}

/**
 * R1'S BARRIER, VERBATIM (sha256 86eed716..., pinned in the harness test): the
 * NEGATIVE CONTROL for every admission case. It dated writers by xact_start,
 * filtered them by the LOGIN role's table privileges, and dated prepared
 * transactions by PREPARE time.
 */
const R1_BARRIER_SQL = `WITH appending(name) AS (
    VALUES ('public.customer_tenants'), ('public.directory_audit_logs'), ('public.sync_states'), ('public.tenant_entra_snapshots'), ('public.tenant_connections'), ('public.tenant_licenses'), ('public.tenant_collection_field_states'), ('public.m365_activity_subscriptions')
  ), writer AS (
    SELECT activity.xact_start,
           (pg_catalog.pg_has_role(CURRENT_USER, 'pg_read_all_stats', 'USAGE')
             OR pg_catalog.pg_has_role(CURRENT_USER, activity.usesysid, 'USAGE')) AS observable
      FROM pg_catalog.pg_stat_activity AS activity
     WHERE activity.datname = pg_catalog.current_database()
       AND activity.pid <> pg_catalog.pg_backend_pid()
       AND activity.usesysid IS NOT NULL
       AND EXISTS (SELECT 1 FROM appending
                    WHERE pg_catalog.has_table_privilege(activity.usesysid, appending.name, 'INSERT, UPDATE, DELETE'))
  )
  SELECT (SELECT pg_catalog.count(*) FROM writer WHERE NOT writer.observable)::text AS unobservable,
         (SELECT pg_catalog.count(*) FROM writer
           WHERE writer.observable AND writer.xact_start <= $1::timestamptz)::text AS older,
         (SELECT pg_catalog.count(*) FROM pg_catalog.pg_prepared_xacts AS prepared
           WHERE prepared.database = pg_catalog.current_database()
             AND prepared.prepared <= $1::timestamptz)::text AS prepared`
/** R1's mark: the verifier's wall clock. */
async function clockMark(client: pg.Client): Promise<string> {
  return (await client.query<{ mark: string }>(`SELECT pg_catalog.to_char(pg_catalog.clock_timestamp() AT TIME ZONE 'UTC',
    'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS mark`)).rows[0].mark
}
type R1Barrier = 'passed' | 'waiting' | 'unobservable'
async function r1Barrier(client: pg.Client, mark: string): Promise<R1Barrier> {
  await client.query('BEGIN READ ONLY')
  try {
    const [row] = (await client.query<{ unobservable: string; older: string; prepared: string }>(R1_BARRIER_SQL, [mark]))
      .rows
    return row.unobservable !== '0' ? 'unobservable' : row.older !== '0' || row.prepared !== '0' ? 'waiting' : 'passed'
  } finally {
    await client.query('ROLLBACK')
  }
}
async function r1Reaches(client: pg.Client, mark: string, state: R1Barrier, label: string): Promise<void> {
  let last: R1Barrier | undefined
  for (let poll = 0; poll < 50; poll += 1) {
    last = await r1Barrier(client, mark)
    if (last === state) return
    await sleepMs(200)
  }
  assert.fail(`${label}: R1's barrier never reported ${state}; last ${last}`)
}
/** Runs every transaction of `database` as `role` (a quoted identifier). */
function asRole(database: ReconciliationDatabase, role: string): ReconciliationDatabase {
  return {
    $transaction: (work, options) => database.$transaction(async tx => {
      await tx.$executeRawUnsafe(`SET LOCAL ROLE ${role}`)
      return work(tx)
    }, options),
  }
}
/** A SCRAM-SHA-256 verifier computed here, so the scratch password never reaches the server's statement text. */
function scramVerifier(password: string): string {
  const salt = randomBytes(16)
  const iterations = 4096
  const salted = pbkdf2Sync(password, salt, iterations, 32, 'sha256')
  const storedKey = createHash('sha256').update(createHmac('sha256', salted).update('Client Key').digest()).digest()
  const serverKey = createHmac('sha256', salted).update('Server Key').digest()
  return `SCRAM-SHA-256$${iterations}:${salt.toString('base64')}$${storedKey.toString('base64')}:${
    serverKey.toString('base64')}`
}

async function snapshotsOf(client: pg.Client, tenant: string): Promise<{ tagged: number; total: number }> {
  return (await client.query<{ tagged: number; total: number }>(`SELECT
      count(*) FILTER (WHERE source_incarnation IS NOT NULL)::int AS tagged, count(*)::int AS total
    FROM public.tenant_health_snapshots WHERE organization_id = $1 AND customer_tenant_id = $2`, [ORG, tenant])).rows[0]
}
type PointedUsers = { snapshot: string; tagged: boolean; status: string | null; code: string | null }
/** The EFFECTIVE pointer's persisted USERS entry (null while appends are pending or nothing is published). */
async function pointedUsersOf(client: pg.Client, tenant: string): Promise<PointedUsers | null> {
  const rows = (await client.query<PointedUsers>(`SELECT snapshot.id::text AS snapshot,
        snapshot.source_incarnation IS NOT NULL AS tagged,
        users.failure ->> 'status' AS status, users.failure ->> 'reasonCode' AS code
      FROM public.tenant_health_source_authority_state AS state
      JOIN public.tenant_health_snapshots AS snapshot ON snapshot.id = state.current_snapshot_id
      LEFT JOIN LATERAL (SELECT entry.failure FROM pg_catalog.jsonb_array_elements(
          snapshot.payload -> 'syncFreshness' -> 'services' -> 'entraId' -> 'partialFailures') AS entry(failure)
         WHERE entry.failure ->> 'collector' = 'USERS') AS users ON true
     WHERE state.organization_id = $1 AND state.customer_tenant_id = $2`, [ORG, tenant])).rows
  assert.ok(rows.length <= 1)
  return rows[0] ?? null
}
/** The newest UNTAGGED row's persisted USERS entry: history a closed read records, never effective. */
async function latestUntaggedUsersOf(client: pg.Client, tenant: string): Promise<UsersEntry | null> {
  const rows = (await client.query<UsersEntry>(`SELECT
        users.failure ->> 'status' AS status, users.failure ->> 'reasonCode' AS code
      FROM public.tenant_health_snapshots AS snapshot
      LEFT JOIN LATERAL (SELECT entry.failure FROM pg_catalog.jsonb_array_elements(
          snapshot.payload -> 'syncFreshness' -> 'services' -> 'entraId' -> 'partialFailures') AS entry(failure)
         WHERE entry.failure ->> 'collector' = 'USERS') AS users ON true
     WHERE snapshot.organization_id = $1 AND snapshot.customer_tenant_id = $2
       AND snapshot.source_incarnation IS NULL
     ORDER BY snapshot.created_at DESC LIMIT 1`, [ORG, tenant])).rows
  return rows[0] ?? null
}
/**
 * The capture sequence. Only the two capture statements draw from it (c65467f
 * tenant-health-source-publication.ts:171 and :216; no runner, gate or service
 * statement and no migration function does), so an unchanged value across a
 * read means that read captured nothing.
 */
async function observationSequenceOf(client: pg.Client): Promise<string> {
  const [row] = (await client.query<{ value: string; called: boolean }>(`SELECT last_value::text AS value,
      is_called AS called FROM public.tenant_health_observation_sequence`)).rows
  return `${row.value}:${row.called}`
}

// ---------------------------------------------------------------------------
// Without a database: the harness's own failure paths are live.
// ---------------------------------------------------------------------------
test('HAW-70 physical harness: a timeout, a missing observation or an unreached fault point fails, never passes',
  async () => {
    await assert.rejects(within(new Promise<never>(() => undefined), 20, 'a silent attempt'),
      { message: 'a silent attempt: no answer within 20 ms' })
    await assert.rejects(waitUntil(() => false, 20, 'an exit that never happens'),
      { message: 'an exit that never happens: not observed within 20 ms' })
    const unreached = pauseBefore({
      $transaction: async work => work({
        $executeRawUnsafe: async () => 0,
        $queryRawUnsafe: async <Row>() => [] as unknown as Row,
      }),
    }, COMPLETE_RECONCILIATION_SQL.after)
    await unreached.database.$transaction(async tx => { await tx.$executeRawUnsafe(COMPLETE_RECONCILIATION_SQL.lock) },
      COMPLETE_RECONCILIATION_TRANSACTION)
    await assert.rejects(within(unreached.reached, 20, 'the fault point'),
      { message: 'the fault point: no answer within 20 ms' })
    assert.equal(unreached.state.held, false)
    const parking = parkingSleep()
    assert.throws(() => parking.wake(), /exactly one retry was parked/)
    // The negative control's text is R1's barrier, byte for byte.
    assert.equal(createHash('sha256').update(R1_BARRIER_SQL).digest('hex'),
      '86eed716503d59f2b53d5fff7c6e5c90855f9d1911dda46d477b5185cd4d016a')
    // The scratch login's verifier has the server's SCRAM shape and never contains the password.
    const password = randomBytes(24).toString('base64url')
    const verifier = scramVerifier(password)
    assert.match(verifier, /^SCRAM-SHA-256\$4096:[A-Za-z0-9+/]{22}==\$[A-Za-z0-9+/]{43}=:[A-Za-z0-9+/]{43}=$/)
    assert.equal(verifier.includes(password), false)
  })

// ---------------------------------------------------------------------------
// Without a database: the real adapter's envelope for a lock conflict.
// ---------------------------------------------------------------------------
test('HAW-70 complete reconciliation: the installed adapter\'s 55P03 at the lock statement is deferred, and rolled back',
  async t => {
    const pool = new pg.Pool()
    const connection = Object.assign(new pg.Client(), { release: () => {} })
    t.mock.method(connection, 'connect', async () => { throw new Error('Database connections are forbidden in this test') })
    const statements: string[] = []
    t.mock.method(connection, 'query', async (query: { text: string }) => {
      statements.push(query.text)
      if (query.text === COMPLETE_RECONCILIATION_SQL.lock) {
        throw Object.assign(new Error('could not obtain lock on relation "customer_tenants"'),
          { code: '55P03', severity: 'ERROR' })
      }
      return { rows: [], rowCount: 0, fields: [], command: query.text, oid: 0 }
    })
    t.mock.method(pool, 'query', async () => { throw new Error('Pool queries are forbidden in this test') })
    t.mock.method(pool, 'connect', async () => connection)
    const client = new PrismaClient({ adapter: new PrismaPg(pool) })
    try {
      assert.deepEqual(await attemptCompleteReconciliation(client),
        { outcome: 'deferred', reason: 'source_lock_unavailable' })
      assert.deepEqual(statements, ['BEGIN', 'SET TRANSACTION ISOLATION LEVEL READ COMMITTED',
        ...COMPLETE_RECONCILIATION_SETTINGS, COMPLETE_RECONCILIATION_SQL.lock, 'ROLLBACK'])
    } finally {
      await client.$disconnect()
      await pool.end()
    }
  })

test('HAW-70 serving seams: each path consults the gate once, before its only capture; the callers each seam serves',
  () => {
    const lines = readFileSync(new globalThis.URL('./tenants.service.ts', import.meta.url), 'utf8').split('\n')
    const MEMBER = /^ {2}(?:(?:private|public|protected) )?(?:async )?([A-Za-z_]\w*)\(/
    const membersCalling = (needle: string) => {
      let member = ''
      const found: string[] = []
      for (const line of lines) {
        member = MEMBER.exec(line)?.[1] ?? member
        if (line.includes(needle)) found.push(member)
      }
      return found
    }
    const declared = (pattern: RegExp) => lines.filter(line => pattern.test(line)).length
    assert.deepEqual(membersCalling('this.reconciliationGate.ready()'), ['traverseFleet', 'captureOneObservation'])
    assert.deepEqual(membersCalling('captureSourceObservations('), ['traverseFleet'])
    assert.deepEqual(membersCalling('captureSourceObservation('), ['captureOneObservation'])
    assert.deepEqual(membersCalling('this.captureOneObservation('), ['captureThenServe'])
    // THE LIST SEAM: private, and shared by the in-process entrypoint driven below and the route's, which is not.
    assert.equal(declared(/^ {2}private async traverseFleet\(/), 1)
    assert.deepEqual(membersCalling('this.traverseFleet('), ['listForIdentity', 'serveFleetForIdentity'])
    // THE SINGLE SEAM: private, driven below directly; none of its six public callers is.
    assert.equal(declared(/^ {2}private async captureThenServe\(/), 1)
    assert.deepEqual(membersCalling('this.captureThenServe('), ['verifyConnectionForIdentity',
      'verifyConnectionForIdentity', 'createForIdentity', 'createForIdentity', 'createForIdentity', 'createForIdentity'])
  })

// ---------------------------------------------------------------------------
// The registered hosted service: scratch databases only.
// ---------------------------------------------------------------------------
test('HAW-70 complete reconciliation on upgraded scratch databases: gap, reuse, orphans, tombstones, races, retries, scale',
  { skip: !RUN || LOCAL_PROFILE, timeout: 1_500_000 }, async t => {
    assert.equal(assertDisposableTestDatabase().port, '5432', 'the registered hosted service only')
    const service = new globalThis.URL(URL!)
    assert.ok(service.hostname === '127.0.0.1' && service.port === '5432' && service.pathname === '/hawkview_ci'
      && decodeURIComponent(service.username) === 'hawkview_ci', 'the registered hosted service only')
    const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
    const prefix = `hawkview_ci_haw70_recon_${suffix}`
    const PROVIDER_ROLES = ['anon', 'authenticated', 'service_role'] as const
    const failures: unknown[] = []
    let originalFailed = false
    const attempt = async (label: string, step: () => Promise<unknown>) => {
      try { await step() } catch (error) { failures.push(new Error(label, { cause: error })) }
    }
    const connectionErrors = new Map<string, unknown[]>()
    const record = (which: string, error: unknown) => {
      connectionErrors.set(which, [...(connectionErrors.get(which) ?? []), error])
    }
    const admin = new pg.Client({ connectionString: URL!, statement_timeout: 120_000 })
    admin.on('error', error => record('admin', error))
    // Sessions a case terminates on purpose report their own loss; that is expected, not a failure.
    const expectedLoss = new Set<string>()
    try {
      await admin.connect()
      const id = (name: string) => admin.escapeIdentifier(name)
      const roleNames = async () => (await admin.query<{ name: string }>(
        'SELECT rolname::text AS name FROM pg_catalog.pg_roles ORDER BY 1')).rows.map(row => row.name)
      const registeredHistory = async () => (await admin.query<{ digest: string }>(`SELECT md5(COALESCE(string_agg(
          id || ':' || migration_name || ':' || checksum || ':' || COALESCE(finished_at::text, '') || ':'
            || applied_steps_count::text, '|' ORDER BY id), '')) AS digest FROM public._prisma_migrations`)).rows[0].digest
      const rolesBefore = await roleNames()
      const historyBefore = await registeredHistory()
      const created = { databases: [] as string[], roles: [] as string[] }
      const opened = new Set<pg.Client>()
      const pools = new Set<{ close: () => Promise<void> }>()
      try {
        const applier = (await admin.query<{ superuser: boolean }>(`SELECT rolsuper AS superuser
            FROM pg_catalog.pg_roles WHERE rolname = current_user`)).rows[0]
        assert.equal(applier.superuser, true, 'only the service superuser can model the provider')
        for (const name of PROVIDER_ROLES) assert.ok(!rolesBefore.includes(name), `${name} must not already exist`)
        for (const [name, options] of [['anon', 'NOLOGIN NOINHERIT'], ['authenticated', 'NOLOGIN NOINHERIT'],
          ['service_role', 'NOLOGIN NOSUPERUSER NOINHERIT BYPASSRLS']] as const) {
          await admin.query(`CREATE ROLE ${id(name)} ${options}`)
          created.roles.push(name)
        }
        const bytes = migrationBytes()
        /** A database this run created, or a failure: no fixture table is touched anywhere else. */
        const scratch = (database: string) => {
          assert.ok(created.databases.includes(database), 'a scratch database this run created')
          return database
        }
        const connect = async (database: string, which: string) => {
          const client = new pg.Client({ host: service.hostname, port: Number(service.port), database: scratch(database),
            user: decodeURIComponent(service.username), password: decodeURIComponent(service.password),
            statement_timeout: 120_000 })
          client.on('error', error => { if (!expectedLoss.has(which)) record(which, error) })
          opened.add(client)
          await client.connect()
          return client
        }
        const close = async (client: pg.Client) => { opened.delete(client); await client.end() }
        // A checked-out connection's errors reach `onConnectionError` (the
        // installed adapter attaches it for the whole transaction); without one
        // they are recorded as failures, like an idle pool client's.
        const runner = (database: string, which: string, onConnectionError?: (error: Error) => void) => {
          const pool = new pg.Pool({ host: service.hostname, port: Number(service.port), database: scratch(database),
            user: decodeURIComponent(service.username), password: decodeURIComponent(service.password), max: 4 })
          pool.on('error', error => { if (!expectedLoss.has(which)) record(which, error) })
          const prisma = new PrismaClient({ adapter: new PrismaPg(pool, {
            onConnectionError: error => {
              if (onConnectionError !== undefined) onConnectionError(error)
              else if (!expectedLoss.has(which)) record(which, error)
            },
          }) })
          const handle = { prisma, close: async () => { pools.delete(handle); await prisma.$disconnect(); await pool.end() } }
          pools.add(handle)
          return handle
        }
        const build = async (label: string, plan: Plan) => {
          const name = `${prefix}_${label}`
          await admin.query(`CREATE DATABASE ${id(name)} TEMPLATE template0 ENCODING 'UTF8'`)
          created.databases.push(name)
          const owner = await connect(name, `${label} builder`)
          try {
            await installProvider(owner)
            for (const [migration, file] of bytes.main) await applyMigration(owner, migration, file)
            await plan.main?.(owner)
            for (const [migration, file] of bytes.stops) {
              await applyMigration(owner, migration, file)
              await plan.after?.[migration]?.(owner)
            }
          } finally {
            await close(owner)
          }
          return name
        }
        let clones = 0
        const clone = async (template: string) => {
          const name = `${prefix}_c${(clones += 1).toString().padStart(2, '0')}`
          await admin.query(`CREATE DATABASE ${id(name)} TEMPLATE ${id(template)}`)
          created.databases.push(name)
          return name
        }

        const matrix = await build('matrix', MATRIX_PLAN)
        const scale = await build('scale', SCALE_PLAN)

        // ------------------------------------------------------------------
        await t.test('the upgrade left exactly the anomalies a released process can leave', async () => {
          const owner = await connect(await clone(matrix), 'anomalies')
          try {
            assert.equal(await authorityOf(owner, TENANT.G1), null, 'a gap tenant has no authority')
            assert.equal(await authorityOf(owner, TENANT.G2), null)
            assert.equal((await authorityOf(owner, TENANT.D1))?.live, true, 'deleted before the tombstone: live orphan')
            assert.equal((await authorityOf(owner, TENANT.R1))?.live, true, 'reused before the tombstone: still live')
            assert.equal((await authorityOf(owner, TENANT.R2))?.live, false, 'reused before the insert trigger: dead')
            assert.equal((await authorityOf(owner, TENANT.D2))?.live, false)
            assert.equal((await authorityOf(owner, TENANT.T1))?.live, false)
            assert.equal((await authorityOf(owner, TENANT.N1))?.live, true, 'after the insert trigger: ordinary')
            // The rows released main's claim changes: failed, forbidden collections.
            assert.deepEqual(await usersSyncOf(owner, TENANT.A), FAILED_FORBIDDEN)
            assert.deepEqual(await usersSyncOf(owner, TENANT.G1), FAILED_FORBIDDEN)
            // c65467f's own capture: the gap tenant is unauthorized on every read.
            const { outcome } = await captureAndPublish(owner, TENANT.G1)
            assert.deepEqual(outcome.currency, { current: false, reason: 'SOURCE_UNAUTHORIZED' })
            const dead = await captureAndPublish(owner, TENANT.R2)
            assert.deepEqual(dead.outcome.currency, { current: false, reason: 'SOURCE_NOT_LIVE' })
          } finally {
            await close(owner)
          }
        })

        // ------------------------------------------------------------------
        await t.test('first run: every pair rotated or filled, orphans retired, tombstones and their late appends kept',
          async () => {
            const database = await clone(matrix)
            const owner = await connect(database, 'first run owner')
            const { prisma, close: closeRunner } = runner(database, 'first run runner')
            try {
              // A: a published pointer, then a pending append from a reviewed writer.
              const published = await captureAndPublish(owner, TENANT.A)
              assert.equal(published.outcome.currency.current, true)
              const oldPointer = await authorityOf(owner, TENANT.A)
              assert.ok(oldPointer?.pointer)
              assert.equal(await claimSyncRow(owner, TENANT.A), 1)
              assert.equal((await authorityOf(owner, TENANT.A))?.pending, '1')
              // An in-flight observation of A, taken before the reconciliation.
              const inFlight = await captureSourceObservation(publicationStore(owner, scope(TENANT.A)), scope(TENANT.A))
              assert.ok(inFlight !== null)
              // T1: REACHABLE late append on an absent tombstone. R2 and D1: MODELLED appends.
              await lateAppend(owner, TENANT.T1)
              await lateAppend(owner, TENANT.R2)
              await lateAppend(owner, TENANT.D1)
              const before = Object.fromEntries(await Promise.all(Object.values(TENANT)
                .map(async tenant => [tenant, await authorityOf(owner, tenant)] as const)))
              const tombstoneRows = { D2: await rowOf(owner, TENANT.D2), T1: await rowOf(owner, TENANT.T1) }
              const t1Pending = await pendingRowsOf(owner, TENANT.T1)
              assert.equal(t1Pending.length, 1)

              const result = await attemptCompleteReconciliation(prisma)
              assert.deepEqual(result, { outcome: 'completed', generation: COMPLETE_RECONCILIATION_GENERATION,
                fingerprint: COMPLETE_RECONCILIATION_FINGERPRINT, counts: { rotated: 4n, inserted: 2n, retired: 1n,
                  drained: 3n, preservedTombstones: 2n, preservedTombstoneAppends: 1n } })

              const after = async (tenant: string) => (await authorityOf(owner, tenant))!
              const charged = (tenant: string, appended: number) =>
                (BigInt(before[tenant]!.revision) + 1n + BigInt(appended)).toString()
              for (const [tenant, appended] of [[TENANT.A, 1], [TENANT.R1, 0], [TENANT.R2, 1], [TENANT.N1, 0]] as const) {
                const now = await after(tenant)
                assert.notEqual(now.incarnation, before[tenant]!.incarnation, `${tenant}: a fresh incarnation`)
                assert.equal(now.revision, charged(tenant, appended), `${tenant}: R + 1 + appended`)
                assert.deepEqual([now.live, now.pointer, now.sequence, now.pending], [true, null, '0', '0'], tenant)
              }
              for (const tenant of [TENANT.G1, TENANT.G2]) {
                const now = await after(tenant)
                assert.deepEqual([now.revision, now.live, now.pointer, now.pending], ['1', true, null, '0'], tenant)
              }
              const orphan = await after(TENANT.D1)
              assert.equal(orphan.incarnation, before[TENANT.D1]!.incarnation, 'an orphan keeps its identity')
              assert.deepEqual([orphan.revision, orphan.live, orphan.pointer, orphan.pending],
                [charged(TENANT.D1, 1), false, null, '0'])
              // Absent tombstones: byte for byte, the late append still pending, the effective revision unchanged.
              assert.deepEqual({ D2: await rowOf(owner, TENANT.D2), T1: await rowOf(owner, TENANT.T1) }, tombstoneRows)
              assert.deepEqual(await pendingRowsOf(owner, TENANT.T1), t1Pending)
              assert.equal((await after(TENANT.T1)).effective, before[TENANT.T1]!.effective)
              assert.equal((await after(TENANT.T1)).pending, '1')
              // The receipt, exactly; and verification from a fresh snapshot.
              assert.deepEqual((await owner.query(`SELECT generation, protocol_fingerprint AS fingerprint
                  FROM public.tenant_health_reconciliation_generations`)).rows,
              [{ generation: COMPLETE_RECONCILIATION_GENERATION, fingerprint: COMPLETE_RECONCILIATION_FINGERPRINT }])
              const verification = await verifyCompleteReconciliation(prisma)
              assert.equal(verification.state, 'ready')

              // OLD SNAPSHOTS: A's previous pointer cannot be re-pointed (exact pointer key, deferred FK).
              const old = (await owner.query<{ id: string; sequence: string }>(`SELECT id::text AS id,
                  observation_sequence::text AS sequence FROM public.tenant_health_snapshots WHERE id = $1`,
              [oldPointer.pointer])).rows[0]
              await owner.query('BEGIN')
              await owner.query(`UPDATE public.tenant_health_source_authorities
                  SET current_snapshot_id = $1, current_observation_sequence = $2
                WHERE organization_id = $3 AND customer_tenant_id = $4`, [old.id, old.sequence, ORG, TENANT.A])
              await assert.rejects(owner.query('COMMIT'), sqlState('23503'))
              // IN-FLIGHT: the observation taken before the reconciliation is never current.
              const late = await publishTenantHealthObservation(publicationStore(owner, scope(TENANT.A)),
                scope(TENANT.A), inFlight, () => true)
              assert.equal(late.currency.current, false)
              // The gap tenant, unauthorized on every read before, now publishes current.
              assert.equal((await captureAndPublish(owner, TENANT.G1)).outcome.currency.current, true)
              assert.equal((await captureAndPublish(owner, TENANT.R2)).outcome.currency.current, true)
            } finally {
              await closeRunner()
              await close(owner)
            }
          })

        // ------------------------------------------------------------------
        await t.test('after the receipt: late appends, same-id reuse of a tombstone and new deletions stay verified',
          async () => {
            const database = await clone(matrix)
            const owner = await connect(database, 'post-receipt owner')
            const { prisma, close: closeRunner } = runner(database, 'post-receipt runner')
            try {
              await lateAppend(owner, TENANT.T1)
              assert.equal((await attemptCompleteReconciliation(prisma)).outcome, 'completed')
              const t1 = (await authorityOf(owner, TENANT.T1))!
              // A late append on an absent tombstone after the receipt: still ready, still credited.
              await lateAppend(owner, TENANT.D2)
              assert.equal((await verifyCompleteReconciliation(prisma)).state, 'ready')
              const digest = await protocolDigest(owner)
              assert.equal((await attemptCompleteReconciliation(prisma)).outcome, 'already_completed')
              assert.deepEqual(await protocolDigest(owner), digest, 'a credited receipt writes nothing')
              // SAME ID after the receipt: the reviewed insert trigger folds the tombstone's late append.
              await insertTenant(owner, TENANT.T1)
              const reused = (await authorityOf(owner, TENANT.T1))!
              assert.notEqual(reused.incarnation, t1.incarnation)
              assert.equal(reused.revision, (BigInt(t1.revision) + 1n + 1n).toString(), 'R + 1 + the late append')
              assert.deepEqual([reused.live, reused.pending], [true, '0'])
              // An organization created and deleted after the receipt: its tenant's
              // authority comes from the insert trigger and leaves with the cascade.
              const otherOrg = randomUUID()
              const otherTenant = randomUUID()
              await owner.query(`INSERT INTO public.organizations (id, name, slug, updated_at)
                VALUES ($1, 'HAW-70 complete reconciliation transient', $2, now())`, [otherOrg, `haw70-transient-${otherOrg}`])
              await owner.query(`INSERT INTO public.customer_tenants (id, organization_id, microsoft_tenant_id, updated_at)
                VALUES ($1, $2, gen_random_uuid(), now())`, [otherTenant, otherOrg])
              assert.equal((await verifyCompleteReconciliation(prisma)).state, 'ready')
              assert.equal((await owner.query('DELETE FROM public.organizations WHERE id = $1', [otherOrg])).rowCount, 1)
              assert.equal((await owner.query(`SELECT count(*)::int AS n FROM public.tenant_health_source_authorities
                WHERE organization_id = $1`, [otherOrg])).rows[0].n, 0)
              assert.equal((await verifyCompleteReconciliation(prisma)).state, 'ready')
              // A deletion after the receipt: the reviewed tombstone.
              await deleteTenant(owner, TENANT.N1)
              assert.equal((await authorityOf(owner, TENANT.N1))?.live, false)
              assert.equal((await verifyCompleteReconciliation(prisma)).state, 'ready')
              assert.equal((await attemptCompleteReconciliation(prisma)).outcome, 'already_completed')
              assert.equal((await captureAndPublish(owner, TENANT.T1)).outcome.currency.current, true)
            } finally {
              await closeRunner()
              await close(owner)
            }
          })

        // ------------------------------------------------------------------
        await t.test('a writer that saw no authority: v2 admits it (negative control); the complete runner defers',
          async () => {
            // NEGATIVE CONTROL. W updates G1's sync row while G1 has no authority,
            // so its invalidator appends nothing; v2 does not lock sync_states,
            // fills G1, and a publication made before W commits stays current.
            const control = await clone(matrix)
            const writer = await connect(control, 'v2 control writer')
            const observer = await connect(control, 'v2 control observer')
            const v2 = runner(control, 'v2 control runner')
            try {
              await beginClaim(writer, 'READ COMMITTED')
              assert.equal(await claimSyncRow(writer, TENANT.G1), 1)
              assert.equal((await attemptHistoricalHealthReconciliation(v2.prisma)).outcome, 'completed')
              const published = await captureAndPublish(observer, TENANT.G1)
              assert.equal(published.outcome.currency.current, true)
              await writer.query('COMMIT')
              const stale = (await authorityOf(observer, TENANT.G1))!
              assert.deepEqual([stale.effective, stale.pending, stale.pointer], ['1', '0', published.outcome.snapshotId],
                'v2: the source changed after the publication and the pointer is still current')
            } finally {
              await v2.close()
              await close(observer)
              await close(writer)
            }

            const database = await clone(matrix)
            const writerAgain = await connect(database, 'complete writer')
            const owner = await connect(database, 'complete owner')
            const complete = runner(database, 'complete runner')
            try {
              await beginClaim(writerAgain, 'READ COMMITTED')
              assert.equal(await claimSyncRow(writerAgain, TENANT.G1), 1)
              const digest = await protocolDigest(owner)
              assert.deepEqual(await attemptCompleteReconciliation(complete.prisma),
                { outcome: 'deferred', reason: 'source_lock_unavailable' })
              assert.deepEqual(await protocolDigest(owner), digest, 'deferred: rolled back whole, no unit charged')
              await writerAgain.query('COMMIT')
              assert.equal((await attemptCompleteReconciliation(complete.prisma)).outcome, 'completed')
              assert.equal((await captureAndPublish(owner, TENANT.G1)).outcome.currency.current, true)
            } finally {
              await complete.close()
              await close(owner)
              await close(writerAgain)
            }
          })

        // ------------------------------------------------------------------
        await t.test('any writer-mode lock on ANY of the thirteen tables defers it; a plain reader does not', async () => {
          const database = await clone(matrix)
          const blocker = await connect(database, 'blocker')
          const owner = await connect(database, 'deferral owner')
          const { prisma, close: closeRunner } = runner(database, 'deferral runner')
          try {
            const digest = await protocolDigest(owner)
            const history = await historyDigest(owner)
            for (const table of COMPLETE_RECONCILIATION_LOCK_ORDER) {
              await blocker.query('BEGIN')
              await blocker.query(`LOCK TABLE public.${blocker.escapeIdentifier(table)} IN ROW EXCLUSIVE MODE`)
              assert.deepEqual(await attemptCompleteReconciliation(prisma),
                { outcome: 'deferred', reason: 'source_lock_unavailable' }, table)
              // Every lock the attempt took before the conflict is already released: a
              // third session takes all the OTHER tables exclusively, without waiting.
              const others = COMPLETE_RECONCILIATION_LOCK_ORDER.filter(name => name !== table)
                .map(name => `public.${owner.escapeIdentifier(name)}`).join(', ')
              await owner.query('BEGIN')
              await owner.query(`LOCK TABLE ${others} IN EXCLUSIVE MODE NOWAIT`)
              await owner.query('ROLLBACK')
              await blocker.query('ROLLBACK')
              assert.deepEqual(await protocolDigest(owner), digest, `${table}: nothing written, no unit charged`)
              assert.equal(await historyDigest(owner), history, `${table}: migration history untouched`)
            }
            await blocker.query('BEGIN')
            await blocker.query('LOCK TABLE public.customer_tenants IN ACCESS SHARE MODE')
            assert.equal((await attemptCompleteReconciliation(prisma)).outcome, 'completed')
            await blocker.query('ROLLBACK')
          } finally {
            await closeRunner()
            await close(owner)
            await close(blocker)
          }
        })

        // ------------------------------------------------------------------
        await t.test('REPEATABLE READ snapshot taken before the fill: the hazard, the RC control, and the barrier',
          async () => {
            // Released main's sync claim runs SET LOCAL TIME ZONE and SELECT
            // current_setting('TimeZone') before its update (`beginClaim`). Under
            // REPEATABLE READ that SELECT fixes the snapshot. Conditional: this is
            // not a claim about production's isolation level.

            // 1. THE HAZARD (no barrier): the claim appends nothing, the publication stays current.
            const hazard = await clone(matrix)
            const writer = await connect(hazard, 'rr writer')
            const observer = await connect(hazard, 'rr observer')
            const first = runner(hazard, 'rr runner')
            try {
              await beginClaim(writer, 'REPEATABLE READ')
              assert.equal((await attemptCompleteReconciliation(first.prisma)).outcome, 'completed')
              const published = await captureAndPublish(observer, TENANT.G1)
              assert.equal(published.outcome.currency.current, true)
              assert.equal(await claimSyncRow(writer, TENANT.G1), 1)
              await writer.query('COMMIT')
              assert.deepEqual(await usersSyncOf(observer, TENANT.G1), CLAIMED, 'the claim committed')
              const g1 = (await authorityOf(observer, TENANT.G1))!
              assert.deepEqual([g1.effective, g1.pending, g1.pointer], ['1', '0', published.outcome.snapshotId],
                'REPEATABLE READ: the claimed sync row appended nothing and the pointer is still current')
            } finally {
              await first.close()
              await close(observer)
              await close(writer)
            }

            // 2. THE CONTROL: the same interleaving under READ COMMITTED appends.
            const committed = await clone(matrix)
            const rcWriter = await connect(committed, 'rc writer')
            const rcObserver = await connect(committed, 'rc observer')
            const second = runner(committed, 'rc runner')
            try {
              await beginClaim(rcWriter, 'READ COMMITTED')
              assert.equal((await attemptCompleteReconciliation(second.prisma)).outcome, 'completed')
              assert.equal((await captureAndPublish(rcObserver, TENANT.G1)).outcome.currency.current, true)
              assert.equal(await claimSyncRow(rcWriter, TENANT.G1), 1)
              await rcWriter.query('COMMIT')
              assert.deepEqual(await usersSyncOf(rcObserver, TENANT.G1), CLAIMED)
              const g1 = (await authorityOf(rcObserver, TENANT.G1))!
              assert.deepEqual([g1.effective, g1.pending], ['2', '1'], 'READ COMMITTED: the claim appended')
              assert.equal((await rcObserver.query(`SELECT current_snapshot_id IS NULL AS cleared
                FROM public.tenant_health_source_authority_state
               WHERE organization_id = $1 AND customer_tenant_id = $2`, [ORG, TENANT.G1])).rows[0].cleared, true,
              'READ COMMITTED: the effective pointer is cleared, so the publication is no longer current')
            } finally {
              await second.close()
              await close(rcObserver)
              await close(rcWriter)
            }

            // 3. THE BARRIER, ordinary older writer: readers stay closed while its
            // transaction is open, and open only once the barrier has passed.
            // R1's barrier also waits here (it is not the discriminating case).
            const barred = await clone(matrix)
            const rrWriter = await connect(barred, 'barrier writer')
            const reader = await connect(barred, 'barrier reader')
            const third = runner(barred, 'barrier runner')
            let now = 0
            const gate = new TenantHealthReconciliationGate(third.prisma, { mode: 'enforcing',
              admission: SUPPORTED_WRITERS_ONLY, clock: () => now })
            try {
              const writerPid = await pidOf(rrWriter)
              await beginClaim(rrWriter, 'REPEATABLE READ')
              assert.equal((await attemptCompleteReconciliation(third.prisma)).outcome, 'completed')
              const mark = await markOf(third.prisma)
              const r1Mark = await clockMark(reader)
              const held = await assertHoldsOlderSnapshot(reader, writerPid, mark)
              assert.deepEqual(held, { state: 'idle in transaction', xactStartHidden: false })
              const waiting = await checkSnapshotBarrier(third.prisma, mark)
              assert.ok(waiting.state === 'waiting' && waiting.older >= 1n, show(waiting))
              assert.equal(await r1Barrier(reader, r1Mark), 'waiting', 'R1 also waits for an ordinary older writer')
              assert.equal(await gate.ready(), false, 'closed: a transaction from before the receipt is open')
              assert.equal(await claimSyncRow(rrWriter, TENANT.G1), 1)
              now += RECONCILIATION_GATE_POLICY.BARRIER_RETRY_MS
              assert.equal(await gate.ready(), false, 'still closed while that transaction is open')
              await rrWriter.query('COMMIT')
              assert.deepEqual(await usersSyncOf(reader, TENANT.G1), CLAIMED)
              const g1 = (await authorityOf(reader, TENANT.G1))!
              assert.deepEqual([g1.effective, g1.pending, g1.pointer], ['1', '0', null],
                'the old snapshot appended nothing, and nothing had been published to go stale')
              await barrierReaches(third.prisma, mark, 'passed', 'after the older writer committed')
              await opensWithin(gate, () => { now += RECONCILIATION_GATE_POLICY.BARRIER_RETRY_MS },
                'after the older writer committed')
              assert.equal((await captureAndPublish(reader, TENANT.G1)).outcome.currency.current, true)
            } finally {
              await gate.idle()
              await third.close()
              await close(reader)
              await close(rrWriter)
            }
          })

        // ------------------------------------------------------------------
        // ADMISSION. Each case on its own clone, each with R1's barrier as the
        // NEGATIVE CONTROL: a session R1's filter left out that still holds a
        // snapshot from before the receipt.
        await t.test('admission: activity tracking off blanks xact_start, not the snapshot; R1 passed it, R2 waits',
          async () => {
            const database = await clone(matrix)
            const writer = await connect(database, 'untracked writer')
            const observer = await connect(database, 'untracked observer')
            const { prisma, close: closeRunner } = runner(database, 'untracked runner')
            try {
              const pid = await pidOf(writer)
              // track_activities is superuser-settable per session (PG16 backend_status.c:495-515 then
              // reports the session as 'disabled' and clears its xact_start).
              await writer.query('SET track_activities = off')
              await beginClaim(writer, 'REPEATABLE READ')
              assert.equal((await attemptCompleteReconciliation(prisma)).outcome, 'completed')
              const mark = await markOf(prisma)
              const r1Mark = await clockMark(observer)
              assert.deepEqual(await assertHoldsOlderSnapshot(observer, pid, mark),
                { state: 'disabled', xactStartHidden: true }, 'visible, untracked, and holding an older snapshot')
              await r1Reaches(observer, r1Mark, 'passed', 'R1 dated the untracked writer by its NULL xact_start')
              await assertHoldsOlderSnapshot(observer, pid, mark)
              const barrier = await checkSnapshotBarrier(prisma, mark)
              assert.ok(barrier.state === 'waiting' && barrier.older >= 1n, show(barrier))
              // What R1 admitted: the untracked claim appends nothing.
              assert.equal(await claimSyncRow(writer, TENANT.G1), 1)
              await writer.query('COMMIT')
              assert.deepEqual(await usersSyncOf(observer, TENANT.G1), CLAIMED)
              const g1 = (await authorityOf(observer, TENANT.G1))!
              assert.deepEqual([g1.effective, g1.pending], ['1', '0'])
              await barrierReaches(prisma, mark, 'passed', 'after the untracked writer committed')
            } finally {
              await closeRunner()
              await close(observer)
              await close(writer)
            }
          })

        await t.test('admission: a login with no table privilege that switches to a writing role; R1 passed it, R2 waits',
          async () => {
            const database = await clone(matrix)
            const observer = await connect(database, 'switching observer')
            const { prisma, close: closeRunner } = runner(database, 'switching runner')
            const login = `${prefix}_login`
            let switching: pg.Client | undefined
            try {
              assert.ok(!(await roleNames()).includes(login), `${login} must not already exist`)
              const password = randomBytes(24).toString('base64url')
              await admin.query(`CREATE ROLE ${id(login)} LOGIN NOINHERIT PASSWORD ${
                admin.escapeLiteral(scramVerifier(password))}`)
              created.roles.push(login)
              await admin.query(`GRANT service_role TO ${id(login)}`)
              await observer.query(`GRANT UPDATE (status) ON public.sync_states TO ${observer.escapeIdentifier(login)}`)
              // What R1's filter read (the LOGIN role's table privileges) and what it missed.
              assert.deepEqual((await observer.query(`SELECT
                  pg_catalog.has_table_privilege($1, 'public.sync_states', 'INSERT, UPDATE, DELETE') AS login_table,
                  pg_catalog.has_column_privilege($1, 'public.sync_states', 'status', 'UPDATE') AS login_column,
                  pg_catalog.pg_has_role($1, 'service_role', 'MEMBER') AS member,
                  pg_catalog.pg_has_role($1, 'service_role', 'USAGE') AS inherits,
                  pg_catalog.has_table_privilege('service_role', 'public.sync_states', 'INSERT, UPDATE, DELETE')
                    AS switched_table`, [login])).rows,
              [{ login_table: false, login_column: true, member: true, inherits: false, switched_table: true }])
              switching = new pg.Client({ host: service.hostname, port: Number(service.port), database: scratch(database),
                user: login, password, statement_timeout: 120_000 })
              switching.on('error', error => record('switching login', error))
              opened.add(switching)
              await switching.connect()
              const pid = await pidOf(switching)
              await assert.rejects(switching.query('SELECT count(*) FROM public.sync_states'), sqlState('42501'),
                'the login alone cannot read sync_states')
              await switching.query('BEGIN ISOLATION LEVEL REPEATABLE READ')
              await switching.query('SET LOCAL ROLE service_role')
              assert.deepEqual((await switching.query(`SELECT count(*)::int AS n FROM public.sync_states
                WHERE organization_id = $1`, [ORG])).rows, [{ n: 2 }], 'the switched role reads it; the snapshot is fixed')
              assert.equal((await attemptCompleteReconciliation(prisma)).outcome, 'completed')
              const mark = await markOf(prisma)
              const r1Mark = await clockMark(observer)
              assert.equal((await assertHoldsOlderSnapshot(observer, pid, mark)).state, 'idle in transaction')
              await r1Reaches(observer, r1Mark, 'passed', 'R1 filtered the session by its login role')
              await assertHoldsOlderSnapshot(observer, pid, mark)
              const barrier = await checkSnapshotBarrier(prisma, mark)
              assert.ok(barrier.state === 'waiting' && barrier.older >= 1n, show(barrier))
              // No write through the switched role is attempted: in this model the
              // SECURITY INVOKER invalidator would be refused on the protocol tables
              // revoked from service_role. The case proves the filter's miss and the snapshot.
              await switching.query('ROLLBACK')
              await barrierReaches(prisma, mark, 'passed', 'after the switching session ended')
            } finally {
              if (switching !== undefined) await close(switching)
              await closeRunner()
              await close(observer)
            }
          })

        await t.test('admission: PostgreSQL 16 shows backend_xmin to an unprivileged reader; the statistics privilege is only the fallback where that is unverified',
          async () => {
            const database = await clone(matrix)
            const holder = await connect(database, 'visibility holder')
            const observer = await connect(database, 'visibility observer')
            const { prisma, close: closeRunner } = runner(database, 'visibility runner')
            const reader = `${prefix}_reader`
            try {
              assert.ok(!(await roleNames()).includes(reader), `${reader} must not already exist`)
              await admin.query(`CREATE ROLE ${id(reader)} NOLOGIN`)
              created.roles.push(reader)
              const [{ version }] = (await observer.query<{ version: string }>(
                "SELECT pg_catalog.current_setting('server_version_num') AS version")).rows
              assert.equal(Math.floor(Number(version) / 10_000), 16, 'the registered service is PostgreSQL 16')
              const holderPid = await pidOf(holder)
              await beginClaim(holder, 'REPEATABLE READ')
              assert.equal((await attemptCompleteReconciliation(prisma)).outcome, 'completed')
              const mark = await markOf(prisma)
              const unprivileged = asRole(prisma, id(reader))
              // ACTUAL VISIBILITY. The reader holds no statistics privilege for the
              // holder's row: the activity columns are withheld, backend_xmin is not.
              const [{ xmin: seenBySuperuser }] = (await observer.query<{ xmin: string | null }>(
                'SELECT backend_xmin::text AS xmin FROM pg_catalog.pg_stat_activity WHERE pid = $1', [holderPid])).rows
              assert.ok(seenBySuperuser !== null, 'the holder holds a snapshot')
              const seenByReader = await unprivileged.$transaction(async tx => tx.$queryRawUnsafe<Array<{
                privileged: boolean; query: string | null; state: string | null; xact_start_hidden: boolean
                xmin: string | null }>>(`SELECT pg_catalog.pg_has_role(CURRENT_USER, 'pg_read_all_stats', 'USAGE')
                    OR pg_catalog.pg_has_role(CURRENT_USER, activity.usesysid, 'USAGE') AS privileged,
                  activity.query, activity.state, activity.xact_start IS NULL AS xact_start_hidden,
                  activity.backend_xmin::text AS xmin
                FROM pg_catalog.pg_stat_activity AS activity WHERE activity.pid = ${Number(holderPid)}`),
              COMPLETE_RECONCILIATION_BARRIER_TRANSACTION)
              assert.deepEqual(seenByReader, [{ privileged: false, query: '<insufficient privilege>', state: null,
                xact_start_hidden: true, xmin: seenBySuperuser }],
              'withheld: query, state, xact_start; shown: backend_xmin, the value the superuser reads')
              // VERIFIED WITHOUT ANY PRIVILEGE: the same reader's barrier sees the
              // older snapshot, and once it ends, passes over idle rows it may not inspect.
              const evidence = await readSnapshotBarrierEvidence(unprivileged)
              assert.equal(evidence.backendXminShownToAll, true, 'server_version_num, read with no privilege')
              assert.ok(evidence.sessions.some(([privileged]) => !privileged), 'rows the reader holds no privilege for')
              const waiting = await checkSnapshotBarrier(unprivileged, mark)
              assert.ok(waiting.state === 'waiting' && waiting.older >= 1n, show(waiting))
              await holder.query('ROLLBACK')
              await barrierReaches(unprivileged, mark, 'passed', 'idle sessions, read with no statistics privilege')
              // THE FALLBACK, for a server not verified to show backend_xmin to every
              // caller: the same real evidence, the same reader, leaves its idle rows unknown...
              const unverified = async (db: ReconciliationDatabase, gateMark: string) => classifySnapshotBarrier(
                BigInt(gateMark), { ...await readSnapshotBarrierEvidence(db), backendXminShownToAll: false })
              const unknown = await unverified(unprivileged, mark)
              assert.ok(unknown.state === 'unobservable' && unknown.sessions >= 1n, show(unknown))
              // ...and an enforcing gate stays closed and names how to meet it.
              const warnings: string[] = []
              const gate = new TenantHealthReconciliationGate(prisma, { mode: 'enforcing', admission: SUPPORTED_WRITERS_ONLY,
                logger: { log: () => undefined, warn: message => { warnings.push(message) } },
                barrier: (_database, gateMark) => unverified(unprivileged, gateMark) })
              try {
                assert.equal(await gate.ready(), false, 'an unknown session keeps readers closed')
                assert.equal(warnings.length, 1, show(warnings))
                assert.match(warnings[0], new RegExp('^tenant health reconciliation not ready: '
                  + 'snapshot_barrier_unobservable sessions=[1-9][0-9]* '
                  + 'prerequisite=server_version_16_or_pg_read_all_stats_or_membership_in_every_connected_role$'))
              } finally {
                await gate.idle()
              }
              // THE FALLBACK'S PREREQUISITE, met by this scratch role only.
              await admin.query(`GRANT pg_read_all_stats TO ${id(reader)}`)
              await barrierReaches(unprivileged, mark, 'passed', 'the unverified rule, reader holding pg_read_all_stats',
                unverified)
            } finally {
              await closeRunner()
              await close(observer)
              await close(holder)
            }
          })

        await t.test('admission: an importer sampled idle takes a pre-receipt snapshot from a live exporter; one sample per session then passes, which is why supported writers never import',
          async () => {
            const database = await clone(matrix)
            const exporter = await connect(database, 'exporting session')
            const importer = await connect(database, 'importing writer')
            const observer = await connect(database, 'relay observer')
            const { prisma, close: closeRunner } = runner(database, 'relay runner')
            /** One read of every other session's backend_xmin, filtered as the barrier filters; every row shown. */
            const sample = async (): Promise<{ fence: bigint; xmins: Map<number, string | null> }> => {
              const rows = (await observer.query<{ pid: number; xmin: string | null; fence: string }>(
                `SELECT activity.pid, activity.backend_xmin::text AS xmin,
                        pg_catalog.pg_snapshot_xmax(pg_catalog.pg_current_snapshot())::text AS fence
                   FROM pg_catalog.pg_stat_activity AS activity
                  WHERE activity.datname = pg_catalog.current_database()
                    AND activity.pid <> pg_catalog.pg_backend_pid()
                    AND activity.leader_pid IS DISTINCT FROM pg_catalog.pg_backend_pid()`)).rows
              assert.ok(rows.length >= 2, show(rows))
              return { fence: BigInt(rows[0].fence), xmins: new Map(rows.map(row => [row.pid, row.xmin])) }
            }
            try {
              const exporterPid = await pidOf(exporter)
              const importerPid = await pidOf(importer)
              await beginClaim(exporter, 'REPEATABLE READ')
              assert.equal((await attemptCompleteReconciliation(prisma)).outcome, 'completed')
              const mark = await markOf(prisma)
              const [{ id: snapshotId }] = (await exporter.query<{ id: string }>(
                'SELECT pg_catalog.pg_export_snapshot() AS id')).rows
              // SAMPLE 1: the importer holds no snapshot; the exporter holds the old one.
              const first = await sample()
              assert.ok(first.xmins.has(importerPid) && first.xmins.get(importerPid) === null, 'the importer, sampled idle')
              await assertHoldsOlderSnapshot(observer, exporterPid, mark)
              // THE IMPORT, accepted because the exporter still runs and still holds that snapshot.
              await importer.query('BEGIN ISOLATION LEVEL REPEATABLE READ')
              await importer.query(`SET TRANSACTION SNAPSHOT ${importer.escapeLiteral(snapshotId)}`)
              assert.deepEqual((await importer.query<{ receipts: number }>(
                `SELECT count(*)::int AS receipts FROM public.tenant_health_reconciliation_generations
                  WHERE generation = $1`, [COMPLETE_RECONCILIATION_GENERATION])).rows,
              [{ receipts: 0 }], 'the importer cannot see this generation\'s receipt')
              // THE EXPORTER ENDS; the importer keeps the old view.
              await exporter.query('ROLLBACK')
              // SAMPLE 2: the exporter holds nothing; the importer holds the old snapshot.
              const second = await sample()
              assert.ok(second.xmins.has(exporterPid) && second.xmins.get(exporterPid) === null,
                'the exporter, sampled after its end')
              await assertHoldsOlderSnapshot(observer, importerPid, mark)
              // One sample per session, each TRUE when taken: the importer as sample 1
              // read it, everyone else as sample 2 did. A single read that met the
              // importer before its import and the exporter after its end returns
              // exactly this, and it passes.
              const composed = new Map(second.xmins)
              composed.set(importerPid, null)
              assert.deepEqual(classifySnapshotBarrier(BigInt(mark), { fence: second.fence, backendXminShownToAll: true,
                sessions: [...composed.values()].map(xmin => [true, xmin] as const), prepared: 0n }), { state: 'passed' },
              'per-session evidence cannot see a snapshot relayed between two samples')
              // A whole read now sees the importer: blind to the interleaving, not to the holder.
              const real = await checkSnapshotBarrier(prisma, mark)
              assert.ok(real.state === 'waiting' && real.older >= 1n, show(real))
              // WHAT THE CONTRACT EXCLUDES: the importing writer's claim appends nothing.
              assert.equal(await claimSyncRow(importer, TENANT.G1), 1)
              await importer.query('COMMIT')
              assert.deepEqual(await usersSyncOf(observer, TENANT.G1), CLAIMED)
              const g1 = (await authorityOf(observer, TENANT.G1))!
              assert.deepEqual([g1.effective, g1.pending], ['1', '0'], 'the imported snapshot saw no live authority')
              await barrierReaches(prisma, mark, 'passed', 'after the importer committed')
            } finally {
              await closeRunner()
              await close(observer)
              await close(importer)
              await close(exporter)
            }
          })

        await t.test('admission: a claim prepared after the receipt from an older snapshot; R1 passed it, R2 waits',
          async st => {
            const database = await clone(matrix)
            const writer = await connect(database, 'prepared writer')
            const observer = await connect(database, 'prepared observer')
            const { prisma, close: closeRunner } = runner(database, 'prepared runner')
            const gid = `haw70_${suffix}`
            let prepared = false
            try {
              const capacity = (await observer.query<{ max_prepared_transactions: string }>(
                'SHOW max_prepared_transactions')).rows[0].max_prepared_transactions
              if (capacity === '0') {
                // Honest non-coverage: no prepared writer can exist on this service.
                await writer.query('BEGIN')
                await assert.rejects(writer.query(`PREPARE TRANSACTION ${writer.escapeLiteral(gid)}`), sqlState('55000'))
                await writer.query('ROLLBACK')
                st.diagnostic('max_prepared_transactions=0 here: PREPARE is refused (55000); the prepared case is NOT exercised')
                st.skip('prepared transactions are disabled on this service')
                return
              }
              await beginClaim(writer, 'REPEATABLE READ')
              assert.equal((await attemptCompleteReconciliation(prisma)).outcome, 'completed')
              const mark = await markOf(prisma)
              const r1Mark = await clockMark(observer)
              assert.equal(await claimSyncRow(writer, TENANT.G1), 1)
              await writer.query(`PREPARE TRANSACTION ${writer.escapeLiteral(gid)}`)
              prepared = true
              assert.deepEqual((await observer.query(`SELECT count(*)::int AS n FROM pg_catalog.pg_prepared_xacts
                WHERE gid = $1 AND database = pg_catalog.current_database()`, [gid])).rows, [{ n: 1 }])
              await r1Reaches(observer, r1Mark, 'passed', 'R1 dated the prepared claim by its PREPARE time')
              const barrier = await checkSnapshotBarrier(prisma, mark)
              assert.ok(barrier.state === 'waiting' && barrier.prepared >= 1n, show(barrier))
              await observer.query(`COMMIT PREPARED ${observer.escapeLiteral(gid)}`)
              prepared = false
              assert.deepEqual(await usersSyncOf(observer, TENANT.G1), CLAIMED)
              const g1 = (await authorityOf(observer, TENANT.G1))!
              assert.deepEqual([g1.effective, g1.pending], ['1', '0'], 'what R1 admitted: nothing appended')
              await barrierReaches(prisma, mark, 'passed', 'after the prepared claim finished')
            } finally {
              if (prepared) {
                await attempt('the prepared transaction was not rolled back',
                  () => observer.query(`ROLLBACK PREPARED ${observer.escapeLiteral(gid)}`))
              }
              await closeRunner()
              await close(observer)
              await close(writer)
            }
          })

        // ------------------------------------------------------------------
        // THE SERVING PATHS: the real list and single reads through an injected
        // enforcing gate, around released main's own claim in its own two steps.
        // Each path is proved ALONE, on its own clone of one template, as the
        // first publisher onto a known empty pointer, so neither path's
        // publication can stand in for the other's. Each read is entered at a
        // public in-process entrypoint of a PRIVATE seam that public callers
        // not driven here share: the list at `listForIdentity`, whose private
        // `traverseFleet` also serves the route's `serveFleetForIdentity`; the
        // single read at the private `captureThenServe` itself, whose six
        // public callers (`verifyConnectionForIdentity` twice,
        // `createForIdentity` four times) are not driven. The offline seam case
        // pins those callers and that each seam consults the gate exactly once,
        // before its only capture.
        const scratchUrl = (database: string) => {
          const url = new globalThis.URL(URL!)
          url.pathname = `/${scratch(database)}`
          return url.toString()
        }
        const applicationClient = (database: string) => {
          const prisma = new PrismaClient({ adapter: createAdapter(scratchUrl(database)) })
          const handle = { prisma, close: async () => { pools.delete(handle); await prisma.$disconnect() } }
          pools.add(handle)
          return handle
        }
        const seedReader = async (owner: pg.Client): Promise<AuthenticatedIdentity> => {
          const subject = `haw70-reconciliation-${randomUUID()}`
          const email = `${subject}@haw70-reconciliation.invalid`
          const [user] = (await owner.query<{ id: string }>(`INSERT INTO public.users
              (id, auth_provider_user_id, email, display_name, updated_at)
            VALUES (gen_random_uuid(), $1, $2, 'HAW-70 reconciliation reader', now()) RETURNING id::text AS id`,
          [subject, email])).rows
          await owner.query(`INSERT INTO public.memberships (id, user_id, organization_id, role, status, updated_at)
            VALUES (gen_random_uuid(), $1, $2, 'MSP_OWNER', 'ACTIVE', now())`, [user.id, ORG])
          return { subject, email }
        }
        const CONSENT = {
          getRequiredPermissions: () => [],
          getAccessContract: () => ({ connectionRequiredPermissions: [], capabilities: [] }),
        }
        type ServedRow = Awaited<ReturnType<TenantsService['listForIdentity']>>['tenants'][number]
        const readOne = (service: TenantsService, tenant: string) =>
          (service as unknown as { captureThenServe(target: HealthSourceScope, audit: null, now: Date): Promise<ServedRow> })
            .captureThenServe(scope(tenant), null, new Date())
        const usersFailure = (row: ServedRow) => {
          const failure = row.syncFreshness.services.entraId.partialFailures.find(entry => entry.collector === 'USERS')
          return failure === undefined ? null : { status: failure.status, code: failure.reasonCode }
        }
        const SERVED = [TENANT.A, TENANT.G1, TENANT.G2, TENANT.N1, TENANT.R1, TENANT.R2].sort()
        const SERVING_PATHS = ['list', 'single'] as const
        type ServingPath = (typeof SERVING_PATHS)[number]
        const OTHER_PATH: Record<ServingPath, ServingPath> = { list: 'single', single: 'list' }
        /** The service's only readiness: every decision the gate hands it is recorded, in order. */
        const recording = (gate: { ready(): Promise<boolean> }) => {
          const decisions: boolean[] = []
          const readiness = {
            ready: async () => {
              const open = await gate.ready()
              decisions.push(open)
              return open
            },
          }
          return { decisions, readiness }
        }
        type Persisted = { pointed: PointedUsers | null; tagged: number; total: number }
        const persistedOf = async (client: pg.Client): Promise<Persisted> =>
          ({ pointed: await pointedUsersOf(client, TENANT.G1), ...await snapshotsOf(client, TENANT.G1) })
        /** One read of G1 through ONE path, with everything a bypass would change measured around it. */
        type ServedRead = {
          row: ServedRow
          others: ServedRow[]
          decisions: boolean[]
          captured: boolean
          before: Persisted
          after: Persisted
        }
        const readThrough = async (path: ServingPath, service: TenantsService, identity: AuthenticatedIdentity,
          observer: pg.Client, decisions: boolean[]): Promise<ServedRead> => {
          const before = await persistedOf(observer)
          const sequence = await observationSequenceOf(observer)
          const decided = decisions.length
          let rows: ServedRow[]
          if (path === 'single') {
            rows = [await readOne(service, TENANT.G1)]
          } else {
            rows = (await service.listForIdentity(identity)).tenants
            assert.deepEqual(rows.map(row => row.id).sort(), SERVED)
          }
          const row = rows.find(served => served.id === TENANT.G1)
          if (row === undefined) assert.fail(`the ${path} read served no row for G1`)
          return {
            row,
            others: rows.filter(served => served !== row),
            decisions: decisions.slice(decided),
            captured: await observationSequenceOf(observer) !== sequence,
            before,
            after: await persistedOf(observer),
          }
        }
        /**
         * What a CLOSED read must show, as the list of expectations it breaks:
         * the gate decided closed exactly once for it; nothing was captured; G1
         * is served with the precise closed reason (a failed write would give
         * PUBLICATION_UNAVAILABLE, and a current read none) and its row as it
         * is; there is no effective pointer and no tagged row before or after;
         * and on the list no other tenant is served current either. Every
         * positive case requires none; each negative control requires exactly
         * the breaks its bypass makes on its path.
         */
        const closedBreaks = (read: ServedRead) => [
          ...(isDeepStrictEqual(read.decisions, [false]) ? [] : ['gate']),
          ...(read.captured ? ['captured'] : []),
          ...(isDeepStrictEqual(read.row.sourceAuthority, { current: false, reason: 'SOURCE_UNAUTHORIZED' })
            ? [] : ['reason']),
          ...(isDeepStrictEqual(usersFailure(read.row), FORBIDDEN_ENTRY) ? [] : ['returned USERS']),
          ...(read.before.pointed === null && read.after.pointed === null ? [] : ['pointer']),
          ...(read.before.tagged === 0 && read.after.tagged === 0 ? [] : ['tagged']),
          ...(read.others.some(other => other.sourceAuthority.current) ? ['fleet'] : []),
        ]
        const BYPASS_BREAKS: Record<ServingPath, string[]> = {
          list: ['gate', 'captured', 'reason', 'pointer', 'tagged', 'fleet'],
          single: ['gate', 'captured', 'reason', 'pointer', 'tagged'],
        }
        const entryOf = (pointed: PointedUsers | null) =>
          pointed && { tagged: pointed.tagged, status: pointed.status, code: pointed.code }

        for (const path of SERVING_PATHS) {
          await t.test(`the ${path} path alone: closed until no older snapshot remains, then the first publisher of the claimed row`,
            async () => {
              const database = await clone(matrix)
              const observer = await connect(database, `${path} serving observer`)
              const blocker = await connect(database, `${path} serving blocker`)
              const rrWriter = await connect(database, `${path} serving writer`)
              const app = applicationClient(database)
              const identity = await seedReader(observer)
              let now = 0
              const parking = parkingSleep()
              const logged: string[] = []
              const verifications: string[] = []
              const attempts: string[] = []
              const barriers: [string, SnapshotBarrier][] = []
              const gate = new TenantHealthReconciliationGate(app.prisma, {
                mode: 'enforcing', admission: SUPPORTED_WRITERS_ONLY, clock: () => now, sleep: parking.sleep,
                logger: { log: message => { logged.push(`log ${message}`) }, warn: message => { logged.push(`warn ${message}`) } },
                verify: async db => { const result = await verifyCompleteReconciliation(db); verifications.push(result.state); return result },
                attempt: async db => { const result = await attemptCompleteReconciliation(db); attempts.push(result.outcome); return result },
                barrier: async (db, mark) => { const result = await checkSnapshotBarrier(db, mark); barriers.push([mark, result]); return result },
              })
              const { decisions, readiness } = recording(gate)
              const service = new TenantsService(app.prisma as never, CONSENT as never, {} as never, readiness)
              const read = (through: ServingPath = path) => readThrough(through, service, identity, observer, decisions)
              const lastBarrier = () => {
                const last = barriers.at(-1)
                if (last === undefined) assert.fail('the gate consulted no barrier')
                return last
              }
              try {
                // A CLEAN FIXTURE: nothing persisted for G1, and its row as a failed, forbidden collection left it.
                assert.deepEqual(await persistedOf(observer), { pointed: null, tagged: 0, total: 0 })
                assert.deepEqual(await usersSyncOf(observer, TENANT.G1), FAILED_FORBIDDEN)
                // RELEASED MAIN'S LOOKUPS (8acedbf :482-484), each in its own transaction before its claim's.
                const aRow = await lookUpUsersRow(blocker, TENANT.A)
                const g1Row = await lookUpUsersRow(rrWriter, TENANT.G1)
                // CONTENTION: released main's claim of A is open, holding sync_states in ROW EXCLUSIVE mode.
                const blockerPid = await pidOf(blocker)
                await beginClaim(blocker, 'READ COMMITTED')
                assert.equal(await claimSyncRowById(blocker, aRow), 1)
                // AN OLDER SNAPSHOT: released main's claim of G1 under REPEATABLE READ, fixed before any fill.
                const writerPid = await pidOf(rrWriter)
                await beginClaim(rrWriter, 'REPEATABLE READ')

                assert.equal(await gate.ready(), false, 'no receipt: closed, and one bounded burst starts')
                await within(parking.parked(), 30_000, 'the burst parked its retry')
                assert.deepEqual(attempts, ['deferred'], 'the real attempt met the real claim\'s lock')
                assert.deepEqual(parking.requested, [RECONCILIATION_GATE_POLICY.ATTEMPT_DELAYS_MS[1]])
                assert.deepEqual((await observer.query(`SELECT mode FROM pg_catalog.pg_locks
                  WHERE pid = $1 AND granted AND locktype = 'relation' AND relation = 'public.sync_states'::regclass`,
                [blockerPid])).rows, [{ mode: 'RowExclusiveLock' }])

                // CLOSED BEFORE THE RECEIPT, through this path alone: one untagged row, never effective.
                const first = await read()
                assert.deepEqual(closedBreaks(first), [], `${path}: closed before the receipt`)
                assert.deepEqual([first.before.total, first.after.total], [0, 1], `${path}: recorded once, untagged`)
                assert.deepEqual(await latestUntaggedUsersOf(observer, TENANT.G1), FORBIDDEN_ENTRY, 'persisted as served')
                assert.equal(await authorityOf(observer, TENANT.G1), null, 'nothing reconciled yet')
                assert.deepEqual(attempts, ['deferred'], 'a read during a burst starts no other attempt')

                // AUTOMATIC RETRY ON THE ACTUAL CONTENTION: the claim commits, the parked retry completes.
                await blocker.query('COMMIT')
                assert.deepEqual(await usersSyncOf(observer, TENANT.A), CLAIMED)
                parking.wake()
                await within(gate.idle(), 30_000, 'the burst settled')
                assert.deepEqual(attempts, ['deferred', 'completed'])
                assert.ok(logged.includes('log tenant health reconciliation deferred attempt=1/3'), show(logged))
                const [mark, afterBurst] = lastBarrier()
                assert.ok(afterBurst.state === 'waiting' && afterBurst.older >= 1n, show(afterBurst))
                assert.ok(logged.at(-1)?.startsWith(
                  'warn tenant health reconciliation not ready: snapshot_barrier_waiting older='), show(logged))
                await assertHoldsOlderSnapshot(observer, writerPid, mark)

                // CLOSED AFTER THE RECEIPT: the read re-verifies and the barrier still waits; the unchanged
                // untagged evaluation is legitimately deduplicated rather than written again.
                now += RECONCILIATION_GATE_POLICY.BARRIER_RETRY_MS
                const verified = verifications.length
                const second = await read()
                assert.equal(verifications.length, verified + 1, `${path}: the read re-verified`)
                assert.equal(lastBarrier()[1].state, 'waiting')
                assert.deepEqual(closedBreaks(second), [], `${path}: closed after the receipt`)
                assert.deepEqual([second.before.total, second.after.total], [1, 1], `${path}: deduplicated, untagged`)
                const filled = (await authorityOf(observer, TENANT.G1))!
                assert.deepEqual([filled.revision, filled.live, filled.pointer], ['1', true, null])

                // THE OLDER WRITER updates G1 by the id it read and commits: nothing appended, nothing published to go stale.
                assert.equal(await claimSyncRowById(rrWriter, g1Row), 1)
                await rrWriter.query('COMMIT')
                assert.deepEqual(await usersSyncOf(observer, TENANT.G1), CLAIMED)
                const claimed = (await authorityOf(observer, TENANT.G1))!
                assert.deepEqual([claimed.effective, claimed.pending, claimed.pointer], ['1', '0', null])

                // OPEN ONLY ON A CONFIRMED PASS, with no further attempt.
                await opensWithin(gate, () => { now += RECONCILIATION_GATE_POLICY.BARRIER_RETRY_MS },
                  'after the older writer committed')
                assert.deepEqual(lastBarrier(), [mark, { state: 'passed' }])
                assert.deepEqual(attempts, ['deferred', 'completed'])

                // OPEN, THIS PATH FIRST onto the known empty pointer: consulted, captured, current at the
                // pointer it wrote, computed from the claimed row, and persisted so.
                const opened = await read()
                assert.deepEqual([opened.decisions, opened.captured], [[true], true], `${path}: consulted, then captured`)
                assert.deepEqual(opened.before, { pointed: null, tagged: 0, total: 1 }, `${path}: the first publisher`)
                assert.deepEqual(usersFailure(opened.row), RUNNING_ENTRY)
                for (const other of opened.others) assert.equal(other.sourceAuthority.current, true, other.id)
                const published = (await authorityOf(observer, TENANT.G1))!
                assert.deepEqual(opened.row.sourceAuthority,
                  { current: true, sourceRevision: '1', observationSequence: published.sequence })
                assert.deepEqual(opened.after, {
                  pointed: { snapshot: published.pointer, tagged: true, status: 'RUNNING', code: null }, tagged: 1, total: 2,
                }, `${path}: its own publication is the effective pointer`)

                // LEGITIMATE DEDUPLICATION, the same path again: consulted and captured (so not a bypass),
                // served at the pointer's own observation, with no new row and no pointer move.
                const repeated = await read()
                assert.deepEqual([repeated.decisions, repeated.captured], [[true], true], `${path}: consulted, then captured`)
                assert.deepEqual(repeated.row.sourceAuthority, opened.row.sourceAuthority)
                assert.deepEqual(usersFailure(repeated.row), RUNNING_ENTRY)
                assert.deepEqual(repeated.after, opened.after, `${path}: deduplicated onto the same pointer`)
                assert.deepEqual(await authorityOf(observer, TENANT.G1), published, `${path}: the authority did not move`)

                // THE OTHER PATH AFTERWARDS: current from the same claimed row, either deduplicated onto this
                // pointer or, its evaluation differing, published as one new row the pointer moves to.
                const other = await read(OTHER_PATH[path])
                assert.deepEqual([other.decisions, other.captured, other.row.sourceAuthority.current, usersFailure(other.row)],
                  [[true], true, true, RUNNING_ENTRY], `${OTHER_PATH[path]} after ${path}`)
                assert.deepEqual(entryOf(other.after.pointed), { tagged: true, status: 'RUNNING', code: null })
                assert.ok(isDeepStrictEqual(other.after, opened.after) || (other.after.tagged === 2
                  && other.after.total === 3 && other.after.pointed?.snapshot !== opened.after.pointed?.snapshot),
                show(other.after))
              } finally {
                parking.release()
                await attempt(`the ${path} serving gate did not settle`,
                  () => within(gate.idle(), 60_000, `the ${path} serving gate`))
                await app.close()
                await close(rrWriter)
                await close(blocker)
                await close(observer)
              }
            })
        }

        for (const path of SERVING_PATHS) {
          await t.test(`the ${path} path without the barrier (negative controls): its closed check fails, and the pointer outlives the older claim`,
            async () => {
              for (const mode of ['inactive', 'barrier bypassed'] as const) {
                const label = `${path} ${mode}`
                const database = await clone(matrix)
                const observer = await connect(database, `${label} observer`)
                const rrWriter = await connect(database, `${label} writer`)
                const app = applicationClient(database)
                const identity = await seedReader(observer)
                const gate = new TenantHealthReconciliationGate(app.prisma, mode === 'inactive' ? { mode: 'inactive' }
                  : { mode: 'enforcing', admission: SUPPORTED_WRITERS_ONLY, barrier: async () => ({ state: 'passed' }) })
                const { decisions, readiness } = recording(gate)
                const service = new TenantsService(app.prisma as never, CONSENT as never, {} as never, readiness)
                try {
                  assert.deepEqual(await persistedOf(observer), { pointed: null, tagged: 0, total: 0 }, `${label}: clean`)
                  const g1Row = await lookUpUsersRow(rrWriter, TENANT.G1)
                  await beginClaim(rrWriter, 'REPEATABLE READ')
                  if (mode === 'inactive') {
                    assert.equal((await attemptCompleteReconciliation(app.prisma)).outcome, 'completed')
                  } else {
                    assert.equal(await gate.ready(), false)
                    await within(gate.idle(), 30_000, `${label}: the burst settled`)
                  }
                  assert.equal(await gate.ready(), true, `${label}: open while the older writer is open`)
                  // THIS PATH FIRST onto the known empty pointer: exactly the breaks the closed check exists to catch.
                  const bypassed = await readThrough(path, service, identity, observer, decisions)
                  assert.deepEqual(closedBreaks(bypassed), BYPASS_BREAKS[path], `${label}: the closed check detects it`)
                  assert.deepEqual(bypassed.before, { pointed: null, tagged: 0, total: 0 }, `${label}: the first publisher`)
                  assert.deepEqual(usersFailure(bypassed.row), FORBIDDEN_ENTRY, label)
                  const stale = bypassed.after.pointed
                  assert.deepEqual([entryOf(stale), bypassed.after.tagged, bypassed.after.total],
                    [{ tagged: true, status: 'PERMISSION_REQUIRED', code: '403' }, 1, 1], label)
                  assert.equal(await claimSyncRowById(rrWriter, g1Row), 1)
                  await rrWriter.query('COMMIT')
                  assert.deepEqual(await usersSyncOf(observer, TENANT.G1), CLAIMED, label)
                  const g1 = (await authorityOf(observer, TENANT.G1))!
                  assert.deepEqual([g1.effective, g1.pending, g1.pointer], ['1', '0', stale?.snapshot],
                    `${label}: the older snapshot appended nothing`)
                  assert.deepEqual(await pointedUsersOf(observer, TENANT.G1), stale,
                    `${label}: the effective pointer still names the pre-claim evaluation, with nothing pending`)
                } finally {
                  await attempt(`the ${label} gate did not settle`, () => within(gate.idle(), 60_000, `the ${label} gate`))
                  await app.close()
                  await close(rrWriter)
                  await close(observer)
                }
              }
            })
        }

        // ------------------------------------------------------------------
        await t.test('restart and retry: lost reply, failure inside the body, terminated backend, concurrent runners',
          async () => {
            // A LOST REPLY: the commit happened, the caller never heard. `unknown`;
            // the receipt is read, and the next attempt credits it and writes nothing.
            // The harness proves, outside the attempt, that the real transaction
            // committed exactly once before the reply was dropped.
            const lost = await clone(matrix)
            const owner = await connect(lost, 'retry owner')
            const first = runner(lost, 'retry runner')
            try {
              let commits = 0
              let dropped = 0
              const lostReply: ReconciliationDatabase = {
                $transaction: async (work, options) => {
                  await first.prisma.$transaction(work, options)
                  commits += 1
                  dropped += 1
                  throw Object.assign(new Error('Connection terminated unexpectedly'), { code: '08006' })
                },
              }
              assert.deepEqual(await attemptCompleteReconciliation(lostReply), { outcome: 'unknown', code: '08006' })
              assert.deepEqual([commits, dropped], [1, 1], 'one real commit, then the dropped reply')
              assert.equal((await verifyCompleteReconciliation(first.prisma)).state, 'ready')
              const digest = await protocolDigest(owner)
              assert.equal((await attemptCompleteReconciliation(first.prisma)).outcome, 'already_completed')
              assert.deepEqual(await protocolDigest(owner), digest, 'no second rotation')
            } finally {
              await first.close()
              await close(owner)
            }

            // A FAILURE INSIDE THE BODY: rolled back whole; the headroom units it
            // drew are consumed (nextval is not transactional) but no row moved.
            // The fault is counted outside the attempt: it fired once, at the receipt.
            const failing = await clone(matrix)
            const failOwner = await connect(failing, 'failure owner')
            const second = runner(failing, 'failure runner')
            try {
              const rows = await protocolDigest(failOwner)
              let fired = 0
              const injected = withFault(second.prisma, COMPLETE_RECONCILIATION_SQL.receipt, async () => {
                fired += 1
                throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' })
              })
              assert.deepEqual(await attemptCompleteReconciliation(injected), { outcome: 'failed', code: '57014' })
              assert.equal(fired, 1, 'the fault fired exactly once')
              const after = await protocolDigest(failOwner)
              assert.deepEqual([after.authorities, after.invalidations, after.receipts],
                [rows.authorities, rows.invalidations, rows.receipts])
              assert.equal((await verifyCompleteReconciliation(second.prisma)).state, 'absent', 'nothing committed')
              assert.equal((await attemptCompleteReconciliation(second.prisma)).outcome, 'completed')
            } finally {
              await second.close()
              await close(failOwner)
            }

            // A TERMINATED BACKEND at the intended write stage. Everything is
            // proved OUTSIDE the attempt: the held session is the runner's own,
            // inside its open writing transaction after retire and before the
            // after check; the signal was sent; the backend exited; the runner's
            // own connection reported 57P01; the attempt answered `failed`
            // because the real after check failed on the dead connection; nothing
            // committed; a fresh runner completes. The harness throws nothing
            // into the attempt, so no harness error can be the accepted result.
            const terminated = await clone(matrix)
            const killer = await connect(terminated, 'killer')
            const lossLog: Error[] = []
            const third = runner(terminated, 'terminated runner', error => { lossLog.push(error) })
            expectedLoss.add('terminated runner')
            try {
              const rows = await protocolDigest(killer)
              const paused = pauseBefore(third.prisma, COMPLETE_RECONCILIATION_SQL.after)
              const running = attemptCompleteReconciliation(paused.database)
              try {
                const { pid, seen } = await within(paused.reached, 30_000, 'the attempt reached its after check')
                await assertAtWriteStage(killer, pid, seen)
                assert.deepEqual(lossLog, [], 'no connection loss before the signal')
                assert.deepEqual((await killer.query('SELECT pg_catalog.pg_terminate_backend($1) AS sent', [pid])).rows,
                  [{ sent: true }], 'the signal was sent to that backend')
                await waitUntil(async () => (await killer.query('SELECT 1 FROM pg_catalog.pg_stat_activity WHERE pid = $1',
                  [pid])).rowCount === 0, 10_000, `backend ${pid} exited`)
                await waitUntil(() => lossLog.some(error => sqlStateOf(error) === '57P01'), 10_000,
                  'the runner\'s own connection reported 57P01')
              } finally {
                paused.resume()
              }
              const result = await within(running, 30_000, 'the terminated attempt answered')
              assert.equal(result.outcome, 'failed', show(result))
              assert.ok(result.outcome === 'failed'
                && (result.code === null || result.code === '57P01' || result.code.startsWith('08')), show(result))
              assert.equal(paused.state.statementSettled, true, 'the after check was sent')
              assert.notEqual(paused.state.statementError, undefined, 'and failed, on the dead connection')
              const after = await protocolDigest(killer)
              assert.deepEqual([after.authorities, after.invalidations, after.receipts],
                [rows.authorities, rows.invalidations, rows.receipts], 'rolled back')
            } finally {
              await third.close()
            }
            const fresh = runner(terminated, 'fresh runner')
            try {
              assert.equal((await verifyCompleteReconciliation(fresh.prisma)).state, 'absent', 'no receipt survived')
              assert.equal((await attemptCompleteReconciliation(fresh.prisma)).outcome, 'completed')
            } finally {
              await fresh.close()
              await close(killer)
            }

            // NEGATIVE CONTROL: the same hold at the same stage, with no signal,
            // completes; the session stayed connected and nothing was lost.
            const held = await clone(matrix)
            const watcherOfHold = await connect(held, 'hold watcher')
            const holdLog: Error[] = []
            const holding = runner(held, 'hold runner', error => { holdLog.push(error) })
            try {
              const paused = pauseBefore(holding.prisma, COMPLETE_RECONCILIATION_SQL.after)
              const running = attemptCompleteReconciliation(paused.database)
              try {
                const { pid, seen } = await within(paused.reached, 30_000, 'the held attempt reached its after check')
                await assertAtWriteStage(watcherOfHold, pid, seen)
                await sleepMs(500)
                assert.equal((await watcherOfHold.query('SELECT 1 FROM pg_catalog.pg_stat_activity WHERE pid = $1',
                  [pid])).rowCount, 1, 'unsignalled, the backend is still connected')
              } finally {
                paused.resume()
              }
              assert.equal((await within(running, 30_000, 'the held attempt answered')).outcome, 'completed')
              assert.deepEqual([paused.state.statementSettled, paused.state.statementError], [true, undefined])
              assert.deepEqual(holdLog, [], 'nothing was lost')
              assert.equal((await verifyCompleteReconciliation(holding.prisma)).state, 'ready')
            } finally {
              await holding.close()
              await close(watcherOfHold)
            }

            // CONCURRENT RUNNERS: exactly one completes; the other defers or credits it.
            const concurrent = await clone(matrix)
            const a = runner(concurrent, 'concurrent runner a')
            const b = runner(concurrent, 'concurrent runner b')
            const watcher = await connect(concurrent, 'concurrent watcher')
            try {
              const outcomes = (await Promise.all([attemptCompleteReconciliation(a.prisma),
                attemptCompleteReconciliation(b.prisma)])).map(result => result.outcome)
              assert.equal(outcomes.filter(outcome => outcome === 'completed').length, 1, outcomes.join(','))
              assert.ok(outcomes.every(outcome => ['completed', 'deferred', 'already_completed'].includes(outcome)))
              assert.equal((await watcher.query('SELECT count(*)::int AS n FROM public.tenant_health_reconciliation_generations'))
                .rows[0].n, 1)
              const settled = await protocolDigest(watcher)
              assert.equal((await attemptCompleteReconciliation(b.prisma)).outcome, 'already_completed')
              assert.deepEqual(await protocolDigest(watcher), settled, 'the exact-receipt retry writes nothing')
            } finally {
              await a.close()
              await b.close()
              await close(watcher)
            }

            // INVISIBLE BEFORE COMMIT, TOGETHER AFTER: another client sees the old
            // authorities and no receipt while the body runs, then both at once.
            // The observer never throws into the attempt; what it saw is judged here.
            const visibility = await clone(matrix)
            const other = await connect(visibility, 'visibility observer')
            const fourth = runner(visibility, 'visibility runner')
            try {
              const before = await protocolDigest(other)
              const g1Before = await authorityOf(other, TENANT.G1)
              assert.equal(g1Before, null)
              let observations = 0
              let observationError: unknown
              let during: Record<string, string> | undefined
              let g1During: Authority | null | undefined
              const watched = withObserver(fourth.prisma, COMPLETE_RECONCILIATION_SQL.receipt, async () => {
                observations += 1
                try {
                  during = await protocolDigest(other)
                  g1During = await authorityOf(other, TENANT.G1)
                } catch (error) {
                  observationError = error
                }
              })
              assert.equal((await attemptCompleteReconciliation(watched)).outcome, 'completed')
              assert.deepEqual([observations, observationError], [1, undefined], 'observed once, without error')
              assert.deepEqual([during?.authorities, during?.invalidations, during?.receipts],
                [before.authorities, before.invalidations, before.receipts], 'nothing is visible before commit')
              assert.equal(g1During, null)
              const after = await protocolDigest(other)
              assert.notEqual(after.authorities, before.authorities)
              assert.notEqual(after.receipts, before.receipts)
              assert.equal((await authorityOf(other, TENANT.G1))?.live, true)
            } finally {
              await fourth.close()
              await close(other)
            }
          })

        // ------------------------------------------------------------------
        await t.test('refusals happen before any write or headroom charge; an overflow fails closed', async () => {
          const syncTrigger = COMPLETE_RECONCILIATION_TRIGGERS.find(pin => pin[0] === 'sync_states'
            && pin[1] === 'tenant_health_sync_state_update_invalidate')
          assert.ok(syncTrigger, 'the sync-state update invalidator is pinned')
          const cases: [string, (owner: pg.Client) => Promise<void>, CompleteReconciliationAttempt][] = [
            ['a foreign receipt', async owner => {
              await owner.query(`INSERT INTO public.tenant_health_reconciliation_generations (generation, protocol_fingerprint)
                VALUES ($1, $2)`, [HISTORICAL_RECONCILIATION_GENERATION, 'a'.repeat(64)])
            }, { outcome: 'refused', reason: 'FOREIGN_GENERATION', detail: [] }],
            ['this generation with another fingerprint', async owner => {
              await owner.query(`INSERT INTO public.tenant_health_reconciliation_generations (generation, protocol_fingerprint)
                VALUES ($1, $2)`, [COMPLETE_RECONCILIATION_GENERATION, 'b'.repeat(64)])
            }, { outcome: 'refused', reason: 'GENERATION_MISMATCH', detail: [] }],
            ['a history row with another checksum', async owner => {
              await owner.query(`UPDATE public._prisma_migrations SET checksum = $1 WHERE migration_name = $2`,
                ['0'.repeat(64), STOP.insertTrigger])
            }, { outcome: 'refused', reason: 'MIGRATIONS_UNVERIFIED', detail: [`unverified:${STOP.insertTrigger}`] }],
            ['a disabled invalidator', async owner => {
              await owner.query(`ALTER TABLE public.sync_states DISABLE TRIGGER ${owner.escapeIdentifier(syncTrigger[1])}`)
            }, { outcome: 'refused', reason: 'TRIGGERS_UNVERIFIED', detail: [] }],
            ['a changed function configuration', async owner => {
              await owner.query(`ALTER FUNCTION public.tenant_health_charge_headroom_unit(bigint, bigint)
                SET work_mem = '4MB'`)
            }, { outcome: 'refused', reason: 'FUNCTIONS_UNVERIFIED', detail: [] }],
            ['an append with no authority row at all', async owner => {
              await lateAppend(owner, randomUUID())
            }, { outcome: 'refused', reason: 'PENDING_WITHOUT_AUTHORITY', detail: [] }],
          ]
          const overflowCase: [string, (owner: pg.Client) => Promise<void>, CompleteReconciliationAttempt] =
            ['a revision at the bigint limit', async owner => {
              await owner.query(`UPDATE public.tenant_health_source_authorities SET source_revision = 9223372036854775807
                WHERE organization_id = $1 AND customer_tenant_id = $2`, [ORG, TENANT.A])
            }, { outcome: 'failed', code: '22003' }]
          for (const [label, tamper, expected] of [...cases, overflowCase]) {
            const database = await clone(matrix)
            const owner = await connect(database, `refusal owner ${label}`)
            const { prisma, close: closeRunner } = runner(database, `refusal runner ${label}`)
            try {
              await tamper(owner)
              const digest = await protocolDigest(owner)
              const result = await attemptCompleteReconciliation(prisma)
              // A catalog difference names objects in an order that is not part of
              // the contract, so for the trigger and function cases only the
              // reason is pinned; every other case is pinned exactly.
              if (expected.outcome === 'refused' && /UNVERIFIED$/.test(expected.reason) && expected.detail.length === 0) {
                assert.equal(result.outcome, 'refused', label)
                assert.equal(result.outcome === 'refused' ? result.reason : null, expected.reason, label)
              } else {
                assert.deepEqual(result, expected, label)
              }
              const after = await protocolDigest(owner)
              if (expected.outcome === 'failed') {
                // A real overflow inside the body: rolled back whole. The unit it drew
                // first is consumed (nextval is not transactional); no row moved.
                assert.deepEqual([after.authorities, after.invalidations, after.receipts],
                  [digest.authorities, digest.invalidations, digest.receipts], label)
              } else {
                assert.deepEqual(after, digest, `${label}: nothing written, no unit charged`)
              }
              assert.equal((await verifyCompleteReconciliation(prisma)).state === 'ready', false, label)
            } finally {
              await closeRunner()
              await close(owner)
            }
          }
        })

        // ------------------------------------------------------------------
        await t.test('1,001 current tenants: one transaction, the same statements, measured', async () => {
          const database = await clone(scale)
          const owner = await connect(database, 'scale owner')
          const { prisma, close: closeRunner } = runner(database, 'scale runner')
          try {
            assert.equal((await owner.query('SELECT count(*)::int AS n FROM public.customer_tenants')).rows[0].n, 1_001)
            const wal = async () => (await owner.query<{ lsn: string }>('SELECT pg_current_wal_lsn()::text AS lsn')).rows[0].lsn
            const startLsn = await wal()
            const started = process.hrtime.bigint()
            const result = await attemptCompleteReconciliation(prisma)
            const elapsedMs = Number((process.hrtime.bigint() - started) / 1_000_000n)
            const walBytes = (await owner.query<{ bytes: string }>('SELECT pg_wal_lsn_diff(pg_current_wal_lsn(), $1)::text AS bytes',
              [startLsn])).rows[0].bytes
            assert.deepEqual(result, { outcome: 'completed', generation: COMPLETE_RECONCILIATION_GENERATION,
              fingerprint: COMPLETE_RECONCILIATION_FINGERPRINT, counts: { rotated: 901n, inserted: 100n, retired: 37n,
                drained: 0n, preservedTombstones: 12n, preservedTombstoneAppends: 0n } })
            assert.equal((await verifyCompleteReconciliation(prisma)).state, 'ready')
            // Diagnostics only: this runner's lock-hold window on the CI service, not production's.
            t.diagnostic(`scale: elapsed_ms=${elapsedMs} wal_bytes=${walBytes} (CI service, superuser, idle)`)
          } finally {
            await closeRunner()
            await close(owner)
          }
        })

        for (const client of opened) await attempt('a scratch session did not close', () => close(client))
        for (const handle of pools) await attempt('a runner pool did not close', () => handle.close())
      } catch (error) {
        originalFailed = true
        failures.push(error)
        for (const client of opened) await attempt('a scratch session did not close', () => client.end())
        for (const handle of pools) await attempt('a runner pool did not close', () => handle.close())
      }
      for (const name of [...created.databases].reverse()) {
        await attempt(`scratch database ${name} was not dropped`,
          () => admin.query(`DROP DATABASE IF EXISTS ${id(name)} WITH (FORCE)`))
      }
      for (const name of [...created.roles].reverse()) {
        await attempt(`role ${name} was not dropped`, () => admin.query(`DROP ROLE IF EXISTS ${id(name)}`))
      }
      await attempt('a scratch database still exists', async () => assert.equal((await admin.query(
        'SELECT 1 FROM pg_catalog.pg_database WHERE starts_with(datname, $1)', [prefix])).rowCount, 0))
      await attempt('the service role set changed', async () => assert.deepEqual(await roleNames(), rolesBefore))
      await attempt('the registered history changed', async () => assert.equal(await registeredHistory(), historyBefore))
    } catch (error) {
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
      throw new AggregateError(failures, originalFailed
        ? `${failures.length} failure(s); the first is the original, any after it cleanup, postconditions or connection errors`
        : `${failures.length} cleanup, postcondition or connection failure(s); setup and body passed`)
    }
  })
