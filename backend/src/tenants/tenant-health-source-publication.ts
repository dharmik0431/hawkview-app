/**
 * HAW-70 saved-health publication: the source-consistent admission, latest and
 * dedupe path for `tenant_health_snapshots`.
 *
 * WHAT WAS WRONG BEFORE. The history writer selected its previous evaluation
 * with `orderBy: { evaluatedAt: 'desc' }` and inserted with no source tag at
 * all. Both are holes the foundation deliberately left open rather than closed:
 *
 *  - `evaluated_at` is a derived assessment time, not a source version. Two
 *    concurrent evaluations of one tenant order by whichever clock value they
 *    happened to capture, and a `timestamptz(6)` column against a millisecond
 *    JavaScript `Date` cannot even break a tie faithfully. "Latest" was
 *    therefore not a fact about the sources.
 *  - `tenant_health_snapshots_source_tag_complete` is
 *    `num_nonnulls(...) IN (0, 3)`, so an untagged row is permitted. That is
 *    the form reserved for a scope with no authority. A writer that simply
 *    never tagged used the untrusted form for trusted work, which is why no
 *    amount of trigger coverage on the inputs could make history participate.
 *
 * WHAT THIS DOES. One observation sequence is allocated BEFORE the source reads
 * and the effective authority state is captured in the same statement. At write
 * time the authority row is locked, pending appends are folded, and the
 * captured version is compared against the folded one:
 *
 *  - equal, live, same incarnation and a strictly newer observation than the
 *    current pointer -> the snapshot is tagged and becomes the current pointer;
 *  - any other tagged outcome -> the snapshot is still written, tagged with the
 *    exact version it was computed from, and is NOT pointed at. It can never
 *    become current, because the exact-pointer foreign key requires the
 *    authority's own incarnation, revision and observation sequence to match.
 *  - no authority row -> written untagged, which is the untrusted form, and
 *    never pointed at;
 *  - a dead authority -> nothing is written. The tenant row is gone or going,
 *    so the history foreign key would refuse this anyway, and a tombstoned
 *    scope must not acquire new evidence.
 *
 * WHERE THE BOUNDARY IS. Only the authority protocol is raw SQL here: allocate
 * and capture, lock, fold, point. The history row itself is read and written
 * through the caller's own storage boundary, because the existing synthetic
 * witnesses for the history writer instrument exactly those two operations --
 * including how many are in flight at once -- and replacing them with opaque
 * SQL would delete those measurements rather than keep them.
 *
 * This module publishes. It does not serve: no reader returns health from the
 * authority pointer yet.
 */

/** A raw read boundary. Exactly the installed Prisma raw path, nothing wrapped. */
export type HealthPublicationQuery = {
  query<Row>(sql: string, params: readonly unknown[]): Promise<Row[]>
}

export type HealthSourceScope = { organizationId: string; customerTenantId: string }

export type SnapshotSourceTag = {
  incarnation: string
  sourceRevision: bigint
  observationSequence: bigint
}

/**
 * The publication transaction. `latestTagged` and `record` are the caller's own
 * history boundary and are used ONLY inside this transaction, while the
 * authority row is locked, so two concurrent evaluations of one tenant cannot
 * both compare against the same stale predecessor.
 */
export type HealthPublicationTx = HealthPublicationQuery & {
  /**
   * The newest TAGGED evaluation of this incarnation, ordered by
   * `observationSequence` descending -- never by any clock column -- and
   * excluding untagged rows. Null means there is no tagged predecessor.
   */
  latestTagged(incarnation: string): Promise<PreviousHealthEvaluation>
  /** Write this evaluation with exactly this tag, or untagged for null. */
  record(tag: SnapshotSourceTag | null): Promise<string>
}

export type HealthPublicationStore = HealthPublicationQuery & {
  transaction<Result>(work: (tx: HealthPublicationTx) => Promise<Result>): Promise<Result>
}

/**
 * The source version an evaluation was computed from. `incarnation` and
 * `sourceRevision` are null exactly when the scope has no authority row; a
 * non-live authority is reported with `live: false` and is never publishable.
 */
export type SourceObservation = {
  readonly observationSequence: bigint
  readonly incarnation: string | null
  readonly sourceRevision: bigint | null
  readonly live: boolean
}

export type PreviousHealthEvaluation = {
  overallStatus: string
  evaluatedAt: Date
  payload: unknown
  healthModelVersion: number
} | null

