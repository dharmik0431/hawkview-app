// HAW-70 migration-session diagnostic V2: CI-only verification, revision R2. NEVER MERGE.
//
// Draft for Codex review. It belongs only on the never-merged verification ref
// VERIFICATION_REF, cut from released 8acedbf with exactly two added files: this
// test and haw70-diagnostic-v2.sh (the delivered V2, byte for byte). The existing
// "Backend standalone script tests" step of the registered "Required quality
// gates" backend job (node --test scripts/*.test.mjs) runs it after a
// workflow_dispatch on that ref. No workflow changes.
//
// R2 supersedes the withheld first package (test eec5345c) and folds in the
// independent review of drafts 132e5643 through 31774cb0:
// - no sudo and no cache eviction of any kind;
// - repository, workflow path and ref, job, event and base tree are bound
//   before any Docker or database action, and the service mapping is proven;
// - a ledger records every resource this run acquires; cleanup undoes only
//   ledger entries and verifies each result, including residual containers;
// - one ownership rule for every target and resource, in the normal flow and
//   on failure (see "authority" below): the Docker endpoint is the runner's
//   local socket from the first call, the database target counts only after
//   the service mapping is proven, and nothing is removed, reset or terminated
//   without positive evidence that this run created it;
// - catalog privileges are changed, witnessed as the fixture login and restored
//   in the target database itself;
// - one strict evidence contract: exact ordered records and fields, genuine
//   exec and container status, no OOM outside the M3 low-limit probe (whose
//   OOM outcome has its own contract: exact record order, integrity reasons
//   derived from the execution record as V2 derives them, kill-only stderr and
//   a server witness), an independent server-log witness for every database
//   case, and no success inferred from a wrapper exit or DONE;
// - every fixture container keeps an idle holder as PID 1, so a host-side
//   observer reads the container cgroup after process-tree extinction and
//   before teardown. Survivors are failures, never masked by teardown;
// - cleanup first stops new work, kills this run's child processes and waits
//   for in-flight work, and no case starts after a fixed run budget.
//
// Known V2 defects are blockers (README). Their cases assert the correct
// behaviour and are expected to fail against V2. Assertions are never relaxed
// to qualify V2.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, before, describe, test } from 'node:test'
import pg from 'pg'

// ---------------------------------------------------------------- binding and pins

const REPOSITORY = 'dharmik0431/hawkview-app'
const WORKFLOW_FILE = '.github/workflows/quality-gates.yml'
const WORKFLOW_BLOB = 'd9614241ad06ef83f5ba67e339d53cdb20fa83bf'
const WORKFLOW_NAME = 'Required quality gates'
const JOB_ID = 'backend-quality'
const VERIFICATION_BRANCH = 'haw70/diagnostic-ci-verification-r2-20261216'
const VERIFICATION_REF = 'refs/heads/' + VERIFICATION_BRANCH
const BASE_COMMIT = '8acedbf42fffa9e9933d454280a7567589c33507'
const JOB_DATABASE_URL = 'postgresql://hawkview_ci:hawkview_ci@127.0.0.1:5432/hawkview_ci'
const TARGET_ADMIN_URL = 'postgresql://hawkview_ci:hawkview_ci@127.0.0.1:5432/postgres'
const SERVICE_IMAGE = 'postgres:16-alpine'
const IMAGE = 'haw70-diagnostic-ci:verification-r2'
const LABEL_KEY = 'haw70ci.run'
const ENGINE_COMMIT = 'e922089b7d7502aff4249d5da3420f6fa55fc6ad'
const ENGINE_TARGET = 'debian-openssl-3.0.x'
const ENGINE_FILE = 'schema-engine-' + ENGINE_TARGET
const ENGINE_CACHE_DIR = '/root/.cache/prisma/master/' + ENGINE_COMMIT + '/' + ENGINE_TARGET
const CLI_PATH = '/app/node_modules/prisma/build/index.js'
const SCRIPT_URL = new URL('./haw70-diagnostic-v2.sh', import.meta.url)
const BACKEND_DIR = fileURLToPath(new URL('..', import.meta.url))
const REPO_DIR = fileURLToPath(new URL('../..', import.meta.url))
const ADDED = ['haw70-diagnostic-ci.test.mjs', 'haw70-diagnostic-v2.sh']

const PIN = {
  script: 'aaa7db851165ad01ec4391a892d844ab66ae20c3cfc3f2ab53873c196cd11900',
  scriptBlob: 'a682dde075b6bb542cf3f438a4131290610e05b8',
  stageA: 'c63aab114c3e57603a2b0f8d37a8354aa544bf5d09ed5165014389b2352a25a0',
  sql: 'a7b5c200afbfed539392ca8d724039fbea9f340d882ac483257fc36054ba9099',
  runner: '80efcdfeaeb2921a37bf8e219e68bf84914addf636d95abb681e2edc54bd4cc5',
  integrity: '5520b2c305f556044602712f91680bf5bebba6b4f60218a6eccd971875dd78ce',
}
// SHA-256 of `git ls-tree --full-tree` lines at 8acedbf (each line plus "\n"),
// leaving out the named entry. Proves the checkout is 8acedbf plus ADDED only.
const BASE_DIGEST = {
  rootExceptBackend: '49bd0346dd497a2567b9faf7b0df9e900ab4b272f5c57a72fec5445374fb42a7',
  backendExceptScripts: '877eeb06d16f4bad62e7843109ea747df820f59cde3f2b3ef0a9bca9c116679d',
  scripts: '9c06b51792573d00fc4345be874988963a7c475384a90714757fb967904d90e0',
}

// Any of these in the step environment is an outside target or an unexpected
// credential path. Only names are ever reported.
const FORBIDDEN_ENV = ['DIRECT_URL', 'SHADOW_DATABASE_URL', 'HAWKVIEW_DATABASE_URL', 'TEST_DATABASE_URL',
  'DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG', 'DOCKER_TLS_VERIFY', 'DOCKER_CERT_PATH', 'NODE_PG_FORCE_NATIVE',
  'HAWKVIEW_RUN_CRON_IMAGE_TESTS']
const FORBIDDEN_ENV_PATTERN = /^(PG[A-Z0-9_]*|RENDER_[A-Z0-9_]*|HAWKVIEW_HAW70_[A-Z0-9_]*)$/

// ---------------------------------------------------------------- limits

const MiB = 1048576
const MIN_HEADROOM_MIB = 512 // V2's own headroom gate: the diagnostic tree must fit in it
const PROPOSED_BOUND_MIB = 256 // the proposed discharge criterion: every phase peak at most half the headroom
const CHARGE_BATCH_BYTES = 64 * 4096 // one memcg charge batch: tolerance for racy watermark reads
const CALIBRATION_BYTES = 96 * MiB
const PIDS_LIMIT = 256
const S_CONCURRENCY = 3
const EXTINCTION_DEADLINE_MS = 15_000
const READY_DEADLINE_MS = 10_000
const POLL_MS = 100
const CONNECT_TIMEOUT_MS = 30_000
// Run budget. The registered job allows 25 minutes for every step, and this
// step is followed by the cron image build and smoke. No case starts later
// than CASE_START_BUDGET_MS after this file loads; a case that cannot start is
// a named failure. Cleanup waits at most SETTLE_MS for in-flight work.
const MODULE_START = Date.now()
const BUILD_TIMEOUT_MS = 8 * 60_000
const SETUP_TIMEOUT_MS = 12 * 60_000
const CASE_START_BUDGET_MS = 13 * 60_000
const SETTLE_MS = 90_000

// ---------------------------------------------------------------- synthetic fixture values

const PASSWORD = 'synthetic-haw70-not-a-real-credential'
const WRONG_PASSWORD = 'synthetic-haw70-wrong-credential'
const STUB_URL = 'postgresql://stub-user:synthetic-stub-credential@stub.invalid:5432/postgres'
const SYNTHETIC_SERVICE = 'synthetic-haw70-ci-service'
const MATCH_LOGIN = 'postgres' // synthetic stand-in for the login role V2 expects
const NEGATIVE_LOGIN = 'haw70_fx_login'
const MEMBER_ROLE = 'haw70_fx_member'
const MISSING_DB = 'haw70_fx_missing'
const FIXTURE_ROLES = [MATCH_LOGIN, NEGATIVE_LOGIN, MEMBER_ROLE]
const SENTINELS = [PASSWORD, WRONG_PASSWORD, 'synthetic-stub-credential', 'stub.invalid', 'haw70-pg', 'postgresql://',
  'hawkview_ci', 'haw70_fx_', 'synthetic-scrub-secret', 'db.example.invalid', 'haw70_secret', 'haw70user', 'P3018',
  SYNTHETIC_SERVICE]
const LINE = /^HAW70(CI)?_[A-Z0-9_]+( |$)/

const state = {
  runKey: null, nonce: null, facts: {}, service: null, serviceIp: null, serviceNetworks: null, runningBefore: null,
  network: null, subnet: null, admin: null, target: null, texts: null, testBlob: null, dirs: null,
  settingsSnapshot: null, acl: null, catalogTouched: false, peaks: {}, peakLimits: {},
  roleOids: [], aborted: false, cleaning: false, elapsed: {}, setup: null, overlapStuck: false,
  owner: null, endpointLocal: false, confirmed: { preflight: false, mapping: false }, networkId: null,
  postgresDbOid: null, matchOid: null, settingsOutside: null,
}

// Every resource this run creates is recorded here before it is created.
// Cleanup undoes ledger entries only, newest first, and verifies each. Once
// cleanup has begun, nothing new may be acquired.
const ledger = []
const acquire = (name, kind, undo, verify) => {
  if (state.aborted) throw new Error('cleanup has begun: ' + name + ' not created')
  ledger.push({ name, kind, undo, verify })
}

// ---------------------------------------------------------------- authority
//
// One rule for every target and resource, in the normal flow and on failure:
// authority comes only from positive evidence this run produced, never from a
// name, a prefix, a flag set after a call returned, or a failed inspection.
// - Endpoint. Every Docker call is bound to the runner's local engine socket
//   from the first call (DOCKER_HOST is set for each Docker process, the step
//   may not set any Docker variable, and the socket is checked locally before
//   any call). The database target is fixed; it counts as confirmed only after
//   the service mapping proof. Before that, a pending connection is authority
//   only to close that one client: no service-side check, residue listing or
//   health probe follows a rejection.
// - Marks. Each object this run creates is marked by the operation that
//   creates it: Docker objects carry the owner label (run key plus a
//   per-process nonce) and are then held by their stable ID; roles carry an
//   owner comment written in the same transaction as CREATE ROLE, and their
//   OID. Server settings, role defaults and catalog privileges cannot carry a
//   mark: there the exact pre-change snapshot plus the change's own form stands
//   in for it.
// - Action. Every removal, reset or termination inspects first, treats an
//   object as absent only when the system says so, acts only on what is owned,
//   by its stable ID where one exists, and verifies the result. Anything else
//   (failed or unparsable inspection, a missing or different mark, a different
//   ID, a name now held by another object, a state beyond this run's own
//   change) is left untouched and fails visibly.
const DOCKER_SOCKET = '/var/run/docker.sock'
function confirmLocalEndpoint() {
  let st = null
  try { st = lstatSync(DOCKER_SOCKET) } catch { st = null }
  assert.ok(st !== null && st.isSocket(), 'the runner\'s local Docker socket is missing; no Docker call made')
  state.endpointLocal = true
}

// In-flight work (setup and every test body) is tracked so that cleanup can
// stop it and wait for it before undoing anything. Child processes started by
// that work are killed through one shared signal; cleanup commands are not.
const controller = new AbortController()
const inflight = new Set()
const track = promise => {
  inflight.add(promise)
  const done = () => inflight.delete(promise)
  promise.then(done, done)
  return promise
}
const pastBudget = () => Date.now() - MODULE_START > CASE_START_BUDGET_MS
// Wraps a top-level test body: refuses to start after cleanup began or past
// the run budget, records elapsed time, and is tracked for cleanup.
const tracked = (id, fn) => t => track((async () => {
  if (state.aborted) throw new Error(id + ': cleanup has begun; not started')
  if (state.overlapStuck) throw new Error(id + ': earlier work still running; not started')
  if (pastBudget()) throw new Error(id + ': run budget exhausted; not started')
  // A timed-out earlier test may still be running detached: never overlap it.
  // One failed wait refuses every later test at once.
  const earlier = [...inflight]
  if (earlier.length > 0) {
    try { await bounded(Promise.allSettled(earlier), SETTLE_MS, 'earlier work') } catch {
      state.overlapStuck = true
      throw new Error(id + ': earlier work still running; not started')
    }
  }
  if (pastBudget()) throw new Error(id + ': run budget exhausted; not started')
  const t0 = Date.now()
  try { return await fn(t) } finally { state.elapsed[id] = Date.now() - t0 }
})())
// node:test detaches a running subtest from a timed-out parent and parks later
// ones until after the suite. So every subtest body is tracked on its own, and
// none is started once its parent was cancelled or cleanup has begun; a case
// not started is reported in the evidence, never silently dropped.
const stopped = t => t.signal.aborted || state.aborted
function sub(t, name, body) {
  if (stopped(t)) {
    evidence(name, { problems: ['not started: parent test cancelled or cleanup begun'] })
    return undefined
  }
  return t.test(name, () => track((async () => body())()))
}

// ---------------------------------------------------------------- helpers

const sha256 = data => createHash('sha256').update(data).digest('hex')
const gitBlobId = buf => createHash('sha1').update(Buffer.concat([Buffer.from('blob ' + buf.length + '\0'), buf]))
  .digest('hex')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const msg = e => String(e?.message ?? e).slice(0, 300)
const tagOf = line => (line.indexOf(' ') < 0 ? line : line.slice(0, line.indexOf(' ')))
const bytesOf = memory => Number.parseInt(memory, 10) * MiB
const byteLength = s => String(Buffer.byteLength(s))
const show = value => JSON.stringify(value, (key, x) => {
  if (x instanceof RegExp) return String(x)
  if (typeof x === 'function') return '<' + (x.label ?? 'predicate') + '>'
  return x
})
const evidence = (id, data) => console.log('HAW70CI_EVIDENCE ' + show({ case: id, ...data }))
const redact = line => (SENTINELS.some(s => line.includes(s)) ? '[redacted]' : line)

function run(cmd, args, { cwd, timeoutMs = 120_000, cap = 1 << 20, env = process.env } = {}) {
  const signal = state.cleaning ? undefined : controller.signal
  return new Promise(resolve => {
    const out = { stdout: [], stderr: [] }
    let kept = 0
    let truncated = false
    let timedOut = false
    let spawnError = null
    let settled = false
    let child = null
    const finish = (status, signal) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ status, signal, truncated, timedOut, error: spawnError,
        stdout: Buffer.concat(out.stdout).toString('utf8'), stderr: Buffer.concat(out.stderr).toString('utf8') })
    }
    const timer = setTimeout(() => { timedOut = true; if (child) child.kill('SIGKILL') }, timeoutMs)
    try {
      child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], signal, killSignal: 'SIGKILL' })
    } catch (error) {
      spawnError = String(error.code ?? 'spawn-error')
      finish(null, null)
      return
    }
    const take = name => chunk => {
      if (kept + chunk.length > cap) { truncated = true; return }
      out[name].push(chunk)
      kept += chunk.length
    }
    child.stdout.on('data', take('stdout'))
    child.stderr.on('data', take('stderr'))
    child.on('error', error => {
      spawnError = String(error.code ?? 'spawn-error')
      setTimeout(() => finish(null, null), 1000)
    })
    child.on('close', (status, signal) => finish(status, signal))
  })
}

// Every Docker call goes to the runner's local engine socket and nowhere else.
const docker = (args, opts) => {
  if (state.endpointLocal !== true) throw new Error('Docker endpoint not confirmed local; no Docker call made')
  return run('docker', args, { ...opts, env: { ...process.env, DOCKER_HOST: 'unix://' + DOCKER_SOCKET } })
}
const git = args => run('git', ['-C', REPO_DIR, ...args], { timeoutMs: 30_000 })

async function pool(items, limit, fn) {
  let next = 0
  const worker = async () => {
    for (;;) {
      const i = next
      next += 1
      if (i >= items.length) return
      await fn(items[i], i)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
}

async function bounded(promise, ms, what) {
  let timer = null
  const guard = new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error(what + ' timed out')), ms) })
  try { return await Promise.race([promise, guard]) } finally { clearTimeout(timer) }
}

// pg destroys the socket itself when connecting takes longer than the timeout.
const newClient = config => new pg.Client({ ...config, connectionTimeoutMillis: CONNECT_TIMEOUT_MS })
async function endClient(client, what) {
  try { await bounded(client.end(), 10_000, what + ' close') } catch (error) {
    client.connection?.stream?.destroy()
    throw error
  }
}
// A short-lived helper connection to the confirmed job service: always closed,
// or its socket destroyed when connecting fails.
async function withClient(config, what, fn) {
  if (state.confirmed.mapping !== true) throw new Error(what + ': service mapping not confirmed; no connection opened')
  const c = newClient(config)
  try { await c.connect() } catch (error) {
    c.connection?.stream?.destroy()
    throw error
  }
  try { return await fn(c) } finally { await endClient(c, what) }
}

// ---------------------------------------------------------------- strict matching

const pred = (label, fn) => Object.assign(fn, { label })
const INT = pred('non-negative integer', x => Number.isInteger(x) && x >= 0)
const POSITIVE_BYTES = /^[1-9][0-9]{0,8}$/

// Objects must have exactly the expected keys in exactly the expected order.
function matches(actual, expected) {
  if (typeof expected === 'function') return expected(actual) === true
  if (expected instanceof RegExp) return typeof actual === 'string' && expected.test(actual)
  if (Array.isArray(expected)) {
    return Array.isArray(actual) && actual.length === expected.length && expected.every((e, i) => matches(actual[i], e))
  }
  if (expected !== null && typeof expected === 'object') {
    if (actual === null || typeof actual !== 'object' || Array.isArray(actual)) return false
    const want = Object.keys(expected)
    const got = Object.keys(actual)
    return got.length === want.length && want.every((k, i) => got[i] === k && matches(actual[k], expected[k]))
  }
  return actual === expected
}

