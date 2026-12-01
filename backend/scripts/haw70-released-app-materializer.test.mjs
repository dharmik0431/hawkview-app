import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, statSync, readdirSync, lstatSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { importSpecifiers, materializeHaw70ReleasedApp, releasedModule }
  from './haw70-released-app-materializer.mjs';

const repositoryRoot = resolve(import.meta.dirname, '..', '..');
const RELEASED = '8acedbf42fffa9e9933d454280a7567589c33507';
const ENTRIES = [
  'backend/src/tenants/tenants.service.ts',
  'backend/src/tenants/tenants.controller.ts',
  'backend/src/tenants/tenant-sync.service.ts',
  'backend/src/tenants/scheduled-sync.controller.ts',
];
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const parentFor = (name) => mkdtempSync(join(tmpdir(), `haw70-relapp-${name}-`));
const git = (...args) => {
  const result = spawnSync('/usr/bin/git', ['-C', repositoryRoot, ...args], { maxBuffer: 64 * 1024 * 1024 });
  assert.equal(result.status, 0, args.join(' '));
  return result.stdout;
};

test('the specifier scanner reads static, multi-line and dynamic imports and ignores strings', () => {
  const source = [
    "import a from './a.js'",
    "export { b } from './b.js'",
    "import {\n  c,\n  d,\n} from '../deep/c.js'",
    "const e = await import('./e.js')",
    "import pkg from '@scope/pkg'",
    "const notAnImport = \"from './never.js'\"",
  ].join('\n');
  const found = importSpecifiers(source);
  assert.deepEqual(found.filter((s) => s.startsWith('.')).sort(),
    ['../deep/c.js', './a.js', './b.js', './e.js']);
  assert.ok(found.includes('@scope/pkg'));
  assert.equal(found.includes('./never.js'), false, 'a quoted string is not an import');
});

test('every materialized file is the exact released Git blob, and nothing else is', () => {
  const m = materializeHaw70ReleasedApp({ repositoryRoot, releasedCommit: RELEASED,
    entryPoints: ENTRIES, scratchParent: parentFor('exact') });
  assert.equal(m.receipt.executionAllowed, false);
  assert.equal(m.receipt.releasedCommit, RELEASED);
  assert.ok(m.receipt.fileCount > 150, `closure is ${m.receipt.fileCount} files`);

  // BYTE EQUALITY AGAINST GIT, per file, not a count or a digest of a digest.
  for (const file of m.receipt.files) {
    const fromGit = git('cat-file', 'blob', `${RELEASED}:${file.sourcePath}`);
    const onDisk = readFileSync(join(m.appRoot, file.path));
    assert.ok(fromGit.equals(onDisk), `materialized bytes differ from the blob: ${file.path}`);
    assert.equal(file.bytes, onDisk.length);
    assert.equal(file.sha256, sha256(onDisk));
    assert.equal(statSync(join(m.appRoot, file.path)).nlink, 1);
  }
  assert.equal(m.receipt.byteTotal, m.receipt.files.reduce((total, f) => total + f.bytes, 0));

  // And the tree contains ONLY released blobs, the released build config and
  // the two recorded bindings -- no stray file smuggled in.
  const walk = (directory, prefix = '') => readdirSync(directory, { withFileTypes: true })
    .flatMap((entry) => entry.isDirectory()
      ? walk(join(directory, entry.name), `${prefix}${entry.name}/`)
      : [`${prefix}${entry.name}`]);
  const expected = new Set([...m.receipt.files.map((f) => f.path),
    ...m.receipt.bindings.map((b) => b.path), m.receipt.buildConfiguration.path]);
  assert.deepEqual(walk(m.appRoot).filter((path) => !expected.has(path)), []);
  assert.equal(expected.size, m.receipt.fileCount + 3);
});

test('the build configuration is the released one, not an invented set of options', () => {
  const m = materializeHaw70ReleasedApp({ repositoryRoot, releasedCommit: RELEASED,
    entryPoints: ENTRIES, scratchParent: parentFor('tsconfig') });
  const fromGit = git('cat-file', 'blob', `${RELEASED}:backend/tsconfig.json`);
  const onDisk = readFileSync(join(m.appRoot, 'tsconfig.json'));
  assert.ok(fromGit.equals(onDisk), 'the materialized tsconfig must be the released blob');
  assert.equal(m.receipt.buildConfiguration.sha256, sha256(onDisk));
  // The two options the released decorators actually need.
  const options = JSON.parse(onDisk.toString('utf8')).compilerOptions;
  assert.equal(options.experimentalDecorators, true);
  assert.equal(options.emitDecoratorMetadata, true);
});

test('the only bindings are the generated build outputs, and they bind the real client', () => {
  const m = materializeHaw70ReleasedApp({ repositoryRoot, releasedCommit: RELEASED,
    entryPoints: ENTRIES, scratchParent: parentFor('bindings') });
  assert.deepEqual(m.receipt.bindings.map((b) => b.path).sort(),
    ['src/generated/prisma/client.ts', 'src/generated/prisma/enums.ts']);
  const generated = join(repositoryRoot, 'backend', 'src', 'generated', 'prisma');
  for (const binding of m.receipt.bindings) {
    // It re-exports the REAL generated client, by absolute path, and that path
    // exists: this is the actual client, not type-only scaffolding.
    assert.ok(binding.bound_to.startsWith(`${generated}/`));
    assert.equal(statSync(binding.bound_to.replace(/\.js$/, '.ts')).isFile(), true);
    const body = readFileSync(join(m.appRoot, binding.path), 'utf8');
    assert.match(body, /^export \* from /m);
    assert.equal(body.includes(binding.bound_to), true);
    assert.ok(binding.reason.length > 40);
    // No released file may be shadowed by a binding.
    assert.equal(m.receipt.files.some((f) => f.path === binding.path), false);
  }
});

