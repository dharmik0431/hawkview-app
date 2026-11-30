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
   * The snapshot the authority CURRENTLY points at, returned only when every
   * component of the exact pointer matches. Any mismatch returns null, which
   * publishes rather than suppresses.
   *
   * This replaces "the newest tagged row of this incarnation", which let an
   * older row suppress the first valid observation of a NEWER revision and
   * leave the scope permanently unpointed.
   */
  pointed(pointer: SnapshotSourceTag & { snapshotId: string }): Promise<PreviousHealthEvaluation>
  /**
   * The newest evaluation of the same CLASS as `tag`: the same incarnation and
   * revision when tagged, or the newest untagged row when null.
   *
   * Used only to bound repeated identical NON-CURRENT evidence. It orders
   * untagged rows by their creation clock because untagged rows carry no
   * sequence -- acceptable because this decision never establishes currency,
   * only whether the same untrusted observation has already been recorded.
   */
  latestOfClass(tag: SnapshotSourceTag | null): Promise<PreviousHealthEvaluation>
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

/**
 * Whether the evaluation this outcome describes is the CURRENT health of the
 * scope. The serving boundary reads exactly this; it is the whole point of the
 * protocol reaching the response.
 *
 * `current` is true for a published pointer and for a deduplicated evaluation
 * whose predecessor IS the current pointer at the current revision -- in that
 * case the pointer already carries an equivalent evaluation, so suppressing the
 * write does not make the answer less current. It is false for every other
 * outcome, including a publication the process could not perform at all.
 */
export type TenantHealthCurrency =
  | { readonly current: true; readonly sourceRevision: bigint; readonly observationSequence: bigint }
  | { readonly current: false; readonly reason: HealthCurrencyReason }

export type HealthCurrencyReason = RecordedReason | 'SOURCE_NOT_LIVE' | 'PUBLICATION_UNAVAILABLE'

export type PublicationOutcome = {
  /** What the protocol decided about this evaluation's currency. */
  readonly currency: TenantHealthCurrency
  readonly action: 'published' | 'recorded' | 'deduplicated' | 'refused'
  readonly snapshotId: string | null
  /** Appends this publication consumed. Non-zero means the pointer was cleared. */
  readonly foldedAppends: bigint
}

export const UNAVAILABLE_PUBLICATION: PublicationOutcome = Object.freeze({
  currency: Object.freeze({ current: false as const, reason: 'PUBLICATION_UNAVAILABLE' as const }),
  action: 'refused' as const,
  snapshotId: null,
  foldedAppends: 0n,
})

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
         authority_snapshot_id::text AS authority_snapshot_id,
         folded_appends::text AS folded_appends
    FROM public.tenant_health_begin_publication($1::uuid, $2::uuid)
`

/** The pointer write, through the same guard and for the same reason. */
const PUBLISH_POINTER = `
  SELECT public.tenant_health_publish_pointer($1::uuid, $2::uuid, $3::uuid, $4::bigint)
    AS published
`

/**
 * One scope's observation and effective version, for the single-tenant paths.
 *
 * Deliberately NOT the organization-wide capture: those paths serve one tenant,
 * and scoping by organization would consume one sequence value per tenant in
 * the workspace on every verification or onboarding call.
 */
const CAPTURE_ONE_OBSERVATION = `
  SELECT nextval('public.tenant_health_observation_sequence')::text AS observation_sequence,
         state.incarnation::text AS incarnation,
         state.source_revision::text AS source_revision,
         state.live AS live
    FROM (SELECT 1) AS allocation
    LEFT JOIN public.tenant_health_source_authority_state AS state
      ON state.organization_id = $1::uuid
     AND state.customer_tenant_id = $2::uuid