function diff(problems, what, actual, expected) {
  if (matches(actual, expected)) return
  problems.push(what + ': got ' + show(actual) + ' want ' + show(expected))
}

// "k=v k=v" with no empty, unnamed or repeated part.
function strictKv(text) {
  if (typeof text !== 'string' || text.length === 0) return null
  const o = {}
  for (const part of text.split(' ')) {
    const m = part.match(/^([a-z0-9_]+)=(.*)$/)
    if (m === null || Object.prototype.hasOwnProperty.call(o, m[1])) return null
    o[m[1]] = m[2]
  }
  return o
}

const exact = want => rest => (rest === want ? [] : ['got ' + show(rest) + ' want ' + show(want)])
const pattern = re => rest => (re.test(rest) ? [] : ['got ' + show(rest) + ' want ' + String(re)])
const kvLine = want => rest => {
  const got = strictKv(rest)
  return matches(got, want) ? [] : ['got ' + show(got) + ' want ' + show(want)]
}
const integrityFail = reasons => exact('fail reasons=' + reasons.join(','))

// The whole stdout must be exactly the expected ordered list of records.
function checkLines(problems, lines, spec) {
  const safe = lines.map(redact)
  const tags = safe.map(tagOf)
  const want = spec.map(s => s[0])
  if (matches(tags, want) === false) {
    problems.push('stdout records: got ' + show(tags) + ' want ' + show(want))
    return
  }
  spec.forEach(([tag, check], i) => {
    const line = safe[i]
    const rest = line.length > tag.length ? line.slice(tag.length + 1) : ''
    if (line !== (rest === '' ? tag : tag + ' ' + rest)) problems.push(tag + ': malformed separator')
    for (const p of check(rest)) problems.push(tag + ': ' + p)
  })
}

function inSubnet(ip, cidr) {
  const [base, bitsText] = String(cidr).split('/')
  const bits = Number(bitsText)
  const quad = /^[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}$/
  if (quad.test(ip) === false || quad.test(base) === false || (bits >= 8 && bits <= 32) === false) return false
  const toInt = a => a.split('.').reduce((n, o) => n * 256 + Number(o), 0)
  const size = 2 ** (32 - bits)
  return Math.floor(toInt(ip) / size) === Math.floor(toInt(base) / size)
}

// ---------------------------------------------------------------- expected runner evidence

const EXEC_OK = { status: 'exited', exit_code: '1', signal: 'none', timed_out: 'no', stdin_error: 'no',
  output_bytes: POSITIVE_BYTES, output_capped: 'no', output_complete: 'yes', record_markers: '1' }
const BASE_UNRESOLVED = ['future-pooled-checkout-may-differ', 'backend-freshness-unproven']
const MISSING_NONE = { prisma_error_codes: 'none', db_error: 'no', categories: 'none' }
const AGE = /^[0-9]{1,10}$/
const obs = (over = {}) => ({ login_role: 'expected', effective_role: 'expected', role_switched: 'no',
  database: 'expected', backend_age_seconds: AGE, transaction_read_only: 'on', statement_timeout_ms: '120000',
  statement_timeout_source: 'database_user', statement_timeout_reset_ms: '120000', lock_timeout_ms: '7000',
  lock_timeout_source: 'user', lock_timeout_reset_ms: '7000', ...over })
const ZERO = { statement_timeout_ms: '0', statement_timeout_source: 'default', statement_timeout_reset_ms: '0',
  lock_timeout_ms: '0', lock_timeout_source: 'default', lock_timeout_reset_ms: '0' }
const lv = (dbRole, role, db, all, cat) => 'db_role=' + dbRole + ' role=' + role + ' db=' + db + ' all=' + all +
  ' boot_ms=0 catalog_default_ms=' + cat
const DEF = (st, lk) => 'statement_timeout: ' + st + ' ; lock_timeout: ' + lk
const NONE_LV = lv('none', 'none', 'none', 'none', 'none')
const UNREADABLE_LV = lv('unreadable', 'unreadable', 'unreadable', 'unreadable', 'undetermined')
const F1_DEFAULTS = DEF(lv('2min', 'none', 'none', 'none', '120000'), lv('none', '7s', 'none', 'none', '7000'))

// Records printed by the extracted runner, in V2's order.
function runnerSpec(c) {
  const spec = [['HAW70_TEXT_SHA256', exact('match')], ...(c.afterText ?? []),
    ['HAW70_EXECUTION', kvLine({ ...EXEC_OK, ...(c.execution ?? {}) })]]
  if (c.reasons) {
    spec.push(['HAW70_INTEGRITY', integrityFail(c.reasons)])
    if (c.missing) spec.push(['HAW70_SESSION_MISSING', kvLine(c.missing)])
  } else {
    spec.push(['HAW70_INTEGRITY', exact('pass')], ['HAW70_OBSERVED', kvLine(c.observed)],
      ['HAW70_DEFAULTS', exact(c.defaults)], ['HAW70_UNRESOLVED', exact(c.unresolved.join(','))])
  }
  spec.push(['HAW70_RESULT', exact(c.result ?? 'inconclusive')])
  return spec
}

const specOf = c => c.spec ?? [...(c.prefix ?? []), ...runnerSpec(c), ['HAW70CI_RUNNER_EXIT', exact('0')]]

// ---------------------------------------------------------------- expected gate evidence (G)

const NODE_V22 = /^v22\.[0-9]{1,3}\.[0-9]{1,3}$/

// The complete HAW70_CONFIGURATION object, keys in V2's insertion order.
function expectedConf(g) {
  const limit = g.limitMib ?? 2048
  const g2 = g.id === 'G2'
  const g3 = g.id === 'G3'
  const g4 = g.id === 'G4'
  const cache = g3 ? 'unreadable' : state.facts.cache
  const reasons = []
  if (g3) reasons.push('release-file-unreadable')
  if (g4) reasons.push('release-file-missing', 'release-migrations-missing')
  if (cache === 'differs') reasons.push('engine-cache-differs')
  if (g3) reasons.push('engine-cache-unreadable', 'alternate-config-present')
  reasons.push('shell-service-not-approved', 'endpoint-not-session-pooler-host', 'login-role-not-expected',
    'project-not-verified', g2 ? 'api-service-not-approved' : 'api-process-not-found')
  if (g3) reasons.push('npmrc-presence-unreadable')
  reasons.push('memory-margin-not-established')
  // The current charge is never zero, so a limit at or below V2's 512 MiB
  // headroom always leaves less than 512 MiB of headroom.
  if (limit <= MIN_HEADROOM_MIB) reasons.push('memory-container-headroom-low')
  if (g3) reasons.push('memory-host-unreadable')
  const memory = { margin_established: false, container: 'v2', levels_checked: 1, levels_bounded: 1,
    binding_level: 'own', limit_mib: limit, current_mib: INT, headroom_mib: INT, host: g3 ? 'unreadable' : 'ok' }
  if (g3 === false) memory.host_available_mib = INT
  return {
    probe: 'HAW70_CONFIGURATION',
    runtime: { node_version: state.facts.node, exec_path_expected: true, node_major_expected: true,
      node_version_env_matches: true, home_absolute: true },
    release_files: { 'prisma.config.ts': 'match', 'package.json': g3 ? 'unreadable' : 'match',
      'package-lock.json': 'match', 'prisma/schema.prisma': g4 ? 'absent' : 'match' },
    migrations_file_count: g4 ? -1 : 82,
    migrations: g4 ? 'absent' : 'match',
    runtime_files: { match: 14 },
    prisma_bin: 'match',
    prisma_versions_match: true,
    engine: { file: 'ok', contains_engines_commit: true, sole_in_package: true, fallback_copies: 0, cache },
    alternate_config: g3 ? 'present' : 'absent',
    dotenv_file: 'absent',
    shell: { release_matches: true, service_matches: false, advisory_lock_override_absent: true, override_names: [] },
    endpoint: { parsed: true, raw_chars_ok: true, scheme_ok: true, session_pooler_host: false, session_port: 'explicit',
      login_role_expected: false, project_matches: false, database_expected: true, param_names: [],
      other_param_count: 0, repeated_param: false, options_present: false, target_param_present: false },
    api_process_count: g2 ? 1 : 0,
    api: g2 ? [{ cwd_is_app: true, environ_readable: true, same_cgroup_as_shell: true, node_runtime_same: true,
      release_matches: true, service_matches: false, advisory_lock_override_absent: true, override_names: [],
      compared_name_count: 5, differing_names: [], database_url_equal: true }] : [],
    npmrc: g3 ? 'unreadable' : 'absent',
    memory,
    gate: 'blocked',
    gate_reasons: reasons,
  }
}

function confProblems(problems, what, text, g) {
  let conf = null
  try { conf = JSON.parse(text) } catch { conf = null }
  if (conf === null || typeof conf !== 'object' || Array.isArray(conf)) {
    problems.push(what + ': not a JSON object')
    return
  }
  diff(problems, what, conf, expectedConf(g))
  const m = conf.memory
  if (m !== null && typeof m === 'object' && Number.isInteger(m.current_mib) && Number.isInteger(m.headroom_mib)) {
    const sum = m.current_mib + m.headroom_mib
    const limit = g.limitMib ?? 2048
    if (sum !== limit - 1 && sum !== limit) problems.push(what + ': memory current_mib + headroom_mib = ' + sum)
  }
}

const confLine = g => rest => {
  const p = []
  confProblems(p, 'object', rest, g)
  return p
}

// ---------------------------------------------------------------- container scripts and inputs

const INTEGRITY_LINE = 'HAW70_SQL="$(cat /ci/sql.txt)" HAW70_RUNNER="$(cat /ci/runner.cjs)" ' +
  'node -e "$(cat /ci/integrity.cjs)" || exit 91'
const RUNNER_CMD = 'HAW70_SQL="$(cat /ci/sql.txt)" node -e "$(cat /ci/runner.cjs)"'
const RUNNER_TAIL = ['rc=$?', 'echo "HAW70CI_RUNNER_EXIT $rc"', 'exit "$rc"']
const STAGE_A_LINES = ['node < /ci/stage-a.cjs > /ci-out/stage-a.out 2> /ci-out/stage-a.err',
  'echo "HAW70CI_STAGE_A_EXIT $?"']
// Readiness, not a fixed delay: poll for a file the awaited process writes.
const waitFile = (path, tag) => ['i=0',
  'while [ ! -e ' + path + ' ] && [ "$i" -lt 200 ]; do sleep 0.05; i=$((i + 1)); done',
  'if [ -e ' + path + ' ]; then echo "' + tag + ' yes"; else echo "' + tag + ' no"; fi']

const RUN_SCRIPT = ['cd /app || exit 90', INTEGRITY_LINE, RUNNER_CMD, ...RUNNER_TAIL].join('\n')
const PROBE_SCRIPT = ['cd /app || exit 90', 'node /ci/probe.cjs', INTEGRITY_LINE, RUNNER_CMD, ...RUNNER_TAIL]
  .join('\n')
const INTERRUPT_SCRIPT = ['cd /app || exit 90', INTEGRITY_LINE, RUNNER_CMD + ' &', 'p=$!',
  ...waitFile('/ci-out/stub.ready', 'HAW70CI_READY'), 'kill -TERM "$p"', 'wait "$p"', ...RUNNER_TAIL].join('\n')
const NOT_STARTED_SCRIPT = ['cd /app || exit 90', INTEGRITY_LINE, 'HAW70_SQL= node -e "$(cat /ci/runner.cjs)"',
  ...RUNNER_TAIL].join('\n')
const MEMORY_FULL = ['cd /app || exit 90', ...STAGE_A_LINES, INTEGRITY_LINE, RUNNER_CMD, ...RUNNER_TAIL].join('\n')
const MEMORY_STAGE_A = ['cd /app || exit 90', 'node < /ci/stage-a.cjs > /ci-out/stage-a.out 2> /ci-out/stage-a.err',
  'rc=$?', 'echo "HAW70CI_STAGE_A_EXIT $rc"', 'exit "$rc"'].join('\n')
const CALIBRATION_SCRIPT = ['node /ci/calibrate.cjs', 'rc=$?', 'exit "$rc"'].join('\n')
const tamperScript = (sql, runner) => ['cd /app || exit 90',
  'HAW70_SQL=' + sql + ' HAW70_RUNNER=' + runner + ' node -e "$(cat /ci/integrity.cjs)"', 'rc=$?',
  'echo "HAW70CI_INTEGRITY_EXIT $rc"', 'exit "$rc"'].join('\n')
const TAMPER = {
  T1: tamperScript('"$(cat /ci/sql.txt) "', '"$(cat /ci/runner.cjs)"'),
  T2: tamperScript('"$(cat /ci/sql.txt)"', '"$(cat /ci/runner.cjs);"'),
  T3: tamperScript('', '"$(cat /ci/runner.cjs)"'),
}
const gScript = decoy => ['cd /app || exit 90',
  ...(decoy ? ['node /ci/decoy.cjs dist/main.js < /dev/null > /dev/null 2>&1 &', 'decoy=$!',
    ...waitFile('/ci-out/decoy.ready', 'HAW70CI_DECOY_READY')] : []),
  'sh /ci/diagnostic.sh', 'rc=$?', 'echo "HAW70CI_DIAGNOSTIC_EXIT $rc"',
  'node < /ci/stage-a.cjs > /ci-out/stage-a.out 2> /ci-out/stage-a.err', 'echo "HAW70CI_STAGE_A_EXIT $?"',
  ...(decoy ? ['kill -TERM "$decoy"', 'wait "$decoy"', 'echo "HAW70CI_DECOY_EXIT $?"'] : []),
  'exit "$rc"'].join('\n')
const FACTS_SCRIPT = [
  'echo "HAW70CI_IMAGE node=$(node --version) node_version_env=$NODE_VERSION' +
    ' openssl=$(openssl version | cut -d" " -f2) debian=$(cat /etc/debian_version) arch=$(uname -m)"',
  'e=/app/node_modules/@prisma/engines/' + ENGINE_FILE,
  'es=$(sha256sum "$e" | cut -c1-64)',
  'echo "HAW70CI_ENGINE sha256=$es"',
  'c=' + ENGINE_CACHE_DIR + '/schema-engine',
  'if [ ! -e "$c" ]; then echo "HAW70CI_ENGINE_CACHE absent";' +
    ' elif [ "$(sha256sum "$c" 2>/dev/null | cut -c1-64)" = "$es" ] &&' +
    ' printf %s "$es" | cmp -s - "$c.sha256" 2>/dev/null;' +
    ' then echo "HAW70CI_ENGINE_CACHE matches"; else echo "HAW70CI_ENGINE_CACHE differs"; fi',
  'echo "HAW70CI_FOOTPRINT bytes=$(du -sbc /usr/local/bin/node /app/node_modules /app/prisma' +
    ' /usr/lib/x86_64-linux-gnu 2>/dev/null | tail -n 1 | cut -f1)"',
].join('\n')

const PROBE_SOURCE = ['\'use strict\'', 'const net = require(\'net\')',
  'const s = net.connect({ host: \'haw70-pg\', port: 5433 })', 's.setTimeout(10000)',
  's.on(\'connect\', function () { console.log(\'HAW70CI_PROBE connected\'); s.destroy() })',
  's.on(\'timeout\', function () { console.log(\'HAW70CI_PROBE timeout\'); s.destroy() })',
  's.on(\'error\', function (e) { console.log(\'HAW70CI_PROBE \' + String(e.code).replace(/[^A-Z0-9_]/g, \'\')) })',
  ''].join('\n')
const CALIBRATION_SOURCE = ['\'use strict\'', 'const b = Buffer.alloc(' + CALIBRATION_BYTES + ', 1)',
  'console.log(\'HAW70CI_CALIBRATION bytes=\' + b.length)', ''].join('\n')
const DECOY_SOURCE = ['\'use strict\'', 'require(\'fs\').writeFileSync(\'/ci-out/decoy.ready\', \'\')',
  'setInterval(function () {}, 1000000)', ''].join('\n')

const url = ({ user = MATCH_LOGIN, password = PASSWORD, port = 5432, db = 'postgres' } = {}) =>
  'postgresql://' + user + ':' + password + '@haw70-pg:' + port + '/' + db

// ---------------------------------------------------------------- stub CLI (S cases)

const VALID_BODY = ['v=2', 'login_role=expected', 'effective_role=expected', 'role_switched=no', 'database=expected',
  'backend_age_seconds=3', 'statement_timeout_ms=120000', 'statement_timeout_source=database_user',
  'statement_timeout_reset_ms=120000', 'statement_timeout_boot_ms=0', 'statement_timeout_db_role=2min',
  'statement_timeout_role=none', 'statement_timeout_db=none', 'statement_timeout_all=none', 'lock_timeout_ms=7000',
  'lock_timeout_source=user', 'lock_timeout_reset_ms=7000', 'lock_timeout_boot_ms=0', 'lock_timeout_db_role=none',
  'lock_timeout_role=7s', 'lock_timeout_db=none', 'lock_timeout_all=none', 'transaction_read_only=on'].join('|')
const RECORD = 'HAW70_SESSION|' + VALID_BODY + '|END'
const MALFORMED = 'HAW70_SESSION|v=2|login_role=maybe|END'
const ERR_RECORD = 'Error: ERROR: ' + RECORD + '\n'
const SCRUB_TEXT = 'Error: P1001\n\nCan\'t reach database server at ' +
  'postgresql://haw70user:synthetic-scrub-secret@db.example.invalid:5432/haw70db\n' +
  'ERROR: permission denied for table haw70_secret_table (see P3018)\nError: P1000\n' +
  'syntax error at or near haw70_secret_token\n'
