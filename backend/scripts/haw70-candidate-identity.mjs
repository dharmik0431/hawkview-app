/**
 * THE CANDIDATE'S BYTES, BOUND TO THE COMMIT THEY CLAIM.
 *
 * The candidate API process imports its application from the actual checkout's
 * working tree (`backend/src`) and its Prisma client from the generated,
 * git-ignored `backend/src/generated/prisma`. A Git HEAD and tree recorded
 * beside that load are only a label: on their own they could associate changed
 * application bytes with an unchanged commit. So before the candidate opens a
 * connection or imports anything, two things are checked, and either refuses:
 *
 *  1. SOURCE AND CONFIGURATION. Every file Git tracks under `backend/src`, and
 *     the load and generation configuration (package.json, package-lock.json,
 *     prisma.config.ts, prisma/schema.prisma, tsconfig.json), hashes in the
 *     working tree to exactly the blob the claimed commit records; nothing
 *     loadable sits beside them (an untracked file or a symlink under
 *     `backend/src` refuses); and the generated client is not tracked at all.
 *
 *  2. THE GENERATED CLIENT. Its content digest equals the digest of a client
 *     generated, in a private scratch directory, from that commit's own schema,
 *     prisma config, tsconfig and package.json with the repository's pinned
 *     Prisma CLI. Generation is byte-deterministic for those inputs (measured:
 *     a regeneration elsewhere is identical file for file), so equality binds
 *     the loaded client to the committed schema rather than to whatever was
 *     last generated.
 *
 * What this does NOT bind: `node_modules`. Third-party packages are pinned by
 * the committed lockfile, which (1) checks, and installed by the job's own
 * `npm ci`; their installed bytes are not re-hashed here.
 *
 * Built only on node: builtins, with Git and the filesystem injectable, so the
 * refusals are exercised by nonconnecting controls.
 */