`

export async function captureSourceObservation(
  store: HealthPublicationQuery,
  scope: HealthSourceScope,
): Promise<SourceObservation | null> {
  const rows = await store.query<{
    observation_sequence: string
    incarnation: string | null
    source_revision: string | null
    live: boolean | null
  }>(CAPTURE_ONE_OBSERVATION, [scope.organizationId, scope.customerTenantId])
  if (rows.length !== 1) throw new Error('TENANT_HEALTH_OBSERVATION_ALLOCATION_FAILED')
  const [row] = rows
  // A scope with no authority row yields NULLs from the outer join. That is the
  // untrusted form, not a failed allocation: the sequence was still consumed.
  if (row.incarnation === null || row.source_revision === null) return null
  return {
    observationSequence: BigInt(row.observation_sequence),
    incarnation: row.incarnation,
    sourceRevision: BigInt(row.source_revision),
    live: row.live === true,
  }
}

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
    authority_snapshot_id: string | null
    folded_appends: string
  }
  return store.transaction(async tx => {
    const begun = await tx.query<BegunRow>(BEGIN_PUBLICATION, keys)
    if (begun.length !== 1) throw new Error('TENANT_HEALTH_PUBLICATION_BEGIN_FAILED')
    const state = begun[0]
    const foldedAppends = BigInt(state.folded_appends)

    if (state.authority_found !== true) {
      // No authority for this scope. Untagged is the form the foundation check
      // reserves for exactly this case, and it can never be pointed at.
      //
      // It is bounded against the newest untagged row, so a persistent capture
      // or grant failure records the untrusted observation once per change
      // rather than once per poll. Bounding is not authorization: no source
      // version is borrowed and the evaluation is still never current.
      if (!supersedes(await tx.latestOfClass(null))) {
        return { currency: { current: false, reason: 'SOURCE_UNAUTHORIZED' },
          action: 'deduplicated', snapshotId: null, foldedAppends }
      }
      return { currency: { current: false, reason: 'SOURCE_UNAUTHORIZED' },
        action: 'recorded', snapshotId: await tx.record(null), foldedAppends }
    }
    if (state.authority_live !== true) {
      // A tombstoned scope acquires no new evidence. The tenant row is gone or
      // going, so the history foreign key would refuse this anyway, and its
      // pending appends were discarded by the tombstone rather than folded.
      return { currency: { current: false, reason: 'SOURCE_NOT_LIVE' },
        action: 'refused', snapshotId: null, foldedAppends }
    }
    if (state.authority_incarnation === null || state.authority_source_revision === null) {
      throw new Error('TENANT_HEALTH_AUTHORITY_FOLD_FAILED')
    }
    const incarnation = state.authority_incarnation
    const foldedRevision = BigInt(state.authority_source_revision)
    const currentObservation = BigInt(state.authority_observation_sequence)

    const tag: SnapshotSourceTag | null =
      observation !== null && observation.incarnation !== null && observation.sourceRevision !== null
        ? {
            incarnation: observation.incarnation,
            sourceRevision: observation.sourceRevision,
            observationSequence: observation.observationSequence,
          }
        : null
    const reason = publicationRefusal(observation, incarnation, foldedRevision, currentObservation)

    if (reason === null && tag !== null) {
      // PUBLISHABLE. The only safe predecessor is the snapshot the authority
      // CURRENTLY points at, at the CURRENT revision. With no such pointer --
      // because this fold consumed appends, because nothing has published yet,
      // or because the pointer does not match on every component -- there is no
      // predecessor and the evaluation is written. That is what stops dedupe
      // from suppressing the first valid observation of a new revision and
      // leaving the scope permanently unpointed.
      const pointer = state.authority_snapshot_id
      const previous = pointer === null ? null : await tx.pointed({
        snapshotId: pointer,
        incarnation,
        sourceRevision: foldedRevision,
        observationSequence: currentObservation,
      })
      if (previous !== null && !supersedes(previous)) {
        // The pointer already carries an equivalent evaluation at this exact
        // revision, so suppressing the write does not make the answer stale.
        return {
          currency: { current: true, sourceRevision: foldedRevision,
            observationSequence: currentObservation },
          action: 'deduplicated', snapshotId: pointer, foldedAppends,
        }
      }
      const snapshotId = await tx.record(tag)
      const published = await tx.query<{ published: boolean }>(
        PUBLISH_POINTER, [...keys, snapshotId, tag.observationSequence.toString()])
      if (published.length !== 1 || published[0].published !== true) {
        throw new Error('TENANT_HEALTH_POINTER_WRITE_REFUSED')
      }
      return {
        currency: { current: true, sourceRevision: foldedRevision,
          observationSequence: tag.observationSequence },
        action: 'published', snapshotId, foldedAppends,
      }
    }

    // NOT CURRENT. The evaluation is still real history, tagged with the version
    // it was actually COMPUTED FROM -- borrowing the newer revision would be a
    // false claim that the newer sources were read -- and it can never become
    // the pointer, because the exact-pointer foreign key requires the
    // authority's own incarnation, revision and sequence.
    //
    // Bounded against the newest row of the SAME class, so a persistent race or
    // a stuck capture records the non-current observation once per change rather
    // than once per poll.
    const currency = { current: false as const, reason: reason ?? 'SOURCE_UNAUTHORIZED' }
    if (!supersedes(await tx.latestOfClass(tag))) {
      return { currency, action: 'deduplicated', snapshotId: null, foldedAppends }
    }
    return { currency, action: 'recorded', snapshotId: await tx.record(tag), foldedAppends }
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
