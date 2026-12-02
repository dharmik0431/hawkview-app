import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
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
 * The generated client is the OLD one, generated here. `src/generated/prisma/*`
 * exists at no commit -- it is a `prisma generate` output -- so the closure
 * cannot resolve it from Git. Re-exporting the candidate checkout's client
 * would have been wrong: a deployed old process does not acquire a
 * candidate-generated client when the database migrates, and the two schemas
 * differ in snapshot source tags, relations and authority models, so query,
 * selection and serialization behaviour can differ. The materializer therefore
 * generates the client from the OLD schema blob under the OLD config, with the
 * repository's installed generator, and records every output hash.
 *
 * The dependency tree is shared deliberately, not assumed. `package.json`,
 * `package-lock.json`, `prisma.config.ts` and `tsconfig.json` are verified
 * byte-identical at the released and candidate commits before anything is
 * generated, so reusing the installed packages invents no version drift. Only
 * `schema.prisma` differs, which is the whole point.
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
  require_(Object.keys(input).sort().join(',')
    === 'candidateCommit,entryPoints,releasedCommit,repositoryRoot,scratchParent',
  'exact input keys are required');
  require_(typeof input.candidateCommit === 'string' && HEX40.test(input.candidateCommit),
    'candidateCommit must be a raw 40-hex commit');
  require_(input.candidateCommit !== input.releasedCommit, 'the two identities must differ');
  require_(typeof repositoryRoot === 'string' && isAbsolute(repositoryRoot), 'repositoryRoot must be absolute');
  require_(typeof releasedCommit === 'string' && HEX40.test(releasedCommit), 'releasedCommit must be a raw 40-hex commit');
  require_(typeof scratchParent === 'string' && isAbsolute(scratchParent), 'scratchParent must be absolute');
  require_(Array.isArray(entryPoints) && entryPoints.length > 0, 'at least one entry point is required');
  for (const entry of entryPoints) {
    require_(typeof entry === 'string' && entry.startsWith('backend/src/') && entry.endsWith('.ts'),
      `entry point must be a backend/src TypeScript path: ${entry}`);
    // `bootstrap.ts` is the only NestFactory.create call in the codebase and is
    // written to accept a module parameter so a test boots through the SAME
    // factory, options and middleware order. A harness that reaches the real
    // guard chain must therefore materialize it.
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

  // DEPENDENCY AND TOOL IDENTITY, verified before anything is generated. These
  // four are byte-identical at both commits, which is what makes reusing the
  // installed packages correct rather than an invented drift.
  const sharedPaths = ['backend/package.json', 'backend/package-lock.json',
    'backend/prisma.config.ts', 'backend/tsconfig.json'];
  const sharedBlobs = {};
  for (const path of sharedPaths) {
    const released = blobAt(repositoryRoot, releasedCommit, path);
    const candidate = blobAt(repositoryRoot, input.candidateCommit, path);
    require_(released !== null && candidate !== null, `missing dependency manifest: ${path}`);
    require_(released.equals(candidate),
      `${path} differs between the released and candidate commits; dependency identity is not established`);
    sharedBlobs[path] = sha256(released);
  }
  const schemaBlob = blobAt(repositoryRoot, releasedCommit, 'backend/prisma/schema.prisma');
  const configBlob = blobAt(repositoryRoot, releasedCommit, 'backend/prisma.config.ts');
  require_(schemaBlob !== null && configBlob !== null, 'the released commit must carry its schema and prisma config');
  const candidateSchema = blobAt(repositoryRoot, input.candidateCommit, 'backend/prisma/schema.prisma');
  require_(candidateSchema !== null && !schemaBlob.equals(candidateSchema),
    'the released and candidate schemas must differ, or there is no mixed-version case to witness');
  mkdirSync(join(appRoot, 'prisma'), { recursive: true });
  writeFileSync(join(appRoot, 'prisma', 'schema.prisma'), schemaBlob, { mode: 0o644 });
  writeFileSync(join(appRoot, 'prisma.config.ts'), configBlob, { mode: 0o644 });

  // GENERATE THE OLD CLIENT. Closed environment: no ambient routing, no dotenv
  // (the config imports `dotenv/config`), and a URL that is a generator input
  // rather than a database -- `prisma generate` never connects.
  const cliEntry = join(repositoryRoot, 'backend', 'node_modules', 'prisma', 'build', 'index.js');
  const toolVersion = JSON.parse(readFileSync(
    join(repositoryRoot, 'backend', 'node_modules', 'prisma', 'package.json'), 'utf8')).version;
  const generated = spawnSync(process.execPath, [cliEntry, 'generate', '--config', join(appRoot, 'prisma.config.ts')], {
    cwd: appRoot, encoding: 'utf8', timeout: 300_000,
    env: { PATH: '/usr/bin:/bin', HOME: process.env.HOME ?? '/tmp', TZ: 'UTC', LANG: 'C', LC_ALL: 'C',
      DOTENV_CONFIG_PATH: '/dev/null',
      // THE UPDATE CHECK IS DISABLED EXPLICITLY. This closed environment drops
      // CI and GITHUB_ACTIONS, and the CLI suppresses its own version check
      // only when it detects one of them -- so under egress confinement it
      // would attempt an outbound call that the witness chain REJECTs. The CLI
      // treats that check as best-effort, so the cost is latency rather than a
      // certain failure, but `generated.status` is a hard gate and this is not
      // worth leaving to chance. NOT a claim about network behaviour: it
      // removes an attempt rather than measuring one.
      CHECKPOINT_DISABLE: '1', PRISMA_HIDE_UPDATE_MESSAGE: 'true', CI: 'true',
      DATABASE_URL: 'postgresql://generate-only:generate-only@127.0.0.1:1/generate_only?schema=public' },
  });
  // The generator's own output is RETAINED, so the generation is auditable
  // rather than author-reported. Anything URL-shaped is redacted first: the
  // generator is handed a connection string, and an error could echo it.
  const redact = (text) => String(text ?? '')
    .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s'"]+/gi, '[redacted-url]');
  const generation = Object.freeze({
    command: 'prisma generate --config <appRoot>/prisma.config.ts',
    status: generated.status, signal: generated.signal ?? null,
    stdout: redact(generated.stdout).slice(0, 4000),
    stderr: redact(generated.stderr).slice(0, 4000),
  });
  require_(generated.status === 0, `old client generation failed: ${generation.stderr || generation.stdout}`);
  const generatedRoot = join(appRoot, GENERATED_PREFIX.replace(/\/$/, ''));
  const walkGenerated = (directory, prefix = '') => readdirSync(directory, { withFileTypes: true })
    .flatMap((entry) => entry.isDirectory()
      ? walkGenerated(join(directory, entry.name), `${prefix}${entry.name}/`)
      : [`${prefix}${entry.name}`]);
  const clientFiles = walkGenerated(generatedRoot).sort().map((relativePath) => {
    const bytes = readFileSync(join(generatedRoot, relativePath));
    return { path: `${GENERATED_PREFIX}${relativePath}`, bytes: bytes.length, sha256: sha256(bytes) };
  });
  require_(clientFiles.some((file) => file.path === `${GENERATED_PREFIX}client.ts`),
    'the generated old client must provide client.ts, which is what the closure imports');

  // IT MUST BE THE OLD CLIENT. The candidate schema adds these; a client that
  // knows them was generated from the wrong schema, so refuse rather than run a
  // mixed-version witness against the wrong identity.
  const candidateOnly = ['TenantHealthSourceAuthority', 'TenantHealthSourceInvalidation',
    'sourceIncarnation', 'observationSequence'];
  const generatedText = clientFiles.map((file) => readFileSync(join(appRoot, file.path), 'utf8')).join('\n');
  for (const name of candidateOnly) {
    require_(!generatedText.includes(name),
      `the generated client names ${name}, so it is not the released-schema client`);
  }
  require_(generatedText.includes('TenantHealthSnapshot'),
    'the generated client must still carry the shared TenantHealthSnapshot model');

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
    buildConfiguration,
    candidateCommit: input.candidateCommit,
    dependencyIdentity: Object.freeze({
      verifiedIdenticalAtBothCommits: Object.freeze(sharedPaths),
      sha256: Object.freeze({ ...sharedBlobs }),
      note: 'byte-identical at the released and candidate commits, so the installed '
        + 'dependency tree is legitimately shared and no version drift is invented',
    }),
    generatedClient: Object.freeze({
      generator: 'prisma-client',
      tool: Object.freeze({ package: 'prisma', version: toolVersion, entry: cliEntry }),
      schema: Object.freeze({ path: 'prisma/schema.prisma', sourcePath: 'backend/prisma/schema.prisma',
        bytes: schemaBlob.length, sha256: sha256(schemaBlob) }),
      config: Object.freeze({ path: 'prisma.config.ts', sourcePath: 'backend/prisma.config.ts',
        bytes: configBlob.length, sha256: sha256(configBlob) }),
      outputPath: GENERATED_PREFIX.replace(/\/$/, ''),
      fileCount: clientFiles.length,
      byteTotal: clientFiles.reduce((total, file) => total + file.bytes, 0),
      files: Object.freeze(clientFiles.map((file) => Object.freeze({ ...file }))),
      absentCandidateNames: Object.freeze(candidateOnly),
      generation,
      // NOT a measurement of network behaviour: `prisma generate` is an offline
      // build step and this records only that no connection is part of it. The
      // enforced, observed denial lives in haw70-network-denial.mjs.
      connectionNotPartOfGeneration: true,
    }),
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