const STUB_SOURCE = String.raw`'use strict'
const fs = require('fs')
const cp = require('child_process')
const crypto = require('crypto')
const CASE = String(process.env.HAW70_CI_STUB_CASE || 'unset').replace(/[^a-z0-9-]/g, '')
const BODY = ` + JSON.stringify(VALID_BODY) + String.raw`
const SCRUB = ` + JSON.stringify(SCRUB_TEXT) + String.raw`
const RECORD = 'HAW70_SESSION|' + BODY + '|END'
const MALFORMED = 'HAW70_SESSION|v=2|login_role=maybe|END'
const OUT = '/ci-out/'
const sha = s => crypto.createHash('sha256').update(s).digest('hex')
const input = fs.readFileSync(0)
const stat = (() => { try { const s = fs.readFileSync('/proc/self/stat', 'utf8'); return s.slice(s.lastIndexOf(')') + 2).split(' ') } catch (e) { return [] } })()
fs.writeFileSync(OUT + 'stub.json', JSON.stringify({
  argv: process.argv.slice(1), exec_path: process.execPath, cwd: process.cwd(), stdin_sha256: sha(input),
  haw70_sql_present: Object.prototype.hasOwnProperty.call(process.env, 'HAW70_SQL'),
  checkpoint_disable: process.env.CHECKPOINT_DISABLE || null, jiti_fs_cache: process.env.JITI_FS_CACHE || null,
  database_url_sha256: sha(process.env.DATABASE_URL || ''),
  pgrp_is_pid: stat[2] === String(process.pid), session_is_pid: stat[3] === String(process.pid) }))
const put = (fd, s) => { const b = Buffer.from(s); let o = 0; while (o < b.length) o += fs.writeSync(fd, b, o) }
const err = s => put(2, s)
const out = s => put(1, s)
const extra = o => fs.writeFileSync(OUT + 'stub-extra.json', JSON.stringify(o))
const hold = () => setInterval(() => {}, 1000)
const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
const until = (ok, ms) => { const end = Date.now() + ms; while (Date.now() < end) { if (ok()) return true; pause(20) } return ok() }
const exists = p => { try { fs.statSync(p); return true } catch (e) { return false } }
const rchar = pid => { try { const m = fs.readFileSync('/proc/' + pid + '/io', 'utf8').match(/^rchar: ([0-9]+)$/m); return m ? Number(m[1]) : null } catch (e) { return null } }
const SURVIVOR = "process.on('SIGTERM', function () {}); require('fs').writeFileSync('/ci-out/survivor.ready', ''); setTimeout(function () {}, 120000)"
const survivor = () => { cp.spawn(process.execPath, ['-e', SURVIVOR], { stdio: 'ignore', detached: false }); return until(() => exists(OUT + 'survivor.ready'), 10000) }
const grandchild = detached => cp.spawn(process.execPath, ['-e', 'setTimeout(function () {}, 200000)'], { stdio: 'inherit', detached })
switch (CASE) {
  case 'valid': err('Error: ERROR: ' + RECORD + '\n'); process.exit(1); break
  case 'exit-zero': err('Error: ERROR: ' + RECORD + '\n'); process.exit(0); break
  case 'exit-two': err('Error: ERROR: ' + RECORD + '\n'); process.exit(2); break
  case 'two-valid': err(RECORD + '\n' + RECORD + '\n'); process.exit(1); break
  case 'valid-plus-malformed': err(RECORD + '\n' + MALFORMED + '\n'); process.exit(1); break
  case 'field-count': err(RECORD.replace('|database=expected', '') + '\n'); process.exit(1); break
  case 'bad-value': err(RECORD.replace('login_role=expected', 'login_role=maybe') + '\n'); process.exit(1); break
  case 'no-terminator': err('HAW70_SESSION|v=2|login_role=expected\n'); process.exit(1); break
  case 'cap-before': err('x'.repeat(70000) + '\n' + RECORD + '\n'); process.exit(1); break
  case 'cap-after': err(RECORD + '\n' + 'x'.repeat(70000) + '\n'); process.exit(1); break
  case 'echo-only': err(input.toString('utf8')); process.exit(1); break
  case 'echo-plus-valid': err(input.toString('utf8') + RECORD + '\n'); process.exit(1); break
  case 'silent': process.exit(1); break
  case 'scrub': err(SCRUB); process.exit(1); break
  case 'term': hold(); break
  case 'ignore-term': process.on('SIGTERM', () => {}); hold(); break
  case 'self-signal': hold(); process.kill(process.pid, 'SIGUSR2'); break
  case 'grandchild-group': grandchild(false); err(RECORD + '\n'); process.exit(1); break
  case 'grandchild-detached': grandchild(true); err(RECORD + '\n'); process.exit(1); break
  case 'interrupted': fs.writeFileSync(OUT + 'stub.ready', ''); hold(); break
  case 'end-extra': err('Error: ERROR: ' + RECORD + 'extra\n'); process.exit(1); break
  case 'split-stream': {
    const cut = RECORD.indexOf('|lock_timeout_source=')
    const head = 'Error: ERROR: ' + RECORD.slice(0, cut)
    const before = rchar(process.ppid)
    out(head)
    const read = before !== null && until(() => (rchar(process.ppid) ?? -1) >= before + Buffer.byteLength(head), 10000)
    extra({ ordering: read ? 'confirmed' : 'unconfirmed' })
    err(RECORD.slice(cut) + '\n')
    process.exit(1)
    break
  }
  case 'closed-pipe-survivor': extra({ survivor_ready: survivor() }); err(RECORD + '\n'); process.exit(1); break
  case 'term-survivor': extra({ survivor_ready: survivor() }); hold(); break
  default: err('unknown stub case\n'); process.exit(97)
}
`

// ---------------------------------------------------------------- fixture containers

const MEMORY_FILES = ['memory.peak', 'memory.current', 'memory.max', 'memory.high', 'memory.swap.max',
  'memory.swap.current', 'memory.swap.peak', 'memory.oom.group', 'memory.events', 'memory.swap.events',
  'memory.pressure', 'memory.stat', 'pids.max', 'pids.peak']
const STAT_KEYS = ['anon', 'file', 'kernel', 'kernel_stack', 'pagetables', 'sock', 'shmem', 'file_mapped', 'file_dirty',
  'active_file', 'inactive_file', 'slab_reclaimable', 'slab_unreclaimable', 'pgscan', 'pgsteal', 'pgsteal_kswapd',
  'pgsteal_direct', 'workingset_refault_file', 'pgmajfault']

async function inspectJson(ref) {
  const res = await docker(['container', 'inspect', ref], { timeoutMs: 30_000, cap: 4 << 20 })
  if (res.status !== 0) return null
  try { return JSON.parse(res.stdout)[0] ?? null } catch { return null }
}

// The ownership rule for Docker objects. An object is this run's only when
// Docker reports it with this run's owner label and, once one was recorded,
// the same stable ID. "absent" only when Docker says so for that reference.
const DOCKER_KINDS = {
  container: { inspect: ['container', 'inspect'], labels: '.Config.Labels', id: /^[0-9a-f]{64}$/,
    absent: /No such (container|object)/, remove: id => ['container', 'rm', '--force', id] },
  image: { inspect: ['image', 'inspect'], labels: '.Config.Labels', id: /^sha256:[0-9a-f]{64}$/,
    absent: /No such (image|object)/, remove: id => ['image', 'rm', id] },
  network: { inspect: ['network', 'inspect'], labels: '.Labels', id: /^[0-9a-f]{64}$/,
    absent: /No such network|network [^ ]+ not found/, remove: id => ['network', 'rm', id] },
}
async function ownership(kind, ref, recordedId = null) {
  const k = DOCKER_KINDS[kind]
  const res = await docker([...k.inspect, '--format', '{{.Id}}|{{index ' + k.labels + ' "' + LABEL_KEY + '"}}', ref],
    { timeoutMs: 30_000 })
  if (res.status !== 0) {
    const said = res.status !== null && res.timedOut === false && res.error === null && k.absent.test(res.stderr)
    return said ? { state: 'absent' } : { state: 'unknown', why: kind + ' inspection failed' }
  }
  const lines = res.stdout.split('\n').filter(Boolean)
  const m = lines.length === 1 ? lines[0].match(/^([^|]*)\|(.*)$/) : null
  if (m === null || k.id.test(m[1]) === false) return { state: 'unknown', why: kind + ' inspection unparsable' }
  if (m[2] !== state.owner) return { state: 'foreign', why: kind + ' lacks this run\'s owner label' }
  if (recordedId !== null && m[1] !== recordedId) return { state: 'foreign', why: kind + ' ID differs from the recorded ID' }
  return { state: 'owned', id: m[1] }
}
const describeOwnership = o => o.state + (o.why ? ' (' + o.why + ')' : '')

// Normal removal and cleanup both use this: inspect, act only on an owned
// object and only by its ID, then confirm that ID is gone.
async function removeOwned(kind, ref, recordedId = null) {
  const o = await ownership(kind, ref, recordedId)
  if (o.state === 'absent') return 'absent'
  if (o.state !== 'owned') throw new Error(describeOwnership(o) + '; left untouched')
  const res = await docker(DOCKER_KINDS[kind].remove(o.id), { timeoutMs: 120_000 })
  if (res.status !== 0) throw new Error(kind + ' removal by ID failed')
  const now = await ownership(kind, o.id)
  if (now.state !== 'absent') throw new Error(kind + ' is ' + describeOwnership(now) + ' after removal by ID')
  return 'removed'
}

// The recorded ID is gone, and the run-specific name is free. A name held by
// any other object is reported, never touched.
async function verifyGone(kind, name, recordedId) {
  if (recordedId !== null) {
    const byId = await ownership(kind, recordedId)
    assert.equal(byId.state, 'absent', kind + ' with the recorded ID remains: ' + describeOwnership(byId))
  }
  const byName = await ownership(kind, name)
  assert.equal(byName.state, 'absent', kind + ' name is held: ' + describeOwnership(byName))
  return 'absent'
}

function readProcs(dir) {
  try { return readFileSync(join(dir, 'cgroup.procs'), 'utf8').split('\n').filter(Boolean) } catch { return null }
}

function commOf(pid) {
  try {
    const c = readFileSync('/proc/' + pid + '/comm', 'utf8').trim()
    return /^[A-Za-z0-9._-]{1,16}$/.test(c) ? c : 'unprintable'
  } catch { return 'exited-or-unreadable' }
}

// Host-side binding of the observer to the container: the holder's own cgroup
// v2 path must name the container id and list the holder.
function bindCgroup(pid, id) {
  const problems = []
  let text = null
  try { text = readFileSync('/proc/' + pid + '/cgroup', 'utf8') } catch (e) {
    problems.push('host cannot read the holder cgroup file (' + String(e.code) + ')')
    return { dir: null, problems }
  }
  const lines = text.split('\n').filter(Boolean)
  if (lines.length !== 1 || lines[0].startsWith('0::/') === false) {
    problems.push('holder is not in a single cgroup v2 hierarchy')
    return { dir: null, problems }
  }
  const rel = lines[0].slice(3)
  if (rel.split('/').includes('..') || rel.includes(String(id)) === false) {
    problems.push('holder cgroup path does not name this container')
    return { dir: null, problems }
  }
  const dir = '/sys/fs/cgroup' + rel
  const procs = readProcs(dir)
  if (procs === null) problems.push('container cgroup.procs unreadable from the host')
  else if (procs.includes(String(pid)) === false) problems.push('container cgroup does not list the holder')
  return { dir: problems.length === 0 ? dir : null, problems }
}

function startSampler(dir) {
  let max = 0
  let count = 0
  let errors = 0
  const tick = () => {
    try {
      const v = Number(readFileSync(join(dir, 'memory.current'), 'utf8').trim())
      if (Number.isFinite(v)) { count += 1; if (v > max) max = v } else errors += 1
    } catch { errors += 1 }
  }
  tick()
  const timer = setInterval(tick, 50)
  return { stop: () => { clearInterval(timer); tick(); return { max, count, errors } } }
}

// Extinction: the cgroup lists the holder and nothing else. Zombies are not
// listed in cgroup.procs, so this is the end of every process of the case.
async function awaitExtinction(dir, pid) {
  const t0 = Date.now()
  for (;;) {
    const procs = readProcs(dir)
    const waited = Date.now() - t0
    if (procs === null) return { extinct: false, survivors: null, waitedMs: waited, holderPresent: false }
    const others = procs.filter(p => p !== String(pid))
    if (others.length === 0 && procs.includes(String(pid))) {
      return { extinct: true, survivors: [], waitedMs: waited, holderPresent: true }
    }
    if (waited >= EXTINCTION_DEADLINE_MS) {
      return { extinct: false, survivors: others.map(commOf), waitedMs: waited, holderPresent: procs.includes(String(pid)) }
    }
    await sleep(POLL_MS)
  }
}

function readMemory(dir) {
  const f = {}
  for (const n of MEMORY_FILES) {
    try { f[n] = readFileSync(join(dir, n), 'utf8').trim() } catch (e) { f[n] = e.code === 'ENOENT' ? null : 'unreadable' }
  }
  const num = t => (typeof t === 'string' && /^[0-9]{1,20}$/.test(t) ? Number(t) : null)
  const table = t => {
    const o = {}
    if (typeof t === 'string' && t !== 'unreadable') {
      for (const l of t.split('\n')) {
        const [k, v] = l.split(' ')
        if (k && v !== undefined) o[k] = v
      }
    }
    return o
  }
  const pressure = t => {
    const o = {}
    if (typeof t === 'string' && t !== 'unreadable') {
      for (const l of t.split('\n')) {
        const m = l.match(/^(some|full) .*total=([0-9]+)$/)
        if (m) o[m[1] + '_total_us'] = Number(m[2])
      }
    }
    return o
  }
  const stat = table(f['memory.stat'])
  return {
    files_absent: MEMORY_FILES.filter(n => f[n] === null),
    files_unreadable: MEMORY_FILES.filter(n => f[n] === 'unreadable'),
    peak: num(f['memory.peak']), current: num(f['memory.current']), max: f['memory.max'], high: f['memory.high'],
    swap_max: f['memory.swap.max'], swap_current: f['memory.swap.current'], swap_peak: f['memory.swap.peak'],
    oom_group: f['memory.oom.group'], events: table(f['memory.events']), swap_events: table(f['memory.swap.events']),
    pressure: pressure(f['memory.pressure']), pids_max: f['pids.max'], pids_peak: f['pids.peak'],
    stat: Object.fromEntries(STAT_KEYS.map(k => [k, stat[k] ?? null])),
  }
}

const configOf = i => ({ memory: i.HostConfig?.Memory, memory_swap: i.HostConfig?.MemorySwap,
  cgroupns: i.HostConfig?.CgroupnsMode, read_only: i.HostConfig?.ReadonlyRootfs, privileged: i.HostConfig?.Privileged,
  cap_drop: i.HostConfig?.CapDrop, security_opt: i.HostConfig?.SecurityOpt, pids_limit: i.HostConfig?.PidsLimit,
  network_mode: i.HostConfig?.NetworkMode, image: i.Image })

const expectedConfig = c => ({ memory: bytesOf(c.memory), memory_swap: bytesOf(c.memory), cgroupns: 'private',
  read_only: c.readOnly !== false, privileged: false, cap_drop: ['ALL'], security_opt: ['no-new-privileges'],
  pids_limit: PIDS_LIMIT, network_mode: c.network, image: state.facts.image_id })

// One fixture container: an idle holder is PID 1, the case runs through
// docker exec, the host observer waits for extinction and reads the cgroup,
// and only then is the container removed.
async function runCase(c) {
  const r = { id: c.id }
  if (state.aborted) { r.error = 'cleanup has begun; case not started'; return r }
  if (pastBudget() && c.id !== 'FACTS') { r.error = 'run budget exhausted; case not started'; return r }
  const name = 'haw70ci-' + c.id.toLowerCase() + '-' + state.runKey
  const outDir = join(state.dirs.out, c.id)
  mkdirSync(outDir)
  chmodSync(outDir, 0o777)
  r.outDir = outDir
  const existing = await ownership('container', name)
  if (existing.state !== 'absent') { r.error = 'container name check: ' + describeOwnership(existing); return r }
  let containerId = null
  acquire('container ' + c.id, 'docker', () => removeOwned('container', containerId ?? name, containerId),
    () => verifyGone('container', name, containerId))
  const args = ['run', '--detach', '--pull=never', '--name', name, '--label', LABEL_KEY + '=' + state.owner,
    '--network', c.network, '--cap-drop=ALL', '--security-opt=no-new-privileges', '--cgroupns=private',
    '--pids-limit', String(PIDS_LIMIT), '--memory', c.memory, '--memory-swap', c.memory]
  if (c.readOnly !== false) args.push('--read-only')
  const mounts = [{ source: state.dirs.in, target: '/ci' }, { source: outDir, target: '/ci-out', writable: true },
    ...(c.mounts ?? [])]
  for (const m of mounts) {
    args.push('--mount', 'type=bind,source=' + m.source + ',target=' + m.target + (m.writable ? '' : ',readonly'))
  }
  for (const t of c.tmpfs ?? []) args.push('--tmpfs', t)
  for (const [k, v] of Object.entries(c.env ?? {})) args.push('--env', k + '=' + v)
  args.push('--entrypoint', '/bin/sleep', IMAGE, 'infinity')
  try {
    const started = await docker(args, { timeoutMs: 120_000 })
    // The ID printed by this run's own create call; a killed CLI prints none.
    if (/^[0-9a-f]{64}$/.test(started.stdout.trim())) containerId = started.stdout.trim()
    r.start = { status: started.status, stderr_empty: started.stderr === '', timed_out: started.timedOut }
    if (started.status !== 0) { r.error = 'holder container did not start'; return r }
    const own = await ownership('container', containerId ?? name, containerId)
    if (own.state !== 'owned') { r.error = 'holder container ownership: ' + describeOwnership(own); return r }
    containerId = own.id
    const insp = await inspectJson(containerId)
    if (insp === null) { r.error = 'holder container could not be inspected'; return r }
    if (c.network !== 'none' && insp.NetworkSettings?.Networks?.[c.network]?.NetworkID !== state.networkId) {
      r.error = 'holder container is not on this run\'s network'
      return r
    }
    r.config = configOf(insp)
    const pid = insp.State?.Pid
    const cg = bindCgroup(pid, insp.Id)
    r.cgroupProblems = cg.problems
    const sampler = cg.dir ? startSampler(cg.dir) : null
    r.exec = await docker(['exec', containerId, '/bin/sh', '-c', c.script], { timeoutMs: c.timeoutMs ?? 180_000 })
    r.lines = r.exec.stdout.split('\n').filter(l => l.length > 0)
    if (cg.dir) Object.assign(r, await awaitExtinction(cg.dir, pid))
    if (sampler) r.sampled = sampler.stop()
    if (cg.dir) r.memory = readMemory(cg.dir)
    const later = await inspectJson(containerId)
    r.stateAfter = later === null ? null : { running: later.State?.Running, oom_killed: later.State?.OOMKilled,
      dead: later.State?.Dead, restarting: later.State?.Restarting, same_holder: later.State?.Pid === pid }
    return r
  } finally {
    try { r.removed = await removeOwned('container', containerId ?? name, containerId) } catch (e) {
      r.removed = 'not removed: ' + msg(e)
    }
    try { r.gone = (await verifyGone('container', name, containerId)) === 'absent' } catch { r.gone = false }
  }
}

