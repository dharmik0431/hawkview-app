// Nonconnecting controls for the revert's released migration step. Git is
// read and files are written to a private temporary directory; the deploy
// itself is a double here and runs only in the registered confined witness.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { assertHaw70MixedVersionWitnessTarget } from './haw70-mixed-version-target.mjs';
import {
  HAW70_RELEASED_DEPLOY_CONFIG, materializeHaw70ReleasedMigrations, realHaw70MigrationTree,
  runHaw70ReleasedMigrateDeploy, verifyHaw70ReleasedDeployInputs,
} from './haw70-released-migrations.mjs';

const RELEASED = '8acedbf42fffa9e9933d454280a7567589c33507';
const CANDIDATE = 'e40c8262a50fa4954b5cb9cd39f4798f5f062f4c';
const TREE = 'b'.repeat(40);
const URL_ = 'postgresql://hawkview_ci:hawkview_ci@127.0.0.1:5432/hawkview_ci';
const blobId = (bytes) => createHash('sha1').update(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes])).digest('hex');

const CONFIG = Object.freeze({
  'backend/prisma.config.ts': "import 'dotenv/config'\nexport default {}\n",
  'backend/prisma/schema.prisma': 'datasource db { provider = "postgresql" }\n',
  'backend/tsconfig.json': '{ "compilerOptions": {} }\n',
});
const MIGRATIONS = Object.freeze({
  'migration_lock.toml': 'provider = "postgresql"\n',
  '20260101000000_first/migration.sql': 'SELECT 1;\n',
  '20260102000000_second/migration.sql': 'SELECT 2;\n',
});

/** A released commit's tree, listed the way `git ls-tree -r` lists it, plus the checkout. */
function fakeTree(migrations = MIGRATIONS, config = CONFIG, checkout = { head: CANDIDATE, tree: TREE }) {
  const objects = new Map();
  const entries = [...Object.entries(config),
    ...Object.entries(migrations).map(([path, text]) => [`backend/prisma/migrations/${path}`, text])]
    .map(([path, text]) => {
      const bytes = Buffer.from(text);
      const id = blobId(bytes);
      objects.set(id, bytes);
      return { mode: '100644', type: 'blob', id, path };
    });
  return {
    checkout: () => ({ ...checkout }),
    list: (commit, paths = ['backend/prisma/migrations/']) => {
      assert.equal(commit, RELEASED);
      return entries.filter((entry) => paths.some((prefix) => entry.path === prefix || entry.path.startsWith(prefix)));
    },
    blob: (id) => objects.get(id),
  };
}

/** The app root as the released app materializer leaves it: config staged, then migrations materialized. */
function stage(parent, label, tree = fakeTree()) {
  const appRoot = join(parent, label);
  mkdirSync(join(appRoot, 'prisma'), { recursive: true });
  for (const { source, staged } of HAW70_RELEASED_DEPLOY_CONFIG) {
    const entry = tree.list(RELEASED, [source])[0];
    writeFileSync(join(appRoot, staged), tree.blob(entry.id));
  }
  const receipt = materializeHaw70ReleasedMigrations({ releasedCommit: RELEASED, appRoot, tree });
  return { appRoot, receipt, tree };
}

