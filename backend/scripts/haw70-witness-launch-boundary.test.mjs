/**
 * The point of these cases is that the probe DISCRIMINATES. node's own message
 * is byte-identical for a missing path, an unsearchable ancestor and a loader
 * it never reached, so a probe that merely fails is worth nothing: each fault
 * geometry below must produce its OWN verdict and name its OWN path.
 *
 * Real directories and real modes, no sudo, no database, no provider, no
 * socket. One deliberate emulation, stated rather than hidden: when an ancestor
 * above the working directory is unsearchable, Linux getcwd(2) still succeeds
 * (it does not permission-check the components above the cwd) while Darwin's
 * fails -- measured both ways. So the traversal cases inject a cwd that
 * resolves, which is the Linux geometry the registered runner has, and the
 * Darwin behaviour is covered by its own case instead.
 *
 * AND ONE LIMIT, NAMED. The fixture's dependency files are created FROM the
 * derivation, so the geometry cases can isolate one fault at a time. That
 * makes the fixture agree with the derivation by construction, and it is
 * exactly how the previous version of this suite confirmed an invented
 * `client.js`. So the derivation itself is not validated here: it is validated
 * against the ACTUAL prepared checkout, on disk, by
 * `the derivation is anchored to the real checkout, not to this fixture`.
 * The fixture's suite is also the real suite's bytes, copied, so a new import
 * in the real file cannot quietly go unmeasured.
 */

import assert from 'node:assert/strict'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { spawnSync as realSpawnSync } from 'node:child_process'

import { HAW70_CRON_FILES } from './haw70-cron-requester.mjs'
import { HAW70_WITNESS_GIT_BLOBS, HAW70_WITNESS_SUITES, VERDICTS, components, dirnameJoinedPaths,
  gitStoreDependencies, importSpecifiers, launchDependencies, measureLaunchBoundary, moduleCandidates,
  scriptClosureDependencies, spawnedScriptPaths, unaccountedLiterals }
  from './haw70-witness-launch-boundary.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const REAL_ROOT = resolve(here, '..', '..')
const SUITE = join('src', 'tenants', 'tenant-health-mixed-version.database-integration.test.ts')
const CANDIDATE = 'a'.repeat(40)
const RELEASED = 'b'.repeat(40)

const derive = (root) => launchDependencies({ repositoryRoot: root,
  suitePath: join(root, 'backend', SUITE), fs })

/** A checkout shaped like the real one, with every launch dependency present. */
function checkout() {
  const base = mkdtempSync(join(tmpdir(), 'haw70-boundary-'))
  const root = join(base, 'work', 'hawkview-app', 'hawkview-app')
  const backend = join(root, 'backend')
  mkdirSync(join(backend, 'src', 'tenants'), { recursive: true })
  // The REAL suite's bytes: the derivation reads its imports, so a paraphrase
  // here could pass while the actual set was wrong.
  copyFileSync(join(here, '..', 'src', 'tenants', basename(SUITE)), join(backend, SUITE))
  // `.git` as a DIRECTORY, which is the shape `actions/checkout` produces on
  // the runner. The linked-worktree shape has its own case.
  mkdirSync(join(root, '.git', 'objects'), { recursive: true })
  for (const dependency of derive(root)) {
    if (dependency.access === 'x') { mkdirSync(dependency.path, { recursive: true }); continue }
    mkdirSync(dirname(dependency.path), { recursive: true })
    writeFileSync(dependency.path, '//\n')
  }
  return { base, root, backend }
}

/** git that answers exactly as the real checkout would. */
const goodGit = () => ({ calls: [], run(_bin, args) {
  this.calls.push(args.join(' '))
  if (args.includes('rev-parse')) return { status: 0, stdout: `${CANDIDATE}\n` }
  return { status: 0, stdout: '' }
} })

