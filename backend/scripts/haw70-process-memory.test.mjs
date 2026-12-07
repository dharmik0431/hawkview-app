// Nonconnecting controls for the parent's view of a measured process: the
// /proc parsing, the classification of every read, the peak reset, the
// window sampler, and above all the verdict: a pass only on a kernel-reported
// upper bound within the ceiling, a failure on any read above it, and
// unproved when neither holds.

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  closeHaw70ProcWindow, decideHaw70WindowPeak, describeHaw70ProcMemory, describeHaw70WindowVerdict,
  HAW70_HWM_BASELINE_SLACK, HAW70_MIB,
  HAW70_PROC_ROLLUP_FIELDS, HAW70_PROC_SAMPLE_MS, HAW70_PROC_STATUS_FIELDS, openHaw70ProcWindow,
  parseHaw70ProcFields, readHaw70ProcFields, readHaw70TransparentHugePages, resetHaw70PeakResident,
} from './haw70-process-memory.mjs';

const MiB = HAW70_MIB;
/** A /proc/<pid>/status as Linux writes it, trimmed to the lines around the fields read. */
const status = ({ rss, hwm, anon = rss - 40 * MiB, file = 40 * MiB, shmem = 0 }) => [
  'Name:\tnode', 'State:\tS (sleeping)', 'Pid:\t40079',
  `VmPeak:\t${2_000_000} kB`, `VmSize:\t${1_900_000} kB`,
  `VmHWM:\t${hwm / 1024} kB`, `VmRSS:\t${rss / 1024} kB`,
  `RssAnon:\t${anon / 1024} kB`, `RssFile:\t${file / 1024} kB`, `RssShmem:\t${shmem / 1024} kB`,
  'Threads:\t11', '',
].join('\n');
const rollup = ({ rss, privateDirty = rss - 50 * MiB, anonHuge = 0 }) => [
  '00400000-7fff00000000 ---p 00000000 00:00 0                          [rollup]',
  `Rss:            ${rss / 1024} kB`, `Pss:            ${rss / 1024} kB`,
  `Private_Dirty:  ${privateDirty / 1024} kB`, `AnonHugePages:  ${anonHuge / 1024} kB`, '',
].join('\n');
const present = (values) => ({ state: 'present', values });
const sampled = (overrides = {}) => ({ timerSamples: 10, closingSample: 'present', maxRss: 0, maxHwm: 0, maxGapMs: 20,
  unreadable: 0, firstFailure: null, ...overrides });
const errno = (code) => Object.assign(new Error(code), { code });

test('status fields are read in bytes, and a missing field makes the read unknown rather than zero', () => {
  const read = parseHaw70ProcFields(status({ rss: 300 * MiB, hwm: 340 * MiB }), HAW70_PROC_STATUS_FIELDS);
  assert.equal(read.state, 'present');
  assert.deepEqual(read.values, { rss: 300 * MiB, hwm: 340 * MiB, anon: 260 * MiB, file: 40 * MiB, shmem: 0 });
  // VmPeak is not VmHWM: the field match is anchored, so a neighbouring line cannot stand in.
  assert.deepEqual(parseHaw70ProcFields('VmPeak:\t9 kB\nVmRSS:\t1 kB\n', { hwm: 'VmHWM' }),
    { state: 'unknown', reason: 'VmHWM absent' });
  assert.deepEqual(parseHaw70ProcFields('', HAW70_PROC_STATUS_FIELDS), { state: 'unknown', reason: 'VmRSS absent' });
  const rolled = parseHaw70ProcFields(rollup({ rss: 310 * MiB, anonHuge: 6 * MiB }), HAW70_PROC_ROLLUP_FIELDS);
  assert.deepEqual(rolled, present({ rss: 310 * MiB, privateDirty: 260 * MiB, anonHuge: 6 * MiB }));
});

