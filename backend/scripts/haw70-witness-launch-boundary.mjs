/**
 * WHY THIS EXISTS. Run 46931409864 failed with one line:
 *
 *   Could not find 'src/tenants/tenant-health-mixed-version.database-integration.test.ts'
 *
 * and that line cannot be acted on, because node throws the errno away. Its
 * test runner does `cwd = process.cwd()`, hands the pattern to an internal
 * Glob whose dirent cache is `try { lstatSync(p) } catch { return null }`, and
 * a null stat means zero matches; for a magic-free pattern it then prints
 * `Could not find '<pattern verbatim>'`. Measured on the pinned binary: a
 * missing path and an unsearchable ANCESTOR produce byte-identical output, and
 * `--import` is never resolved, so a loader fault hides behind the same line
 * too. Three different failures, one message.
 *
 * So the launch boundary is measured here, as the confined uid, before the
 * witness starts, and each fault class gets its own exit code and names the
 * offending path.
 *
 * TWO MEASUREMENTS THAT SHAPED THIS, both reproduced locally:
 *
 *  - A RELATIVE stat succeeds straight through an unsearchable ancestor: the
 *    lookup starts at the already-resolved cwd dirent and never re-checks what
 *    is above it. A relative-only probe therefore reports "fine" while node
 *    dies. Both forms are measured, and a passing relative stat is never read
 *    as all-clear.
 *  - access(2) resolves the WHOLE path, so one blocked directory makes every
 *    component at or below it report EACCES. The blocker is the SHALLOWEST
 *    denial, not the first one checked.
 *
 * AND THE THIRD, WHICH THIS FILE PREVIOUSLY GOT WRONG. An earlier version
 * listed the dependency set by hand and asserted `src/generated/prisma/
 * client.js`. That file does not exist at any commit and is not emitted by
 * `prisma generate`: the `prisma-client` generator emits TYPESCRIPT, and the
 * suite's own `from '../generated/prisma/client.js'` is the TS specifier form
 * that the loader maps onto `client.ts`. Measured against the actual prepared
 * checkout with the pinned binary under `--import tsx`:
 *
 *   /.../src/generated/prisma/client.js -> file:///.../src/generated/prisma/client.ts
 *   /.../src/microsoft/managed-connector-authority.js -> .../managed-connector-authority.ts
 *   /.../scripts/haw70-released-app-materializer.mjs -> .../haw70-released-app-materializer.mjs
 *
 * A hand list cannot be held against that rule, so the set is no longer hand
 * written: it is DERIVED from the suite's own source bytes, each specifier is
 * resolved through the measured candidate rule, and anything the derivation
 * cannot account for is reported rather than dropped. The probe itself runs
 * WITHOUT the loader -- it is staged outside the tree it measures -- so it
 * cannot call the loader's resolver and encodes the measured rule instead.
 *
 * It prints paths, modes-by-proxy and errnos only. No environment, no
 * configuration, no git config, no token: the checkout's `.git` is probed for
 * reachability and never read out.
 */

import { constants } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'

/** One verdict per fault class, so the caller is never left guessing. */
/**
 * EVERY SUITE THE WITNESS STEP RUNS, in the order it runs them, relative to
 * `backend/` exactly as node receives them. The step runs both serially under
 * one confined uid, so a boundary measured for the first alone would say
 * nothing about what the second loads (the loopback TLS, cron requester and
 * released-migration scripts). The contract suite holds the workflow's run line
 * to this list.
 */
export const HAW70_WITNESS_SUITES = Object.freeze([
  join('src', 'tenants', 'tenant-health-mixed-version.database-integration.test.ts'),
  join('src', 'tenants', 'tenant-health-rollout-revert.database-integration.test.ts'),
])

/**
 * Git objects the launches read at BOTH commits through `git cat-file`: the
 * released client's schema and config, the candidate generation inputs, and the
 * two cron files the requester stages from Git rather than the working tree.
 * Probing them as the confined uid names a fault before a launch would.
 */