/**
 * Stand where the registered step stands BEFORE anything is blocked: chdir
 * itself needs search permission on every component, so a case that blocks an
 * ancestor first could never enter the directory at all. The runner sets the
 * step's working directory before any of this, which is the geometry being
 * reproduced.
 */
function standingIn(tree, body) {
  const entry = process.cwd()
  process.chdir(tree.backend)
  const blocked = []
  try {
    return body((path, mode) => { chmodSync(path, mode); blocked.push(path) })
  } finally {
    for (const path of blocked) { try { chmodSync(path, 0o755) } catch { /* gone */ } }
    process.chdir(entry)
    rmSync(tree.base, { recursive: true, force: true })
  }
}

/**
 * The probe resolves the relative form against the PROCESS's working
 * directory, exactly as node does. Measuring from the harness's own directory
 * would read the real repository instead of the fixture, and a relative-only
 * probe would then have looked correct -- so every case runs inside
 * standingIn().
 */
function measure(tree, overrides = {}) {
  const git = overrides.git ?? goodGit()
  const outcome = measureLaunchBoundary({
    expectedCwd: tree.backend,
    testPath: SUITE,
    dependencies: overrides.dependencies ?? (() => derive(tree.root)),
    git: { gitPath: '/usr/bin/git', repositoryRoot: tree.root, candidateCommit: CANDIDATE,
      releasedCommit: RELEASED, blobs: ['backend/prisma/schema.prisma'] },
    fs,
    spawnSync: (bin, args, options) => git.run(bin, args, options),
    cwd: overrides.cwd ?? (() => tree.backend),
  })
  return { outcome, git }
}

test('components enumerates every directory from the root down', () => {
  assert.deepEqual(components('/home/runner/work/x'),
    ['/', '/home', '/home/runner', '/home/runner/work', '/home/runner/work/x'])
  assert.throws(() => components('relative/path'), /absolute/)
})

test('a reachable checkout is reachable, and the git identities are actually exercised', () => {
  const tree = checkout()
  standingIn(tree, () => {
    const { outcome, git } = measure(tree)
    assert.equal(outcome.verdict, 'reachable')
    assert.equal(outcome.code, VERDICTS.reachable)
    // Not just "it passed": the probe must have ASKED git the questions
    // materialization depends on, at both commits.
    assert.equal(git.calls.filter((call) => call.startsWith('-C')).length, 3)
    assert.ok(git.calls.some((call) => call.includes(`cat-file -e ${RELEASED}:backend/prisma/schema.prisma`)))
    assert.ok(git.calls.some((call) => call.includes(`cat-file -e ${CANDIDATE}:backend/prisma/schema.prisma`)))
  })
})

test('standing in the wrong directory is a cwd verdict, named, not a missing file', () => {
  const tree = checkout()
  standingIn(tree, () => {
    const { outcome } = measure(tree, { cwd: () => tree.root })
    assert.equal(outcome.verdict, 'cwd')
    assert.equal(outcome.code, VERDICTS.cwd)
    assert.match(outcome.detail, new RegExp(`stands in ${tree.root}`))
  })
})

test('an unreadable working directory is a cwd verdict, not silence', () => {
  const tree = checkout()
  standingIn(tree, () => {
    const { outcome } = measure(tree,
      { cwd: () => { const error = new Error('denied'); error.code = 'EACCES'; throw error } })
    assert.equal(outcome.code, VERDICTS.cwd)
    assert.match(outcome.detail, /cannot read its own working directory \(EACCES\)/)
  })
})

test('an unsearchable ANCESTOR is a traverse verdict that names the shallowest blocker', () => {
  const tree = checkout()
  const blocked = join(tree.base, 'work', 'hawkview-app')
  standingIn(tree, (block) => {
    block(blocked, 0o000)
    const { outcome } = measure(tree)
    assert.equal(outcome.verdict, 'traverse')
    assert.equal(outcome.code, VERDICTS.traverse)
    assert.equal(outcome.blocker, blocked)
    // access(2) resolves the whole path, so everything beneath is denied too;
    // the blocker must be the shallowest, which is what a grant has to target.
    assert.ok(outcome.denied.length >= 4, `expected the denial to cascade, got ${outcome.denied.length}`)
    assert.equal(outcome.denied[0].path, blocked)
    assert.ok(outcome.denied.every((entry) => entry.path.startsWith(blocked)))
  })
})