const REF = 'refs/heads/codex/haw70-final';
const hostedEnvironment = () => ({
  CI: 'true', GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted', RUNNER_OS: 'Linux',
  GITHUB_REPOSITORY: 'dharmik0431/hawkview-app', GITHUB_SERVER_URL: 'https://github.com',
  GITHUB_API_URL: 'https://api.github.com', GITHUB_WORKFLOW: 'Required quality gates',
  GITHUB_JOB: 'backend-quality', GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF_TYPE: 'branch',
  GITHUB_REF: REF, GITHUB_WORKFLOW_REF: `dharmik0431/hawkview-app/.github/workflows/quality-gates.yml@${REF}`,
  GITHUB_RUN_ID: '46745833088', GITHUB_RUN_ATTEMPT: '1', GITHUB_SHA: CANDIDATE, GITHUB_WORKFLOW_SHA: CANDIDATE,
  HAWKVIEW_CI_MIGRATION_PROFILE: 'fresh', HAWKVIEW_RUN_DATABASE_INTEGRATION_TESTS: '1',
  HAWKVIEW_CI_DISPOSABLE_POSTGRES: '1', HAWKVIEW_HAW70_MIXED_VERSION_WITNESS: '1', HAWKVIEW_HAW70_EGRESS_ENFORCED: '1',
  HAWKVIEW_HAW70_RELEASED_COMMIT: RELEASED, TZ: 'UTC', DATABASE_URL: URL_,
});
/** An admission the target guard actually ISSUED. */
const admit = (environment = hostedEnvironment()) => assertHaw70MixedVersionWitnessTarget({ environment,
  expectedCandidateCommit: CANDIDATE, expectedReleasedCommit: RELEASED, actualCheckout: { head: CANDIDATE, tree: TREE },
  materializedOldBuild: { releasedCommit: RELEASED, schemaSha256: 'd'.repeat(64), generatedClientFileCount: 72,
    generatedClientByteTotal: 7_307_240 } });