export type PublicationOutcome =
  | { status: 'published'; snapshotId: string; sourceRevision: bigint; observationSequence: bigint }
  | { status: 'recorded'; snapshotId: string; reason: RecordedReason }
  | { status: 'deduplicated'; reason: 'UNCHANGED_EVALUATION' }
  | { status: 'refused'; reason: 'SOURCE_NOT_LIVE' }

export type RecordedReason =
  /** The folded source revision moved between the source reads and the write. */
  | 'SOURCE_SUPERSEDED'
  /** The tenant was deleted and re-created under the same identifier. */
  | 'INCARNATION_REPLACED'
  /** A slower evaluation finished after a newer one was already published. */
  | 'OBSERVATION_NOT_NEWEST'
  /** No authority row for the scope: the untrusted, untagged form. */
  | 'SOURCE_UNAUTHORIZED'

/**
 * Allocate one observation per authorized scope and capture every effective
 * source version in ONE statement, before the tenant read.
 *
 * Scoped by organization rather than by tenant id on purpose: the tenant ids are
 * not known until the read this must precede. A fleet-sized request therefore
 * costs one statement, not one per tenant, which is the difference between
 * bounded and per-tenant publication cost. A tenant with no authority row is
 * simply absent from the result, which the writer treats as the untrusted form.
 */
const CAPTURE_SCOPE_OBSERVATIONS = `
  SELECT state.organization_id::text AS organization_id,
         state.customer_tenant_id::text AS customer_tenant_id,
         nextval('public.tenant_health_observation_sequence')::text AS observation_sequence,
         state.incarnation::text AS incarnation,
         state.source_revision::text AS source_revision,
         state.live AS live
    FROM public.tenant_health_source_authority_state AS state
   WHERE state.organization_id = ANY($1::uuid[])
`

/**
 * Lock the scope's authority and fold its pending appends, in ONE call.
 *
 * Both the authority table and the append log have ROW LEVEL SECURITY enabled
 * with no policies, so a caller subject to RLS sees neither. Issued as plain
 * statements by such a caller, the fold's DELETE would remove zero rows and
 * report success, and this function would then find its captured revision
 * unchanged and publish a pointer over sources it never accounted for. The
 * installed function carries `row_security = off`, which REJECTS RLS-dependent
 * access rather than bypassing it, so an RLS-subject publisher gets an error
 * and `found = false` can only mean the scope genuinely has no authority row.
 */
const BEGIN_PUBLICATION = `
  SELECT authority_found,
         authority_incarnation::text AS authority_incarnation,
         authority_source_revision::text AS authority_source_revision,
         authority_live,
         authority_observation_sequence::text AS authority_observation_sequence,
         folded_appends::text AS folded_appends
    FROM public.tenant_health_begin_publication($1::uuid, $2::uuid)
`

/** The pointer write, through the same guard and for the same reason. */
const PUBLISH_POINTER = `
  SELECT public.tenant_health_publish_pointer($1::uuid, $2::uuid, $3::uuid, $4::bigint)
    AS published
`

export function sourceObservationKey(scope: HealthSourceScope): string {
  return `${scope.organizationId}:${scope.customerTenantId}`
}

export async function captureSourceObservations(
  store: HealthPublicationQuery,
  organizationIds: readonly string[],
): Promise<Map<string, SourceObservation>> {
  const captured = new Map<string, SourceObservation>()
  if (organizationIds.length === 0) return captured
  const rows = await store.query<{
    organization_id: string
    customer_tenant_id: string
    observation_sequence: string
    incarnation: string
    source_revision: string
    live: boolean
  }>(CAPTURE_SCOPE_OBSERVATIONS, [organizationIds])
  for (const row of rows) {
    captured.set(sourceObservationKey({
      organizationId: row.organization_id,
      customerTenantId: row.customer_tenant_id,
    }), {
      observationSequence: BigInt(row.observation_sequence),
      incarnation: row.incarnation,
      sourceRevision: BigInt(row.source_revision),
      live: row.live === true,
    })
  }
  return captured
}

/**
 * Write one evaluation under the source-authority protocol.
 *
 * A null `observation` means no authority row was captured for the scope. It is
 * NOT a reason to allocate a second observation: the scope is untrusted, so the
 * row is written untagged and nothing is pointed at.
 *
 * `supersedes` is the caller's own dedupe decision over the latest TAGGED
 * evaluation of the current incarnation. Null is passed when there is no tagged
 * predecessor, and a caller that writes on null fails closed: an absent
 * comparison is not evidence that an evaluation is unchanged.
 */