test('the traverse verdict is NOT masked by a relative stat that still succeeds', () => {
  // This is the trap: a relative lookup starts at the already-resolved cwd and
  // never re-checks its ancestors, so it reports success while node dies.
  const tree = checkout()
  const blocked = join(tree.base, 'work', 'hawkview-app')
  standingIn(tree, (block) => {
    block(blocked, 0o000)
    // Standing inside the blocked subtree, the RELATIVE lookup still succeeds:
    // it starts at the already-resolved cwd dirent and never re-checks what is
    // above it. That is the trap, measured here rather than asserted.
    const relative = (() => { try { fs.accessSync(SUITE, fs.constants.R_OK); return 'ok' }
      catch (error) { return error.code } })()
    assert.equal(relative, 'ok',
      'the geometry is wrong: the relative lookup must still succeed for this to be the masking case')
    const { outcome } = measure(tree)
    assert.equal(outcome.verdict, 'traverse',
      'a probe that trusted the relative result would have passed this geometry')
  })
})

test('a searchable path with an unreadable suite is a source verdict, distinct from traverse', () => {
  const tree = checkout()
  const suite = join(tree.backend, SUITE)
  standingIn(tree, (block) => {
    block(suite, 0o000)
    const { outcome } = measure(tree)
    assert.equal(outcome.verdict, 'source')
    assert.equal(outcome.code, VERDICTS.source)
    assert.notEqual(outcome.code, VERDICTS.traverse)
  })
})

test('each launch dependency is named when it is the one missing', () => {
  const tree = checkout()
  standingIn(tree, () => {
    for (const dependency of derive(tree.root)) {
      const { outcome } = measure(tree, {
        dependencies: [{ ...dependency, path: join(tree.root, 'absent', dependency.label) }],
      })
      assert.equal(outcome.code, VERDICTS.dependency)
      assert.ok(outcome.detail.includes(dependency.label), `${dependency.label} was not named`)
    }
  })
})

test('a dependency with candidates names every path that was tried', () => {
  const tree = checkout()
  standingIn(tree, () => {
    const { outcome } = measure(tree, { dependencies: [{ label: 'module ./x.js',
      path: '/absent/x.ts', access: 'r',
      candidates: ['/absent/x.ts', '/absent/x.tsx', '/absent/x.js'] }] })
    assert.equal(outcome.code, VERDICTS.dependency)
    assert.match(outcome.detail, /candidates tried: \/absent\/x\.ts, \/absent\/x\.tsx, \/absent\/x\.js/)
  })
})

