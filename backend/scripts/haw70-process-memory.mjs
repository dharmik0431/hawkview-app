/**
 * A MEASURED PROCESS'S MEMORY, READ FROM OUTSIDE IT.
 *
 * The 1,001-tenant witness gates the candidate API process with the existing
 * RSS growth envelope. Until now that figure came from a 20 ms sampler running
 * INSIDE the measured process, beside a capture of every statement it sent: an
 * observer that is part of the measurement, and a sampler that cannot run
 * while the process's own event loop is busy (serializing a large response,
 * for instance). This module is the parent's instrument instead. It reads the
 * kernel's own accounting for the child -- /proc/<pid>/status for the resident
 * size (VmRSS), its peak (VmHWM, "peak resident set size") and the resident
 * split by kind, and smaps_rollup for dirty private and huge-page-backed
 * memory -- and keeps nothing inside the measured process.
 *
 * KERNEL-REPORTED, NOT EXACT. These are the kernel's counters as it reports
 * them; its own documentation says the RSS-related values are accounted
 * asynchronously and "may not be very precise"
 * (https://docs.kernel.org/filesystems/proc.html). No figure here is claimed
 * to be the exact physical resident size at any instant.
 *
 * A WINDOW'S VERDICT, AND WHAT DECIDED IT:
 *  - the window first writes 5 to /proc/<pid>/clear_refs, which the kernel
 *    documents as resetting the peak resident set size to the process's
 *    current value. The values 1-4, which clear page-reference and soft-dirty
 *    bits, are never written. The reset is not assumed from the write: VmHWM
 *    is read back beside VmRSS;
 *  - OBSERVED: the VmRSS values actually read inside the window -- at its
 *    start, by the parent's 20 ms timer, and at its close. Each is a LOWER
 *    bound on the window's peak, so an observed growth above the ceiling FAILS;
 *  - UPPER BOUND: VmHWM at the window's close, as the kernel reports it, covers
 *    every instant since the last reset, which precedes the window. A growth
 *    within the ceiling measured to it PASSES. Its scope is named:
 *    `hwm-reset` (the window began with VmHWM within a small slack of VmRSS,
 *    so the mark is the window's own), `hwm-rose` (the mark rose inside the
 *    window, so the window reached it), or `hwm-lifetime` (neither: an older,
 *    unchanged mark that may predate the window). The kernel documents VmHWM
 *    as the peak resident set size; that documented meaning, and nothing
 *    stronger, makes it an upper bound here. The close mark must cover every
 *    mark and VmRSS read the window saw. A SHORTFALL WITHIN THE ALLOWANCE
 *    (the same 4 MiB slack) is the kernel's own imprecise accounting -- a
 *    peak mark kept from an approximate count beside an exact current figure,
 *    for instance -- and only RAISES the bound to the largest mark or read;
 *    a shortfall beyond it contradicts the mark (another reset, or accounting
 *    that lowered it), so `hwm-lowered` bounds nothing and the window is
 *    UNPROVED unless an observed read already failed it;
 *  - a mark ABOVE the ceiling FAILS when it rose inside the window; when it is
 *    an older unchanged mark and nothing observed exceeded the ceiling, the
 *    window is UNPROVED -- never a pass, because an over-budget instant
 *    between two samples, below the old mark, would be invisible;
 *  - `unavailable`: the start or close read was absent or unknown. Never a pass.
 * The samples and the gaps between them are diagnostics: they can prove an
 * overage, never qualify a pass. Growth is measured from VmRSS at the start.
 *
 * Every read is classified present, absent (the process is gone) or unknown
 * (anything else), and only numbers and fixed words are ever printed.
 * Built on injectable file and timer seams, so the decisions are exercised by
 * nonconnecting controls.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';

export const HAW70_MIB = 1048576;
export const HAW70_PROC_STATUS_FIELDS = Object.freeze({
  rss: 'VmRSS', hwm: 'VmHWM', anon: 'RssAnon', file: 'RssFile', shmem: 'RssShmem',
});
export const HAW70_PROC_ROLLUP_FIELDS = Object.freeze({
  rss: 'Rss', privateDirty: 'Private_Dirty', anonHuge: 'AnonHugePages',
});
/**
 * The allowance for the kernel's imprecise accounting: how far VmHWM may sit
 * above VmRSS at a window's start and still name that window's own peak, and
 * how far the close mark may fall short of an earlier mark or read and still
 * bound the window (raised to that mark or read). It only ever raises a figure.
 */