export const HAW70_WITNESS_GIT_BLOBS = Object.freeze([
  'backend/prisma/schema.prisma', 'backend/prisma.config.ts', 'backend/tsconfig.json', 'backend/package.json',
  'backend/scripts/trigger-scheduled-sync.mjs', 'backend/scripts/scheduled-sync-trigger.mjs',
])

export const VERDICTS = Object.freeze({
  reachable: 0,
  cwd: 10,
  traverse: 11,
  source: 12,
  dependency: 13,
  git: 14,
})

const errnoOf = (error) => (error && typeof error.code === 'string' ? error.code : 'UNKNOWN')

/** Every component of an absolute path, from the root downwards. */
export function components(path) {
  if (!isAbsolute(path)) throw new Error(`components() needs an absolute path, got ${path}`)
  const parts = path.split(sep).filter((part) => part.length > 0)
  const out = ['/']
  let current = ''
  for (const part of parts) {
    current += `/${part}`
    out.push(current)
  }
  return out
}

/**
 * The loader's extension rule, as measured above -- NOT a guess at what the
 * generator emits. The candidates are returned in the order the loader prefers
 * them, so the first one that exists is the file that will actually be read,
 * and a failure can name every path that was tried.
 */
export function moduleCandidates(base) {
  if (base.endsWith('.js')) {
    const stem = base.slice(0, -'.js'.length)
    return [`${stem}.ts`, `${stem}.tsx`, base]
  }
  if (base.endsWith('.mjs')) {
    const stem = base.slice(0, -'.mjs'.length)
    return [base, `${stem}.mts`]
  }
  if (base.endsWith('.cjs')) {
    const stem = base.slice(0, -'.cjs'.length)
    return [base, `${stem}.cts`]
  }
  if (/\.(?:ts|tsx|mts|cts|json)$/.test(base)) return [base]
  return [`${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.mjs`, base]
}

/**
 * Every module specifier the suite actually names, read out of its bytes:
 * static `from '...'`, side-effect `import '...'` and dynamic `import('...')`.
 * Single quotes only, which is what this repository's style enforces; a
 * double-quoted specifier would be missed, so `unaccountedLiterals` below
 * exists to make any such omission visible instead of silent.
 */
export function importSpecifiers(source) {
  const out = []
  const push = (specifier) => { if (specifier && !out.includes(specifier)) out.push(specifier) }
  const patterns = [
    // THE CLAUSE MAY SPAN LINES. With `[^\n]*?` here, the multi-line
    // `import {\n  A, B,\n} from './x.mjs'` form was missed entirely, and the
    // module only showed up through the fail-closed `unaccountedLiterals` path
    // -- reachable, but reported as something the derivation could not account
    // for. Quotes and semicolons are still excluded, so the span cannot run
    // away past the end of one import clause.
    /(?:^|[\n;])\s*(?:import|export)\b[^'";]*?\bfrom\s*'([^']+)'/g,
    /(?:^|[\n;])\s*import\s*'([^']+)'/g,
    /\bimport\s*\(\s*'([^']+)'\s*\)/g,
  ]
  for (const pattern of patterns) {
    let match
    while ((match = pattern.exec(source)) !== null) push(match[1])
  }
  return out
}

/**
 * Scripts the suite SPAWNS rather than imports. The suite builds those paths
 * as `join(repositoryRoot, 'backend', 'scripts', '<name>.mjs')`, so the
 * segments are taken from that call verbatim and re-joined against the real
 * root -- the path is the one the suite itself constructs, not one assembled
 * here from an assumed layout.
 */