test('every read is classified: a gone process is absent, anything else unreadable is unknown', () => {
  const fs = (failure) => ({ readFileSync: () => { throw failure; }, writeFileSync: () => undefined });
  assert.deepEqual(readHaw70ProcFields('/proc/1/status', HAW70_PROC_STATUS_FIELDS, fs(errno('ENOENT'))),
    { state: 'absent', reason: 'ENOENT' });
  assert.deepEqual(readHaw70ProcFields('/proc/1/status', HAW70_PROC_STATUS_FIELDS, fs(errno('ESRCH'))),
    { state: 'absent', reason: 'ESRCH' });
  assert.deepEqual(readHaw70ProcFields('/proc/1/status', HAW70_PROC_STATUS_FIELDS, fs(errno('EACCES'))),
    { state: 'unknown', reason: 'EACCES' });
  // A thrown value that is not an errno names nothing it could leak.
  assert.deepEqual(readHaw70ProcFields('/proc/1/status', HAW70_PROC_STATUS_FIELDS, fs({ code: 'x y\nz' })),
    { state: 'unknown', reason: 'unreadable' });
});

test('the peak reset writes exactly 5 to the process\'s clear_refs, and a refusal is reported, not thrown', () => {
  const writes = [];
  const fs = { readFileSync: () => '', writeFileSync: (path, data) => { writes.push([path, data]); } };
  assert.equal(resetHaw70PeakResident(40079, fs), 'written');
  assert.deepEqual(writes, [['/proc/40079/clear_refs', '5']]);
  const refusing = { readFileSync: () => '', writeFileSync: () => { throw errno('EACCES'); } };
  assert.equal(resetHaw70PeakResident(40079, refusing), 'refused:EACCES');
  // Never a path built from a missing pid.
  for (const pid of [0, -1, 1.5, Number.NaN, undefined, '40079']) {
    assert.throws(() => resetHaw70PeakResident(pid, fs), /positive integer pid/);
  }
  assert.equal(writes.length, 1);
});

test('the transparent-huge-page policy is the bracketed mode, or says why it is unknown', () => {
  const fs = (text) => ({ readFileSync: () => text, writeFileSync: () => undefined });
  assert.equal(readHaw70TransparentHugePages(fs('always [madvise] never\n')), 'madvise');
  assert.equal(readHaw70TransparentHugePages(fs('[always] madvise never\n')), 'always');
  assert.equal(readHaw70TransparentHugePages(fs('always madvise never\n')), 'unknown (unparsed)');
  assert.equal(readHaw70TransparentHugePages({ readFileSync: () => { throw errno('ENOENT'); } }), 'unknown (ENOENT)');
});

test('a reset that took makes the close mark the window\'s own, and samples that missed the spike cannot lower it', () => {
  const verdict = decideHaw70WindowPeak({
    begin: present({ rss: 300 * MiB, hwm: 300 * MiB + 512 * 1024 }),
    end: present({ rss: 330 * MiB, hwm: 575 * MiB }),
    sampled: sampled({ maxRss: 420 * MiB }), ceilingMiB: 192,
  });
  assert.deepEqual([verdict.verdict, verdict.instrument, verdict.upper, verdict.observed],
    ['fail', 'hwm-reset', 575 * MiB, 420 * MiB]);
  assert.deepEqual([verdict.growthMiB, verdict.upperGrowthMiB, verdict.observedGrowthMiB], [275, 275, 120]);
  assert.equal(verdict.pass, false);
});

test('A STALE MARK ABOVE THE CEILING NEVER PASSES on samples below it: the window is unproved', () => {
  // The process's lifetime high (600) predates the window and the reset did not
  // take, so it is no bound on this window, and a spike to, say, 560 between two
  // samples would be invisible. Nothing read inside the window exceeded 492.
  const begin = present({ rss: 300 * MiB, hwm: 600 * MiB });
  const stale = present({ rss: 305 * MiB, hwm: 600 * MiB });
  const unproved = decideHaw70WindowPeak({ begin, end: stale, sampled: sampled({ maxRss: 340 * MiB }), ceilingMiB: 192 });
  assert.deepEqual([unproved.verdict, unproved.instrument, unproved.pass, unproved.growthMiB],
    ['unproved', 'hwm-lifetime', false, null]);
  assert.deepEqual([unproved.upperGrowthMiB, unproved.observedGrowthMiB], [300, 40]);
  assert.match(unproved.reason, /older unchanged peak mark lies above the ceiling/);
  // No timer read at all -- only the closing one -- changes nothing.
  const closingOnly = decideHaw70WindowPeak({ begin, end: stale,
    sampled: sampled({ timerSamples: 0, maxRss: 305 * MiB }), ceilingMiB: 192 });
  assert.equal(closingOnly.verdict, 'unproved');
  // The closing read is an observation too: resident 200 MiB above the start at the close fails.
  const closingOver = decideHaw70WindowPeak({ begin, end: present({ rss: 500 * MiB, hwm: 600 * MiB }),
    sampled: sampled({ maxRss: 340 * MiB }), ceilingMiB: 192 });
  assert.deepEqual([closingOver.verdict, closingOver.observed, closingOver.growthMiB], ['fail', 500 * MiB, 200]);
  // A read that did exceed the ceiling still fails, from the observation alone.
  const observedOver = decideHaw70WindowPeak({ begin, end: stale, sampled: sampled({ maxRss: 500 * MiB }), ceilingMiB: 192 });
  assert.deepEqual([observedOver.verdict, observedOver.growthMiB, observedOver.instrument], ['fail', 200, 'hwm-lifetime']);
  // And an old mark that is itself within the ceiling bounds the window: a pass at the mark, not at the samples.
  const lifetimeWithin = decideHaw70WindowPeak({ begin: present({ rss: 300 * MiB, hwm: 450 * MiB }),
    end: present({ rss: 305 * MiB, hwm: 450 * MiB }), sampled: sampled({ maxRss: 340 * MiB }), ceilingMiB: 192 });
  assert.deepEqual([lifetimeWithin.verdict, lifetimeWithin.instrument, lifetimeWithin.growthMiB],
    ['pass', 'hwm-lifetime', 150]);
});

