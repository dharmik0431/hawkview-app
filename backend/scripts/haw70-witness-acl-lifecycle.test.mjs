/**
 * THE ACQUISITION AND ROLLBACK LIFECYCLE, EXECUTED.
 *
 * A grep over the workflow proves a line exists; it cannot prove that the
 * teardown can still see a grant after the round that follows it fails. So
 * this suite EXTRACTS the two step scripts from the workflow and RUNS them
 * under bash, against command doubles for sudo, setfacl, getfacl, install,
 * sha256sum, namei, id, mktemp, pkill, pgrep, userdel, iptables and the probe
 * binary itself. The doubles keep a real ACL model -- `setfacl -m` writes a
 * marker, `getfacl` reports what is there, `setfacl -x` removes it -- so the
 * control flow is exercised rather than described.
 *
 * NOTHING CONNECTS. No database, no application, no provider, no socket, no
 * sudo, no real permission change, no network: every command the scripts reach
 * for is a local shell script inside a per-test sandbox, and every path they
 * touch is inside that sandbox.
 *
 * The defect this suite exists for: ACL grants used to reach `$GITHUB_ENV`
 * only after the whole retry loop succeeded. A grant followed by a dependency
 * fault, by exhausted retries, or by a `setfacl` that failed after applying,
 * therefore left the always-run teardown with no inventory -- and the teardown
 * then deleted the account, after which the entry could no longer be removed
 * by name. `the recorded inventory is lost when the loop is edited back` below
 * is the executed negative control for exactly that: it transforms the script
 * back to the old order and shows this suite fails it.
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repositoryRoot = join(here, '..', '..')
const workflow = readFileSync(join(repositoryRoot, '.github', 'workflows', 'quality-gates.yml'), 'utf8')

const BOUNDARY = 'Measure the HAW-70 witness launch boundary and grant only what it names'
const RELEASE = 'Release the HAW-70 witness confinement'

/** The step's `run: |` body, dedented exactly as the runner would hand it to bash. */
export function stepScript(text, name) {
  const lines = text.split('\n')
  const header = lines.findIndex((line) => line.trim() === `- name: ${name}`)
  assert.ok(header >= 0, `the workflow no longer carries a step named ${name}`)
  const stepIndent = lines[header].indexOf('- name:')
  let runAt = -1
  for (let i = header + 1; i < lines.length; i += 1) {
    const line = lines[i]
    if (line.trim().length === 0) continue
    const lead = line.length - line.trimStart().length
    if (lead <= stepIndent) break
    if (/^\s*run:\s*\|\s*$/.test(line)) { runAt = i; break }
  }
  assert.ok(runAt > 0, `the ${name} step no longer carries a literal run block`)
  const bodyIndent = (lines[runAt].length - lines[runAt].trimStart().length) + 2
  const body = []
  for (let i = runAt + 1; i < lines.length; i += 1) {
    const line = lines[i]
    if (line.trim().length === 0) { body.push(''); continue }
    if (line.length - line.trimStart().length < bodyIndent) break
    body.push(line.slice(bodyIndent))
  }
  assert.ok(body.length > 5, `the ${name} run block came back empty`)
  assert.ok(!body.join('\n').includes('${{'), `the ${name} run block carries a runner expression`)
  return body.join('\n')
}

const double = (dir, name, body) => {
  const path = join(dir, name)
  writeFileSync(path, body.endsWith('\n') ? body : `${body}\n`)
  chmodSync(path, 0o755)
}

/**
 * One sandbox per scenario: a fake checkout, a bin of doubles, an ACL model
 * and a control file the probe double reads THROUGH `env -i` (which wipes the
 * environment, so the double derives the sandbox from its own argument).
 */