export function spawnedScriptPaths(source, repositoryRoot) {
  const out = []
  const pattern = /join\(\s*repositoryRoot\s*,\s*((?:'[^']+'\s*,\s*)*'[^']+\.(?:mjs|cjs|js)')\s*\)/g
  let match
  while ((match = pattern.exec(source)) !== null) {
    const segments = [...match[1].matchAll(/'([^']+)'/g)].map((segment) => segment[1])
    if (segments.length === 0) continue
    const path = join(repositoryRoot, ...segments)
    if (!out.includes(path)) out.push(path)
  }
  return out
}

/**
 * Executable-looking string literals the two extractors above did NOT claim.
 * This is the fail-closed half of the derivation: a runtime input added in a
 * shape neither extractor understands becomes a named, failing dependency
 * instead of quietly leaving the set incomplete.
 */
export function unaccountedLiterals(source, claimed) {
  const basenames = new Set(claimed.map((path) => path.split('/').pop()))
  const out = []
  for (const match of source.matchAll(/'([^']*\.(?:mjs|cjs))'/g)) {
    const literal = match[1]
    const basename = literal.split('/').pop()
    if (basenames.has(basename) || out.includes(literal)) continue
    out.push(literal)
  }
  return out
}

/**
 * Paths a script builds from its OWN directory, as `join(import.meta.dirname,
 * '<name>')`. This is how the dynamic imports in the driver and the spawn in
 * the protocol client are written, and `importSpecifiers` cannot see them
 * because the specifier is a call, not a literal.
 */