test('THE REAL-LAYOUT QUALIFICATION: the derivation is anchored to the real checkout, not to this fixture', () => {
  // The previous version of this contract asserted `src/generated/prisma/
  // client.js`, a file the generator never emits, and its fixture created that
  // file itself -- so a green suite meant nothing. This case runs the SAME
  // derivation against the actual prepared checkout and holds every path it
  // names against the real filesystem. Nothing is created, nothing is
  // launched, nothing connects.
  const dependencies = derive(REAL_ROOT)
  for (const dependency of dependencies) {
    assert.equal(dependency.unaccounted, undefined,
      `${dependency.label} is a runtime input the derivation could not account for`)
    const mode = dependency.access === 'x' ? fs.constants.X_OK : fs.constants.R_OK
    assert.doesNotThrow(() => fs.accessSync(dependency.path, mode),
      `${dependency.label} at ${dependency.path} is not reachable in the actual checkout`)
  }
  const byLabel = new Map(dependencies.map((dependency) => [dependency.label, dependency]))
  // The specific defect: the generated client must resolve to what the
  // generator ACTUALLY emitted, which is TypeScript.
  const client = byLabel.get('module ../generated/prisma/client.js')
  assert.ok(client, 'the suite no longer imports the generated client through that specifier')
  assert.equal(basename(client.path), 'client.ts',
    `the generated client resolved to ${client.path}`)
  assert.equal(dependencies.some((dependency) => dependency.path.endsWith('/client.js')), false,
    'a generated client.js is still being asserted somewhere')
  // And the rest of the real set, so this is a qualification and not one check.
  for (const label of ['node_modules', 'tsx loader package', 'prisma CLI entry',
    'prisma CLI manifest', 'package pg', 'package @prisma/adapter-pg',
    'module ../microsoft/managed-connector-authority.js',
    'module ../prisma/native-alert-test-database.js',
    'module ../../scripts/haw70-released-app-materializer.mjs',
    'module ../../scripts/haw70-released-app-client.mjs',
    'module ../../scripts/haw70-graph-scenario.mjs',
    'closure haw70-released-app-client.mjs -> haw70-released-app-driver.mjs',
    'closure haw70-released-app-client.mjs -> ./haw70-startup-lifecycle.mjs',
    'closure haw70-released-app-driver.mjs -> haw70-mixed-version-target.mjs',
    'closure haw70-released-app-driver.mjs -> haw70-network-denial.mjs',
    'closure haw70-released-app-driver.mjs -> haw70-released-app-module.mjs',
    'closure package jose']) {
    assert.ok(byLabel.has(label), `${label} is not in the derived set`)
  }
  assert.ok(dependencies.some((dependency) => dependency.label === 'git object database'),
    'the object store the materializer reads is not probed')
})

test('THE SPAWNED CHILD CLOSURE is derived from its own bytes, against the real checkout', () => {
  // THE GAP THIS CLOSES. The derivation read the SUITE's bytes, so it proved
  // the driver file was readable and stopped there -- while the driver itself
  // imports four sibling scripts and `jose` before it can answer `ready`. That
  // is the invented-`client.js` mistake one level further out: a reachability
  // verdict that does not cover what the child actually loads.
  const dependencies = derive(REAL_ROOT)
  const names = dependencies.map((dependency) => basename(dependency.path))
  for (const expected of ['haw70-released-app-driver.mjs', 'haw70-startup-lifecycle.mjs',
    'haw70-mixed-version-target.mjs', 'haw70-network-denial.mjs',
    'haw70-released-app-module.mjs', 'haw70-graph-scenario.mjs']) {
    assert.ok(names.includes(expected), `${expected} is not measured; the child loads it`)
  }
  // THE DRIVER'S OWN BYTES name the scenario engine. The derived set holds
  // one entry per path, and the witness imports the same file, so the child's
  // need is proved here from the driver alone rather than inherited from it.
  const childOwn = scriptClosureDependencies(
    [join(REAL_ROOT, 'backend', 'scripts', 'haw70-released-app-driver.mjs')], REAL_ROOT, fs)
  assert.ok(childOwn.some((dependency) =>
    dependency.label === 'closure haw70-released-app-driver.mjs -> ./haw70-graph-scenario.mjs'),
  'the spawned driver imports the scenario engine, so its closure must name it')
  assert.ok(dependencies.some((dependency) => dependency.label === 'closure package jose'),
    'the driver mints identities with jose, and it was never measured')
  for (const dependency of dependencies) {
    assert.doesNotThrow(() => fs.accessSync(dependency.path,
      dependency.access === 'x' ? fs.constants.X_OK : fs.constants.R_OK),
    `${dependency.label} at ${dependency.path} is not reachable`)
  }
  // DELIBERATELY BOUNDED. The released application's own modules live under a
  // materialized root that does not exist when this measurement runs, so the
  // walk must not have invented paths for them -- that is exactly the class of
  // error this file was rewritten to stop making.
  for (const dependency of dependencies) {
    assert.equal(/released-app\/|src\/bootstrap\./.test(dependency.path), false,
      `${dependency.path} belongs to the materialized app, which cannot exist yet`)
  }
})

