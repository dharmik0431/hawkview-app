import assert from 'node:assert/strict'
import test from 'node:test'
import {
  COMPLETE_RECONCILIATION_FINGERPRINT,
  COMPLETE_RECONCILIATION_GENERATION,
  type CompleteReconciliationAttempt,
  type CompleteReconciliationVerification,
  type ReconciliationDatabase,
  type SnapshotBarrier,
} from './tenant-health-complete-reconciliation.js'
import {
  INACTIVE_RECONCILIATION_GATE,
  RECONCILIATION_GATE_POLICY,
  SUPPORTED_WRITERS_ONLY,
  TenantHealthReconciliationGate,
} from './tenant-health-reconciliation-gate.js'

/*
 * OFFLINE. The gate's database work is injected; nothing here opens a server.
 * The database object below refuses every use, so a path that reached it
 * without going through the injected functions would fail.
 */

const UNUSABLE: ReconciliationDatabase = {
  $transaction: async () => { throw new Error('the gate must reach the database only through its injected functions') },
}
/** Receipt transaction ids, as a verification reports them. */
const FIRST_MARK = '1000'
const LATER_MARK = '1042'
const ready = (barrierMark = FIRST_MARK): CompleteReconciliationVerification => ({ state: 'ready',
  generation: COMPLETE_RECONCILIATION_GENERATION, fingerprint: COMPLETE_RECONCILIATION_FINGERPRINT, barrierMark })
const ABSENT: CompleteReconciliationVerification = { state: 'absent' }
const COMPLETED: CompleteReconciliationAttempt = { outcome: 'completed', generation: COMPLETE_RECONCILIATION_GENERATION,
  fingerprint: COMPLETE_RECONCILIATION_FINGERPRINT, counts: { rotated: 1n, inserted: 1n, retired: 0n, drained: 0n,
    preservedTombstones: 0n, preservedTombstoneAppends: 0n } }
const DEFERRED: CompleteReconciliationAttempt = { outcome: 'deferred', reason: 'source_lock_unavailable' }
const PASSED: SnapshotBarrier = { state: 'passed' }

/**
 * Explicit synchronization: a call that has been ENTERED but does not answer
 * until the test releases it. `reached` settles when the gate makes the call.
 */
function latch<T>() {
  let enter: () => void = () => undefined
  let release: (value: T) => void = () => undefined
  let fail: (error: unknown) => void = () => undefined
  const reached = new Promise<void>(resolve => { enter = resolve })
  const answer = new Promise<T>((resolve, reject) => { release = resolve; fail = reject })
  return { reached, answer, enter: () => enter(), release: (value: T) => release(value), fail: (error: unknown) => fail(error) }
}

/** A gate whose burst is held at each step until the test releases it. */
function heldGate() {
  const held = {
    attempt: latch<CompleteReconciliationAttempt>(),
    reverify: latch<CompleteReconciliationVerification>(),
    barrier: latch<SnapshotBarrier>(),
  }
  const calls = { verify: 0, attempt: 0, barrier: [] as string[] }
  const messages: string[] = []
  const gate = new TenantHealthReconciliationGate(UNUSABLE, {
    mode: 'enforcing',
    admission: SUPPORTED_WRITERS_ONLY,
    clock: () => 0,
    sleep: async () => undefined,
    logger: { log: message => { messages.push(`log ${message}`) }, warn: message => { messages.push(`warn ${message}`) } },
    verify: async () => {
      calls.verify += 1
      if (calls.verify === 1) return ABSENT
      held.reverify.enter()
      return held.reverify.answer
    },
    attempt: async () => {
      calls.attempt += 1
      held.attempt.enter()
      return held.attempt.answer
    },
    barrier: async (_database, mark) => {
      calls.barrier.push(mark)
      held.barrier.enter()
      return held.barrier.answer
    },
  })
  const counts = () => [calls.verify, calls.attempt, calls.barrier.length]
  return { gate, held, calls, messages, counts }
}

