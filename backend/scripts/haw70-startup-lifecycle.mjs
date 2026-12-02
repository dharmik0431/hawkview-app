/**
 * ONE OWNERSHIP CONTRACT FOR STARTUP AND SHUTDOWN.
 *
 * WHY THIS EXISTS, at the strength it was observed. In run 46969192306 the
 * witness timed out waiting for `ready`, and the test reported that timeout
 * rather than any shutdown failure (MEASURED). So the parent's `finally` called
 * `stop()` and that shutdown returned normally (INFERRED from control flow): by
 * the old source, it closed only what was already assigned to its state
 * object, answered `drained: true` and restored the transport observer without
 * ever joining the startup it was racing. Whether `construct()` was still
 * suspended at that moment, at which stage and holding what, was NOT measured.
 * The defect does not depend on it: a shutdown that cannot know whether a
 * startup is in flight must not call itself drained, and a startup resuming
 * afterwards could acquire a JWKS server, a Nest application or a bound
 * listener with nobody left to close them. Run 46986892168 at 4c8a43e later
 * MEASURED this contract doing the opposite: identity-endpoint exceeded its
 * bound, the join could not complete, and shutdown refused to report a drain.
 *
 * THE TWO RULES THIS MODULE ENFORCES, and they are deliberately not symmetric:
 *
 *  1. OWN OR PREVENT, never orphan. A resource becomes owned ONLY through
 *     `adopt`. If shutdown has begun, `adopt` does not register the resource
 *     and does not quietly drop it either: the ACQUIRER closes it, on the spot,
 *     under its own bound, and the acquisition is recorded as late. There is no
 *     window in which a resource exists and no one is responsible for it.
 *
 *  2. JOIN, never race-and-forget. A bound that fires does not cancel the work
 *     underneath it -- nothing in JavaScript does. So every phase's underlying
 *     promise stays tracked after its bound fires, and shutdown AWAITS those
 *     promises before it closes anything. If they do not settle inside the join
 *     bound, the drain is NOT provable: the observer stays installed, the
 *     confinement is retained and the shutdown fails. A `Promise.race` here
 *     reports; it never releases.
 *
 * WHAT IS DELIBERATELY NOT SERIALIZED. Only startup and shutdown are mutually
 * exclusive. The command protocol stays concurrent, because a held transaction
 * must remain parked while the parent issues further commands -- serializing
 * the whole protocol would deadlock the overlap scenario this witness exists to
 * observe.
 *
 * WHAT MAY BE EMITTED. Fixed phase and resource names from the frozen
 * vocabularies below, integer indices and elapsed milliseconds. Nothing else:
 * an unknown name is refused rather than passed through, so no caller can route
 * a token, a connection string or a fixture row into a progress marker.
 */

/** The startup phases, in the order a correct startup performs them. */
export const HAW70_STARTUP_PHASES = Object.freeze([
  'identity-keys',
  'identity-endpoint',
  'released-imports',
  'seams',
  'module-construction',
  'nest-factory',
  'listen',
  'providers',
])

/** Everything that can be owned, and therefore has to be closed. */
export const HAW70_RESOURCE_KINDS = Object.freeze([
  'jwks-server',
  'nest-app',
  'http-listener',
])

/** Marker events. A consumer can switch on these exhaustively. */
export const HAW70_LIFECYCLE_EVENTS = Object.freeze([
  'phase-begin', 'phase-end', 'phase-fail',
  'resource-owned', 'resource-late', 'shutdown-begin', 'shutdown-end',
])

const PHASE_SET = new Set(HAW70_STARTUP_PHASES)
const RESOURCE_SET = new Set(HAW70_RESOURCE_KINDS)

/**
 * THE PARENT'S OWN BOUNDS, declared here because both sides read them and the
 * child's bounds are only meaningful relative to these. They are UNCHANGED from
 * the run that failed: the correction tightens the child, it does not inflate
 * the parent, because a longer parent timeout would hide the stall rather than
 * localise it.
 */
export const HAW70_PARENT_BOUNDS = Object.freeze({
  readyTimeoutMs: 120_000,
  defaultTimeoutMs: 120_000,
  shutdownTimeoutMs: 60_000,
  reap: Object.freeze({ termMs: 20_000, killMs: 40_000, giveUpMs: 60_000 }),
})