test('externals resolve through one link and nothing is installed or fetched', () => {
  const m = materializeHaw70ReleasedApp({ repositoryRoot, releasedCommit: RELEASED,
    entryPoints: ENTRIES, scratchParent: parentFor('externals') });
  const link = join(m.outputRoot, 'node_modules');
  assert.equal(lstatSync(link).isSymbolicLink(), true, 'externals resolve by one link at the scratch root');
  assert.equal(m.receipt.nodeModules, join(repositoryRoot, 'backend', 'node_modules'));
  // Every external the released closure needs is a real installed package or a
  // Node builtin; an unexpected dependency must fail here rather than at import.
  for (const name of m.receipt.externalPackages) {
    if (name.startsWith('node:')) continue;
    assert.equal(statSync(join(m.receipt.nodeModules, name)).isDirectory(), true, name);
  }
  assert.ok(m.receipt.externalPackages.includes('@nestjs/common'));
  assert.ok(m.receipt.externalPackages.includes('pg'));
});

test('two materializations are distinct roots with identical content', () => {
  const parent = parentFor('distinct');
  const first = materializeHaw70ReleasedApp({ repositoryRoot, releasedCommit: RELEASED,
    entryPoints: ENTRIES, scratchParent: parent });
  const second = materializeHaw70ReleasedApp({ repositoryRoot, releasedCommit: RELEASED,
    entryPoints: ENTRIES, scratchParent: parent });
  assert.notEqual(first.outputRoot, second.outputRoot);
  assert.deepEqual(first.receipt.files, second.receipt.files);
  assert.equal(first.receipt.byteTotal, second.receipt.byteTotal);
});

test('a refusal is a refusal: bad inputs and an unresolvable closure do not materialize', () => {
  const parent = parentFor('refuse');
  const base = { repositoryRoot, releasedCommit: RELEASED, entryPoints: ENTRIES, scratchParent: parent };
  assert.throws(() => materializeHaw70ReleasedApp({ ...base, releasedCommit: 'HEAD' }), /raw 40-hex/);
  assert.throws(() => materializeHaw70ReleasedApp({ ...base, repositoryRoot: 'backend' }), /absolute/);
  assert.throws(() => materializeHaw70ReleasedApp({ ...base, entryPoints: [] }), /at least one/);
  assert.throws(() => materializeHaw70ReleasedApp({ ...base, entryPoints: ['backend/src/../x.ts'] }), /traversal/);
  assert.throws(() => materializeHaw70ReleasedApp({ ...base, entryPoints: ['scripts/x.ts'] }), /backend\/src/);
  assert.throws(() => materializeHaw70ReleasedApp({ ...base, extra: 1 }), /exact input keys/);
  // An entry point absent from the released commit is an unresolved import that
  // is NOT a generated artifact, so it must refuse rather than narrow silently.
  assert.throws(() => materializeHaw70ReleasedApp({ ...base,
    entryPoints: ['backend/src/tenants/tenant-health-serving.ts'] }),
  /unresolved released import that is not a generated artifact/);
});

test('the released application imports and constructs under its own build configuration', () => {
  const m = materializeHaw70ReleasedApp({ repositoryRoot, releasedCommit: RELEASED,
    entryPoints: ENTRIES, scratchParent: parentFor('import') });
  // Its OWN process and cwd, which is how the released build configuration
  // applies to it and how a mixed-version deployment actually runs: two
  // application versions, one migrated database.
  const probe = `
    const service = await import('./src/tenants/tenants.service.ts')
    const controller = await import('./src/tenants/tenants.controller.ts')
    const sync = await import('./src/tenants/tenant-sync.service.ts')
    const scheduled = await import('./src/tenants/scheduled-sync.controller.ts')
    const instance = new service.TenantsService({}, { getAccessContract: () => ({}) }, {})
    process.stdout.write(JSON.stringify({
      service: typeof service.TenantsService, controller: typeof controller.TenantsController,
      sync: typeof sync.TenantSyncService, scheduled: typeof scheduled.ScheduledSyncController,
      list: typeof instance.listForIdentity, persist: typeof instance.persistTenantHealthSnapshot,
    }))`;
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', probe],
    { cwd: m.appRoot, encoding: 'utf8', timeout: 180_000,
      env: { PATH: process.env.PATH, TZ: 'UTC', TSX_DISABLE_CACHE: '1', JITI_FS_CACHE: 'false' } });
  assert.equal(result.status, 0, `released application failed to load: ${result.stderr?.slice(0, 900)}`);
  assert.deepEqual(JSON.parse(result.stdout), { service: 'function', controller: 'function',
    sync: 'function', scheduled: 'function', list: 'function', persist: 'function' });
  // The released service really is the released one: no serving module exists
  // at that commit, which is why the old side can only participate by trigger.
  assert.equal(m.receipt.files.some((f) => f.path.endsWith('tenant-health-serving.ts')), false);
  assert.ok(releasedModule(m, 'backend/src/tenants/tenants.service.ts').startsWith(`${m.appRoot}/`));
});
