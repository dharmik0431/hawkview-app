/**
 * THE ACTUAL CRON REQUESTER, AS ITS OWN PROCESS, FROM RELEASED BYTES.
 *
 * Production's cron service runs `node scripts/trigger-scheduled-sync.mjs`
 * from the runtime image (render.yaml, backend/Dockerfile). Its two files are
 * materialized here from the RELEASED commit's Git blobs, and refused unless
 * the candidate commit carries the identical blobs -- so one run of these
 * bytes is, by identity, both the released and the candidate requester. The
 * written bytes are re-hashed as Git blobs, so the file that runs is the blob
 * that was named.
 *
 * The child gets a CLOSED environment: the target URL, the shared secret, the
 * one trust anchor for the loopback TLS endpoint, PATH and TZ. Nothing else --
 * no NODE_OPTIONS, no preload, no TLS override. Its own HTTPS check, its own
 * certificate validation, its own single POST, budget, size cap and summary
 * are what run.
 */

import { spawn as realSpawn, spawnSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { haw70WitnessTlsTopology, HAW70_TLS_HOST } from './haw70-loopback-tls.mjs';
import { requireHaw70WitnessAdmission } from './haw70-mixed-version-target.mjs';

/** The two files the cron image ships, by the names the entry imports. */
export const HAW70_CRON_FILES = Object.freeze(['trigger-scheduled-sync.mjs', 'scheduled-sync-trigger.mjs']);
export const HAW70_CRON_ENTRY = HAW70_CRON_FILES[0];
/**
 * TWO BOUNDS, APPLIED IN THIS ORDER. Raw output is collected whole up to
 * HAW70_CRON_RAW_LIMIT and redacted WHOLE; only then is the retained text cut
 * to HAW70_CRON_OUTPUT_LIMIT. A stream that exceeds the raw limit is
 * DISCARDED, not cut, because a cut taken before the scrub could leave a
 * fragment of the scheduler secret that the scrub would have matched whole.
 * Every discard and every cut is reported, including a cut caused by a single
 * chunk with nothing after it.
 */
export const HAW70_CRON_RAW_LIMIT = 1024 * 1024;
export const HAW70_CRON_OUTPUT_LIMIT = 64 * 1024;
/** The scheduled route, as the API serves it. */
export const HAW70_CRON_ROUTE = '/api/internal/sync/due-tenants';
/** The requester's own transport budget is four minutes; one more to exit. */
export const HAW70_CRON_TIMEOUT_MS = 5 * 60 * 1000;

const gitBlobId = (bytes) => createHash('sha1')
  .update(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes])).digest('hex');

/** Real Git, against the actual checkout. Returns null for a missing object. */
export function realHaw70Git(repositoryRoot) {
  const run = (args, encoding) => spawnSync('/usr/bin/git', ['-C', repositoryRoot, ...args],
    { encoding, maxBuffer: 4 * 1024 * 1024 });
  return {
    blobId(commit, path) {
      const result = run(['rev-parse', '--verify', '--quiet', `${commit}:${path}`], 'utf8');
      return result.status === 0 ? result.stdout.trim() : null;
    },
    blob(id) {
      const result = run(['cat-file', 'blob', id], 'buffer');
      if (result.status !== 0) throw new Error(`git cat-file failed for ${id}`);
      return result.stdout;
    },
  };
}

/**
 * @param input.releasedCommit   the released commit, 40 hex.
 * @param input.candidateCommit  the candidate commit, 40 hex.
 * @param input.scratchParent    an existing directory owned by the witness.
 * @param input.git              realHaw70Git(repositoryRoot) outside the controls.
 */