import { spawnSync as realSpawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as realFs from 'node:fs';
import { join } from 'node:path';

const HEX40 = /^[0-9a-f]{40}$/;
export const HAW70_CANDIDATE_SOURCE_ROOT = 'backend/src';
export const HAW70_CANDIDATE_GENERATED_ROOT = 'backend/src/generated/prisma';
/** What the candidate's load and its client generation read besides its source. */
export const HAW70_CANDIDATE_CONFIG = Object.freeze([
  'backend/package-lock.json', 'backend/package.json', 'backend/prisma.config.ts', 'backend/prisma/schema.prisma',
  'backend/tsconfig.json',
]);
/** The subset the client generator reads, written beside each other as in `backend/`. */
const GENERATION_INPUTS = Object.freeze([
  ['backend/prisma/schema.prisma', 'prisma/schema.prisma'],
  ['backend/prisma.config.ts', 'prisma.config.ts'],
  ['backend/tsconfig.json', 'tsconfig.json'],
  ['backend/package.json', 'package.json'],
]);

const gitBlobId = (bytes) => createHash('sha1')
  .update(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes])).digest('hex');
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** Git against the actual checkout. */
export function realHaw70CandidateGit(repositoryRoot, spawnSync = realSpawnSync) {
  return {
    list(commit, paths) {
      const result = spawnSync('/usr/bin/git', ['-C', repositoryRoot, 'ls-tree', '-r', '-z', '--full-tree', commit,
        '--', ...paths], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
      if (result.status !== 0) throw new Error('git ls-tree failed for the candidate commit');
      return result.stdout.split('\0').filter(Boolean).map((line) => {
        const tab = line.indexOf('\t');
        const [mode, type, id] = line.slice(0, tab).split(' ');
        return { mode, type, id, path: line.slice(tab + 1) };
      });
    },
    blob(id) {
      const result = spawnSync('/usr/bin/git', ['-C', repositoryRoot, 'cat-file', 'blob', id],
        { encoding: 'buffer', maxBuffer: 16 * 1024 * 1024 });
      if (result.status !== 0) throw new Error(`git cat-file failed for ${id}`);
      return result.stdout;
    },
  };
}

/** Every regular file under `root`, as repository-relative paths; symlinks and specials are reported. */
function walk(fs, repositoryRoot, relative, skip, out, odd) {
  const entries = fs.readdirSync(join(repositoryRoot, relative), { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    const path = `${relative}/${entry.name}`;
    if (path === skip) continue;
    if (entry.isSymbolicLink()) odd.push(`${path}: symlink`);
    else if (entry.isDirectory()) walk(fs, repositoryRoot, path, skip, out, odd);
    else if (entry.isFile()) out.push(path);
    else odd.push(`${path}: not a regular file`);
  }
}

/**
 * Refuse unless the working tree's candidate source and configuration are
 * exactly the claimed commit's. Returns the binding on success.
 */
export function verifyHaw70CandidateWorktree({ repositoryRoot, commit, git, fs = realFs }) {
  if (!HEX40.test(commit ?? '')) throw new Error('the candidate commit must be a full object id');
  const tracked = new Map();
  const problems = [];
  for (const entry of git.list(commit, [HAW70_CANDIDATE_SOURCE_ROOT, ...HAW70_CANDIDATE_CONFIG])) {
    if (entry.path.startsWith(`${HAW70_CANDIDATE_GENERATED_ROOT}/`)) {
      problems.push(`${entry.path}: the generated client is tracked`);
    } else if (entry.type !== 'blob' || (entry.mode !== '100644' && entry.mode !== '100755')) {
      problems.push(`${entry.path}: tracked as ${entry.mode} ${entry.type}, not a regular file`);
    } else tracked.set(entry.path, entry.id);
  }
  for (const path of HAW70_CANDIDATE_CONFIG) if (!tracked.has(path)) problems.push(`${path}: not in the commit`);
  for (const [path, id] of [...tracked].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    let bytes;
    try {
      const stat = fs.lstatSync(join(repositoryRoot, path));
      if (!stat.isFile()) { problems.push(`${path}: not a regular file in the working tree`); continue; }
      bytes = fs.readFileSync(join(repositoryRoot, path));
    } catch { problems.push(`${path}: missing from the working tree`); continue; }
    if (gitBlobId(bytes) !== id) problems.push(`${path}: differs from the commit`);
  }
  const present = [];
  walk(fs, repositoryRoot, HAW70_CANDIDATE_SOURCE_ROOT, HAW70_CANDIDATE_GENERATED_ROOT, present, problems);
  for (const path of present) if (!tracked.has(path)) problems.push(`${path}: untracked beside the source`);
  if (problems.length > 0) {
    throw new Error(`HAW70_CANDIDATE_SOURCE_MISMATCH: ${problems.slice(0, 8).join('; ')}${
      problems.length > 8 ? `; and ${problems.length - 8} more` : ''}`);
  }
  const digest = createHash('sha256');
  for (const [path, id] of [...tracked].sort((a, b) => (a[0] < b[0] ? -1 : 1))) digest.update(`${id} ${path}\n`);
  return Object.freeze({ commit, trackedFiles: tracked.size, sourceFiles: present.length, digest: digest.digest('hex') });
}

/** The content digest of a generated client directory: path and bytes of every file, sorted. */
export function digestHaw70GeneratedClient(directory, fs = realFs) {
  const files = [];
  const visit = (absolute, prefix) => {
    for (const entry of fs.readdirSync(absolute, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const path = join(absolute, entry.name);
      if (entry.isDirectory()) visit(path, `${prefix}${entry.name}/`);
      else if (entry.isFile()) files.push({ path: `${prefix}${entry.name}`, bytes: fs.readFileSync(path) });
      else throw new Error('a generated client holds only files and directories');
    }
  };
  visit(directory, '');
  if (files.length === 0) throw new Error('the generated client is missing');
  const digest = createHash('sha256');
  for (const file of files) digest.update(`${file.path}\0${sha256(file.bytes)}\n`);
  return Object.freeze({ fileCount: files.length, byteTotal: files.reduce((sum, file) => sum + file.bytes.length, 0),
    digest: digest.digest('hex') });
}

/**
 * Generate the client the claimed commit's schema produces, with the pinned
 * CLI, in a private scratch directory, and return its digest. The generator
 * never connects; it is handed a URL-shaped input only because the committed
 * config reads one.
 */
export function deriveHaw70CandidateClient({ repositoryRoot, commit, scratchParent, git,
  spawnSync = realSpawnSync, execPath = process.execPath, fs = realFs }) {
  if (!HEX40.test(commit ?? '')) throw new Error('the candidate commit must be a full object id');
  const listed = new Map(git.list(commit, GENERATION_INPUTS.map(([path]) => path)).map((entry) => [entry.path, entry]));
  fs.mkdirSync(scratchParent, { recursive: true });
  const root = fs.mkdtempSync(join(scratchParent, 'haw70-candidate-client-'));
  const app = join(root, 'app');
  fs.mkdirSync(join(app, 'prisma'), { recursive: true });
  const inputs = [];
  for (const [path, target] of GENERATION_INPUTS) {
    const entry = listed.get(path);
    if (!entry || entry.type !== 'blob') throw new Error(`HAW70_CANDIDATE_GENERATION_INPUT: ${path}`);
    const bytes = Buffer.from(git.blob(entry.id));
    if (gitBlobId(bytes) !== entry.id) throw new Error(`HAW70_CANDIDATE_GENERATION_BLOB: ${path}`);
    fs.writeFileSync(join(app, target), bytes, { mode: 0o444, flag: 'wx' });
    inputs.push({ path, blob: entry.id });
  }
  fs.symlinkSync(join(repositoryRoot, 'backend', 'node_modules'), join(root, 'node_modules'));
  const cliEntry = join(repositoryRoot, 'backend', 'node_modules', 'prisma', 'build', 'index.js');
  const toolVersion = JSON.parse(fs.readFileSync(
    join(repositoryRoot, 'backend', 'node_modules', 'prisma', 'package.json'), 'utf8')).version;
  const generated = spawnSync(execPath, [cliEntry, 'generate', '--config', join(app, 'prisma.config.ts')], {
    cwd: app, encoding: 'utf8', timeout: 300_000,
    env: { PATH: '/usr/bin:/bin', HOME: root, TZ: 'UTC', LANG: 'C', LC_ALL: 'C', DOTENV_CONFIG_PATH: '/dev/null',
      CHECKPOINT_DISABLE: '1', PRISMA_HIDE_UPDATE_MESSAGE: 'true', CI: 'true',
      DATABASE_URL: 'postgresql://generate-only:generate-only@127.0.0.1:1/generate_only?schema=public' },
  });
  const tail = (text) => String(text ?? '').replace(/[a-z][a-z0-9+.-]*:\/\/[^\s'"]+/gi, '[redacted-url]').slice(-2000);
  if (generated.status !== 0) {
    throw new Error(`HAW70_CANDIDATE_GENERATION_FAILED: ${tail(generated.stderr) || tail(generated.stdout)}`);
  }
  return Object.freeze({
    commit,
    inputs: Object.freeze(inputs),
    tool: Object.freeze({ package: 'prisma', version: toolVersion }),
    generation: Object.freeze({ status: generated.status, stdout: tail(generated.stdout) }),
    client: digestHaw70GeneratedClient(join(app, 'src', 'generated', 'prisma'), fs),
  });
}