async function runCaseSafely(c) {
  try { return await runCase(c) } catch (e) { return { id: c.id, error: 'harness exception: ' + msg(e) } }
}

// Contract common to every fixture container. For the M3 low-limit probe the
// exec status, stderr and OOM checks are left to the M test, which applies
// either the full M1 contract or the OOM-outcome contract (m3Problems);
// every other check here, including extinction and redaction, still applies.
function containerProblems(problems, c, r) {
  if (r.error) problems.push('harness: ' + r.error)
  if (r.start === undefined) return
  if (r.start.status !== 0 || r.start.stderr_empty !== true || r.start.timed_out) {
    problems.push('start: ' + show(r.start))
  }
  if (r.config) diff(problems, 'container config', r.config, expectedConfig(c))
  for (const p of r.cgroupProblems ?? []) problems.push('observer: ' + p)
  if (r.exec) {
    if (c.oomProbe !== true) {
      diff(problems, 'exec status', r.exec.status, c.execStatus ?? 0)
      if (r.exec.stderr !== '') problems.push('exec stderr not empty (' + Buffer.byteLength(r.exec.stderr) + ' bytes)')
    } else if (Number.isInteger(r.exec.status) === false) problems.push('exec status missing')
    if (r.exec.truncated) problems.push('exec output over the capture cap')
    if (r.exec.timedOut) problems.push('exec timed out')
    if (r.exec.error) problems.push('exec spawn error ' + r.exec.error)
    const all = r.exec.stdout + '\n' + r.exec.stderr
    SENTINELS.forEach((s, i) => { if (all.includes(s)) problems.push('redaction: output contains sentinel #' + i) })
    const foreign = (r.lines ?? []).filter(l => LINE.test(l) === false).length
    if (foreign > 0) problems.push('format: ' + foreign + ' stdout line(s) are not HAW70 records')
  }
  if (r.extinct !== true) {
    problems.push('process tree not extinct after the case: survivors ' + show(r.survivors ?? null) +
      (r.holderPresent === false ? ', holder gone' : ''))
  }
  diff(problems, 'container state after extinction', r.stateAfter ?? null, { running: true,
    oom_killed: c.oomProbe === true ? pred('boolean', x => typeof x === 'boolean') : false, dead: false,
    restarting: false, same_holder: true })
  if (r.memory) {
    diff(problems, 'cgroup limits', [r.memory.max, r.memory.high, r.memory.swap_max, r.memory.swap_current],
      [String(bytesOf(c.memory)), 'max', '0', '0'])
    if (c.oomProbe !== true) diff(problems, 'oom events', [r.memory.events.oom, r.memory.events.oom_kill], ['0', '0'])
    if (r.memory.files_unreadable.length > 0) problems.push('observer: unreadable ' + show(r.memory.files_unreadable))
  } else if (r.start.status === 0) problems.push('observer: no cgroup readings')
  if (['removed', 'absent'].includes(r.removed) === false || r.gone !== true) {
    problems.push('teardown: container ' + (r.removed ?? 'not removed') + (r.gone === true ? '' : '; not confirmed gone'))
  }
  if (c.network !== 'none' && r.subnetClear !== true) problems.push('fixture-network sessions remain after the case')
}

function lineProblems(problems, c, r) {
  if (r.lines === undefined) return
  const variants = c.variants ? c.variants.map(v => ({ ...c, ...v })) : [c]
  const results = variants.map(v => {
    const p = []
    checkLines(p, r.lines, specOf(v))
    return p
  })
  if (results.some(p => p.length === 0)) return
  results.forEach((p, i) => problems.push(...p.map(x => (variants.length > 1 ? 'variant ' + (i + 1) + ': ' : '') + x)))
}

function caseEvidence(c, r, problems, more = {}) {
  evidence(c.id, {
    blocker: c.blocker ?? null, exec_status: r.exec?.status ?? null, lines: (r.lines ?? []).map(redact),
    extinct: r.extinct ?? null, survivors: r.survivors ?? null, waited_ms: r.waitedMs ?? null,
    state_after: r.stateAfter ?? null,
    memory: r.memory ? { peak: r.memory.peak, max: r.memory.max, swap_max: r.memory.swap_max,
      swap_peak: r.memory.swap_peak, oom_group: r.memory.oom_group, events: r.memory.events,
      swap_events: r.memory.swap_events, pressure: r.memory.pressure, pids_peak: r.memory.pids_peak,
      stat: r.memory.stat, files_absent: r.memory.files_absent } : null,
    sampled: r.sampled ?? null,
    server: r.server ? { ok: r.server.ok, why: r.server.why ?? null, connections: r.server.connections ?? null,
      outcomes: r.server.outcomes ?? null } : null,
    sessions_delta: r.sessionsDelta ?? null, fixture_sessions_clear: r.subnetClear ?? null, ...more, problems,
  })
}

// ---------------------------------------------------------------- fixture database

const q = (text, params) => state.admin.query(text, params)
const qt = (text, params) => state.target.query(text, params)
const SETTINGS_SNAPSHOT = 'SELECT coalesce(string_agg(x, \';\' ORDER BY x), \'\') AS v FROM (SELECT ' +
  's.setdatabase::text || \':\' || s.setrole::text || \':\' || array_to_string(s.setconfig, \',\') AS x ' +
  'FROM pg_catalog.pg_db_role_setting AS s) AS q'
const ACL_SNAPSHOT = 'SELECT coalesce(array_to_string(ARRAY(SELECT a::text FROM unnest(c.relacl) AS a ' +
  'ORDER BY 1), \',\'), \'\') AS v FROM pg_catalog.pg_class AS c ' +
  'WHERE c.oid = \'pg_catalog.pg_db_role_setting\'::regclass'
const PUBLIC_SELECT = 'SELECT pg_catalog.has_table_privilege(\'public\', \'pg_catalog.pg_db_role_setting\', ' +
  '\'SELECT\') AS v'
const RESET = [
  'ALTER ROLE postgres RESET statement_timeout', 'ALTER ROLE postgres RESET lock_timeout',
  'ALTER ROLE postgres RESET role',
  'ALTER ROLE postgres IN DATABASE postgres RESET statement_timeout',
  'ALTER ROLE postgres IN DATABASE postgres RESET lock_timeout',
  'ALTER DATABASE postgres RESET statement_timeout', 'ALTER DATABASE postgres RESET lock_timeout',
  'ALTER ROLE ALL RESET statement_timeout', 'ALTER ROLE ALL RESET lock_timeout',
]
const F1_SQL = ['ALTER ROLE postgres IN DATABASE postgres SET statement_timeout = \'2min\'',
  'ALTER ROLE postgres SET lock_timeout = \'7s\'']
const CATALOG = {
  empty: [],
  f1: F1_SQL,
  f2: [...F1_SQL, 'ALTER ROLE postgres SET role = \'' + MEMBER_ROLE + '\''],
  f3: ['ALTER DATABASE postgres SET statement_timeout = \'90s\'', 'ALTER ROLE ALL SET lock_timeout = \'3s\''],
  f4: [...F1_SQL, 'ALTER ROLE postgres SET statement_timeout = \'100s\'',
    'ALTER DATABASE postgres SET statement_timeout = \'90s\'', 'ALTER ROLE ALL SET statement_timeout = \'80s\'',
    'ALTER DATABASE postgres SET lock_timeout = \'6s\'', 'ALTER ROLE ALL SET lock_timeout = \'5s\''],
  f5: ['ALTER ROLE postgres SET statement_timeout = \'1.5min\''],
}

// Role and database defaults cannot carry a mark. The precondition proved that
// no timeout or role default existed anywhere, so a reset is allowed only while
// every default outside this run's own keys (statement_timeout, lock_timeout,
// role) and scopes (database postgres, this run's postgres role, ALL) still
// equals the snapshot. The same check guards the normal flow and cleanup.
const SETTINGS_OUTSIDE_RUN = 'SELECT coalesce(string_agg(x, \';\' ORDER BY x), \'\') AS v FROM (SELECT ' +
  's.setdatabase::text || \':\' || s.setrole::text || \':\' || c AS x FROM pg_catalog.pg_db_role_setting AS s, ' +
  'unnest(s.setconfig) AS c WHERE (split_part(c, \'=\', 1) IN (\'statement_timeout\', \'lock_timeout\', \'role\') ' +
  'AND s.setdatabase IN (0, $1::oid) AND s.setrole IN (0, $2::oid)) IS NOT TRUE) AS q'
async function resetCatalog() {
  const outside = (await q(SETTINGS_OUTSIDE_RUN, [state.postgresDbOid, state.matchOid])).rows[0].v
  if (outside !== state.settingsOutside) {
    throw new Error('role or database defaults differ beyond this run\'s keys; left untouched')
  }
  for (const text of RESET) await q(text)
  return 'reset'
}

async function setCatalog(name) {
  if (state.catalogTouched === false) {
    acquire('catalog defaults', 'db', resetCatalog, async () => {
      assert.equal((await q(SETTINGS_SNAPSHOT)).rows[0].v, state.settingsSnapshot, 'role settings differ from snapshot')
      return 'snapshot equal'
    })
    state.catalogTouched = true
  }
  await resetCatalog()
  for (const text of CATALOG[name]) await q(text)
}

async function aclState() {
  return {
    target: (await qt(ACL_SNAPSHOT)).rows[0].v, target_public: (await qt(PUBLIC_SELECT)).rows[0].v,
    job: (await q(ACL_SNAPSHOT)).rows[0].v, job_public: (await q(PUBLIC_SELECT)).rows[0].v,
  }
}

// Catalog privileges cannot carry a mark. Restore acts only from the snapshot
// itself (nothing to do) or the snapshot with exactly PUBLIC's SELECT removed,
// which is this run's own revoke; any other ACL is left untouched and fails.
const withoutPublicSelect = acl => acl.split(',').filter(Boolean).map(a => {
  const m = a.match(/^=([A-Za-z*]*)\/(.+)$/)
  if (m === null) return a
  const privs = m[1].replace('r', '')
  return privs === '' ? null : '=' + privs + '/' + m[2]
}).filter(a => a !== null).join(',')
async function restoreAcl() {
  const now = (await qt(ACL_SNAPSHOT)).rows[0].v
  if (now === state.acl.target) return 'snapshot equal'
  if (now !== withoutPublicSelect(state.acl.target)) {
    throw new Error('target catalog ACL differs beyond this run\'s revoke; left untouched')
  }
  await qt('GRANT SELECT ON TABLE pg_catalog.pg_db_role_setting TO PUBLIC')
  return 'granted'
}

// The fixture login's own view of the catalog privilege, in the target database.
async function fixtureLoginPrivilege() {
  return withClient({ host: '127.0.0.1', port: 5432, user: MATCH_LOGIN, password: PASSWORD, database: 'postgres',
    application_name: 'haw70ci-witness-' + state.nonce }, 'fixture login', async c => {
    const r = (await c.query('SELECT current_user AS u, current_database() AS d, ' +
      'pg_catalog.has_table_privilege(current_user, \'pg_catalog.pg_db_role_setting\', \'SELECT\') AS can')).rows[0]
    let select = 'allowed'
    try { await c.query('SELECT count(*) FROM pg_catalog.pg_db_role_setting') } catch (e) {
      select = e.code === '42501' ? 'denied' : 'error'
    }
    return { user: r.u, database: r.d, can_select: r.can, select }
  })
}

async function sessionsForPostgres() {
  await q('SELECT pg_catalog.pg_stat_clear_snapshot()')
  const r = await q('SELECT sessions::text AS s FROM pg_catalog.pg_stat_database WHERE datname = \'postgres\'')
  return Number(r.rows[0]?.s ?? Number.NaN)
}

async function sessionsGrew(before) {
  const t0 = Date.now()
  for (;;) {
    const delta = (await sessionsForPostgres()) - before
    if (delta >= 1 || Date.now() - t0 > READY_DEADLINE_MS) return delta
    await sleep(POLL_MS)
  }
}

async function subnetSessionsClear() {
  const t0 = Date.now()
  for (;;) {
    const n = (await q('SELECT count(*)::int AS n FROM pg_catalog.pg_stat_activity WHERE client_addr <<= $1::inet',
      [state.subnet])).rows[0].n
    if (n === 0) return true
    if (Date.now() - t0 > READY_DEADLINE_MS) return false
    await sleep(POLL_MS)
  }
}

// entry: 'none', 'auto-on' (exactly this run's ALTER SYSTEM form) or 'other'.
async function showLogConnections() {
  return withClient({ connectionString: JOB_DATABASE_URL, application_name: 'haw70ci-check-' + state.nonce }, 'check',
    async c => {
      const v = (await c.query('SHOW log_connections')).rows[0].log_connections
      const rows = (await c.query('SELECT sourcefile, setting FROM pg_catalog.pg_file_settings ' +
        'WHERE name = \'log_connections\'')).rows
      const auto = rows.length === 1 && rows[0].setting === 'on' && /\/postgresql\.auto\.conf$/.test(rows[0].sourcefile ?? '')
      return { value: v, file_entries: rows.length, entry: rows.length === 0 ? 'none' : (auto ? 'auto-on' : 'other') }
    })
}

async function waitForLogConnections(want) {
  const t0 = Date.now()
  for (;;) {
    const s = await showLogConnections()
    if (s.value === want || Date.now() - t0 > READY_DEADLINE_MS) return s
    await sleep(POLL_MS)
  }
}

// Brackets a case in the service log. RAISE LOG reaches the server log only.
async function mark(label) {
  const tag = 'HAW70CI_MARK ' + label + ' ' + state.nonce
  await q('DO $m$ BEGIN RAISE LOG \'' + tag + '\'; END $m$')
  return tag
}

function parseWindow(text, beginTag, endTag) {
  const b = text.lastIndexOf(beginTag)
  const e = b < 0 ? -1 : text.indexOf(endTag, b)
  if (b < 0 || e < 0) return { ok: false, why: 'markers missing or out of order' }
  const per = new Map()
  for (const line of text.slice(b + beginTag.length, e).split('\n')) {
    const m = line.match(/\[([0-9]{1,10})\] ([A-Z]+):  (.*)$/)
    if (m === null) continue
    const rec = per.get(m[1]) ?? { host: null, identity: null, fatal: null }
    let x = null
    if ((x = m[3].match(/^connection received: host=([0-9.]+) port=[0-9]+$/))) rec.host = x[1]
    else if ((x = m[3].match(/^connection authorized: user=([A-Za-z0-9_]+) database=([A-Za-z0-9_]+)( |$)/))) {
      rec.identity = x[1] + '@' + x[2]
    } else if (m[2] === 'FATAL') {
      if ((x = m[3].match(/^password authentication failed for user "([A-Za-z0-9_]+)"$/))) {
        rec.fatal = 'password-failed:' + x[1]
      } else if ((x = m[3].match(/^database "([A-Za-z0-9_]+)" does not exist$/))) {
        rec.fatal = 'database-missing:' + x[1]
      } else rec.fatal = 'other'
    }
    per.set(m[1], rec)
  }
  const fixture = [...per.values()].filter(r => r.host !== null && inSubnet(r.host, state.subnet))
  const outcomes = [...new Set(fixture.map(r => (r.identity ?? 'unauthorized') + '|' + (r.fatal ?? 'no-fatal')))].sort()
  return { ok: true, connections: fixture.length, outcomes }
}

// Waits for the end marker (readiness, not a fixed delay), then classifies
// every connection the server received from the fixture network.
async function serverWindow(since, beginTag, endTag) {
  const t0 = Date.now()
  for (;;) {
    const res = await docker(['logs', '--since', since, state.service], { timeoutMs: 60_000, cap: 32 << 20 })
    if (res.status !== 0 || res.truncated) return { ok: false, why: 'service log unreadable or over cap' }
    const text = res.stderr.includes(endTag) ? res.stderr : (res.stdout.includes(endTag) ? res.stdout : null)
    if (text !== null) return parseWindow(text, beginTag, endTag)
    if (Date.now() - t0 > 30_000) return { ok: false, why: 'end marker never reached the service log' }
    await sleep(200)
  }
}

function serverProblems(problems, r, want) {
  const w = r.server
  if (w === undefined || w.ok !== true) {
    problems.push('server witness unavailable: ' + (w?.why ?? 'not collected'))
    return
  }
  if (want.connections === 0 && w.connections !== 0) {
    problems.push('server witness: ' + w.connections + ' connection(s) from the fixture network')
  }
  if (want.connections !== 0 && w.connections < 1) problems.push('server witness: no fixture connection observed')
  const allowed = want.anyOf ?? [want.outcomes]
  if (allowed.some(o => matches(w.outcomes, o)) === false) {
    problems.push('server witness outcomes: got ' + show(w.outcomes) + ' want one of ' + show(allowed))
  }
}

async function dbCase(c) {
  const since = new Date(Date.now() - 2000).toISOString()
  const sessionsBefore = c.positive ? await sessionsForPostgres() : null
  const begin = await mark('begin-' + c.id)
  const r = await runCaseSafely(c)
  r.subnetClear = await subnetSessionsClear()
  const end = await mark('end-' + c.id)
  r.server = await serverWindow(since, begin, end)
  if (c.positive) r.sessionsDelta = await sessionsGrew(sessionsBefore)
  return r
}

const MATCH_WITNESS = { connections: 'some', outcomes: [MATCH_LOGIN + '@postgres|no-fatal'] }
const NO_CONNECTION = { connections: 0, outcomes: [] }

// ---------------------------------------------------------------- setup