test('a mark that rose inside the window bounds it from the kernel, within the ceiling or above it', () => {
  const begin = present({ rss: 300 * MiB, hwm: 360 * MiB });
  const within = decideHaw70WindowPeak({ begin, end: present({ rss: 310 * MiB, hwm: 450 * MiB }),
    sampled: sampled({ maxRss: 400 * MiB }), ceilingMiB: 192 });
  assert.deepEqual([within.verdict, within.instrument, within.upper, within.growthMiB], ['pass', 'hwm-rose', 450 * MiB, 150]);
  // Risen past the ceiling: the window reached it, whatever the samples saw.
  const above = decideHaw70WindowPeak({ begin, end: present({ rss: 310 * MiB, hwm: 600 * MiB }),
    sampled: sampled({ maxRss: 340 * MiB }), ceilingMiB: 192 });
  assert.deepEqual([above.verdict, above.instrument, above.growthMiB], ['fail', 'hwm-rose', 300]);
  assert.match(above.reason, /rose inside the window/);
});

test('a mark that fell during the window bounds nothing', () => {
  const begin = present({ rss: 300 * MiB, hwm: 360 * MiB });
  const fell = decideHaw70WindowPeak({ begin, end: present({ rss: 305 * MiB, hwm: 350 * MiB }),
    sampled: sampled({ maxRss: 340 * MiB }), ceilingMiB: 192 });
  assert.deepEqual([fell.verdict, fell.instrument, fell.pass], ['unproved', 'hwm-lowered', false]);
  assert.match(fell.reason, /below an earlier mark or read/);
  const fellOver = decideHaw70WindowPeak({ begin, end: present({ rss: 305 * MiB, hwm: 350 * MiB }),
    sampled: sampled({ maxRss: 520 * MiB }), ceilingMiB: 192 });
  assert.deepEqual([fellOver.verdict, fellOver.growthMiB], ['fail', 220]);
});

test('a close mark below any earlier read or mark is no bound: the window is unproved, never passed', () => {
  const begin = present({ rss: 300 * MiB, hwm: 300 * MiB });
  const end = present({ rss: 310 * MiB, hwm: 310 * MiB });
  // A timer read saw 480 MiB resident; a later mark of 310 cannot cover it.
  const underRead = decideHaw70WindowPeak({ begin, end, sampled: sampled({ maxRss: 480 * MiB }), ceilingMiB: 192 });
  assert.deepEqual([underRead.verdict, underRead.instrument, underRead.pass], ['unproved', 'hwm-lowered', false]);
  // A timer read's own mark of 450 MiB, likewise.
  const underMark = decideHaw70WindowPeak({ begin, end, sampled: sampled({ maxRss: 305 * MiB, maxHwm: 450 * MiB }),
    ceilingMiB: 192 });
  assert.deepEqual([underMark.verdict, underMark.instrument], ['unproved', 'hwm-lowered']);
  // A close mark that covers every read is a bound.
  const covered = decideHaw70WindowPeak({ begin, end: present({ rss: 310 * MiB, hwm: 480 * MiB }),
    sampled: sampled({ maxRss: 480 * MiB, maxHwm: 480 * MiB }), ceilingMiB: 192 });
  assert.deepEqual([covered.verdict, covered.instrument, covered.growthMiB], ['pass', 'hwm-reset', 180]);
});

