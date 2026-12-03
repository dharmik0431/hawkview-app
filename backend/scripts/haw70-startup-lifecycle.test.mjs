import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import {
  assertHaw70BoundsFitParent, createHaw70StartupLifecycle, haw70ShutdownWorstCaseMs,
  Haw70PhaseTimeout, Haw70StartupAbandoned, Haw70StartupTimeout,
  HAW70_DEFAULT_BOUNDS, HAW70_PARENT_BOUNDS, HAW70_RESOURCE_KINDS, HAW70_STARTUP_PHASES,
} from './haw70-startup-lifecycle.mjs';
import {
  collectHaw70OutboundSummary, describeHaw70AuthResponse, describeHaw70ChildEvidence, describeHaw70Failure,
  finishHaw70Witness, Haw70ReleasedAppClient, haw70StopCleanup, ownHaw70ConsoleSession, readHaw70Marker,
  redactHaw70Text, releaseHaw70ConsoleSessions, settleHaw70Witness, HAW70_REDACTABLE, HAW70_TAIL_LIMIT,
  HAW70_TALLY_KINDS,
} from './haw70-released-app-client.mjs';

/**
 * EXECUTABLE CONTROLS FOR THE REAL STARTUP LIFECYCLE AND THE REAL PROTOCOL
 * CLIENT.
 *
 * These drive the production modules, not a replica of them: the lifecycle is
 * the same object the driver builds, and the client is the same class the
 * witness uses, given a fake child over real streams. Nothing is connected, no
 * application is booted, no database is touched and no provider is called.
 *
 * WHAT THEY ARE FOR. Run 46969192306 timed out on `ready` (measured); by
 * control-flow inference and the old source, the shutdown that followed
 * answered `drained: true` and restored the transport observer without joining
 * a startup that may still have been in flight (its state was not measured).
 * Every control below holds one half of that: an acquisition that lands after shutdown began is undone by
 * its acquirer, and a shutdown that cannot join the startup refuses to call the
 * drain proved.
 *
 * Each negative control asserts that the matching positive assertion can
 * actually fail, by feeding the same predicate a deliberately wrong
 * implementation of the same shape.
 */

/** Bounds small enough to run in milliseconds, same shape as the real ones. */
const fastBounds = (overrides = {}) => ({
  startup: 400,
  phase: Object.fromEntries(HAW70_STARTUP_PHASES.map((phase) => [phase, 200])),
  join: 120,
  close: {
    'http-listener': 100, 'nest-app': 100, 'jwks-server': 100,
    'observer-restore': 100, 'late-acquisition': 100,
  },
  ...overrides,
});

const latch = () => {
  let release;
  let fail;
  const promise = new Promise((resolve, reject) => { release = resolve; fail = reject; });
  return { promise, release, fail };
};

const settled = (promise) => promise.then(
  (value) => ({ state: 'fulfilled', value }),
  (error) => ({ state: 'rejected', error }),
);

/**
 * A harness around the REAL lifecycle: a restore spy, an ordered log of every
 * close and the restore, and a marker sink.
 */
function harness(overrides = {}) {
  const order = [];
  const markers = [];
  const closed = [];
  let restoreCalls = 0;
  const lifecycle = createHaw70StartupLifecycle({
    bounds: fastBounds(overrides.bounds),
    emit: (event) => markers.push(event),
    restore: () => { restoreCalls += 1; order.push('restore'); return true; },
    ...overrides.lifecycle,
  });
  const resource = (kind, behaviour = {}) => ({
    kind,
    closer: async () => {
      if (behaviour.hang) { await new Promise(() => {}); }
      if (behaviour.throws) throw new Error(`${kind} refused to close`);
      closed.push(kind);
      order.push(`close:${kind}`);
    },
  });
  /**
   * Wait until the lifecycle has actually emitted a given marker.
   *
   * THIS MATTERS FOR THE RACE CONTROLS. Calling `shutdown()` in the same
   * synchronous block as `startup()` does not produce an overlap at all: the
   * startup action has not run yet, so the first phase is refused before it
   * acquires anything and the drain is genuinely provable. Two controls below
   * were asserting against that, not against the overlap they meant to
   * exercise, until this synchronisation was added.
   */
  const waitFor = (predicate, label) => new Promise((resolve, reject) => {
    const deadline = Date.now() + 2_000;
    const tick = () => {
      if (markers.some(predicate)) { resolve(); return; }
      if (Date.now() > deadline) { reject(new Error(`no marker for ${label}`)); return; }
      setTimeout(tick, 2);
    };
    tick();
  });
  return {
    lifecycle, order, markers, closed, resource, waitFor,
    get restoreCalls() { return restoreCalls; },
  };
}

// ---------------------------------------------------------------------------
// THE ORDERING PREDICATE, used by the positive case and by its negative
// control. Declared once so the control cannot drift away from the assertion.
// ---------------------------------------------------------------------------
const restoreIsLast = (order) => {
  const at = order.indexOf('restore');
  if (at === -1) return false;
  return at === order.length - 1 && order.indexOf('join') !== -1 && order.indexOf('join') < at;
};

test('the happy path owns every resource, closes in reverse and restores once, last', async () => {
  const h = harness();
  const jwks = h.resource('jwks-server');
  const app = h.resource('nest-app');
  const result = await h.lifecycle.startup(async () => {
    await h.lifecycle.phase('identity-keys', async () => 'keys');
    await h.lifecycle.phase('identity-endpoint', async ({ adopt }) => {
      adopt('jwks-server', jwks, jwks.closer);
    });
    await h.lifecycle.phase('nest-factory', async ({ adopt }) => {
      adopt('nest-app', app, app.closer);
    });
    await h.lifecycle.phase('listen', async ({ undoIfClosing }) => {
      assert.equal(undoIfClosing('http-listener', () => assert.fail('nothing is closing')), false);
    });
    return 'ready';
  });
  assert.equal(result, 'ready');

  h.order.push('join');
  const drain = await h.lifecycle.shutdown();
  assert.equal(drain.drained, true);
  assert.equal(drain.joinedStartup, true);
  assert.equal(drain.observerRestored, true);
  // REVERSE ALLOCATION ORDER: the app was taken after the JWKS endpoint, so it
  // is released before it.
  assert.deepEqual(h.closed, ['nest-app', 'jwks-server']);
  assert.equal(h.restoreCalls, 1);
  assert.ok(restoreIsLast(h.order), `restore was not last: ${h.order.join(' ')}`);
  assert.deepEqual(drain.evidence.owned, ['jwks-server', 'nest-app']);
  assert.deepEqual(drain.evidence.lateAcquisitions, []);
});

test('NEGATIVE CONTROL: the ordering predicate rejects a restore that precedes the join', () => {
  // The same predicate the case above relies on, given the sequence a
  // restore-before-join implementation would produce.
  assert.equal(restoreIsLast(['restore', 'join', 'close:nest-app']), false);
  assert.equal(restoreIsLast(['join', 'close:nest-app']), false);
  assert.equal(restoreIsLast(['join', 'close:nest-app', 'restore']), true);
});

test('a startup still running cannot be called drained, and the observer is retained', async () => {
  const h = harness({ bounds: { phase: Object.fromEntries(
    HAW70_STARTUP_PHASES.map((phase) => [phase, 5_000])) } });
  const held = latch();
  const late = { closed: 0 };
  const startup = settled(h.lifecycle.startup(async () => {
    await h.lifecycle.phase('nest-factory', async ({ adopt }) => {
      await held.promise;
      // Resumes AFTER the shutdown below has already run.
      adopt('nest-app', {}, async () => { late.closed += 1; });
      return 'never reached';
    });
    return 'ready';
  }));

  // THE OVERLAP IS REAL: the phase is inside its await before shutdown begins.
  await h.waitFor((event) => event.event === 'phase-begin' && event.phase === 'nest-factory',
    'nest-factory beginning');
  const drain = await settled(h.lifecycle.shutdown());
  assert.equal(drain.state, 'rejected', 'a shutdown over a live startup must not succeed');
  assert.match(drain.error.message, /startup not joined/);
  assert.match(drain.error.message, /nest-factory/);
  // THE OBSERVER STAYS INSTALLED. This is the half that matters most: handing
  // the transports back while an acquisition is unresolved is what the old
  // source permitted. That run 46969192306 did so is inferred from that source
  // and its control flow; neither the restore nor the acquisition was measured.
  assert.equal(h.restoreCalls, 0);
  assert.equal(h.order.includes('restore'), false);

  held.release();
  const outcome = await startup;
  // NO LATE READY. The resumed startup is refused, and the resource it managed
  // to acquire was closed by the acquirer rather than orphaned.
  assert.equal(outcome.state, 'rejected');
  assert.ok(outcome.error instanceof Haw70StartupAbandoned, String(outcome.error));
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(late.closed, 1, 'the late acquisition was not closed by its acquirer');
  const evidence = h.lifecycle.evidence();
  assert.deepEqual(evidence.owned, [], 'a late resource must never enter the registry');
  assert.deepEqual(evidence.lateAcquisitions, [{ kind: 'nest-app', closed: true }]);
});

test('NEGATIVE CONTROL: a registry that adopts a late resource fails the same assertions', async () => {
  // An implementation that registers instead of undoing: the registry grows and
  // nothing is closed, which is exactly what the case above forbids.
  const owned = [];
  const wrong = { adopt: (kind) => { owned.push(kind); return true; } };
  wrong.adopt('nest-app');
  assert.notDeepEqual(owned, [], 'the control must show the wrong implementation registering');
  assert.throws(() => assert.deepEqual(owned, []));
});

test('a startup that settles inside the join bound is joined, then closed, then restored', async () => {
  const h = harness({ bounds: { phase: Object.fromEntries(
    HAW70_STARTUP_PHASES.map((phase) => [phase, 5_000])) } });
  const held = latch();
  const jwks = h.resource('jwks-server');
  const startup = settled(h.lifecycle.startup(async () => {
    await h.lifecycle.phase('identity-endpoint', async ({ adopt }) => {
      adopt('jwks-server', jwks, jwks.closer);
    });
    await h.lifecycle.phase('nest-factory', async () => { await held.promise; });
    return 'ready';
  }));
  // The JWKS endpoint must be OWNED before the shutdown starts, or this control
  // measures a refused first phase instead of a joined one.
  await h.waitFor((event) => event.event === 'resource-owned' && event.kind === 'jwks-server',
    'the jwks server being owned');
  // Release during the shutdown's join window.
  setTimeout(() => held.release(), 20);
  h.order.push('join');
  const drain = await h.lifecycle.shutdown();
  assert.equal(drain.drained, true);
  assert.equal(drain.joinedStartup, true);
  assert.deepEqual(h.closed, ['jwks-server']);
  assert.ok(restoreIsLast(h.order), h.order.join(' '));
  const outcome = await startup;
  // NO LATE READY. The startup finished its own work and the join saw it
  // settle, so the drain is provable -- but the answer is refused, because the
  // listener it would have reported was closed moments later.
  assert.equal(outcome.state, 'rejected');
  assert.ok(outcome.error instanceof Haw70StartupAbandoned, String(outcome.error));
  assert.equal(outcome.error.detail.reason, 'late-ready');
  assert.match(outcome.error.message, /ready is not reported/);
});

test('a phase that outruns its bound names itself, and no later phase may acquire', async () => {
  const h = harness({ bounds: { phase: { ...Object.fromEntries(
    HAW70_STARTUP_PHASES.map((phase) => [phase, 200])), 'nest-factory': 40 } } });
  const held = latch();
  const acquired = [];
  const outcome = await settled(h.lifecycle.startup(async () => {
    try {
      await h.lifecycle.phase('nest-factory', async () => { await held.promise; });
    } catch (error) {
      assert.ok(error instanceof Haw70PhaseTimeout, String(error));
      assert.equal(error.phase, 'nest-factory');
      // A LATER PHASE MUST REFUSE. The work under the fired bound is still
      // running; piling another acquisition on top of it is the leak.
      await assert.rejects(
        () => h.lifecycle.phase('listen', async ({ adopt }) => {
          adopt('nest-app', {}, async () => acquired.push('nest-app'));
        }),
        (refusal) => refusal instanceof Haw70StartupAbandoned
          && /phase-exceeded:nest-factory/.test(refusal.message));
      throw error;
    }
    return 'ready';
  }));
  assert.equal(outcome.state, 'rejected');
  assert.ok(outcome.error instanceof Haw70PhaseTimeout);
  assert.deepEqual(acquired, []);
  assert.equal(h.lifecycle.abandoned, 'phase-exceeded:nest-factory');
  const evidence = h.lifecycle.evidence();
  assert.equal(evidence.lastPhase.phase, 'nest-factory');
  assert.equal(evidence.lastPhase.state, 'exceeded');
  held.release();
});