test('a directory-joined literal is derived, and a multi-line import clause is seen', () => {
  // `join(import.meta.dirname, '<name>')` is how both the client's spawn and
  // the driver's dynamic imports are written; `importSpecifiers` cannot see
  // them because the specifier is a call rather than a literal.
  assert.deepEqual(
    dirnameJoinedPaths("await import(join(import.meta.dirname, 'a.mjs'))", '/box'),
    ['/box/a.mjs'])
  assert.deepEqual(
    dirnameJoinedPaths("spawn(join(import.meta.dirname, 'nested', 'b.mjs'))", '/box'),
    ['/box/nested/b.mjs'])
  assert.deepEqual(dirnameJoinedPaths("join(someOtherRoot, 'c.mjs')", '/box'), [])
  // A MULTI-LINE IMPORT CLAUSE IS SEEN. With the previous single-line pattern
  // the lifecycle module was missed and only surfaced through the fail-closed
  // unaccounted path.
  assert.deepEqual(importSpecifiers("import {\n  A,\n  B,\n} from './x.mjs'\n"), ['./x.mjs'])
  assert.deepEqual(importSpecifiers("import solo from './y.mjs'\n"), ['./y.mjs'])
  assert.deepEqual(importSpecifiers("const a = 1;\nimport x from './z.mjs'\n"), ['./z.mjs'])
})

test('the closure walk stays inside the scripts directory and names an unreadable member', () => {
  const scripts = join(REAL_ROOT, 'backend', 'scripts')
  // A start outside the scripts directory is not walked at all.
  assert.deepEqual(scriptClosureDependencies([join(REAL_ROOT, 'backend', 'src', 'bootstrap.ts')],
    REAL_ROOT, fs), [])
  // An absent member is NAMED rather than dropped.
  const absent = scriptClosureDependencies([join(scripts, 'haw70-not-a-real-script.mjs')],
    REAL_ROOT, fs)
  assert.equal(absent.length, 1)
  assert.match(absent[0].label, /unreadable closure script haw70-not-a-real-script\.mjs/)
})

test('the candidate rule is the loader rule that was measured, in preference order', () => {
  // Measured against the actual checkout with the pinned binary under
  // `--import tsx`: '.../client.js' resolves to '.../client.ts', and a '.mjs'
  // specifier resolves to itself.
  assert.deepEqual(moduleCandidates('/x/client.js'),
    ['/x/client.ts', '/x/client.tsx', '/x/client.js'])
  assert.deepEqual(moduleCandidates('/x/driver.mjs'), ['/x/driver.mjs', '/x/driver.mts'])
  assert.deepEqual(moduleCandidates('/x/thing.cjs'), ['/x/thing.cjs', '/x/thing.cts'])
  assert.deepEqual(moduleCandidates('/x/already.ts'), ['/x/already.ts'])
  assert.deepEqual(moduleCandidates('/x/bare'),
    ['/x/bare.ts', '/x/bare.tsx', '/x/bare.js', '/x/bare.mjs', '/x/bare'])
})