test('accounting skew within the allowance only raises the bound; past it the close mark bounds nothing', () => {
  const begin = present({ rss: 300 * MiB, hwm: 300 * MiB });
  // A timer read on a plateau printed VmHWM as the exact current 360 MiB; a later
  // free kept the mark from an approximate count, 400 KiB lower.
  const plateau = decideHaw70WindowPeak({ begin, end: present({ rss: 340 * MiB, hwm: 360 * MiB - 400 * 1024 }),
    sampled: sampled({ maxRss: 360 * MiB, maxHwm: 360 * MiB }), ceilingMiB: 192 });
  assert.deepEqual([plateau.verdict, plateau.instrument, plateau.upper, plateau.growthMiB, plateau.shortfallBytes],
    ['pass', 'hwm-reset', 360 * MiB, 60, 400 * 1024]);
  // A quiet window ending below its start: the stored mark sits under the exact start figure.
  const quiet = decideHaw70WindowPeak({ begin, end: present({ rss: 296 * MiB, hwm: 300 * MiB - 300 * 1024 }),
    sampled: sampled({ maxRss: 300 * MiB, maxHwm: 300 * MiB }), ceilingMiB: 192 });
  assert.deepEqual([quiet.verdict, quiet.growthMiB, quiet.shortfallBytes], ['pass', 0, 300 * 1024]);
  // At the allowance exactly the mark still bounds the window; one byte past it, it does not.
  const at = decideHaw70WindowPeak({ begin, end: present({ rss: 340 * MiB, hwm: 360 * MiB - HAW70_HWM_BASELINE_SLACK }),
    sampled: sampled({ maxRss: 350 * MiB, maxHwm: 360 * MiB }), ceilingMiB: 192 });
  assert.deepEqual([at.verdict, at.growthMiB], ['pass', 60]);
  const past = decideHaw70WindowPeak({ begin, end: present({ rss: 340 * MiB, hwm: 360 * MiB - HAW70_HWM_BASELINE_SLACK - 1 }),
    sampled: sampled({ maxRss: 350 * MiB, maxHwm: 360 * MiB }), ceilingMiB: 192 });
  assert.deepEqual([past.verdict, past.instrument], ['unproved', 'hwm-lowered']);
  // A mark that rose at a timer read was set inside the window, even when the
  // close mark sits within the allowance below it.
  const risenAtRead = decideHaw70WindowPeak({ begin: present({ rss: 300 * MiB, hwm: 600 * MiB }),
    end: present({ rss: 305 * MiB, hwm: 600 * MiB }), sampled: sampled({ maxRss: 340 * MiB, maxHwm: 603 * MiB }),
    ceilingMiB: 192 });
  assert.deepEqual([risenAtRead.verdict, risenAtRead.instrument, risenAtRead.growthMiB], ['fail', 'hwm-rose', 303]);
});

test('the slack only ever raises the figure: a mark within it is the window\'s, one past it is an older mark', () => {
  const begin = present({ rss: 300 * MiB, hwm: 300 * MiB + HAW70_HWM_BASELINE_SLACK });
  const verdict = decideHaw70WindowPeak({ begin, end: present({ rss: 300 * MiB, hwm: begin.values.hwm }),
    sampled: sampled({ maxRss: 300 * MiB }), ceilingMiB: 192 });
  assert.deepEqual([verdict.instrument, verdict.growthMiB], ['hwm-reset', HAW70_HWM_BASELINE_SLACK / MiB]);
  const beyondMark = 300 * MiB + HAW70_HWM_BASELINE_SLACK + 1;
  const beyond = decideHaw70WindowPeak({ begin: present({ rss: 300 * MiB, hwm: beyondMark }),
    end: present({ rss: 300 * MiB, hwm: beyondMark }), sampled: sampled({ maxRss: 300 * MiB }), ceilingMiB: 192 });
  assert.equal(beyond.instrument, 'hwm-lifetime');
});