export function materializeHaw70CronRequester({ releasedCommit, candidateCommit, scratchParent, git }) {
  for (const commit of [releasedCommit, candidateCommit]) {
    if (!/^[0-9a-f]{40}$/.test(commit ?? '')) throw new Error('commits must be full object ids');
  }
  const files = [];
  for (const name of HAW70_CRON_FILES) {
    const path = `backend/scripts/${name}`;
    const released = git.blobId(releasedCommit, path);
    const candidate = git.blobId(candidateCommit, path);
    if (released === null) throw new Error(`HAW70_CRON_RELEASED_MISSING: ${path}`);
    if (candidate !== released) {
      throw new Error(`HAW70_CRON_BYTES_DIFFER: ${path} is ${released} released and ${candidate ?? 'absent'} candidate`);
    }
    const bytes = Buffer.from(git.blob(released));
    if (gitBlobId(bytes) !== released) throw new Error(`HAW70_CRON_BLOB_MISMATCH: ${path}`);
    files.push({ name, path, blob: released, bytes });
  }
  mkdirSync(scratchParent, { recursive: true });
  const root = mkdtempSync(join(scratchParent, 'haw70-cron-'));
  const scripts = join(root, 'scripts');
  mkdirSync(scripts, { mode: 0o700 });
  const identity = [];
  for (const file of files) {
    const target = join(scripts, file.name);
    writeFileSync(target, file.bytes, { mode: 0o400, flag: 'wx' });
    const written = readFileSync(target);
    if (gitBlobId(written) !== file.blob) throw new Error(`HAW70_CRON_WRITE_MISMATCH: ${file.name}`);
    identity.push({ name: file.name, path: file.path, blob: file.blob, bytes: written.length,
      sha256: createHash('sha256').update(written).digest('hex') });
  }
  return Object.freeze({
    root,
    entry: join(scripts, HAW70_CRON_ENTRY),
    identity: Object.freeze({ releasedCommit, candidateCommit, identicalAtBoth: true, files: identity }),
  });
}

// console.log prints the object through util.inspect, across lines when long.
const SUMMARY = /^Scheduled synchronization completed\. \{\s*outcome: '([A-Z_]+)',\s*due: (\d+),\s*succeeded: (\d+),\s*partial: (\d+),\s*failed: (\d+),\s*skipped: (\d+)\s*\}$/m;

/** The requester's own printed summary, or null when it printed none. */
export function readHaw70CronSummary(stdout) {
  const match = SUMMARY.exec(stdout);
  if (!match) return null;
  const [, outcome, due, succeeded, partial, failed, skipped] = match;
  return { outcome, due: Number(due), succeeded: Number(succeeded), partial: Number(partial),
    failed: Number(failed), skipped: Number(skipped) };
}

const redact = (text, secrets) => {
  let out = text;
  for (const secret of secrets) if (secret.length > 0) out = out.split(secret).join('[redacted]');
  return out;
};

/** The registered target, admitted by the caller and re-checked before the spawn. */
export { requireHaw70WitnessAdmission };

/** The one URL the requester is given: the declared loopback TLS endpoint. */
export function haw70CronTargetUrl(env = process.env) {
  return `https://${HAW70_TLS_HOST}:${haw70WitnessTlsTopology(env).tls}${HAW70_CRON_ROUTE}`;
}

/**
 * Run the materialized requester once and report the process as it ended.
 *
 * @param input.admission    the registered target, from the witness's own
 *                           admission: it must be one the guard issued, and
 *                           the guard is re-run before the spawn.
 * @param input.actualCheckout  `{ head, tree }` re-read from Git by the caller,
 *                           compared again at invocation (optional).
 * @param input.trustAnchor  `{ path, fingerprint256 }` of the isolated CA the
 *                           endpoint presents -- the file must hold exactly
 *                           that one certificate -- or null for the
 *                           untrusting negative control.
 */
