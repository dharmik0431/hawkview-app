// Nonconnecting controls for the candidate identity check. Git and the file
// system are doubles for every refusal; the one real case regenerates the
// committed client in a private temporary directory (no connection: the
// generator is handed a URL-shaped input only because the config reads one).

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  deriveHaw70CandidateClient, digestHaw70GeneratedClient, HAW70_CANDIDATE_CONFIG, realHaw70CandidateGit,
  verifyHaw70CandidateWorktree,
} from './haw70-candidate-identity.mjs';

const ROOT = '/repo';
const COMMIT = 'e40c8262a50fa4954b5cb9cd39f4798f5f062f4c';
const blobId = (text) => {
  const bytes = Buffer.from(text);
  return createHash('sha1').update(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes])).digest('hex');
};

/** An in-memory tree: regular files by repository path, plus named symlinks. */
function memoryFs(files, symlinks = []) {
  const bytes = new Map(Object.entries(files).map(([path, text]) => [join(ROOT, path), Buffer.from(text)]));
  const links = new Set(symlinks.map((path) => join(ROOT, path)));
  const all = () => [...bytes.keys(), ...links];
  const isDirectory = (path) => !bytes.has(path) && !links.has(path) && all().some((entry) => entry.startsWith(`${path}/`));
  const missing = () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  return {
    readdirSync(directory) {
      if (!isDirectory(directory)) throw missing();
      const names = new Set(all().filter((entry) => entry.startsWith(`${directory}/`))
        .map((entry) => entry.slice(directory.length + 1).split('/')[0]));
      return [...names].map((name) => {
        const full = join(directory, name);
        return { name, isSymbolicLink: () => links.has(full), isDirectory: () => isDirectory(full),
          isFile: () => bytes.has(full) };
      });
    },
    lstatSync(path) {
      if (links.has(path)) return { isFile: () => false };
      if (bytes.has(path)) return { isFile: () => true };
      if (isDirectory(path)) return { isFile: () => false };
      throw missing();
    },
    readFileSync(path) {
      if (!bytes.has(path)) throw missing();
      return bytes.get(path);
    },
  };
}

/** A commit's tracked files, listed the way `git ls-tree -r` lists them. */
function fakeGit(tracked, { mode = '100644' } = {}) {
  return {
    list(commit, paths) {
      assert.equal(commit, COMMIT);
      return Object.entries(tracked)
        .filter(([path]) => paths.some((prefix) => path === prefix || path.startsWith(`${prefix}/`)))
        .map(([path, text]) => ({ mode, type: 'blob', id: blobId(text), path }));
    },
  };
}

const CONFIG = Object.fromEntries(HAW70_CANDIDATE_CONFIG.map((path) => [path, `config:${path}`]));
const SOURCE = {
  'backend/src/main.ts': 'main',
  'backend/src/tenants/tenants.service.ts': 'service',
};
const GENERATED = { 'backend/src/generated/prisma/client.ts': 'generated, ignored' };

test('a working tree that is exactly the commit is bound, with the generated client outside the binding', () => {
  const binding = verifyHaw70CandidateWorktree({ repositoryRoot: ROOT, commit: COMMIT,
    git: fakeGit({ ...CONFIG, ...SOURCE }), fs: memoryFs({ ...CONFIG, ...SOURCE, ...GENERATED }) });
  assert.equal(binding.commit, COMMIT);
  assert.equal(binding.trackedFiles, HAW70_CANDIDATE_CONFIG.length + 2);
  assert.equal(binding.sourceFiles, 2);
  assert.match(binding.digest, /^[0-9a-f]{64}$/);
});

