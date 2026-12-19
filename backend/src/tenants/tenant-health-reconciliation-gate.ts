import {
  attemptCompleteReconciliation,
  checkSnapshotBarrier,
  sqlStateOf,
  verifyCompleteReconciliation,
  type CompleteReconciliationAttempt,
  type CompleteReconciliationVerification,
  type ReconciliationDatabase,
  type SnapshotBarrier,
} from './tenant-health-complete-reconciliation.js'

/**
 * Decides, before a source observation is captured, whether current reads may
 * be trusted. Until the complete reconciliation is verified, `ready()` answers
 * false and the caller captures nothing, so every scope publishes untagged
 * (SOURCE_UNAUTHORIZED), the answer c65467f already gives a scope it cannot
 * confirm. Because readiness is decided BEFORE capture, an observation taken
 * before or during the reconciliation can never be published as current: the
 * reconciliation rotates every current scope's incarnation, so a stale
 * observation reads as INCARNATION_REPLACED and its old pointer fails the
 * deferred exact-pointer key.
 *
 * `inactive` (the only mode the integration wires) answers true without
 * touching the database: exactly c65467f's behaviour. `enforcing` is
 * reviewed here and is not activated by this package.
 *
 * Bounds, all exploratory and none a measured production budget:
 *   - a verified `ready` is trusted for READY_TTL_MS, then re-verified;
 *   - an absent receipt starts ONE background burst of at most
 *     ATTEMPT_DELAYS_MS.length attempts; a burst never overlaps another, in
 *     this process;
 *   - every attempt is one ordinary transaction that either commits the whole
 *     repair with its receipt, or rolls back whole;
 *   - a refusal waits REFUSED_COOLDOWN_MS, any other failure, an unknown
 *     commit, or an exhausted deferral ERROR_COOLDOWN_MS, before the next
 *     verification;
 *   - an attempt's own answer is never trusted: success is followed by a
 *     verification, and only a verified `ready` opens the gate.
 * A lost reply (`unknown`) is resolved by the next verification reading the
 * receipt; a later attempt under the locks sees the exact receipt and returns
 * `already_completed` without rotating again. Nothing here asks for manual
 * action.
 *
 * A verified receipt is still not enough to open. The gate also requires the
 * snapshot barrier (see `checkSnapshotBarrier`) against the receipt's own
 * transaction id as this process first verified it, so a retry converges
 * instead of chasing a moving mark. `waiting` retries after BARRIER_RETRY_MS;
 * `unobservable` is an unmet prerequisite: the gate stays closed and names it.
 * The gate opens only on that sequence completing: a verified receipt, then a
 * passed barrier. A completed attempt alone never opens it.
 *
 * THE ADMISSION CONTRACT. A passed barrier is final only for SUPPORTED
 * WRITERS, sessions that never import a snapshot (see the runner's module
 * header): the barrier samples one backend at a time, so a session sampled
 * idle could import an older snapshot from a live exporter that then ends
 * before its own sample. Nothing in the database can rule that out, so
 * `enforcing` mode opens only when the deployment declares
 * `admission: SUPPORTED_WRITERS_ONLY`: every session able to write an
 * appending source, through the application or otherwise, never imports a
 * snapshot. Without that declaration the gate stays closed and names the
 * prerequisite (`admission_contract_unmet prerequisite=supported_writers_only`);
 * the reconciliation itself still runs. The declaration is a deployment
 * decision that must rest on evidence; this package evidences only the
 * application's own writers.
 */
export const RECONCILIATION_GATE_POLICY = Object.freeze({
  READY_TTL_MS: 60_000,
  REFUSED_COOLDOWN_MS: 60_000,
  ERROR_COOLDOWN_MS: 30_000,
  BARRIER_RETRY_MS: 1_000,
  /** Delay before each attempt of one burst; its length is the attempt bound. */
  ATTEMPT_DELAYS_MS: Object.freeze([0, 250, 1_000] as const),
})

export type ReconciliationGateMode = 'inactive' | 'enforcing'

/**
 * The deployment's declaration that every session able to write an appending
 * source is a supported writer: it never writes in a transaction whose
 * snapshot it imported. The database cannot observe this; `enforcing` mode
 * never opens without it.
 */
export const SUPPORTED_WRITERS_ONLY = 'supported-writers-only' as const
export type ReconciliationAdmission = typeof SUPPORTED_WRITERS_ONLY

export type ReconciliationGateLogger = {
  log(message: string): void
  warn(message: string): void
}

export type ReconciliationGateDependencies = {
  readonly mode: ReconciliationGateMode
  /** Required to open in `enforcing` mode; see SUPPORTED_WRITERS_ONLY. Ignored by `inactive`. */
  readonly admission?: ReconciliationAdmission
  readonly clock?: () => number
  readonly sleep?: (milliseconds: number) => Promise<void>
  readonly logger?: ReconciliationGateLogger
  readonly verify?: (database: ReconciliationDatabase) => Promise<CompleteReconciliationVerification>
  readonly attempt?: (database: ReconciliationDatabase) => Promise<CompleteReconciliationAttempt>
  readonly barrier?: (database: ReconciliationDatabase, mark: string) => Promise<SnapshotBarrier>
}