test('the specifier readers take what the source says, and flag what they cannot account for', () => {
  const source = [
    "import assert from 'node:assert/strict'",
    "import pg from 'pg'",
    "import { PrismaPg } from '@prisma/adapter-pg'",
    "import { PrismaClient } from '../generated/prisma/client.js'",
    "import { materialize } from '../../scripts/haw70-released-app-materializer.mjs'",
    "import './side-effect.js'",
    "const late = await import('./lazy.js')",
    "const driver = join(repositoryRoot, 'backend', 'scripts', 'haw70-released-app-driver.mjs')",
    "const rogue = '/opt/haw70/unknown-helper.mjs'",
  ].join('\n')
  assert.deepEqual(importSpecifiers(source), ['node:assert/strict', 'pg', '@prisma/adapter-pg',
    '../generated/prisma/client.js', '../../scripts/haw70-released-app-materializer.mjs',
    './side-effect.js', './lazy.js'])
  assert.deepEqual(spawnedScriptPaths(source, '/root'),
    ['/root/backend/scripts/haw70-released-app-driver.mjs'])
  assert.deepEqual(unaccountedLiterals(source,
    ['/root/backend/scripts/haw70-released-app-driver.mjs',
      '/root/backend/scripts/haw70-released-app-materializer.mjs']),
    ['/opt/haw70/unknown-helper.mjs'])
  // The real suite must leave nothing unaccounted, which is the fail-closed half.
  const real = fs.readFileSync(join(REAL_ROOT, 'backend', SUITE), 'utf8')
  const claimed = [...spawnedScriptPaths(real, REAL_ROOT),
    ...importSpecifiers(real).filter((specifier) => specifier.endsWith('.mjs'))]
  assert.deepEqual(unaccountedLiterals(real, claimed), [])
})

test('the git store is read from what .git IS, for both real shapes', () => {
  const base = mkdtempSync(join(tmpdir(), 'haw70-gitshape-'))
  try {
    // The runner's shape: a directory.
    const plain = join(base, 'plain')
    mkdirSync(join(plain, '.git', 'objects'), { recursive: true })
    assert.deepEqual(gitStoreDependencies(plain, fs), [
      { label: 'git directory', path: join(plain, '.git'), access: 'x' },
      { label: 'git object database', path: join(plain, '.git', 'objects'), access: 'x' },
    ])
    // The actual prepared checkout's shape: a linked worktree, whose `.git` is
    // a POINTER FILE. A search requirement on a regular file is EACCES, which
    // is what the previous hand-written entry produced against the real tree.
    const store = join(base, 'store', '.git')
    const worktree = join(store, 'worktrees', 'mixed')
    mkdirSync(join(store, 'objects'), { recursive: true })
    mkdirSync(worktree, { recursive: true })
    writeFileSync(join(worktree, 'commondir'), '../..\n')
    const linked = join(base, 'linked')
    mkdirSync(linked, { recursive: true })
    writeFileSync(join(linked, '.git'), `gitdir: ${worktree}\n`)
    assert.deepEqual(gitStoreDependencies(linked, fs), [
      { label: 'git worktree pointer', path: join(linked, '.git'), access: 'r' },
      { label: 'git worktree directory', path: worktree, access: 'x' },
      { label: 'git common directory', path: store, access: 'x' },
      { label: 'git object database', path: join(store, 'objects'), access: 'x' },
    ])
    assert.equal(gitStoreDependencies(linked, fs)[0].access, 'r',
      'a pointer file is READ, never searched')
    // And an absent entry is reported as the unreadable thing it is.
    const empty = join(base, 'empty')
    mkdirSync(empty, { recursive: true })
    assert.deepEqual(gitStoreDependencies(empty, fs),
      [{ label: 'git entry', path: join(empty, '.git'), access: 'r' }])
  } finally { rmSync(base, { recursive: true, force: true }) }
})

test('the dependency set is derived only AFTER the suite is proven readable', () => {
  const tree = checkout()
  const suite = join(tree.backend, SUITE)
  standingIn(tree, (block) => {
    block(suite, 0o000)
    const { outcome } = measure(tree, {
      dependencies: () => { throw new Error('the derivation ran before the source was proven') },
    })
    assert.equal(outcome.verdict, 'source',
      'an unreadable suite must be a source verdict, not a derivation failure')
  })
})

