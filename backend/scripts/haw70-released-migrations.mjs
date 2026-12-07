/**
 * THE RELEASED START'S OWN MIGRATION STEP, FOR THE REVERT.
 *
 * The production API image starts with `npm run db:migrate:deploy` before
 * `node dist/main.js` (backend/Dockerfile CMD). So reverting the API to
 * released bytes runs the RELEASED `prisma migrate deploy`, with the released
 * migrations directory, against a database that already carries every
 * candidate migration. That step is part of the revert, and it is measured
 * here rather than assumed: if the released deploy refused the candidate
 * history, a revert could not start.
 *
 * The migrations are materialized from the released commit's Git blobs into
 * the released app root beside the released schema and prisma config the
 * app materializer already wrote. The deploy runs with the repository's own
 * prisma CLI (package.json and the lock are byte-identical at both commits,
 * which the app materializer already requires) in a closed environment.
 */

import { spawnSync as realSpawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as realFs from 'node:fs';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { requireHaw70WitnessAdmission } from './haw70-mixed-version-target.mjs';

/**
 * RECEIPTS ARE ISSUED, NOT SHAPED. Only a receipt this module returned from a
 * completed materialization, in this process, is accepted by the deploy; an
 * object with the same fields is refused.
 */
const ISSUED_MIGRATIONS = new WeakSet();

/** Output collected before redaction; past this the stream is discarded whole. */
export const HAW70_DEPLOY_RAW_LIMIT = 1024 * 1024;
/** Output retained after redaction. */
export const HAW70_DEPLOY_OUTPUT_LIMIT = 8000;

const PREFIX = 'backend/prisma/migrations/';
const NAME = /^[0-9]{14}_[a-z0-9_]+$/;
const gitBlobId = (bytes) => createHash('sha1')
  .update(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes])).digest('hex');

/**
 * `git ls-tree -r` of released paths, from the actual object store, and the
 * actual checkout's head and tree.
 */
