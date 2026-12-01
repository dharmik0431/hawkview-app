import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, normalize, relative, resolve } from 'node:path';

/**
 * Materialize the ACTUAL released application closure, byte-exact, from Git.
 *
 * Why this exists. A mixed-version witness has to run the released
 * application's own service, controller and Prisma paths, not a test-authored
 * approximation of them: the released reads, writes, transaction boundaries and
 * schema coupling are the thing under test. The pure `tenant-health.ts`
 * evaluator closure cannot do that, because it has no database client at all.
 *
 * What this does NOT do. It never reads the working tree, never fetches, never
 * writes outside the scratch root it creates, and never rewrites a single byte
 * of released source. Every file is the exact blob at the pinned commit, and
 * the receipt records its sha256 so a reviewer can verify that independently.
 *
 * The one deliberate binding. `src/generated/prisma/*` does not exist at any
 * commit -- it is a build output of `prisma generate` -- so the closure cannot
 * resolve it from Git. The materializer therefore writes two re-export files
 * that bind those specifiers to the repository's REAL generated client. That
 * is not a stub and not type-only scaffolding: it is the actual client, which
 * is also exactly what the witness needs, because the released application is
 * being run against the MIGRATED candidate schema. Both bindings are recorded
 * in the receipt with their reason and their own hashes.
 */

const HEX40 = /^[0-9a-f]{40}$/;
const GENERATED_PREFIX = 'src/generated/prisma/';
const require_ = (condition, message) => { if (!condition) throw new Error(message); };
const sha256 = (value) => createHash('sha256').update(value).digest('hex');

function blobAt(repositoryRoot, commit, path) {
  const result = spawnSync('/usr/bin/git', ['-C', repositoryRoot, 'cat-file', 'blob', `${commit}:${path}`],
    { maxBuffer: 64 * 1024 * 1024 });
  return result.status === 0 ? result.stdout : null;
}

