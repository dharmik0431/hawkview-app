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
 * It prints paths, modes-by-proxy and errnos only. No environment, no
 * configuration, no git config, no token: the checkout's `.git` is probed for
 * reachability and never read out.
 */

import { constants } from 'node:fs'
import { isAbsolute, join, resolve, sep } from 'node:path'

/** One verdict per fault class, so the caller is never left guessing. */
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
 * @param input.expectedCwd  where the witness MUST be standing, absolute.
 * @param input.testPath     the suite, RELATIVE to expectedCwd -- the exact
 *                           form node resolves, not a convenient absolute one.
 * @param input.dependencies [{ label, path, access }] with access 'x' or 'r'.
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
  for (const dependency of dependencies) {
    const mode = dependency.access === 'x' ? constants.X_OK : constants.R_OK
    try {
      fs.accessSync(dependency.path, mode)
      say(`dependency ok     ${dependency.label} ${dependency.path}`)
    } catch (error) {
      const errno = errnoOf(error)
      say(`dependency FAILED ${dependency.label} ${dependency.path} ${errno}`)
      return { verdict: 'dependency', code: VERDICTS.dependency, report,
        detail: `the witness cannot reach ${dependency.label} at ${dependency.path} (${errno})` }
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

/** The dependency set, derived from the checkout rather than listed by hand. */
export function launchDependencies(repositoryRoot) {
  const backend = join(repositoryRoot, 'backend')
  const modules = join(backend, 'node_modules')
  return [
    { label: 'node_modules', path: modules, access: 'x' },
    { label: 'tsx loader package', path: join(modules, 'tsx', 'package.json'), access: 'r' },
    { label: 'prisma CLI entry', path: join(modules, 'prisma', 'build', 'index.js'), access: 'r' },
    { label: 'prisma CLI manifest', path: join(modules, 'prisma', 'package.json'), access: 'r' },
    { label: 'generated candidate client', path: join(backend, 'src', 'generated', 'prisma', 'client.js'), access: 'r' },
    { label: 'materializer', path: join(backend, 'scripts', 'haw70-released-app-materializer.mjs'), access: 'r' },
    { label: 'driver', path: join(backend, 'scripts', 'haw70-released-app-driver.mjs'), access: 'r' },
    { label: 'git object store', path: join(repositoryRoot, '.git'), access: 'x' },
  ]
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
  const outcome = measureLaunchBoundary({
    expectedCwd: join(workspace, 'backend'),
    testPath: join('src', 'tenants', 'tenant-health-mixed-version.database-integration.test.ts'),
    dependencies: launchDependencies(workspace),
    git: { gitPath: '/usr/bin/git', repositoryRoot: workspace, candidateCommit: candidate,
      releasedCommit: released,
      blobs: ['backend/prisma/schema.prisma', 'backend/prisma.config.ts'] },
    fs, spawnSync, cwd: () => process.cwd(),
  })
  process.stdout.write(`${outcome.report.join('\n')}\n`)
  process.stdout.write(`launch boundary: ${outcome.verdict} -- ${outcome.detail}\n`)
  process.exit(outcome.code)
}
/* c8 ignore stop */