export function realHaw70MigrationTree(repositoryRoot, spawnSync = realSpawnSync) {
  const revParse = (name) => {
    const result = spawnSync('/usr/bin/git', ['-C', repositoryRoot, 'rev-parse', '--verify', name], { encoding: 'utf8' });
    if (result.status !== 0) throw new Error('git rev-parse failed in the actual checkout');
    return result.stdout.trim();
  };
  return {
    checkout: () => ({ head: revParse('HEAD'), tree: revParse('HEAD^{tree}') }),
    list(commit, paths = [PREFIX]) {
      const result = spawnSync('/usr/bin/git', ['-C', repositoryRoot, 'ls-tree', '-r', '-z', '--full-tree', commit,
        '--', ...paths], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
      if (result.status !== 0) throw new Error('git ls-tree failed for the released migrations');
      return result.stdout.split('\0').filter(Boolean).map((line) => {
        const [meta, path] = line.split('\t');
        const [mode, type, id] = meta.split(' ');
        return { mode, type, id, path };
      });
    },
    blob(id) {
      const result = spawnSync('/usr/bin/git', ['-C', repositoryRoot, 'cat-file', 'blob', id],
        { encoding: 'buffer', maxBuffer: 8 * 1024 * 1024 });
      if (result.status !== 0) throw new Error(`git cat-file failed for ${id}`);
      return result.stdout;
    },
  };
}

/**
 * Write every released migration blob under `<appRoot>/prisma/migrations`.
 * Only regular files named `<14 digits>_<name>/migration.sql` and the lock file
 * are accepted; anything else in the tree refuses the materialization.
 */
export function materializeHaw70ReleasedMigrations({ releasedCommit, appRoot, tree }) {
  if (!/^[0-9a-f]{40}$/.test(releasedCommit ?? '')) throw new Error('the released commit must be a full object id');
  const entries = tree.list(releasedCommit);
  const names = [];
  const digest = createHash('sha256');
  let lock = false;
  for (const entry of [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    if (entry.type !== 'blob' || entry.mode !== '100644' || !entry.path.startsWith(PREFIX)) {
      throw new Error(`HAW70_RELEASED_MIGRATION_ENTRY: ${entry.path}`);
    }
    const relative = entry.path.slice(PREFIX.length);
    const parts = relative.split('/');
    if (relative === 'migration_lock.toml') lock = true;
    else if (parts.length !== 2 || !NAME.test(parts[0]) || parts[1] !== 'migration.sql') {
      throw new Error(`HAW70_RELEASED_MIGRATION_ENTRY: ${entry.path}`);
    } else names.push(parts[0]);
    const bytes = Buffer.from(tree.blob(entry.id));
    if (gitBlobId(bytes) !== entry.id) throw new Error(`HAW70_RELEASED_MIGRATION_BLOB: ${entry.path}`);
    const target = join(appRoot, 'prisma', 'migrations', ...parts);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes, { mode: 0o644, flag: 'wx' });
    if (gitBlobId(readFileSync(target)) !== entry.id) throw new Error(`HAW70_RELEASED_MIGRATION_WRITE: ${entry.path}`);
    digest.update(`${entry.id} ${relative}\n`);
  }
  if (!lock || names.length === 0) throw new Error('HAW70_RELEASED_MIGRATIONS_INCOMPLETE');
  const receipt = Object.freeze({ releasedCommit, appRoot, count: names.length, names: Object.freeze(names),
    treeDigest: digest.digest('hex') });
  ISSUED_MIGRATIONS.add(receipt);
  return receipt;
}

/** The released configuration the deploy reads, and where the app root stages it. */
export const HAW70_RELEASED_DEPLOY_CONFIG = Object.freeze([
  Object.freeze({ source: 'backend/prisma.config.ts', staged: 'prisma.config.ts' }),
  Object.freeze({ source: 'backend/prisma/schema.prisma', staged: 'prisma/schema.prisma' }),
  Object.freeze({ source: 'backend/tsconfig.json', staged: 'tsconfig.json' }),
]);
/** Files whose mere presence could change what the deploy reads. */
const FORBIDDEN_STAGED = Object.freeze(['.env', 'prisma/.env', 'package.json', 'prisma/package.json']);

/**
 * THE STAGED DEPLOY INPUT, RE-READ NOW. Every released configuration file the
 * deploy reads and every released migration is listed afresh from the
 * released commit's Git tree, and the staged file at its place in the app
 * root is re-hashed from disk as a Git blob. Refused, with every problem
 * named, unless: each is a regular file (not a link) with exactly the
 * released bytes; `prisma/` holds nothing but the schema and the migrations;
 * the migrations directory holds nothing the released commit does not -- no
 * extra file AND no extra directory, since the CLI hands every directory under
 * it to the engine as a migration, an empty one included; `prisma/` and
 * `prisma/migrations/` are real directories, not links; and no dotenv or
 * package manifest sits where the CLI would read it.
 *
 * NOT re-hashed: `node_modules` (the shared installed tree, which the app
 * materializer binds only through byte-identical package.json and lockfile at
 * both commits).
 */
export function verifyHaw70ReleasedDeployInputs({ releasedCommit, appRoot, tree, fs = realFs }) {
  if (!/^[0-9a-f]{40}$/.test(releasedCommit ?? '')) throw new Error('the released commit must be a full object id');
  const listed = tree.list(releasedCommit, [PREFIX, ...HAW70_RELEASED_DEPLOY_CONFIG.map((entry) => entry.source)]);
  const expected = new Map();
  const problems = [];
  for (const entry of listed) {
    if (entry.type !== 'blob' || entry.mode !== '100644') {
      problems.push(`${entry.path}: released as ${entry.mode} ${entry.type}`);
      continue;
    }
    const config = HAW70_RELEASED_DEPLOY_CONFIG.find((item) => item.source === entry.path);
    if (config) expected.set(config.staged, entry);
    else if (entry.path.startsWith(PREFIX)) expected.set(`prisma/migrations/${entry.path.slice(PREFIX.length)}`, entry);
    else problems.push(`${entry.path}: not a deploy input`);
  }
  for (const config of HAW70_RELEASED_DEPLOY_CONFIG) {
    if (!expected.has(config.staged)) problems.push(`${config.source}: not in the released commit`);
  }
  const lstat = (path) => { try { return fs.lstatSync(path); } catch { return null; } };
  for (const [staged, entry] of [...expected].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const absolute = join(appRoot, staged);
    const stat = lstat(absolute);
    if (stat === null) { problems.push(`${staged}: missing`); continue; }
    if (stat.isSymbolicLink?.() || !stat.isFile()) { problems.push(`${staged}: not a regular file`); continue; }
    if (gitBlobId(Buffer.from(fs.readFileSync(absolute))) !== entry.id) problems.push(`${staged}: differs from the released blob`);
  }
  // Nothing beside them that the CLI could pick up. Every directory staged
  // under `prisma/` must be an ancestor of a released file.
  const releasedDirectories = new Set();
  for (const staged of expected.keys()) {
    const parts = staged.split('/');
    for (let depth = 1; depth < parts.length; depth += 1) releasedDirectories.add(parts.slice(0, depth).join('/'));
  }
  for (const directory of ['prisma', 'prisma/migrations']) {
    const stat = lstat(join(appRoot, directory));
    if (stat === null) problems.push(`${directory}: missing`);
    else if (stat.isSymbolicLink?.() || !stat.isDirectory()) problems.push(`${directory}: not a real directory`);
  }
  const walk = (relative) => {
    let entries;
    try { entries = fs.readdirSync(join(appRoot, relative), { withFileTypes: true }); } catch {
      problems.push(`${relative}: unreadable`);
      return;
    }
    for (const item of entries) {
      const path = `${relative}/${item.name}`;
      if (item.isSymbolicLink()) problems.push(`${path}: symlink`);
      else if (item.isDirectory()) {
        // Named, and still walked, so what it holds is named too.
        if (!releasedDirectories.has(path)) problems.push(`${path}: directory not released`);
        walk(path);
      }
      else if (!item.isFile()) problems.push(`${path}: not a regular file`);
      else if (!expected.has(path)) problems.push(`${path}: staged but not released`);
    }
  };
  walk('prisma');
  for (const path of FORBIDDEN_STAGED) if (lstat(join(appRoot, path)) !== null) problems.push(`${path}: present`);
  if (problems.length > 0) {
    throw new Error(`HAW70_RELEASED_DEPLOY_STAGED_INPUT_CHANGED: ${problems.slice(0, 8).join('; ')}${
      problems.length > 8 ? `; and ${problems.length - 8} more` : ''}`);
  }
  // The migrations digest uses the materializer's own method, so the two can
  // be compared: `<blob> <path below migrations/>` over the sorted entries.
  const migrations = createHash('sha256');
  let count = 0;
  for (const entry of [...listed].filter((item) => item.path.startsWith(PREFIX))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    const relative = entry.path.slice(PREFIX.length);
    if (relative !== 'migration_lock.toml') count += 1;
    migrations.update(`${entry.id} ${relative}\n`);
  }
  return Object.freeze({
    releasedCommit,
    config: Object.freeze(HAW70_RELEASED_DEPLOY_CONFIG.map((config) =>
      Object.freeze({ source: config.source, staged: config.staged, blob: expected.get(config.staged).id }))),
    migrations: Object.freeze({ count, treeDigest: migrations.digest('hex') }),
    files: expected.size,
  });
}

/**
 * Run the released `prisma migrate deploy` once against the approved fixture.
 *
 * ONE BOUNDARY, CHECKED IN THIS ORDER, ALL BEFORE THE SPAWN AND WITH NO AWAIT
 * BETWEEN THE LAST CHECK AND THE SPAWN:
 *
 *  1. THE ADMISSION. It must be one the target guard issued in this process,
 *     and the whole guard is run again now -- against the live environment it
 *     was issued for and the actual checkout re-read from Git -- and must
 *     re-derive the same admission. A shape-identical object is refused.
 *  2. THE TARGET. The connection is exactly the admitted registered one.
 *  3. THE MATERIALIZATION. The receipt must be one this module issued, for the
 *     admitted released commit, into this same app root.
 *  4. THE STAGED BYTES. verifyHaw70ReleasedDeployInputs re-reads the released
 *     commit's configuration and migration blobs from Git and re-hashes every
 *     staged file; its migrations digest must equal the receipt's. Any changed,
 *     added, linked or missing input refuses here.
 *
 * What this does NOT prove, and the trusted integrated caller must: that the
 * candidate schema and migration history are unchanged afterwards, and that
 * nothing the deploy started is left running or connected. Its own status is
 * not the verdict.
 *
 * Output is redacted WHOLE (URLs) and only then bounded; a stream past the
 * raw limit is discarded rather than cut, and every cut or discard is flagged.
 * This is a non-destructive startup-compatibility step, not a database
 * rollback.
 */
export function runHaw70ReleasedMigrateDeploy({ admission, migrations, repositoryRoot, appRoot, databaseUrl, home,
  tree = realHaw70MigrationTree(repositoryRoot), fs = realFs,
  spawnSync = realSpawnSync, execPath = process.execPath, now = () => Date.now() }) {
  const admitted = requireHaw70WitnessAdmission(admission, { actualCheckout: tree.checkout() });
  if (databaseUrl !== admitted.connection) throw new Error('HAW70_RELEASED_DEPLOY_NOT_THE_REGISTERED_TARGET');
  if (!ISSUED_MIGRATIONS.has(migrations) || migrations.releasedCommit !== admitted.releasedCommit
    || migrations.appRoot !== appRoot) {
    throw new Error('HAW70_RELEASED_DEPLOY_MIGRATIONS_NOT_MATERIALIZED');
  }
  const staged = verifyHaw70ReleasedDeployInputs({ releasedCommit: admitted.releasedCommit, appRoot, tree, fs });
  if (staged.migrations.treeDigest !== migrations.treeDigest || staged.migrations.count !== migrations.count) {
    throw new Error('HAW70_RELEASED_DEPLOY_STAGED_INPUT_CHANGED: the released migrations differ from the materialized receipt');
  }
  const cliEntry = join(repositoryRoot, 'backend', 'node_modules', 'prisma', 'build', 'index.js');
  const startedAt = now();
  const result = spawnSync(execPath, [cliEntry, 'migrate', 'deploy', '--config', join(appRoot, 'prisma.config.ts')], {
    cwd: appRoot, encoding: 'utf8', timeout: 180_000, maxBuffer: HAW70_DEPLOY_RAW_LIMIT,
    env: { PATH: '/usr/bin:/bin', HOME: home, TZ: 'UTC', LANG: 'C', LC_ALL: 'C',
      DOTENV_CONFIG_PATH: '/dev/null', CHECKPOINT_DISABLE: '1', PRISMA_HIDE_UPDATE_MESSAGE: 'true', CI: 'true',
      DATABASE_URL: databaseUrl },
  });
  const overflowed = result.error?.code === 'ENOBUFS';
  const settle = (text) => {
    if (overflowed) return { text: '', cut: false, discarded: true };
    const whole = String(text ?? '').split(databaseUrl).join('[redacted-url]')
      .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s'"]+/gi, '[redacted-url]');
    const cut = whole.length > HAW70_DEPLOY_OUTPUT_LIMIT;
    return { text: cut ? whole.slice(0, HAW70_DEPLOY_OUTPUT_LIMIT) : whole, cut, discarded: false };
  };
  const stdout = settle(result.stdout);
  const stderr = settle(result.stderr);
  return Object.freeze({
    admission: { kind: admitted.kind, checkoutTree: admitted.checkoutTree, releasedCommit: admitted.releasedCommit },
    migrations: { releasedCommit: migrations.releasedCommit, count: migrations.count, treeDigest: migrations.treeDigest },
    staged: { config: staged.config, migrations: staged.migrations, files: staged.files },
    command: 'prisma migrate deploy --config <released appRoot>/prisma.config.ts',
    // A child that never started has no pid (spawnSync reports 0 for it).
    pid: Number.isInteger(result.pid) && result.pid > 0 ? result.pid : null,
    spawned: Number.isInteger(result.pid) && result.pid > 0,
    status: result.status, signal: result.signal ?? null,
    error: result.error ? String(result.error.code ?? result.error.message) : null,
    timedOut: result.error?.code === 'ETIMEDOUT',
    durationMs: now() - startedAt,
    stdout: stdout.text,
    stderr: stderr.text,
    output: { stdoutCut: stdout.cut, stderrCut: stderr.cut, stdoutDiscarded: stdout.discarded,
      stderrDiscarded: stderr.discarded },
  });
}