test('a derivation that cannot read the suite is a named dependency verdict, not a crash', () => {
  const tree = checkout()
  standingIn(tree, () => {
    const { outcome } = measure(tree, {
      dependencies: () => { const error = new Error('EACCES: permission denied'); error.code = 'EACCES'; throw error },
    })
    assert.equal(outcome.code, VERDICTS.dependency)
    assert.match(outcome.detail, /dependency set cannot be derived from the suite source \(EACCES/)
  })
})

test('a git failure is a git verdict, separated into unresolvable, wrong head and unreadable blob', () => {
  const tree = checkout()
  standingIn(tree, () => {
    const unresolvable = measure(tree, { git: { calls: [], run: () => ({ status: 128, stdout: '' }) } })
    assert.equal(unresolvable.outcome.code, VERDICTS.git)
    assert.match(unresolvable.outcome.detail, /cannot resolve HEAD/)

    const wrongHead = measure(tree,
      { git: { calls: [], run: () => ({ status: 0, stdout: `${'c'.repeat(40)}\n` }) } })
    assert.equal(wrongHead.outcome.code, VERDICTS.git)
    assert.match(wrongHead.outcome.detail, /not the candidate/)

    const badBlob = measure(tree, { git: { calls: [], run: (_bin, args) =>
      (args.includes('rev-parse') ? { status: 0, stdout: `${CANDIDATE}\n` } : { status: 1, stdout: '' }) } })
    assert.equal(badBlob.outcome.code, VERDICTS.git)
    assert.match(badBlob.outcome.detail, /cannot read backend\/prisma\/schema\.prisma/)
  })
})

test('the report never carries an environment value, a secret or a git config', () => {
  const tree = checkout()
  standingIn(tree, () => {
    const { outcome } = measure(tree)
    const text = outcome.report.join('\n')
    for (const forbidden of ['DATABASE_URL', 'postgresql://', 'SECRET', 'secret', 'TOKEN',
      'token', 'extraheader', 'Authorization', 'gitconfig']) {
      assert.equal(text.includes(forbidden), false, `the report leaked ${forbidden}`)
    }
    // It must still be informative: every component and dependency accounted for.
    assert.ok(outcome.report.filter((line) => line.startsWith('search ok')).length > 3)
    assert.equal(outcome.report.filter((line) => line.startsWith('dependency ok')).length,
      derive(tree.root).length)
  })
})

test('the probe refuses an absolute testPath, because node receives a relative one', () => {
  const tree = checkout()
  standingIn(tree, () => {
    assert.throws(() => measureLaunchBoundary({
      expectedCwd: tree.backend, testPath: join(tree.backend, SUITE), dependencies: [],
      git: { gitPath: '/usr/bin/git', repositoryRoot: tree.root, candidateCommit: CANDIDATE,
        releasedCommit: RELEASED, blobs: [] },
      fs, spawnSync: () => ({ status: 0, stdout: '' }), cwd: () => tree.backend,
    }), /must be relative/)
  })
})

test('BOTH WITNESS SUITES are measured, in run order, each on its own derivation', () => {
  // The witness step runs two files under one confined uid. The second loads
  // scripts the first never touches, so a boundary derived from the first alone
  // would report "reachable" for a launch it never looked at.
  assert.deepEqual(HAW70_WITNESS_SUITES, [SUITE,
    join('src', 'tenants', 'tenant-health-rollout-revert.database-integration.test.ts')])
  for (const suite of HAW70_WITNESS_SUITES) {
    assert.doesNotThrow(() => fs.accessSync(join(REAL_ROOT, 'backend', suite), fs.constants.R_OK), suite)
  }
  const sequel = launchDependencies({ repositoryRoot: REAL_ROOT,
    suitePath: join(REAL_ROOT, 'backend', HAW70_WITNESS_SUITES[1]), fs })
  const names = new Set(sequel.map((dependency) => basename(dependency.path)))
  for (const expected of ['haw70-loopback-tls.mjs', 'haw70-cron-requester.mjs', 'haw70-released-migrations.mjs',
    'haw70-candidate-identity.mjs', 'haw70-mixed-version-target.mjs', 'haw70-released-app-client.mjs',
    'haw70-released-app-driver.mjs', 'haw70-released-app-materializer.mjs']) {
    assert.ok(names.has(expected), `${expected} is loaded by the sequel and must be measured`)
  }
  for (const dependency of sequel) {
    assert.doesNotThrow(() => fs.accessSync(dependency.path,
      dependency.access === 'x' ? fs.constants.X_OK : fs.constants.R_OK),
    `${dependency.label} at ${dependency.path} is not reachable`)
  }
  // The requester stages the cron files from GIT, not the working tree, so the
  // blobs it reads are probed at both commits; the working-tree literals the
  // derivation flags as unaccounted are an over-approximation, never a gap.
  for (const file of HAW70_CRON_FILES) {
    assert.ok(HAW70_WITNESS_GIT_BLOBS.includes(`backend/scripts/${file}`), `${file} blob is not probed`)
  }
  for (const input of ['backend/prisma/schema.prisma', 'backend/prisma.config.ts', 'backend/tsconfig.json',
    'backend/package.json']) {
    assert.ok(HAW70_WITNESS_GIT_BLOBS.includes(input), `${input} blob is not probed`)
  }
})

test('THE CLI measures both suites against the actual checkout and reports each verdict', (context) => {
  const released = '8acedbf42fffa9e9933d454280a7567589c33507'
  const git = (args) => realSpawnSync('/usr/bin/git', ['-C', REAL_ROOT, ...args], { encoding: 'utf8' })
  if (git(['cat-file', '-e', `${released}^{commit}`]).status !== 0) {
    context.skip('the released commit is not in this object store')
    return
  }
  const head = git(['rev-parse', 'HEAD']).stdout.trim()
  const backend = join(REAL_ROOT, 'backend')
  const run = realSpawnSync(process.execPath, [join(here, 'haw70-witness-launch-boundary.mjs')], {
    cwd: backend, encoding: 'utf8', timeout: 120_000,
    env: { PATH: '/usr/bin:/bin', GITHUB_WORKSPACE: REAL_ROOT, GITHUB_SHA: head,
      HAWKVIEW_HAW70_RELEASED_COMMIT: released, TZ: 'UTC' },
  })
  assert.equal(run.status, VERDICTS.reachable, run.stdout + run.stderr)
  const measured = [...run.stdout.matchAll(/^launch boundary suite (.+)$/gm)].map((match) => match[1])
  assert.deepEqual(measured, [...HAW70_WITNESS_SUITES])
  assert.equal([...run.stdout.matchAll(/^launch boundary: reachable -- /gm)].length, 2)
  for (const blob of HAW70_WITNESS_GIT_BLOBS) {
    assert.ok(run.stdout.includes(`git blob ok    ${released.slice(0, 7)}:${blob}`), `released ${blob}`)
    assert.ok(run.stdout.includes(`git blob ok    ${head.slice(0, 7)}:${blob}`), `candidate ${blob}`)
  }
  // A wrong candidate identity stops at the FIRST suite with the git verdict.
  const wrong = realSpawnSync(process.execPath, [join(here, 'haw70-witness-launch-boundary.mjs')], {
    cwd: backend, encoding: 'utf8', timeout: 120_000,
    env: { PATH: '/usr/bin:/bin', GITHUB_WORKSPACE: REAL_ROOT, GITHUB_SHA: 'c'.repeat(40),
      HAWKVIEW_HAW70_RELEASED_COMMIT: released, TZ: 'UTC' },
  })
  assert.equal(wrong.status, VERDICTS.git, wrong.stdout)
  assert.deepEqual([...wrong.stdout.matchAll(/^launch boundary suite (.+)$/gm)].map((match) => match[1]),
    [HAW70_WITNESS_SUITES[0]])
})