test('changed, missing, untracked or linked candidate bytes refuse before anything is imported', () => {
  const git = fakeGit({ ...CONFIG, ...SOURCE });
  const cases = [
    ['a changed source file', { ...CONFIG, ...SOURCE, ...GENERATED, 'backend/src/main.ts': 'main, edited' }, [],
      /backend\/src\/main\.ts: differs from the commit/],
    ['a changed schema', { ...CONFIG, ...SOURCE, 'backend/prisma/schema.prisma': 'other schema' }, [],
      /backend\/prisma\/schema\.prisma: differs/],
    ['a changed lockfile', { ...CONFIG, ...SOURCE, 'backend/package-lock.json': '{}' }, [],
      /package-lock\.json: differs/],
    ['a missing source file', { ...CONFIG, 'backend/src/main.ts': 'main' }, [],
      /tenants\.service\.ts: missing from the working tree/],
    ['an untracked module beside the source', { ...CONFIG, ...SOURCE, 'backend/src/tenants/extra.ts': 'x' }, [],
      /backend\/src\/tenants\/extra\.ts: untracked beside the source/],
    ['an untracked file under generated but outside the client', { ...CONFIG, ...SOURCE,
      'backend/src/generated/other.ts': 'x' }, [], /backend\/src\/generated\/other\.ts: untracked/],
    ['a symlink under the source', { ...CONFIG, ...SOURCE }, ['backend/src/tenants/linked.ts'],
      /linked\.ts: symlink/],
  ];
  for (const [label, files, symlinks, pattern] of cases) {
    assert.throws(() => verifyHaw70CandidateWorktree({ repositoryRoot: ROOT, commit: COMMIT, git,
      fs: memoryFs(files, symlinks) }), (error) => /HAW70_CANDIDATE_SOURCE_MISMATCH/.test(error.message)
      && pattern.test(error.message), label);
  }
  // A commit that tracks the generated client, or omits a configuration file,
  // is refused whatever the working tree holds.
  assert.throws(() => verifyHaw70CandidateWorktree({ repositoryRoot: ROOT, commit: COMMIT,
    git: fakeGit({ ...CONFIG, ...SOURCE, ...GENERATED }), fs: memoryFs({ ...CONFIG, ...SOURCE, ...GENERATED }) }),
  /the generated client is tracked/);
  const { 'backend/tsconfig.json': _omitted, ...withoutTsconfig } = CONFIG;
  assert.throws(() => verifyHaw70CandidateWorktree({ repositoryRoot: ROOT, commit: COMMIT,
    git: fakeGit({ ...withoutTsconfig, ...SOURCE }), fs: memoryFs({ ...CONFIG, ...SOURCE }) }),
  /backend\/tsconfig\.json: not in the commit/);
  assert.throws(() => verifyHaw70CandidateWorktree({ repositoryRoot: ROOT, commit: COMMIT,
    git: fakeGit({ ...CONFIG, ...SOURCE }, { mode: '120000' }), fs: memoryFs({ ...CONFIG, ...SOURCE }) }),
  /not a regular file/);
  assert.throws(() => verifyHaw70CandidateWorktree({ repositoryRoot: ROOT, commit: 'HEAD', git,
    fs: memoryFs({ ...CONFIG, ...SOURCE }) }), /full object id/);
});

test('the client digest covers every path and byte', () => {
  const directory = join(ROOT, 'backend/src/generated/prisma');
  const one = digestHaw70GeneratedClient(directory, memoryFs({ 'backend/src/generated/prisma/a.ts': 'a',
    'backend/src/generated/prisma/internal/b.ts': 'b' }));
  const same = digestHaw70GeneratedClient(directory, memoryFs({ 'backend/src/generated/prisma/internal/b.ts': 'b',
    'backend/src/generated/prisma/a.ts': 'a' }));
  const byte = digestHaw70GeneratedClient(directory, memoryFs({ 'backend/src/generated/prisma/a.ts': 'A',
    'backend/src/generated/prisma/internal/b.ts': 'b' }));
  const moved = digestHaw70GeneratedClient(directory, memoryFs({ 'backend/src/generated/prisma/c.ts': 'a',
    'backend/src/generated/prisma/internal/b.ts': 'b' }));
  assert.equal(one.digest, same.digest);
  assert.notEqual(one.digest, byte.digest);
  assert.notEqual(one.digest, moved.digest);
  assert.deepEqual([one.fileCount, one.byteTotal], [2, 2]);
  assert.throws(() => digestHaw70GeneratedClient(join(ROOT, 'absent'), memoryFs({ 'x/y': 'z' })));
});

test('the committed schema regenerates the same client every time with the pinned CLI', (context) => {
  const repositoryRoot = resolve(import.meta.dirname, '..', '..');
  const head = spawnSync('/usr/bin/git', ['-C', repositoryRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
  if (!existsSync(join(repositoryRoot, 'backend', 'node_modules', 'prisma', 'build', 'index.js'))) {
    context.skip('the pinned CLI is not installed here');
    return;
  }
  const scratch = mkdtempSync(join(tmpdir(), 'haw70-candidate-client-test-'));
  context.after(() => rmSync(scratch, { recursive: true, force: true }));
  const git = realHaw70CandidateGit(repositoryRoot);
  const first = deriveHaw70CandidateClient({ repositoryRoot, commit: head, scratchParent: scratch, git });
  const second = deriveHaw70CandidateClient({ repositoryRoot, commit: head, scratchParent: scratch, git });
  assert.equal(first.client.digest, second.client.digest, 'generation is byte-deterministic for the committed inputs');
  assert.ok(first.client.fileCount > 50);
  assert.deepEqual(first.inputs.map((input) => input.path), ['backend/prisma/schema.prisma',
    'backend/prisma.config.ts', 'backend/tsconfig.json', 'backend/package.json']);
  // AND IT IS THE CLIENT THIS CHECKOUT LOADS, when its generation inputs are
  // the committed ones (in CI they are; a local edit to them skips only this).
  const inputsClean = spawnSync('/usr/bin/git', ['-C', repositoryRoot, 'diff', '--quiet', 'HEAD', '--',
    ...first.inputs.map((input) => input.path)]).status === 0;
  const loaded = join(repositoryRoot, 'backend', 'src', 'generated', 'prisma');
  if (inputsClean && existsSync(loaded)) {
    assert.equal(digestHaw70GeneratedClient(loaded).digest, first.client.digest,
      'the loaded client is the one the committed schema generates');
  } else {
    context.diagnostic('the generation inputs differ from HEAD here, so the loaded-client comparison is skipped');
  }
});