test('both bounds are inclusive at the ceiling and fail one byte past it', () => {
  const begin = present({ rss: 300 * MiB, hwm: 300 * MiB });
  const decide = (end, maxRss = 300 * MiB, from = begin) => decideHaw70WindowPeak({ begin: from, end,
    sampled: sampled({ maxRss }), ceilingMiB: 192 });
  assert.equal(decide(present({ rss: 300 * MiB, hwm: 492 * MiB })).verdict, 'pass');
  assert.equal(decide(present({ rss: 300 * MiB, hwm: 492 * MiB + 1 })).verdict, 'fail');
  // The observed bound, under an older mark that cannot decide: at the edge unproved, past it failed.
  const old = present({ rss: 300 * MiB, hwm: 700 * MiB });
  assert.equal(decide(present({ rss: 300 * MiB, hwm: 700 * MiB }), 492 * MiB, old).verdict, 'unproved');
  assert.equal(decide(present({ rss: 300 * MiB, hwm: 700 * MiB }), 492 * MiB + 1, old).verdict, 'fail');
});

test('samples neither qualify nor block a kernel-bounded pass, and an absent or unknown read fails closed', () => {
  const ok = present({ rss: 300 * MiB, hwm: 300 * MiB });
  const noTimer = decideHaw70WindowPeak({ begin: ok, end: present({ rss: 320 * MiB, hwm: 400 * MiB }),
    sampled: sampled({ timerSamples: 0, unreadable: 3, maxRss: 0, firstFailure: 'unknown:EIO' }), ceilingMiB: 192 });
  assert.deepEqual([noTimer.verdict, noTimer.growthMiB], ['pass', 100]);
  for (const input of [
    { begin: { state: 'absent', reason: 'ENOENT' }, end: ok },
    { begin: ok, end: { state: 'unknown', reason: 'EACCES' } },
  ]) {
    const verdict = decideHaw70WindowPeak({ ...input, sampled: sampled(), ceilingMiB: 192 });
    assert.deepEqual([verdict.verdict, verdict.instrument, verdict.pass, verdict.growthMiB],
      ['unavailable', 'unavailable', false, null], 'never a pass without a measurement');
    assert.match(verdict.reason, /\S/);
  }
  assert.throws(() => decideHaw70WindowPeak({ begin: ok, end: ok, sampled: sampled(), ceilingMiB: 0 }), /ceiling/);
});

test('each verdict is printed in fixed words with both bounds', () => {
  const base = { instrument: 'hwm-lifetime', upperGrowthMiB: 300, observedGrowthMiB: 40, reason: 'x' };
  assert.equal(describeHaw70WindowVerdict({ ...base, verdict: 'unproved' }),
    'UNPROVED upper +300.0MiB (hwm-lifetime, kernel-reported) observed +40.0MiB');
  assert.equal(describeHaw70WindowVerdict({ ...base, verdict: 'pass', instrument: 'hwm-reset', upperGrowthMiB: 12.25 }),
    'PASS upper +12.3MiB (hwm-reset, kernel-reported) observed +40.0MiB');
  assert.match(describeHaw70WindowVerdict({ ...base, verdict: 'fail' }), /^FAIL upper \+300\.0MiB/);
  assert.equal(describeHaw70WindowVerdict({ verdict: 'unavailable', reason: 'end absent:ENOENT' }),
    'UNMEASURED (end absent:ENOENT)');
});