/** A scripted harness: each injected function answers from its queue, the last answer repeating. */
function harness(script: {
  mode?: 'inactive' | 'enforcing'
  /** The deployment's declaration; null leaves it out. Declared by default. */
  admission?: typeof SUPPORTED_WRITERS_ONLY | null
  verify?: (CompleteReconciliationVerification | Error)[]
  attempt?: (CompleteReconciliationAttempt | Error)[]
  barrier?: (SnapshotBarrier | Error)[]
}) {
  let now = 1_000_000
  const calls = { verify: 0, attempt: 0, barrier: [] as string[], sleeps: [] as number[] }
  const messages: string[] = []
  const next = <T>(queue: (T | Error)[] | undefined, index: number, name: string): T => {
    if (queue === undefined || queue.length === 0) throw new Error(`unexpected ${name}`)
    const value = queue[Math.min(index, queue.length - 1)]
    if (value instanceof Error) throw value
    return value
  }
  const gate = new TenantHealthReconciliationGate(UNUSABLE, {
    mode: script.mode ?? 'enforcing',
    ...(script.admission === null ? {} : { admission: script.admission ?? SUPPORTED_WRITERS_ONLY }),
    clock: () => now,
    sleep: async milliseconds => { calls.sleeps.push(milliseconds) },
    logger: { log: message => { messages.push(`log ${message}`) }, warn: message => { messages.push(`warn ${message}`) } },
    verify: async database => {
      assert.equal(database, UNUSABLE)
      calls.verify += 1
      return next(script.verify, calls.verify - 1, 'verify')
    },
    attempt: async database => {
      assert.equal(database, UNUSABLE)
      calls.attempt += 1
      return next(script.attempt, calls.attempt - 1, 'attempt')
    },
    barrier: async (database, mark) => {
      assert.equal(database, UNUSABLE)
      calls.barrier.push(mark)
      return next(script.barrier, calls.barrier.length - 1, 'barrier')
    },
  })
  return { gate, calls, messages, advance: (milliseconds: number) => { now += milliseconds } }
}

test('inactive is exactly c65467f: always ready, never touches the database', async () => {
  const { gate, calls } = harness({ mode: 'inactive' })
  gate.onApplicationBootstrap()
  for (let index = 0; index < 3; index += 1) assert.equal(await gate.ready(), true)
  assert.deepEqual(calls, { verify: 0, attempt: 0, barrier: [], sleeps: [] })
  assert.equal(await INACTIVE_RECONCILIATION_GATE.ready(), true)
  assert.throws(() => new TenantHealthReconciliationGate(UNUSABLE, { mode: 'on' as never }),
    /TENANT_HEALTH_RECONCILIATION_GATE_MODE_INVALID/)
})

test('without the supported-writer declaration an enforcing gate never opens: closed, named, no barrier read', async () => {
  const UNMET = 'warn tenant health reconciliation not ready: admission_contract_unmet prerequisite=supported_writers_only'
  const { gate, calls, messages, advance } = harness({ admission: null, verify: [ready()], barrier: [PASSED] })
  assert.equal(await gate.ready(), false)
  assert.deepEqual(calls.barrier, [], 'already closed: no barrier is read')
  assert.ok(messages.includes(UNMET), messages.join('\n'))
  advance(RECONCILIATION_GATE_POLICY.REFUSED_COOLDOWN_MS - 1)
  assert.equal(await gate.ready(), false)
  assert.equal(calls.verify, 1, 'closed inside the cooldown without another read')
  advance(1)
  assert.equal(await gate.ready(), false, 'still closed after the cooldown: a retry cannot meet it')
  assert.deepEqual([calls.verify, calls.barrier.length], [2, 0])
  // The reconciliation itself still runs; only opening needs the declaration.
  const burst = harness({ admission: null, verify: [ABSENT, ready()], attempt: [COMPLETED], barrier: [PASSED] })
  assert.equal(await burst.gate.ready(), false)
  await burst.gate.idle()
  assert.deepEqual([burst.calls.attempt, burst.calls.barrier.length], [1, 0])
  assert.equal(await burst.gate.ready(), false)
  assert.ok(burst.messages.includes(UNMET), burst.messages.join('\n'))
  // Inactive ignores it; anything but the declaration itself is refused at construction.
  assert.equal(await harness({ mode: 'inactive', admission: null }).gate.ready(), true)
  assert.equal(SUPPORTED_WRITERS_ONLY, 'supported-writers-only')
  for (const admission of ['yes', true, 'SUPPORTED_WRITERS_ONLY', '']) {
    assert.throws(() => new TenantHealthReconciliationGate(UNUSABLE, { mode: 'enforcing', admission: admission as never }),
      /TENANT_HEALTH_RECONCILIATION_GATE_ADMISSION_INVALID/, String(admission))
  }
})