export const HAW70_HWM_BASELINE_SLACK = 4 * HAW70_MIB;
export const HAW70_PROC_SAMPLE_MS = 20;

const realFs = { readFileSync, writeFileSync };
const errorCode = (error) => {
  const code = error !== null && typeof error === 'object' ? error.code : undefined;
  return typeof code === 'string' && /^[A-Z0-9_]{1,32}$/.test(code) ? code : 'unreadable';
};
const requirePid = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) throw new TypeError('a measured process needs a positive integer pid');
  return pid;
};

/** The named `Field:   N kB` lines of a /proc text, in bytes; unknown if any is missing. */
export function parseHaw70ProcFields(text, names) {
  const values = {};
  for (const [key, field] of Object.entries(names)) {
    const match = new RegExp(`^${field}:\\s+([0-9]+) kB$`, 'm').exec(typeof text === 'string' ? text : '');
    if (match === null) return { state: 'unknown', reason: `${field} absent` };
    values[key] = Number(match[1]) * 1024;
  }
  return { state: 'present', values };
}

export function readHaw70ProcFields(path, names, fs = realFs) {
  let text;
  try {
    text = fs.readFileSync(path, 'utf8');
  } catch (error) {
    const code = errorCode(error);
    return { state: code === 'ENOENT' || code === 'ESRCH' ? 'absent' : 'unknown', reason: code };
  }
  return parseHaw70ProcFields(text, names);
}

/** The kernel's transparent-huge-page policy: the bracketed mode, or why it is unknown. */
export function readHaw70TransparentHugePages(fs = realFs) {
  let text;
  try {
    text = fs.readFileSync('/sys/kernel/mm/transparent_hugepage/enabled', 'utf8');
  } catch (error) {
    return `unknown (${errorCode(error)})`;
  }
  return /\[([a-z]+)\]/.exec(String(text))?.[1] ?? 'unknown (unparsed)';
}

/** Reset the peak resident size to the present one. Returns `written` or `refused:<code>`. */
export function resetHaw70PeakResident(pid, fs = realFs) {
  const target = `/proc/${requirePid(pid)}/clear_refs`;
  try {
    fs.writeFileSync(target, '5');
    return 'written';
  } catch (error) {
    return `refused:${errorCode(error)}`;
  }
}

/**
 * THE VERDICT, from the window's start and close reads and the largest VmRSS
 * its timer read. Pure: every input is a value, so each branch is exercised by
 * a control. `verdict` is pass, fail, unproved or unavailable; `pass` is true
 * for pass alone.
 */
