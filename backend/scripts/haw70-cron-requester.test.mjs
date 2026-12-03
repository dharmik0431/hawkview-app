// Nonconnecting controls for the cron requester harness. Git is read, files
// are written to a private temporary directory, and the process is a double:
// the real requester runs only in the registered confined witness.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { format } from 'node:util';
import {
  HAW70_CRON_FILES, HAW70_CRON_OUTPUT_LIMIT, HAW70_CRON_RAW_LIMIT, haw70CronTargetUrl, materializeHaw70CronRequester,
  readHaw70CronSummary, realHaw70Git, requireHaw70WitnessAdmission, runHaw70CronRequester,
} from './haw70-cron-requester.mjs';
import { createHaw70LoopbackCertificate } from './haw70-loopback-tls.mjs';
import { assertHaw70MixedVersionWitnessTarget } from './haw70-mixed-version-target.mjs';
import { summarizeScheduledSyncResult } from './scheduled-sync-trigger.mjs';

const RELEASED = '8acedbf42fffa9e9933d454280a7567589c33507';
const CANDIDATE = 'e40c8262a50fa4954b5cb9cd39f4798f5f062f4c';
const blobId = (bytes) => createHash('sha1').update(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes])).digest('hex');

function fakeGit(files) {
  const objects = new Map();
  const trees = new Map();
  for (const [commit, entries] of Object.entries(files)) {
    for (const [path, text] of Object.entries(entries)) {
      const bytes = Buffer.from(text);
      const id = blobId(bytes);
      objects.set(id, bytes);
      trees.set(`${commit}:${path}`, id);
    }
  }
  return { blobId: (commit, path) => trees.get(`${commit}:${path}`) ?? null, blob: (id) => objects.get(id) };
}

const both = (text) => Object.fromEntries(HAW70_CRON_FILES.map((name) => [`backend/scripts/${name}`, `${text}:${name}`]));

test('the requester is materialized from released blobs only when the candidate carries the same blobs', (context) => {
  const scratch = mkdtempSync(join(tmpdir(), 'haw70-cron-test-'));
  context.after(() => rmSync(scratch, { recursive: true, force: true }));
  const git = fakeGit({ [RELEASED]: both('same'), [CANDIDATE]: both('same') });
  const cron = materializeHaw70CronRequester({ releasedCommit: RELEASED, candidateCommit: CANDIDATE, scratchParent: scratch, git });
  assert.equal(cron.entry, join(cron.root, 'scripts', 'trigger-scheduled-sync.mjs'));
  assert.equal(cron.identity.identicalAtBoth, true);
  assert.deepEqual(cron.identity.files.map((file) => file.name), [...HAW70_CRON_FILES]);
  for (const file of cron.identity.files) {
    assert.equal(file.blob, blobId(Buffer.from(`same:${file.name}`)));
    assert.equal(statSync(join(cron.root, 'scripts', file.name)).mode & 0o777, 0o400);
  }

  const differ = fakeGit({ [RELEASED]: both('old'), [CANDIDATE]: both('new') });
  assert.throws(() => materializeHaw70CronRequester({ releasedCommit: RELEASED, candidateCommit: CANDIDATE,
    scratchParent: scratch, git: differ }), /HAW70_CRON_BYTES_DIFFER/);
  const lying = { blobId: () => 'f'.repeat(40), blob: () => Buffer.from('not that blob') };
  assert.throws(() => materializeHaw70CronRequester({ releasedCommit: RELEASED, candidateCommit: CANDIDATE,
    scratchParent: scratch, git: lying }), /HAW70_CRON_BLOB_MISMATCH/);
  assert.throws(() => materializeHaw70CronRequester({ releasedCommit: 'HEAD', candidateCommit: CANDIDATE,
    scratchParent: scratch, git }), /full object ids/);
});

test('the actual repository carries identical requester blobs at the released and the e40 candidate commits', (context) => {
  const repositoryRoot = resolve(import.meta.dirname, '..', '..');
  const git = realHaw70Git(repositoryRoot);
  if (git.blobId(RELEASED, 'backend/scripts/trigger-scheduled-sync.mjs') === null) {
    context.skip('the released commit is not in this object store');
    return;
  }
  const scratch = mkdtempSync(join(tmpdir(), 'haw70-cron-real-'));
  context.after(() => rmSync(scratch, { recursive: true, force: true }));
  const cron = materializeHaw70CronRequester({ releasedCommit: RELEASED, candidateCommit: CANDIDATE, scratchParent: scratch, git });
  assert.equal(cron.identity.files.length, 2);
});