test('a verified receipt opens only after the snapshot barrier passes, then for the TTL only', async () => {
  const { gate, calls, advance } = harness({ verify: [ready()], barrier: [PASSED] })
  assert.equal(await gate.ready(), true)
  assert.deepEqual(calls.barrier, [FIRST_MARK])
  advance(RECONCILIATION_GATE_POLICY.READY_TTL_MS - 1)
  assert.equal(await gate.ready(), true)
  assert.equal(calls.verify, 1, 'trusted inside the TTL')
  advance(1)
  assert.equal(await gate.ready(), true)
  assert.equal(calls.verify, 2, 're-verified after the TTL')
  assert.deepEqual(calls.barrier, [FIRST_MARK], 'under the declared contract the barrier is monotone: passed once, never re-measured')
})

test('a writer from before the receipt holds the gate closed; retries keep the FIRST mark until it clears', async () => {
  const { gate, calls, messages, advance } = harness({
    verify: [ready(FIRST_MARK), ready(LATER_MARK)],
    barrier: [{ state: 'waiting', older: 1n, prepared: 0n }, { state: 'waiting', older: 0n, prepared: 1n }, PASSED],
  })
  assert.equal(await gate.ready(), false)
  assert.ok(messages.includes('warn tenant health reconciliation not ready: snapshot_barrier_waiting older=1 prepared=0'))
  advance(RECONCILIATION_GATE_POLICY.BARRIER_RETRY_MS - 1)
  assert.equal(await gate.ready(), false)
  assert.equal(calls.verify, 1, 'no re-verification inside the retry interval')
  advance(1)
  assert.equal(await gate.ready(), false)
  advance(RECONCILIATION_GATE_POLICY.BARRIER_RETRY_MS)
  assert.equal(await gate.ready(), true)
  assert.deepEqual(calls.barrier, [FIRST_MARK, FIRST_MARK, FIRST_MARK],
    'a later verification does not move the mark, so a busy fleet cannot starve the barrier')
  assert.equal(calls.attempt, 0)
})

test('an unobservable writer is an unmet prerequisite: closed, named, never treated as idle', async () => {
  const { gate, calls, messages, advance } = harness({ verify: [ready()], barrier: [{ state: 'unobservable',
    sessions: 2n }, PASSED] })
  assert.equal(await gate.ready(), false)
  assert.ok(messages.some(message => message.includes('snapshot_barrier_unobservable sessions=2')
    && message.includes('prerequisite=server_version_16_or_pg_read_all_stats_or_membership_in_every_connected_role')))
  advance(RECONCILIATION_GATE_POLICY.REFUSED_COOLDOWN_MS - 1)
  assert.equal(await gate.ready(), false)
  assert.equal(calls.barrier.length, 1)
  const failing = harness({ verify: [ready()], barrier: [Object.assign(new Error('x'), { code: '57014' })] })
  assert.equal(await failing.gate.ready(), false)
  assert.ok(failing.messages.includes('warn tenant health reconciliation not ready: snapshot_barrier_error code=57014'))
  // A wrapped raw failure reports the database's code, not Prisma's wrapper code.
  const wrapped = harness({ verify: [Object.assign(new Error('Raw query failed.'), { code: 'P2010',
    meta: { driverAdapterError: { cause: { kind: 'postgres', code: '57014', originalCode: '57014' } } } })] })
  assert.equal(await wrapped.gate.ready(), false)
  assert.ok(wrapped.messages.includes('warn tenant health reconciliation not ready: verification_error code=57014'),
    wrapped.messages.join('\n'))
})

test('an absent receipt starts one background burst; closed while HELD at the attempt, the re-verification and the barrier', async () => {
  const { gate, held, calls, messages, counts } = heldGate()
  assert.equal(await gate.ready(), false, 'absent: closed, and the burst has started')
  await held.attempt.reached
  for (let index = 0; index < 3; index += 1) {
    assert.equal(await gate.ready(), false, 'closed while the attempt is held')
  }
  assert.deepEqual(counts(), [1, 1, 0], 'a running burst answers closed without reading')

  held.attempt.release(COMPLETED)
  await held.reverify.reached
  assert.ok(messages.includes('log tenant health reconciliation completed rotated=1 inserted=1 retired=0 drained=0'
    + ' preserved_tombstones=0 preserved_tombstone_appends=0'), messages.join('\n'))
  assert.equal(await gate.ready(), false, 'a COMPLETED attempt does not open: held at the re-verification')
  assert.deepEqual(counts(), [2, 1, 0])

  held.reverify.release(ready())
  await held.barrier.reached
  assert.equal(await gate.ready(), false, 'a verified receipt does not open: held at the barrier')
  assert.deepEqual(counts(), [2, 1, 1])
  assert.deepEqual(calls.barrier, [FIRST_MARK])

  held.barrier.release(PASSED)
  await gate.idle()
  assert.equal(await gate.ready(), true, 'open only once the attempt, the verification and the barrier all confirmed')
  assert.deepEqual(counts(), [2, 1, 1], 'opened from the burst itself: no further read')
})