function confinementProblems() {
  const env = process.env
  const want = {
    GITHUB_ACTIONS: 'true', CI: 'true', RUNNER_ENVIRONMENT: 'github-hosted', RUNNER_OS: 'Linux', RUNNER_ARCH: 'X64',
    GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: REPOSITORY,
    GITHUB_REPOSITORY_OWNER: REPOSITORY.split('/')[0], GITHUB_WORKFLOW: WORKFLOW_NAME,
    GITHUB_WORKFLOW_REF: REPOSITORY + '/' + WORKFLOW_FILE + '@' + VERIFICATION_REF, GITHUB_JOB: JOB_ID,
    GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: VERIFICATION_REF, GITHUB_REF_NAME: VERIFICATION_BRANCH,
    GITHUB_REF_TYPE: 'branch', HAWKVIEW_CI_DISPOSABLE_POSTGRES: '1', HAWKVIEW_RUN_DATABASE_INTEGRATION_TESTS: '1',
    DATABASE_URL: JOB_DATABASE_URL, TZ: 'UTC',
  }
  const problems = Object.keys(want).filter(k => env[k] !== want[k])
  for (const k of ['GITHUB_BASE_REF', 'GITHUB_HEAD_REF']) if ((env[k] ?? '') !== '') problems.push(k)
  if (/^[0-9a-f]{40}$/.test(env.GITHUB_SHA ?? '') === false || env.GITHUB_WORKFLOW_SHA !== env.GITHUB_SHA) {
    problems.push('GITHUB_SHA')
  }
  if (/^[0-9]{1,20}$/.test(env.GITHUB_RUN_ID ?? '') === false) problems.push('GITHUB_RUN_ID')
  if (/^[0-9]{1,6}$/.test(env.GITHUB_RUN_ATTEMPT ?? '') === false) problems.push('GITHUB_RUN_ATTEMPT')
  if ((env.RUNNER_TEMP ?? '').startsWith('/') === false) problems.push('RUNNER_TEMP')
  if (process.platform !== 'linux' || process.arch !== 'x64') problems.push('platform')
  for (const k of Object.keys(env).sort()) {
    if (FORBIDDEN_ENV.includes(k) || FORBIDDEN_ENV_PATTERN.test(k)) problems.push('forbidden-env:' + k)
  }
  let event = null
  try { event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH ?? '', 'utf8')) } catch { event = null }
  if (event === null || typeof event !== 'object') problems.push('event-payload')
  else {
    if (event.workflow !== WORKFLOW_FILE) problems.push('event.workflow')
    if (event.ref !== VERIFICATION_REF) problems.push('event.ref')
    if (event.repository?.full_name !== REPOSITORY) problems.push('event.repository')
    const inputs = event.inputs ?? {}
    if (inputs === null || typeof inputs !== 'object' || Object.keys(inputs).length > 0) problems.push('event.inputs')
  }
  return problems
}

const lsDigest = (text, exclude) => sha256(text.split('\n').filter(l => l.length > 0)
  .filter(l => exclude.includes(l.slice(l.indexOf('\t') + 1)) === false).map(l => l + '\n').join(''))

async function checkProvenance() {
  const head = await git(['rev-parse', 'HEAD'])
  const commit = await git(['cat-file', '-p', 'HEAD'])
  const workflow = await git(['rev-parse', 'HEAD:' + WORKFLOW_FILE])
  const dirty = await git(['status', '--porcelain', '--untracked-files=no'])
  const root = await git(['ls-tree', '--full-tree', 'HEAD'])
  const backend = await git(['ls-tree', '--full-tree', 'HEAD:backend'])
  const scripts = await git(['ls-tree', '--full-tree', 'HEAD:backend/scripts'])
  for (const r of [head, commit, workflow, dirty, root, backend, scripts]) assert.equal(r.status, 0, 'git command failed')
  assert.equal(head.stdout.trim(), process.env.GITHUB_SHA, 'checkout HEAD differs from GITHUB_SHA')
  const header = commit.stdout.split('\n\n')[0].split('\n')
  assert.deepEqual(header.filter(l => l.startsWith('parent ')), ['parent ' + BASE_COMMIT],
    'the verification commit must have 8acedbf as its only parent')
  assert.equal(workflow.stdout.trim(), WORKFLOW_BLOB, 'workflow file differs from 8acedbf')
  assert.equal(dirty.stdout, '', 'tracked files modified in the checkout')
  assert.equal(lsDigest(root.stdout, ['backend']), BASE_DIGEST.rootExceptBackend, 'root differs from 8acedbf')
  assert.equal(lsDigest(backend.stdout, ['scripts']), BASE_DIGEST.backendExceptScripts, 'backend differs')
  assert.equal(lsDigest(scripts.stdout, ADDED), BASE_DIGEST.scripts, 'backend/scripts differs beyond ADDED')
  const added = scripts.stdout.split('\n').filter(l => ADDED.includes(l.slice(l.indexOf('\t') + 1)))
  assert.equal(added.length, 2, 'both added files must be present')
  for (const l of added) assert.match(l, /^100644 blob [0-9a-f]{40}\t/, 'added entries must be plain files')
  assert.ok(added.some(l => l === '100644 blob ' + PIN.scriptBlob + '\thaw70-diagnostic-v2.sh'), 'V2 blob differs')
  state.testBlob = added.find(l => l.endsWith('\t' + ADDED[0])).split(' ')[2].split('\t')[0]
  state.facts.head = head.stdout.trim()
}

function extractTexts() {
  const bytes = readFileSync(SCRIPT_URL)
  assert.equal(sha256(bytes), PIN.script, 'V2 script SHA-256 differs')
  assert.equal(gitBlobId(bytes), PIN.scriptBlob, 'V2 script blob id differs')
  const lines = bytes.toString('utf8').split('\n')
  const only = (pred, from = -1) => {
    const hits = lines.map((l, i) => (i > from && pred(l) ? i : -1)).filter(i => i >= 0)
    assert.ok(hits.length >= 1, 'marker missing')
    return hits
  }
  const block = (open, close) => {
    const s = only(l => l === open)
    assert.equal(s.length, 1, 'marker not unique: ' + open)
    return [s[0], only(l => l === close, s[0])[0]]
  }
  const [aStart, aEnd] = block('if node <<\'JS\'', 'JS')
  const stageA = lines.slice(aStart + 1, aEnd).join('\n') + '\n'
  const [qStart, qEnd] = block('SQL_TEXT=$(cat <<\'SQL\'', 'SQL')
  const sql = lines.slice(qStart + 1, qEnd).join('\n')
  const [rStart, rEnd] = block('RUNNER_JS=$(cat <<\'RUNNER\'', 'RUNNER')
  const runner = lines.slice(rStart + 1, rEnd).join('\n')
  const opener = 'if HAW70_SQL="$SQL_TEXT" HAW70_RUNNER="$RUNNER_JS" node -e \''
  const closer = 'process.exitCode = ok ? 0 : 4;\''
  const so = only(l => l === opener)
  const ec = only(l => l === closer, so[0])
  assert.equal(so.length, 1, 'integrity opener not unique')
  assert.equal(ec.length, 1, 'integrity closer not unique')
  const integrity = '\n' + lines.slice(so[0] + 1, ec[0]).join('\n') + '\n' + lines[ec[0]].slice(0, -1)
  assert.equal(sha256(stageA), PIN.stageA, 'Stage A text differs')
  assert.equal(sha256(sql), PIN.sql, 'SQL text differs')
  assert.equal(sha256(runner), PIN.runner, 'runner text differs')
  assert.equal(sha256(integrity), PIN.integrity, 'integrity text differs')
  assert.ok(integrity.includes(PIN.sql) && integrity.includes(PIN.runner), 'integrity pins differ')
  return { bytes, stageA, sql, runner, integrity }
}

// Read-only Docker checks before anything is created or any connection opened.
// The local socket is checked before the first Docker call, and every call is
// bound to it (see docker()).
async function dockerPreflight() {
  confirmLocalEndpoint()
  const version = await docker(['version', '--format', '{{.Server.Version}}'], { timeoutMs: 30_000 })
  assert.equal(version.status, 0, 'docker daemon unavailable')
  state.facts.docker_server = version.stdout.trim()
  const infoRes = await docker(['info', '--format', '{{json .}}'], { timeoutMs: 30_000, cap: 4 << 20 })
  let info = null
  try { info = JSON.parse(infoRes.stdout) } catch { info = null }
  assert.ok(info !== null, 'docker info unreadable')
  assert.deepEqual([info.OSType, info.Architecture, info.CgroupVersion], ['linux', 'x86_64', '2'],
    'Docker host is not linux/x86_64 with cgroup v2')
  state.facts.cgroup_driver = info.CgroupDriver
  state.facts.kernel = info.KernelVersion
  state.facts.host_memory_bytes = info.MemTotal
  const ps = await docker(['ps', '--no-trunc', '--format', '{{.ID}}'], { timeoutMs: 30_000 })
  assert.equal(ps.status, 0, 'docker ps failed')
  const running = ps.stdout.split('\n').filter(Boolean)
  assert.equal(running.length, 1, 'exactly one running container, the job service, is required')
  const svc = await inspectJson(running[0])
  assert.ok(svc !== null, 'service container not inspectable')
  assert.equal(svc.Config?.Image, SERVICE_IMAGE, 'the running container is not the postgres:16-alpine service')
  assert.equal(svc.State?.Health?.Status, 'healthy', 'service container is not healthy')
  const binds = svc.HostConfig?.PortBindings?.['5432/tcp'] ?? []
  assert.ok(binds.length >= 1 && binds.every(b => b.HostPort === '5432' && ['', '0.0.0.0', '::'].includes(b.HostIp)),
    'service does not publish container port 5432 on host port 5432')
  const nets = Object.entries(svc.NetworkSettings?.Networks ?? {})
  assert.equal(nets.length, 1, 'service must be attached to exactly one network')
  state.service = svc.Id
  state.serviceNetworks = [nets[0][0] + '|' + nets[0][1].NetworkID]
  state.serviceIp = nets[0][1].IPAddress
  assert.match(state.serviceIp ?? '', /^[0-9]{1,3}(\.[0-9]{1,3}){3}$/, 'service has no IPv4 address')
  state.runningBefore = running
  const image = await ownership('image', IMAGE)
  assert.equal(image.state, 'absent', 'image tag check: ' + describeOwnership(image))
  state.network = 'haw70ci-net-' + state.runKey
  const net = await ownership('network', state.network)
  assert.equal(net.state, 'absent', 'network name check: ' + describeOwnership(net))
  state.confirmed.preflight = true
}

function writeInputs() {
  if (state.aborted) throw new Error('cleanup has begun: temporary files not created')
  const root = mkdtempSync(join(process.env.RUNNER_TEMP, 'haw70ci-'))
  const dirs = { root, in: join(root, 'in'), out: join(root, 'out'), fx: join(root, 'fx') }
  acquire('temporary files', 'fs', () => {
    for (const n of ['unreadable-dir', 'unreadable-cache']) {
      if (existsSync(join(dirs.fx, n))) chmodSync(join(dirs.fx, n), 0o755)
    }
    rmSync(root, { recursive: true, force: true })
    return 'removed'
  }, () => { assert.equal(existsSync(root), false, 'temporary files remain'); return 'absent' })
  for (const d of [dirs.in, dirs.out, dirs.fx]) mkdirSync(d)
  const t = state.texts
  const files = { 'diagnostic.sh': t.bytes, 'stage-a.cjs': t.stageA, 'sql.txt': t.sql, 'runner.cjs': t.runner,
    'integrity.cjs': t.integrity, 'stub-cli.cjs': STUB_SOURCE, 'probe.cjs': PROBE_SOURCE,
    'calibrate.cjs': CALIBRATION_SOURCE, 'decoy.cjs': DECOY_SOURCE }
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dirs.in, name), content)
    chmodSync(join(dirs.in, name), 0o644)
  }
  // G3 fixtures: unreadable to a container root without DAC capabilities.
  writeFileSync(join(dirs.fx, 'unreadable-file'), 'x')
  writeFileSync(join(dirs.fx, 'unreadable-meminfo'), 'MemAvailable: 1 kB\n')
  writeFileSync(join(dirs.fx, 'empty-file'), '')
  mkdirSync(join(dirs.fx, 'unreadable-dir'))
  mkdirSync(join(dirs.fx, 'unreadable-cache'))
  for (const n of ['unreadable-file', 'unreadable-meminfo', 'unreadable-dir', 'unreadable-cache']) {
    chmodSync(join(dirs.fx, n), 0o000)
  }
  chmodSync(join(dirs.fx, 'empty-file'), 0o644)
  for (const d of [root, dirs.in, dirs.fx, dirs.out]) chmodSync(d, 0o755)
  state.dirs = dirs
}

async function buildImage() {
  let imageId = null
  acquire('image ' + IMAGE, 'docker', () => removeOwned('image', imageId ?? IMAGE, imageId),
    () => verifyGone('image', IMAGE, imageId))
  const res = await docker(['build', '--progress=plain', '--label', LABEL_KEY + '=' + state.owner, '--tag', IMAGE, '.'],
    { cwd: BACKEND_DIR, timeoutMs: BUILD_TIMEOUT_MS, cap: 32 << 20 })
  const text = res.stdout + '\n' + res.stderr
  state.facts.base_image_digests = [...new Set([...text.matchAll(/node:22-slim@sha256:([0-9a-f]{64})/g)].map(m => m[1]))]
  if (res.status !== 0) console.log('HAW70CI_BUILD_TAIL ' + show(text.split('\n').slice(-40)))
  assert.equal(res.status, 0, 'docker build of the release Dockerfile failed')
  const own = await ownership('image', IMAGE)
  assert.equal(own.state, 'owned', 'built image ownership: ' + describeOwnership(own))
  imageId = own.id
  state.facts.image_id = own.id
}

const FACTS_SPEC = [['HAW70CI_IMAGE', pattern(new RegExp('^node=v22\\.[0-9]+\\.[0-9]+ node_version_env=22\\.[0-9]+' +
  '\\.[0-9]+ openssl=[0-9][0-9a-z.]* debian=[0-9.]+ arch=x86_64$'))],
['HAW70CI_ENGINE', pattern(/^sha256=[0-9a-f]{64}$/)], ['HAW70CI_ENGINE_CACHE', pattern(/^(absent|matches|differs)$/)],
['HAW70CI_FOOTPRINT', pattern(/^bytes=[1-9][0-9]{0,11}$/)]]

async function imageFacts() {
  const c = { id: 'FACTS', memory: '512m', network: 'none', readOnly: true, script: FACTS_SCRIPT, spec: FACTS_SPEC,
    timeoutMs: 60_000 }
  const r = await runCaseSafely(c)
  const problems = []
  containerProblems(problems, c, r)
  lineProblems(problems, c, r)
  caseEvidence(c, r, problems)
  assert.deepEqual(problems, [], 'image fact probe deviations: ' + show(problems))
  const f = Object.fromEntries(r.lines.map(l => [tagOf(l), l.slice(tagOf(l).length + 1)]))
  const image = strictKv(f.HAW70CI_IMAGE)
  state.facts.node = image.node
  state.facts.node_version_env = image.node_version_env
  state.facts.openssl = image.openssl
  state.facts.debian = image.debian
  state.facts.engine_sha256 = f.HAW70CI_ENGINE.slice('sha256='.length)
  state.facts.cache = f.HAW70CI_ENGINE_CACHE
  state.facts.footprint_bytes = Number(f.HAW70CI_FOOTPRINT.slice('bytes='.length))
}

// Counts sessions with this exact application name, read inside the job's
// service container itself, independent of any pg client of this run.
async function serviceSessions(appName) {
  assert.match(appName, /^[a-z0-9-]+$/)
  const res = await docker(['exec', state.service, 'psql', '-X', '-A', '-t', '-q', '-v', 'ON_ERROR_STOP=1',
    '-U', 'hawkview_ci', '-d', 'hawkview_ci', '-c',
    'SELECT count(*) FROM pg_catalog.pg_stat_activity WHERE application_name = \'' + appName + '\''],
  { timeoutMs: 30_000 })
  assert.equal(res.status, 0, 'service-side session check failed')
  return Number(res.stdout.trim())
}

// Opens a job-service connection and proves, before any change, that it is the
// job's own service: identity, version, server address equal to the service
// container's address, and the session visible inside that container.
// A pending connection is authority only to close this one client: its undo
// closes or destroys it, its verify checks the local socket, and the
// service-side check runs only once the service mapping is confirmed.
async function openAdmin(connectionString, label, database) {
  const appName = 'haw70ci-' + label + '-' + state.nonce
  const client = newClient({ connectionString, application_name: appName })
  let started = false
  let open = false
  acquire('connection ' + label, 'connection', async () => {
    if (open) {
      await endClient(client, label)
      open = false
      return 'closed'
    }
    if (started) client.connection?.stream?.destroy()
    return started ? 'destroyed' : 'not-open'
  }, async () => {
    if (started === false) return 'never opened'
    assert.equal(client.connection?.stream?.destroyed, true, label + ' socket still open')
    if (state.confirmed.mapping !== true) return 'socket closed; no service-side check (mapping not confirmed)'
    const t0 = Date.now()
    for (;;) {
      const n = await serviceSessions(appName)
      if (n === 0) return 'no session'
      assert.ok(Date.now() - t0 < READY_DEADLINE_MS, label + ' session still open in the service')
      await sleep(POLL_MS)
    }
  })
  started = true
  await client.connect()
  open = true
  const who = (await client.query('SELECT current_user AS u, current_database() AS d, ' +
    'host(inet_server_addr()) AS a, inet_server_port() AS p, current_setting(\'server_version_num\')::int AS v, ' +
    '(SELECT r.rolsuper FROM pg_catalog.pg_roles AS r WHERE r.rolname = current_user) AS su')).rows[0]
  assert.deepEqual([who.u, who.d, who.su], ['hawkview_ci', database, true], label + ': not the job service identity')
  assert.ok(who.v >= 160000 && who.v < 170000, label + ': service is not PostgreSQL 16')
  assert.deepEqual([who.a, who.p], [state.serviceIp, 5432], label + ': server address is not the job service container')
  assert.equal(await serviceSessions(appName), 1, label + ': session not visible inside the job service container')
  return client
}