/**
 * Default bounds. These are TIGHTER than the parent's, deliberately: the parent
 * gives `ready` 120 s and `shutdown` 60 s, and the child must speak first or
 * the parent reports an anonymous timeout again. `startup` below is the whole-
 * startup bound and names whichever phase was running when it fired.
 *
 * `assertHaw70BoundsFitParent` holds these against the parent's own numbers so
 * the relationship is checked rather than remembered.
 */
export const HAW70_DEFAULT_BOUNDS = Object.freeze({
  startup: 100_000,
  phase: Object.freeze({
    'identity-keys': 30_000,
    'identity-endpoint': 10_000,
    'released-imports': 45_000,
    seams: 5_000,
    'module-construction': 30_000,
    'nest-factory': 45_000,
    listen: 15_000,
    providers: 15_000,
  }),
  // THESE SUM, THEY DO NOT MAX. The join runs first, then each owned resource
  // closes in turn, then the observer is restored, so the worst case is the
  // whole sequence -- and it has to fit inside the parent's 60 s shutdown
  // timeout with room for the protocol itself. `assertHaw70BoundsFitParent`
  // checks the arithmetic rather than leaving it to be remembered: the first
  // version of this table summed to 80 s and would have failed the driver at
  // load, which is how these numbers came to be measured instead of guessed.
  join: 12_000,
  close: Object.freeze({
    'http-listener': 8_000,
    'nest-app': 18_000,
    'jwks-server': 5_000,
    'observer-restore': 3_000,
    'late-acquisition': 5_000,
  }),
})

/** A startup that must not continue, because shutdown owns the process now. */
export class Haw70StartupAbandoned extends Error {
  constructor(message, detail = {}) {
    super(message)
    this.name = 'Haw70StartupAbandoned'
    this.detail = detail
  }
}

/** A single phase outran its own bound. Its work is still owned. */
export class Haw70PhaseTimeout extends Error {
  constructor(phase, boundMs) {
    super(`HAW70_PHASE_TIMEOUT: ${phase} exceeded ${boundMs} ms`)
    this.name = 'Haw70PhaseTimeout'
    this.phase = phase
    this.boundMs = boundMs
  }
}

/** The whole startup outran its bound. Names the phase that was running. */
export class Haw70StartupTimeout extends Error {
  constructor(phase, boundMs) {
    super(`HAW70_STARTUP_TIMEOUT: ${boundMs} ms elapsed during phase ${phase ?? 'none'}`)
    this.name = 'Haw70StartupTimeout'
    this.phase = phase ?? null
    this.boundMs = boundMs
  }
}

/**
 * The worst case the child can take to answer `shutdown`, from its own bounds.
 * The join runs first, then the owned resources close in reverse order, then
 * the observer is restored -- so the sum is the whole sequence, not a maximum.
 */
export function haw70ShutdownWorstCaseMs(bounds = HAW70_DEFAULT_BOUNDS) {
  const close = bounds.close ?? {}
  return (bounds.join ?? 0)
    + (close['late-acquisition'] ?? 0)
    + (close['http-listener'] ?? 0)
    + (close['nest-app'] ?? 0)
    + (close['jwks-server'] ?? 0)
    + (close['observer-restore'] ?? 0)
}

/**
 * Hold the child's bounds against the parent's. The child has to answer inside
 * the parent's own shutdown timeout, and it has to fail inside the parent's
 * ready timeout, or the parent reports the generic timeout this whole
 * correction exists to remove. Fails closed.
 */
export function assertHaw70BoundsFitParent({ readyTimeoutMs, shutdownTimeoutMs },
  bounds = HAW70_DEFAULT_BOUNDS) {
  const problems = []
  if (!(bounds.startup < readyTimeoutMs)) {
    problems.push(`the startup bound ${bounds.startup} must fire before the parent's ready timeout ${readyTimeoutMs}`)
  }
  const worst = haw70ShutdownWorstCaseMs(bounds)
  if (!(worst < shutdownTimeoutMs)) {
    problems.push(`the shutdown sequence can take ${worst} ms, which does not fit the parent's ${shutdownTimeoutMs} ms`)
  }
  for (const phase of HAW70_STARTUP_PHASES) {
    const bound = bounds.phase?.[phase]
    if (!Number.isInteger(bound) || bound <= 0) problems.push(`phase ${phase} has no bound`)
  }
  if (problems.length > 0) throw new Error(`HAW70_BOUNDS_UNFIT: ${problems.join('; ')}`)
  return { startupMs: bounds.startup, shutdownWorstCaseMs: worst }
}