test('a burst whose final steps do not confirm success leaves the gate closed', async () => {
  const endings: [string, (held: ReturnType<typeof heldGate>['held']) => Promise<void>, string][] = [
    ['re-verification absent', async held => { held.attempt.release(COMPLETED); await held.reverify.reached
      held.reverify.release(ABSENT) }, 'post_attempt_absent'],
    ['re-verification refused', async held => { held.attempt.release(COMPLETED); await held.reverify.reached
      held.reverify.release({ state: 'refused', reason: 'COMPLETED_STATE_DIVERGED', detail: ['unauthorized'] }) },
    'post_attempt_refused reason=COMPLETED_STATE_DIVERGED'],
    ['re-verification error', async held => { held.attempt.release(COMPLETED); await held.reverify.reached
      held.reverify.fail(Object.assign(new Error('x'), { code: '57014' })) }, 'post_attempt_verification_error code=57014'],
    ['barrier waiting', async held => { held.attempt.release(COMPLETED); await held.reverify.reached
      held.reverify.release(ready()); await held.barrier.reached
      held.barrier.release({ state: 'waiting', older: 1n, prepared: 0n }) }, 'snapshot_barrier_waiting older=1 prepared=0'],
    ['barrier unobservable', async held => { held.attempt.release(COMPLETED); await held.reverify.reached
      held.reverify.release(ready()); await held.barrier.reached
      held.barrier.release({ state: 'unobservable', sessions: 1n }) }, 'snapshot_barrier_unobservable sessions=1'],
    ['barrier error', async held => { held.attempt.release(COMPLETED); await held.reverify.reached
      held.reverify.release(ready()); await held.barrier.reached
      held.barrier.fail(new Error('BARRIER_UNREADABLE')) }, 'snapshot_barrier_error code=none'],
    ['attempt unknown', async held => { held.attempt.release({ outcome: 'unknown', code: null }) }, 'unknown code=none'],
    ['attempt failed', async held => { held.attempt.release({ outcome: 'failed', code: '22003' }) }, 'failed code=22003'],
  ]
  for (const [label, end, message] of endings) {
    const { gate, held, messages, counts } = heldGate()
    assert.equal(await gate.ready(), false, label)
    await held.attempt.reached
    await end(held)
    await gate.idle()
    const before = counts()
    assert.equal(await gate.ready(), false, label)
    assert.deepEqual(counts(), before, `${label}: closed inside its cooldown without another read`)
    assert.ok(messages.some(line => line.startsWith('warn tenant health reconciliation not ready: ') && line.includes(message)),
      `${label}: ${messages.join(' | ')}`)
  }
})

test('with immediate answers the same burst still opens only through verification and the barrier', async () => {
  const { gate, calls, messages, advance } = harness({ verify: [ABSENT, ready()], attempt: [COMPLETED],
    barrier: [PASSED] })
  await gate.ready()
  await gate.idle()
  assert.deepEqual([calls.verify, calls.attempt, calls.barrier.length], [2, 1, 1])
  assert.ok(messages.includes('log tenant health reconciliation completed rotated=1 inserted=1 retired=0 drained=0'
    + ' preserved_tombstones=0 preserved_tombstone_appends=0'), messages.join('\n'))
  assert.equal(await gate.ready(), true)
  advance(1)
  assert.equal(await gate.ready(), true)
  assert.equal(calls.attempt, 1, 'one burst, one attempt')
})

test('contention: at most the policy\'s attempts with its delays, then a cooldown; nothing waits on a lock', async () => {
  const { gate, calls, advance } = harness({ verify: [ABSENT], attempt: [DEFERRED] })
  assert.equal(await gate.ready(), false)
  await gate.idle()
  assert.equal(calls.attempt, RECONCILIATION_GATE_POLICY.ATTEMPT_DELAYS_MS.length)
  assert.deepEqual(calls.sleeps, RECONCILIATION_GATE_POLICY.ATTEMPT_DELAYS_MS.filter(delay => delay > 0))
  advance(RECONCILIATION_GATE_POLICY.ERROR_COOLDOWN_MS - 1)
  assert.equal(await gate.ready(), false)
  assert.equal(calls.verify, 1)
  advance(1)
  assert.equal(await gate.ready(), false)
  assert.equal(calls.verify, 2, 'after the cooldown the next request verifies again')
  await gate.idle()
})