function sandbox(control) {
  const base = mkdtempSync(join(tmpdir(), 'haw70-acl-lifecycle-'))
  const bin = join(base, 'bin')
  const acl = join(base, 'acl')
  const backend = join(base, 'checkout', 'backend')
  mkdirSync(bin, { recursive: true })
  mkdirSync(acl, { recursive: true })
  mkdirSync(join(backend, 'scripts'), { recursive: true })
  mkdirSync(join(backend, 'src', 'tenants'), { recursive: true })
  // The components a grant is applied to must EXIST, because the teardown
  // skips a recorded path that is gone. Real directories inside the sandbox.
  const deny = (name) => join(base, 'deny', name)
  for (const name of control.blockers ?? []) mkdirSync(deny(name), { recursive: true })
  // The real probe bytes, because the step hashes them and refuses a mismatch.
  copyFileSync(join(here, 'haw70-witness-launch-boundary.mjs'),
    join(backend, 'scripts', 'haw70-witness-launch-boundary.mjs'))
  writeFileSync(join(backend, 'src', 'tenants',
    'tenant-health-mixed-version.database-integration.test.ts'), '// fixture\n')

  const log = join(base, 'calls.log')
  writeFileSync(log, '')
  const env = {
    DBL_LOG: log,
    DBL_ACL: acl,
    DBL_SANDBOX: base,
    DBL_VERDICTS: control.verdicts ?? '0',
    DBL_BLOCKERS: (control.blockers ?? []).map((name) => deny(name)).join(':'),
    DBL_GROUP: 'haw70witness',
    ...(control.uid === undefined ? {} : { DBL_UID: control.uid }),
    ...(control.setfaclFailAt === undefined ? {} : { DBL_SETFACL_FAIL_AT: String(control.setfaclFailAt) }),
    ...(control.revokeFails ? { DBL_SETFACL_X_FAIL: '1' } : {}),
    ...(control.survivor ? { DBL_SURVIVOR: '1' } : {}),
  }
  // `env -i` reaches the probe, so its control travels by file, not by export.
  writeFileSync(join(base, 'control.env'),
    Object.entries(env).map(([key, value]) => `${key}='${value}'`).join('\n') + '\n')

  double(bin, 'node', [
    '#!/bin/sh',
    '# The probe double. Reads its script through the sandbox it was staged in,',
    '# because the step invokes it under `env -i` with a closed variable set.',
    'sandbox="$(cd "$(dirname "$1")/.." && pwd)"',
    '. "${sandbox}/control.env"',
    'echo "probe sha=${GITHUB_SHA:-UNSET} workspace=${GITHUB_WORKSPACE:-UNSET} released=${HAWKVIEW_HAW70_RELEASED_COMMIT:-UNSET} home=${HOME:-UNSET}" >> "${DBL_LOG}"',
    'round=1',
    'if [ -f "${sandbox}/round" ]; then round="$(cat "${sandbox}/round")"; fi',
    'echo $((round + 1)) > "${sandbox}/round"',
    'verdict="$(printf %s "${DBL_VERDICTS}" | cut -d: -f"${round}")"',
    'blocker="$(printf %s "${DBL_BLOCKERS}" | cut -d: -f"${round}")"',
    'if [ -z "${verdict}" ]; then verdict=0; fi',
    'echo "launch boundary round ${round}"',
    'if [ "${verdict}" = "11" ]; then',
    '  echo "search DENIED  ${blocker} EACCES"',
    '  echo "search DENIED  ${blocker}/deeper EACCES"',
    'fi',
    'exit "${verdict}"',
  ].join('\n'))

  double(bin, 'sudo', [
    '#!/bin/sh',
    'echo "sudo $*" >> "${DBL_LOG}"',
    'while [ "$1" = "-u" ] || [ "$1" = "-E" ]; do',
    '  if [ "$1" = "-u" ]; then shift 2; else shift; fi',
    'done',
    'exec "$@"',
  ].join('\n'))

  double(bin, 'setfacl', [
    '#!/bin/sh',
    'echo "setfacl $*" >> "${DBL_LOG}"',
    'mode="$1"',
    'target="$3"',
    'key="$(printf %s "${target}" | sed "s|/|_|g")"',
    'if [ "${mode}" = "-m" ]; then',
    '  # The entry IS applied before any failure is reported, which is the',
    '  # dangerous shape: a non-zero setfacl that nonetheless widened a path.',
    '  : > "${DBL_ACL}/${key}"',
    '  grants=0',
    '  if [ -f "${DBL_ACL}/.grants" ]; then grants="$(cat "${DBL_ACL}/.grants")"; fi',
    '  grants=$((grants + 1))',
    '  echo "${grants}" > "${DBL_ACL}/.grants"',
    '  if [ "${DBL_SETFACL_FAIL_AT:-}" = "${grants}" ]; then exit 1; fi',
    '  exit 0',
    'fi',
    'if [ "${mode}" = "-x" ]; then',
    '  if [ -n "${DBL_SETFACL_X_FAIL:-}" ]; then exit 1; fi',
    '  rm -f "${DBL_ACL}/${key}"',
    '  exit 0',
    'fi',
    'exit 64',
  ].join('\n'))

  double(bin, 'getfacl', [
    '#!/bin/sh',
    'echo "getfacl $*" >> "${DBL_LOG}"',
    'target=""',
    'for argument in "$@"; do',
    '  case "${argument}" in -*) ;; *) target="${argument}" ;; esac',
    'done',
    'key="$(printf %s "${target}" | sed "s|/|_|g")"',
    'if [ -f "${DBL_ACL}/${key}" ]; then echo "user:haw70witness:--x"; fi',
    'exit 0',
  ].join('\n'))

  double(bin, 'id', [
    '#!/bin/sh',
    'echo "id $*" >> "${DBL_LOG}"',
    'case "$1" in',
    '  -gn) echo "${DBL_GROUP}" ;;',
    '  -u) if [ -n "${DBL_UID:-}" ] && [ ! -f "${DBL_SANDBOX}/userdel" ]; then echo "${DBL_UID}"; else exit 1; fi ;;',
    '  *) exit 64 ;;',
    'esac',
  ].join('\n'))

  double(bin, 'install', [
    '#!/bin/sh',
    'echo "install $*" >> "${DBL_LOG}"',
    'source=""',
    'target=""',
    'while [ $# -gt 0 ]; do',
    '  case "$1" in',
    '    -o|-g|-m) shift 2 ;;',
    '    *) if [ -z "${source}" ]; then source="$1"; else target="$1"; fi; shift ;;',
    '  esac',
    'done',
    'cp "${source}" "${target}"',
  ].join('\n'))

  double(bin, 'sha256sum', [
    '#!/bin/sh',
    'exec /usr/bin/shasum -a 256 "$@"',
  ].join('\n'))

  double(bin, 'mktemp', [
    '#!/bin/sh',
    'echo "mktemp $*" >> "${DBL_LOG}"',
    '# The scratch stays INSIDE the sandbox, so no double ever writes to /tmp',
    '# directly and the teardown has nothing outside it to remove.',
    'mkdir -p "${DBL_SANDBOX}/scratch"',
    'echo "${DBL_SANDBOX}/scratch"',
  ].join('\n'))

  double(bin, 'namei', [
    '#!/bin/sh',
    'echo "namei $*" >> "${DBL_LOG}"',
  ].join('\n'))

  double(bin, 'chown', ['#!/bin/sh', 'echo "chown $*" >> "${DBL_LOG}"'].join('\n'))
  double(bin, 'pkill', ['#!/bin/sh', 'echo "pkill $*" >> "${DBL_LOG}"'].join('\n'))
  double(bin, 'pgrep', [
    '#!/bin/sh',
    'echo "pgrep $*" >> "${DBL_LOG}"',
    'if [ -n "${DBL_SURVIVOR:-}" ]; then echo "4242 node"; exit 0; fi',
    'exit 1',
  ].join('\n'))
  double(bin, 'userdel', [
    '#!/bin/sh',
    'echo "userdel $*" >> "${DBL_LOG}"',
    '# The account really goes away, so the final `id -u` check sees what the',
    '# runner would see rather than a uid the double keeps answering for.',
    ': > "${DBL_SANDBOX}/userdel"',
  ].join('\n'))
  for (const command of ['iptables', 'ip6tables']) {
    double(bin, command, ['#!/bin/sh', `echo "${command} $*" >> "\${DBL_LOG}"`].join('\n'))
  }
  double(bin, 'rm', [
    '#!/bin/sh',
    'echo "rm $*" >> "${DBL_LOG}"',
    '# Fail closed: a double never removes anything outside its own sandbox.',
    'for argument in "$@"; do',
    '  case "${argument}" in',
    '    -*) ;;',
    '    "${DBL_SANDBOX}"/*) /bin/rm -rf "${argument}" ;;',
    '    *) echo "refusing to remove ${argument} outside the sandbox" >&2; exit 1 ;;',
    '  esac',
    'done',
  ].join('\n'))

  return { base, bin, backend, log, env, deny }
}