test('the summary parser reads exactly what the released requester prints', () => {
  for (const result of [{ due: 1, succeeded: 0, partial: 1, failed: 0, skipped: 0 },
    { due: 10_000, succeeded: 10_000, partial: 0, failed: 0, skipped: 0 }]) {
    // console.log formats its arguments with util.format: the same text.
    const printed = `${format('Scheduled synchronization completed.', summarizeScheduledSyncResult(result))}\n`;
    assert.deepEqual(readHaw70CronSummary(printed), { outcome: 'COMPLETED', ...result });
  }
  assert.equal(readHaw70CronSummary('Scheduled synchronization could not reach the API.'), null);
});

function fakeSpawn(behaviour) {
  const calls = [];
  const spawn = (execPath, args, options) => {
    const child = new EventEmitter();
    child.pid = 4242;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = (signal) => { child.killed = signal; setImmediate(() => child.emit('close', null, signal)); };
    calls.push({ execPath, args, options, child });
    setImmediate(() => behaviour(child));
    return child;
  };
  return { spawn, calls };
}

const TREE = 'a'.repeat(40);
const REF = 'refs/heads/codex/haw70-final';
/** A qualifying hosted environment, as the confined step presents it. */
const hostedEnvironment = () => ({
  CI: 'true', GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted', RUNNER_OS: 'Linux',
  GITHUB_REPOSITORY: 'dharmik0431/hawkview-app', GITHUB_SERVER_URL: 'https://github.com',
  GITHUB_API_URL: 'https://api.github.com', GITHUB_WORKFLOW: 'Required quality gates',
  GITHUB_JOB: 'backend-quality', GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF_TYPE: 'branch',
  GITHUB_REF: REF, GITHUB_WORKFLOW_REF: `dharmik0431/hawkview-app/.github/workflows/quality-gates.yml@${REF}`,
  GITHUB_RUN_ID: '46745833088', GITHUB_RUN_ATTEMPT: '1', GITHUB_SHA: CANDIDATE, GITHUB_WORKFLOW_SHA: CANDIDATE,
  HAWKVIEW_CI_MIGRATION_PROFILE: 'fresh', HAWKVIEW_RUN_DATABASE_INTEGRATION_TESTS: '1',
  HAWKVIEW_CI_DISPOSABLE_POSTGRES: '1', HAWKVIEW_HAW70_MIXED_VERSION_WITNESS: '1', HAWKVIEW_HAW70_EGRESS_ENFORCED: '1',
  HAWKVIEW_HAW70_RELEASED_COMMIT: RELEASED, TZ: 'UTC',
  DATABASE_URL: 'postgresql://hawkview_ci:hawkview_ci@127.0.0.1:5432/hawkview_ci',
});
/** An admission the target guard actually ISSUED; a literal with its fields is refused. */
const admit = (environment = hostedEnvironment()) => assertHaw70MixedVersionWitnessTarget({ environment,
  expectedCandidateCommit: CANDIDATE, expectedReleasedCommit: RELEASED, actualCheckout: { head: CANDIDATE, tree: TREE },
  materializedOldBuild: { releasedCommit: RELEASED, schemaSha256: 'd'.repeat(64), generatedClientFileCount: 72,
    generatedClientByteTotal: 7_307_240 } });
const ADMISSION = admit();
const ENV = Object.freeze({ HAW70_WITNESS_API_PORT: '38080', HAW70_WITNESS_JWKS_PORT: '38081',
  HAW70_WITNESS_CANDIDATE_API_PORT: '38082', HAW70_WITNESS_TLS_PORT: '38083' });
const anchorFile = () => {
  const certificate = createHaw70LoopbackCertificate();
  return { certificate, readFile: (path) => { assert.equal(path, '/scratch/ca.pem'); return certificate.certPem; },
    trustAnchor: { path: '/scratch/ca.pem', fingerprint256: certificate.fingerprint256 } };
};