test('a lost reply is resolved by reading the receipt: no second attempt, so no second rotation', async () => {
  // The attempt's commit landed and its reply was lost: `unknown`.
  const { gate, calls, messages, advance } = harness({
    verify: [ABSENT, ready()],
    attempt: [{ outcome: 'unknown', code: '08006' }],
    barrier: [PASSED],
  })
  assert.equal(await gate.ready(), false)
  await gate.idle()
  assert.equal(calls.attempt, 1)
  assert.ok(messages.includes('warn tenant health reconciliation not ready: unknown code=08006'))
  advance(RECONCILIATION_GATE_POLICY.ERROR_COOLDOWN_MS - 1)
  assert.equal(await gate.ready(), false)
  assert.equal(calls.verify, 1, 'nothing is retried inside the cooldown')
  advance(1)
  // The next verification reads the committed receipt; the gate opens through
  // the barrier with no second attempt. (Had an attempt run, the locks would
  // have shown it the exact receipt: `already_completed`, proved offline in
  // the runner test and physically in the registered suite.)
  assert.equal(await gate.ready(), true)
  assert.equal(calls.attempt, 1)
})

test('refusals, failures and a success that does not verify all keep the gate closed', async () => {
  const refused = harness({ verify: [ABSENT], attempt: [{ outcome: 'refused', reason: 'FOREIGN_GENERATION', detail: [] }] })
  assert.equal(await refused.gate.ready(), false)
  await refused.gate.idle()
  refused.advance(RECONCILIATION_GATE_POLICY.REFUSED_COOLDOWN_MS - 1)
  assert.equal(await refused.gate.ready(), false)
  assert.equal(refused.calls.verify, 1)
  assert.ok(refused.messages.some(message => message.includes('refused reason=FOREIGN_GENERATION')))

  const unverified = harness({ verify: [ABSENT, ABSENT], attempt: [COMPLETED] })
  assert.equal(await unverified.gate.ready(), false)
  await unverified.gate.idle()
  assert.equal(await unverified.gate.ready(), false, 'an attempt\'s own answer is never trusted')
  assert.ok(unverified.messages.some(message => message.includes('post_attempt_absent')))

  const thrown = harness({ verify: [ABSENT], attempt: [Object.assign(new Error('boom'), { code: '53300' })] })
  assert.equal(await thrown.gate.ready(), false)
  await thrown.gate.idle()
  assert.ok(thrown.messages.some(message => message.includes('failed code=53300')))

  const verifyError = harness({ verify: [new Error('connection refused')] })
  assert.equal(await verifyError.gate.ready(), false, 'ready() never throws')
  assert.ok(verifyError.messages.includes('warn tenant health reconciliation not ready: verification_error code=none'))
})

test('concurrent requests share one verification and one burst; a running burst answers closed without reading', async () => {
  let release: () => void = () => undefined
  const held = new Promise<void>(resolve => { release = resolve })
  let verifications = 0
  let attempts = 0
  const gate = new TenantHealthReconciliationGate(UNUSABLE, {
    mode: 'enforcing',
    admission: SUPPORTED_WRITERS_ONLY,
    clock: () => 0,
    sleep: async () => undefined,
    verify: async () => { verifications += 1; return verifications === 1 ? ABSENT : ready() },
    attempt: async () => { attempts += 1; await held; return COMPLETED },
    barrier: async () => PASSED,
  })
  const answers = await Promise.all([gate.ready(), gate.ready(), gate.ready()])
  assert.deepEqual(answers, [false, false, false])
  assert.equal(await gate.ready(), false)
  assert.deepEqual([verifications, attempts], [1, 1], 'one verification, one burst, no read while it runs')
  release()
  await gate.idle()
  assert.equal(await gate.ready(), true)
})

test('enforcing mode starts verifying at bootstrap without blocking it', async () => {
  const { gate, calls } = harness({ verify: [ready()], barrier: [PASSED] })
  assert.equal(gate.onApplicationBootstrap(), undefined)
  await gate.idle()
  assert.equal(calls.verify, 1)
  assert.equal(await gate.ready(), true)
})