function runStep(box, script, extra = {}) {
  const githubEnv = join(box.base, 'github_env')
  writeFileSync(githubEnv, '')
  const result = spawnSync('/bin/bash', ['-c', script], {
    cwd: box.backend,
    encoding: 'utf8',
    env: {
      PATH: `${box.bin}:/usr/bin:/bin`,
      HOME: box.base,
      GITHUB_ENV: githubEnv,
      GITHUB_WORKSPACE: join(box.base, 'checkout'),
      GITHUB_SHA: '6207c7484b026e184c664010cbc0fb7f15672a06',
      ...box.env,
      ...extra,
    },
  })
  const exported = {}
  for (const line of readFileSync(githubEnv, 'utf8').split('\n')) {
    const index = line.indexOf('=')
    if (index > 0) exported[line.slice(0, index)] = line.slice(index + 1)
  }
  return { ...result, exported, calls: readFileSync(box.log, 'utf8'),
    output: `${result.stdout ?? ''}${result.stderr ?? ''}` }
}

const acquisition = stepScript(workflow, BOUNDARY)
const release = stepScript(workflow, RELEASE)

test('the extracted scripts are the real ones, not a convenient paraphrase', () => {
  assert.match(acquisition, /set -euo pipefail/)
  assert.match(acquisition, /sudo setfacl -m 'u:haw70witness:--x'/)
  assert.match(acquisition, /HAW70_WITNESS_ACL_GRANTS=/)
  assert.match(release, /sudo userdel haw70witness/)
  assert.match(release, /setfacl -x 'u:haw70witness'/)
})