export function decideHaw70WindowPeak({ begin, end, sampled, ceilingMiB, slackBytes = HAW70_HWM_BASELINE_SLACK }) {
  if (!Number.isFinite(ceilingMiB) || ceilingMiB <= 0) throw new TypeError('the ceiling must be a positive number');
  const unavailable = (reason) => ({ verdict: 'unavailable', instrument: 'unavailable', reason, baseline: null,
    upper: null, observed: null, end: null, shortfallBytes: null, upperGrowthMiB: null, observedGrowthMiB: null,
    growthMiB: null, pass: false });
  if (begin?.state !== 'present') return unavailable(`start ${begin?.state ?? 'unread'}:${begin?.reason ?? 'none'}`);
  if (end?.state !== 'present') return unavailable(`end ${end?.state ?? 'unread'}:${end?.reason ?? 'none'}`);
  const start = begin.values;
  const close = end.values;
  const finite = (value) => (Number.isFinite(value) ? value : 0);
  // Every VmRSS read inside the window: a lower bound on its peak.
  const observed = Math.max(start.rss, close.rss, finite(sampled?.maxRss));
  // Every mark and read the kernel reported inside the window. The close mark
  // must cover them: a shortfall within the allowance is accounting skew and
  // only raises the bound; one beyond it leaves no bound at all.
  const reported = Math.max(start.hwm, finite(sampled?.maxHwm), observed);
  const shortfallBytes = Math.max(0, reported - close.hwm);
  const lowered = shortfallBytes > slackBytes;
  const upper = Math.max(close.hwm, reported);
  // A mark above the start's, at any read, was set inside the window.
  const rose = Math.max(close.hwm, finite(sampled?.maxHwm)) > start.hwm;
  const instrument = lowered ? 'hwm-lowered'
    : start.hwm - start.rss <= slackBytes ? 'hwm-reset' : rose ? 'hwm-rose' : 'hwm-lifetime';
  const growth = (bytes) => (bytes - start.rss) / HAW70_MIB;
  const upperGrowthMiB = growth(upper);
  const observedGrowthMiB = growth(observed);
  let verdict;
  let reason = null;
  let growthMiB;
  if (observedGrowthMiB > ceilingMiB) {
    verdict = 'fail';
    growthMiB = observedGrowthMiB;
    reason = 'a VmRSS read inside the window exceeded the ceiling';
  } else if (lowered) {
    verdict = 'unproved';
    growthMiB = null;
    reason = 'the kernel-reported peak at the close lies below an earlier mark or read by more than the'
      + ' accounting allowance, so it bounds nothing';
  } else if (upperGrowthMiB <= ceilingMiB) {
    verdict = 'pass';
    growthMiB = upperGrowthMiB;
  } else if (rose) {
    verdict = 'fail';
    growthMiB = upperGrowthMiB;
    reason = 'the kernel-reported peak rose inside the window above the ceiling';
  } else {
    verdict = 'unproved';
    growthMiB = null;
    reason = 'an older unchanged peak mark lies above the ceiling and no read inside the window exceeded it';
  }
  return { verdict, instrument, reason, baseline: start.rss, upper, observed, end: close.rss, shortfallBytes,
    upperGrowthMiB, observedGrowthMiB, growthMiB, pass: verdict === 'pass' };
}

/**
 * OPEN A WINDOW FROM OUTSIDE: reset the peak, read the start, and sample VmRSS
 * every 20 ms on the PARENT's timer. The timer's own reads are counted apart
 * from the one read taken at the close, and the largest gap between reads is
 * kept, because the parent also receives and parses the measured responses.
 */
export function openHaw70ProcWindow(pid, seams = {}) {
  const fs = seams.fs ?? realFs;
  const now = seams.now ?? (() => performance.now());
  const every = seams.setInterval ?? setInterval;
  const stopEvery = seams.clearInterval ?? clearInterval;
  requirePid(pid);
  const reset = resetHaw70PeakResident(pid, fs);
  const begin = readHaw70ProcFields(`/proc/${pid}/status`, HAW70_PROC_STATUS_FIELDS, fs);
  const rollupBegin = readHaw70ProcFields(`/proc/${pid}/smaps_rollup`, HAW70_PROC_ROLLUP_FIELDS, fs);
  const sampled = { timerSamples: 0, closingSample: 'not taken', maxRss: 0, maxHwm: 0, maxGapMs: 0, unreadable: 0,
    firstFailure: null };
  let last = now();
  const read = () => {
    const at = now();
    sampled.maxGapMs = Math.max(sampled.maxGapMs, at - last);
    last = at;
    const status = readHaw70ProcFields(`/proc/${pid}/status`, HAW70_PROC_STATUS_FIELDS, fs);
    if (status.state === 'present') {
      sampled.maxRss = Math.max(sampled.maxRss, status.values.rss);
      sampled.maxHwm = Math.max(sampled.maxHwm, status.values.hwm);
    } else {
      sampled.unreadable += 1;
      sampled.firstFailure ??= `${status.state}:${status.reason}`;
    }
    return status;
  };
  const timer = every(() => {
    if (read().state === 'present') sampled.timerSamples += 1;
  }, HAW70_PROC_SAMPLE_MS);
  timer?.unref?.();
  let stopped = false;
  return {
    pid, fs, reset, begin, rollupBegin,
    /** Stop the timer once, then take one closing read; later calls return the same record. */
    stop: () => {
      if (!stopped) {
        stopped = true;
        stopEvery(timer);
        const closing = read();
        sampled.closingSample = closing.state === 'present' ? 'present' : `${closing.state}:${closing.reason}`;
      }
      return sampled;
    },
  };
}