export function runHaw70CronRequester({ admission, actualCheckout, entry, sharedSecret, trustAnchor,
  env = process.env, spawn = realSpawn, execPath = process.execPath, timeoutMs = HAW70_CRON_TIMEOUT_MS,
  now = () => Date.now(), readFile = readFileSync }) {
  // Issued by the target guard in this process and re-run now; with the
  // checkout the caller re-read from Git when it supplies one.
  const admitted = requireHaw70WitnessAdmission(admission, { actualCheckout });
  if (typeof sharedSecret !== 'string' || sharedSecret.length < 32) throw new Error('the scheduler secret is required');
  const targetUrl = haw70CronTargetUrl(env);
  let anchor = null;
  if (trustAnchor !== null) {
    const pem = String(readFile(trustAnchor?.path ?? '', 'utf8'));
    const count = (pem.match(/-----BEGIN CERTIFICATE-----/g) ?? []).length;
    let fingerprint = null;
    try { fingerprint = new X509Certificate(pem).fingerprint256; } catch { fingerprint = null; }
    if (count !== 1 || fingerprint === null || fingerprint !== trustAnchor.fingerprint256) {
      throw new Error('HAW70_CRON_TRUST_ANCHOR_MISMATCH');
    }
    anchor = { path: trustAnchor.path, fingerprint256: fingerprint };
  }
  const childEnv = { PATH: '/usr/bin:/bin', TZ: 'UTC', SCHEDULER_TARGET_URL: targetUrl,
    SCHEDULER_SHARED_SECRET: sharedSecret };
  if (anchor !== null) childEnv.NODE_EXTRA_CA_CERTS = anchor.path;
  const startedAt = now();
  const child = spawn(execPath, [entry], { cwd: dirname(entry), env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  const streams = { stdout: { chunks: [], bytes: 0, discarded: false }, stderr: { chunks: [], bytes: 0, discarded: false } };
  const keep = (name) => (chunk) => {
    const stream = streams[name];
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    stream.bytes += bytes.length;
    if (stream.discarded) return;
    if (stream.bytes > HAW70_CRON_RAW_LIMIT) { stream.discarded = true; stream.chunks = []; return; }
    stream.chunks.push(bytes);
  };
  child.stdout.on('data', keep('stdout'));
  child.stderr.on('data', keep('stderr'));
  // Redacted WHOLE, then bounded; a discarded stream retains nothing.
  const settle = (name) => {
    const stream = streams[name];
    if (stream.discarded) return { text: '', full: null, bytes: stream.bytes, cut: false, discarded: true };
    const full = redact(Buffer.concat(stream.chunks).toString('utf8'), [sharedSecret]);
    const cut = full.length > HAW70_CRON_OUTPUT_LIMIT;
    return { text: cut ? full.slice(0, HAW70_CRON_OUTPUT_LIMIT) : full, full, bytes: stream.bytes, cut, discarded: false };
  };
  return new Promise((resolveRun) => {
    let timedOut = false;
    let done = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    const finish = (code, signal, spawnError) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const stdout = settle('stdout');
      const stderr = settle('stderr');
      resolveRun({
        admission: { kind: admitted.kind, checkoutTree: admitted.checkoutTree, candidateCommit: admitted.candidateCommit ?? null },
        target: { url: targetUrl },
        pid: child.pid ?? null,
        execPath,
        nodeVersion: execPath === process.execPath ? process.version : null,
        code, signal, timedOut,
        // 'close' means the process exited AND its stdio closed; an 'error'
        // before any process existed is a spawn failure, not a close.
        closed: spawnError === undefined,
        spawnError: spawnError === undefined ? null : String(spawnError.code ?? spawnError.message),
        durationMs: now() - startedAt,
        stdout: stdout.text,
        stderr: stderr.text,
        output: {
          rawLimit: HAW70_CRON_RAW_LIMIT, retainedLimit: HAW70_CRON_OUTPUT_LIMIT,
          stdoutBytes: stdout.bytes, stderrBytes: stderr.bytes,
          stdoutCut: stdout.cut, stderrCut: stderr.cut,
          stdoutDiscarded: stdout.discarded, stderrDiscarded: stderr.discarded,
        },
        trustAnchor: anchor === null ? null : anchor.fingerprint256,
        // Parsed from the whole redacted stdout, never from the cut copy.
        summary: stdout.full === null ? null : readHaw70CronSummary(stdout.full),
      });
    };
    child.once('error', (error) => finish(null, null, error));
    child.once('close', (code, signal) => finish(code, signal));
  });
}