test('a clean boundary grants nothing and records no inventory', () => {
  const box = sandbox({ verdicts: '0' })
  try {
    const run = runStep(box, acquisition)
    assert.equal(run.status, 0, run.output)
    assert.equal(run.exported.HAW70_WITNESS_ACL_GRANTS, undefined,
      'a run that needed no grant must not claim one')
    assert.ok(run.exported.HAW70_SCRATCH, 'the scratch is exported before anything can fail')
    assert.doesNotMatch(run.calls, /setfacl -m/, 'nothing was granted')
    assert.match(run.output, /no permission change was needed/)
    // The closed environment still carried the identities the probe needs.
    assert.match(run.calls, /probe sha=6207c7484b026e184c664010cbc0fb7f15672a06 workspace=\S+ released=8acedbf42fffa9e9933d454280a7567589c33507/)
  } finally { rmSync(box.base, { recursive: true, force: true }) }
})

test('a grant followed by a dependency fault is still in the teardown inventory', () => {
  const box = sandbox({ verdicts: '11:13', blockers: ['one'], uid: '995' })
  try {
    const run = runStep(box, acquisition)
    assert.equal(run.status, 13, `the dependency verdict must propagate: ${run.output}`)
    assert.equal(run.exported.HAW70_WITNESS_ACL_GRANTS, box.deny('one'),
      'the grant was recorded BEFORE the round that failed')
    assert.match(run.output, /not a traversal fault, so nothing is granted/)
    assert.equal((run.calls.match(/^setfacl -m/gm) ?? []).length, 1,
      'exactly one grant, and no grant in answer to the dependency fault')

    const teardown = runStep(box, release, {
      HAW70_WITNESS_ACL_GRANTS: run.exported.HAW70_WITNESS_ACL_GRANTS,
      HAW70_SCRATCH: run.exported.HAW70_SCRATCH,
    })
    assert.ok(teardown.calls.includes(`setfacl -x u:haw70witness ${box.deny('one')}`),
      teardown.calls)
    assert.match(teardown.calls, /userdel haw70witness/)
    assert.equal(teardown.status, 0, teardown.output)
  } finally { rmSync(box.base, { recursive: true, force: true }) }
})

test('a setfacl that fails AFTER applying is still in the teardown inventory', () => {
  const box = sandbox({ verdicts: '11:0', blockers: ['partial'], uid: '995', setfaclFailAt: 1 })
  try {
    const run = runStep(box, acquisition)
    assert.notEqual(run.status, 0, 'a failed setfacl must not be absorbed')
    assert.equal(run.exported.HAW70_WITNESS_ACL_GRANTS, box.deny('partial'),
      'the inventory is written before the grant, so a partial application is still owned')

    const teardown = runStep(box, release, {
      HAW70_WITNESS_ACL_GRANTS: run.exported.HAW70_WITNESS_ACL_GRANTS,
      HAW70_SCRATCH: run.exported.HAW70_SCRATCH,
    })
    assert.ok(teardown.calls.includes(`setfacl -x u:haw70witness ${box.deny('partial')}`),
      'the widening the failed grant left behind was removed')
    assert.equal(teardown.status, 0, teardown.output)
  } finally { rmSync(box.base, { recursive: true, force: true }) }
})