/** Close the window: stop sampling, read the end, and decide. */
export function closeHaw70ProcWindow(window, ceilingMiB) {
  const sampled = window.stop();
  const endRead = readHaw70ProcFields(`/proc/${window.pid}/status`, HAW70_PROC_STATUS_FIELDS, window.fs);
  const rollupEnd = readHaw70ProcFields(`/proc/${window.pid}/smaps_rollup`, HAW70_PROC_ROLLUP_FIELDS, window.fs);
  return { ...decideHaw70WindowPeak({ begin: window.begin, end: endRead, sampled, ceilingMiB }),
    reset: window.reset, begin: window.begin, endRead, rollupBegin: window.rollupBegin, rollupEnd, sampled };
}

const mib = (read, key) => (read?.state === 'present' && Number.isFinite(read.values[key])
  ? (read.values[key] / HAW70_MIB).toFixed(1) : 'n/a');
const signed = (value) => (value === null ? 'n/a' : `${value >= 0 ? '+' : ''}${value.toFixed(1)}MiB`);
const rollupText = (begin, end) => {
  if (begin?.state === 'present' && end?.state === 'present') {
    return `rollup rss ${mib(begin, 'rss')}->${mib(end, 'rss')}`
      + ` privateDirty ${mib(begin, 'privateDirty')}->${mib(end, 'privateDirty')}`
      + ` anonHuge ${mib(begin, 'anonHuge')}->${mib(end, 'anonHuge')}MiB`;
  }
  const part = (label, read) => (read?.state === 'present' ? [] : [`${label} ${read?.state}:${read?.reason}`]);
  return `rollup unavailable (${[...part('start', begin), ...part('end', end)].join(', ')})`;
};

/** The verdict alone, in fixed words: `PASS upper +x`, `FAIL observed +y`, `UNPROVED ...`, `UNMEASURED (...)`. */
export function describeHaw70WindowVerdict(memory) {
  if (memory.verdict === 'unavailable') return `UNMEASURED (${memory.reason})`;
  const bounds = `upper ${signed(memory.upperGrowthMiB)} (${memory.instrument}, kernel-reported)`
    + ` observed ${signed(memory.observedGrowthMiB)}`;
  return `${memory.verdict.toUpperCase()} ${bounds}`;
}

/** One bounded line: numbers and fixed words only. */
export function describeHaw70ProcMemory(memory, ceilingMiB) {
  return `process (parent, /proc, kernel-reported) reset=${memory.reset}`
    + ` start rss=${mib(memory.begin, 'rss')} hwm=${mib(memory.begin, 'hwm')}MiB;`
    + ` end rss=${mib(memory.endRead, 'rss')} hwm=${mib(memory.endRead, 'hwm')}MiB;`
    + ` growth vs ${ceilingMiB}: ${describeHaw70WindowVerdict(memory)};`
    + ` markShortfall=${memory.shortfallBytes === null ? 'n/a' : `${(memory.shortfallBytes / HAW70_MIB).toFixed(2)}MiB`};`
    + ` anon ${mib(memory.begin, 'anon')}->${mib(memory.endRead, 'anon')}`
    + ` file ${mib(memory.begin, 'file')}->${mib(memory.endRead, 'file')}`
    + ` shmem ${mib(memory.begin, 'shmem')}->${mib(memory.endRead, 'shmem')}MiB;`
    + ` ${rollupText(memory.rollupBegin, memory.rollupEnd)};`
    + ` reads timer=${memory.sampled.timerSamples} closing=${memory.sampled.closingSample}`
    + ` maxRss=${(memory.sampled.maxRss / HAW70_MIB).toFixed(1)}`
    + ` maxHwm=${(memory.sampled.maxHwm / HAW70_MIB).toFixed(1)}MiB maxGap=${memory.sampled.maxGapMs.toFixed(0)}ms`
    + ` unreadable=${memory.sampled.unreadable}`;
}