test('released migrations are written blob-exact and anything unexpected refuses', (context) => {
  const root = mkdtempSync(join(tmpdir(), 'haw70-migrations-test-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const good = fakeTree();
  const result = materializeHaw70ReleasedMigrations({ releasedCommit: RELEASED, appRoot: join(root, 'a'), tree: good });
  assert.equal(result.count, 2);
  assert.equal(result.appRoot, join(root, 'a'));
  assert.deepEqual(result.names, ['20260101000000_first', '20260102000000_second']);
  assert.deepEqual(readdirSync(join(root, 'a', 'prisma', 'migrations')).sort(),
    ['20260101000000_first', '20260102000000_second', 'migration_lock.toml']);
  for (const [label, files] of [
    ['stray file', { 'migration_lock.toml': 'x', '20260101000000_first/migration.sql': 'a', 'README.md': 'b' }],
    ['no lock', { '20260101000000_first/migration.sql': 'a' }],
    ['bad name', { 'migration_lock.toml': 'x', 'first/migration.sql': 'a' }],
  ]) {
    assert.throws(() => materializeHaw70ReleasedMigrations({ releasedCommit: RELEASED,
      appRoot: join(root, label.replace(/ /g, '-')), tree: fakeTree(files) }), /HAW70_RELEASED_MIGRATION/, label);
  }
  const lying = { list: good.list, blob: () => Buffer.from('other bytes') };
  assert.throws(() => materializeHaw70ReleasedMigrations({ releasedCommit: RELEASED, appRoot: join(root, 'l'), tree: lying }),
    /HAW70_RELEASED_MIGRATION_BLOB/);
});

test('the actual released commit carries 81 migrations and a lock, and its staged deploy input re-verifies', (context) => {
  const repositoryRoot = resolve(import.meta.dirname, '..', '..');
  const tree = realHaw70MigrationTree(repositoryRoot);
  let entries;
  try { entries = tree.list(RELEASED); } catch { context.skip('the released commit is not in this object store'); return; }
  assert.ok(entries.length > 0);
  const root = mkdtempSync(join(tmpdir(), 'haw70-migrations-real-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const { appRoot, receipt } = stage(root, 'app', tree);
  assert.equal(receipt.count, 81);
  const staged = verifyHaw70ReleasedDeployInputs({ releasedCommit: RELEASED, appRoot, tree });
  assert.deepEqual(staged.migrations, { count: 81, treeDigest: receipt.treeDigest },
    'the re-read is computed the materializer\'s way, so the two digests are comparable');
  assert.deepEqual(staged.config.map((item) => item.staged), ['prisma.config.ts', 'prisma/schema.prisma', 'tsconfig.json']);
  assert.equal(staged.files, 82 + 3);
  const checkout = tree.checkout();
  assert.match(checkout.head, /^[0-9a-f]{40}$/);
  assert.match(checkout.tree, /^[0-9a-f]{40}$/);
});

test('the released deploy refuses before spawning unless the issued admission, the issued receipt and the staged bytes all hold now', (context) => {
  const root = mkdtempSync(join(tmpdir(), 'haw70-deploy-refusals-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const calls = [];
  const spawnSync = (...args) => { calls.push(args); return { status: 0, stdout: '', stderr: '' }; };
  let index = 0;
  /** Each case gets its own freshly staged app root, so no mutation leaks into the next. */
  const fresh = () => stage(root, `app-${index++}`);
  const run = (input) => runHaw70ReleasedMigrateDeploy({ repositoryRoot: '/repo', databaseUrl: URL_, home: root,
    spawnSync, ...input });
  const refuses = (label, pattern, prepare) => {
    const staged = fresh();
    const input = { admission: admit(), migrations: staged.receipt, appRoot: staged.appRoot, tree: staged.tree };
    const changed = prepare(staged, input) ?? input;
    assert.throws(() => run(changed), pattern, label);
  };
  const STAGED = /HAW70_RELEASED_DEPLOY_STAGED_INPUT_CHANGED/;

  // THE ADMISSION: issued by the guard, and still derivable now.
  refuses('no admission', /NOT_ADMITTED/, (_s, input) => ({ ...input, admission: undefined }));
  refuses('a shape-identical admission the guard never issued', /NOT_ADMITTED/,
    (_s, input) => ({ ...input, admission: { ...input.admission } }));
  refuses('a preload added to the environment after admission', /NOT_ADMITTED/, (_s, input) => {
    const environment = hostedEnvironment();
    const admission = admit(environment);
    environment.NODE_OPTIONS = '--require /tmp/x.cjs';
    return { ...input, admission };
  });
  refuses('the checkout moved since admission', /NOT_ADMITTED/, (staged, input) => ({ ...input,
    tree: { ...staged.tree, checkout: () => ({ head: CANDIDATE, tree: 'c'.repeat(40) }) } }));
  // THE TARGET.
  refuses('another database', /NOT_THE_REGISTERED_TARGET/, (_s, input) => ({ ...input, databaseUrl: `${URL_}?host=elsewhere` }));
  // THE RECEIPT: issued by the materializer, for this root.
  refuses('no receipt', /NOT_MATERIALIZED/, (_s, input) => ({ ...input, migrations: undefined }));
  refuses('a shape-identical receipt never issued', /NOT_MATERIALIZED/,
    (_s, input) => ({ ...input, migrations: { ...input.migrations } }));
  refuses('a receipt issued for another root', /NOT_MATERIALIZED/, (_s, input) => ({ ...input, migrations: fresh().receipt }));
  // THE STAGED BYTES, re-read from disk against Git now.
  const migration = (staged) => join(staged.appRoot, 'prisma', 'migrations', '20260102000000_second', 'migration.sql');
  refuses('an edited migration', /20260102000000_second\/migration\.sql: differs/,
    (staged) => { writeFileSync(migration(staged), 'DROP TABLE users;\n'); });
  refuses('a removed migration', /20260102000000_second\/migration\.sql: missing/, (staged) => { unlinkSync(migration(staged)); });
  refuses('an added migration', /20260103000000_third\/migration\.sql: staged but not released/, (staged) => {
    mkdirSync(join(staged.appRoot, 'prisma', 'migrations', '20260103000000_third'));
    writeFileSync(join(staged.appRoot, 'prisma', 'migrations', '20260103000000_third', 'migration.sql'), 'SELECT 3;\n');
  });
  refuses('a migration replaced by a link to the same bytes', /20260102000000_second\/migration\.sql: (not a regular file|symlink)/,
    (staged) => {
      const copy = join(staged.appRoot, '..', `copy-${index}.sql`);
      writeFileSync(copy, MIGRATIONS['20260102000000_second/migration.sql']);
      unlinkSync(migration(staged));
      symlinkSync(copy, migration(staged));
    });
  refuses('an edited prisma config', /prisma\.config\.ts: differs/,
    (staged) => { writeFileSync(join(staged.appRoot, 'prisma.config.ts'), "export default { migrations: { path: 'x' } }\n"); });
  refuses('an edited schema', /prisma\/schema\.prisma: differs/,
    (staged) => { writeFileSync(join(staged.appRoot, 'prisma', 'schema.prisma'), 'model X { id Int @id }\n'); });
  refuses('an edited tsconfig', /tsconfig\.json: differs/,
    (staged) => { writeFileSync(join(staged.appRoot, 'tsconfig.json'), '{ "compilerOptions": { "paths": {} } }\n'); });
  refuses('a dotenv beside the config', /\.env: present/, (staged) => { writeFileSync(join(staged.appRoot, '.env'), 'X=1\n'); });
  refuses('a package manifest beside the config', /package\.json: present/,
    (staged) => { writeFileSync(join(staged.appRoot, 'package.json'), '{"prisma":{}}\n'); });
  refuses('a stray file under prisma/', /prisma\/seed\.ts: staged but not released/,
    (staged) => { writeFileSync(join(staged.appRoot, 'prisma', 'seed.ts'), '\n'); });
  // AN EMPTY EXTRA DIRECTORY holds no file, but the CLI would still hand it
  // to the engine as an unapplied migration.
  refuses('an empty extra migration directory', /prisma\/migrations\/20990101000000_extra: directory not released/,
    (staged) => { mkdirSync(join(staged.appRoot, 'prisma', 'migrations', '20990101000000_extra')); });
  refuses('an extra directory beside the migrations', /prisma\/generated: directory not released/,
    (staged) => { mkdirSync(join(staged.appRoot, 'prisma', 'generated')); });
  // A LINKED prisma/ pointing at an identical tree: every file below it
  // matches, and only the link itself betrays it.
  refuses('a linked prisma directory', /prisma: not a real directory/, (staged) => {
    const elsewhere = join(staged.appRoot, '..', `prisma-copy-${index}`);
    renameSync(join(staged.appRoot, 'prisma'), elsewhere);
    symlinkSync(elsewhere, join(staged.appRoot, 'prisma'));
  });
  refuses('a linked migrations directory', /prisma\/migrations: not a real directory/, (staged) => {
    const elsewhere = join(staged.appRoot, '..', `migrations-copy-${index}`);
    renameSync(join(staged.appRoot, 'prisma', 'migrations'), elsewhere);
    symlinkSync(elsewhere, join(staged.appRoot, 'prisma', 'migrations'));
  });
  // GIT AND DISK AGREE WITH EACH OTHER but no longer with the receipt: the
  // digest comparison is what refuses.
  const extended = { ...MIGRATIONS, '20260103000000_third/migration.sql': 'SELECT 3;\n' };
  refuses('git and the staged files moved together after the receipt', /differ from the materialized receipt/, (staged, input) => {
    mkdirSync(join(staged.appRoot, 'prisma', 'migrations', '20260103000000_third'));
    writeFileSync(join(staged.appRoot, 'prisma', 'migrations', '20260103000000_third', 'migration.sql'), 'SELECT 3;\n');
    return { ...input, tree: fakeTree(extended) };
  });
  // A RELEASED CONFIG FILE THE COMMIT DOES NOT CARRY.
  refuses('a released commit without tsconfig', STAGED, (_s, input) => {
    const { 'backend/tsconfig.json': _omitted, ...rest } = CONFIG;
    return { ...input, tree: fakeTree(MIGRATIONS, rest) };
  });
  assert.equal(calls.length, 0, 'every refusal happened before a process existed');
});

test('the released deploy runs the repository CLI in a closed environment, redacted whole before it is bounded', (context) => {
  const root = mkdtempSync(join(tmpdir(), 'haw70-deploy-run-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const staged = stage(root, 'app');
  const calls = [];
  const spawnSync = (execPath, args, options) => {
    calls.push({ execPath, args, options });
    return { pid: 7, status: 0, signal: null, stdout: `Datasource at ${URL_}\nNo pending migrations to apply.`,
      stderr: `${'w'.repeat(7990)}${URL_}` };
  };
  const run = runHaw70ReleasedMigrateDeploy({ admission: admit(), migrations: staged.receipt, repositoryRoot: '/repo',
    appRoot: staged.appRoot, databaseUrl: URL_, home: root, tree: staged.tree, spawnSync, execPath: '/usr/bin/node' });
  assert.deepEqual(calls[0].args, ['/repo/backend/node_modules/prisma/build/index.js', 'migrate', 'deploy',
    '--config', join(staged.appRoot, 'prisma.config.ts')]);
  assert.equal(calls[0].options.cwd, staged.appRoot);
  assert.deepEqual(Object.keys(calls[0].options.env).sort(), ['CHECKPOINT_DISABLE', 'CI', 'DATABASE_URL',
    'DOTENV_CONFIG_PATH', 'HOME', 'LANG', 'LC_ALL', 'PATH', 'PRISMA_HIDE_UPDATE_MESSAGE', 'TZ']);
  assert.equal(run.status, 0);
  assert.equal(run.pid, 7);
  assert.deepEqual(run.migrations, { releasedCommit: RELEASED, count: 2, treeDigest: staged.receipt.treeDigest });
  // THE BINDING THE SPAWN RAN UNDER, in the result: the released config blobs
  // and the migrations digest re-read immediately before it.
  assert.deepEqual(run.staged.migrations, { count: 2, treeDigest: staged.receipt.treeDigest });
  assert.deepEqual(run.staged.config.map((item) => [item.staged, item.blob]),
    HAW70_RELEASED_DEPLOY_CONFIG.map(({ source, staged: path }) => [path, blobId(Buffer.from(CONFIG[source]))]));
  assert.equal(JSON.stringify(run).includes('hawkview_ci:hawkview_ci'), false);
  assert.match(run.stdout, /\[redacted-url\]/);
  // The URL straddled the retained bound: it was replaced whole first, so the
  // cut falls inside the replacement and no credential fragment survives.
  assert.equal(run.output.stderrCut, true);
  assert.equal(run.stderr.includes('hawkview_ci'), false);
  assert.equal(run.stderr.includes('postgresql'), false);

  const flooded = runHaw70ReleasedMigrateDeploy({ admission: admit(), migrations: staged.receipt, repositoryRoot: '/repo',
    appRoot: staged.appRoot, databaseUrl: URL_, home: root, tree: staged.tree,
    spawnSync: () => ({ status: null, signal: 'SIGTERM', error: Object.assign(new Error('x'), { code: 'ENOBUFS' }),
      stdout: `partial ${URL_.slice(0, 30)}`, stderr: '' }) });
  assert.deepEqual(flooded.output, { stdoutCut: false, stderrCut: false, stdoutDiscarded: true, stderrDiscarded: true });
  assert.equal(flooded.stdout, '');
  assert.equal(flooded.error, 'ENOBUFS');
  // A CHILD THAT NEVER STARTED: spawnSync reports pid 0, which names no
  // process here -- signalling 0 would probe the caller's own group.
  const unstarted = runHaw70ReleasedMigrateDeploy({ admission: admit(), migrations: staged.receipt, repositoryRoot: '/repo',
    appRoot: staged.appRoot, databaseUrl: URL_, home: root, tree: staged.tree,
    spawnSync: () => ({ pid: 0, status: null, signal: null, error: Object.assign(new Error('spawn'), { code: 'EAGAIN' }),
      stdout: '', stderr: '' }) });
  assert.deepEqual([unstarted.pid, unstarted.spawned, unstarted.error], [null, false, 'EAGAIN']);
  assert.deepEqual([run.pid, run.spawned], [7, true]);
});