test('exhausted retries leave every granted component owned', () => {
  const box = sandbox({ verdicts: '11:11:11:11',
    blockers: ['a', 'b', 'c', 'd'], uid: '995' })
  try {
    const run = runStep(box, acquisition)
    assert.equal(run.status, 11, run.output)
    assert.match(run.output, /did not converge/)
    assert.equal(run.exported.HAW70_WITNESS_ACL_GRANTS,
      [box.deny('a'), box.deny('b'), box.deny('c')].join(':'),
      'three rounds granted, the fourth refused to converge, and all three are owned')
    assert.ok(!run.calls.includes(`setfacl -m u:haw70witness:--x ${box.deny('d')}`),
      'the convergence guard fires BEFORE a fourth grant')

    const teardown = runStep(box, release, {
      HAW70_WITNESS_ACL_GRANTS: run.exported.HAW70_WITNESS_ACL_GRANTS,
      HAW70_SCRATCH: run.exported.HAW70_SCRATCH,
    })
    for (const name of ['a', 'b', 'c']) {
      assert.ok(teardown.calls.includes(`setfacl -x u:haw70witness ${box.deny(name)}`),
        `${box.deny(name)} was never revoked`)
    }
    assert.match(teardown.calls, /userdel haw70witness/)
    assert.equal(teardown.status, 0, teardown.output)
  } finally { rmSync(box.base, { recursive: true, force: true }) }
})

test('the step grants the SHALLOWEST denial, not the deepest reported', () => {
  const box = sandbox({ verdicts: '11:0', blockers: ['shallow'], uid: '995' })
  try {
    const run = runStep(box, acquisition)
    assert.equal(run.status, 0, run.output)
    assert.ok(run.calls.includes(`setfacl -m u:haw70witness:--x ${box.deny('shallow')}`), run.calls)
    assert.doesNotMatch(run.calls, /setfacl -m [^\n]*\/deeper/,
      'the deeper component is denied only because the shallow one is')
  } finally { rmSync(box.base, { recursive: true, force: true }) }
})

test('an unproved revocation KEEPS the account that can still remove it', () => {
  const box = sandbox({ verdicts: '11:0', blockers: ['stuck'], uid: '995', revokeFails: true })
  try {
    const run = runStep(box, acquisition)
    assert.equal(run.status, 0, run.output)
    const teardown = runStep(box, release, {
      HAW70_WITNESS_ACL_GRANTS: run.exported.HAW70_WITNESS_ACL_GRANTS,
      HAW70_SCRATCH: run.exported.HAW70_SCRATCH,
    })
    assert.notEqual(teardown.status, 0, 'an unrevoked widening must fail the teardown')
    assert.ok(teardown.output.includes(`the traversal grant on ${box.deny('stuck')} survived teardown`),
      teardown.output)
    assert.match(teardown.output, /the witness account is RETAINED/)
    assert.doesNotMatch(teardown.calls, /userdel/,
      'deleting the account would leave the widening unremovable by name')
    assert.match(teardown.output, /witness uid RETAINED deliberately/)
  } finally { rmSync(box.base, { recursive: true, force: true }) }
})

test('a recorded component that never received an entry is not a failure', () => {
  // The record is written before the grant, so this is the ordinary shape of a
  // crash between the two: an inventory entry with no ACL behind it.
  const box = sandbox({ verdicts: '0', uid: '995' })
  try {
    const teardown = runStep(box, release, {
      HAW70_WITNESS_ACL_GRANTS: join(box.base, 'checkout'),
      HAW70_SCRATCH: join(box.base, 'scratch'),
    })
    assert.match(teardown.output, /no traversal grant is present on/)
    assert.match(teardown.calls, /userdel haw70witness/)
    assert.equal(teardown.status, 0, teardown.output)
  } finally { rmSync(box.base, { recursive: true, force: true }) }
})

test('a recorded component that no longer exists is reported, not fatal', () => {
  const box = sandbox({ verdicts: '0', uid: '995' })
  try {
    const teardown = runStep(box, release, {
      HAW70_WITNESS_ACL_GRANTS: join(box.base, 'gone-entirely'),
      HAW70_SCRATCH: join(box.base, 'scratch'),
    })
    assert.match(teardown.output, /no longer exists; nothing to revoke/)
    assert.match(teardown.calls, /userdel haw70witness/)
    assert.equal(teardown.status, 0, teardown.output)
  } finally { rmSync(box.base, { recursive: true, force: true }) }
})