test('a window resets, reads its start, samples on the parent\'s timer, stops once and decides', () => {
  let rss = 300 * MiB;
  let hwm = 380 * MiB;
  const writes = [];
  const fs = {
    readFileSync: (path) => {
      if (path === '/proc/40079/status') return status({ rss, hwm });
      if (path === '/proc/40079/smaps_rollup') return rollup({ rss });
      throw errno('ENOENT');
    },
    writeFileSync: (path, data) => { writes.push([path, data]); hwm = rss; },
  };
  let clock = 1_000;
  let ticker = null;
  const cleared = [];
  const timer = { unref: () => { timer.unrefd = true; } };
  const window = openHaw70ProcWindow(40079, {
    fs, now: () => clock,
    setInterval: (tick, ms) => { assert.equal(ms, HAW70_PROC_SAMPLE_MS); ticker = tick; return timer; },
    clearInterval: (handle) => { cleared.push(handle); },
  });
  assert.deepEqual(writes, [['/proc/40079/clear_refs', '5']]);
  assert.equal(window.reset, 'written');
  assert.deepEqual(window.begin, present({ rss: 300 * MiB, hwm: 300 * MiB, anon: 260 * MiB, file: 40 * MiB, shmem: 0 }));
  assert.equal(timer.unrefd, true, 'the sampler never keeps the parent alive');
  // The child grows and shrinks; one sample is late because the parent was busy.
  for (const [at, now] of [[1_020, 350], [1_040, 470], [1_400, 410]]) {
    clock = at;
    rss = now * MiB;
    hwm = Math.max(hwm, rss);
    ticker();
  }
  rss = 320 * MiB;
  clock = 1_420;
  const memory = closeHaw70ProcWindow(window, 192);
  assert.deepEqual(cleared, [timer]);
  assert.deepEqual(window.stop(), memory.sampled, 'a second stop neither reads nor clears again');
  assert.equal(cleared.length, 1);
  assert.deepEqual([memory.sampled.timerSamples, memory.sampled.closingSample], [3, 'present'],
    'the timer\'s reads are counted apart from the closing one');
  assert.equal(memory.sampled.maxRss, 470 * MiB);
  assert.equal(memory.sampled.maxHwm, 470 * MiB);
  assert.equal(memory.sampled.maxGapMs, 360);
  assert.deepEqual([memory.verdict, memory.instrument, memory.upper, memory.growthMiB], ['pass', 'hwm-reset', 470 * MiB, 170]);
  assert.equal(memory.rollupBegin.state, 'present');
  assert.equal(memory.rollupEnd.state, 'present');
  const line = describeHaw70ProcMemory(memory, 192);
  assert.match(line, /kernel-reported\) reset=written/);
  assert.match(line, /growth vs 192: PASS upper \+170\.0MiB \(hwm-reset, kernel-reported\) observed \+170\.0MiB;/);
  assert.match(line, /markShortfall=0\.00MiB;/);
  assert.match(line, /reads timer=3 closing=present maxRss=470\.0 maxHwm=470\.0MiB maxGap=360ms unreadable=0/);
});

test('a timer that never fired is reported, and a refused reset with an older high mark leaves the window unproved', () => {
  const fs = {
    readFileSync: (path) => (path.endsWith('/status') ? status({ rss: 300 * MiB, hwm: 600 * MiB }) : rollup({ rss: 300 * MiB })),
    writeFileSync: () => { throw errno('EACCES'); },
  };
  const window = openHaw70ProcWindow(40079, { fs, now: () => 0, setInterval: () => ({}), clearInterval: () => undefined });
  const memory = closeHaw70ProcWindow(window, 192);
  assert.deepEqual([memory.reset, memory.sampled.timerSamples, memory.sampled.closingSample], ['refused:EACCES', 0, 'present']);
  assert.deepEqual([memory.verdict, memory.pass], ['unproved', false]);
  assert.match(describeHaw70ProcMemory(memory, 192), /reset=refused:EACCES .* UNPROVED .* reads timer=0 closing=present/);
});

test('a process that exits mid-window yields an unmeasured verdict, printed without NaN', () => {
  let alive = true;
  const fs = {
    readFileSync: (path) => {
      if (!alive) throw errno('ENOENT');
      return path.endsWith('/status') ? status({ rss: 300 * MiB, hwm: 300 * MiB }) : rollup({ rss: 300 * MiB });
    },
    writeFileSync: () => undefined,
  };
  let ticker = null;
  const window = openHaw70ProcWindow(40079, { fs, now: () => 0, setInterval: (tick) => { ticker = tick; return {}; },
    clearInterval: () => undefined });
  alive = false;
  ticker();
  const memory = closeHaw70ProcWindow(window, 192);
  assert.deepEqual([memory.verdict, memory.instrument, memory.pass], ['unavailable', 'unavailable', false]);
  assert.match(memory.reason, /^end absent:ENOENT$/);
  assert.deepEqual([memory.sampled.timerSamples, memory.sampled.closingSample, memory.sampled.unreadable],
    [0, 'absent:ENOENT', 2]);
  const line = describeHaw70ProcMemory(memory, 192);
  assert.match(line, /UNMEASURED \(end absent:ENOENT\)/);
  assert.match(line, /rollup unavailable \(end absent:ENOENT\)/);
  assert.equal(/NaN|undefined/.test(line), false);
});