/** Static and dynamic specifiers, from source text only. */
export function importSpecifiers(source) {
  const found = [];
  for (const match of source.matchAll(/^[^\S\n]*(?:import|export)(?:[^'"\n]|\n(?![^\S\n]*(?:import|export)\b))*?from\s*['"]([^'"]+)['"]/gm)) {
    found.push(match[1]);
  }
  for (const match of source.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) found.push(match[1]);
  return found;
}

/** `./x.js` as written by NodeNext source is `./x.ts` in the repository. */
export function resolveRelative(fromPath, specifier) {
  return normalize(join(dirname(fromPath), specifier.replace(/\.js$/, '.ts')));
}

export function materializeHaw70ReleasedApp(input) {
  require_(Boolean(input) && typeof input === 'object' && !Array.isArray(input), 'input must be an object');
  const { repositoryRoot, releasedCommit, entryPoints, scratchParent } = input;
  require_(Object.keys(input).sort().join(',') === 'entryPoints,releasedCommit,repositoryRoot,scratchParent',
    'exact input keys are required');
  require_(typeof repositoryRoot === 'string' && isAbsolute(repositoryRoot), 'repositoryRoot must be absolute');
  require_(typeof releasedCommit === 'string' && HEX40.test(releasedCommit), 'releasedCommit must be a raw 40-hex commit');
  require_(typeof scratchParent === 'string' && isAbsolute(scratchParent), 'scratchParent must be absolute');
  require_(Array.isArray(entryPoints) && entryPoints.length > 0, 'at least one entry point is required');
  for (const entry of entryPoints) {
    require_(typeof entry === 'string' && entry.startsWith('backend/src/') && entry.endsWith('.ts'),
      `entry point must be a backend/src TypeScript path: ${entry}`);
    require_(!entry.includes('..'), 'no traversal component in an entry point');
  }

  // Walk the closure from Git alone. A file that cannot be resolved is RECORDED
  // rather than silently skipped, so an unexpected gap fails the witness instead
  // of quietly narrowing what it executes.
  const files = new Map();
  const unresolved = new Set();
  const externals = new Set();
  const pending = [...entryPoints];
  while (pending.length > 0) {
    const path = pending.pop();
    if (files.has(path) || unresolved.has(path)) continue;
    const bytes = blobAt(repositoryRoot, releasedCommit, path);
    if (bytes === null) { unresolved.add(path); continue; }
    files.set(path, bytes);
    for (const specifier of importSpecifiers(bytes.toString('utf8'))) {
      if (!specifier.startsWith('.')) {
        externals.add(specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0]);
        continue;
      }
      pending.push(resolveRelative(path, specifier));
    }
  }
  // Every gap must be a generated build artifact. Anything else is a real hole.
  for (const path of unresolved) {
    require_(path.startsWith(`backend/${GENERATED_PREFIX}`),
      `unresolved released import that is not a generated artifact: ${path}`);
  }

  mkdirSync(scratchParent, { recursive: true });
  const outputRoot = mkdtempSync(join(scratchParent, 'haw70-released-'));
  const appRoot = join(outputRoot, 'app');

  // External packages resolve by walking up from the materialized files, so one
  // link at the scratch root is enough and nothing is copied or installed.
  const realNodeModules = join(repositoryRoot, 'backend', 'node_modules');
  symlinkSync(realNodeModules, join(outputRoot, 'node_modules'));

  const written = [];
  for (const [path, bytes] of [...files].sort((left, right) => left[0].localeCompare(right[0]))) {
    const servedPath = relative('backend', path);
    const absolute = join(appRoot, servedPath);
    require_(resolve(absolute).startsWith(`${resolve(appRoot)}/`), 'a materialized file must stay inside the root');
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, bytes, { mode: 0o644 });
    written.push({ path: servedPath, sourcePath: path, bytes: bytes.length, sha256: sha256(bytes) });
  }

  // THE RELEASED BUILD CONFIGURATION, taken from the same commit rather than
  // invented here, so the released source is transformed under its own
  // `experimentalDecorators`/`emitDecoratorMetadata` settings. Its `rootDir`
  // and `include` already describe this layout, because `app/src` mirrors
  // `backend/src` exactly.
  const tsconfig = blobAt(repositoryRoot, releasedCommit, 'backend/tsconfig.json');
  require_(tsconfig !== null, 'the released commit must carry backend/tsconfig.json');
  writeFileSync(join(appRoot, 'tsconfig.json'), tsconfig, { mode: 0o644 });
  const buildConfiguration = Object.freeze({ path: 'tsconfig.json', sourcePath: 'backend/tsconfig.json',
    bytes: tsconfig.length, sha256: sha256(tsconfig) });

  // THE ONE BINDING, written last so it cannot shadow a real released file.
  const bindings = [];
  const generatedDirectory = join(repositoryRoot, 'backend', 'src', 'generated', 'prisma');
  for (const name of ['client', 'enums']) {
    const servedPath = `${GENERATED_PREFIX}${name}.ts`;
    require_(!written.some((file) => file.path === servedPath), 'a generated binding must not replace a released file');
    const body = `// Bound by haw70-released-app-materializer: the released commit has no\n`
      + `// generated client, because it is a build output. This re-exports the\n`
      + `// REAL generated client for the migrated candidate schema, which is the\n`
      + `// schema the released application is deliberately being run against.\n`
      + `export * from ${JSON.stringify(join(generatedDirectory, `${name}.js`))}\n`;
    const absolute = join(appRoot, servedPath);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, body, { mode: 0o644 });
    bindings.push({ path: servedPath, bytes: Buffer.byteLength(body), sha256: sha256(body),
      bound_to: join(generatedDirectory, `${name}.js`),
      reason: 'generated build output, absent from every commit; bound to the real client for the migrated schema' });
  }

  const receipt = Object.freeze({
    kind: 'haw70-released-app-materialization-v1',
    executionAllowed: false,
    releasedCommit,
    entryPoints: [...entryPoints].sort(),
    outputRoot,
    appRoot,
    fileCount: written.length,
    byteTotal: written.reduce((total, file) => total + file.bytes, 0),
    files: Object.freeze(written.map((file) => Object.freeze({ ...file }))),
    bindings: Object.freeze(bindings.map((binding) => Object.freeze({ ...binding }))),
    buildConfiguration,
    externalPackages: Object.freeze([...externals].sort()),
    nodeModules: realNodeModules,
  });
  writeFileSync(join(outputRoot, 'receipt.json'), `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o644 });
  return Object.freeze({ outputRoot, appRoot, receipt });
}

/** The released module path, for importing a materialized file. */
export function releasedModule(materialization, sourcePath) {
  const file = materialization.receipt.files.find((candidate) => candidate.sourcePath === sourcePath);
  require_(Boolean(file), `not materialized: ${sourcePath}`);
  return join(materialization.appRoot, file.path);
}