test('a survivor keeps the confinement AND names the grants retained with it', () => {
  const box = sandbox({ verdicts: '0', uid: '995', survivor: true })
  try {
    const teardown = runStep(box, release, {
      HAW70_WITNESS_ACL_GRANTS: '/sandbox/kept',
      HAW70_SCRATCH: join(box.base, 'scratch'),
    })
    assert.equal(teardown.status, 1, teardown.output)
    assert.match(teardown.output, /confinement RETAINED/)
    assert.match(teardown.output, /traversal grants RETAINED with the account: \/sandbox\/kept/)
    assert.doesNotMatch(teardown.calls, /userdel/)
    assert.doesNotMatch(teardown.calls, /iptables -D OUTPUT/,
      'the chain stays while a live process is still inside it')
  } finally { rmSync(box.base, { recursive: true, force: true }) }
})

test('grants recorded with the account already gone are reported, not absorbed', () => {
  const box = sandbox({ verdicts: '0' })
  try {
    const teardown = runStep(box, release, {
      HAW70_WITNESS_ACL_GRANTS: '/sandbox/orphan',
      HAW70_SCRATCH: join(box.base, 'scratch'),
    })
    assert.notEqual(teardown.status, 0)
    assert.match(teardown.output, /cannot be revoked by name/)
  } finally { rmSync(box.base, { recursive: true, force: true }) }
})

test('the staged probe is refused when its bytes do not match the source', () => {
  const box = sandbox({ verdicts: '0' })
  try {
    // `install` is the staging step; a double that stages something else models
    // a drifted copy without touching the reviewed source.
    double(box.bin, 'install', [
      '#!/bin/sh',
      'echo "install $*" >> "${DBL_LOG}"',
      'target=""',
      'while [ $# -gt 0 ]; do',
      '  case "$1" in -o|-g|-m) shift 2 ;; *) target="$1"; shift ;; esac',
      'done',
      'echo "// drifted" > "${target}"',
    ].join('\n'))
    const run = runStep(box, acquisition)
    assert.notEqual(run.status, 0)
    assert.match(run.output, /the staged probe does not match the reviewed source/)
    assert.ok(run.exported.HAW70_SCRATCH,
      'the scratch is still owned, because it is exported before the staging can fail')
  } finally { rmSync(box.base, { recursive: true, force: true }) }
})

test('the step fails closed when setfacl is unavailable, and never widens with chmod', () => {
  const box = sandbox({ verdicts: '11:0', blockers: ['one'] })
  try {
    rmSync(join(box.bin, 'setfacl'))
    const run = runStep(box, acquisition)
    assert.equal(run.status, 11, run.output)
    assert.match(run.output, /setfacl is unavailable, and widening with chmod is not an acceptable substitute/)
    assert.doesNotMatch(run.calls, /chmod o\+x/)
  } finally { rmSync(box.base, { recursive: true, force: true }) }
})

test('an absent namei does not abort the measurement', () => {
  const box = sandbox({ verdicts: '0' })
  try {
    rmSync(join(box.bin, 'namei'))
    const run = runStep(box, acquisition)
    assert.equal(run.status, 0, run.output)
    assert.match(run.output, /namei unavailable; relying on the probe/)
  } finally { rmSync(box.base, { recursive: true, force: true }) }
})

test('NEGATIVE CONTROL: the recorded inventory is lost when the export moves back after the loop', () => {
  // The defect this suite was written for, reintroduced by transforming the
  // real script. If this control ever passes, the scenarios above have stopped
  // measuring ownership and are passing by construction.
  const moved = acquisition
    .replace(/^\s*granted="\$\{granted\}\$\{granted:\+:\}\$\{blocker\}"\n\s*echo "HAW70_WITNESS_ACL_GRANTS=\$\{granted\}" >> "\$GITHUB_ENV"\n/m,
      '            granted="${granted}${granted:+:}${blocker}"\n')
    .replace(/^(\s*)done\n/m, '$1done\n$1echo "HAW70_WITNESS_ACL_GRANTS=${granted}" >> "$GITHUB_ENV"\n')
  assert.notEqual(moved, acquisition, 'the transformation did not apply, so this control is vacuous')
  const box = sandbox({ verdicts: '11:13', blockers: ['one'], uid: '995' })
  try {
    const run = runStep(box, moved)
    assert.equal(run.status, 13, run.output)
    assert.equal((run.calls.match(/^setfacl -m/gm) ?? []).length, 1,
      'the transformed script still grants, so the loss below is about the record only')
    assert.equal(run.exported.HAW70_WITNESS_ACL_GRANTS, undefined,
      'the old order loses the inventory -- which is exactly what this suite detects')
  } finally { rmSync(box.base, { recursive: true, force: true }) }
})