/**
 * @param input.restore    the transport observer's own `restore`, called at
 *                         most once and ONLY when the drain is proved.
 * @param input.emit       marker sink. Receives frozen, fixed-vocabulary
 *                         objects; it must not be able to see a secret because
 *                         nothing here carries one.
 * @param input.bounds     see HAW70_DEFAULT_BOUNDS.
 * @param input.now        monotonic-enough clock, injected for the controls.
 */
export function createHaw70StartupLifecycle(input = {}) {
  const bounds = input.bounds ?? HAW70_DEFAULT_BOUNDS
  const now = input.now ?? (() => Date.now())
  const restore = input.restore ?? (() => false)
  const emit = typeof input.emit === 'function' ? input.emit : () => undefined

  /** Allocation order. Closed in reverse, so a listener goes before its app. */
  const owned = []
  /** Every phase promise still unsettled, by phase name. The join awaits these. */
  const inflight = new Set()
  /** Close attempts started by `adopt` itself, awaited by the join. */
  const lateCloses = []
  const lateAcquisitions = []
  const completed = []

  let closing = false
  let closed = false
  let closingPromise = null
  let closeFailure = null
  let abandonedReason = null
  let startupPromise = null
  let startupBegan = null
  let lastPhase = null
  let restoreCalls = 0
  let restoreObserved = null
  let shutdownOrder = []

  const marker = (event, body) => {
    if (!HAW70_LIFECYCLE_EVENTS.includes(event)) throw new Error(`unknown lifecycle event: ${event}`)
    emit(Object.freeze({ event, ...body }))
  }

  /**
   * Run `action` under `ms`, and report rather than throw. The action is NOT
   * cancelled when the bound fires -- it cannot be -- so the caller treats a
   * reported problem as "unproved", never as "finished".
   */
  const bounded = async (label, action, ms) => {
    let timer
    try {
      await Promise.race([
        Promise.resolve().then(action),
        new Promise((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error(`timeout after ${ms} ms`)), ms)
        }),
      ])
      return null
    } catch (error) {
      return `${label}: ${String(error?.message ?? error).slice(0, 180)}`
    } finally { clearTimeout(timer) }
  }

  /**
   * THE LATE-ACQUISITION PATH, shared by everything that can complete after
   * shutdown has begun. It does not drop the thing it refuses: the ACQUIRER
   * undoes it here, under its own bound, and the attempt is recorded so the
   * drain cannot be called proved while it is outstanding.
   *
   * It returns false when nothing is closing, so a caller can use it as a seal
   * immediately after an await: a false return means the acquisition is still
   * inside the startup and remains the registry's to close.
   */
  const undoIfClosing = (kind, undo) => {
    if (!RESOURCE_SET.has(kind)) throw new Error(`unknown resource kind: ${kind}`)
    if (typeof undo !== 'function') throw new Error(`a ${kind} needs an undo`)
    if (!(closing || closed)) return false
    const record = { kind, closed: false, problem: null }
    lateAcquisitions.push(record)
    marker('resource-late', { kind })
    lateCloses.push(
      bounded(`late ${kind} close`, () => undo(), bounds.close['late-acquisition'])
        .then((problem) => {
          record.problem = problem
          record.closed = problem === null
          return problem
        }),
    )
    throw new Haw70StartupAbandoned(
      `a ${kind} acquired after shutdown began was undone by its acquirer, not adopted`,
      { kind, late: true })
  }

  /**
   * THE ONE FUNNEL. Either the registry owns the resource, or this call closes
   * it and refuses. There is no third outcome and no path around it.
   */
  const adopt = (kind, resource, closer) => {
    if (!RESOURCE_SET.has(kind)) throw new Error(`unknown resource kind: ${kind}`)
    if (typeof closer !== 'function') throw new Error(`a ${kind} needs a closer`)
    undoIfClosing(kind, () => closer(resource))
    owned.push({ kind, resource, closer })
    marker('resource-owned', { kind, index: owned.length - 1 })
    return resource
  }

  /** Nothing new may be acquired once shutdown owns the process, or once a
   * bound has fired: a phase that outran its bound must not go on to take more. */
  const assertAcquirable = (phase) => {
    if (closing || closed) {
      throw new Haw70StartupAbandoned(`phase ${phase} refused: shutdown has begun`,
        { phase, reason: 'shutdown-begun' })
    }
    if (abandonedReason !== null) {
      throw new Haw70StartupAbandoned(`phase ${phase} refused: ${abandonedReason}`,
        { phase, reason: abandonedReason })
    }
  }

  const track = (name, promise) => {
    const entry = { phase: name, promise }
    inflight.add(entry)
    const forget = () => { inflight.delete(entry) }
    promise.then(forget, forget)
    return entry
  }

  const phase = async (name, action) => {
    if (!PHASE_SET.has(name)) throw new Error(`unknown startup phase: ${name}`)
    assertAcquirable(name)
    const index = HAW70_STARTUP_PHASES.indexOf(name)
    const began = now()
    lastPhase = { phase: name, index, state: 'running', elapsedMs: 0 }
    marker('phase-begin', { phase: name, index })
    const work = Promise.resolve().then(() => action({ adopt, undoIfClosing }))
    track(name, work)
    const boundMs = bounds.phase[name]
    let timer
    try {
      const value = await Promise.race([
        work,
        new Promise((_resolve, reject) => {
          timer = setTimeout(() => reject(new Haw70PhaseTimeout(name, boundMs)), boundMs)
        }),
      ])
      const elapsedMs = now() - began
      lastPhase = { phase: name, index, state: 'completed', elapsedMs }
      completed.push({ phase: name, elapsedMs })
      marker('phase-end', { phase: name, index, elapsedMs })
      return value
    } catch (error) {
      const elapsedMs = now() - began
      const exceeded = error instanceof Haw70PhaseTimeout
      // A FIRED BOUND ABANDONS THE STARTUP, not just this phase. The work under
      // it is still running and still tracked; what must not happen is the next
      // phase acquiring anything on top of it.
      if (exceeded && abandonedReason === null) abandonedReason = `phase-exceeded:${name}`
      lastPhase = { phase: name, index, state: exceeded ? 'exceeded' : 'failed', elapsedMs }
      marker('phase-fail', { phase: name, index, elapsedMs, state: lastPhase.state })
      throw error
    } finally { clearTimeout(timer) }
  }

  /**
   * The whole startup, once. The returned promise may reject on the startup
   * bound while the underlying work continues -- which is exactly why that work
   * is tracked and why shutdown joins it.
   */
  const startup = (action) => {
    if (startupPromise !== null) throw new Error('startup is one-shot')
    startupBegan = now()
    const work = Promise.resolve().then(action)
    startupPromise = work
    track('startup', work)
    /**
     * NO LATE READY. The tracked promise above is the real work, so the join
     * still waits for it -- but a startup that FINISHES while shutdown is
     * running must not be reported as ready. Its listener is about to be closed
     * or already has been, so answering `listening: true` would be false by the
     * time the parent read it. The refusal is separate from the tracking for
     * exactly that reason: the drain stays provable, the answer does not.
     */
    const answered = work.then((value) => {
      if (closing || closed) {
        throw new Haw70StartupAbandoned(
          'startup completed after shutdown began, so ready is not reported',
          { reason: 'late-ready' })
      }
      return value
    })
    let timer
    return Promise.race([
      answered,
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => {
          const running = lastPhase?.state === 'running' ? lastPhase.phase : (lastPhase?.phase ?? null)
          if (abandonedReason === null) abandonedReason = `startup-exceeded:${running ?? 'none'}`
          reject(new Haw70StartupTimeout(running, bounds.startup))
        }, bounds.startup)
      }),
    ]).finally(() => clearTimeout(timer))
  }

  /** Await every tracked promise, bounded. Reports what is still unresolved. */
  const joinInflight = async (ms) => {
    const pending = [...inflight]
    if (pending.length === 0) return { joined: true, pending: [] }
    let timer
    const settled = Promise.allSettled(pending.map((entry) => entry.promise))
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve('timeout'), ms)
    })
    try {
      const outcome = await Promise.race([settled.then(() => 'settled'), timeout])
      if (outcome === 'settled') return { joined: true, pending: [] }
      return { joined: false, pending: [...inflight].map((entry) => entry.phase) }
    } finally { clearTimeout(timer) }
  }

  const evidence = () => ({
    lastPhase: lastPhase === null ? null : { ...lastPhase },
    completed: completed.map((entry) => ({ ...entry })),
    phasesCompleted: completed.length,
    owned: owned.map((entry) => entry.kind),
    lateAcquisitions: lateAcquisitions.map((entry) => ({ kind: entry.kind, closed: entry.closed })),
    pending: [...inflight].map((entry) => entry.phase),
    startupElapsedMs: startupBegan === null ? null : now() - startupBegan,
    abandoned: abandonedReason,
    closing,
    closed,
    restoreCalls,
    restoreObserved,
    shutdownOrder: [...shutdownOrder],
  })

  /**
   * ONE-SHOT, IDEMPOTENT, AND HONEST.
   *
   * `beforeJoin` releases things that BLOCK the join -- a parked transaction is
   * the case that matters, because an unreleased hold keeps `app.close()` and
   * therefore the startup from ever finishing. It runs before the join for that
   * reason and its outcome is a problem like any other.
   */
  const shutdown = async ({ beforeJoin } = {}) => {
    if (closingPromise !== null) {
      await closingPromise
      if (closeFailure !== null) throw closeFailure
      return { shutdown: true, drained: true, repeated: true, observerRestored: restoreObserved === true }
    }
    if (closed) {
      if (closeFailure !== null) throw closeFailure
      return { shutdown: true, drained: true, repeated: true, observerRestored: restoreObserved === true }
    }
    // FROM HERE every acquisition is late, and `adopt` closes it itself.
    closing = true
    closed = true
    let finish
    closingPromise = new Promise((resolveClosing) => { finish = resolveClosing })
    closingPromise.catch(() => undefined)
    marker('shutdown-begin', {})
    const problems = []
    shutdownOrder = []

    if (typeof beforeJoin === 'function') {
      const problem = await bounded('before join', () => beforeJoin(), bounds.close['late-acquisition'])
      if (problem !== null) problems.push(problem)
      shutdownOrder.push('before-join')
    }

    // 1. JOIN. Not a race: the startup's own work is awaited here.
    const joined = await joinInflight(bounds.join)
    shutdownOrder.push('join')
    if (!joined.joined) {
      problems.push(`startup not joined: ${joined.pending.join(',') || 'unknown'} still unresolved`)
    }

    // 2. Anything `adopt` already started closing, before we judge the result.
    const lateProblems = await Promise.allSettled(lateCloses)
    shutdownOrder.push('late-closes')
    for (const settled of lateProblems) {
      if (settled.status === 'fulfilled' && settled.value !== null) problems.push(settled.value)
      if (settled.status === 'rejected') problems.push(`late close rejected: ${String(settled.reason).slice(0, 120)}`)
    }

    // 3. Owned resources, REVERSE allocation order, each once, each bounded.
    for (const entry of [...owned].reverse()) {
      const problem = await bounded(`${entry.kind} close`, () => entry.closer(entry.resource),
        bounds.close[entry.kind] ?? bounds.close['late-acquisition'])
      shutdownOrder.push(`close:${entry.kind}`)
      if (problem !== null) problems.push(problem)
    }

    // 4. A late acquisition whose own close failed is an unreleased resource.
    for (const late of lateAcquisitions) {
      if (!late.closed) problems.push(`a late ${late.kind} was not closed`)
    }

    // 5. THE OBSERVER IS RESTORED LAST, AND ONLY ON A PROVED DRAIN. Handing the
    //    transports back while a startup acquisition is still unresolved is
    //    exactly the failure this module was written for.
    if (problems.length === 0) {
      const problem = await bounded('observer restore', () => {
        restoreCalls += 1
        restoreObserved = restore()
        return restoreObserved
      }, bounds.close['observer-restore'])
      shutdownOrder.push('observer-restore')
      if (problem !== null) problems.push(problem)
    }

    finish()
    closingPromise = null
    marker('shutdown-end', { problems: problems.length })
    if (problems.length > 0) {
      closeFailure = new Error(`HAW70_SHUTDOWN_INCOMPLETE: ${problems.join('; ')}`)
      closeFailure.evidence = evidence()
      throw closeFailure
    }
    return {
      shutdown: true,
      drained: true,
      joinedStartup: true,
      observerRestored: restoreObserved === true,
      evidence: evidence(),
    }
  }

  return Object.freeze({
    phase, startup, shutdown, adopt, undoIfClosing, evidence,
    assertAcquirable,
    get abandoned() { return abandonedReason },
    get isClosing() { return closing },
  })
}