export async function publishTenantHealthObservation(
  store: HealthPublicationStore,
  scope: HealthSourceScope,
  observation: SourceObservation | null,
  supersedes: (previous: PreviousHealthEvaluation) => boolean,
): Promise<PublicationOutcome> {
  const keys = [scope.organizationId, scope.customerTenantId] as const
  // Every column is prefixed because `RETURNS TABLE` declares each output as a
  // plpgsql variable: an output named `found` would shadow the status variable
  // the function used to depend on.
  type BegunRow = {
    authority_found: boolean
    authority_incarnation: string | null
    authority_source_revision: string | null
    authority_live: boolean
    authority_observation_sequence: string
    folded_appends: string
  }
  return store.transaction(async tx => {
    const begun = await tx.query<BegunRow>(BEGIN_PUBLICATION, keys)
    if (begun.length !== 1) throw new Error('TENANT_HEALTH_PUBLICATION_BEGIN_FAILED')
    const state = begun[0]

    if (state.authority_found !== true) {
      // No authority for this scope. Untagged is the form the foundation check
      // reserves for exactly this case, and it can never be pointed at.
      if (!supersedes(null)) return { status: 'deduplicated', reason: 'UNCHANGED_EVALUATION' }
      return { status: 'recorded', snapshotId: await tx.record(null), reason: 'SOURCE_UNAUTHORIZED' }
    }
    if (state.authority_live !== true) {
      // A tombstoned scope acquires no new evidence. The tenant row is gone or
      // going, so the history foreign key would refuse this anyway. Its pending
      // appends were discarded by the tombstone and are deliberately not folded.
      return { status: 'refused', reason: 'SOURCE_NOT_LIVE' }
    }
    if (state.authority_incarnation === null || state.authority_source_revision === null) {
      throw new Error('TENANT_HEALTH_AUTHORITY_FOLD_FAILED')
    }
    const incarnation = state.authority_incarnation
    const foldedRevision = BigInt(state.authority_source_revision)
    const currentObservation = BigInt(state.authority_observation_sequence)

    const previous = await tx.latestTagged(incarnation)
    if (!supersedes(previous)) return { status: 'deduplicated', reason: 'UNCHANGED_EVALUATION' }

    // The snapshot is ALWAYS tagged with the version it was actually computed
    // from, never with the version observed at write time. A superseded
    // evaluation that borrowed the newer revision would be a false claim that
    // the newer sources were read.
    const tag: SnapshotSourceTag | null =
      observation !== null && observation.incarnation !== null && observation.sourceRevision !== null
        ? {
            incarnation: observation.incarnation,
            sourceRevision: observation.sourceRevision,
            observationSequence: observation.observationSequence,
          }
        : null
    const snapshotId = await tx.record(tag)

    const reason = publicationRefusal(observation, incarnation, foldedRevision, currentObservation)
    if (reason !== null || tag === null) {
      return { status: 'recorded', snapshotId, reason: reason ?? 'SOURCE_UNAUTHORIZED' }
    }

    const published = await tx.query<{ published: boolean }>(
      PUBLISH_POINTER, [...keys, snapshotId, tag.observationSequence.toString()])
    if (published.length !== 1 || published[0].published !== true) {
      throw new Error('TENANT_HEALTH_POINTER_WRITE_REFUSED')
    }
    return {
      status: 'published',
      snapshotId,
      sourceRevision: foldedRevision,
      observationSequence: tag.observationSequence,
    }
  })
}

/**
 * Why this evaluation may not become the current pointer, or null when it may.
 * Every branch is a refusal to publish, never a correction of the tag.
 */
export function publicationRefusal(
  observation: SourceObservation | null,
  incarnation: string,
  foldedRevision: bigint,
  currentObservation: bigint,
): RecordedReason | null {
  if (observation === null) return 'SOURCE_UNAUTHORIZED'
  if (observation.incarnation === null || observation.sourceRevision === null) return 'SOURCE_UNAUTHORIZED'
  if (!observation.live) return 'SOURCE_UNAUTHORIZED'
  if (observation.incarnation !== incarnation) return 'INCARNATION_REPLACED'
  if (observation.sourceRevision !== foldedRevision) return 'SOURCE_SUPERSEDED'
  if (observation.observationSequence <= currentObservation) return 'OBSERVATION_NOT_NEWEST'
  return null
}
