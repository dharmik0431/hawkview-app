/**
 * A synthetic answer for the HAW-70 saved-health authority protocol, shared by
 * every existing synthetic witness of the history writer.
 *
 * It exists so those witnesses keep measuring what they were written to
 * measure. They instrument the history read and write -- including how many are
 * in flight at once -- and the publication protocol added three authority
 * statements and a transaction around them. Teaching each double its own
 * version of those statements would have produced four slightly different
 * answers, and a difference between them would read as a behaviour difference.
 *
 * This is a FAKE. It proves wiring, argument shape and outcome selection. It
 * proves nothing about locking, folding, concurrency or the exact-pointer
 * foreign key, all of which are only observable against real PostgreSQL in the
 * registered disposable job.
 */

export type SyntheticAuthority = {
  incarnation: string
  sourceRevision: bigint
  live: boolean
  currentObservationSequence: bigint
  /** The snapshot the authority currently points at, or null when unpointed. */
  currentSnapshotId: string | null
  /** Appends waiting to be folded; the fold adds these to `sourceRevision`. */
  pending: bigint
}

export type SyntheticScope = { organizationId: string; customerTenantId: string }

export type PointedSnapshot = {
  organizationId: string
  customerTenantId: string
  snapshotId: string
  observationSequence: bigint
}

export const SYNTHETIC_INCARNATION = '2f1a7c64-0d3b-4e55-9a21-7c0e5b84d6f3'

export function syntheticAuthority(overrides: Partial<SyntheticAuthority> = {}): SyntheticAuthority {
  return {
    incarnation: SYNTHETIC_INCARNATION,
    sourceRevision: 1n,
    live: true,
    currentObservationSequence: 0n,
    currentSnapshotId: null,
    pending: 0n,
    ...overrides,
  }
}

export type HealthPublicationDouble = {
  /**
   * The answer for one authority statement, or undefined when the statement is
   * not part of the publication protocol, so a host double can fall through to
   * its own behaviour instead of swallowing an unrelated query.
   */
  answer(sql: string, params: readonly unknown[]): Promise<unknown[] | undefined>
  /** Every pointer write, in order. */
  readonly pointed: PointedSnapshot[]
  /** Every scope whose pending appends were folded, in order. */
  readonly folded: SyntheticScope[]
  /** Observation sequences handed out by the capture statement, in order. */
  readonly allocated: bigint[]
  authorityFor(scope: SyntheticScope): SyntheticAuthority | null
}

