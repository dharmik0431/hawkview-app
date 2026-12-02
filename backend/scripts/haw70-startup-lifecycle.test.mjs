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
  Haw70ReleasedAppClient, haw70StopCleanup, readHaw70Marker, redactHaw70Text, settleHaw70Witness,
  HAW70_TAIL_LIMIT,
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