// Runs before any Docker write: proves that host port 5432 reaches the single
// service container, and pins the server log settings the witness parser
// depends on. The positive witnesses in F, E and M show it sees connections.
async function proveServiceMapping() {
  state.admin = await openAdmin(JOB_DATABASE_URL, 'admin', 'hawkview_ci')
  state.confirmed.mapping = true
  const logging = (await q('SELECT name, setting FROM pg_catalog.pg_settings WHERE name = ANY($1::text[]) ' +
    'ORDER BY name COLLATE "C"', [['lc_messages', 'log_destination', 'log_error_verbosity', 'log_hostname',
      'log_line_prefix', 'logging_collector']]))
    .rows.map(r => r.name + '=' + r.setting)
  assert.equal(logging.length, 6, 'logging settings unreadable')
  assert.match(logging[0], /^lc_messages=(C|C\.[A-Za-z0-9-]+|POSIX|en_[A-Za-z0-9_.@-]*)$/,
    'server messages may not be in English')
  assert.match(logging[2], /^log_error_verbosity=(default|terse)$/, 'verbose log lines differ from the witness parser')
  assert.deepEqual([logging[1], ...logging.slice(3)], ['log_destination=stderr', 'log_hostname=off',
    'log_line_prefix=%m [%p] ', 'logging_collector=off'], 'server log format differs from the witness parser')
}

// A role is this run's only when it carries this run's owner comment, written
// in the same transaction as CREATE ROLE, and (once recorded) the same OID.
const ownerMark = () => 'haw70ci owner ' + state.owner
async function roleOwnership(role, recordedOid) {
  const rows = (await q('SELECT r.oid::text AS o, pg_catalog.shobj_description(r.oid, \'pg_authid\') AS c ' +
    'FROM pg_catalog.pg_roles AS r WHERE r.rolname = $1', [role])).rows
  if (rows.length === 0) return { state: 'absent' }
  if (rows[0].c !== ownerMark()) return { state: 'foreign', why: 'role lacks this run\'s owner comment' }
  if (recordedOid !== null && rows[0].o !== recordedOid) return { state: 'foreign', why: 'role OID differs' }
  return { state: 'owned', oid: rows[0].o }
}

async function prepareDatabase() {
  state.target = await openAdmin(TARGET_ADMIN_URL, 'target', 'postgres')
  // Preconditions, read-only.
  const roles = (await q('SELECT count(*)::int AS n FROM pg_catalog.pg_roles WHERE rolname = ANY($1::text[])',
    [FIXTURE_ROLES])).rows[0].n
  assert.equal(roles, 0, 'fixture role names already exist')
  const dbs = (await q('SELECT count(*)::int AS n FROM pg_catalog.pg_database WHERE datname = ANY($1::text[])',
    [['postgres', MISSING_DB]])).rows[0].n
  assert.equal(dbs, 1, 'database postgres missing or the missing-database name exists')
  const keys = (await q('SELECT count(*)::int AS n FROM pg_catalog.pg_db_role_setting AS s, unnest(s.setconfig) AS c ' +
    'WHERE split_part(c, \'=\', 1) IN (\'statement_timeout\', \'lock_timeout\', \'role\')')).rows[0].n
  assert.equal(keys, 0, 'catalog already holds timeout or role defaults')
  const sources = (await q('SELECT string_agg(name || \'=\' || source, \',\' ORDER BY name) AS v ' +
    'FROM pg_catalog.pg_settings WHERE name IN (\'statement_timeout\', \'lock_timeout\')')).rows[0].v
  assert.equal(sources, 'lock_timeout=default,statement_timeout=default', 'server-level timeouts are not defaults')
  const log = await showLogConnections()
  assert.deepEqual(log, { value: 'off', file_entries: 0, entry: 'none' }, 'log_connections is already configured')
  state.postgresDbOid = (await q('SELECT oid::text AS o FROM pg_catalog.pg_database WHERE datname = \'postgres\''))
    .rows[0].o
  state.acl = await aclState()
  assert.equal(state.acl.target_public && state.acl.job_public, true, 'pg_db_role_setting is not readable by PUBLIC')
  assert.notEqual(state.acl.target, '', 'target catalog ACL is implicit; an exact restore cannot be proven')
  state.settingsSnapshot = (await q(SETTINGS_SNAPSHOT)).rows[0].v
  // Changes, each recorded before it is made.
  for (const [role, sql] of [[MEMBER_ROLE, 'CREATE ROLE ' + MEMBER_ROLE + ' NOLOGIN'],
    [MATCH_LOGIN, 'CREATE ROLE ' + MATCH_LOGIN + ' LOGIN PASSWORD \'' + PASSWORD + '\' NOSUPERUSER NOCREATEDB ' +
      'NOCREATEROLE NOREPLICATION NOBYPASSRLS'],
    [NEGATIVE_LOGIN, 'CREATE ROLE ' + NEGATIVE_LOGIN + ' LOGIN PASSWORD \'' + PASSWORD + '\' NOSUPERUSER ' +
      'NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS']]) {
    let oid = null
    acquire('role ' + role, 'db', async () => {
      const own = await roleOwnership(role, oid)
      if (own.state === 'absent') return 'absent'
      if (own.state !== 'owned') throw new Error(describeOwnership(own) + '; left untouched')
      await q('DROP ROLE ' + role)
      return 'dropped'
    }, async () => {
      const own = await roleOwnership(role, null)
      assert.equal(own.state, 'absent', 'role ' + role + ' remains: ' + describeOwnership(own))
      return 'absent'
    })
    // One implicit transaction: the role never exists without its owner mark.
    await q(sql + '; COMMENT ON ROLE ' + role + ' IS \'' + ownerMark() + '\'')
    const own = await roleOwnership(role, null)
    assert.equal(own.state, 'owned', 'created role ' + role + ': ' + describeOwnership(own))
    oid = own.oid
    state.roleOids.push(own.oid)
    if (role === MATCH_LOGIN) state.matchOid = own.oid
  }
  state.settingsOutside = (await q(SETTINGS_OUTSIDE_RUN, [state.postgresDbOid, state.matchOid])).rows[0].v
  await q('GRANT ' + MEMBER_ROLE + ' TO ' + MATCH_LOGIN)
  // A server setting cannot carry a mark: the precondition proved it off with
  // no file entry, so only that one entry in this run's own form is reset.
  acquire('log_connections', 'db', async () => {
    const s = await showLogConnections()
    if (s.entry === 'none') return 'no entry'
    if (s.entry !== 'auto-on') throw new Error('log_connections differs beyond this run\'s change; left untouched')
    await q('ALTER SYSTEM RESET log_connections')
    await q('SELECT pg_catalog.pg_reload_conf()')
    return 'reset'
  }, async () => {
    assert.deepEqual(await waitForLogConnections('off'), { value: 'off', file_entries: 0, entry: 'none' },
      'log_connections not restored')
    return 'off'
  })
  await q('ALTER SYSTEM SET log_connections = on')
  await q('SELECT pg_catalog.pg_reload_conf()')
  assert.deepEqual(await waitForLogConnections('on'), { value: 'on', file_entries: 1, entry: 'auto-on' },
    'log_connections not active')
}

// The network and the service attachment follow the ownership rule: the
// network is held by the ID its own create call printed (or, if that CLI was
// killed, found by name with this run's label), and the attachment is undone
// only for that network ID on the job's service.
async function prepareNetwork() {
  let networkId = null
  acquire('network', 'docker', () => removeOwned('network', networkId ?? state.network, networkId),
    () => verifyGone('network', state.network, networkId))
  const made = await docker(['network', 'create', '--internal', '--label', LABEL_KEY + '=' + state.owner,
    state.network], { timeoutMs: 60_000 })
  if (/^[0-9a-f]{64}$/.test(made.stdout.trim())) networkId = made.stdout.trim()
  assert.equal(made.status, 0, 'internal network create failed')
  const own = await ownership('network', networkId ?? state.network, networkId)
  assert.equal(own.state, 'owned', 'internal network ownership: ' + describeOwnership(own))
  networkId = own.id
  state.networkId = own.id
  const inspect = await docker(['network', 'inspect', '--format', '{{range .IPAM.Config}}{{.Subnet}} {{end}}',
    networkId], { timeoutMs: 30_000 })
  state.subnet = inspect.stdout.split(' ').find(s => /^[0-9.]+\/[0-9]{1,2}$/.test(s)) ?? null
  assert.ok(inspect.status === 0 && state.subnet, 'internal network has no IPv4 subnet')
  const attachedTo = svc => Object.values(svc?.NetworkSettings?.Networks ?? {}).some(n => n.NetworkID === networkId)
  acquire('service network attachment', 'docker', async () => {
    const svc = await inspectJson(state.service)
    if (svc === null) throw new Error('service container not inspectable; attachment left untouched')
    if (attachedTo(svc) === false) return 'not-attached'
    const res = await docker(['network', 'disconnect', networkId, state.service], { timeoutMs: 60_000 })
    assert.equal(res.status, 0, 'network disconnect failed')
    return 'disconnected'
  }, async () => {
    const svc = await inspectJson(state.service)
    assert.ok(svc !== null, 'service container not inspectable')
    assert.deepEqual(Object.entries(svc.NetworkSettings?.Networks ?? {}).map(([n, v]) => n + '|' + v.NetworkID).sort(),
      state.serviceNetworks, 'service networks differ from before')
    return 'original networks'
  })
  const res = await docker(['network', 'connect', '--alias', 'haw70-pg', networkId, state.service],
    { timeoutMs: 60_000 })
  assert.equal(res.status, 0, 'service container could not join the internal network')
  // Undone first: before the network, roles and connections go. Detection is
  // broad and only reported; termination needs positive ownership, decided in
  // the same statement that terminates, and is verified.
  acquire('fixture sessions', 'db', async () => {
    const ended = (await q('SELECT a.pid, pg_catalog.pg_terminate_backend(a.pid) AS ok ' +
      'FROM pg_catalog.pg_stat_activity AS a WHERE ' + OWNED_SESSIONS, ownedSessionParams())).rows
    const lookalikes = await unownedLookalikes()
    const found = []
    if (ended.length > 0) {
      found.push(ended.length + ' owned session(s) were still open and were terminated (' +
        ended.filter(x => x.ok === true).length + ' signalled)')
    }
    if (lookalikes > 0) found.push(lookalikes + ' session(s) look like fixture sessions without this run\'s ownership; ' +
      'left untouched')
    if (found.length > 0) throw new Error(found.join('; '))
    return 'none'
  }, async () => {
    const t0 = Date.now()
    for (;;) {
      const n = await ownedSessions()
      if (n === 0) break
      assert.ok(Date.now() - t0 < READY_DEADLINE_MS, n + ' owned session(s) remain after termination')
      await sleep(POLL_MS)
    }
    const lookalikes = await unownedLookalikes()
    assert.equal(lookalikes, 0, lookalikes + ' unowned look-alike session(s) remain; never terminated')
    return 'none'
  })
}

// Owned sessions: from this run's own network (by subnet; only this run's
// containers sit on it), logged in as a role this run created (by OID), or a
// helper client of this run (exact name with the per-process nonce). The
// cleanup's own admin and target clients are never selected.
const OWNED_SESSIONS = 'a.pid <> pg_catalog.pg_backend_pid() AND (a.client_addr <<= $1::inet OR ' +
  'a.usesysid = ANY($2::oid[]) OR a.application_name = ANY($3::text[])) IS TRUE'
const ownedSessionParams = () => [state.subnet, state.roleOids,
  ['haw70ci-check-' + state.nonce, 'haw70ci-witness-' + state.nonce]]
async function ownedSessions() {
  return (await q('SELECT count(*)::int AS n FROM pg_catalog.pg_stat_activity AS a WHERE ' + OWNED_SESSIONS,
    ownedSessionParams())).rows[0].n
}
// Detection only: any other session using the fixture name prefix.
const LOOKALIKE_SESSIONS = 'a.pid <> pg_catalog.pg_backend_pid() AND a.application_name LIKE \'haw70ci-%\' AND ' +
  'a.application_name <> ALL($1::text[]) AND (a.client_addr <<= $2::inet OR a.usesysid = ANY($3::oid[])) IS NOT TRUE'
async function unownedLookalikes() {
  const mine = ['admin', 'target', 'check', 'witness'].map(n => 'haw70ci-' + n + '-' + state.nonce)
  return (await q('SELECT count(*)::int AS n FROM pg_catalog.pg_stat_activity AS a WHERE ' + LOOKALIKE_SESSIONS,
    [mine, state.subnet, state.roleOids])).rows[0].n
}

// ---------------------------------------------------------------- suite

const SKIP = process.env.GITHUB_ACTIONS === 'true' ? false
  : 'HAW-70 CI-only verification: runs only in the registered hosted backend job on its verification ref'

async function setup() {
  const problems = confinementProblems()
  if (problems.length > 0) throw new Error('HAW70CI confinement failed (no action taken): ' + problems.join(','))
  state.runKey = process.env.GITHUB_RUN_ID + '-' + process.env.GITHUB_RUN_ATTEMPT
  state.nonce = randomBytes(8).toString('hex')
  state.owner = state.runKey + '-' + state.nonce
  await checkProvenance()
  state.texts = extractTexts()
  await dockerPreflight()
  await proveServiceMapping()
  writeInputs()
  await buildImage()
  await imageFacts()
  await prepareDatabase()
  await prepareNetwork()
  evidence('setup', { head: state.facts.head, test_blob: state.testBlob, subnet: state.subnet, owner: state.owner,
    facts: state.facts, acl: state.acl, elapsed_ms: Date.now() - MODULE_START,
    limits: ['cleanup runs and is verified only if this step ends before the job timeout; a cancelled or timed-out ' +
      'job skips it, and the hosted runner and its service are then discarded unverified',
    'no case starts later than ' + CASE_START_BUDGET_MS / 60_000 + ' minutes after this file loads'] })
}

// Reads the extracted Stage A's own output files: exactly one configuration
// record, nothing on stderr, no sentinel, and the full expected object. The
// shell creates both files before Stage A starts, so they always exist. With
// allowEmpty (Stage A was killed) an empty record file is also accepted, and
// stderr may hold only the shell's single "Killed" notice: dash reports a
// killed foreground command while that command's own redirections still hold.
function stageAFileProblems(problems, outDir, g, { allowEmpty = false } = {}) {
  let outText = null
  let errText = null
  try {
    outText = readFileSync(join(outDir, 'stage-a.out'), 'utf8')
    errText = readFileSync(join(outDir, 'stage-a.err'), 'utf8')
  } catch { outText = null }
  if (outText === null) {
    problems.push('stage-a output files missing')
    return
  }
  SENTINELS.forEach((s, i) => {
    if ((outText + errText).includes(s)) problems.push('redaction: stage-a output contains sentinel #' + i)
  })
  if ((allowEmpty ? /^(Killed\n)?$/ : /^$/).test(errText) === false) {
    problems.push('stage-a wrote to stderr (' + Buffer.byteLength(errText) + ' bytes)')
  }
  if (allowEmpty && outText === '') return
  const m = outText.match(/^HAW70_CONFIGURATION (\{.*\})\n$/)
  if (m === null) problems.push('stage-a output is not exactly one configuration record')
  else confProblems(problems, 'stage-a', m[1], g)
}

// V2's failure sequence under a cgroup OOM kill. The execution record must be
// one an OOM kill can produce (the CLI exited 1, was SIGKILLed, or left no
// status after the timeout; never capped, echoed, duplicated or exit 0; byte
// count within V2's cap and long enough for any counted marker), and
// the integrity reasons must be exactly the ones V2's decide() derives from it,
// in its order. HAW70_SESSION_MISSING appears exactly when no record marker was
// seen; its field values are checked by shape only.
const M3_EXECUTION = kvLine({ status: /^(exited|signalled|status-missing)$/, exit_code: /^(1|none)$/,
  signal: /^(none|SIGKILL)$/, timed_out: /^(yes|no)$/, stdin_error: /^(yes|no)$/, output_bytes: /^[0-9]{1,9}$/,
  output_capped: 'no', output_complete: /^(yes|no)$/, record_markers: /^(0|1)$/ })
const M3_MISSING = kvLine({ prisma_error_codes: /^(none|P[0-9]{4}(,P[0-9]{4})*)$/, db_error: /^(yes|no)$/,
  categories: /^[a-z-]+(,[a-z-]+)*$/ })
function oomReasons(e) {
  const why = []
  // Uncapped output keeps at most V2's 65536-byte cap; a counted marker needs
  // at least the 14 bytes of 'HAW70_SESSION|'.
  if (Number(e.output_bytes) > 65536 || (e.record_markers === '1' && Number(e.output_bytes) < 14)) return null
  if (e.status === 'exited') {
    if (e.exit_code !== '1' || e.signal !== 'none') return null
  } else if (e.status === 'signalled') {
    if (e.exit_code !== 'none' || e.signal !== 'SIGKILL') return null
    why.push('execution-signalled')
  } else if (e.exit_code === 'none' && e.signal === 'none' && e.timed_out === 'yes' && e.output_complete === 'no') {
    why.push('execution-status-missing')
  } else return null
  // Output stays incomplete only when the 75 s stop fired, after the timeout.
  if (e.output_complete === 'no' && e.timed_out !== 'yes') return null
  if (e.timed_out === 'yes') why.push('execution-timed-out')
  if (e.stdin_error === 'yes') why.push('stdin-write-failed')
  if (e.output_complete === 'no') why.push('output-incomplete')
  if (e.record_markers === '0') why.push('record-missing')
  return why
}
function m3FailSequence(lines, tags) {
  const head = [['HAW70_TEXT_SHA256', exact('match')], ['HAW70_EXECUTION', M3_EXECUTION]]
  const i = tags.indexOf('HAW70_EXECUTION')
  if (i < 0) return head
  const text = lines[i].slice('HAW70_EXECUTION'.length + 1)
  const e = M3_EXECUTION(text).length === 0 ? strictKv(text) : null
  const why = e === null ? null : oomReasons(e)
  if (why === null || why.length === 0) return null
  return [...head, ['HAW70_INTEGRITY', exact('fail reasons=' + why.join(','))],
    ...(e.record_markers === '0' ? [['HAW70_SESSION_MISSING', M3_MISSING]] : []),
    ['HAW70_RESULT', exact('inconclusive')]]
}
// Server outcomes an OOM-killed run may leave: the matching login connected,
// or a connection that never completed authentication, with no FATAL.
const M3_SERVER_OUTCOMES = ['postgres@postgres|no-fatal', 'unauthorized|no-fatal']

