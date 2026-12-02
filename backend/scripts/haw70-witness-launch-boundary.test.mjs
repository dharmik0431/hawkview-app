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
 */

import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { VERDICTS, components, launchDependencies, measureLaunchBoundary }
  from './haw70-witness-launch-boundary.mjs'

const SUITE = join('src', 'tenants', 'tenant-health-mixed-version.database-integration.test.ts')
const CANDIDATE = 'a'.repeat(40)
const RELEASED = 'b'.repeat(40)

/** A checkout shaped like the real one, with every launch dependency present. */
function checkout() {
  const base = mkdtempSync(join(tmpdir(), 'haw70-boundary-'))
  const root = join(base, 'work', 'hawkview-app', 'hawkview-app')
  const backend = join(root, 'backend')
  for (const directory of [join(root, '.git'), join(backend, 'src', 'tenants'),
    join(backend, 'src', 'generated', 'prisma'), join(backend, 'node_modules', 'tsx'),
    join(backend, 'node_modules', 'prisma', 'build'), join(backend, 'scripts')]) {
    mkdirSync(directory, { recursive: true })
  }
  for (const file of [join(backend, SUITE), join(backend, 'src', 'generated', 'prisma', 'client.js'),
    join(backend, 'node_modules', 'tsx', 'package.json'),
    join(backend, 'node_modules', 'prisma', 'build', 'index.js'),
    join(backend, 'node_modules', 'prisma', 'package.json'),
    join(backend, 'scripts', 'haw70-released-app-materializer.mjs'),
    join(backend, 'scripts', 'haw70-released-app-driver.mjs')]) {
    writeFileSync(file, '//\n')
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
    dependencies: overrides.dependencies ?? launchDependencies(tree.root),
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
    for (const dependency of launchDependencies(tree.root)) {
      const { outcome } = measure(tree, {
        dependencies: [{ ...dependency, path: join(tree.root, 'absent', dependency.label) }],
      })
      assert.equal(outcome.code, VERDICTS.dependency)
      assert.ok(outcome.detail.includes(dependency.label), `${dependency.label} was not named`)
    }
  })
})

test('the dependency set covers every path the launch actually touches', () => {
  const labels = launchDependencies('/x').map((dependency) => dependency.path)
  for (const required of ['/x/backend/node_modules', '/x/backend/node_modules/tsx/package.json',
    '/x/backend/node_modules/prisma/build/index.js', '/x/backend/node_modules/prisma/package.json',
    '/x/backend/src/generated/prisma/client.js',
    '/x/backend/scripts/haw70-released-app-materializer.mjs',
    '/x/backend/scripts/haw70-released-app-driver.mjs', '/x/.git']) {
    assert.ok(labels.includes(required), `${required} is not probed`)
  }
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
      launchDependencies(tree.root).length)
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