test('nothing is spawned without the registered admission, the declared URL and the exact trust anchor', () => {
  const secret = 'haw70-secret-0123456789abcdef0123456789';
  const { spawn, calls } = fakeSpawn(() => {});
  const { readFile, trustAnchor } = anchorFile();
  const base = { admission: ADMISSION, entry: '/x/scripts/trigger-scheduled-sync.mjs', sharedSecret: secret,
    trustAnchor, env: ENV, spawn, readFile };
  // ADMITTED, THEN CHANGED: the guard is re-run at invocation against the
  // environment as it is then, so a variable added or redirected afterwards
  // refuses; and a checkout re-read from Git must still be the admitted one.
  const drifted = hostedEnvironment();
  const driftedAdmission = admit(drifted);
  drifted.NODE_OPTIONS = '--require /tmp/preload.cjs';
  const moved = hostedEnvironment();
  const movedAdmission = admit(moved);
  moved.DATABASE_URL = 'postgresql://hawkview_ci:hawkview_ci@127.0.0.1:5432/hawkview_ci?host=elsewhere';
  for (const [label, change, pattern] of [
    ['no admission', { admission: undefined }, /NOT_ADMITTED/],
    ['unqualified', { admission: { ...ADMISSION, qualified: false } }, /NOT_ADMITTED/],
    ['another kind', { admission: { ...ADMISSION, kind: 'haw70-upgrade-target-v1' } }, /NOT_ADMITTED/],
    ['a shape-identical literal the guard never issued', { admission: { ...ADMISSION } }, /NOT_ADMITTED/],
    ['a preload added after admission', { admission: driftedAdmission }, /NOT_ADMITTED/],
    ['the database redirected after admission', { admission: movedAdmission }, /NOT_ADMITTED/],
    ['a re-read checkout on another tree', { actualCheckout: { head: CANDIDATE, tree: 'b'.repeat(40) } }, /NOT_ADMITTED/],
    ['a re-read checkout at another head', { actualCheckout: { head: RELEASED, tree: TREE } }, /NOT_ADMITTED/],
    ['short secret', { sharedSecret: 'short' }, /secret/],
    ['undeclared TLS port', { env: { ...ENV, HAW70_WITNESS_TLS_PORT: undefined } }, /declare/],
    ['another anchor', { trustAnchor: { ...trustAnchor, fingerprint256: 'AA:BB' } }, /TRUST_ANCHOR_MISMATCH/],
    ['two certificates in the file', { readFile: () => readFile('/scratch/ca.pem').repeat(2) }, /TRUST_ANCHOR_MISMATCH/],
    ['not a certificate', { readFile: () => 'nothing' }, /TRUST_ANCHOR_MISMATCH/],
  ]) {
    assert.throws(() => runHaw70CronRequester({ ...base, ...change }), pattern, label);
  }
  assert.equal(calls.length, 0, 'every refusal happened before a process existed');
  assert.equal(haw70CronTargetUrl(ENV), 'https://127.0.0.1:38083/api/internal/sync/due-tenants');
  for (const change of [{ checkoutTree: 'HEAD' }, { connection: 'postgresql://elsewhere/db' }, { profile: 'haw70-upgrade' },
    { releasedCommit: undefined }]) {
    assert.throws(() => requireHaw70WitnessAdmission({ ...ADMISSION, ...change }), /NOT_ADMITTED/, JSON.stringify(change));
  }
  // The issued admission itself passes, with or without a re-read checkout.
  assert.equal(requireHaw70WitnessAdmission(ADMISSION), ADMISSION);
  assert.equal(requireHaw70WitnessAdmission(ADMISSION, { actualCheckout: { head: CANDIDATE, tree: TREE } }), ADMISSION);
});