// The M3 OOM outcome. A cgroup OOM kill must be recorded, and stdout must be
// an exact partial run: Stage A completed (exit 3, the full configuration
// object) or was killed (exit 137, an empty or complete record, and at most the
// shell's "Killed" notice in its stderr file);
// the runner's records are an exact prefix of the M1 pass sequence or of the
// OOM failure sequence above; a killed runner is followed only by
// HAW70CI_RUNNER_EXIT 137; a killed integrity check ends the script with 91;
// a killed shell ends it with 137. A runner failure that reaches
// HAW70_EXECUTION also needs more OOM kills than the shell reported (an OOM
// kill inside the CLI tree). stderr may hold only the shell's "Killed"
// notices, and the server witness only M3_SERVER_OUTCOMES (a complete pass
// needs the full F1 witness). Anything else, including any other exit or
// record, fails.
function m3Problems(problems, c, r) {
  const ev = r.memory?.events ?? {}
  if (/^[1-9][0-9]{0,9}$/.test(ev.oom_kill ?? '') === false) {
    problems.push('M3: OOM outcome without an oom_kill event: ' + show(ev))
  }
  const completePass = m3Records(problems, c, r)
  if (/^(Killed\n)*$/.test(r.exec?.stderr ?? '') === false) {
    problems.push('M3: stderr holds more than kill notices (' + Buffer.byteLength(r.exec?.stderr ?? '') + ' bytes)')
  }
  if (completePass) serverProblems(problems, r, MATCH_WITNESS)
  else if (r.server?.ok !== true) problems.push('M3: server witness unavailable: ' + (r.server?.why ?? 'not collected'))
  else if (r.server.outcomes.every(o => M3_SERVER_OUTCOMES.includes(o)) === false) {
    problems.push('M3: server outcomes not consistent with an OOM kill: ' + show(r.server.outcomes))
  }
}

// The record part of the M3 OOM contract. Returns true only for a complete
// pass run (which then needs the full F1 witness).
function m3Records(problems, c, r) {
  const lines = (r.lines ?? []).map(redact)
  const tags = lines.map(tagOf)
  const rest = i => (lines[i].length > tags[i].length ? lines[i].slice(tags[i].length + 1) : '')
  const formed = i => lines[i] === (rest(i) === '' ? tags[i] : tags[i] + ' ' + rest(i))
  const status = r.exec?.status
  if (tags.length === 0) {
    if (status !== 137) problems.push('M3: no records and exec status ' + show(status))
    return false
  }
  if (tags[0] !== 'HAW70CI_STAGE_A_EXIT' || formed(0) === false) {
    problems.push('M3: first record is not the Stage A exit: ' + show(tags))
    return false
  }
  if (rest(0) === '3') stageAFileProblems(problems, r.outDir ?? '/nonexistent', c.stageA)
  else if (rest(0) === '137') stageAFileProblems(problems, r.outDir ?? '/nonexistent', c.stageA, { allowEmpty: true })
  else problems.push('M3: Stage A exit ' + show(rest(0)))
  let end = tags.length
  let runnerExit = null
  if (end > 2 && tags[end - 1] === 'HAW70CI_RUNNER_EXIT') {
    // The runner starts only after the integrity check printed its record.
    runnerExit = formed(end - 1) ? rest(end - 1) : 'malformed'
    end -= 1
  }
  const fits = seq => end - 1 <= seq.length && seq.slice(0, end - 1).every(([tag, check], i) =>
    tags[i + 1] === tag && formed(i + 1) && check(rest(i + 1)).length === 0)
  const pass = runnerSpec(c)
  const seq = [pass, m3FailSequence(lines, tags)].filter(Boolean).find(fits) ?? null
  if (seq === null) {
    problems.push('M3: records are not an exact prefix of a pass or OOM failure run: ' + show(tags))
    return false
  }
  // A runner failure needs an OOM kill inside the CLI tree. The shell reports
  // each killed foreground command (Stage A in its own stderr file, the others
  // in the exec's stderr), and a killed shell ends the exec with 137 and no
  // runner exit; the CLI and schema engine, the runner's own children, are not
  // reported. If those account for every OOM kill, the failure is not
  // explained by an OOM kill of the CLI tree.
  if (seq !== pass && tags.includes('HAW70_EXECUTION')) {
    let stageErr = ''
    try { stageErr = readFileSync(join(r.outDir ?? '/nonexistent', 'stage-a.err'), 'utf8') } catch { stageErr = '' }
    const reported = (stageErr.match(/Killed\n/g) ?? []).length + ((r.exec?.stderr ?? '').match(/Killed\n/g) ?? []).length +
      (runnerExit === null && status === 137 ? 1 : 0)
    const kills = Number(r.memory?.events?.oom_kill ?? 0)
    if ((kills > reported) === false) {
      problems.push('M3: the runner failed, but all ' + kills + ' OOM kill(s) are accounted for outside the CLI tree')
    }
  }
  const complete = end - 1 === seq.length
  if (runnerExit === '0') {
    if (complete === false || status !== 0) problems.push('M3: runner exit 0 with an incomplete run or exec ' + status)
  } else if (runnerExit === '137') {
    if (status !== 137) problems.push('M3: runner killed but exec status ' + show(status))
  } else if (runnerExit === null) {
    const integrityKilled = status === 91 && end - 1 <= 1
    if ((integrityKilled || status === 137) === false) {
      problems.push('M3: script ended without a runner exit and exec status ' + show(status))
    }
  } else problems.push('M3: runner exit ' + show(runnerExit))
  return seq === pass && complete && runnerExit === '0'
}