test('the whole-startup bound names the phase that was running when it fired', async () => {
  const h = harness({ bounds: { startup: 60, phase: Object.fromEntries(
    HAW70_STARTUP_PHASES.map((phase) => [phase, 5_000])) } });
  const held = latch();
  const outcome = await settled(h.lifecycle.startup(async () => {
    await h.lifecycle.phase('released-imports', async () => { await held.promise; });
    return 'ready';
  }));
  assert.equal(outcome.state, 'rejected');
  assert.ok(outcome.error instanceof Haw70StartupTimeout, String(outcome.error));
  assert.equal(outcome.error.phase, 'released-imports');
  // THE WORK IS STILL TRACKED. A fired bound reports; it does not cancel.
  assert.deepEqual(h.lifecycle.evidence().pending.sort(), ['released-imports', 'startup']);
  const drain = await settled(h.lifecycle.shutdown());
  assert.equal(drain.state, 'rejected', 'the unresolved startup must block a proved drain');
  assert.match(drain.error.message, /startup not joined/);
  held.release();
});

test('an acquisition after a completed shutdown is closed on the spot and refused', async () => {
  const h = harness();
  await h.lifecycle.shutdown();
  assert.equal(h.restoreCalls, 1);
  let closedLate = 0;
  assert.throws(() => h.lifecycle.adopt('jwks-server', {}, async () => { closedLate += 1; }),
    (error) => error instanceof Haw70StartupAbandoned && error.detail.late === true);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(closedLate, 1);
  assert.deepEqual(h.lifecycle.evidence().owned, []);
  // AND THE OBSERVER IS NOT RESTORED AGAIN. Restore is once, by construction.
  assert.equal(h.restoreCalls, 1);
});

test('two concurrent shutdowns run the sequence once; the repeat says so', async () => {
  const h = harness();
  const app = h.resource('nest-app');
  await h.lifecycle.startup(async () => {
    await h.lifecycle.phase('nest-factory', async ({ adopt }) => {
      adopt('nest-app', app, app.closer);
    });
    return 'ready';
  });
  const [first, second] = await Promise.all([h.lifecycle.shutdown(), h.lifecycle.shutdown()]);
  assert.deepEqual(h.closed, ['nest-app'], 'the resource was closed more than once');
  assert.equal(h.restoreCalls, 1);
  assert.equal(first.drained, true);
  assert.equal(second.drained, true);
  assert.equal(first.repeated === true || second.repeated === true, true);
  const third = await h.lifecycle.shutdown();
  assert.equal(third.repeated, true);
  assert.deepEqual(h.closed, ['nest-app']);
});

test('a close that fails is preserved and re-thrown on every later call', async () => {
  const h = harness();
  const app = h.resource('nest-app', { throws: true });
  await h.lifecycle.startup(async () => {
    await h.lifecycle.phase('nest-factory', async ({ adopt }) => {
      adopt('nest-app', app, app.closer);
    });
    return 'ready';
  });
  const first = await settled(h.lifecycle.shutdown());
  assert.equal(first.state, 'rejected');
  assert.match(first.error.message, /nest-app close: nest-app refused to close/);
  assert.equal(h.restoreCalls, 0, 'a failed close must not release the confinement');
  for (const attempt of [1, 2]) {
    const again = await settled(h.lifecycle.shutdown());
    assert.equal(again.state, 'rejected', `attempt ${attempt} retried its way to success`);
    assert.equal(again.error, first.error, 'the FIRST failure must be the one reported');
  }
  assert.equal(h.restoreCalls, 0);
});

test('a close that hangs is bounded, and still refuses to claim a drain', async () => {
  const h = harness();
  const app = h.resource('nest-app', { hang: true });
  await h.lifecycle.startup(async () => {
    await h.lifecycle.phase('nest-factory', async ({ adopt }) => {
      adopt('nest-app', app, app.closer);
    });
    return 'ready';
  });
  const outcome = await settled(h.lifecycle.shutdown());
  assert.equal(outcome.state, 'rejected');
  assert.match(outcome.error.message, /nest-app close: timeout after 100 ms/);
  assert.equal(h.restoreCalls, 0);
});

test('a parked hold is released before the join, and still reported as a problem', async () => {
  const h = harness();
  let released = 0;
  const outcome = await settled(h.lifecycle.shutdown({
    beforeJoin: () => {
      released += 1;
      throw new Error('a held transaction was still parked at shutdown');
    },
  }));
  assert.equal(released, 1);
  assert.equal(outcome.state, 'rejected');
  assert.match(outcome.error.message, /still parked at shutdown/);
  assert.equal(h.restoreCalls, 0);
  // The release happened BEFORE the join, which is the only order in which a
  // parked transaction cannot block the drain it is holding up.
  const order = outcome.error.evidence.shutdownOrder;
  assert.equal(order.indexOf('before-join') < order.indexOf('join'), true, order.join(' '));
});

test('the vocabularies fail closed: unknown phases, kinds and missing closers are refused', () => {
  const h = harness();
  assert.rejects(() => h.lifecycle.phase('not-a-phase', async () => 1), /unknown startup phase/);
  assert.throws(() => h.lifecycle.adopt('not-a-kind', {}, async () => {}), /unknown resource kind/);
  assert.throws(() => h.lifecycle.adopt('nest-app', {}, 'not a function'), /needs a closer/);
  assert.throws(() => h.lifecycle.undoIfClosing('not-a-kind', async () => {}), /unknown resource kind/);
  for (const kind of HAW70_RESOURCE_KINDS) assert.equal(typeof kind, 'string');
});

test('startup is one-shot', async () => {
  const h = harness();
  await h.lifecycle.startup(async () => 'ready');
  assert.throws(() => h.lifecycle.startup(async () => 'again'), /startup is one-shot/);
});