export function createHealthPublicationDouble(options: {
  /** Null means the scope has no authority row: the untrusted, untagged form. */
  authority?: (scope: SyntheticScope) => SyntheticAuthority | null
  /** Scopes the capture statement reports, per organization. */
  scopesFor?: (organizationId: string) => readonly string[]
  /**
   * The first observation the capture statement hands out. A fixture that seeds
   * an already-pointed authority must start ABOVE that pointer's sequence, or
   * its own capture looks older than the pointer and the evaluation is refused
   * as not-newest rather than exercising the dedupe path under test.
   */
  firstObservation?: bigint
  /**
   * Appends that land AFTER the capture statement has run and before the fold.
   *
   * This is the deterministic injection point for the gap between the capture
   * and the final input read: a writer committing there makes the captured
   * version stale relative to the inputs that were read, which must surface as
   * a NOT-CURRENT response rather than as calculated health. Nothing else can
   * produce that ordering from outside a single `await`.
   */
  appendAfterCapture?: bigint
} = {}): HealthPublicationDouble {
  const authority = options.authority ?? (() => syntheticAuthority())
  const overrides = new Map<string, SyntheticAuthority | null>()
  const pointed: PointedSnapshot[] = []
  const folded: SyntheticScope[] = []
  const allocated: bigint[] = []
  let nextObservation = options.firstObservation ?? 1n

  const key = (scope: SyntheticScope) => `${scope.organizationId}:${scope.customerTenantId}`
  const read = (scope: SyntheticScope): SyntheticAuthority | null =>
    overrides.has(key(scope)) ? overrides.get(key(scope))! : authority(scope)

  const begunRow = (state: SyntheticAuthority | null, folded: bigint) => ({
    authority_found: state !== null,
    authority_incarnation: state?.incarnation ?? null,
    authority_source_revision: state === null ? null : state.sourceRevision.toString(),
    authority_live: state?.live ?? false,
    authority_observation_sequence:
      state === null ? '0' : state.currentObservationSequence.toString(),
    authority_snapshot_id: state?.currentSnapshotId ?? null,
    folded_appends: folded.toString(),
  })

  return {
    pointed,
    folded,
    allocated,
    authorityFor: read,
    answer: async (sql, params) => {
      if (sql.includes('tenant_health_source_authority_state')) {
        const organizationIds = (params[0] as readonly string[]) ?? []
        const rows: unknown[] = []
        for (const organizationId of organizationIds) {
          for (const customerTenantId of options.scopesFor?.(organizationId) ?? []) {
            const state = read({ organizationId, customerTenantId })
            if (state === null) continue
            const observation = nextObservation
            nextObservation += 1n
            allocated.push(observation)
            if ((options.appendAfterCapture ?? 0n) > 0n) {
              // Committed by someone else between this capture and the fold.
              // The capture's reported revision therefore excludes it while the
              // fold will consume it.
              overrides.set(key({ organizationId, customerTenantId }), {
                ...state, pending: state.pending + options.appendAfterCapture!,
              })
            }
            rows.push({
              organization_id: organizationId,
              customer_tenant_id: customerTenantId,
              observation_sequence: observation.toString(),
              incarnation: state.incarnation,
              // The capture statement reads the FOLDED view, so pending
              // appends are already included here. The fold at write time
              // produces the same value unless a source moved in between,
              // which is exactly the comparison the writer makes.
              source_revision: (state.sourceRevision + state.pending).toString(),
              live: state.live,
            })
          }
        }
        return rows
      }
      const scope = { organizationId: String(params[0]), customerTenantId: String(params[1]) }
      // Lock and fold, in one call, exactly as the installed function does. A
      // dead scope is reported and NOT folded, which is what keeps a tombstoned
      // authority's revision from advancing.
      if (sql.includes('tenant_health_begin_publication')) {
        const state = read(scope)
        if (state === null) return [begunRow(null, 0n)]
        if (!state.live) return [begunRow(state, 0n)]
        // Consuming at least one append CLEARS the pointer. Advancing the
        // revision while keeping a pointer that references the previous
        // revision is what violated the deferred exact-pointer foreign key and
        // rolled the whole publication back, so the double models the
        // correction rather than the defect.
        const consumed = state.pending
        const next: SyntheticAuthority = {
          ...state,
          sourceRevision: state.sourceRevision + consumed,
          pending: 0n,
          currentSnapshotId: consumed > 0n ? null : state.currentSnapshotId,
          currentObservationSequence: consumed > 0n ? 0n : state.currentObservationSequence,
        }
        overrides.set(key(scope), next)
        folded.push(scope)
        return [begunRow(next, consumed)]
      }
      if (sql.includes('tenant_health_publish_pointer')) {
        const state = read(scope)
        // The installed function RAISES when it writes no row, so the double
        // must not answer `true` for a scope it could not have written.
        if (state === null || !state.live) {
          throw new Error('TENANT_HEALTH_POINTER_WRITE_REFUSED')
        }
        pointed.push({
          ...scope,
          snapshotId: String(params[2]),
          observationSequence: BigInt(String(params[3])),
        })
        overrides.set(key(scope), {
          ...state,
          currentSnapshotId: String(params[2]),
          currentObservationSequence: BigInt(String(params[3])),
        })
        return [{ published: true }]
      }
      return undefined
    },
  }
}

/**
 * The observation a single-tenant caller would have captured for this scope,
 * without going through the capture statement. Mirrors the capture exactly:
 * a null authority yields null, which the writer treats as untrusted.
 */
export function syntheticObservation(
  state: SyntheticAuthority | null,
  observationSequence: bigint,
): {
  observationSequence: bigint
  incarnation: string | null
  sourceRevision: bigint | null
  live: boolean
} | null {
  if (state === null) return null
  return {
    observationSequence,
    incarnation: state.incarnation,
    sourceRevision: state.sourceRevision + state.pending,
    live: state.live,
  }
}