export function dirnameJoinedPaths(source, directory) {
  const out = []
  const pattern = /join\(\s*import\.meta\.dirname\s*,\s*((?:'[^']+'\s*,\s*)*'[^']+')\s*\)/g
  let match
  while ((match = pattern.exec(source)) !== null) {
    const segments = [...match[1].matchAll(/'([^']+)'/g)].map((segment) => segment[1])
    if (segments.length === 0) continue
    const path = join(directory, ...segments)
    if (!out.includes(path)) out.push(path)
  }
  return out
}

/**
 * THE SPAWNED CHILD'S OWN CLOSURE, derived from its bytes.
 *
 * WHY THIS WAS ADDED. The derivation above reads the SUITE's source, so it
 * proved the driver file itself was readable and stopped there. The driver then
 * imports four sibling scripts and the `jose` package before it can answer
 * `ready` -- none of which the measurement had ever looked at. That is the same
 * contract-versus-real-boundary gap as the invented `client.js`, one level
 * further out: a reachability verdict that does not cover what the child
 * actually loads.
 *
 * DELIBERATELY BOUNDED. Only files under `backend/scripts` are walked, and only
 * what their own bytes name is followed -- relative specifiers, directory-
 * joined literals and bare packages. The released application's own modules are
 * NOT walked: they live under a materialized root that does not exist yet when
 * this measurement runs, and inventing paths for them is what the previous
 * version of this file got wrong.
 */
export function scriptClosureDependencies(startPaths, repositoryRoot, fs) {
  const scripts = join(repositoryRoot, 'backend', 'scripts')
  const modules = join(repositoryRoot, 'backend', 'node_modules')
  const out = []
  const visited = new Set()
  const queue = [...startPaths]
  while (queue.length > 0) {
    const path = queue.shift()
    if (visited.has(path)) continue
    visited.add(path)
    if (!path.startsWith(`${scripts}${sep}`)) continue
    let source = null
    try { source = fs.readFileSync(path, 'utf8') } catch {
      out.push({ label: `unreadable closure script ${basename(path)}`, path, access: 'r' })
      continue
    }
    const directory = dirname(path)
    const claimed = []
    for (const specifier of importSpecifiers(source)) {
      if (specifier.startsWith('node:')) continue
      if (specifier.startsWith('.') || isAbsolute(specifier)) {
        const candidates = moduleCandidates(resolve(directory, specifier))
        const found = candidates.find((candidate) => fs.existsSync(candidate))
        claimed.push(...candidates)
        const target = found ?? candidates[0]
        out.push({ label: `closure ${basename(path)} -> ${specifier}`,
          path: target, access: 'r', candidates })
        queue.push(target)
        continue
      }
      const name = packageOf(specifier)
      out.push({ label: `closure package ${name}`,
        path: join(modules, ...name.split('/'), 'package.json'), access: 'r' })
    }
    for (const joined of dirnameJoinedPaths(source, directory)) {
      claimed.push(joined)
      out.push({ label: `closure ${basename(path)} -> ${basename(joined)}`, path: joined, access: 'r' })
      queue.push(joined)
    }
    for (const literal of unaccountedLiterals(source, claimed)) {
      out.push({ label: `unaccounted closure literal in ${basename(path)}: ${literal}`,
        path: resolve(directory, literal), access: 'r', unaccounted: true })
    }
  }
  return out
}

const packageOf = (specifier) => {
  const parts = specifier.split('/')
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
}

/**
 * WHERE GIT ACTUALLY KEEPS ITS OBJECTS, measured rather than assumed. The
 * previous version declared `<root>/.git` with a SEARCH requirement, which is
 * only correct when `.git` is a directory. In the actual prepared checkout it
 * is not: that checkout is a LINKED WORKTREE, and `.git` is an 88-byte pointer
 * FILE naming a per-worktree directory under another repository entirely --
 *
 *   gitdir: /private/tmp/hawkview-haw70-restore-8231332/.git/worktrees/hawkview-haw70-mixed
 *
 * whose `commondir` file ("../..") names the common directory that actually
 * holds `objects`. X_OK on a regular file is EACCES, so the old entry failed
 * against the real checkout; and had it been written as a read instead, it
 * would have reported "reachable" while the object store it never looked at
 * sat outside the tree. A hosted `actions/checkout` produces the directory
 * form, so BOTH arms are real: the shape is stat(2)ed and the dependencies
 * follow from what is there.
 */
export function gitStoreDependencies(repositoryRoot, fs) {
  const entry = join(repositoryRoot, '.git')
  let stat = null
  try { stat = fs.statSync(entry) } catch { /* reported as an unreadable entry below */ }
  if (stat === null) return [{ label: 'git entry', path: entry, access: 'r' }]
  if (stat.isDirectory()) {
    return [
      { label: 'git directory', path: entry, access: 'x' },
      { label: 'git object database', path: join(entry, 'objects'), access: 'x' },
    ]
  }
  const out = [{ label: 'git worktree pointer', path: entry, access: 'r' }]
  let pointer = null
  try { pointer = fs.readFileSync(entry, 'utf8') } catch { return out }
  const gitdir = /^gitdir:\s*(.+?)\s*$/m.exec(pointer)
  if (gitdir === null) return out
  const worktreeDir = resolve(repositoryRoot, gitdir[1])
  out.push({ label: 'git worktree directory', path: worktreeDir, access: 'x' })
  // `commondir` is git's own mechanism for this, so the common directory is
  // read out of it rather than guessed at from the path's shape.
  let commondir = null
  try { commondir = fs.readFileSync(join(worktreeDir, 'commondir'), 'utf8') } catch {
    out.push({ label: 'git worktree commondir', path: join(worktreeDir, 'commondir'), access: 'r' })
    return out
  }
  const common = resolve(worktreeDir, commondir.trim())
  out.push({ label: 'git common directory', path: common, access: 'x' })
  out.push({ label: 'git object database', path: join(common, 'objects'), access: 'x' })
  return out
}

/**
 * The dependency set, DERIVED from the suite's own source bytes.
 *
 * @param input.repositoryRoot absolute checkout root.
 * @param input.suitePath      absolute path to the suite, already proven
 *                             readable by the measurement's source step.
 * @param input.fs             real `node:fs`; existence picks the candidate the
 *                             loader would read, and the measurement's own
 *                             access(2) call decides whether it is readable.
 */
export function launchDependencies(input) {
  const { repositoryRoot, suitePath, fs } = input
  const backend = join(repositoryRoot, 'backend')
  const modules = join(backend, 'node_modules')
  const out = [
    { label: 'node_modules', path: modules, access: 'x' },
    // Neither of these is named by an import: `tsx` is the loader the witness
    // step passes to `--import`, and the prisma CLI is what the materializer
    // spawns to generate the released client. Both are declared here, and the
    // contract suite holds each one against its actual use site.
    { label: 'tsx loader package', path: join(modules, 'tsx', 'package.json'), access: 'r' },
    { label: 'prisma CLI entry', path: join(modules, 'prisma', 'build', 'index.js'), access: 'r' },
    { label: 'prisma CLI manifest', path: join(modules, 'prisma', 'package.json'), access: 'r' },
  ]

  const source = fs.readFileSync(suitePath, 'utf8')
  const suiteDir = dirname(suitePath)
  const claimed = []

  for (const specifier of importSpecifiers(source)) {
    if (specifier.startsWith('node:')) continue
    if (specifier.startsWith('.') || isAbsolute(specifier)) {
      const candidates = moduleCandidates(resolve(suiteDir, specifier))
      const found = candidates.find((candidate) => fs.existsSync(candidate))
      claimed.push(...candidates)
      out.push({ label: `module ${specifier}`, path: found ?? candidates[0],
        access: 'r', candidates })
      continue
    }
    const name = packageOf(specifier)
    out.push({ label: `package ${name}`,
      path: join(modules, ...name.split('/'), 'package.json'), access: 'r' })
  }

  for (const path of spawnedScriptPaths(source, repositoryRoot)) {
    claimed.push(path)
    out.push({ label: `spawned script ${path.split('/').pop()}`, path, access: 'r' })
  }

  for (const literal of unaccountedLiterals(source, claimed)) {
    // Deliberately unresolved: the derivation does not know how this literal
    // is used, so it is reported with the one path that can be formed from it
    // rather than guessed at from a layout this file invented.
    out.push({ label: `unaccounted script literal ${literal}`,
      path: resolve(suiteDir, literal), access: 'r', unaccounted: true })
  }

  // THE SPAWNED CHILD'S CLOSURE, from the scripts the suite actually reaches.
  // The suite no longer spawns the driver itself: it constructs the protocol
  // client, and the client names the driver from its own directory. So the
  // walk starts at every script this suite imports and follows their bytes.
  const scriptsDirectory = join(backend, 'scripts')
  const closureStarts = out
    .filter((dependency) => typeof dependency.path === 'string'
      && dependency.path.startsWith(`${scriptsDirectory}${sep}`)
      && dependency.path.endsWith('.mjs'))
    .map((dependency) => dependency.path)
  for (const dependency of scriptClosureDependencies(closureStarts, repositoryRoot, fs)) {
    out.push(dependency)
  }

  for (const dependency of gitStoreDependencies(repositoryRoot, fs)) out.push(dependency)

  const seen = new Set()
  return out.filter((dependency) => {
    const key = `${dependency.access}\u0000${dependency.path}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/**
 * @param input.expectedCwd  where the witness MUST be standing, absolute.
 * @param input.testPath     the suite, RELATIVE to expectedCwd -- the exact
 *                           form node resolves, not a convenient absolute one.
 * @param input.dependencies [{ label, path, access, candidates? }] with access
 *                           'x' or 'r', OR a thunk returning that array, which
 *                           is called only AFTER the suite is proven readable
 *                           -- the derivation reads the suite's own bytes.
 * @param input.git          { gitPath, repositoryRoot, candidateCommit,
 *                             releasedCommit, blobs: [paths] }
 * @param input.fs           injected for the local fault-geometry tests.
 */
export function measureLaunchBoundary(input) {
  const { expectedCwd, testPath, dependencies, git, fs, spawnSync, cwd } = input
  if (!isAbsolute(expectedCwd)) throw new Error('expectedCwd must be absolute')
  if (isAbsolute(testPath)) throw new Error('testPath must be relative, as node receives it')

  const report = []
  const say = (line) => report.push(line)

  // 1. THE WORKING DIRECTORY. On Linux getcwd(2) does not permission-check the
  //    components above it, so this isolates "am I standing in the right
  //    place" from "can I walk to the file" instead of conflating them.
  let actualCwd = null
  let cwdErrno = null
  try { actualCwd = cwd() } catch (error) { cwdErrno = errnoOf(error) }
  say(`cwd expected ${expectedCwd}`)
  say(`cwd actual   ${actualCwd ?? `UNAVAILABLE ${cwdErrno}`}`)
  if (actualCwd === null) {
    return { verdict: 'cwd', code: VERDICTS.cwd, report,
      detail: `the witness cannot read its own working directory (${cwdErrno})` }
  }
  if (actualCwd !== expectedCwd) {
    return { verdict: 'cwd', code: VERDICTS.cwd, report,
      detail: `the witness stands in ${actualCwd}, not ${expectedCwd},`
        + ' so a relative test path cannot resolve' }
  }

  const absoluteTest = resolve(actualCwd, testPath)

  // 2. TRAVERSAL, every component from / down to the suite's directory.
  const denied = []
  for (const component of components(join(absoluteTest, '..'))) {
    try {
      fs.accessSync(component, constants.X_OK)
      say(`search ok      ${component}`)
    } catch (error) {
      const errno = errnoOf(error)
      say(`search DENIED  ${component} ${errno}`)
      denied.push({ path: component, errno })
    }
  }
  if (denied.length > 0) {
    // SHALLOWEST, because access(2) traverses: a block high up denies
    // everything beneath it, and granting the deepest would fix nothing.
    const blocker = denied[0]
    return { verdict: 'traverse', code: VERDICTS.traverse, report, denied,
      blocker: blocker.path,
      detail: `the witness cannot search ${blocker.path} (${blocker.errno});`
        + ` ${denied.length} component(s) denied, shallowest first` }
  }

  // 3. THE SUITE ITSELF, both forms. The relative form is what node resolves;
  //    the absolute form is what a passing relative stat can hide.
  let relativeOk = false
  try { fs.accessSync(testPath, constants.R_OK); relativeOk = true; say(`suite relative ok   ${testPath}`) }
  catch (error) { say(`suite relative FAIL ${testPath} ${errnoOf(error)}`) }
  let absoluteErrno = null
  try { fs.accessSync(absoluteTest, constants.R_OK); say(`suite absolute ok   ${absoluteTest}`) }
  catch (error) { absoluteErrno = errnoOf(error); say(`suite absolute FAIL ${absoluteTest} ${absoluteErrno}`) }
  if (!relativeOk || absoluteErrno !== null) {
    return { verdict: 'source', code: VERDICTS.source, report,
      detail: `the suite is not readable by the witness (relative ${
        relativeOk ? 'ok' : 'failed'}, absolute ${absoluteErrno ?? 'ok'})` }
  }

  // 4. EVERY RUNTIME DEPENDENCY THE LAUNCH ACTUALLY TOUCHES. A grant that
  //    reaches only the suite boots the witness and then fails seconds later
  //    inside the guard, which launders every refusal into one generic string.
  //    The set is derived HERE, after the suite is proven readable, because the
  //    derivation reads the suite's own bytes.
  let resolved
  try {
    resolved = typeof dependencies === 'function' ? dependencies() : dependencies
  } catch (error) {
    say(`dependency derivation FAILED ${errnoOf(error)}`)
    return { verdict: 'dependency', code: VERDICTS.dependency, report,
      detail: 'the dependency set cannot be derived from the suite source'
        + ` (${errnoOf(error)}: ${error.message})` }
  }
  for (const dependency of resolved) {
    const mode = dependency.access === 'x' ? constants.X_OK : constants.R_OK
    const tried = Array.isArray(dependency.candidates) && dependency.candidates.length > 1
      ? `; candidates tried: ${dependency.candidates.join(', ')}` : ''
    try {
      fs.accessSync(dependency.path, mode)
      say(`dependency ok     ${dependency.label} ${dependency.path}`)
    } catch (error) {
      const errno = errnoOf(error)
      say(`dependency FAILED ${dependency.label} ${dependency.path} ${errno}${tried}`)
      return { verdict: 'dependency', code: VERDICTS.dependency, report,
        detail: `the witness cannot reach ${dependency.label} at ${dependency.path} (${errno})${tried}` }
    }
  }

  // 5. THE GIT IDENTITIES MATERIALIZATION NEEDS, exercised as this uid with
  //    the same binary and the same repository root the materializer uses.
  const run = (args) => spawnSync(git.gitPath, ['-C', git.repositoryRoot, ...args],
    { encoding: 'utf8', timeout: 60_000 })

  const head = run(['rev-parse', 'HEAD'])
  const headSha = typeof head.stdout === 'string' ? head.stdout.trim() : ''
  if (head.status !== 0 || !/^[0-9a-f]{40}$/.test(headSha)) {
    say(`git rev-parse FAILED status ${head.status}`)
    return { verdict: 'git', code: VERDICTS.git, report,
      detail: 'the witness cannot resolve HEAD in the actual checkout' }
  }
  say(`git head       ${headSha}`)
  if (headSha !== git.candidateCommit) {
    return { verdict: 'git', code: VERDICTS.git, report,
      detail: `the checkout is at ${headSha}, not the candidate ${git.candidateCommit}` }
  }
  for (const commit of [git.releasedCommit, git.candidateCommit]) {
    for (const blob of git.blobs) {
      const probe = run(['cat-file', '-e', `${commit}:${blob}`])
      if (probe.status !== 0) {
        say(`git blob FAILED ${commit.slice(0, 7)}:${blob} status ${probe.status}`)
        return { verdict: 'git', code: VERDICTS.git, report,
          detail: `the witness cannot read ${blob} at ${commit} from the actual checkout` }
      }
      say(`git blob ok    ${commit.slice(0, 7)}:${blob}`)
    }
  }

  return { verdict: 'reachable', code: VERDICTS.reachable, report,
    detail: 'the witness can stand in, traverse, read and resolve everything the launch needs' }
}

/* c8 ignore start -- the CLI shell; the measurement itself is tested by injection. */
const invokedDirectly = process.argv[1] !== undefined
  && import.meta.url === `file://${resolve(process.argv[1])}`
if (invokedDirectly) {
  const fs = await import('node:fs')
  const { spawnSync } = await import('node:child_process')
  const workspace = process.env.GITHUB_WORKSPACE
  const released = process.env.HAWKVIEW_HAW70_RELEASED_COMMIT
  const candidate = process.env.GITHUB_SHA
  if (!workspace || !isAbsolute(workspace) || !/^[0-9a-f]{40}$/.test(released ?? '')
    || !/^[0-9a-f]{40}$/.test(candidate ?? '')) {
    process.stdout.write('launch boundary: the registered identities are not present\n')
    process.exit(VERDICTS.cwd)
  }
  const expectedCwd = join(workspace, 'backend')
  // EACH SUITE ON ITS OWN DERIVATION, in run order. The first verdict that is
  // not `reachable` is the step's: the grant loop answers only a traversal
  // verdict and names its shallowest component, so stopping there keeps one
  // fault per round exactly as before.
  let outcome = null
  for (const testPath of HAW70_WITNESS_SUITES) {
    process.stdout.write(`launch boundary suite ${testPath}\n`)
    outcome = measureLaunchBoundary({
      expectedCwd,
      testPath,
      dependencies: () => launchDependencies({ repositoryRoot: workspace,
        suitePath: join(expectedCwd, testPath), fs }),
      git: { gitPath: '/usr/bin/git', repositoryRoot: workspace, candidateCommit: candidate,
        releasedCommit: released, blobs: HAW70_WITNESS_GIT_BLOBS },
      fs, spawnSync, cwd: () => process.cwd(),
    })
    process.stdout.write(`${outcome.report.join('\n')}\n`)
    process.stdout.write(`launch boundary: ${outcome.verdict} -- ${outcome.detail}\n`)
    if (outcome.code !== VERDICTS.reachable) break
  }
  process.exit(outcome.code)
}
/* c8 ignore stop */