test('the child bounds are held against the parent, and an inflated one is refused', () => {
  const fit = assertHaw70BoundsFitParent(HAW70_PARENT_BOUNDS);
  assert.equal(fit.startupMs, HAW70_DEFAULT_BOUNDS.startup);
  assert.ok(fit.startupMs < HAW70_PARENT_BOUNDS.readyTimeoutMs,
    'the child must fail before the parent reports an anonymous timeout');
  assert.ok(haw70ShutdownWorstCaseMs() < HAW70_PARENT_BOUNDS.shutdownTimeoutMs,
    'the child must answer inside the parent shutdown bound');
  // NEGATIVE CONTROL: the check can fail.
  assert.throws(() => assertHaw70BoundsFitParent(HAW70_PARENT_BOUNDS,
    { ...HAW70_DEFAULT_BOUNDS, startup: HAW70_PARENT_BOUNDS.readyTimeoutMs + 1 }),
  /must fire before the parent's ready timeout/);
  assert.throws(() => assertHaw70BoundsFitParent(HAW70_PARENT_BOUNDS,
    { ...HAW70_DEFAULT_BOUNDS, join: HAW70_PARENT_BOUNDS.shutdownTimeoutMs }),
  /does not fit the parent/);
  assert.throws(() => assertHaw70BoundsFitParent(HAW70_PARENT_BOUNDS,
    { ...HAW70_DEFAULT_BOUNDS, phase: {} }), /has no bound/);
  // The parent's own numbers are UNCHANGED from the run that failed. A longer
  // ready timeout would hide the stall instead of localising it.
  assert.equal(HAW70_PARENT_BOUNDS.readyTimeoutMs, 120_000);
  assert.equal(HAW70_PARENT_BOUNDS.shutdownTimeoutMs, 60_000);
});

// ===========================================================================
// THE PROTOCOL CLIENT, driven with a fake child over real streams.
// ===========================================================================

function fakeChild({ pid = 4242 } = {}) {
  const child = new EventEmitter();
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.signals = [];
  child.commands = [];
  child.kill = (signal) => { child.signals.push(signal); return true; };
  child.stdin.on('data', (chunk) => {
    for (const line of String(chunk).split('\n')) {
      if (line.trim().length === 0) continue;
      try { child.commands.push(JSON.parse(line)); } catch { child.commands.push({ raw: line }); }
    }
  });
  child.say = (message) => child.stdout.write(`${JSON.stringify(message)}\n`);
  child.sayRaw = (text) => child.stdout.write(`${text}\n`);
  child.complain = (text) => child.stderr.write(text);
  child.finish = (code, signal = null) => {
    child.exitCode = code;
    child.signalCode = signal;
    child.emit('close', code, signal);
  };
  return child;
}

const startClient = async (child, overrides = {}) => Haw70ReleasedAppClient.start({
  appRoot: '/tmp/haw70-fake-app-root',
  receiptPath: '/tmp/haw70-fake-app-root/receipt.json',
  schedulerSecret: 'haw70-control-secret-not-printed',
  driverPath: '/tmp/haw70-fake-driver.mjs',
  spawn: () => child,
  ...overrides,
});

const marker = (body) => ({ haw70: 'lifecycle', request: 1, ...body });

test('phase markers are recorded, and the newest one is the reported phase', async () => {
  const child = fakeChild();
  const client = await startClient(child);
  const answer = client.send('ready', {}, 2_000);
  await new Promise((resolve) => setTimeout(resolve, 10));
  child.say(marker({ event: 'phase-begin', phase: 'identity-keys', index: 0 }));
  child.say(marker({ event: 'phase-end', phase: 'identity-keys', index: 0, elapsedMs: 12 }));
  child.say(marker({ event: 'resource-owned', kind: 'jwks-server', index: 0 }));
  child.say(marker({ event: 'phase-begin', phase: 'nest-factory', index: 5 }));
  await new Promise((resolve) => setTimeout(resolve, 10));
  const evidence = client.evidence();
  assert.equal(evidence.counts.markers, 4);
  assert.equal(evidence.lastPhase.phase, 'nest-factory');
  assert.equal(evidence.lastPhase.event, 'phase-begin');
  assert.deepEqual(evidence.markers.map((entry) => entry.event),
    ['phase-begin', 'phase-end', 'resource-owned', 'phase-begin']);
  assert.equal(evidence.child.alive, true);
  assert.equal(evidence.child.pid, 4242);
  child.say({ id: 1, ok: true, result: { listening: true } });
  assert.deepEqual(await answer, { listening: true });
});

test('a marker-shaped line outside the vocabulary is refused, not trusted', () => {
  assert.equal(readHaw70Marker(marker({ event: 'phase-begin', phase: 'identity-keys' })).phase,
    'identity-keys');
  // Fail closed on every field.
  assert.equal(readHaw70Marker(marker({ event: 'invented-event' })), null);
  assert.equal(readHaw70Marker(marker({ event: 'phase-begin', phase: 'boot-the-thing' })), null);
  assert.equal(readHaw70Marker(marker({ event: 'resource-owned', kind: 'a-socket' })), null);
  assert.equal(readHaw70Marker(marker({ event: 'phase-end', phase: 'listen', elapsedMs: 'soon' })), null);
  assert.equal(readHaw70Marker(marker({ event: 'phase-end', phase: 'listen', state: 'nearly' })), null);
  assert.equal(readHaw70Marker({ haw70: 'something-else', event: 'phase-begin' }), null);
  assert.equal(readHaw70Marker('a string'), null);
  assert.equal(readHaw70Marker(null), null);
  // A REFUSED MARKER CARRIES NOTHING THROUGH. Only known keys survive.
  const accepted = readHaw70Marker(marker({
    event: 'phase-end', phase: 'listen', index: 6, elapsedMs: 9, smuggled: 'Bearer abc.def.ghi',
  }));
  assert.deepEqual(Object.keys(accepted).sort(), ['elapsedMs', 'event', 'index', 'phase', 'request']);
});

test('unparsable and unmatched child output is counted and retained, never dropped', async () => {
  const child = fakeChild();
  const client = await startClient(child);
  child.sayRaw('this is not json at all');
  child.sayRaw('{"half":');
  child.say({ id: 99, ok: true, result: 'for a command never sent' });
  child.say(marker({ event: 'phase-begin', phase: 'not-a-real-phase' }));
  await new Promise((resolve) => setTimeout(resolve, 10));
  const evidence = client.evidence();
  assert.equal(evidence.counts.unparsable, 2);
  assert.equal(evidence.counts.unmatched, 2, 'the refused marker must land in unmatched');
  assert.equal(evidence.counts.markers, 0);
  assert.ok(evidence.strayStdout.some((line) => line.includes('not json at all')));
  assert.equal(evidence.strayStdout.length, 4);
});

test('the ready timeout carries the phase, the liveness, the write and the tails', async () => {
  const child = fakeChild({ pid: 777 });
  const client = await startClient(child);
  child.complain('released application is importing something\n');
  child.sayRaw('a stray progress line the protocol did not expect');
  child.say(marker({ event: 'phase-begin', phase: 'nest-factory', index: 5 }));
  await new Promise((resolve) => setTimeout(resolve, 10));
  const outcome = await settled(client.send('ready', {}, 50));
  assert.equal(outcome.state, 'rejected');
  const error = outcome.error;
  assert.equal(error.name, 'Haw70ProtocolFailure');
  assert.match(error.message, /did not answer ready within 50 ms/);
  // EVERYTHING THE OLD TIMEOUT THREW AWAY.
  assert.match(error.message, /last phase marker: nest-factory\/phase-begin/);
  assert.match(error.message, /child: pid 777, alive true/);
  assert.match(error.message, /command writes: ready=buffered/);
  assert.match(error.message, /non-protocol stdout \(redacted\): a stray progress line/);
  assert.match(error.message, /stderr \(redacted tail\): released application is importing/);
  assert.equal(error.evidence.lastPhase.phase, 'nest-factory');
  assert.equal(error.evidence.child.alive, true);
  assert.equal(error.evidence.writes[0].outcome, 'buffered');
  assert.ok(error.evidence.sinceSpawnMs >= 0);
  // The command actually reached the child's stdin, which is a different fact
  // from the child having answered.
  assert.deepEqual(child.commands.map((command) => command.op), ['ready']);
});

test('redaction removes credentials, bounds the tail, and fails closed', () => {
  const jwt = 'eyJhbGciOiJSUzI1NiIsImtpZCI6ImhhdzcwLXdpdG5lc3MifQ'
    + '.eyJzdWIiOiJhLXV1aWQiLCJyb2xlIjoiYXV0aGVudGljYXRlZCJ9.c2lnbmF0dXJlLWJ5dGVz';
  const samples = [
    [jwt, 'redacted-jwt'],
    ['postgres://hawkview:s3cr3t@127.0.0.1:5432/hawkview_ci', 'redacted-url-with-authority'],
    ['DATABASE_URL=postgres://u:p@127.0.0.1:5432/db', 'redacted'],
    ['SCHEDULER_SHARED_SECRET=haw70-mixed-abcdef', 'redacted-environment-value'],
    ['authorization: Bearer abc.def.ghi', 'redacted-credential'],
    ['Bearer zzzzzzzzzzzzzzzzzzzz', 'redacted-credential'],
    ['token: haw70-mixed-9e1f', 'redacted-credential'],
    ['-----BEGIN PRIVATE KEY-----\nMIIabc\n-----END PRIVATE KEY-----', 'redacted-private-key'],
    [`deadbeef${'0123456789abcdef'.repeat(3)}`, 'redacted-opaque'],
  ];
  for (const [input, expected] of samples) {
    const out = redactHaw70Text(input);
    assert.match(out, new RegExp(expected), `not redacted: ${input.slice(0, 40)}`);
    for (const secret of ['s3cr3t', 'c2lnbmF0dXJlLWJ5dGVz', 'haw70-mixed-abcdef', 'abc.def.ghi', 'MIIabc']) {
      assert.equal(out.includes(secret), false, `${secret} survived redaction of ${input.slice(0, 30)}`);
    }
  }
  // BOUNDED, keeping the TAIL, and saying how much it dropped.
  // Ordinary prose, not one long alphanumeric run: a 5,000-character run of
  // `x` is correctly treated as opaque and replaced, which measures the opaque
  // rule rather than the bound.
  const long = `${'a line of ordinary diagnostic words\n'.repeat(400)}THE-END`;
  const bounded = redactHaw70Text(long);
  assert.ok(bounded.length < long.length);
  assert.ok(bounded.endsWith('THE-END'), bounded.slice(-40));
  assert.match(bounded, /^\[\d+ earlier characters omitted\]/);
  assert.equal(redactHaw70Text('short', HAW70_TAIL_LIMIT), 'short');
  // FAILS CLOSED rather than coercing something unexpected into output.
  assert.equal(redactHaw70Text(undefined), null);
  assert.equal(redactHaw70Text({ token: 'secret' }), null);
  assert.equal(redactHaw70Text(12_345), null);
});

test('NEGATIVE CONTROL: without the JWT rule the token survives, and the assertion catches it', () => {
  const jwt = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1dWlkIn0.c2lnbmF0dXJl';
  const weak = (text) => text.replace(/\bnothing-matches-this\b/g, '[redacted]');
  assert.ok(weak(jwt).includes('c2lnbmF0dXJl'), 'the control must show the token surviving');
  assert.throws(() => assert.equal(weak(jwt).includes('c2lnbmF0dXJl'), false));
  assert.equal(redactHaw70Text(jwt).includes('c2lnbmF0dXJl'), false);
});

test('a child that closes before answering reports its status, not a timeout', async () => {
  const child = fakeChild();
  const client = await startClient(child);
  const answer = settled(client.send('ready', {}, 5_000));
  child.complain('Cannot find module postgres://u:p@localhost/x\n');
  await new Promise((resolve) => setTimeout(resolve, 10));
  child.finish(1, null);
  const outcome = await answer;
  assert.equal(outcome.state, 'rejected');
  assert.match(outcome.error.message, /closed 1\/null/);
  assert.match(outcome.error.message, /Cannot find module \[redacted-url-with-authority\]/);
  assert.equal(outcome.error.message.includes('u:p@'), false);
  assert.equal(outcome.error.evidence.child.closed, true);
  assert.equal(outcome.error.evidence.child.alive, false);
});

test('a command to a dead child is refused outright, with evidence', async () => {
  const child = fakeChild();
  const client = await startClient(child);
  child.finish(70, null);
  await new Promise((resolve) => setTimeout(resolve, 10));
  const outcome = await settled(client.send('mintIdentity', {}, 5_000));
  assert.equal(outcome.state, 'rejected');
  assert.match(outcome.error.message, /already closed 70\/null/);
  assert.equal(outcome.error.evidence.child.closed, true);
  assert.deepEqual(child.commands, [], 'nothing may be written to a dead child');
});

// ===========================================================================
// THE PROTOCOL BOUNDARY: typed input, redacted error output, and one settlement
// per command. Every control drives the real client over a fake child; nothing
// here connects to anything.
// ===========================================================================

test('a null, primitive, array or malformed envelope is stray output and settles nothing', async () => {
  const child = fakeChild();
  const client = await startClient(child);
  let settledEarly = false;
  const pending = client.send('ready', {}, 5_000);
  pending.then(() => { settledEarly = true; }, () => { settledEarly = true; });
  // `null` is the line that used to crash the parent: reading `.id` off it
  // threw inside the line handler. `{"id":1,"ok":"yes"}` names the pending
  // command but is not an envelope, so it must not settle it either.
  const lines = ['null', '42', '"a string"', 'true', '[1,2]', '{}', '{"id":"1","ok":true}',
    '{"id":1}', '{"id":1,"ok":"yes"}', '{"id":0,"ok":true}', '{"id":1.5,"ok":true}'];
  for (const line of lines) child.sayRaw(line);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(settledEarly, false, 'no malformed line may settle the pending command');
  const evidence = client.evidence();
  assert.equal(evidence.counts.unmatched, lines.length);
  assert.equal(evidence.counts.responses, 0);
  assert.equal(evidence.child.alive, true);
  assert.ok(evidence.strayStdout.includes('null'), 'the line is kept as evidence, not lost');
  // And the protocol still works afterwards.
  child.say({ id: 1, ok: true, result: { listening: true } });
  assert.deepEqual(await pending, { listening: true });
  assert.equal(client.evidence().counts.responses, 1);
});

test('a refusal is redacted and bounded, including the secrets the client was given', async () => {
  const child = fakeChild();
  const schedulerSecret = 'haw70-control-secret-not-printed';
  const handed = 'opaque-handed-value-7Qx9mZ2rT4';
  const client = await startClient(child, { secrets: [handed] });
  const secrets = `postgres://hawkview:s3cr3t@10.0.0.5:5432/hawkview `
    + `SCHEDULER_SHARED_SECRET=${schedulerSecret} authorization: Bearer abc.def.ghi `
    + `echoed ${handed} and ${schedulerSecret}`;
  // Short: nothing is truncated, so only redaction can remove the values.
  const short = settled(client.send('mintIdentity', {}, 5_000));
  child.say({ id: 1, ok: false, error: `PrismaClientInitializationError: ${secrets}` });
  // Long, with the values at the END, so the kept tail still contains them
  // and the bound cannot be what hides them.
  const long = settled(client.send('graphActivity', {}, 5_000));
  child.say({ id: 2, ok: false, error: `${'unrelated context '.repeat(300)}${secrets}` });
  // A non-string error is named, never stringified from an object.
  const odd = settled(client.send('outboundAttempts', {}, 5_000));
  child.say({ id: 3, ok: false, error: { token: 'not-a-string-and-not-printed' } });
  for (const [outcome, op] of [[await short, 'mintIdentity'], [await long, 'graphActivity'],
    [await odd, 'outboundAttempts']]) {
    assert.equal(outcome.state, 'rejected');
    assert.equal(outcome.error.name, 'Haw70ProtocolFailure');
    assert.match(outcome.error.message, new RegExp(`the released application refused ${op}: `));
    const printed = `${outcome.error.message}\n${JSON.stringify(outcome.error.evidence)}`;
    for (const leaked of [schedulerSecret, handed, 's3cr3t', 'abc.def.ghi',
      'not-a-string-and-not-printed']) {
      assert.equal(printed.includes(leaked), false, `the ${op} refusal leaked ${leaked}`);
    }
    assert.ok(outcome.error.message.split('\n')[0].length < 480,
      `the ${op} refusal headline must be bounded`);
  }
  const shortMessage = (await short).error.message;
  assert.match(shortMessage, /PrismaClientInitializationError/, 'the diagnosis survives');
  assert.match(shortMessage, /\[redacted-known-secret\]/, 'the handed value is scrubbed by identity');
  assert.match((await long).error.message, /earlier characters omitted/);
  assert.match((await odd).error.message, /refused outboundAttempts: a non-string error/);
});

test('a write that throws settles its command at once, exactly once', async () => {
  const child = fakeChild();
  child.stdin.write = () => { throw new Error('EPIPE writing to postgres://u:p@h/db'); };
  const client = await startClient(child);
  const started = Date.now();
  const outcome = await settled(client.send('ready', {}, 5_000));
  assert.ok(Date.now() - started < 1_000, 'a failed write must not wait out its 5 s bound');
  assert.equal(outcome.state, 'rejected');
  assert.match(outcome.error.message, /the ready command could not be written/);
  assert.match(outcome.error.message, /command writes: ready=failed \([^)]*EPIPE/);
  assert.equal(outcome.error.evidence.writes[0].outcome, 'failed');
  assert.equal(outcome.error.evidence.writes[0].error.includes('u:p@'), false);
  // An answer arriving for the same id afterwards finds nothing to settle.
  child.say({ id: 1, ok: true, result: 'too late' });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(client.evidence().counts.responses, 0);
  assert.equal(client.evidence().counts.unmatched, 1);
});

test('an errored write callback settles its command once, whichever event wins the race', async () => {
  // Alone: the callback error settles the command promptly.
  const alone = fakeChild();
  alone.stdin.write = (chunk, callback) => {
    setImmediate(() => callback(new Error('write EPIPE')));
    return true;
  };
  const first = await startClient(alone);
  const started = Date.now();
  const failed = await settled(first.send('ready', {}, 5_000));
  assert.ok(Date.now() - started < 1_000, 'a failed write must not wait out its 5 s bound');
  assert.equal(failed.state, 'rejected');
  assert.match(failed.error.message, /could not be written/);
  assert.equal(failed.error.evidence.writes[0].outcome, 'failed');

  // The response wins: the command resolves, and the later write error is
  // recorded without settling anything a second time.
  const answered = fakeChild();
  answered.stdin.write = (chunk, callback) => {
    const command = JSON.parse(String(chunk));
    setImmediate(() => {
      answered.say({ id: command.id, ok: true, result: 'answered' });
      setTimeout(() => callback(new Error('late EPIPE')), 10);
    });
    return true;
  };
  const second = await startClient(answered);
  const won = await settled(second.send('ready', {}, 5_000));
  assert.deepEqual(won, { state: 'fulfilled', value: 'answered' });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(second.evidence().writes[0].outcome, 'failed', 'the write failure is still recorded');
  assert.equal(second.evidence().counts.responses, 1);

  // The close wins: the command is rejected for the close, not the write.
  const closing = fakeChild();
  closing.stdin.write = (chunk, callback) => {
    setImmediate(() => {
      closing.finish(70, null);
      setTimeout(() => callback(new Error('EPIPE after close')), 10);
    });
    return true;
  };
  const third = await startClient(closing);
  const closed = await settled(third.send('ready', {}, 5_000));
  assert.equal(closed.state, 'rejected');
  assert.match(closed.error.message, /closed 70\/null/);
  assert.doesNotMatch(closed.error.message, /could not be written/);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(third.evidence().writes[0].outcome, 'failed');
});

test('backpressure is not a failure: the command stays queued and is answered', async () => {
  const child = fakeChild();
  const deliver = child.stdin.write.bind(child.stdin);
  child.stdin.write = (chunk, callback) => { deliver(chunk, callback); return false; };
  child.stdin.on('data', () => setTimeout(
    () => child.say({ id: 1, ok: true, result: { listening: true } }), 15));
  const client = await startClient(child);
  const outcome = await settled(client.send('ready', {}, 5_000));
  assert.deepEqual(outcome, { state: 'fulfilled', value: { listening: true } });
  assert.equal(client.evidence().writes[0].outcome, 'backpressure');
  assert.equal(client.evidence().writes[0].error, null);
  assert.deepEqual(child.commands.map((command) => command.op), ['ready']);
});

test('the input stream error event is recorded, never thrown', async () => {
  const child = fakeChild();
  const client = await startClient(child);
  // With no listener, emitting 'error' on a stream throws -- in the parent,
  // before any evidence is printed.
  child.stdin.emit('error', new Error('write EPIPE to postgres://u:p@h/db'));
  const evidence = client.evidence();
  assert.match(evidence.stdinError, /EPIPE/);
  assert.equal(evidence.stdinError.includes('u:p@'), false);
  assert.equal(evidence.child.alive, true);
});

test('stop propagates a non-zero exit as a failure carrying evidence', async () => {
  const child = fakeChild();
  const client = await startClient(child);
  child.stdin.on('data', () => {
    setTimeout(() => {
      child.say({ id: 1, ok: true, result: { shutdown: true, drained: true } });
      child.complain('HAW70_SHUTDOWN_INCOMPLETE: nest close: timeout\n');
      child.finish(70, null);
    }, 5);
  });
  const outcome = await settled(client.stop());
  assert.equal(outcome.state, 'rejected');
  assert.match(outcome.error.message, /closed 70\/null rather than draining cleanly/);
  assert.match(outcome.error.message, /HAW70_SHUTDOWN_INCOMPLETE/);
});

test('stop returns the clean exit when the child drains', async () => {
  const child = fakeChild();
  const client = await startClient(child);
  child.stdin.on('data', () => {
    setTimeout(() => {
      child.say({ id: 1, ok: true, result: { shutdown: true, drained: true, observerRestored: true } });
      child.finish(0, null);
    }, 5);
  });
  const ended = await client.stop();
  assert.equal(ended.code, 0);
  assert.deepEqual(child.commands.map((command) => command.op), ['shutdown']);
});

test('the secret the client is given never reaches its evidence', async () => {
  const child = fakeChild();
  const secret = 'haw70-mixed-THIS-MUST-NOT-APPEAR';
  const client = await Haw70ReleasedAppClient.start({
    appRoot: '/tmp/haw70-fake-app-root',
    receiptPath: '/tmp/haw70-fake-app-root/receipt.json',
    schedulerSecret: secret,
    driverPath: '/tmp/haw70-fake-driver.mjs',
    spawn: () => child,
  });
  child.complain(`starting with SCHEDULER_SHARED_SECRET=${secret}\n`);
  child.sayRaw(`{"echoed":"${secret}"}`);
  await new Promise((resolve) => setTimeout(resolve, 10));
  const outcome = await settled(client.send('ready', {}, 40));
  const rendered = `${outcome.error.message}\n${JSON.stringify(outcome.error.evidence)}`;
  assert.equal(rendered.includes(secret), false, 'the scheduler secret reached the evidence');
  assert.match(rendered, /redacted-environment-value/);
});

// ===========================================================================
// FAILURE OWNERSHIP FOR THE WITNESS'S CLEANUP. The real settleHaw70Witness,
// driven with injected faults. Nothing here connects to anything.
// ===========================================================================

const cleanupFixture = (faults = {}) => {
  const ran = [];
  const make = (label) => ({ label, run: async () => {
    ran.push(label);
    await new Promise((resolve) => setImmediate(resolve));
    if (faults[label] !== undefined) throw faults[label];
  } });
  return { ran, cleanups: [make('released application stop'), make('fixture end')] };
};

test('cleanup ownership: nothing failed, so every cleanup runs and nothing is thrown', async () => {
  const { ran, cleanups } = cleanupFixture();
  assert.equal(await settleHaw70Witness({ primary: undefined, cleanups }), undefined);
  assert.deepEqual(ran, ['released application stop', 'fixture end']);
});

test('cleanup ownership: a primary failure alone is re-thrown as itself, after every cleanup ran', async () => {
  const { ran, cleanups } = cleanupFixture();
  const primary = new assert.AssertionError({ message: 'ready was refused', actual: 1, expected: 2 });
  const outcome = await settled(settleHaw70Witness({ primary: { error: primary }, cleanups }));
  assert.equal(outcome.state, 'rejected');
  assert.equal(outcome.error, primary, 'the primary itself, so its own report is the verdict');
  assert.deepEqual(ran, ['released application stop', 'fixture end']);
});

test('cleanup ownership: a cleanup failure alone is reported, and the later cleanup still ran', async () => {
  const stop = new Error('HAW70_SHUTDOWN_INCOMPLETE: startup not joined: identity-endpoint still unresolved');
  const { ran, cleanups } = cleanupFixture({ 'released application stop': stop });
  const outcome = await settled(settleHaw70Witness({ primary: undefined, cleanups }));
  assert.equal(outcome.state, 'rejected');
  assert.equal(outcome.error.name, 'Haw70WitnessFailure');
  assert.deepEqual(ran, ['released application stop', 'fixture end'], 'the fixture must still be ended');
  assert.deepEqual(outcome.error.failures.map((part) => [part.role, part.label]),
    [['cleanup', 'released application stop']]);
  assert.match(outcome.error.message, /^1 failure: /);
  assert.match(outcome.error.message, /cleanup released application stop: Error: HAW70_SHUTDOWN_INCOMPLETE/);
});

test('cleanup ownership: primary, child stop and fixture end all fail, and all three are reported', async () => {
  const handed = 'haw70-mixed-handed-secret-value-0001';
  const primary = new Error('released application did not answer ready: phase identity-endpoint');
  const stop = new Error(`refused shutdown; SCHEDULER_SHARED_SECRET=${handed}; the child echoed ${handed}`);
  const end = new Error(`Connection terminated: postgres://hawkview_ci:s3cr3t@127.0.0.1:5432/x ${'context '.repeat(400)}`);
  const { ran, cleanups } = cleanupFixture({ 'released application stop': stop, 'fixture end': end });
  const outcome = await settled(settleHaw70Witness({ primary: { error: primary }, cleanups, secrets: [handed] }));
  assert.equal(outcome.state, 'rejected');
  assert.deepEqual(ran, ['released application stop', 'fixture end'], 'every cleanup ran');
  const error = outcome.error;
  assert.equal(error.name, 'Haw70WitnessFailure');
  assert.deepEqual(error.failures.map((part) => [part.role, part.label]), [
    ['primary', 'scenario'], ['cleanup', 'released application stop'], ['cleanup', 'fixture end']]);
  const lines = error.message.split('\n');
  assert.match(lines[0], /^3 failures: the primary first/);
  assert.match(lines[1], /primary: Error: released application did not answer ready: phase identity-endpoint/,
    'the primary is reported FIRST, not replaced by the shutdown failure');
  assert.match(lines[2], /cleanup released application stop: /);
  assert.match(lines[3], /cleanup fixture end: /);
  for (const leaked of [handed, 's3cr3t']) {
    assert.equal(error.message.includes(leaked), false, `the report leaked ${leaked}`);
    assert.equal(JSON.stringify(error.failures).includes(leaked), false);
  }
  // REDACTED, NOT MERELY CUT OFF. The credential sits at the START of a long
  // message, inside the kept head, so its absence above is the redaction's
  // doing; the marker proves the pattern ran.
  assert.match(lines[3], /cleanup fixture end: Error: Connection terminated: \[redacted-url-with-authority\]/);
  // The bare echo matches no pattern, so only the identity scrub removes it.
  assert.match(lines[2], /the child echoed \[redacted-known-secret\]/, 'the handed secret is scrubbed by identity');
  assert.match(lines[3], /\[\d+ middle characters omitted\]/);
  assert.ok(lines[3].length < HAW70_TAIL_LIMIT + 200, 'every part is bounded');
  assert.equal('cause' in error || 'errors' in error, false, 'no raw error rides along to be printed');
});

test('cleanup ownership: a long primary keeps its headline AND its tail beside a cleanup failure', async () => {
  // The real client's own ready timeout, with a long stderr: the headline, the
  // last phase and the liveness lead the message and the stderr tail ends it.
  // A tail-only bound kept the stderr and dropped exactly what names the
  // failure, whenever any cleanup also failed.
  const child = fakeChild();
  const client = await startClient(child);
  const answer = settled(client.send('ready', {}, 40));
  await new Promise((resolve) => setTimeout(resolve, 5));
  child.say(marker({ event: 'phase-begin', phase: 'identity-endpoint', index: 4 }));
  child.complain(`${'nest is still listening for something. '.repeat(60)}LAST-STDERR-LINE\n`);
  const primary = (await answer).error;
  assert.equal(primary.name, 'Haw70ProtocolFailure');
  assert.ok(primary.message.length > HAW70_TAIL_LIMIT + 100, 'the primary must be long enough to be cut');
  const { cleanups } = cleanupFixture({ 'fixture end': new Error('Connection terminated') });
  const outcome = await settled(settleHaw70Witness({ primary: { error: primary }, cleanups }));
  assert.equal(outcome.error.name, 'Haw70WitnessFailure');
  const reported = outcome.error.failures[0];
  assert.deepEqual([reported.role, reported.label], ['primary', 'scenario']);
  assert.match(reported.text, /^Haw70ProtocolFailure: released application did not answer ready within 40 ms/,
    'the headline survives');
  assert.match(reported.text, /last phase marker: identity-endpoint\/phase-begin/, 'the phase survives');
  assert.match(reported.text, /child: pid 4242, alive true/, 'the liveness survives');
  assert.match(reported.text, /LAST-STDERR-LINE\s*$/, 'and so does the end of the stderr');
  assert.match(reported.text, /\[\d+ middle characters omitted\]/);
  assert.ok(reported.text.length < HAW70_TAIL_LIMIT + 200, 'still bounded');
  assert.match(outcome.error.message.split('\n')[1],
    /^ {2}primary: Haw70ProtocolFailure: released application did not answer ready/,
    'and the reported verdict leads with it');
});

test('stop cleanup: a refused drain still reports the close it observed, beside the primary', async () => {
  // COMPOSED: the real client, the real stop cleanup and the real settle, as
  // the witness wires them. The child answers shutdown and then closes 70.
  const child = fakeChild();
  const client = await startClient(child);
  child.stdin.on('data', () => {
    setTimeout(() => {
      child.say({ id: 1, ok: true, result: { shutdown: true, drained: false } });
      child.complain('HAW70_SHUTDOWN_INCOMPLETE: startup not joined: identity-endpoint\n');
      child.finish(70, null);
    }, 5);
  });
  const lines = [];
  const ended = [];
  const outcome = await settled(settleHaw70Witness({
    primary: { error: new Error('ready was refused at identity-endpoint') },
    cleanups: [haw70StopCleanup(client, (line) => lines.push(line)),
      { label: 'fixture end', run: () => { ended.push('fixture end'); } }],
  }));
  assert.deepEqual(lines, ['child close observed: exit 70/null'],
    'the observed close is reported even though the drain was not proved');
  assert.deepEqual(ended, ['fixture end'], 'the fixture is still ended');
  assert.equal(outcome.error.name, 'Haw70WitnessFailure');
  assert.deepEqual(outcome.error.failures.map((part) => [part.role, part.label]),
    [['primary', 'scenario'], ['cleanup', 'released application stop']]);
  assert.match(outcome.error.failures[1].text, /closed 70\/null rather than draining cleanly/);
});

test('stop cleanup: a clean drain reports the drain and then the close', async () => {
  const child = fakeChild();
  const client = await startClient(child);
  child.stdin.on('data', () => {
    setTimeout(() => {
      child.say({ id: 1, ok: true, result: { shutdown: true, drained: true, observerRestored: true } });
      child.finish(0, null);
    }, 5);
  });
  const lines = [];
  const cleanup = haw70StopCleanup(client, (line) => lines.push(line));
  assert.equal(cleanup.label, 'released application stop');
  assert.equal(await cleanup.run(), undefined);
  assert.deepEqual(lines, ['child drained: exit 0/null', 'child close observed: exit 0/null']);
});

test('stop cleanup: no close observed is said so, and a child never started is skipped', async () => {
  const refused = new Error('the released application never closed within its bound');
  const lines = [];
  const outcome = await settled(haw70StopCleanup({ exit: undefined, stop: async () => { throw refused; } },
    (line) => lines.push(line)).run());
  assert.equal(outcome.error, refused, 'the stop failure is the cleanup failure, unchanged');
  assert.deepEqual(lines, ['child close: not observed']);
  const none = [];
  assert.equal(await haw70StopCleanup(undefined, (line) => none.push(line)).run(), undefined);
  assert.deepEqual(none, [], 'nothing to stop, and nothing claimed about a close');
});

test('cleanup ownership refuses a cleanup it cannot run, before running any', async () => {
  const outcome = await settled(settleHaw70Witness({ cleanups: [{ label: 'no run' }] }));
  assert.equal(outcome.state, 'rejected');
  assert.equal(outcome.error.name, 'TypeError');
});

// ===========================================================================
// AUTH-RESPONSE EVIDENCE. The dd38 witness failed `signed aal1` with 401 where
// 403 was expected, and printed nothing about WHICH refusal answered. Each auth
// check now emits one bounded, redacted line. A refusal is matched on status
// AND exact message, so a 401 carrying the assurance text is not called the
// assurance refusal, and anything unmatched stays generic.
// ===========================================================================

// JSON-ORIGIN HOSTILE VALUES: what a reply or body can actually contain. An
// object whose own `toString` is not callable makes `String(value)` throw.
const hostile = () => JSON.parse('{"toString": 1, "valueOf": 2}');

test('auth evidence names every released refusal, on status and exact message', () => {
  const refusals = [
    [401, 'A bearer token is required.', 'missing-bearer'],
    [401, 'Invalid or expired identity token.', 'token-verification'],
    [401, 'A confirmed, non-anonymous Supabase session is required.', 'identity-claims'],
    [403, 'Multi-factor authentication verification is required.', 'assurance'],
    [401, 'A fresh console sign-in is required.', 'console-session'],
    [401, 'Your console session expired after inactivity. Sign in again.', 'console-session'],
    [403, 'This HawkView account is disabled.', 'account-disabled'],
    [403, 'Complete HawkView account setup before accessing tenants.', 'account-resolution'],
    [401, 'A scheduler bearer token is required.', 'scheduler-missing-bearer'],
    [401, 'Invalid scheduler bearer token.', 'scheduler-token'],
    [401, 'Invalid scheduler identity token.', 'scheduler-token'],
  ];
  for (const [status, message, refusal] of refusals) {
    const error = status === 401 ? 'Unauthorized' : 'Forbidden';
    assert.equal(describeHaw70AuthResponse('check', { status, body: { statusCode: status, message, error } }),
      `auth check: status ${status}, refusal ${refusal} (exact message); message "${message}"; `
        + `error "${error}"; statusCode "${status}"`);
  }
  // THE ACTUAL MISSING-ACCOUNT 403 the witness provokes, as tenants.service.ts
  // throws it at 8acedbf: a Nest ForbiddenException body.
  assert.equal(describeHaw70AuthResponse('signed aal2, no account', { status: 403, body: {
    message: 'Complete HawkView account setup before accessing tenants.', error: 'Forbidden', statusCode: 403 } }),
  'auth signed aal2, no account: status 403, refusal account-resolution (exact message); '
    + 'message "Complete HawkView account setup before accessing tenants."; error "Forbidden"; statusCode "403"');
  // The exact failure dd38 recorded: 401 from the verifier, not the 403 refusal.
  assert.match(describeHaw70AuthResponse('signed aal1', { status: 401,
    body: { message: 'Invalid or expired identity token.' } }),
  /^auth signed aal1: status 401, refusal token-verification \(exact message\); /);
  // STATUS AND MESSAGE BOTH DECIDE, and near misses stay generic.
  assert.match(describeHaw70AuthResponse('x', { status: 401,
    body: { message: 'Multi-factor authentication verification is required.' } }), /status 401, unrecognized 401;/);
  assert.match(describeHaw70AuthResponse('x', { status: 403,
    body: { message: 'Invalid or expired identity token.' } }), /status 403, unrecognized 403;/);
  assert.match(describeHaw70AuthResponse('x', { status: 403,
    body: { message: 'Complete HawkView account setup before onboarding tenants.' } }), /unrecognized 403;/);
  assert.match(describeHaw70AuthResponse('x', { status: 403,
    body: { message: 'Multi-factor authentication verification is required. ' } }), /unrecognized 403;/);
  assert.equal(describeHaw70AuthResponse('x', { status: 500, body: { message: 'boom' } }),
    'auth x: status 500, unrecognized status; message "boom"');
  assert.equal(describeHaw70AuthResponse('x', { status: 401 }), 'auth x: status 401, unrecognized 401; no body');
  assert.equal(describeHaw70AuthResponse('x', { status: 403, body: {} }),
    'auth x: status 403, unrecognized 403; no error fields');
  assert.equal(describeHaw70AuthResponse('x', {}), 'auth x: status none, unrecognized status; no body');
  assert.equal(describeHaw70AuthResponse('x', undefined), 'auth x: status none, unrecognized status; no body');
  // The released console-session refusal keeps its machine code.
  assert.match(describeHaw70AuthResponse('x', { status: 401, body: { statusCode: 401,
    code: 'SESSION_REAUTHENTICATION_REQUIRED', message: 'A fresh console sign-in is required.' } }),
  /refusal console-session \(exact message\); .*code "SESSION_REAUTHENTICATION_REQUIRED"/);
  // Only an EXACT constant bypasses the shape rules; any other text is redacted.
  assert.match(describeHaw70AuthResponse('x', { status: 401, body: { message: 'A bearer token is required. Bearer abc.def.ghi' } }),
    /unrecognized 401; message "A \[redacted-credential\] is required\. \[redacted-credential\]"$/);
  // class-validator style message arrays are joined, strings only.
  assert.match(describeHaw70AuthResponse('x', { status: 400, body: { message: ['a', { b: 1 }, 'c'] } }),
    /message "a; c"/);
});

test('auth evidence never prints an accepted body, a token, a subject or a session id', () => {
  const token = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJhYmMifQ.c2lnbmF0dXJlLWJ5dGVz';
  const subject = '5f0c8d3e-2a71-4c55-9b0e-7e1d2c3b4a59';
  const session = '0b1c2d3e-4f50-4617-8a9b-0c1d2e3f4a5b';
  const opaque = 'haw70-control-secret-not-printed';
  const accepted = describeHaw70AuthResponse('signed aal2, member', { status: 200,
    body: { tenants: [{ name: 'Contoso Tenant', owner: subject }], token },
    text: JSON.stringify({ tenants: [{ name: 'Contoso Tenant', owner: subject }], token }) },
  [token, subject]);
  assert.equal(accepted, 'auth signed aal2, member: status 200, accepted; body object');
  assert.equal(describeHaw70AuthResponse('x', { status: 204 }), 'auth x: status 204, accepted; body empty');
  assert.equal(describeHaw70AuthResponse('x', { status: 200, body: [1, 2] }), 'auth x: status 200, accepted; body object');
  assert.equal(describeHaw70AuthResponse('x', { status: 200, body: 'plain text answer' }),
    'auth x: status 200, accepted; body string');
  // A refusal that ECHOES its inputs: by identity, and by shape. Hyphenated
  // UUIDs match no shape rule, so only the identity scrub can remove them.
  const refused = describeHaw70AuthResponse('signed aal1', { status: 403,
    body: { message: `subject ${subject} session ${session} with ${token} and ${opaque} and Bearer abc.def.ghi`,
      error: `token=${opaque}`, code: subject } }, [token, subject, session, opaque]);
  for (const leaked of [token, subject, session, opaque, 'abc.def.ghi']) {
    assert.equal(refused.includes(leaked), false, `leaked ${leaked}`);
  }
  assert.match(refused, /^auth signed aal1: status 403, unrecognized 403; message "subject \[redacted-known-secret\] session \[redacted-known-secret\]/);
  // Pattern redaction holds even when the caller hands no secrets.
  const unhanded = describeHaw70AuthResponse('x', { status: 401, body: { message: `got ${token}` } });
  assert.equal(unhanded.includes(token), false);
  assert.match(unhanded, /\[redacted-jwt\]/);
  assert.equal(describeHaw70AuthResponse(`label ${opaque}`, { status: 401 }, [opaque]).includes(opaque), false);
});

test('auth evidence redacts the WHOLE value before any cut, so no known value straddles a bound', () => {
  // A known value placed ACROSS each cut -- the old 400-character slice, and
  // the head and tail bounds now applied -- in a shape no pattern rule
  // recognises (hyphenated, short runs), so only a whole-value identity scrub
  // removes it. Cutting first leaves a prefix or a suffix in the log.
  const known = 'haw70-synthetic-identity-value-0042';
  const escaped = (line) => {
    for (let length = 8; length <= known.length; length += 1) {
      if (line.includes(known.slice(0, length))) return `a ${length}-character prefix`;
      if (line.includes(known.slice(-length))) return `a ${length}-character suffix`;
    }
    return null;
  };
  const filler = (length) => 'gateway refused the request. '.repeat(Math.ceil(length / 29) + 1).slice(0, length);
  const total = 1_500;
  for (const [name, at] of [['the old 400 cut', 390], ['the head bound', 190], ['the tail bound', total - 105]]) {
    const text = `${filler(at)}${known}${filler(total - at - known.length)}`;
    assert.equal(text.length, total);
    const line = describeHaw70AuthResponse('scheduler, wrong token', { status: 502, text }, [known]);
    assert.equal(escaped(line), null, `${name}: ${escaped(line)} escaped`);
    assert.match(line, new RegExp(`^auth scheduler, wrong token: status 502, unrecognized status; non-JSON body ${total} chars "`));
  }
  // And an error field across its own 160-character head bound: ten
  // characters of the value would sit before the cut.
  const field = describeHaw70AuthResponse('x', { status: 403,
    body: { message: `${'m '.repeat(75)}${known}${' tail'.repeat(200)}` } }, [known]);
  assert.equal(escaped(field), null, `the field leaked ${escaped(field)}`);
  // The scrub ran on the whole value: what the head bound cut is its marker.
  assert.match(field, /m \[redacted-\[\d+ middle characters omitted\]/);
});

test('auth evidence describes a non-JSON body, and every field is bounded at both ends', () => {
  const opaque = 'haw70-control-secret-not-printed';
  assert.equal(describeHaw70AuthResponse('scheduler, wrong token', { status: 502, body: undefined,
    text: `<html><body>Bad gateway ${opaque}</body></html>` }, [opaque]),
  'auth scheduler, wrong token: status 502, unrecognized status; '
    + 'non-JSON body 70 chars "<html><body>Bad gateway [redacted-known-secret]</body></html>"');
  // Spaced filler, so the opaque-token rule cannot be what shortens it; long,
  // but still within what is redacted at all.
  const hugeText = `HEAD ${'y '.repeat(8_000)}TAIL`;
  assert.ok(hugeText.length > 16_000 && hugeText.length <= HAW70_REDACTABLE);
  const huge = describeHaw70AuthResponse('x', { status: 502, text: hugeText });
  assert.equal(huge, `auth x: status 502, unrecognized status; non-JSON body ${hugeText.length} chars "${
    hugeText.slice(0, 200)}[${hugeText.length - 300} middle characters omitted]${hugeText.slice(-100)}"`);
  assert.match(huge, /"HEAD y .*y TAIL"$/, 'both ends survive');
  const long = describeHaw70AuthResponse('x', { status: 403,
    body: { message: 'm '.repeat(5_000), error: 'e '.repeat(5_000), code: 'c '.repeat(5_000), statusCode: 403 } });
  assert.ok(long.length < 1_200, `bounded: ${long.length}`);
  for (const field of ['message', 'error', 'code']) {
    assert.match(long, new RegExp(`${field} "(?:${field[0]} ){80}\\[9760 middle characters omitted\\](?:${field[0]} ){40}"`));
  }
  // An unbroken run is caught by the opaque rule before any bound applies.
  assert.match(describeHaw70AuthResponse('x', { status: 502, text: 'y'.repeat(16_000) }),
    /non-JSON body 16000 chars "\[redacted-opaque\]"$/);
  // Past what is redacted at all, NO part of the body is printed.
  assert.equal(describeHaw70AuthResponse('x', { status: 502, text: `HEAD ${'y '.repeat(25_000)}TAIL` }),
    'auth x: status 502, unrecognized status; non-JSON body 50009 chars '
      + '"[50009 characters, too long to redact; not shown]"');
  // Only the four error fields of a Nest exception are ever read.
  assert.equal(describeHaw70AuthResponse('x', { status: 403, body: { message: 'no', detail: 'tenant data',
    stack: 'at secret place' } }), 'auth x: status 403, unrecognized 403; message "no"');
});

test('auth evidence is total: unreadable fields print as their kind, and nothing throws', () => {
  // Every field a hostile body could carry, from JSON: none may throw.
  assert.equal(describeHaw70AuthResponse('x', { status: 403, body: { message: hostile(), error: hostile(),
    code: [1, 2], statusCode: hostile() } }),
  'auth x: status 403, unrecognized 403; message "<object>"; error "<object>"; code "<array>"; statusCode "<object>"');
  assert.equal(describeHaw70AuthResponse('x', { status: 403, body: hostile() }),
    'auth x: status 403, unrecognized 403; no error fields');
  assert.equal(describeHaw70AuthResponse(hostile(), { status: 401 }), 'auth <object>: status 401, unrecognized 401; no body');
  // A response whose every read throws gets the fixed line.
  const exploding = new Proxy({}, { get() { throw new Error('read refused'); } });
  assert.equal(describeHaw70AuthResponse('x', exploding), 'auth x: evidence unavailable (an unreadable response)');
  const body = new Proxy({}, { get() { throw new Error('read refused'); } });
  assert.equal(describeHaw70AuthResponse('x', { status: 403, body }), 'auth x: evidence unavailable (an unreadable response)');
  assert.equal(typeof describeHaw70AuthResponse('x', { status: 403, body: { message: 'm' } }, hostile()), 'string');
});

// ===========================================================================
// DENIED-ATTEMPT EVIDENCE. When the witness fails, the old application's
// outbound attempts are summarized. Collecting them must NEVER throw and never
// outwait its bound: the primary failure is the evidence, this only sits beside it.
// ===========================================================================

const answerNext = async (child, reply) => {
  await new Promise((resolve) => setTimeout(resolve, 10));
  const command = child.commands.at(-1);
  child.say({ id: command.id, ...reply });
  return command;
};

test('outbound evidence: totals, then each denied attempt, from the child\'s own record', async () => {
  const child = fakeChild();
  const client = await startClient(child);
  const lines = collectHaw70OutboundSummary(client, { timeoutMs: 2_000 });
  const command = await answerNext(child, { ok: true, result: {
    attempts: [
      { transport: 'http', target: '127.0.0.1:38081', allowed: true, reason: 'local-http' },
      { transport: 'net', target: '127.0.0.1:', allowed: false, reason: 'no-port' },
      { transport: 'net', target: '127.0.0.1:5432', allowed: true, reason: 'fixture-database' },
      { transport: 'dns', target: 'graph.microsoft.com', allowed: false, reason: 'not-loopback' },
    ],
    denied: [
      { transport: 'net', target: '127.0.0.1:', allowed: false, reason: 'no-port' },
      { transport: 'dns', target: 'graph.microsoft.com', allowed: false, reason: 'not-loopback' },
    ],
  } });
  assert.equal(command.op, 'outboundAttempts');
  assert.deepEqual(await lines, [
    'outbound attempts: 4 recorded; allowed http 1, net 1; denied net 1, dns 1',
    'outbound denied: net 127.0.0.1: (no-port)',
    'outbound denied: dns graph.microsoft.com (not-loopback)',
  ]);
});

test('outbound evidence: bounded by count and by length, and redacted', async () => {
  const child = fakeChild();
  const client = await startClient(child);
  const opaque = 'haw70-control-secret-not-printed';
  const denied = Array.from({ length: 15 }, (_, index) => ({ transport: 'net',
    target: index === 0 ? `user:${opaque}@10.0.0.${index}:443` : `10.0.0.${index}:443`,
    allowed: false, reason: index === 1 ? 'r '.repeat(2_500) : 'not-loopback' }));
  const lines = collectHaw70OutboundSummary(client, { timeoutMs: 2_000, secrets: [opaque] });
  await answerNext(child, { ok: true, result: { attempts: denied, denied } });
  const printed = await lines;
  assert.equal(printed.length, 1 + 12 + 1);
  assert.equal(printed[0], 'outbound attempts: 15 recorded; allowed none; denied net 15');
  assert.equal(printed.at(-1), 'outbound denied: 3 more not shown');
  assert.equal(printed.join('\n').includes(opaque), false);
  assert.match(printed[1], /^outbound denied: net user:\[redacted-known-secret\]@10\.0\.0\.0:443 \(not-loopback\)$/);
  assert.match(printed[2], /\((?:r ){60}\[4840 middle characters omitted\](?:r ){20}\)$/, 'a reason is bounded at both ends');
  assert.equal(printed.slice(1, 13).every((line) => line.startsWith('outbound denied: net ')), true);
  const limited = collectHaw70OutboundSummary(client, { timeoutMs: 2_000, limit: 2 });
  await answerNext(child, { ok: true, result: { attempts: denied, denied } });
  assert.equal((await limited).length, 4);
});

test('outbound evidence: the tally names at most HAW70_TALLY_KINDS transports, then counts the rest', async () => {
  const child = fakeChild();
  const client = await startClient(child);
  // Twenty distinct transport values, as a malformed or hostile reply could
  // carry: each kind is printed once, so the line would otherwise grow with them.
  const attempts = Array.from({ length: 20 }, (_, index) => ({ transport: `kind${index} ${'w '.repeat(50)}`,
    target: '127.0.0.1:1', allowed: true, reason: 'loopback' }));
  const lines = collectHaw70OutboundSummary(client, { timeoutMs: 2_000 });
  await answerNext(child, { ok: true, result: { attempts, denied: [] } });
  const [tally, ...rest] = await lines;
  assert.deepEqual(rest, []);
  assert.equal(HAW70_TALLY_KINDS, 8);
  for (let index = 0; index < 20; index += 1) {
    assert.equal(tally.includes(`kind${index} `), index < HAW70_TALLY_KINDS, `kind${index}`);
  }
  assert.match(tally, /, 12 more kinds; denied none$/);
  assert.ok(tally.length < 1_400, `bounded: ${tally.length}`);
});

test('outbound evidence never throws: timeout, refusal, close, malformed or unreadable reply, a throwing client', async () => {
  const opaque = 'haw70-control-secret-not-printed';
  const silent = fakeChild();
  const timedOut = await collectHaw70OutboundSummary(await startClient(silent), { timeoutMs: 30 });
  assert.equal(timedOut.length, 1);
  assert.match(timedOut[0], /^outbound attempts: unavailable \(Haw70ProtocolFailure: .*did not answer outboundAttempts within 30 ms/);
  assert.equal(timedOut[0].includes('\n'), false, 'only the headline, never the evidence block');

  const refusing = fakeChild();
  const refusingClient = await startClient(refusing);
  const refused = collectHaw70OutboundSummary(refusingClient, { timeoutMs: 2_000, secrets: [opaque] });
  await answerNext(refusing, { ok: false, error: `no observer installed ${opaque}` });
  const [refusedLine, ...rest] = await refused;
  assert.deepEqual(rest, []);
  assert.match(refusedLine, /^outbound attempts: unavailable \(Haw70ProtocolFailure: the released application refused outboundAttempts: /);
  assert.equal(refusedLine.includes(opaque), false);

  const closed = fakeChild();
  const closedClient = await startClient(closed);
  closed.finish(1);
  await new Promise((resolve) => setTimeout(resolve, 10));
  const afterClose = await collectHaw70OutboundSummary(closedClient, { timeoutMs: 2_000 });
  assert.equal(afterClose.length, 1);
  assert.match(afterClose[0], /^outbound attempts: unavailable \(/);

  for (const result of [null, 'text', { attempts: 'x', denied: [] }, { attempts: [], denied: {} }, {}]) {
    const child = fakeChild();
    const client = await startClient(child);
    const pending = collectHaw70OutboundSummary(client, { timeoutMs: 2_000 });
    await answerNext(child, { ok: true, result });
    assert.deepEqual(await pending, ['outbound attempts: unavailable (malformed reply)'], JSON.stringify(result));
  }
  // WELL-FORMED ARRAYS OF HOSTILE ENTRIES, over the real protocol: each field
  // prints as its kind, and nothing throws.
  const odd = fakeChild();
  const oddClient = await startClient(odd);
  const oddLines = collectHaw70OutboundSummary(oddClient, { timeoutMs: 2_000 });
  await new Promise((resolve) => setTimeout(resolve, 10));
  odd.sayRaw(`{"id":${odd.commands.at(-1).id},"ok":true,"result":{"attempts":[null,7,{"transport":{"toString":1},"allowed":true}],`
    + `"denied":[{"transport":{"toString":1},"target":["a"],"reason":{"valueOf":2}},null,"text"]}}`);
  assert.deepEqual(await oddLines, [
    'outbound attempts: 3 recorded; allowed <object> 1; denied <object> 1, undefined 2',
    'outbound denied: <object> <array> (<object>)',
    'outbound denied: undefined undefined (undefined)',
    'outbound denied: undefined undefined (undefined)',
  ]);
  // A reply whose reads throw, from a client double. Awaiting it reads `then`
  // first, so that refusal is reported as the send's own failure...
  const exploding = new Proxy({}, { get() { throw new Error('read refused'); } });
  assert.deepEqual(await collectHaw70OutboundSummary({ send: async () => exploding }),
    ['outbound attempts: unavailable (Error: read refused)']);
  // ...and one that resolves but refuses every field is an unreadable reply.
  const resolvable = new Proxy({}, { get(_target, key) {
    if (key === 'then') return undefined;
    throw new Error('read refused');
  } });
  assert.deepEqual(await collectHaw70OutboundSummary({ send: async () => resolvable }),
    ['outbound attempts: unavailable (unreadable reply)']);
  assert.deepEqual(await collectHaw70OutboundSummary({ send: async () => ({ attempts: [], denied: [exploding] }) }),
    ['outbound attempts: unavailable (unreadable reply)']);

  const throwsSync = await collectHaw70OutboundSummary({ send() { throw new TypeError(`sync ${opaque}`); } },
    { secrets: [opaque] });
  assert.deepEqual(throwsSync, ['outbound attempts: unavailable (TypeError: sync [redacted-known-secret])']);
  assert.deepEqual(await collectHaw70OutboundSummary({ send: async () => { throw 'a bare string'; } }),
    ['outbound attempts: unavailable (string: a bare string)']);
  assert.deepEqual(await collectHaw70OutboundSummary({ send: async () => { throw hostile(); } }),
    ['outbound attempts: unavailable (object: a non-Error value, whose own text is not printed)']);
  const huge = await collectHaw70OutboundSummary({ send: async () => { throw new Error('z '.repeat(10_000)); } });
  assert.equal(huge.length, 1);
  assert.ok(huge[0].length < 600, `bounded: ${huge[0].length}`);
  // Options that are not options, and a client that never answers at all.
  assert.deepEqual(await collectHaw70OutboundSummary(undefined, null),
    ['outbound attempts: unavailable (TypeError: Cannot read properties of undefined (reading \'send\'))']);
  // Its OWN bound holds when the client never settles: raced against a guard,
  // so a collector that waits forever fails here rather than being cancelled.
  let guard;
  const never = await Promise.race([
    collectHaw70OutboundSummary({ send: () => new Promise(() => {}) }, { timeoutMs: 20 }),
    new Promise((resolve) => { guard = setTimeout(() => resolve('NEVER_SETTLED'), 3_000); }),
  ]);
  clearTimeout(guard);
  assert.deepEqual(never, ['outbound attempts: unavailable (Error: no answer within 1020 ms)']);
});

// ===========================================================================
// THE WITNESS'S WHOLE FINALLY, driven as the witness wires it: the real client
// over a fake child, the real finish, stop cleanup and settle. Evidence can be
// unreadable, its sink can fail, and the primary and BOTH cleanups survive.
// ===========================================================================

/** A child that answers outboundAttempts with `reply`, then shutdown, then closes. */
function finishingChild({ reply, drained = true, code = 0 } = {}) {
  const child = fakeChild();
  child.stdin.on('data', () => setTimeout(() => {
    const command = child.commands.at(-1);
    if (command?.op === 'outboundAttempts') {
      if (typeof reply === 'string') child.sayRaw(reply.replace('$ID', String(command.id)));
      else child.say({ id: command.id, ok: true, result: reply });
    } else if (command?.op === 'shutdown') {
      child.say({ id: command.id, ok: true, result: { shutdown: true, drained, observerRestored: drained } });
      child.finish(code, null);
    }
  }, 5));
  return child;
}

test('finish: a malformed reply cannot replace the primary or skip either cleanup', async () => {
  const opaque = 'haw70-control-secret-not-printed';
  const child = finishingChild({
    reply: `{"id":$ID,"ok":true,"result":{"attempts":[{"transport":{"toString":1},"allowed":true}],`
      + `"denied":[{"transport":{"toString":1},"target":{"valueOf":2},"reason":"${opaque}"}]}}` });
  const client = await startClient(child);
  const primary = new assert.AssertionError({ message: 'signed aal1 was 401', actual: 401, expected: 403 });
  const lines = [];
  const ran = [];
  const outcome = await settled(finishHaw70Witness({
    app: client, primary: { error: primary }, diagnostic: (line) => lines.push(line), secrets: [opaque],
    cleanups: [{ label: 'fixture end', run: () => { ran.push('fixture end'); } }],
  }));
  assert.equal(outcome.state, 'rejected');
  assert.equal(outcome.error, primary, 'the primary itself is the verdict');
  assert.deepEqual(ran, ['fixture end'], 'the fixture is ended');
  assert.deepEqual(child.commands.map((command) => command.op), ['outboundAttempts', 'shutdown'],
    'evidence first, then the stop');
  assert.ok(lines.includes('outbound denied: <object> <object> ([redacted-known-secret])'), lines.join('\n'));
  assert.ok(lines.includes('child drained: exit 0/null') && lines.includes('child close observed: exit 0/null'));
  const closeAt = lines.indexOf('child close observed: exit 0/null');
  assert.ok(lines.findIndex((line) => line.startsWith('child: pid ')) < closeAt, 'the evidence precedes the close');
  assert.equal(lines.join('\n').includes(opaque), false);
});

test('finish: a failing sink and an unreadable evidence record change nothing that is decided', async () => {
  const child = finishingChild({ reply: { attempts: [], denied: [] } });
  const client = await startClient(child);
  const exploding = Object.create(client, { evidence: { value: () => { throw new Error('evidence refused'); } } });
  // The proxy keeps the real client's own methods for stop/send/exit.
  exploding.stop = () => client.stop();
  exploding.send = (...args) => client.send(...args);
  Object.defineProperty(exploding, 'exit', { get: () => client.exit });
  const primary = new Error('ready was refused');
  const ran = [];
  let calls = 0;
  const outcome = await settled(finishHaw70Witness({
    app: exploding, primary: { error: primary },
    diagnostic: () => { calls += 1; throw new Error('the sink is closed'); },
    cleanups: [{ label: 'fixture end', run: () => { ran.push('fixture end'); } }],
  }));
  assert.equal(outcome.error, primary, 'neither the sink nor the record may replace the primary');
  assert.deepEqual(ran, ['fixture end']);
  assert.deepEqual(child.commands.map((command) => command.op), ['outboundAttempts', 'shutdown'],
    'the outbound summary and the stop still ran');
  assert.ok(calls >= 4, `every line was still offered to the sink: ${calls}`);
});

test('finish: with no primary, no outbound command is sent and a clean drain returns', async () => {
  const child = finishingChild({ reply: { attempts: [], denied: [] } });
  const client = await startClient(child);
  const lines = [];
  const ran = [];
  assert.equal(await finishHaw70Witness({ app: client, primary: undefined, diagnostic: (line) => lines.push(line),
    cleanups: [{ label: 'fixture end', run: () => { ran.push('fixture end'); } }] }), undefined);
  assert.deepEqual(child.commands.map((command) => command.op), ['shutdown']);
  assert.deepEqual(ran, ['fixture end']);
  assert.equal(lines.some((line) => line.startsWith('outbound')), false);
  // No child ever started: nothing to describe or stop, and the fixture still ends.
  const ended = [];
  const primary = new Error('startup threw');
  const none = await settled(finishHaw70Witness({ app: undefined, primary: { error: primary },
    diagnostic: () => {}, cleanups: [{ label: 'fixture end', run: () => { ended.push('end'); } }] }));
  assert.equal(none.error, primary);
  assert.deepEqual(ended, ['end']);
});

test('finish: primary, a refused drain and a failed fixture end are all reported, primary first', async () => {
  const child = finishingChild({ reply: { attempts: [], denied: [] }, drained: false, code: 70 });
  const client = await startClient(child);
  const lines = [];
  const outcome = await settled(finishHaw70Witness({
    app: client, primary: { error: new Error('ready was refused at identity-endpoint') },
    diagnostic: (line) => lines.push(line),
    cleanups: [{ label: 'fixture end', run: () => { throw new Error('Connection terminated'); } }],
  }));
  assert.equal(outcome.error.name, 'Haw70WitnessFailure');
  assert.deepEqual(outcome.error.failures.map((part) => [part.role, part.label]), [
    ['primary', 'scenario'], ['cleanup', 'released application stop'], ['cleanup', 'fixture end']]);
  assert.ok(lines.includes('child close observed: exit 70/null'));
});

test('stop cleanup: a failing sink can neither replace the stop failure nor fail a clean drain', async () => {
  const refused = new Error('the released application never closed within its bound');
  const sink = () => { throw new Error('the sink is closed'); };
  const outcome = await settled(haw70StopCleanup({ exit: undefined, stop: async () => { throw refused; } }, sink).run());
  assert.equal(outcome.error, refused, 'the stop failure is the cleanup failure, unchanged');
  assert.equal(await haw70StopCleanup({ exit: { code: 0, signal: null }, stop: async () => ({ code: 0, signal: null }) },
    sink).run(), undefined, 'a clean drain is not turned into a failure by its evidence');
  const unreadable = { stop: async () => hostile(), get exit() { throw new Error('exit unreadable'); } };
  assert.equal(await haw70StopCleanup(unreadable, () => {}).run(), undefined);
});

test('settle: any thrown value is described without being asked for its text', async () => {
  const cleanups = [{ label: 'fixture end', run: () => { throw hostile(); } }];
  const strange = hostile();
  const outcome = await settled(settleHaw70Witness({ primary: { error: strange }, cleanups }));
  assert.equal(outcome.error.name, 'Haw70WitnessFailure');
  assert.deepEqual(outcome.error.failures.map((part) => part.text), [
    'object: a non-Error value, whose own text is not printed',
    'object: a non-Error value, whose own text is not printed']);
  const alone = await settled(settleHaw70Witness({ primary: { error: strange }, cleanups: [] }));
  assert.equal(alone.error, strange, 'a primary alone is still re-thrown as itself');
  assert.equal(describeHaw70Failure(Object.assign(new Error('x'), { message: hostile() })), 'Error: <object>');
  assert.equal(describeHaw70Failure(Symbol('s')), 'symbol: <symbol>');
  assert.equal(describeHaw70Failure(null), 'null: null');
  assert.equal(describeHaw70Failure(new Proxy({}, { getPrototypeOf() { throw new Error('no'); } })),
    'unknown: an unreadable thrown value');
});

test('child evidence: the witness lines, redacted by identity, and a fixed line when unreadable', async () => {
  const child = fakeChild({ pid: 31337 });
  const client = await startClient(child);
  const subject = '5f0c8d3e-2a71-4c55-9b0e-7e1d2c3b4a59';
  child.say(marker({ event: 'phase-begin', phase: 'identity-keys', index: 0 }));
  child.say(marker({ event: 'phase-end', phase: 'identity-keys', index: 0, elapsedMs: 71 }));
  child.sayRaw(`stray line naming ${subject}`);
  child.complain(`first\nnest says ${subject}\n`);
  await new Promise((resolve) => setTimeout(resolve, 10));
  const lines = describeHaw70ChildEvidence(client, [subject]);
  assert.match(lines[0], /^child: pid 31337 alive true exit null\/null \d+ ms after spawn$/);
  assert.equal(lines[1], 'last phase marker: identity-keys/phase-end; markers 2, unparsable 1, unmatched 0, stderr bytes 53');
  assert.equal(lines[2], 'phase markers: identity-keys:phase-begin identity-keys:phase-end=71ms');
  assert.ok(lines.includes('child stdout: stray line naming [redacted-known-secret]'), lines.join('\n'));
  assert.ok(lines.includes('child stderr: nest says [redacted-known-secret]'));
  assert.equal(lines.join('\n').includes(subject), false);
  assert.deepEqual(describeHaw70ChildEvidence({ evidence() { throw new Error('no'); } }),
    ['child evidence: unavailable (an unreadable evidence record)']);
  assert.deepEqual(describeHaw70ChildEvidence({ evidence: () => ({ child: hostile(), markers: [hostile()],
    lastPhase: hostile(), counts: hostile() }) }).slice(0, 3), [
    'child: pid undefined alive undefined exit undefined/undefined undefined ms after spawn',
    'last phase marker: undefined/undefined; markers undefined, unparsable undefined, unmatched undefined, stderr bytes undefined',
    'phase markers: :undefined']);
});

/** The longest piece of `id`, at least `min` characters, that `text` still contains. */
const fragmentOf = (text, id, min = 6) => {
  for (let length = id.length; length >= min; length -= 1) {
    for (let start = 0; start + length <= id.length; start += 1) {
      if (text.includes(id.slice(start, start + length))) return id.slice(start, start + length);
    }
  }
  return null;
};

test('redaction: text longer than HAW70_REDACTABLE is refused whole, and no part of it is printed', () => {
  const secret = 'haw70-control-secret-not-printed';
  assert.equal(HAW70_REDACTABLE, 16_384);
  // At the bound, the text is redacted as usual -- the secret by identity.
  const atBound = `${'a '.repeat((HAW70_REDACTABLE - secret.length) / 2)}${secret}`;
  assert.equal(atBound.length, HAW70_REDACTABLE);
  const redacted = redactHaw70Text(atBound, Number.POSITIVE_INFINITY, [secret]);
  assert.ok(redacted.endsWith('a [redacted-known-secret]'));
  // One character past it, nothing of the input survives: not a head, not a
  // tail, not a fragment of the secret the scrub would have matched whole.
  const past = `${secret}${'a '.repeat((HAW70_REDACTABLE - secret.length) / 2)}b`;
  assert.equal(past.length, HAW70_REDACTABLE + 1);
  for (const limit of [Number.POSITIVE_INFINITY, HAW70_TAIL_LIMIT, 240]) {
    assert.equal(redactHaw70Text(past, limit, [secret]),
      `[${HAW70_REDACTABLE + 1} characters, too long to redact; not shown]`);
  }
  // The same rule everywhere a text is described.
  assert.equal(describeHaw70Failure(new Error(past), [secret]),
    `Error: [${HAW70_REDACTABLE + 1} characters, too long to redact; not shown]`);
  assert.equal(describeHaw70AuthResponse('x', { status: 403, body: { message: past } }, [secret]),
    `auth x: status 403, unrecognized 403; message "[${HAW70_REDACTABLE + 1} characters, too long to redact; not shown]"`);
  // The adversarial input for the superlinear JWT rule, kept inside the bound.
  const adversarial = 'eyJ'.repeat(Math.floor(HAW70_REDACTABLE / 3));
  assert.equal(typeof redactHaw70Text(adversarial, 240), 'string');
  assert.equal(redactHaw70Text(`${adversarial}eyJ`, 240),
    `[${adversarial.length + 3} characters, too long to redact; not shown]`);
});

/**
 * An identifier placed so that each of the client's own cuts -- the 240-char
 * stray line, the 1,200-char stderr tail -- falls inside it, while the child
 * is waiting on a command that then times out.
 */
async function straddlingClient(subject, secrets) {
  const child = fakeChild();
  const client = await startClient(child, secrets === undefined ? {} : { secrets });
  const after = ` ${'rejected '.repeat(24)}end`;
  const stray = `stray ${subject}${after}`;
  const strayCut = stray.length - 240;
  assert.ok(strayCut > 6 && strayCut < 6 + subject.length - 8, 'the stray cut falls inside the subject');
  const errAfter = ` ${'later diagnostic words '.repeat(51)}end\n`;
  const err = `nest names ${subject}${errAfter}`;
  const errCut = err.length - HAW70_TAIL_LIMIT;
  assert.ok(errCut > 11 && errCut < 11 + subject.length - 8, 'the stderr cut falls inside the subject');
  child.sayRaw(stray);
  child.complain(err);
  await new Promise((resolve) => setTimeout(resolve, 10));
  return { child, client };
}

test('identifiers the client is STARTED with are scrubbed before its cuts: stray, stderr, failure, finish', async () => {
  const subject = '5f0c8d3e-2a71-4c55-9b0e-7e1d2c3b4a59';
  const session = '0b1c2d3e-4f50-4617-8a9b-0c1d2e3f4a5b';

  // NEGATIVE: a client that does not know the subject cuts it first, and the
  // later scrub by identity cannot match a fragment. This is the leak the
  // witness closes by starting the client with every fixture identifier.
  const blind = await straddlingClient(subject);
  const blindEvidence = describeHaw70ChildEvidence(blind.client, [subject]).join('\n');
  assert.ok(fragmentOf(blindEvidence, subject) !== null, 'the negative control must leak a fragment');
  const blindFailure = await settled(blind.client.send('ready', {}, 30));
  assert.ok(fragmentOf(blindFailure.error.message, subject) !== null);

  // POSITIVE: started with the identifiers, nothing of them survives anywhere.
  const { client } = await straddlingClient(subject, [subject, session]);
  const evidence = client.evidence();
  assert.match(evidence.strayStdout[0], /^\[\d+ earlier characters omitted\].*end$/);
  assert.match(evidence.stderrTail, /^\[\d+ earlier characters omitted\].*end\n$/);
  const lines = describeHaw70ChildEvidence(client, []).join('\n');
  assert.equal(fragmentOf(lines, subject), null, lines);
  assert.equal(fragmentOf(JSON.stringify(evidence), subject), null);

  // A PROTOCOL FAILURE AS THE PRIMARY is rethrown identically -- never replaced
  // -- so its own text must already be clean when the client builds it.
  const failure = await settled(client.send('ready', {}, 30));
  assert.equal(failure.error.name, 'Haw70ProtocolFailure');
  const said = [];
  let rethrown;
  try {
    await finishHaw70Witness({ app: undefined, primary: { error: failure.error },
      diagnostic: (line) => said.push(line), secrets: [subject, session] });
  } catch (error) {
    rethrown = error;
  }
  assert.equal(rethrown, failure.error, 'the primary is rethrown, not replaced');
  for (const text of [rethrown.message, JSON.stringify(rethrown.evidence), said.join('\n')]) {
    assert.equal(fragmentOf(text, subject), null, text);
  }
  assert.match(rethrown.message, /did not answer ready within 30 ms/);
});

test('stderr retention never starts mid-line, so a flood cannot leave a fragment at the cut', async () => {
  const subject = '5f0c8d3e-2a71-4c55-9b0e-7e1d2c3b4a59';
  // After the cut, long opaque runs redact to a few characters each, so the
  // retained window's FIRST line would be inside the printed tail.
  const opaqueRuns = `\n${`${'A'.repeat(1_000)} `.repeat(16)}${'A'.repeat(344)} END\n`;
  const flood = (before) => {
    const text = `${'x'.repeat(before)}${subject}${opaqueRuns}`;
    return { text, cut: text.length - HAW70_REDACTABLE - before };
  };
  // Lazily trimmed on arrival (more than twice the window), and sliced on read.
  for (const before of [40_000, 1_000]) {
    const { text, cut } = flood(before);
    assert.ok(cut > 0 && cut < subject.length - 8, `the retention cut falls inside the subject (${before})`);
    const child = fakeChild();
    const client = await startClient(child, { secrets: [subject] });
    child.complain(text);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const evidence = client.evidence();
    assert.equal(evidence.counts.stderrBytes, text.length);
    assert.equal(fragmentOf(evidence.stderrTail, subject), null, evidence.stderrTail);
    assert.match(evidence.stderrTail, /^(?:\[redacted-opaque\] ){17}END\n$/, 'the cut-off first line is dropped whole');
    assert.equal(fragmentOf(describeHaw70ChildEvidence(client, [subject]).join('\n'), subject), null);
  }
  // A window with no line break at all yields nothing, and the count still
  // says output arrived.
  const child = fakeChild();
  const client = await startClient(child);
  child.complain('z '.repeat(20_000));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(client.evidence().stderrTail, '');
  assert.equal(client.evidence().counts.stderrBytes, 40_000);
  // Output that was never cut is retained whole, first line included.
  const whole = fakeChild();
  const wholeClient = await startClient(whole);
  whole.complain('first line\nsecond line\n');
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(wholeClient.evidence().stderrTail, 'first line\nsecond line\n');
});

// ===========================================================================
// FIXTURE-OWNED CONSOLE SESSIONS. The released guard inserts a row on the first
// verified aal2 request, before account resolution; the table has no cascade
// from users. Only the exact owned pairs are deleted, and only proof of their
// absence releases ownership. Physical deletion remains registered-CI proof.
// ===========================================================================

const SUBJECT = '5f0c8d3e-2a71-4c55-9b0e-7e1d2c3b4a59';
const ids = (...values) => { const queue = [...values]; return () => queue.shift(); };

test('sessions: an id is recorded as owned BEFORE it is returned, and only as a UUID pair', () => {
  const owned = [];
  let seenAtReturn;
  const session = ownHaw70ConsoleSession(owned, SUBJECT, () => {
    seenAtReturn = owned.length;
    return '0b1c2d3e-4f50-4617-8a9b-0c1d2e3f4a5b';
  });
  assert.equal(seenAtReturn, 0);
  assert.deepEqual(owned, [{ sessionId: '0b1c2d3e-4f50-4617-8a9b-0c1d2e3f4a5b', subject: SUBJECT }]);
  assert.equal(owned[0], session, 'the returned key IS the owned entry');
  assert.ok(Object.isFrozen(session));
  for (const [subject, id] of [['not-a-uuid', '0b1c2d3e-4f50-4617-8a9b-0c1d2e3f4a5b'],
    [SUBJECT.toUpperCase(), '0b1c2d3e-4f50-4617-8a9b-0c1d2e3f4a5b'], [SUBJECT, undefined], [SUBJECT, ''],
    [undefined, '0b1c2d3e-4f50-4617-8a9b-0c1d2e3f4a5b']]) {
    assert.throws(() => ownHaw70ConsoleSession(owned, subject, () => id), TypeError);
  }
  assert.equal(owned.length, 1, 'a refused key is never recorded');
  assert.match(ownHaw70ConsoleSession(owned, SUBJECT).sessionId,
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test('sessions: a proved release deletes and counts exactly the owned pairs, then clears them', async () => {
  const owned = [];
  ownHaw70ConsoleSession(owned, SUBJECT, ids('0b1c2d3e-4f50-4617-8a9b-0c1d2e3f4a5b'));
  ownHaw70ConsoleSession(owned, '6a7b8c9d-0e1f-4a2b-9c3d-4e5f6a7b8c9d', ids('1c2d3e4f-5061-4728-9bac-1d2e3f4a5b6c'));
  const calls = [];
  const outcome = await releaseHaw70ConsoleSessions({ owned,
    remove: async (keys) => { calls.push(['remove', keys]); return { count: 2 }; },
    remaining: async (keys) => { calls.push(['remaining', keys]); return 0; } });
  const keys = [{ sessionId: '0b1c2d3e-4f50-4617-8a9b-0c1d2e3f4a5b', subject: SUBJECT },
    { sessionId: '1c2d3e4f-5061-4728-9bac-1d2e3f4a5b6c', subject: '6a7b8c9d-0e1f-4a2b-9c3d-4e5f6a7b8c9d' }];
  assert.deepEqual(calls, [['remove', keys], ['remaining', keys]]);
  assert.deepEqual(outcome, { proved: true, remaining: 0, failures: [] });
  assert.deepEqual(owned, [], 'ownership ends only with proved absence');
  // Nothing owned: nothing is sent at all.
  let touched = false;
  assert.deepEqual(await releaseHaw70ConsoleSessions({ owned: [], remove: async () => { touched = true; },
    remaining: async () => { touched = true; return 0; } }), { proved: true, remaining: 0, failures: [] });
  assert.equal(touched, false);
});

test('sessions: a failed delete, a failed count or remaining rows keep ownership, and every failure is returned', async () => {
  const fresh = () => {
    const owned = [];
    ownHaw70ConsoleSession(owned, SUBJECT, ids('0b1c2d3e-4f50-4617-8a9b-0c1d2e3f4a5b'));
    return owned;
  };
  const deleteFails = fresh();
  const refused = new Error('permission denied for table console_sessions');
  let counted = false;
  const a = await releaseHaw70ConsoleSessions({ owned: deleteFails, remove: async () => { throw refused; },
    remaining: async () => { counted = true; return 1; } });
  assert.equal(counted, true, 'the absence check still runs after a failed delete');
  assert.equal(a.proved, false);
  assert.deepEqual(a.failures.map((failure) => failure.step), ['delete', 'verify']);
  assert.equal(a.failures[0].error, refused);
  assert.match(a.failures[1].error.message, /^HAW70_SESSION_ROWS_REMAIN: 1 owned console session row\(s\) remain/);
  assert.equal(deleteFails.length, 1, 'ownership is retained');

  const countFails = fresh();
  const b = await releaseHaw70ConsoleSessions({ owned: countFails, remove: async () => ({ count: 1 }),
    remaining: async () => { throw new Error('connection terminated'); } });
  assert.deepEqual([b.proved, b.remaining, b.failures.map((failure) => failure.step)], [false, null, ['verify']]);
  assert.equal(countFails.length, 1);

  const rowsRemain = fresh();
  const c = await releaseHaw70ConsoleSessions({ owned: rowsRemain, remove: async () => ({ count: 0 }),
    remaining: async () => 1 });
  assert.deepEqual([c.proved, c.remaining], [false, 1]);
  assert.match(c.failures[0].error.message, /HAW70_SESSION_ROWS_REMAIN/);
  assert.equal(rowsRemain.length, 1);

  for (const unreadable of [undefined, -1, 0.5, '0', null]) {
    const owned = fresh();
    const d = await releaseHaw70ConsoleSessions({ owned, remove: async () => ({}), remaining: async () => unreadable });
    assert.equal(d.proved, false, String(unreadable));
    assert.match(d.failures[0].error.message, /HAW70_SESSION_COUNT_UNREADABLE/);
    assert.equal(owned.length, 1);
  }
});

test('sessions: a key that is not a UUID pair stops the release before anything is sent', async () => {
  // Prisma reads an undefined field as "no condition": { OR: [{ sessionId:
  // undefined }] } would match, and delete, every row in the table.
  for (const bad of [{ sessionId: undefined, subject: SUBJECT }, { subject: SUBJECT }, {},
    { sessionId: '0b1c2d3e-4f50-4617-8a9b-0c1d2e3f4a5b', subject: undefined }, null,
    { sessionId: '0b1c2d3e-4f50-4617-8a9b-0c1d2e3f4a5b', subject: '' }]) {
    const owned = [{ sessionId: '1c2d3e4f-5061-4728-9bac-1d2e3f4a5b6c', subject: SUBJECT }, bad];
    let sent = false;
    const outcome = await releaseHaw70ConsoleSessions({ owned,
      remove: async () => { sent = true; }, remaining: async () => { sent = true; return 0; } });
    assert.equal(sent, false, `nothing may be sent for ${JSON.stringify(bad)}`);
    assert.equal(outcome.proved, false);
    assert.deepEqual(outcome.failures.map((failure) => failure.step), ['keys']);
    assert.equal(owned.length, 2, 'and nothing is forgotten');
  }
  await assert.rejects(releaseHaw70ConsoleSessions({ owned: 'all', remove: async () => {}, remaining: async () => 0 }),
    TypeError);
});

test('the candidate\'s instrumentation reaches its argv only when named, and only for the candidate', async () => {
  const digest = 'a'.repeat(64);
  const argvOf = async (overrides) => {
    let seen = null;
    const child = fakeChild();
    await startClient(child, { ...overrides, spawn: (_execPath, args) => { seen = [...args]; return child; } });
    child.finish(0);
    return seen;
  };
  // Every launch that does not name it is exactly as before.
  const unnamed = await argvOf({ role: 'candidate', candidateClientDigest: digest });
  assert.deepEqual(unnamed.slice(-4), ['--role', 'candidate', '--candidate-client', digest]);
  assert.equal(unnamed.includes('--instrumentation'), false);
  assert.equal((await argvOf({})).includes('--instrumentation'), false);
  assert.deepEqual((await argvOf({ role: 'candidate', candidateClientDigest: digest, instrumentation: 'none' })).slice(-6),
    ['--role', 'candidate', '--candidate-client', digest, '--instrumentation', 'none']);
  assert.deepEqual((await argvOf({ role: 'candidate', candidateClientDigest: digest, instrumentation: 'capture' }))
    .slice(-2), ['--instrumentation', 'capture']);
  // Refused before any spawn: for the released role, or as an unknown mode.
  let spawned = 0;
  const counting = () => { spawned += 1; return fakeChild(); };
  await assert.rejects(startClient(fakeChild(), { instrumentation: 'none', spawn: counting }), /only for the candidate/);
  await assert.rejects(startClient(fakeChild(), { role: 'candidate', candidateClientDigest: digest,
    instrumentation: 'off', spawn: counting }), /capture or none/);
  assert.equal(spawned, 0);
});