test('the requester runs with a closed environment, its secret scrubbed whole and its own summary read', async () => {
  const secret = 'haw70-secret-0123456789abcdef0123456789';
  const { readFile, trustAnchor, certificate } = anchorFile();
  const { spawn, calls } = fakeSpawn((child) => {
    child.stdout.write(`${format('Scheduled synchronization completed.', summarizeScheduledSyncResult({ due: 1, partial: 1 }))}\n`);
    // THE SECRET ARRIVES SPLIT ACROSS TWO CHUNKS: a per-chunk scrub misses it.
    child.stderr.write(`echo ${secret.slice(0, 10)}`);
    child.stderr.write(`${secret.slice(10)}\n`);
    child.emit('close', 0, null);
  });
  const run = await runHaw70CronRequester({ admission: ADMISSION, entry: '/scratch/haw70-cron-x/scripts/trigger-scheduled-sync.mjs',
    sharedSecret: secret, trustAnchor, env: ENV, spawn, readFile, execPath: '/usr/bin/node' });
  assert.deepEqual(Object.keys(calls[0].options.env).sort(),
    ['NODE_EXTRA_CA_CERTS', 'PATH', 'SCHEDULER_SHARED_SECRET', 'SCHEDULER_TARGET_URL', 'TZ']);
  assert.equal(calls[0].options.env.SCHEDULER_TARGET_URL, 'https://127.0.0.1:38083/api/internal/sync/due-tenants');
  assert.equal(calls[0].options.env.NODE_EXTRA_CA_CERTS, '/scratch/ca.pem');
  assert.deepEqual(calls[0].args, ['/scratch/haw70-cron-x/scripts/trigger-scheduled-sync.mjs']);
  assert.equal(calls[0].options.cwd, '/scratch/haw70-cron-x/scripts');
  assert.equal(run.code, 0);
  assert.equal(run.closed, true);
  assert.equal(run.trustAnchor, certificate.fingerprint256);
  assert.deepEqual(run.admission, { kind: ADMISSION.kind, checkoutTree: ADMISSION.checkoutTree, candidateCommit: CANDIDATE });
  assert.deepEqual(run.summary, { outcome: 'COMPLETED', due: 1, succeeded: 0, partial: 1, failed: 0, skipped: 0 });
  assert.equal(JSON.stringify(run).includes(secret), false, 'the secret is absent from the stored result');
  assert.equal(JSON.stringify(run).includes(secret.slice(10)), false, 'and so is every fragment of it');
  assert.equal(run.stderr, 'echo [redacted]\n');
  assert.deepEqual([run.output.stdoutCut, run.output.stderrCut, run.output.stdoutDiscarded, run.output.stderrDiscarded],
    [false, false, false, false]);

  // The untrusting negative control: no anchor is passed at all.
  const untrusting = fakeSpawn((child) => { child.emit('close', 1, null); });
  const refused = await runHaw70CronRequester({ admission: ADMISSION, entry: '/x/scripts/trigger-scheduled-sync.mjs',
    sharedSecret: secret, trustAnchor: null, env: ENV, spawn: untrusting.spawn });
  assert.equal('NODE_EXTRA_CA_CERTS' in untrusting.calls[0].options.env, false);
  assert.equal(refused.trustAnchor, null);
  assert.equal(refused.summary, null);

  // A child that never exits is killed at the bound and says so.
  const hung = fakeSpawn(() => {});
  const killed = await runHaw70CronRequester({ admission: ADMISSION, entry: '/x/scripts/trigger-scheduled-sync.mjs',
    sharedSecret: secret, trustAnchor: null, env: ENV, spawn: hung.spawn, timeoutMs: 5 });
  assert.equal(killed.timedOut, true);
  assert.equal(hung.calls[0].child.killed, 'SIGKILL');
});

test('output is redacted whole before it is bounded, a single oversized chunk is flagged, and a flood is discarded', async () => {
  const secret = 'haw70-secret-0123456789abcdef0123456789';
  // ONE chunk past the retained bound, with the secret straddling the cut
  // point and nothing written after it.
  const straddle = `${'x'.repeat(HAW70_CRON_OUTPUT_LIMIT - 5)}${secret}tail`;
  const single = fakeSpawn((child) => { child.stderr.write(straddle); child.emit('close', 1, null); });
  const one = await runHaw70CronRequester({ admission: ADMISSION, entry: '/x/scripts/trigger-scheduled-sync.mjs',
    sharedSecret: secret, trustAnchor: null, env: ENV, spawn: single.spawn });
  assert.equal(one.output.stderrCut, true, 'a cut from one chunk is reported');
  assert.equal(one.stderr.length, HAW70_CRON_OUTPUT_LIMIT);
  assert.equal(one.stderr.includes(secret.slice(0, 5)), false, 'no prefix of the secret survives the cut');
  assert.ok(one.stderr.endsWith('[reda'), 'the cut falls inside the replacement, not inside the secret');

  // Past the raw bound the stream is discarded whole, and says so.
  const flood = fakeSpawn((child) => {
    for (let written = 0; written <= HAW70_CRON_RAW_LIMIT; written += 64 * 1024) child.stdout.write('y'.repeat(64 * 1024));
    child.stdout.write(secret);
    child.emit('close', 0, null);
  });
  const big = await runHaw70CronRequester({ admission: ADMISSION, entry: '/x/scripts/trigger-scheduled-sync.mjs',
    sharedSecret: secret, trustAnchor: null, env: ENV, spawn: flood.spawn });
  assert.equal(big.output.stdoutDiscarded, true);
  assert.equal(big.stdout, '');
  assert.ok(big.output.stdoutBytes > HAW70_CRON_RAW_LIMIT);
  assert.equal(big.summary, null, 'a discarded stream yields no summary');
  assert.equal(JSON.stringify(big).includes(secret), false);
});