/** What the publication path consults. */
export type ReconciliationReadiness = {
  ready(): Promise<boolean>
}

/** The default for every construction that does not wire a gate: c65467f's behaviour. */
export const INACTIVE_RECONCILIATION_GATE: ReconciliationReadiness = Object.freeze({
  ready: async () => true,
})

const SILENT: ReconciliationGateLogger = { log: () => undefined, warn: () => undefined }

/** The database's SQLSTATE beneath any Prisma wrapper; never a message. */
function codeOf(error: unknown): string {
  return sqlStateOf(error) ?? 'none'
}

export class TenantHealthReconciliationGate implements ReconciliationReadiness {
  private readonly mode: ReconciliationGateMode
  /** The deployment declared every writer of an appending source a supported writer. */
  private readonly supportedWritersOnly: boolean
  private readonly clock: () => number
  private readonly sleep: (milliseconds: number) => Promise<void>
  private readonly logger: ReconciliationGateLogger
  private readonly verify: (database: ReconciliationDatabase) => Promise<CompleteReconciliationVerification>
  private readonly attempt: (database: ReconciliationDatabase) => Promise<CompleteReconciliationAttempt>
  private readonly barrier: (database: ReconciliationDatabase, mark: string) => Promise<SnapshotBarrier>
  /** The receipt's transaction id from this process's first verification; fixed once set. */
  private barrierMark: string | undefined
  /**
   * Monotone UNDER THE ADMISSION CONTRACT: once no supported writer holds a
   * snapshot from before the mark, none can take one again. Never set without
   * the declaration.
   */
  private barrierPassed = false
  private readyUntil = Number.NEGATIVE_INFINITY
  private cooldownUntil = Number.NEGATIVE_INFINITY
  private verifying: Promise<void> | undefined
  private burst: Promise<void> | undefined

  constructor(private readonly database: ReconciliationDatabase, dependencies: ReconciliationGateDependencies) {
    if (dependencies.mode !== 'inactive' && dependencies.mode !== 'enforcing') {
      throw new Error('TENANT_HEALTH_RECONCILIATION_GATE_MODE_INVALID')
    }
    if (dependencies.admission !== undefined && dependencies.admission !== SUPPORTED_WRITERS_ONLY) {
      throw new Error('TENANT_HEALTH_RECONCILIATION_GATE_ADMISSION_INVALID')
    }
    this.mode = dependencies.mode
    this.supportedWritersOnly = dependencies.admission === SUPPORTED_WRITERS_ONLY
    this.clock = dependencies.clock ?? (() => Date.now())
    this.sleep = dependencies.sleep
      ?? (milliseconds => new Promise(resolve => { setTimeout(resolve, milliseconds) }))
    this.logger = dependencies.logger ?? SILENT
    this.verify = dependencies.verify ?? verifyCompleteReconciliation
    this.attempt = dependencies.attempt ?? attemptCompleteReconciliation
    this.barrier = dependencies.barrier ?? checkSnapshotBarrier
  }

  /** Never throws. True only in `inactive` mode or inside a verified window. */
  async ready(): Promise<boolean> {
    if (this.mode === 'inactive') return true
    try {
      if (this.readyUntil > this.clock()) return true
      if (this.burst !== undefined || this.cooldownUntil > this.clock()) return false
      this.verifying ??= this.verifyOnce().finally(() => { this.verifying = undefined })
      await this.verifying
      return this.readyUntil > this.clock()
    } catch {
      return false
    }
  }

  /** Starts the first verification at boot in `enforcing` mode; never blocks or fails boot. */
  onApplicationBootstrap(): void {
    if (this.mode === 'enforcing') void this.ready()
  }

  /** Settles when no verification or burst is in flight (tests and shutdown). */
  async idle(): Promise<void> {
    while (this.verifying !== undefined || this.burst !== undefined) {
      await Promise.allSettled([this.verifying, this.burst])
    }
  }

  private open(): void {
    this.readyUntil = this.clock() + RECONCILIATION_GATE_POLICY.READY_TTL_MS
    this.cooldownUntil = Number.NEGATIVE_INFINITY
  }

  private close(milliseconds: number, message: string): void {
    this.readyUntil = Number.NEGATIVE_INFINITY
    this.cooldownUntil = this.clock() + milliseconds
    this.logger.warn(`tenant health reconciliation not ready: ${message}`)
  }