describe('HAW-70 diagnostic V2 CI-only verification R2', { skip: SKIP }, () => {
  before(() => (state.setup = track(setup())), { timeout: SETUP_TIMEOUT_MS })

  test('P: provenance, pinned texts and release-like image facts', () => {
    assert.equal(state.texts.sql.length > 0 && state.texts.runner.length > 0, true)
    assert.equal('v' + state.facts.node_version_env, state.facts.node, 'image NODE_VERSION differs from node')
    assert.match(state.facts.engine_sha256, /^[0-9a-f]{64}$/)
    assert.equal(state.facts.base_image_digests.length, 1, 'expected exactly one node:22-slim digest in the build log')
  })

  test('G: the unchanged V2 gate refuses the fixture before any connection', { timeout: 8 * 60_000 }, tracked('G', async t => {
    const fx = n => join(state.dirs.fx, n)
    const env = { DATABASE_URL: url(), RENDER_GIT_COMMIT: BASE_COMMIT, RENDER_SERVICE_ID: SYNTHETIC_SERVICE }
    const cases = [
      { id: 'G1' },
      { id: 'G2', decoy: true },
      { id: 'G3', mounts: [{ source: fx('unreadable-file'), target: '/app/package.json' },
        { source: fx('empty-file'), target: '/app/prisma.config.js' },
        { source: fx('unreadable-dir'), target: '/usr/local/etc' },
        { source: fx('unreadable-cache'), target: ENGINE_CACHE_DIR },
        { source: fx('unreadable-meminfo'), target: '/proc/meminfo' }] },
      { id: 'G4', tmpfs: ['/app/prisma:ro,mode=0755'] },
    ]
    for (const g of cases) {
      await sub(t, g.id, async () => {
        const spec = [
          ...(g.decoy ? [['HAW70CI_DECOY_READY', exact('yes')]] : []),
          ['HAW70_CONFIGURATION', confLine(g)],
          ['HAW70_GATE_BLOCKED', exact('no database connection was made')],
          ['HAW70_DONE', exact('')],
          ['HAW70CI_DIAGNOSTIC_EXIT', exact('0')],
          ['HAW70CI_STAGE_A_EXIT', exact('3')],
          ...(g.decoy ? [['HAW70CI_DECOY_EXIT', exact('143')]] : []),
        ]
        const c = { ...g, memory: '2048m', network: state.network, readOnly: true, env, script: gScript(g.decoy === true),
          spec }
        const r = await dbCase(c)
        const problems = []
        containerProblems(problems, c, r)
        lineProblems(problems, c, r)
        // The extracted Stage A, rerun in the same container: genuine exit and the same object.
        if (r.outDir) stageAFileProblems(problems, r.outDir, g)
        serverProblems(problems, r, NO_CONNECTION)
        caseEvidence(c, r, problems)
        assert.deepEqual(problems, [], g.id + ' deviations: ' + show(problems))
      })
    }
  }))

  test('T: the integrity check refuses tampered texts', { timeout: 4 * 60_000 }, tracked('T', async t => {
    for (const id of ['T1', 'T2', 'T3']) {
      await sub(t, id, async () => {
        const c = { id, memory: '512m', network: 'none', readOnly: true, script: TAMPER[id], execStatus: 4,
          spec: [['HAW70_TEXT_SHA256', exact('mismatch')], ['HAW70CI_INTEGRITY_EXIT', exact('4')]] }
        const r = await runCaseSafely(c)
        const problems = []
        containerProblems(problems, c, r)
        lineProblems(problems, c, r)
        caseEvidence(c, r, problems)
        assert.deepEqual(problems, [], id + ' deviations: ' + show(problems))
      })
    }
  }))

  test('F: exact SQL and runner against synthetic catalog states', { timeout: 10 * 60_000 }, tracked('F', async t => {
    const cases = [
      { id: 'F1', catalog: 'f1', positive: true, observed: obs(), defaults: F1_DEFAULTS, unresolved: BASE_UNRESOLVED,
        result: 'consistent' },
      { id: 'F2', catalog: 'f2', observed: obs({ effective_role: 'unexpected', role_switched: 'yes',
        backend_age_seconds: 'hidden' }), defaults: F1_DEFAULTS,
      unresolved: [...BASE_UNRESOLVED, 'effective-role-unexpected', 'role-switched', 'backend-age-hidden'] },
      { id: 'F3', catalog: 'f3', observed: obs({ statement_timeout_ms: '90000', statement_timeout_source: 'database',
        statement_timeout_reset_ms: '90000', lock_timeout_ms: '3000', lock_timeout_source: 'global',
        lock_timeout_reset_ms: '3000' }),
      defaults: DEF(lv('none', 'none', '90s', 'none', '90000'), lv('none', 'none', 'none', '3s', '3000')),
      unresolved: BASE_UNRESOLVED, result: 'consistent' },
      { id: 'F4', catalog: 'f4', observed: obs(),
        defaults: DEF(lv('2min', '100s', '90s', '80s', '120000'), lv('none', '7s', '6s', '5s', '7000')),
        unresolved: BASE_UNRESOLVED, result: 'consistent' },
      { id: 'F5', catalog: 'f5', observed: obs({ ...ZERO, statement_timeout_ms: '90000',
        statement_timeout_source: 'user', statement_timeout_reset_ms: '90000' }),
      defaults: DEF(lv('none', 'unparsed', 'none', 'none', 'undetermined'), NONE_LV),
      unresolved: [...BASE_UNRESOLVED, 'statement_timeout-catalog-unparsed'] },
      { id: 'F6', catalog: 'f1', revoke: true, observed: obs(), defaults: DEF(UNREADABLE_LV, UNREADABLE_LV),
        unresolved: [...BASE_UNRESOLVED, 'statement_timeout-catalog-unreadable', 'lock_timeout-catalog-unreadable'] },
    ]
    for (const f of cases) {
      await sub(t, f.id, async () => {
        const c = { ...f, memory: '2048m', network: state.network, readOnly: false, env: { DATABASE_URL: url() },
          script: RUN_SCRIPT }
        await setCatalog(c.catalog)
        const problems = []
        const witness = {}
        if (c.revoke) {
          // The privilege lives in the target database's pg_class row, so it is
          // checked, changed, witnessed as the fixture login and restored there.
          witness.before = await fixtureLoginPrivilege()
          acquire('catalog privilege revoke', 'db', restoreAcl, async () => {
            const now = await aclState()
            assert.deepEqual([now.target, now.target_public, now.job, now.job_public],
              [state.acl.target, true, state.acl.job, true], 'catalog privileges differ from snapshot')
            return 'snapshot equal'
          })
        }
        let r = null
        try {
          if (c.revoke) {
            await qt('REVOKE SELECT ON TABLE pg_catalog.pg_db_role_setting FROM PUBLIC')
            witness.revoked = await fixtureLoginPrivilege()
            witness.job_database_public_select = (await q(PUBLIC_SELECT)).rows[0].v
          }
          r = await dbCase(c)
        } finally {
          if (c.revoke) {
            await restoreAcl()
            witness.restored = await fixtureLoginPrivilege()
            witness.acl_after = await aclState()
          }
        }
        containerProblems(problems, c, r)
        lineProblems(problems, c, r)
        serverProblems(problems, r, MATCH_WITNESS)
        if (c.positive && (r.sessionsDelta >= 1) === false) problems.push('positive control: no session on database postgres')
        if (c.revoke) {
          const login = (can, select) => ({ user: MATCH_LOGIN, database: 'postgres', can_select: can, select })
          diff(problems, 'fixture login before revoke', witness.before, login(true, 'allowed'))
          diff(problems, 'fixture login after revoke', witness.revoked, login(false, 'denied'))
          diff(problems, 'job database still public', witness.job_database_public_select, true)
          diff(problems, 'fixture login after restore', witness.restored, login(true, 'allowed'))
          diff(problems, 'catalog privileges after restore', witness.acl_after, state.acl)
        }
        caseEvidence(c, r, problems, c.revoke ? { privilege_witness: witness } : {})
        assert.deepEqual(problems, [], c.id + ' deviations: ' + show(problems))
      })
    }
  }))

  test('M: peak memory of the whole diagnostic process tree, read after extinction', { timeout: 12 * 60_000 },
    tracked('M', async t => {
      const f1 = { observed: obs(), defaults: F1_DEFAULTS, unresolved: BASE_UNRESOLVED, result: 'consistent' }
      const stageA = [['HAW70CI_STAGE_A_EXIT', exact('3')]]
      // Same environment as the G cases, so Stage A takes the path the gate tests proved.
      const env = { DATABASE_URL: url(), RENDER_GIT_COMMIT: BASE_COMMIT, RENDER_SERVICE_ID: SYNTHETIC_SERVICE }
      const db = { network: state.network, readOnly: false, env, positive: true }
      const cases = [
        { id: 'M0', memory: '2048m', network: 'none', readOnly: true, script: CALIBRATION_SCRIPT, unconstrained: true,
          spec: [['HAW70CI_CALIBRATION', exact('bytes=' + CALIBRATION_BYTES)]] },
        { id: 'M1', memory: '2048m', ...db, script: MEMORY_FULL, prefix: stageA, ...f1, unconstrained: true,
          stageA: { id: 'M', limitMib: 2048 } },
        { id: 'M1A', memory: '2048m', network: 'none', readOnly: true, env, script: MEMORY_STAGE_A, execStatus: 3,
          spec: stageA, unconstrained: true, stageA: { id: 'M', limitMib: 2048 } },
        { id: 'M1R', memory: '2048m', ...db, script: RUN_SCRIPT, ...f1, unconstrained: true },
        { id: 'M2', memory: '512m', ...db, script: MEMORY_FULL, prefix: stageA, ...f1,
          stageA: { id: 'M', limitMib: 512 } },
        // Low-limit probe: either the full M1 contract with no OOM event, or a
        // cgroup OOM kill whose output is an exact partial run (m3Problems).
        { id: 'M3', memory: '256m', ...db, script: MEMORY_FULL, prefix: stageA, ...f1, oomProbe: true,
          stageA: { id: 'M', limitMib: 256 } },
      ]
      await setCatalog('f1')
      for (const c of cases) {
        await sub(t, c.id, async () => {
          const r = c.network === 'none' ? await runCaseSafely(c) : await dbCase(c)
          const problems = []
          const limits = []
          containerProblems(problems, c, r)
          const m = r.memory
          const oomSeen = m !== undefined && (m.events.oom_kill !== '0' || m.events.oom !== '0' ||
            r.stateAfter?.oom_killed === true)
          if (c.oomProbe && oomSeen) m3Problems(problems, c, r)
          else {
            lineProblems(problems, c, r)
            if (c.stageA && r.outDir) stageAFileProblems(problems, r.outDir, c.stageA)
            if (c.network !== 'none') serverProblems(problems, r, MATCH_WITNESS)
            if (c.oomProbe) {
              // No OOM event: the full M1 contract, including the genuine exit
              // and an empty stderr that containerProblems leaves to this case.
              diff(problems, 'exec status', r.exec?.status, 0)
              if ((r.exec?.stderr ?? '') !== '') problems.push('exec stderr not empty')
              diff(problems, 'oom events without an OOM outcome', [m?.events.oom, m?.events.oom_kill], ['0', '0'])
            }
          }
          let usable = false
          if (m === undefined) problems.push('no memory readings')
          else {
            const limit = bytesOf(c.memory)
            if (m.files_absent.includes('memory.peak')) problems.push('memory.peak absent: the kernel lacks it')
            // At the limit the kernel may force a charge a few pages past
            // memory.max; allow one MiB only when a max event was recorded.
            const ceiling = c.oomProbe && m.events.max !== '0' ? limit + MiB : limit
            const valid = Number.isInteger(m.peak) && m.peak > 0 && m.peak <= ceiling
            if (valid === false) problems.push('memory.peak not a positive value within the limit: ' + show(m.peak))
            if (valid && m.peak > limit) limits.push('peak exceeded memory.max by ' + (m.peak - limit) + ' bytes')
            // Samples race the watermark by up to one charge batch.
            const sampleCeiling = Math.max(m.peak ?? 0, c.oomProbe ? limit : 0) + CHARGE_BATCH_BYTES
            if ((r.sampled?.count >= 1 && r.sampled.max <= sampleCeiling) === false) {
              problems.push('independent memory.current samples missing or above memory.peak plus one charge batch')
            } else if (r.sampled.max > (m.peak ?? 0)) {
              limits.push('a sample exceeded memory.peak by ' + (r.sampled.max - m.peak) + ' bytes')
            }
            if (m.files_absent.includes('memory.pressure')) limits.push('memory.pressure absent (PSI disabled)')
            else if ([m.pressure.some_total_us, m.pressure.full_total_us].every(Number.isInteger) === false) {
              problems.push('memory.pressure totals unreadable')
            } else if (m.pressure.some_total_us > 0) {
              limits.push('memory-stall-during-case: some_total_us=' + m.pressure.some_total_us)
            }
            if (m.files_absent.includes('memory.swap.peak')) limits.push('memory.swap.peak absent (kernel)')
            usable = valid
            if (c.unconstrained) {
              diff(problems, 'limit and high events (peak must be unconstrained)', [m.events.max, m.events.high],
                ['0', '0'])
              // Reclaim inside the cgroup means pages were taken back during
              // the case, so the peak would understate an unconstrained need.
              if (/^[0-9]+$/.test(m.stat.pgsteal ?? '') === false) {
                problems.push('memory.stat pgsteal unreadable')
                usable = false
              } else if (m.stat.pgsteal !== '0') {
                limits.push('reclaimed-during-case: pgsteal=' + m.stat.pgsteal)
                usable = false
              }
            }
            if (c.id === 'M0' && (m.peak >= CALIBRATION_BYTES) === false) {
              problems.push('calibration: a short-lived 96 MiB allocation was not captured by memory.peak')
            }
          }
          state.peaks[c.id] = problems.length === 0 && usable ? m.peak : null
          state.peakLimits[c.id] = problems.length > 0
            ? ['case failed (' + problems.length + ' deviation(s))', ...limits] : limits
          caseEvidence(c, r, problems, { limits, oom_outcome: c.oomProbe ? oomSeen : null })
          assert.deepEqual(problems, [], c.id + ' deviations: ' + show(problems))
        })
      }
      await sub(t, 'M-bound', () => {
        const bound = PROPOSED_BOUND_MIB * MiB
        const mib = x => (x === null || x === undefined ? null : Math.round(x / 104857.6) / 10)
        const peak = id => state.peaks[id] ?? null
        const coldUpper = peak('M1') === null ? null : peak('M1') + state.facts.footprint_bytes
        const phases = ['M1', 'M1A', 'M1R']
        evidence('M-bound', { proposed_bound_mib: PROPOSED_BOUND_MIB, v2_headroom_mib: MIN_HEADROOM_MIB,
          peaks_mib: Object.fromEntries(['M0', ...phases, 'M2', 'M3'].map(id => [id, mib(peak(id))])),
          peak_limits: state.peakLimits, m2_completed_in_512_mib: peak('M2') !== null,
          file_footprint_mib: mib(state.facts.footprint_bytes), cold_upper_bound_mib: mib(coldUpper),
          cold_upper_within_256: coldUpper !== null && coldUpper <= bound,
          cold_upper_within_512: coldUpper !== null && coldUpper <= MIN_HEADROOM_MIB * MiB })
        const problems = []
        for (const id of phases) {
          if (peak(id) === null) problems.push(id + ' peak unusable ' + show(state.peakLimits[id] ?? ['case failed']))
          else if (peak(id) > bound) problems.push(id + ' peak ' + mib(peak(id)) + ' MiB is above the bound')
        }
        if (peak('M2') === null) problems.push('M2 did not complete cleanly within 512 MiB')
        assert.deepEqual(problems, [], 'proposed ' + PROPOSED_BOUND_MIB + ' MiB bound: ' + show(problems))
      })
    }))

  test('E: connection failures and identity mismatches, each with an independent witness', { timeout: 8 * 60_000 },
    tracked('E', async t => {
      const failed = codes => ({ execution: { record_markers: '0' }, reasons: ['record-missing'], missing: codes })
      const cases = [
        { id: 'E1', target: url({ password: WRONG_PASSWORD }),
          ...failed({ prisma_error_codes: 'P1000', db_error: 'no', categories: 'none' }),
          witness: { connections: 'some', outcomes: ['unauthorized|password-failed:' + MATCH_LOGIN] } },
        { id: 'E2', target: url({ port: 5433 }), script: PROBE_SCRIPT,
          prefix: [['HAW70CI_PROBE', exact('ECONNREFUSED')]],
          ...failed({ prisma_error_codes: 'P1001', db_error: 'no', categories: 'none' }), witness: NO_CONNECTION },
        { id: 'E3', target: url({ db: MISSING_DB }),
          ...failed({ prisma_error_codes: 'P1003', db_error: 'no', categories: 'object-missing' }),
          witness: { connections: 'some', anyOf: [[MATCH_LOGIN + '@' + MISSING_DB + '|database-missing:' + MISSING_DB],
            ['unauthorized|database-missing:' + MISSING_DB]] } },
        { id: 'E4', target: url({ user: NEGATIVE_LOGIN }),
          observed: obs({ ...ZERO, login_role: 'unexpected', effective_role: 'unexpected' }),
          defaults: DEF(NONE_LV, NONE_LV),
          unresolved: [...BASE_UNRESOLVED, 'login-role-unexpected', 'effective-role-unexpected'],
          witness: { connections: 'some', outcomes: [NEGATIVE_LOGIN + '@postgres|no-fatal'] } },
        { id: 'E5', target: url({ db: 'hawkview_ci' }), observed: obs({ ...ZERO, database: 'unexpected' }),
          defaults: DEF(NONE_LV, NONE_LV), unresolved: [...BASE_UNRESOLVED, 'database-unexpected'],
          witness: { connections: 'some', outcomes: [MATCH_LOGIN + '@hawkview_ci|no-fatal'] } },
      ]
      await setCatalog('empty')
      for (const e of cases) {
        await sub(t, e.id, async () => {
          const c = { ...e, memory: '2048m', network: state.network, readOnly: false, env: { DATABASE_URL: e.target },
            script: e.script ?? RUN_SCRIPT }
          const r = await dbCase(c)
          const problems = []
          containerProblems(problems, c, r)
          lineProblems(problems, c, r)
          serverProblems(problems, r, c.witness)
          caseEvidence(c, r, problems)
          assert.deepEqual(problems, [], c.id + ' deviations: ' + show(problems))
        })
      }
    }))

  test('S: runner status, record boundaries and process-tree cleanup with a stub CLI', { timeout: 12 * 60_000 },
    tracked('S', async t => {
      const sqlIn = state.texts.sql + '\n'
      const sig = s => ({ status: 'signalled', exit_code: 'none', signal: s, record_markers: '0', output_bytes: '0' })
      const bytes = s => ({ output_bytes: byteLength(s) })
      const capBefore = 'x'.repeat(70000) + '\n' + RECORD + '\n'
      const capAfter = RECORD + '\n' + 'x'.repeat(70000) + '\n'
      const cases = [
        { id: 'S1', stub: 'valid', execution: bytes(ERR_RECORD), observed: obs({ backend_age_seconds: '3' }),
          defaults: F1_DEFAULTS, unresolved: BASE_UNRESOLVED, result: 'consistent' },
        { id: 'S2', stub: 'exit-zero', execution: { exit_code: '0', ...bytes(ERR_RECORD) }, reasons: ['exit-zero'] },
        { id: 'S3', stub: 'exit-two', execution: { exit_code: '2', ...bytes(ERR_RECORD) }, reasons: ['exit-unexpected'] },
        { id: 'S4', stub: 'two-valid', execution: { ...bytes(RECORD + '\n' + RECORD + '\n'), record_markers: '2' },
          reasons: ['record-not-unique'] },
        { id: 'S5', stub: 'valid-plus-malformed', execution: { ...bytes(RECORD + '\n' + MALFORMED + '\n'),
          record_markers: '2' }, reasons: ['record-not-unique'] },
        { id: 'S6', stub: 'field-count', execution: bytes(RECORD.replace('|database=expected', '') + '\n'),
          reasons: ['record-malformed-at-field-count'] },
        { id: 'S7', stub: 'bad-value', execution: bytes(RECORD.replace('login_role=expected', 'login_role=maybe') + '\n'),
          reasons: ['record-malformed-at-login_role'] },
        { id: 'S8', stub: 'no-terminator', execution: bytes('HAW70_SESSION|v=2|login_role=expected\n'),
          reasons: ['record-malformed-at-terminator'] },
        { id: 'S9', stub: 'cap-before', execution: { ...bytes(capBefore), output_capped: 'yes', record_markers: '0' },
          reasons: ['output-capped', 'record-missing'] },
        // The runner drops every chunk from the first one that would pass the
        // cap, and read sizes are not fixed. A chunk boundary may fall after the
        // record, inside its body, or inside its marker. Each outcome is exact,
        // and each is inconclusive.
        { id: 'S10', stub: 'cap-after', variants: [
          { execution: { ...bytes(capAfter), output_capped: 'yes', record_markers: '1' }, reasons: ['output-capped'] },
          { execution: { ...bytes(capAfter), output_capped: 'yes', record_markers: '1' },
            reasons: ['output-capped', 'record-malformed-at-terminator'] },
          { execution: { ...bytes(capAfter), output_capped: 'yes', record_markers: '0' },
            reasons: ['output-capped', 'record-missing'] }] },
        { id: 'S11', stub: 'echo-only', execution: bytes(sqlIn),
          reasons: ['output-echoes-script', 'record-malformed-at-terminator'] },
        { id: 'S12', stub: 'echo-plus-valid', execution: { ...bytes(sqlIn + RECORD + '\n'), record_markers: '2' },
          reasons: ['output-echoes-script', 'record-not-unique'] },
        { id: 'S13', stub: 'silent', execution: { record_markers: '0', output_bytes: '0' }, reasons: ['record-missing'],
          missing: MISSING_NONE },
        { id: 'S14', stub: 'scrub', execution: { record_markers: '0', ...bytes(SCRUB_TEXT) }, reasons: ['record-missing'],
          missing: { prisma_error_codes: 'P1001,P1000', db_error: 'yes', categories: 'permission-denied,syntax-error' } },
        { id: 'S15', stub: 'term', long: true, execution: { ...sig('SIGTERM'), timed_out: 'yes' },
          reasons: ['execution-signalled', 'execution-timed-out', 'record-missing'], missing: MISSING_NONE },
        { id: 'S16', stub: 'ignore-term', long: true, execution: { ...sig('SIGKILL'), timed_out: 'yes' },
          reasons: ['execution-signalled', 'execution-timed-out', 'record-missing'], missing: MISSING_NONE },
        { id: 'S17', stub: 'self-signal', execution: sig('SIGUSR2'), reasons: ['execution-signalled', 'record-missing'],
          missing: MISSING_NONE },
        { id: 'S18', stub: 'grandchild-group', long: true, execution: { timed_out: 'yes', ...bytes(RECORD + '\n') },
          reasons: ['execution-timed-out'] },
        // Correct behaviour: the runner ends every descendant, including one in a
        // new session, so the outcome equals S18's and the tree is extinct.
        { id: 'S19', stub: 'grandchild-detached', long: true, blocker: 'D4',
          execution: { timed_out: 'yes', ...bytes(RECORD + '\n') }, reasons: ['execution-timed-out'] },
        { id: 'S20', stub: 'interrupted', script: INTERRUPT_SCRIPT, afterText: [['HAW70CI_READY', exact('yes')]],
          execution: { status: 'interrupted', exit_code: 'none', output_complete: 'no', record_markers: '0',
            output_bytes: '0' }, reasons: ['execution-interrupted', 'output-incomplete', 'record-missing'],
          missing: MISSING_NONE },
        { id: 'S21', stub: 'not-started', script: NOT_STARTED_SCRIPT, noStub: true, execution: { status: 'not-started',
          exit_code: 'none', output_complete: 'no', record_markers: '0', output_bytes: '0' },
        reasons: ['execution-not-started', 'output-incomplete', 'record-missing'], missing: MISSING_NONE },
        { id: 'S22', stub: 'end-extra', blocker: 'D1', execution: bytes('Error: ERROR: ' + RECORD + 'extra\n'),
          reasons: ['record-malformed-at-terminator'] },
        { id: 'S23', stub: 'split-stream', blocker: 'D3', execution: bytes(ERR_RECORD),
          reasons: ['record-malformed-at-terminator'], extra: { ordering: 'confirmed' } },
        // Correct behaviour: the valid record is accepted as in S1 and the
        // survivor that closed its pipes is still ended before the runner exits.
        { id: 'S24', stub: 'closed-pipe-survivor', blocker: 'D2', execution: bytes(RECORD + '\n'),
          observed: obs({ backend_age_seconds: '3' }), defaults: F1_DEFAULTS, unresolved: BASE_UNRESOLVED,
          result: 'consistent', extra: { survivor_ready: true } },
        { id: 'S25', stub: 'term-survivor', long: true, blocker: 'D2', execution: { ...sig('SIGTERM'), timed_out: 'yes' },
          reasons: ['execution-signalled', 'execution-timed-out', 'record-missing'], missing: MISSING_NONE,
          extra: { survivor_ready: true } },
      ]
      const stubWant = { argv: [CLI_PATH, 'db', 'execute', '--stdin'], exec_path: '/usr/local/bin/node', cwd: '/app',
        stdin_sha256: sha256(sqlIn), haw70_sql_present: false, checkpoint_disable: '1', jiti_fs_cache: 'false',
        database_url_sha256: sha256(STUB_URL), pgrp_is_pid: true, session_is_pid: true }
      const full = cases.map(s => ({ ...s, memory: '512m', network: 'none', readOnly: true,
        mounts: [{ source: join(state.dirs.in, 'stub-cli.cjs'), target: CLI_PATH }],
        env: { DATABASE_URL: STUB_URL, HAW70_CI_STUB_CASE: s.stub }, script: s.script ?? RUN_SCRIPT, timeoutMs: 240_000 }))
      // Bounded concurrency; the four-to-five long timeout cases start first.
      const order = [...full].sort((a, b) => Number(b.long === true) - Number(a.long === true))
      const results = new Map()
      await pool(order, S_CONCURRENCY, async c => {
        results.set(c.id, stopped(t) ? { id: c.id, error: 'parent test cancelled; case not started' }
          : await runCaseSafely(c))
      })
      for (const c of full) {
        if (stopped(t)) {
          // Cases that ran keep their evidence even when S was cancelled.
          const r = results.get(c.id) ?? { id: c.id, error: 'case not started' }
          caseEvidence(c, r, ['not asserted: parent test cancelled or cleanup begun',
            ...(r.error ? ['harness: ' + r.error] : [])])
          continue
        }
        await sub(t, c.id + (c.blocker ? ' (V2 blocker ' + c.blocker + ')' : ''), () => {
          const r = results.get(c.id) ?? { id: c.id, error: 'no result' }
          const problems = []
          containerProblems(problems, c, r)
          lineProblems(problems, c, r)
          const read = n => {
            try { return JSON.parse(readFileSync(join(r.outDir ?? '/nonexistent', n), 'utf8')) } catch { return null }
          }
          if (c.noStub) diff(problems, 'stub invoked', existsSync(join(r.outDir ?? '/nonexistent', 'stub.json')), false)
          else diff(problems, 'stub report', read('stub.json'), stubWant)
          if (c.extra) diff(problems, 'stub case report', read('stub-extra.json'), c.extra)
          caseEvidence(c, r, problems)
          assert.deepEqual(problems, [], c.id + ' deviations: ' + show(problems))
        })
      }
    }))

  after(async () => {
    const report = []
    const failures = []
    const step = async (name, fn) => {
      try { report.push([name, (await fn()) ?? 'ok']) } catch (error) {
        report.push([name, 'failed'])
        failures.push(name + ': ' + msg(error))
      }
    }
    // A timed-out hook or test keeps running in the background. Stop new
    // work, kill this run's child processes, and wait for in-flight work to
    // settle before undoing anything it may still be creating.
    state.aborted = true
    controller.abort()
    const pending = [...inflight]
    await step('settle ' + pending.length + ' in-flight task(s)', async () => {
      await bounded(Promise.allSettled(pending), SETTLE_MS, 'in-flight work')
      return 'settled'
    })
    state.cleaning = true
    for (const entry of [...ledger].reverse()) {
      await step('undo ' + entry.name, entry.undo)
      if (entry.verify) await step('verify ' + entry.name, entry.verify)
    }
    // Probes after a rejection need the authority the rejection withheld:
    // listings only after a successful preflight, a connection only to the
    // confirmed service.
    if (state.confirmed.preflight && ledger.some(e => e.kind === 'docker')) {
      await step('verify no residual containers, networks or images', async () => {
        const label = 'label=' + LABEL_KEY + '=' + state.owner
        const c = await docker(['ps', '-a', '--filter', label, '--format', '{{.Names}}'], { timeoutMs: 30_000 })
        const n = await docker(['network', 'ls', '--filter', label, '--format', '{{.Name}}'], { timeoutMs: 30_000 })
        const i = await docker(['images', '--filter', label, '--format', '{{.ID}}'], { timeoutMs: 30_000 })
        const p = await docker(['ps', '--no-trunc', '--format', '{{.ID}}'], { timeoutMs: 30_000 })
        for (const r of [c, n, i, p]) assert.equal(r.status, 0, 'docker listing failed')
        assert.deepEqual([c.stdout, n.stdout, i.stdout], ['', '', ''], 'labelled residue remains')
        assert.deepEqual(p.stdout.split('\n').filter(Boolean), state.runningBefore, 'running containers differ')
        return 'none'
      })
    }
    if (state.confirmed.mapping && ledger.some(e => e.kind === 'db')) {
      await step('verify service healthy', () => withClient({ connectionString: JOB_DATABASE_URL,
        application_name: 'haw70ci-final-' + state.nonce }, 'final', async c => {
        const w = (await c.query('SELECT current_user AS u, current_database() AS d, host(inet_server_addr()) AS a, ' +
          'inet_server_port() AS p, 1 AS one')).rows[0]
        assert.deepEqual([w.u, w.d, w.a, w.p, w.one], ['hawkview_ci', 'hawkview_ci', state.serviceIp, 5432, 1],
          'final connection is not the confirmed job service')
        return 'healthy'
      }))
    }
    evidence('cleanup', { acquired: ledger.length, report, failures, elapsed_ms: state.elapsed,
      total_ms: Date.now() - MODULE_START, authority: { endpoint: state.endpointLocal ? 'local socket' : 'unconfirmed',
        preflight: state.confirmed.preflight, mapping: state.confirmed.mapping } })
    assert.deepEqual(failures, [], 'HAW70CI cleanup failures: ' + show(failures))
  }, { timeout: 6 * 60_000 })
})