  private async verifyOnce(): Promise<void> {
    let verification: CompleteReconciliationVerification
    try {
      verification = await this.verify(this.database)
    } catch (error) {
      this.close(RECONCILIATION_GATE_POLICY.ERROR_COOLDOWN_MS, `verification_error code=${codeOf(error)}`)
      return
    }
    if (verification.state === 'ready') {
      await this.openThroughBarrier(verification.barrierMark)
      return
    }
    if (verification.state === 'refused') {
      this.close(RECONCILIATION_GATE_POLICY.REFUSED_COOLDOWN_MS,
        `refused reason=${verification.reason} detail=${verification.detail.join(',')}`)
      return
    }
    // Absent: start one bounded burst in the background. Readers stay closed
    // until a later verification reads the committed receipt.
    this.readyUntil = Number.NEGATIVE_INFINITY
    this.burst ??= this.runBurst().finally(() => { this.burst = undefined })
  }

  private async runBurst(): Promise<void> {
    const delays = RECONCILIATION_GATE_POLICY.ATTEMPT_DELAYS_MS
    for (let index = 0; index < delays.length; index += 1) {
      if (delays[index] > 0) await this.sleep(delays[index])
      let result: CompleteReconciliationAttempt
      try {
        result = await this.attempt(this.database)
      } catch (error) {
        // attemptCompleteReconciliation does not throw; an injected one might.
        result = { outcome: 'failed', code: codeOf(error) === 'none' ? null : codeOf(error) }
      }
      if (result.outcome === 'deferred') {
        this.logger.log(`tenant health reconciliation deferred attempt=${index + 1}/${delays.length}`)
        continue
      }
      if (result.outcome === 'completed' || result.outcome === 'already_completed') {
        this.logger.log(result.outcome === 'completed'
          ? `tenant health reconciliation completed rotated=${result.counts.rotated} inserted=${result.counts.inserted}`
            + ` retired=${result.counts.retired} drained=${result.counts.drained}`
            + ` preserved_tombstones=${result.counts.preservedTombstones}`
            + ` preserved_tombstone_appends=${result.counts.preservedTombstoneAppends}`
          : 'tenant health reconciliation already completed')
        // Not trust on the attempt's own answer: verify in a fresh snapshot.
        await this.verifyAfterAttempt()
        return
      }
      if (result.outcome === 'refused') {
        this.close(RECONCILIATION_GATE_POLICY.REFUSED_COOLDOWN_MS,
          `refused reason=${result.reason} detail=${result.detail.join(',')}`)
        return
      }
      // failed (rolled back) or unknown (commit outcome unknown): the next
      // verification after the cooldown reads whichever state committed.
      this.close(RECONCILIATION_GATE_POLICY.ERROR_COOLDOWN_MS, `${result.outcome} code=${result.code ?? 'none'}`)
      return
    }
    this.close(RECONCILIATION_GATE_POLICY.ERROR_COOLDOWN_MS, 'deferred_exhausted')
  }

  /**
   * Opens only under the declared admission contract, and once the snapshot
   * barrier has passed for this process's first mark.
   */
  private async openThroughBarrier(mark: string): Promise<void> {
    if (!this.supportedWritersOnly) {
      this.close(RECONCILIATION_GATE_POLICY.REFUSED_COOLDOWN_MS,
        'admission_contract_unmet prerequisite=supported_writers_only')
      return
    }
    if (this.barrierPassed) {
      this.open()
      return
    }
    this.barrierMark ??= mark
    let barrier: SnapshotBarrier
    try {
      barrier = await this.barrier(this.database, this.barrierMark)
    } catch (error) {
      this.close(RECONCILIATION_GATE_POLICY.ERROR_COOLDOWN_MS, `snapshot_barrier_error code=${codeOf(error)}`)
      return
    }
    if (barrier.state === 'passed') {
      this.barrierPassed = true
      this.open()
      return
    }
    if (barrier.state === 'waiting') {
      this.close(RECONCILIATION_GATE_POLICY.BARRIER_RETRY_MS,
        `snapshot_barrier_waiting older=${barrier.older} prepared=${barrier.prepared}`)
      return
    }
    this.close(RECONCILIATION_GATE_POLICY.REFUSED_COOLDOWN_MS,
      `snapshot_barrier_unobservable sessions=${barrier.sessions}`
      + ' prerequisite=server_version_16_or_pg_read_all_stats_or_membership_in_every_connected_role')
  }

  private async verifyAfterAttempt(): Promise<void> {
    try {
      const verification = await this.verify(this.database)
      if (verification.state === 'ready') {
        await this.openThroughBarrier(verification.barrierMark)
        return
      }
      this.close(verification.state === 'refused'
        ? RECONCILIATION_GATE_POLICY.REFUSED_COOLDOWN_MS
        : RECONCILIATION_GATE_POLICY.ERROR_COOLDOWN_MS,
      verification.state === 'refused'
        ? `post_attempt_refused reason=${verification.reason}`
        : 'post_attempt_absent')
    } catch (error) {
      this.close(RECONCILIATION_GATE_POLICY.ERROR_COOLDOWN_MS, `post_attempt_verification_error code=${codeOf(error)}`)
    }
  }
}
