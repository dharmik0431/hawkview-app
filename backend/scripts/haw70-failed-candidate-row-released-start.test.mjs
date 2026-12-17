/**
 * HAW-70 SECTION 6, ONE OBSERVATION, VERIFICATION ONLY. Revision 2.
 *
 * Question: when a REAL candidate migration has failed and left its row in
 * `_prisma_migrations`, does the RELEASED 8acedbf startup migration still run,
 * given that the released source does not contain the failed directory?
 *
 * The released start is `npm run db:migrate:deploy && exec node dist/main.js`
 * (8acedbf backend/Dockerfile CMD; backend/package.json maps the script to
 * `prisma migrate deploy`). If that step refuses, the released API never
 * starts, so a revert to 8acedbf is blocked. This file measures that step once,
 * on a scratch database, and records which of two outcomes occurred:
 *
 *   REFUSED_P3009_NAMED  the released deploy refuses with P3009 naming exactly
 *                        the failed candidate migration. Disposition: rollout
 *                        blocker. NEVER evidence of a safe revert.
 *   STARTED_NO_PENDING   the released deploy exits 0 with no pending
 *                        migrations and changes nothing. Disposition: the
 *                        migrate step is not blocked by the row. Still NOT a
 *                        safe-revert proof (application compatibility with the
 *                        candidate schema, the candidate's own restart and
 *                        every other failure shape are untested here).
 *
 * A GREEN RESULT IS NOT A RELEASE PROOF. This test passes only when it reached
 * one of the two classifications above with every precondition, observation,
 * cleanup and untouched-state check satisfied. Which one it reached is in the
 * evidence line (`releaseProof` is always false). Anything else -- an unrelated
 * failure, a timeout, a changed ledger or schema, a failed induction, an
 * uncertain cleanup, an unexpected client error -- fails this test. No retry,
 * ledger edit, `migrate resolve`, recovery or second experiment happens on any
 * path.
 *
 * WHERE IT MAY RUN. Only in the registered disposable GitHub service of the
 * `Required quality gates` workflow, job `backend-quality`, step `Backend
 * standalone script tests` (`node --test scripts/*.test.mjs`), on an explicit
 * `workflow_dispatch` with `migration_profile=fresh`, at an inactive
 * never-merge child commit whose only parent is the frozen candidate c65467f
 * and whose only change is the addition of this one file. Every one of those
 * conditions, the source identities, the pinned toolchain and the exact
 * registered connection string are checked BEFORE any module beyond node
 * builtins is imported and before any connection is opened. Any mismatch
 * fails the test without connecting.
 *
 * RESOURCE POLICY. One rule for acquisition, use, exceptions and teardown:
 *   OWNED ONLY ON A POSITIVE RECEIPT. The stage directory once mkdtemp returns
 *   it; a database client once this file has constructed it with a socket
 *   this file created (so the socket can always be destroyed locally); a
 *   deploy once spawned with a pid AND /proc shows it, read right after spawn,
 *   as this process's child leading its own new session and process group;
 *   the observer loop once started; the blocker transaction once BEGIN is
 *   sent; the scratch database only once CREATE DATABASE has returned success
 *   AND its name, owner and OID have been read back.
 *   RELEASED BY THE LEAST FORCEFUL BOUNDED ACTION. The observer loop is stopped
 *   and joined before its client is touched. The blocker's ROLLBACK is tried
 *   once and its connection is closed whether or not that worked. A deploy's
 *   process group is signalled (SIGKILL, on its window running out) only with
 *   its group receipt and only while its leader is unreaped -- the leader's
 *   pid, and with it the group id, cannot be reused before Node reaps it, and
 *   reaping cannot interleave with the synchronous check-and-send -- and never
 *   after. Group emptiness is then read from /proc, nothing signalled. The
 *   scratch database is dropped with an ordinary DROP DATABASE (never WITH
 *   (FORCE)), only after the same name, owner and OID are read again and no
 *   client session is connected to it. No database session is ever
 *   terminated or cancelled by this file, and no process outside the owned
 *   groups is ever signalled.
 *   UNCERTAIN MEANS LEFT ALONE. Any resource whose release cannot be confirmed
 *   is recorded, the run is INVALID, and the resource is left for GitHub's
 *   automatic job and service-container teardown. Absence and untouched-state
 *   checks run on every path that can run them.
 *
 * DEADLINE POLICY. See DEADLINES below: one work deadline after which nothing
 * starts or is acquired, and one hard deadline that no teardown wait passes.
 *
 * WHAT IT TOUCHES. One uniquely named scratch database created from template0
 * on the registered service by the registered role. The job database is only
 * read (catalog and ledger digests before and after, which must be equal); no
 * role, setting or job-database object is written. All Prisma runs are the
 * repository's pinned CLI with the closed environment of the reviewed
 * released-deploy runner, against the scratch database only.
 *
 * HOW THE FAILURE IS INDUCED. Real contention: a blocker session holds ACCESS
 * SHARE on `tenant_health_snapshots` in an open transaction. The candidate
 * deploy's first pending migration (20261109150000) runs, inside its own
 * BEGIN, `SET LOCAL lock_timeout = '5s'` and an ALTER TABLE that needs ACCESS
 * EXCLUSIVE on that table, so it waits and then fails on its own lock timeout.
 * An observer session watches the actual migration session: it must hold
 * Prisma's advisory lock (key 72707369) and wait for ACCESS EXCLUSIVE on the
 * table, blocked by the blocker alone.
 *
 * DIRECT VERSUS INFERRED LOCK FAILURE. The candidate migration wraps itself in
 * BEGIN ... COMMIT. When a statement fails inside an explicit transaction
 * block sent as one simple query, PostgreSQL leaves the session in an aborted
 * block, and the Prisma 7.9.1 engine (static read of its strings) issues no
 * ROLLBACK before writing the failure log on that same session. So Prisma may
 * report SQLSTATE 25P02 ("current transaction is aborted") rather than 55P03,
 * and leave `logs` NULL. The evidence keeps the two apart:
 *   DIRECT_SQLSTATE_55P03                     Prisma reported P3018 with 55P03
 *                                             and the row's logs carry 55P03.
 *   INFERRED_FROM_25P02_WITH_WAIT_AND_TIMING  Prisma reported 25P02, logs are
 *                                             NULL; the lock timeout is
 *                                             inferred from the corroboration.
 * Both require the same corroboration: the wait observed on the migration
 * session, ended with the lock never granted and the blocker unchanged,
 * lasting about the 5 s lock timeout and ending before the 15 s statement
 * timeout could fire, with the process not killed.
 *
 * EVIDENCE. One diagnostic line, `HAW70_FAILROW_EVIDENCE {json}`: classes,
 * booleans, counts, durations, commit/tree ids and content digests. No URL,
 * host, database name, credential, raw Prisma output, raw database error or
 * log text.
 */

import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync,
  writeFileSync,
} from 'node:fs';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------------------
// PINS. Every value below was read statically from the Git object store and
// the installed toolchain when this file was authored.
// ---------------------------------------------------------------------------

const RELEASED_COMMIT = '8acedbf42fffa9e9933d454280a7567589c33507';
const RELEASED_TREE = '1ce4b2af83e1456e8af9c192f583e43e64124fc5';
const CANDIDATE_COMMIT = 'c65467ffdba3273f3dfc7d25a64961edbad64c7d';
const CANDIDATE_TREE = 'a8a3c46de245cf6b106bb855661567798302ba40';
const THIS_PATH = 'backend/scripts/haw70-failed-candidate-row-released-start.test.mjs';
const REPOSITORY = 'dharmik0431/hawkview-app';

/** The exact registered fixture, by string equality (see haw70-mixed-version-target.mjs). */
const REGISTERED_CONNECTION = 'postgresql://hawkview_ci:hawkview_ci@127.0.0.1:5432/hawkview_ci';
const REGISTERED_DATABASE = 'hawkview_ci';
const REGISTERED_ROLE = 'hawkview_ci';

const MIGRATIONS_PREFIX = 'backend/prisma/migrations/';
const RELEASED_MIGRATIONS = Object.freeze({
  count: 81, treeDigest: 'e25008b3d63121c6f2b81cf74d12d407828ead738a30312ab0875eada626193a' });
const CANDIDATE_MIGRATIONS = Object.freeze({
  count: 101, treeDigest: '5341259dacfd018a65a2d0337450a9fe3db1e0792360d122d60fd933ad1d6226' });
const CANDIDATE_ONLY = Object.freeze([
  '20261109150000_tenant_health_source_authority_foundation',
  '20261109150100_tenant_health_exact_source_index',
  '20261109150200_tenant_health_attach_source_key',
  '20261109150300_tenant_health_source_authority_table',
  '20261109150400_tenant_health_source_authority_backfill',
  '20261109150500_tenant_health_snapshot_constraint_validation',
  '20261113021500_tenant_health_tenant_deletion_tombstone',
  '20261113031300_tenant_health_audit_source_revision',
  '20261113144000_tenant_health_authority_on_tenant_insert',
  '20261113170000_tenant_health_reconciliation_marker',
  '20261114191500_tenant_health_sync_state_source_revision',
  '20261114233000_tenant_health_writer_row_security_guard',
  '20261115003500_tenant_health_truncate_refusal',
  '20261116024500_tenant_health_input_snapshot_source_revision',
  '20261130190000_tenant_health_source_invalidation_log',
  '20261130190100_tenant_health_lifecycle_discards_pending',
  '20261130190200_tenant_health_remaining_input_writers',
  '20261130190300_tenant_health_fold_coherence_and_retrofit',
  '20261130190400_tenant_health_fold_headroom_reserve',
  '20261203120000_tenant_health_fold_headroom_floor',
]);
const FAILED_NAME = CANDIDATE_ONLY[0];
const FAILED_BLOB = 'cf4689d113cb270fbc72eae0540447cc40226722';
const FAILED_SHA256 = 'ce0df409a71bcaae640557748e4b023fce897b12ed3859472bb6693b14dc06c7';
/** The statement-level bounds the failed migration sets for itself, in ms. */
const FAILED_LOCK_TIMEOUT_MS = 5_000;
const FAILED_STATEMENT_TIMEOUT_MS = 15_000;

/** Blob ids at each commit. Equal ids mean byte-identical files. */
const PINNED_BLOBS = Object.freeze({
  [RELEASED_COMMIT]: Object.freeze({
    'backend/Dockerfile': '333dafbc3d170ddee3f2a045b27a33dfca9d9064',
    'backend/package.json': 'a9d80b39c81e75426789776bcbbdcf2ab89b3197',
    'backend/package-lock.json': 'c7e2a4a8fbecc9c12c25a99c620419aaf611a4e6',
    'backend/prisma.config.ts': '2774414ac9d3be2a65364e47c998d92646d87a57',
    'backend/prisma/schema.prisma': '57bb7e84f50b90bc7d8b93f76bc81d2c728f5518',
    'backend/tsconfig.json': 'fd2edd6b326f21d2fcdbf9e6c45e3141caf0b06b',
    'backend/prisma/migrations/migration_lock.toml': '044d57cdb0d5b5bff3475112359a4ee70439bf78',
  }),
  [CANDIDATE_COMMIT]: Object.freeze({
    'backend/Dockerfile': 'b9ff3b0ebe38db99a48de8d74f3cce5f622392d3',
    'backend/package.json': 'a9d80b39c81e75426789776bcbbdcf2ab89b3197',
    'backend/package-lock.json': 'c7e2a4a8fbecc9c12c25a99c620419aaf611a4e6',
    'backend/prisma.config.ts': '2774414ac9d3be2a65364e47c998d92646d87a57',
    'backend/prisma/schema.prisma': '7903695cfba7066f2fc0e05456b45c80aeeac754',
    'backend/tsconfig.json': 'fd2edd6b326f21d2fcdbf9e6c45e3141caf0b06b',
    'backend/prisma/migrations/migration_lock.toml': '044d57cdb0d5b5bff3475112359a4ee70439bf78',
    'backend/scripts/haw70-released-migrations.mjs': 'b818ef40b3f31ec45126733cac4414cd010b365f',
    'backend/scripts/haw70-mixed-version-target.mjs': '73d167ed30d7d04943386e45464626be894c06fe',
  }),
});
const RELEASED_START_COMMAND =
  'CMD ["sh", "-c", "node scripts/prepare-geolite.mjs && npm run db:migrate:deploy && exec node dist/main.js"]';

/** Reused, already-reviewed staging functions, imported only after their bytes are verified. */
const REUSED_MODULES = Object.freeze([
  'backend/scripts/haw70-released-migrations.mjs',
  'backend/scripts/haw70-mixed-version-target.mjs',
]);

const PRISMA_VERSION = '7.9.1';
const PRISMA_ENGINES_VERSION = '7.9.0-1.e922089b7d7502aff4249d5da3420f6fa55fc6ad';
const PRISMA_INDEX_SHA256 = '763611d694b08952ced7c5abb3b9d61906fed0a8997d9214ac918a43928e0fc8';
const PRISMA_CLI_SHA256 = '5fc5393f390df177658f0a074e7e111a457fabc2109bb4f88ef05a386d1675cf';
const PG_VERSION = '8.22.0';

/** Prisma's migration advisory lock: `SELECT pg_advisory_lock(72707369)` (engine binary). */
const PRISMA_ADVISORY_KEY = 72707369;
const SNAPSHOTS_TABLE = 'public.tenant_health_snapshots';

// ---------------------------------------------------------------------------
// DEADLINES. One policy for acquisition, use, exceptions and teardown.
//
//   T0             the test function starts.
//   WORK_DEADLINE  T0 + WORK_BUDGET_MS. No step starts and nothing is
//                  acquired after it; no Git call or deploy window extends
//                  past it.
//   HARD_DEADLINE  T0 + HARD_BUDGET_MS. No teardown wait extends past it.
//                  What teardown cannot confirm by then is recorded as
//                  uncertain (the run is INVALID) and left to GitHub's job and
//                  service teardown; only local, instantaneous actions on this
//                  file's own resources (destroying its sockets and pipes)
//                  still happen.
//
// Every await is bounded: Git calls and deploy windows by WORK_DEADLINE;
// statements server-side by statement_timeout and client-side by a longer
// query_timeout (so the server cancels first and the session stays usable);
// connects by connectionTimeoutMillis; each deploy by an absolute settle
// bound (window + KILL_GRACE_MS + STREAM_DRAIN_MS); the observer loop by the
// candidate deploy's settle bound; teardown waits by TEARDOWN_CAP_MS and
// HARD_DEADLINE.
//
// A step that starts just before WORK_DEADLINE can run past it by at most the
// sum of its own bounds. The longest is the candidate step, about 91 s when
// every bound is hit (first-poll delay 0.2, kill grace and drain 10, group 5.2,
// watcher join 15, blocker check 7, quiet 29.1, ledger and schema 24); the
// admin step is 85 s (connect 10, five statements at 15). The teardown caps
// sum to 151 s (watcher 15, processes 20, blocker rollback 8, three client
// closes 15, scratch re-read 16, drop 16, absence 16, untouched 45). The 260 s
// between the deadlines covers 91 + 151. TEST_TIMEOUT_MS is only a backstop
// above HARD_DEADLINE. The job's own timeout is 25 minutes.
// ---------------------------------------------------------------------------

const TEST_TIMEOUT_MS = 500_000;
const HARD_BUDGET_MS = 440_000;
const WORK_BUDGET_MS = 180_000;
const DEPLOY_CAP_MS = Object.freeze({ baseline: 120_000, noop: 60_000, candidate: 45_000, releasedStart: 60_000 });
const MINIMUM_DEPLOY_WINDOW_MS = 20_000;
/** After an owned SIGKILL: how long the leader's exit may take. */
const KILL_GRACE_MS = 5_000;
/** After the leader's exit: how long the pipes may take to close before this file destroys its ends. */
const STREAM_DRAIN_MS = 5_000;
/** After the leader is reaped: how long the group may take to empty (read from /proc). */
const GROUP_EXIT_WAIT_MS = 5_000;
const BACKEND_EXIT_WAIT_MS = 5_000;
const POLL_INTERVAL_MS = 100;
/** Lower bound on the observed wait span; the lock timeout is 5 s and polling loses at most a few hundred ms. */
const MINIMUM_OBSERVED_WAIT_MS = 3_000;
const GIT_TIMEOUT_MS = 60_000;
const MINIMUM_GIT_WINDOW_MS = 1_000;
/** Per client: statement_timeout (server) below query_timeout (client). */
const ADMIN_OPTIONS = Object.freeze({ connectionTimeoutMillis: 10_000, statement_timeout: 12_000, query_timeout: 15_000 });
const OBSERVER_OPTIONS = Object.freeze({ connectionTimeoutMillis: 10_000, statement_timeout: 10_000, query_timeout: 12_000 });
/** The blocker's idle-in-transaction limit outlasts any candidate window, so the server cannot end it mid-run. */
const BLOCKER_OPTIONS = Object.freeze({ connectionTimeoutMillis: 10_000, statement_timeout: 5_000, query_timeout: 7_000,
  idle_in_transaction_session_timeout: 120_000 });
/** Each at least the client bound of what it waits for, so a cap never cuts a wait the server would still end. */
const TEARDOWN_CAP_MS = Object.freeze({ watcherJoin: 15_000, processes: 20_000, blockerRollback: 8_000,
  clientClose: 5_000, scratchRead: 16_000, scratchDrop: 16_000, untouched: 45_000 });

const DEPLOY_RAW_LIMIT = 1024 * 1024;
const URL_PATTERN = /[a-z][a-z0-9+.-]*:\/\/[^\s'"]+/gi;

// ---------------------------------------------------------------------------
// PATHS
// ---------------------------------------------------------------------------

const THIS_FILE = fileURLToPath(import.meta.url);
const REPO_ROOT = resolve(dirname(THIS_FILE), '..', '..');
const BACKEND_ROOT = join(REPO_ROOT, 'backend');
const BACKEND_MODULES = join(BACKEND_ROOT, 'node_modules');
const CLI_ENTRY = join(BACKEND_MODULES, 'prisma', 'build', 'index.js');

// ---------------------------------------------------------------------------
// SMALL HELPERS. Refusals carry a fixed label only -- never a value.
// ---------------------------------------------------------------------------

class Refusal extends Error {
  constructor(label) {
    super(label);
    this.name = 'Haw70FailrowRefusal';
  }
}
const refuse = (label) => { throw new Refusal(label); };
const requireThat = (condition, label) => { if (!condition) refuse(label); };

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const gitBlobId = (bytes) => createHash('sha1')
  .update(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes])).digest('hex');
const sleep = (ms) => new Promise((done) => { setTimeout(done, ms); });
const byPath = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** A code for evidence, never a message: SQLSTATE or a Node system code. */
function errorCode(error) {
  const code = error && typeof error === 'object' ? error.code : undefined;
  if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return `sqlstate_${code}`;
  if (typeof code === 'string' && /^E[A-Z0-9_]{2,30}$/.test(code)) return `node_${code}`;
  return 'uncoded';
}

/**
 * Run `start()` for at most `ms`. Settles with `{ ok, value }`,
 * `{ ok: false, error }`, `{ ok: false, timedOut: true }` or, when no time is
 * left, `{ ok: false, skipped: true }` without starting anything. Never
 * rejects and never waits past `ms`.
 */
async function within(start, ms) {
  if (!(ms > 0)) return { ok: false, skipped: true };
  let timer = null;
  const timeout = new Promise((done) => { timer = setTimeout(() => done({ ok: false, timedOut: true }), ms); });
  const work = Promise.resolve().then(start).then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }));
  const result = await Promise.race([work, timeout]);
  clearTimeout(timer);
  return result;
}
const outcomeLabel = (result) => (result.ok ? 'ok' : result.skipped ? 'skipped_deadline'
  : result.timedOut ? 'timeout' : `failed_${errorCode(result.error)}`);

/** Git is used only before WORK_DEADLINE, each call bounded by what is left of it. */
const GIT_CLOCK = { workDeadline: 0 };
function gitTimeout() {
  const ms = Math.min(GIT_TIMEOUT_MS, GIT_CLOCK.workDeadline - Date.now());
  requireThat(ms >= MINIMUM_GIT_WINDOW_MS, 'HAW70_FAILROW_BUDGET_GIT');
  return ms;
}
function git(args, { encoding = 'utf8' } = {}) {
  const result = spawnSync('/usr/bin/git', ['-C', REPO_ROOT, ...args],
    { encoding, timeout: gitTimeout(), maxBuffer: 16 * 1024 * 1024 });
  if (result.error || result.status !== 0) refuse(`HAW70_FAILROW_GIT_${String(args[0]).toUpperCase()}`);
  return result.stdout;
}
/** The reused staging module's Git reader, under the same bound. It may run /usr/bin/git and nothing else. */
function boundedGitSpawnSync(command, args, options) {
  requireThat(command === '/usr/bin/git', 'HAW70_FAILROW_STAGE_SPAWN');
  return spawnSync(command, args, { ...options, timeout: gitTimeout() });
}
const gitLine = (args) => git(args).trim();
const blobBytes = (id) => Buffer.from(git(['cat-file', 'blob', id], { encoding: 'buffer' }));
const blobAt = (commit, path) => gitLine(['rev-parse', '--verify', `${commit}:${path}`]);

function lsTree(commit, paths) {
  return git(['ls-tree', '-r', '-z', '--full-tree', commit, '--', ...paths]).split('\0').filter(Boolean)
    .map((line) => {
      const [meta, path] = line.split('\t');
      const [mode, type, id] = meta.split(' ');
      return { mode, type, id, path };
    });
}

function migrationNames(entries) {
  return entries.map((entry) => entry.path.slice(MIGRATIONS_PREFIX.length))
    .filter((rest) => rest !== 'migration_lock.toml').map((rest) => rest.split('/')[0]).sort(byPath);
}

const realpathOrNull = (path) => { try { return realpathSync(path); } catch { return null; } };
/** Two paths name the same existing location. Two unresolvable paths are NOT the same. */
const samePath = (a, b) => { const left = realpathOrNull(a); return left !== null && left === realpathOrNull(b); };
const lstatOrNull = (path) => { try { return lstatSync(path); } catch { return null; } };
const readVersion = (path) => {
  try { return JSON.parse(readFileSync(path, 'utf8')).version ?? null; } catch { return null; }
};

// ---------------------------------------------------------------------------
// 1. CONTEXT. The registered disposable GitHub service and nothing else.
// ---------------------------------------------------------------------------

const FORBIDDEN_PREFIX = /^(PG|PRISMA_|DOTENV_)/i;
const FORBIDDEN_EXACT = new RegExp('^(NODE_OPTIONS|NODE_PATH|DIRECT_URL|SHADOW_DATABASE_URL|DATABASE_DIRECT_URL'
  + '|npm_config_node_options|npm_config_script_shell|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|npm_config_proxy'
  + '|npm_config_https_proxy|GIT_DIR|GIT_WORK_TREE|GIT_INDEX_FILE|GIT_OBJECT_DIRECTORY'
  + '|GIT_ALTERNATE_OBJECT_DIRECTORIES|GIT_COMMON_DIR|GIT_NAMESPACE|GIT_REPLACE_REF_BASE|GIT_GRAFT_FILE'
  + '|GIT_SHALLOW_FILE|GIT_CONFIG_PARAMETERS|GIT_CONFIG_COUNT)$', 'i');
/** The backend-quality job environment's HAWKVIEW_ keys, exactly; the standalone step adds none. */
const JOB_HAWKVIEW_KEYS = Object.freeze([
  'HAWKVIEW_CI_DISPOSABLE_POSTGRES',
  'HAWKVIEW_HAW70_AUDIT_WRITER_WITNESS',
  'HAWKVIEW_HAW70_DELETE_LOCK_ORDER_WITNESS',
  'HAWKVIEW_HAW70_TENANT_DELETE_WITNESS',
  'HAWKVIEW_RUN_DATABASE_INTEGRATION_TESTS',
]);

function requireContext(env) {
  requireThat(process.platform === 'linux', 'HAW70_FAILROW_CONTEXT_PLATFORM');
  requireThat(/^v22\./.test(process.version), 'HAW70_FAILROW_CONTEXT_NODE');
  for (const key of Object.keys(env)) {
    if (FORBIDDEN_PREFIX.test(key) || FORBIDDEN_EXACT.test(key)
      || (/DATABASE_URL$/i.test(key) && key !== 'DATABASE_URL')) {
      requireThat(env[key] === undefined, 'HAW70_FAILROW_CONTEXT_FORBIDDEN_VARIABLE');
    }
  }
  const hawkviewKeys = Object.keys(env).filter((key) => /^HAWKVIEW_/i.test(key)).sort(byPath);
  requireThat(hawkviewKeys.join(',') === JOB_HAWKVIEW_KEYS.join(','), 'HAW70_FAILROW_CONTEXT_STEP');
  for (const key of JOB_HAWKVIEW_KEYS) requireThat(env[key] === '1', 'HAW70_FAILROW_CONTEXT_STEP');
  const required = {
    CI: 'true',
    GITHUB_ACTIONS: 'true',
    RUNNER_ENVIRONMENT: 'github-hosted',
    RUNNER_OS: 'Linux',
    GITHUB_REPOSITORY: REPOSITORY,
    GITHUB_SERVER_URL: 'https://github.com',
    GITHUB_API_URL: 'https://api.github.com',
    GITHUB_WORKFLOW: 'Required quality gates',
    GITHUB_JOB: 'backend-quality',
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_REF_TYPE: 'branch',
    TZ: 'UTC',
  };
  for (const [key, value] of Object.entries(required)) requireThat(env[key] === value, 'HAW70_FAILROW_CONTEXT_RUNNER');
  requireThat(typeof env.GITHUB_SHA === 'string' && /^[0-9a-f]{40}$/.test(env.GITHUB_SHA), 'HAW70_FAILROW_CONTEXT_SHA');
  requireThat(env.GITHUB_WORKFLOW_SHA === env.GITHUB_SHA, 'HAW70_FAILROW_CONTEXT_SHA');
  requireThat(env.GITHUB_SHA !== CANDIDATE_COMMIT && env.GITHUB_SHA !== RELEASED_COMMIT, 'HAW70_FAILROW_CONTEXT_SHA');
  requireThat(typeof env.GITHUB_RUN_ID === 'string' && /^[0-9]{6,20}$/.test(env.GITHUB_RUN_ID), 'HAW70_FAILROW_CONTEXT_RUN');
  requireThat(typeof env.GITHUB_RUN_ATTEMPT === 'string' && /^[1-9][0-9]{0,3}$/.test(env.GITHUB_RUN_ATTEMPT),
    'HAW70_FAILROW_CONTEXT_RUN');
  requireThat(typeof env.GITHUB_REF === 'string' && /^refs\/heads\/[A-Za-z0-9._\/-]+$/.test(env.GITHUB_REF),
    'HAW70_FAILROW_CONTEXT_REF');
  requireThat(env.GITHUB_REF !== 'refs/heads/main', 'HAW70_FAILROW_CONTEXT_REF');
  requireThat(env.GITHUB_WORKFLOW_REF === `${REPOSITORY}/.github/workflows/quality-gates.yml@${env.GITHUB_REF}`,
    'HAW70_FAILROW_CONTEXT_REF');
  requireThat(env.DATABASE_URL === REGISTERED_CONNECTION, 'HAW70_FAILROW_CONTEXT_TARGET');
  requireThat(REGISTERED_CONNECTION.endsWith(`/${REGISTERED_DATABASE}`), 'HAW70_FAILROW_CONTEXT_TARGET');

  // The standalone step's environment does not carry the dispatch input, so it
  // is read from the event payload the runner wrote. It must be explicit.
  requireThat(typeof env.GITHUB_EVENT_PATH === 'string' && isAbsolute(env.GITHUB_EVENT_PATH),
    'HAW70_FAILROW_CONTEXT_EVENT');
  const stat = lstatOrNull(env.GITHUB_EVENT_PATH);
  requireThat(stat !== null && stat.isFile() && stat.size > 0 && stat.size < 1024 * 1024, 'HAW70_FAILROW_CONTEXT_EVENT');
  let event = null;
  try { event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')); } catch { event = null; }
  requireThat(Boolean(event) && typeof event === 'object', 'HAW70_FAILROW_CONTEXT_EVENT');
  requireThat(Boolean(event.inputs) && typeof event.inputs === 'object'
    && event.inputs.migration_profile === 'fresh', 'HAW70_FAILROW_CONTEXT_PROFILE');
  requireThat(event.ref === env.GITHUB_REF, 'HAW70_FAILROW_CONTEXT_EVENT');
  requireThat(event.repository?.full_name === REPOSITORY, 'HAW70_FAILROW_CONTEXT_EVENT');

  // This file runs from the checked-out workspace, in the step's directory.
  requireThat(typeof env.GITHUB_WORKSPACE === 'string'
    && samePath(env.GITHUB_WORKSPACE, REPO_ROOT), 'HAW70_FAILROW_CONTEXT_WORKSPACE');
  requireThat(samePath(process.cwd(), BACKEND_ROOT), 'HAW70_FAILROW_CONTEXT_WORKSPACE');
  // Group membership is read from /proc; without it no deploy may start.
  requireThat(lstatOrNull('/proc/self/stat') !== null, 'HAW70_FAILROW_CONTEXT_PROC');
  return Object.freeze({ head: env.GITHUB_SHA, runId: env.GITHUB_RUN_ID, runAttempt: env.GITHUB_RUN_ATTEMPT });
}

// ---------------------------------------------------------------------------
// 2. SOURCE. The never-merge child, both commits and the toolchain, from Git.
// ---------------------------------------------------------------------------

function requireSource(context) {
  requireThat(samePath(gitLine(['rev-parse', '--show-toplevel']), REPO_ROOT), 'HAW70_FAILROW_SOURCE_REPOSITORY');
  requireThat(gitLine(['rev-parse', '--is-shallow-repository']) === 'false', 'HAW70_FAILROW_SOURCE_SHALLOW');
  requireThat(gitLine(['for-each-ref', '--format=%(refname)', 'refs/replace/']) === '', 'HAW70_FAILROW_SOURCE_REPLACE');

  // The child: HEAD is the dispatched commit, its only parent is the frozen
  // candidate, and its only change is the addition of this file.
  const head = gitLine(['rev-parse', '--verify', 'HEAD^{commit}']);
  requireThat(head === context.head, 'HAW70_FAILROW_SOURCE_HEAD');
  requireThat(gitLine(['rev-list', '--parents', '-n', '1', head]) === `${head} ${CANDIDATE_COMMIT}`,
    'HAW70_FAILROW_SOURCE_PARENT');
  requireThat(gitLine(['rev-parse', '--verify', `${CANDIDATE_COMMIT}^{tree}`]) === CANDIDATE_TREE,
    'HAW70_FAILROW_SOURCE_CANDIDATE_TREE');
  requireThat(gitLine(['rev-parse', '--verify', `${RELEASED_COMMIT}^{tree}`]) === RELEASED_TREE,
    'HAW70_FAILROW_SOURCE_RELEASED_TREE');
  const ancestry = spawnSync('/usr/bin/git', ['-C', REPO_ROOT, 'merge-base', '--is-ancestor', RELEASED_COMMIT,
    CANDIDATE_COMMIT], { timeout: gitTimeout() });
  requireThat(!ancestry.error && ancestry.status === 0, 'HAW70_FAILROW_SOURCE_ANCESTRY');
  const changed = git(['diff-tree', '-r', '-z', '--no-renames', '--name-status', CANDIDATE_COMMIT, head])
    .split('\0').filter(Boolean);
  requireThat(changed.length === 2 && changed[0] === 'A' && changed[1] === THIS_PATH, 'HAW70_FAILROW_SOURCE_DIFF');
  requireThat(relative(REPO_ROOT, THIS_FILE).split(sep).join('/') === THIS_PATH, 'HAW70_FAILROW_SOURCE_SELF');
  requireThat(gitBlobId(readFileSync(THIS_FILE)) === blobAt(head, THIS_PATH), 'HAW70_FAILROW_SOURCE_SELF');

  // Pinned inputs at both commits, and the reused modules' running bytes.
  for (const [commit, blobs] of Object.entries(PINNED_BLOBS)) {
    for (const [path, id] of Object.entries(blobs)) requireThat(blobAt(commit, path) === id, 'HAW70_FAILROW_SOURCE_PIN');
  }
  for (const path of REUSED_MODULES) {
    const id = PINNED_BLOBS[CANDIDATE_COMMIT][path];
    requireThat(blobAt(head, path) === id, 'HAW70_FAILROW_SOURCE_MODULE');
    requireThat(gitBlobId(readFileSync(join(REPO_ROOT, path))) === id, 'HAW70_FAILROW_SOURCE_MODULE');
  }

  // The released start's own migration step, read from the released blobs.
  const releasedDockerfile = blobBytes(PINNED_BLOBS[RELEASED_COMMIT]['backend/Dockerfile']).toString('utf8');
  requireThat(releasedDockerfile.split('\n').filter((line) => line.startsWith('CMD ')).join('\n')
    === RELEASED_START_COMMAND, 'HAW70_FAILROW_SOURCE_RELEASED_START');
  const releasedPackage = JSON.parse(blobBytes(PINNED_BLOBS[RELEASED_COMMIT]['backend/package.json']).toString('utf8'));
  requireThat(releasedPackage.scripts?.['db:migrate:deploy'] === 'prisma migrate deploy',
    'HAW70_FAILROW_SOURCE_RELEASED_START');

  // The 81 released migrations, all carried unchanged by the candidate, plus
  // exactly the 20 candidate-only directories.
  const released = lsTree(RELEASED_COMMIT, [MIGRATIONS_PREFIX]);
  const candidate = lsTree(CANDIDATE_COMMIT, [MIGRATIONS_PREFIX]);
  const releasedNames = migrationNames(released);
  const candidateNames = migrationNames(candidate);
  requireThat(releasedNames.length === RELEASED_MIGRATIONS.count, 'HAW70_FAILROW_SOURCE_RELEASED_MIGRATIONS');
  requireThat(candidateNames.length === CANDIDATE_MIGRATIONS.count, 'HAW70_FAILROW_SOURCE_CANDIDATE_MIGRATIONS');
  const candidateById = new Map(candidate.map((entry) => [entry.path, entry.id]));
  for (const entry of released) {
    requireThat(candidateById.get(entry.path) === entry.id, 'HAW70_FAILROW_SOURCE_CARRIED');
  }
  const candidateOnly = candidateNames.filter((name) => !releasedNames.includes(name));
  requireThat(candidateOnly.join(',') === CANDIDATE_ONLY.join(','), 'HAW70_FAILROW_SOURCE_CANDIDATE_ONLY');
  requireThat(!releasedNames.includes(FAILED_NAME), 'HAW70_FAILROW_SOURCE_FAILED_NOT_RELEASED');
  requireThat(candidateById.get(`${MIGRATIONS_PREFIX}${FAILED_NAME}/migration.sql`) === FAILED_BLOB,
    'HAW70_FAILROW_SOURCE_FAILED_BLOB');
  const failedScript = blobBytes(FAILED_BLOB);
  requireThat(gitBlobId(failedScript) === FAILED_BLOB && sha256(failedScript) === FAILED_SHA256,
    'HAW70_FAILROW_SOURCE_FAILED_BLOB');
  const failedText = failedScript.toString('utf8');
  requireThat(failedText.includes("SET LOCAL lock_timeout = '5s';")
    && failedText.includes("SET LOCAL statement_timeout = '15s';")
    && failedText.includes('ALTER TABLE "tenant_health_snapshots"'), 'HAW70_FAILROW_SOURCE_FAILED_BLOB');
  // Prisma applies pending migrations in name order, so the failed one must be
  // the first candidate-only name.
  requireThat([...CANDIDATE_ONLY].sort(byPath)[0] === FAILED_NAME, 'HAW70_FAILROW_SOURCE_FAILED_ORDER');

  // The installed toolchain the job's `npm ci` produced from the pinned lock.
  requireThat(readVersion(join(BACKEND_MODULES, 'prisma', 'package.json')) === PRISMA_VERSION,
    'HAW70_FAILROW_SOURCE_PRISMA');
  requireThat(readVersion(join(BACKEND_MODULES, '@prisma', 'engines', 'package.json')) === PRISMA_VERSION,
    'HAW70_FAILROW_SOURCE_PRISMA');
  requireThat(readVersion(join(BACKEND_MODULES, '@prisma', 'engines-version', 'package.json'))
    === PRISMA_ENGINES_VERSION, 'HAW70_FAILROW_SOURCE_PRISMA');
  requireThat(sha256(readFileSync(CLI_ENTRY)) === PRISMA_INDEX_SHA256, 'HAW70_FAILROW_SOURCE_PRISMA');
  requireThat(sha256(readFileSync(join(BACKEND_MODULES, 'prisma', 'build', 'cli.js'))) === PRISMA_CLI_SHA256,
    'HAW70_FAILROW_SOURCE_PRISMA');
  requireThat(readVersion(join(BACKEND_MODULES, 'pg', 'package.json')) === PG_VERSION, 'HAW70_FAILROW_SOURCE_PG');
  // The platform engine is downloaded at install, so it is recorded, not pinned.
  const engines = readdirSync(join(BACKEND_MODULES, '@prisma', 'engines'))
    .filter((name) => /^schema-engine-[A-Za-z0-9._-]+$/.test(name)).sort(byPath)
    .map((name) => ({ file: name, sha256: sha256(readFileSync(join(BACKEND_MODULES, '@prisma', 'engines', name))) }));
  // Present before the first deploy, so the CLI never reaches for a download.
  requireThat(engines.length >= 1, 'HAW70_FAILROW_SOURCE_ENGINE');

  return Object.freeze({ head, failedScript, failedText, releasedNames, engines });
}

// ---------------------------------------------------------------------------
// 3. SQL. Read-only catalog queries; the only writes are CREATE DATABASE and
// an ordinary DROP DATABASE of the owned scratch database, and the blocker's
// LOCK inside its own transaction in that scratch database. In every digest
// expression each operand of `||` is text: catalog "char", boolean, integer,
// real, name, oid[] and aclitem[] values are cast with an explicit `::text`,
// so no operator resolution is left to PostgreSQL.
// ---------------------------------------------------------------------------

const SQL_IDENTITY = `
  SELECT current_user::text AS current_user_name, session_user::text AS session_user_name,
         current_database()::text AS database_name,
         current_setting('server_version_num')::int AS server_version_num,
         (SELECT rolsuper OR rolcreatedb FROM pg_roles WHERE rolname = current_user) AS may_create_database`;

/** Catalog-only digest of every non-system definition in the connected database. */
const SQL_SCHEMA_DIGEST = String.raw`
  WITH ns AS (
    SELECT n.oid, n.nspname::text AS nsp, coalesce(n.nspacl::text, '') AS nspacl FROM pg_namespace n
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
      AND n.nspname NOT LIKE 'pg\_temp\_%' AND n.nspname NOT LIKE 'pg\_toast\_temp\_%'
  ), items AS (
    SELECT 'n|' || ns.nsp || '|' || ns.nspacl AS x FROM ns
    UNION ALL
    SELECT 'c|' || ns.nsp || '.' || c.relname::text || '|' || c.relkind::text || '|' || c.relpersistence::text || '|'
           || c.relrowsecurity::text || '|' || c.relforcerowsecurity::text || '|' || coalesce(c.relacl::text, '')
      FROM pg_class c JOIN ns ON ns.oid = c.relnamespace
    UNION ALL
    SELECT 'a|' || ns.nsp || '.' || c.relname::text || '|' || a.attnum::text || '|' || a.attname::text || '|'
           || format_type(a.atttypid, a.atttypmod) || '|' || a.attnotnull::text || '|' || a.attidentity::text || '|'
           || a.attgenerated::text || '|' || coalesce(pg_get_expr(d.adbin, d.adrelid), '')
      FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN ns ON ns.oid = c.relnamespace
      LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE a.attnum > 0 AND NOT a.attisdropped
    UNION ALL
    SELECT 'k|' || ns.nsp || '|' || coalesce(cr.relname::text, '') || '|' || con.conname::text || '|'
           || con.contype::text || '|' || con.convalidated::text || '|' || con.condeferrable::text || '|'
           || con.condeferred::text || '|' || pg_get_constraintdef(con.oid)
      FROM pg_constraint con JOIN ns ON ns.oid = con.connamespace LEFT JOIN pg_class cr ON cr.oid = con.conrelid
    UNION ALL
    SELECT 'i|' || ns.nsp || '.' || ic.relname::text || '|' || i.indisvalid::text || '|' || i.indisready::text || '|'
           || i.indislive::text || '|' || pg_get_indexdef(i.indexrelid)
      FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid JOIN ns ON ns.oid = ic.relnamespace
    UNION ALL
    SELECT 't|' || ns.nsp || '.' || tc.relname::text || '|' || t.tgname::text || '|' || t.tgenabled::text || '|'
           || pg_get_triggerdef(t.oid)
      FROM pg_trigger t JOIN pg_class tc ON tc.oid = t.tgrelid JOIN ns ON ns.oid = tc.relnamespace
      WHERE NOT t.tgisinternal
    UNION ALL
    SELECT 'f|' || ns.nsp || '.' || p.proname::text || '(' || pg_get_function_identity_arguments(p.oid) || ')|'
           || p.prokind::text || '|' || p.prosecdef::text || '|' || p.provolatile::text || '|'
           || md5(coalesce(p.prosrc, '')) || '|' || coalesce(array_to_string(p.proconfig, ','), '') || '|'
           || coalesce(p.proacl::text, '')
      FROM pg_proc p JOIN ns ON ns.oid = p.pronamespace
    UNION ALL
    SELECT 'p|' || ns.nsp || '.' || pc.relname::text || '|' || pol.polname::text || '|' || pol.polcmd::text || '|'
           || pol.polpermissive::text || '|' || coalesce(pg_get_expr(pol.polqual, pol.polrelid), '') || '|'
           || coalesce(pg_get_expr(pol.polwithcheck, pol.polrelid), '') || '|' || coalesce(pol.polroles::text, '')
      FROM pg_policy pol JOIN pg_class pc ON pc.oid = pol.polrelid JOIN ns ON ns.oid = pc.relnamespace
    UNION ALL
    SELECT 'e|' || ns.nsp || '.' || ty.typname::text || '|' || e.enumsortorder::text || '|' || e.enumlabel::text
      FROM pg_enum e JOIN pg_type ty ON ty.oid = e.enumtypid JOIN ns ON ns.oid = ty.typnamespace
    UNION ALL
    SELECT 'x|' || ext.extname::text || '|' || ext.extversion FROM pg_extension ext
  )
  SELECT encode(sha256(convert_to(coalesce(string_agg(x, E'\n' ORDER BY x COLLATE "C"), ''), 'UTF8')), 'hex') AS digest,
         count(*)::int AS items
  FROM items`;

/** Every ledger row; `logs` is reduced to a digest and two substring tests and never returned. */
const SQL_LEDGER = `
  SELECT id, checksum, migration_name, started_at::text AS started_at, finished_at::text AS finished_at,
         rolled_back_at::text AS rolled_back_at, applied_steps_count,
         logs IS NULL AS logs_null,
         CASE WHEN logs IS NULL THEN NULL ELSE encode(sha256(convert_to(logs, 'UTF8')), 'hex') END AS logs_digest,
         coalesce(strpos(logs, '55P03') > 0, false) AS logs_lock_timeout,
         coalesce(strpos(logs, $1::text) > 0, false) AS logs_named
  FROM public."_prisma_migrations"
  ORDER BY migration_name COLLATE "C", id COLLATE "C"`;

/** The cluster's roles, per-database/role settings and non-session server settings, as three digests. */
const SQL_ROLES_DIGEST = String.raw`
  SELECT
    (SELECT encode(sha256(convert_to(coalesce(string_agg(r.rolname::text || '|' || r.rolsuper::text || '|'
       || r.rolinherit::text || '|' || r.rolcreaterole::text || '|' || r.rolcreatedb::text || '|'
       || r.rolcanlogin::text || '|' || r.rolreplication::text || '|' || r.rolbypassrls::text || '|'
       || r.rolconnlimit::text || '|' || coalesce(array_to_string(r.rolconfig, ','), ''),
       E'\n' ORDER BY r.rolname::text COLLATE "C"), ''), 'UTF8')), 'hex') FROM pg_roles r) AS roles,
    (SELECT encode(sha256(convert_to(coalesce(string_agg(s.setdatabase::text || '|' || s.setrole::text || '|'
       || coalesce(array_to_string(s.setconfig, ','), ''), E'\n' ORDER BY s.setdatabase, s.setrole), ''), 'UTF8')),
       'hex') FROM pg_db_role_setting s) AS role_settings,
    (SELECT encode(sha256(convert_to(coalesce(string_agg(g.name || '=' || coalesce(g.reset_val, '') || '@'
       || g.source, E'\n' ORDER BY g.name COLLATE "C"), ''), 'UTF8')), 'hex')
       FROM pg_settings g WHERE g.source NOT IN ('client', 'session')) AS server_settings`;

const SQL_LEFTOVERS = String.raw`
  SELECT count(*)::int AS n FROM pg_database WHERE datname LIKE 'haw70\_failrow\_%'`;

/** Name, owner and OID of one database, and how many client sessions are connected to it. */
const SQL_SCRATCH_IDENTITY = `
  SELECT d.oid::text AS oid, d.datname::text AS name, pg_get_userbyid(d.datdba)::text AS owner,
         (SELECT count(*)::int FROM pg_stat_activity s
           WHERE s.datid = d.oid AND s.backend_type = 'client backend') AS client_sessions
  FROM pg_database d WHERE d.datname = $1`;

const SQL_NAME_PRESENT = 'SELECT count(*)::int AS n FROM pg_database WHERE datname = $1';
const SQL_SCRATCH_PRESENT = 'SELECT count(*)::int AS n FROM pg_database WHERE datname = $1 OR oid = $2::oid';

const SQL_PRISMA_LOCKS = `
  SELECT count(*)::int AS n FROM pg_locks
  WHERE locktype = 'advisory' AND database = $1::oid AND classid = 0 AND objid = $2::oid AND objsubid = 1`;

const SQL_OTHER_CLIENTS = `
  SELECT count(*)::int AS n FROM pg_stat_activity
  WHERE datid = $1::oid AND backend_type = 'client backend' AND pid <> pg_backend_pid()
    AND NOT (pid = ANY($2::int[]))`;

/** One observation of every other session in the scratch database. */
const SQL_OBSERVE = `
  SELECT a.pid, a.state, a.backend_type,
         EXISTS (SELECT 1 FROM pg_locks l WHERE l.pid = a.pid AND l.locktype = 'advisory' AND l.database = $1::oid
                   AND l.classid = 0 AND l.objid = $5::oid AND l.objsubid = 1 AND l.mode = 'ExclusiveLock'
                   AND l.granted) AS holds_prisma_lock,
         EXISTS (SELECT 1 FROM pg_locks l WHERE l.pid = a.pid AND l.locktype = 'relation' AND l.database = $1::oid
                   AND l.relation = $2::oid AND l.mode = 'AccessExclusiveLock' AND NOT l.granted) AS waits_snapshots,
         EXISTS (SELECT 1 FROM pg_locks l WHERE l.pid = a.pid AND l.locktype = 'relation' AND l.database = $1::oid
                   AND l.relation = $2::oid AND l.mode = 'AccessShareLock' AND l.granted) AS holds_snapshots_share,
         pg_blocking_pids(a.pid) AS blockers,
         (a.query IS NOT NULL AND length(a.query) >= 64 AND strpos($3::text, a.query) = 1) AS query_is_script_prefix,
         (a.pid = $4::int) AS is_blocker
  FROM pg_stat_activity a
  WHERE a.datid = $1::oid AND a.pid <> pg_backend_pid()`;

/** The blocker, in its own session: the transaction start and whether it still holds its lock. */
const SQL_BLOCKER_HELD = `
  SELECT now()::text AS xact_start, EXISTS (SELECT 1 FROM pg_locks
    WHERE pid = pg_backend_pid() AND locktype = 'relation' AND relation = $1::oid AND mode = 'AccessShareLock'
      AND granted) AS holds`;

// ---------------------------------------------------------------------------
// 4. OWNED DATABASE CLIENTS. Each is constructed with a socket this file
// creates, so its shutdown is always bounded: `end()` within a cap, else the
// socket is destroyed locally. Every client 'error' event is counted, and any
// count fails the run.
// ---------------------------------------------------------------------------

function makeClient(pg, registry, label, connectionString, options) {
  const handle = { label, client: null, socket: null, connected: false, closed: false, closeResult: null, errors: 0 };
  registry.push(handle);
  handle.client = new pg.Client({ ...options, connectionString, application_name: `haw70-failrow-${label}`,
    stream: () => {
      const socket = new Socket();
      handle.socket = socket;
      return socket;
    } });
  handle.client.on('error', () => { handle.errors += 1; });
  return handle;
}

async function connectClient(handle) {
  await handle.client.connect();
  handle.connected = true;
  return handle;
}

const CLEAN_CLOSE = Object.freeze(['closed', 'never_connected', 'never_constructed']);
const cleanClose = (result) => CLEAN_CLOSE.includes(result);

/**
 * Close once, within `capMs`; the first result is kept and returned again.
 * Only CLEAN_CLOSE results are clean. `end()` is always called first, so pg
 * treats the end as requested and raises no error event; if it does not
 * finish within the cap, this file destroys the socket it created itself.
 */
async function closeClient(handle, capMs) {
  if (handle.closed) return handle.closeResult;
  const done = (result) => {
    handle.closed = true;
    handle.closeResult = result;
    return result;
  };
  if (handle.client === null) return done('never_constructed');
  const ended = await within(() => handle.client.end(), capMs);
  if (ended.skipped) {
    try { handle.client.end().catch(() => {}); } catch { /* the socket is destroyed below either way */ }
  }
  const alreadyDestroyed = handle.socket === null || handle.socket.destroyed;
  if (!alreadyDestroyed) handle.socket.destroy();
  // A connect that failed or never finished: no session was ever established, and the local socket is gone.
  if (!handle.connected) return done('never_connected');
  if (ended.ok && alreadyDestroyed) return done('closed');
  return done(ended.ok ? 'closed_socket_destroyed' : ended.skipped ? 'deadline_socket_destroyed'
    : ended.timedOut ? 'timeout_socket_destroyed' : 'error_socket_destroyed');
}

// ---------------------------------------------------------------------------
// 5. OWNED DEPLOY PROCESSES. The reviewed released-deploy runner's closed
// environment, run async as the leader of its own new session and process
// group. Signalled only while positively owned; afterwards only read.
// ---------------------------------------------------------------------------

function deployEnvironment(home, databaseUrl) {
  return { PATH: '/usr/bin:/bin', HOME: home, TZ: 'UTC', LANG: 'C', LC_ALL: 'C',
    DOTENV_CONFIG_PATH: '/dev/null', CHECKPOINT_DISABLE: '1', PRISMA_HIDE_UPDATE_MESSAGE: 'true', CI: 'true',
    DATABASE_URL: databaseUrl };
}

const leaderUnreaped = (entry) => entry.child !== null && entry.child.exitCode === null && entry.child.signalCode === null;

/** The fields of a /proc/<pid>/stat line after "pid (comm) ": [0] state, [1] ppid, [2] pgrp, [3] session. */
const statFields = (text) => {
  const end = text.lastIndexOf(')');
  return end < 0 ? null : text.slice(end + 2).split(' ');
};

/**
 * The group receipt, read once right after spawn returns a pid. Node's spawn
 * returns only after the child has called setsid() and exec'd, and the child
 * cannot be reaped before this synchronous read, so it must show this process
 * as parent and the child as leader of its own session and process group.
 * Without the receipt the group is never signalled and never called empty.
 */
function groupLeaderReceipt(pid) {
  let text;
  try { text = readFileSync(`/proc/${pid}/stat`, 'latin1'); } catch { return false; }
  const fields = statFields(text);
  return fields !== null && Number(fields[1]) === process.pid && Number(fields[2]) === pid && Number(fields[3]) === pid;
}

/**
 * SIGKILL an owned deploy's process group, only with its group receipt and
 * only while its leader is unreaped. Until Node reaps the leader its pid --
 * the group id -- cannot be reused, the group lives in a session only its
 * descendants can be in, and reaping cannot interleave with this synchronous
 * check-and-send. After reaping, nothing is signalled, ever.
 */
function killOwnedGroup(entry) {
  if (!entry.groupOwned) return 'not_signalled_group_unconfirmed';
  if (!leaderUnreaped(entry)) return 'not_signalled_leader_reaped';
  try {
    process.kill(-entry.pid, 'SIGKILL');
    return 'sent';
  } catch (error) {
    return `failed_${errorCode(error)}`;
  }
}

/** Processes whose process group is `pgid`, read from /proc. Read-only. null when /proc cannot be listed. */
function groupMemberCount(pgid) {
  let names;
  try { names = readdirSync('/proc'); } catch { return null; }
  let count = 0;
  for (const name of names) {
    if (!/^[0-9]+$/.test(name)) continue;
    let text;
    // A process that ended between the listing and this read is not a member.
    try { text = readFileSync(`/proc/${name}/stat`, 'latin1'); } catch { continue; }
    const fields = statFields(text);
    if (fields === null) return null;
    if (Number(fields[2]) === pgid) count += 1;
  }
  return count;
}

/**
 * After the leader is reaped: wait, reading /proc only, until two scans a poll
 * apart find no member of the group. 'gone' is final; anything else is
 * uncertain and nothing is signalled.
 */
async function awaitGroupEmpty(entry, waitMs) {
  if (entry.group === 'gone') return 'gone';
  if (!entry.groupOwned) return 'unverifiable_group_unconfirmed';
  if (leaderUnreaped(entry)) return 'leader_unreaped';
  const end = Date.now() + Math.max(0, waitMs);
  for (;;) {
    const first = groupMemberCount(entry.pid);
    if (first === null) return 'unverifiable';
    if (first === 0) {
      await sleep(POLL_INTERVAL_MS);
      const second = groupMemberCount(entry.pid);
      if (second === null) return 'unverifiable';
      if (second === 0) {
        entry.group = 'gone';
        return 'gone';
      }
    }
    if (Date.now() >= end) return 'remains_unsignalled';
    await sleep(POLL_INTERVAL_MS);
  }
}

/**
 * One `prisma migrate deploy`. Every wait is bounded: at `timeoutMs` the owned
 * group is SIGKILLed (only while its leader is unreaped); after the leader's
 * exit the pipes get STREAM_DRAIN_MS before this file destroys its own ends;
 * and the promise settles by `timeoutMs + KILL_GRACE_MS + STREAM_DRAIN_MS` at
 * the latest, whatever the child does.
 */
function runDeploy({ appRoot, databaseUrl, home, timeoutMs, registry }) {
  return new Promise((settle) => {
    const startedAt = Date.now();
    const streams = { stdout: { chunks: [], bytes: 0, overflow: false }, stderr: { chunks: [], bytes: 0, overflow: false } };
    const entry = { child: null, pid: null, groupOwned: false, group: 'unsettled', exited: null, exitedAt: null,
      status: null, signal: null, closed: false, timedOut: false, killResult: null, streamsForced: false,
      spawnError: null };
    const timers = [];
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      for (const timer of timers) clearTimeout(timer);
      const text = (name) => (streams[name].overflow ? '' : Buffer.concat(streams[name].chunks).toString('utf8'));
      const redacted = `${text('stdout')}\n${text('stderr')}`.split(databaseUrl).join('[redacted-url]')
        .replace(URL_PATTERN, '[redacted-url]');
      settle({ entry, spawned: entry.pid !== null, groupOwned: entry.groupOwned, status: entry.status,
        signal: entry.signal,
        exitConfirmed: entry.exitedAt !== null, closed: entry.closed, timedOut: entry.timedOut,
        killResult: entry.killResult, streamsForced: entry.streamsForced, spawnError: entry.spawnError,
        startedAt, exitedAt: entry.exitedAt, durationMs: (entry.exitedAt ?? Date.now()) - startedAt,
        overflow: streams.stdout.overflow || streams.stderr.overflow, text: redacted });
    };
    const forceStreams = () => {
      for (const name of ['stdout', 'stderr']) {
        const stream = entry.child?.[name];
        if (stream && !stream.destroyed) {
          stream.destroy();
          entry.streamsForced = true;
        }
      }
    };
    let child;
    try {
      child = spawn(process.execPath, [CLI_ENTRY, 'migrate', 'deploy', '--config', join(appRoot, 'prisma.config.ts')], {
        cwd: appRoot, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: deployEnvironment(home, databaseUrl) });
    } catch (error) {
      entry.spawnError = errorCode(error);
      finish();
      return;
    }
    entry.child = child;
    entry.exited = new Promise((done) => { child.once('exit', () => done(true)); });
    if (Number.isInteger(child.pid) && child.pid > 0) {
      entry.pid = child.pid;
      entry.groupOwned = groupLeaderReceipt(child.pid);
      registry.push(entry);
    }
    for (const name of ['stdout', 'stderr']) {
      child[name].on('data', (chunk) => {
        const stream = streams[name];
        stream.bytes += chunk.length;
        if (stream.overflow) return;
        if (stream.bytes > DEPLOY_RAW_LIMIT) {
          stream.overflow = true;
          stream.chunks = [];
          return;
        }
        stream.chunks.push(chunk);
      });
      // A pipe this file destroys must not raise.
      child[name].on('error', () => {});
    }
    child.on('error', (error) => {
      entry.spawnError = entry.spawnError ?? errorCode(error);
      // A child that never started has no pid and may never emit 'exit' or 'close'.
      if (entry.pid === null) finish();
    });
    child.on('exit', (status, signal) => {
      entry.exitedAt = Date.now();
      entry.status = status;
      entry.signal = signal;
      if (!settled) timers.push(setTimeout(() => { forceStreams(); finish(); }, STREAM_DRAIN_MS));
    });
    child.on('close', () => {
      entry.closed = true;
      if (entry.exitedAt !== null) finish();
    });
    timers.push(setTimeout(() => {
      entry.timedOut = true;
      entry.killResult = killOwnedGroup(entry);
    }, timeoutMs));
    timers.push(setTimeout(() => {
      forceStreams();
      if (entry.exitedAt === null) child.unref();
      finish();
    }, timeoutMs + KILL_GRACE_MS + STREAM_DRAIN_MS));
  });
}

/**
 * Teardown for every deploy this test started, within `capMs`. A leader still
 * unreaped is positively owned, so its group may be SIGKILLed and its exit
 * awaited; every group is then read from /proc until empty. Nothing that was
 * reaped is ever signalled.
 */
async function settleChildren(registry, capMs) {
  const end = Date.now() + Math.max(0, capMs);
  const left = () => Math.max(0, end - Date.now());
  const states = [];
  for (const entry of registry) {
    if (entry.group === 'gone') {
      states.push('gone');
      continue;
    }
    let killed = false;
    if (leaderUnreaped(entry)) {
      killed = killOwnedGroup(entry) === 'sent';
      const exited = await within(() => entry.exited, Math.min(KILL_GRACE_MS, left()));
      if (!exited.ok) {
        for (const name of ['stdout', 'stderr']) {
          const stream = entry.child[name];
          if (stream && !stream.destroyed) stream.destroy();
        }
        entry.child.unref();
        states.push('leader_unreaped');
        continue;
      }
    }
    const state = await awaitGroupEmpty(entry, Math.min(GROUP_EXIT_WAIT_MS, left()));
    states.push(state === 'gone' && killed ? 'killed_in_teardown' : state);
  }
  const count = (state) => states.filter((value) => value === state).length;
  return { started: registry.length, gone: count('gone'), killedInTeardown: count('killed_in_teardown'),
    uncertain: states.length - count('gone') - count('killed_in_teardown') };
}

const cleanRun = (run) => run.spawned && run.groupOwned && run.exitConfirmed && run.closed && !run.streamsForced
  && !run.timedOut && !run.overflow && run.spawnError === null && run.signal === null && Number.isInteger(run.status);

function markers(text) {
  return Object.freeze({
    p3009: /\bP3009\b/.test(text),
    p3018: /\bP3018\b/.test(text),
    lockTimeout: /\b55P03\b/.test(text),
    abortedBlock: /\b25P02\b/.test(text) || /current transaction is aborted/i.test(text),
    failedMigrationNamed: text.includes(FAILED_NAME),
    otherCandidateNamed: CANDIDATE_ONLY.slice(1).some((name) => text.includes(name)),
    failedList: [...text.matchAll(/([0-9]{14}_[a-z0-9_]+)` migration started at /g)].map((match) => match[1]),
    foundFailed: text.includes('migrate found failed migrations in the target database'),
    noPending: text.includes('No pending migrations to apply.'),
    allApplied: text.includes('All migrations have been successfully applied.'),
    releasedFound: text.includes(`${RELEASED_MIGRATIONS.count} migrations found in prisma/migrations`),
    candidateFound: text.includes(`${CANDIDATE_MIGRATIONS.count} migrations found in prisma/migrations`),
  });
}

/** How Prisma itself reported the induced failure. Two forms are declared; anything else is unrelated. */
function classifyCandidateReport(run, seen) {
  if (!cleanRun(run) || run.status === 0 || !seen.candidateFound || seen.otherCandidateNamed || seen.p3009) {
    return 'UNRELATED_FAILURE';
  }
  if (seen.p3018 && seen.failedMigrationNamed && seen.lockTimeout && !seen.abortedBlock) return 'REPORTED_P3018_55P03';
  if (!seen.p3018 && seen.abortedBlock && !seen.lockTimeout) return 'REPORTED_ABORTED_BLOCK_25P02';
  return 'UNRELATED_FAILURE';
}

/** The released start, classified. Only the first two are valid outcomes. */
function classifyReleasedStart(run, seen) {
  if (!cleanRun(run) || !seen.releasedFound || seen.otherCandidateNamed) return 'UNRELATED_OUTCOME';
  // P3018 text is NOT excluded here: when the failed row carries logs, P3009
  // quotes them, and those logs are the candidate's own P3018 report.
  if (run.status !== 0 && seen.p3009 && seen.foundFailed && !seen.noPending && !seen.allApplied
    && seen.failedList.length === 1 && seen.failedList[0] === FAILED_NAME) return 'REFUSED_P3009_NAMED';
  if (run.status === 0 && seen.noPending && !seen.p3009 && !seen.p3018 && !seen.allApplied) return 'STARTED_NO_PENDING';
  return 'UNRELATED_OUTCOME';
}

const DISPOSITION = Object.freeze({
  REFUSED_P3009_NAMED: 'ROLLOUT_BLOCKER_NOT_A_REVERT_PROOF',
  STARTED_NO_PENDING: 'RELEASED_MIGRATE_STEP_NOT_BLOCKED_NOT_A_REVERT_PROOF',
});

// ---------------------------------------------------------------------------
// 6. THE OBSERVER LOOP. A resource of its own: started only for the candidate
// deploy, ended by its own deadline at the latest, and stopped and joined on
// every path before the observer client is used again or closed.
// ---------------------------------------------------------------------------

function startWatcher({ observerClient, scratchOid, snapshotsOid, failedText, blockerPid, until }) {
  // `lastMissStartedAt`: when the last poll that did NOT yet see the wait
  // began. The ALTER cannot have started before it, so `exit - lastMiss`
  // bounds how long the statement could have run.
  const watch = { polls: 0, sightings: 0, migrationPid: null, firstWaitAt: null, lastWaitAt: null,
    lastMissStartedAt: null, inconsistentPid: false, unexpectedWait: false, queryIsScriptPrefix: false,
    advisoryHolderSeen: false, blockerDisturbed: false, foreignClients: new Set(), pollErrors: 0,
    endedByDeadline: false };
  let stopped = false;
  const done = (async () => {
    while (!stopped) {
      if (Date.now() >= until) {
        watch.endedByDeadline = true;
        break;
      }
      const pollStartedAt = Date.now();
      try {
        const rows = (await observerClient.query(SQL_OBSERVE,
          [scratchOid, snapshotsOid, failedText, blockerPid, PRISMA_ADVISORY_KEY])).rows;
        const now = Date.now();
        const sightingsBefore = watch.sightings;
        watch.polls += 1;
        for (const row of rows) {
          if (row.is_blocker) {
            if (row.state !== 'idle in transaction' || !row.holds_snapshots_share) watch.blockerDisturbed = true;
            continue;
          }
          if (row.backend_type !== 'client backend') continue;
          watch.foreignClients.add(row.pid);
          if (row.holds_prisma_lock) watch.advisoryHolderSeen = true;
          const blockers = Array.isArray(row.blockers) ? row.blockers : [];
          if (row.holds_prisma_lock && row.waits_snapshots && blockers.length === 1 && blockers[0] === blockerPid) {
            watch.sightings += 1;
            if (watch.firstWaitAt === null) watch.firstWaitAt = now;
            watch.lastWaitAt = now;
            if (watch.migrationPid === null) watch.migrationPid = row.pid;
            else if (watch.migrationPid !== row.pid) watch.inconsistentPid = true;
            if (row.query_is_script_prefix) watch.queryIsScriptPrefix = true;
          } else if (row.waits_snapshots) {
            watch.unexpectedWait = true;
          }
        }
        if (watch.sightings === sightingsBefore && watch.firstWaitAt === null) {
          watch.lastMissStartedAt = pollStartedAt;
        }
      } catch {
        watch.pollErrors += 1;
      }
      if (!stopped) await sleep(POLL_INTERVAL_MS);
    }
  })();
  return { watch, done, joined: false, stop: () => { stopped = true; } };
}

/** Stop the loop and wait for it, within `capMs`. 'joined' is the only clean result. */
async function joinWatcher(watcher, capMs) {
  if (watcher.joined) return 'joined';
  watcher.stop();
  const result = await within(() => watcher.done, capMs);
  watcher.joined = result.ok;
  return result.ok ? 'joined' : `unjoined_${outcomeLabel(result)}`;
}

// ---------------------------------------------------------------------------
// 7. THE OBSERVATION
// ---------------------------------------------------------------------------

test('HAW-70 section 6: a real failed candidate row against the released 8acedbf start, registered disposable service only',
  { timeout: TEST_TIMEOUT_MS, concurrency: false }, async (t) => {
    const T0 = Date.now();
    const WORK_DEADLINE = T0 + WORK_BUDGET_MS;
    const HARD_DEADLINE = T0 + HARD_BUDGET_MS;
    GIT_CLOCK.workDeadline = WORK_DEADLINE;
    const workLeft = () => WORK_DEADLINE - Date.now();
    /** A wait that never passes HARD_DEADLINE. */
    const capped = (cap) => Math.min(cap, HARD_DEADLINE - Date.now());

    const evidence = {
      kind: 'HAW70_FAILED_CANDIDATE_ROW_RELEASED_START', version: 2, releaseProof: false,
      outcome: 'INVALID', disposition: null, failure: null, step: 'context',
      budget: { workMs: WORK_BUDGET_MS, hardMs: HARD_BUDGET_MS, elapsedMs: null, withinHardDeadline: null },
      context: null, source: null, toolchain: null, server: null, deploys: {}, quiet: {}, observation: null,
      candidate: null, ledger: null, schema: null, releasedStart: null, untouched: null, cleanup: {},
    };
    let primary = null;
    let step = 'context';
    /** A step starts only before WORK_DEADLINE. */
    const enter = (name) => {
      step = name;
      evidence.step = name;
      requireThat(Date.now() < WORK_DEADLINE, `HAW70_FAILROW_BUDGET_${name.toUpperCase()}`);
    };

    // Resources this test owns, each registered at its positive receipt.
    const clients = [];
    const children = [];
    let stageRoot = null;
    let linkPath = null;
    let pg = null;
    let admin = null;
    let observer = null;
    let blocker = null;
    let blockerTransactionOpen = false;
    let watcher = null;
    const scratch = { name: null, createIssued: false, createSucceeded: false, receipt: null };
    let untouchedBefore = null;

    const one = async (client, text, values = []) => (await client.query(text, values)).rows[0];
    // The job database and the cluster's roles and settings: read, never written.
    const readJobState = async (client) => ({
      jobSchema: (await one(client, SQL_SCHEMA_DIGEST)).digest,
      jobLedger: sha256(JSON.stringify((await client.query(SQL_LEDGER, [FAILED_NAME])).rows)),
      cluster: await one(client, SQL_ROLES_DIGEST),
    });
    const adminUsable = () => admin !== null && admin.connected && !admin.closed && admin.errors === 0;
    /**
     * ROLLBACK tried once (never retried), then the connection closed whether
     * or not that worked: ending the session ends its transaction either way.
     * Each wait is capped when it starts, so neither passes HARD_DEADLINE.
     */
    const releaseBlocker = async () => {
      const result = { rolledBack: 'not_open', closed: 'none' };
      if (blocker === null) return result;
      if (blockerTransactionOpen) {
        blockerTransactionOpen = false;
        const rolled = await within(() => blocker.client.query('ROLLBACK'), capped(TEARDOWN_CAP_MS.blockerRollback));
        result.rolledBack = !rolled.ok ? outcomeLabel(rolled)
          : blocker.client.getTransactionStatus() === 'I' ? 'rolled_back' : 'failed_transaction_status';
      }
      result.closed = await closeClient(blocker, capped(TEARDOWN_CAP_MS.clientClose));
      return result;
    };

    try {
      // -- 1 and 2: nothing beyond node builtins is loaded before these pass.
      const context = requireContext(process.env);
      evidence.context = { event: 'workflow_dispatch', profile: 'fresh', runId: context.runId,
        runAttempt: context.runAttempt };
      enter('source');
      const source = requireSource(context);
      evidence.source = { head: source.head, parent: CANDIDATE_COMMIT, parentTree: CANDIDATE_TREE,
        released: RELEASED_COMMIT, releasedTree: RELEASED_TREE, added: THIS_PATH,
        releasedMigrations: RELEASED_MIGRATIONS, candidateMigrations: CANDIDATE_MIGRATIONS,
        candidateOnly: CANDIDATE_ONLY.length, failedMigration: FAILED_NAME, failedSha256: FAILED_SHA256 };
      evidence.toolchain = { node: process.version, prisma: PRISMA_VERSION, prismaCliSha256: PRISMA_CLI_SHA256,
        enginesVersion: PRISMA_ENGINES_VERSION, schemaEngines: source.engines, pg: PG_VERSION };

      enter('modules');
      const staging = await import('./haw70-released-migrations.mjs');
      pg = (await import('pg')).default;
      requireThat(typeof pg?.Client === 'function', 'HAW70_FAILROW_MODULES_PG');

      // -- Stages: released and candidate app roots from Git blobs only.
      enter('stage');
      const tree = staging.realHaw70MigrationTree(REPO_ROOT, boundedGitSpawnSync);
      stageRoot = mkdtempSync(join(tmpdir(), 'haw70-failrow-'));
      symlinkSync(BACKEND_MODULES, join(stageRoot, 'node_modules'));
      linkPath = join(stageRoot, 'node_modules');
      const home = join(stageRoot, 'home');
      mkdirSync(home, { mode: 0o700 });
      const stage = (commit, name, pinned) => {
        const appRoot = join(stageRoot, name);
        mkdirSync(appRoot);
        for (const { source: path, staged } of staging.HAW70_RELEASED_DEPLOY_CONFIG) {
          const id = blobAt(commit, path);
          requireThat(id === PINNED_BLOBS[commit][path], 'HAW70_FAILROW_STAGE_PIN');
          const bytes = blobBytes(id);
          requireThat(gitBlobId(bytes) === id, 'HAW70_FAILROW_STAGE_BLOB');
          mkdirSync(dirname(join(appRoot, staged)), { recursive: true });
          writeFileSync(join(appRoot, staged), bytes, { mode: 0o644, flag: 'wx' });
        }
        const receipt = staging.materializeHaw70ReleasedMigrations({ releasedCommit: commit, appRoot, tree });
        const verified = staging.verifyHaw70ReleasedDeployInputs({ releasedCommit: commit, appRoot, tree });
        requireThat(receipt.count === pinned.count && receipt.treeDigest === pinned.treeDigest
          && verified.migrations.count === pinned.count && verified.migrations.treeDigest === pinned.treeDigest,
        'HAW70_FAILROW_STAGE_DIGEST');
        return appRoot;
      };
      const releasedRoot = stage(RELEASED_COMMIT, 'released', RELEASED_MIGRATIONS);
      const candidateRoot = stage(CANDIDATE_COMMIT, 'candidate', CANDIDATE_MIGRATIONS);
      const scriptChecksums = new Map();
      for (const name of source.releasedNames) {
        scriptChecksums.set(name, sha256(readFileSync(join(releasedRoot, 'prisma', 'migrations', name, 'migration.sql'))));
      }
      requireThat(sha256(readFileSync(join(candidateRoot, 'prisma', 'migrations', FAILED_NAME, 'migration.sql')))
        === FAILED_SHA256, 'HAW70_FAILROW_STAGE_FAILED');

      /** A deploy window never extends past WORK_DEADLINE. */
      const deployWindow = (cap) => {
        const available = Math.min(cap, workLeft());
        requireThat(available >= MINIMUM_DEPLOY_WINDOW_MS, 'HAW70_FAILROW_BUDGET_DEPLOY');
        return available;
      };

      // -- The registered service: identity, then the untouched-state digests.
      enter('admin');
      admin = makeClient(pg, clients, 'admin', REGISTERED_CONNECTION, ADMIN_OPTIONS);
      await connectClient(admin);
      const identity = await one(admin.client, SQL_IDENTITY);
      requireThat(identity.current_user_name === REGISTERED_ROLE && identity.session_user_name === REGISTERED_ROLE
        && identity.database_name === REGISTERED_DATABASE, 'HAW70_FAILROW_SERVICE_IDENTITY');
      requireThat(identity.server_version_num >= 160000 && identity.server_version_num < 170000,
        'HAW70_FAILROW_SERVICE_VERSION');
      requireThat(identity.may_create_database === true, 'HAW70_FAILROW_SERVICE_PRIVILEGE');
      evidence.server = { versionNum: identity.server_version_num };
      untouchedBefore = await readJobState(admin.client);
      requireThat((await one(admin.client, SQL_LEFTOVERS)).n === 0, 'HAW70_FAILROW_SERVICE_LEFTOVER');

      // -- The scratch database. Owned only once CREATE returned success AND its
      // name, owner and OID were read back. Its name is never printed.
      enter('scratch');
      const name = `haw70_failrow_${context.runId}_${context.runAttempt}_${randomBytes(8).toString('hex')}`;
      requireThat(/^haw70_failrow_[0-9]{6,20}_[1-9][0-9]{0,3}_[0-9a-f]{16}$/.test(name) && name.length <= 63,
        'HAW70_FAILROW_SCRATCH_NAME');
      scratch.name = name;
      scratch.createIssued = true;
      await admin.client.query(`CREATE DATABASE "${name}" TEMPLATE template0`);
      scratch.createSucceeded = true;
      const created = (await admin.client.query(SQL_SCRATCH_IDENTITY, [name])).rows;
      requireThat(created.length === 1 && created[0].name === name && created[0].owner === REGISTERED_ROLE
        && typeof created[0].oid === 'string' && /^[0-9]+$/.test(created[0].oid), 'HAW70_FAILROW_SCRATCH_RECEIPT');
      scratch.receipt = Object.freeze({ name, oid: created[0].oid, owner: REGISTERED_ROLE });
      const scratchOid = scratch.receipt.oid;
      const scratchUrl = `${REGISTERED_CONNECTION.slice(0, -REGISTERED_DATABASE.length)}${name}`;
      requireThat(scratchUrl.startsWith('postgresql://hawkview_ci:hawkview_ci@127.0.0.1:5432/haw70_failrow_')
        && !/[?#]/.test(scratchUrl), 'HAW70_FAILROW_SCRATCH_URL');
      observer = makeClient(pg, clients, 'observer', scratchUrl, OBSERVER_OPTIONS);
      await connectClient(observer);
      const scratchIdentity = await one(observer.client, SQL_IDENTITY);
      requireThat(scratchIdentity.database_name === name && scratchIdentity.current_user_name === REGISTERED_ROLE
        && scratchIdentity.session_user_name === REGISTERED_ROLE, 'HAW70_FAILROW_SCRATCH_IDENTITY');

      const ledger = async () => (await observer.client.query(SQL_LEDGER, [FAILED_NAME])).rows;
      const schemaDigest = async () => one(observer.client, SQL_SCHEMA_DIGEST);
      const prismaLocks = async () => (await one(observer.client, SQL_PRISMA_LOCKS, [scratchOid, PRISMA_ADVISORY_KEY])).n;
      const otherClients = async (allowed) => (await one(observer.client, SQL_OTHER_CLIENTS, [scratchOid, allowed])).n;
      const awaitOtherClients = async (allowed) => {
        const end = Date.now() + BACKEND_EXIT_WAIT_MS;
        for (;;) {
          const n = await otherClients(allowed);
          if (n === 0 || Date.now() >= end) return n;
          await sleep(POLL_INTERVAL_MS);
        }
      };
      const deploy = async (label, appRoot, windowMs) => {
        const run = await runDeploy({ appRoot, databaseUrl: scratchUrl, home, timeoutMs: windowMs, registry: children });
        const group = run.spawned ? await awaitGroupEmpty(run.entry, GROUP_EXIT_WAIT_MS) : 'not_spawned';
        const seen = markers(run.text);
        evidence.deploys[label] = { status: run.status, signal: run.signal, timedOut: run.timedOut,
          killResult: run.killResult, spawned: run.spawned, groupOwned: run.groupOwned, spawnError: run.spawnError,
          exitConfirmed: run.exitConfirmed,
          streamsClosed: run.closed, streamsForced: run.streamsForced, overflow: run.overflow,
          windowMs, durationMs: run.durationMs, group, markers: seen };
        return { run, seen, group };
      };
      // Quiet: no client session in the scratch but the observer (and any
      // allowed one), and nobody holding Prisma's advisory lock there.
      const quiet = async (label, allowed) => {
        const others = await awaitOtherClients(allowed);
        const locks = await prismaLocks();
        evidence.quiet[label] = { otherClients: others, prismaLocks: locks };
        return others === 0 && locks === 0;
      };
      const requireQuiet = async (label, allowed) => {
        requireThat(await quiet(label, allowed), `HAW70_FAILROW_NOT_QUIET_${label.toUpperCase()}`);
      };

      // -- Released deploy 1: the 81 baseline migrations onto the empty scratch.
      enter('baseline');
      const baseline = await deploy('baseline', releasedRoot, deployWindow(DEPLOY_CAP_MS.baseline));
      requireThat(cleanRun(baseline.run) && baseline.run.status === 0 && baseline.group === 'gone'
        && baseline.seen.releasedFound && baseline.seen.allApplied && !baseline.seen.p3009,
      'HAW70_FAILROW_BASELINE_DEPLOY');
      await requireQuiet('afterBaseline', []);
      const baselineRows = await ledger();
      requireThat(baselineRows.length === RELEASED_MIGRATIONS.count
        && baselineRows.map((row) => row.migration_name).join(',') === source.releasedNames.join(',')
        && baselineRows.every((row) => row.finished_at !== null && row.rolled_back_at === null
          && row.checksum === scriptChecksums.get(row.migration_name)), 'HAW70_FAILROW_BASELINE_LEDGER');
      const baselineLedger = sha256(JSON.stringify(baselineRows));
      const baselineSchema = await schemaDigest();

      // -- Released deploy 2: a no-op that changes nothing.
      enter('noop');
      const noop = await deploy('noop', releasedRoot, deployWindow(DEPLOY_CAP_MS.noop));
      requireThat(cleanRun(noop.run) && noop.run.status === 0 && noop.group === 'gone' && noop.seen.releasedFound
        && noop.seen.noPending && !noop.seen.p3009, 'HAW70_FAILROW_NOOP_DEPLOY');
      await requireQuiet('afterNoop', []);
      requireThat(sha256(JSON.stringify(await ledger())) === baselineLedger
        && (await schemaDigest()).digest === baselineSchema.digest, 'HAW70_FAILROW_NOOP_CHANGED');

      // -- The blocker: real contention, ACCESS SHARE held in an open transaction.
      enter('contention');
      const snapshotsOid = (await one(observer.client, 'SELECT to_regclass($1)::oid::text AS oid', [SNAPSHOTS_TABLE])).oid;
      requireThat(typeof snapshotsOid === 'string' && /^[0-9]+$/.test(snapshotsOid), 'HAW70_FAILROW_SNAPSHOTS');
      blocker = makeClient(pg, clients, 'blocker', scratchUrl, BLOCKER_OPTIONS);
      await connectClient(blocker);
      // Owned from the moment BEGIN is sent: teardown then always tries ROLLBACK.
      blockerTransactionOpen = true;
      await blocker.client.query('BEGIN');
      await blocker.client.query(`LOCK TABLE ${SNAPSHOTS_TABLE} IN ACCESS SHARE MODE`);
      const held = await one(blocker.client, 'SELECT pg_backend_pid() AS pid, now()::text AS xact_start');
      const blockerPid = held.pid;
      await requireQuiet('beforeCandidate', [blockerPid]);

      // -- The candidate deploy, observed while it runs. The window is fixed
      // first, so a budget refusal can never leave a loop running; the loop
      // ends by the deploy's own settle bound at the latest, and is joined on
      // every exit from this block.
      enter('candidate');
      const candidateWindow = deployWindow(DEPLOY_CAP_MS.candidate);
      watcher = startWatcher({ observerClient: observer.client, scratchOid, snapshotsOid, failedText: source.failedText,
        blockerPid, until: Date.now() + POLL_INTERVAL_MS * 2 + candidateWindow + KILL_GRACE_MS + STREAM_DRAIN_MS
          + GROUP_EXIT_WAIT_MS + 1_000 });
      let candidate = null;
      try {
        // The first poll runs before the spawn, so a miss is always recorded first.
        await sleep(POLL_INTERVAL_MS * 2);
        candidate = await deploy('candidate', candidateRoot, candidateWindow);
      } finally {
        evidence.cleanup.watcherAfterCandidate = await joinWatcher(watcher, capped(TEARDOWN_CAP_MS.watcherJoin));
      }
      requireThat(watcher.joined, 'HAW70_FAILROW_WATCHER_UNJOINED');
      const watch = watcher.watch;
      const observedWaitMs = watch.firstWaitAt === null ? null : watch.lastWaitAt - watch.firstWaitAt;
      const statementBoundMs = watch.lastMissStartedAt === null || candidate.run.exitedAt === null ? null
        : candidate.run.exitedAt - Math.max(watch.lastMissStartedAt, candidate.run.startedAt);
      evidence.observation = { polls: watch.polls, pollErrors: watch.pollErrors, sightings: watch.sightings,
        endedByDeadline: watch.endedByDeadline, advisoryLockHeldByWaiter: watch.sightings > 0,
        advisoryHolderSeen: watch.advisoryHolderSeen, waitedForAccessExclusiveOnSnapshots: watch.sightings > 0,
        blockedOnlyByBlocker: watch.sightings > 0, singleMigrationSession: !watch.inconsistentPid,
        unexpectedWait: watch.unexpectedWait, waitingQueryIsScriptPrefix: watch.queryIsScriptPrefix,
        blockerDisturbed: watch.blockerDisturbed, foreignClientBackends: watch.foreignClients.size,
        observedWaitMs: observedWaitMs === null ? null : Math.round(observedWaitMs / 100) * 100,
        statementBoundMs: statementBoundMs === null ? null : Math.round(statementBoundMs / 100) * 100,
        candidateDurationMs: candidate.run.durationMs };

      // The blocker must still hold its lock in the SAME transaction: the
      // migration's wait ended without the lock ever being granted.
      const still = await one(blocker.client, SQL_BLOCKER_HELD, [snapshotsOid]);
      const blockerHeldThroughout = still.xact_start === held.xact_start && still.holds === true
        && !watch.blockerDisturbed && blocker.errors === 0;
      const quietAfterCandidate = await quiet('afterCandidate', [blockerPid]);
      const candidateRows = await ledger();
      const candidateSchema = await schemaDigest();
      const added = candidateRows.filter((row) => row.migration_name === FAILED_NAME);
      const carried = candidateRows.filter((row) => row.migration_name !== FAILED_NAME);
      const failedRow = added.length === 1 ? added[0] : null;
      const report = classifyCandidateReport(candidate.run, candidate.seen);
      const logsClass = failedRow === null ? 'absent'
        : failedRow.logs_null ? 'null'
          : failedRow.logs_lock_timeout && failedRow.logs_named ? 'names_migration_and_55P03' : 'other';
      const corroboration = { waitObserved: watch.sightings > 0, endedUngranted: blockerHeldThroughout,
        observedWaitMs: evidence.observation.observedWaitMs, statementBoundMs: evidence.observation.statementBoundMs,
        lockTimeoutMs: FAILED_LOCK_TIMEOUT_MS, statementTimeoutMs: FAILED_STATEMENT_TIMEOUT_MS,
        notKilled: !candidate.run.timedOut && candidate.run.signal === null };
      evidence.candidate = { report, logs: logsClass,
        lockFailure: report === 'REPORTED_P3018_55P03' ? 'DIRECT_SQLSTATE_55P03'
          : report === 'REPORTED_ABORTED_BLOCK_25P02' ? 'INFERRED_FROM_25P02_WITH_WAIT_AND_TIMING' : 'NONE',
        corroboration };
      evidence.ledger = { baselineRows: baselineRows.length, baselineDigest: baselineLedger,
        rowsAfterCandidate: candidateRows.length,
        carriedRowsUnchanged: sha256(JSON.stringify(carried)) === baselineLedger,
        failedRow: failedRow === null ? null : {
          checksumMatches: failedRow.checksum === FAILED_SHA256, finished: failedRow.finished_at !== null,
          rolledBack: failedRow.rolled_back_at !== null, appliedSteps: failedRow.applied_steps_count,
          started: failedRow.started_at !== null } };
      evidence.schema = { items: baselineSchema.items, baselineDigest: baselineSchema.digest,
        unchangedAfterCandidate: candidateSchema.digest === baselineSchema.digest };

      // The induction is valid only if every one of these holds.
      requireThat(cleanRun(candidate.run) && candidate.run.status !== 0 && candidate.group === 'gone',
        'HAW70_FAILROW_CANDIDATE_RUN');
      requireThat(watch.pollErrors === 0 && !watch.endedByDeadline && watch.sightings > 0 && !watch.inconsistentPid
        && !watch.unexpectedWait, 'HAW70_FAILROW_CANDIDATE_NOT_OBSERVED');
      requireThat(blockerHeldThroughout, 'HAW70_FAILROW_CANDIDATE_BLOCKER_RELEASED');
      requireThat(quietAfterCandidate, 'HAW70_FAILROW_NOT_QUIET_AFTERCANDIDATE');
      // The wait lasted about the 5 s lock timeout, and ended before the 15 s
      // statement timeout could have fired. The bound can never be below the
      // lock timeout if the lock timeout is what ended the wait.
      requireThat(observedWaitMs !== null && observedWaitMs >= MINIMUM_OBSERVED_WAIT_MS
        && statementBoundMs !== null && statementBoundMs >= FAILED_LOCK_TIMEOUT_MS
        && statementBoundMs < FAILED_STATEMENT_TIMEOUT_MS && corroboration.notKilled,
      'HAW70_FAILROW_CANDIDATE_WAIT_WINDOW');
      requireThat((report === 'REPORTED_P3018_55P03' && logsClass === 'names_migration_and_55P03')
        || (report === 'REPORTED_ABORTED_BLOCK_25P02' && logsClass === 'null'), 'HAW70_FAILROW_CANDIDATE_REPORT');
      requireThat(candidateRows.length === RELEASED_MIGRATIONS.count + 1 && failedRow !== null
        && failedRow.checksum === FAILED_SHA256 && failedRow.started_at !== null && failedRow.finished_at === null
        && failedRow.rolled_back_at === null && failedRow.applied_steps_count === 0
        && sha256(JSON.stringify(carried)) === baselineLedger, 'HAW70_FAILROW_CANDIDATE_LEDGER');
      requireThat(candidateSchema.digest === baselineSchema.digest, 'HAW70_FAILROW_CANDIDATE_SCHEMA');

      // -- Release the blocker and prove the scratch is quiet before the start.
      enter('release');
      const releasedBlocker = await releaseBlocker();
      evidence.cleanup.blockerRelease = releasedBlocker;
      requireThat(releasedBlocker.rolledBack === 'rolled_back' && releasedBlocker.closed === 'closed',
        'HAW70_FAILROW_RELEASE_BLOCKER');
      await requireQuiet('beforeReleasedStart', []);
      const failedRowsBefore = sha256(JSON.stringify(candidateRows));
      requireThat(sha256(JSON.stringify(await ledger())) === failedRowsBefore, 'HAW70_FAILROW_RELEASE_CHANGED');
      // The released source does not contain the failed directory: not in the
      // released commit, not on disk, and the staged inputs are unchanged.
      let failedDirectoryPresent = true;
      try { lstatSync(join(releasedRoot, 'prisma', 'migrations', FAILED_NAME)); } catch (error) {
        failedDirectoryPresent = error?.code !== 'ENOENT';
      }
      requireThat(!failedDirectoryPresent && !source.releasedNames.includes(FAILED_NAME), 'HAW70_FAILROW_RELEASED_HAS_FAILED');
      const restaged = staging.verifyHaw70ReleasedDeployInputs({ releasedCommit: RELEASED_COMMIT, appRoot: releasedRoot, tree });
      requireThat(restaged.migrations.treeDigest === RELEASED_MIGRATIONS.treeDigest, 'HAW70_FAILROW_RELEASED_STAGE');

      // -- ONE released start. No retry on any outcome.
      enter('releasedStart');
      const start = await deploy('releasedStart', releasedRoot, deployWindow(DEPLOY_CAP_MS.releasedStart));
      const outcome = classifyReleasedStart(start.run, start.seen);
      await requireQuiet('afterReleasedStart', []);
      const finalRows = await ledger();
      const finalSchema = await schemaDigest();
      const ledgerUnchanged = sha256(JSON.stringify(finalRows)) === failedRowsBefore;
      const schemaUnchanged = finalSchema.digest === baselineSchema.digest;
      evidence.ledger.unchangedAfterReleasedStart = ledgerUnchanged;
      evidence.schema.unchangedAfterReleasedStart = schemaUnchanged;
      evidence.releasedStart = { classification: outcome, failedListed: start.seen.failedList.length,
        namesOnlyFailedMigration: start.seen.failedList.length === 1 && start.seen.failedList[0] === FAILED_NAME };
      requireThat(start.group === 'gone', 'HAW70_FAILROW_RELEASED_START_LEFTOVER');
      requireThat(ledgerUnchanged && schemaUnchanged, 'HAW70_FAILROW_RELEASED_START_CHANGED');
      requireThat(outcome === 'REFUSED_P3009_NAMED' || outcome === 'STARTED_NO_PENDING', 'HAW70_FAILROW_RELEASED_START_UNRELATED');

      evidence.outcome = outcome;
      evidence.disposition = DISPOSITION[outcome];
      step = 'done';
      evidence.step = 'done';
    } catch (error) {
      primary = error instanceof Refusal ? error : new Refusal(`HAW70_FAILROW_STEP_${step.toUpperCase()}_${errorCode(error)}`);
      evidence.failure = primary.message;
      evidence.outcome = 'INVALID';
      evidence.disposition = null;
    } finally {
      // TEARDOWN, in dependency order, every step bounded and recorded, none
      // skipped by another's failure.
      const cleanup = evidence.cleanup;

      // 1. The observer loop, before its client is touched.
      cleanup.watcher = watcher === null ? 'never_started' : await joinWatcher(watcher, capped(TEARDOWN_CAP_MS.watcherJoin));

      // 2. Deploy processes: owned kills only, then /proc reads.
      cleanup.processes = await settleChildren(children, capped(TEARDOWN_CAP_MS.processes));

      // 3. The blocker: ROLLBACK once, then closed regardless.
      cleanup.blocker = blocker === null ? 'never_opened' : await releaseBlocker();

      // 4. Every other client except admin (the observer), closed or its own socket destroyed.
      const closed = {};
      for (const handle of clients) {
        if (handle === admin || handle === blocker) continue;
        closed[handle.label] = await closeClient(handle, capped(TEARDOWN_CAP_MS.clientClose));
      }
      cleanup.clients = closed;

      // 5. The scratch database. Dropped only on a receipt, a matching re-read
      // and no connected client session; ordinary DROP, never FORCE. Otherwise
      // left for the service teardown. Absence is read on every path.
      const scratchState = { createIssued: scratch.createIssued, createSucceeded: scratch.createSucceeded,
        owned: scratch.receipt !== null, action: 'none', absent: null };
      if (scratch.createIssued && !adminUsable()) {
        scratchState.action = 'left_for_service_teardown_admin_unusable';
      } else if (scratch.createIssued && scratch.receipt === null) {
        // CREATE never positively succeeded with a captured identity: looked for, never dropped.
        const seen = await within(() => admin.client.query(SQL_NAME_PRESENT, [scratch.name]),
          capped(TEARDOWN_CAP_MS.scratchRead));
        scratchState.absent = seen.ok ? seen.value.rows[0].n === 0 : null;
        scratchState.action = scratchState.absent === true ? 'never_created' : 'unverified_left_for_service_teardown';
      } else if (scratch.receipt !== null) {
        const holds = [];
        if (!(watcher === null || watcher.joined)) holds.push('watcher');
        if (!children.every((entry) => entry.group === 'gone')) holds.push('processes');
        if (!(blocker === null || cleanClose(blocker.closeResult))) holds.push('blocker');
        if (!(observer === null || cleanClose(observer.closeResult))) holds.push('observer');
        if (HARD_DEADLINE - Date.now() < TEARDOWN_CAP_MS.scratchRead * 2 + TEARDOWN_CAP_MS.scratchDrop) holds.push('deadline');
        if (holds.length > 0) {
          scratchState.action = `left_for_service_teardown_${holds.join('_')}`;
        } else {
          const recheck = await within(() => admin.client.query(SQL_SCRATCH_IDENTITY, [scratch.receipt.name]),
            capped(TEARDOWN_CAP_MS.scratchRead));
          const rows = recheck.ok ? recheck.value.rows : null;
          const same = rows !== null && rows.length === 1 && rows[0].oid === scratch.receipt.oid
            && rows[0].name === scratch.receipt.name && rows[0].owner === scratch.receipt.owner;
          if (rows !== null && rows.length === 0) {
            scratchState.action = 'unexpectedly_absent';
          } else if (!same) {
            scratchState.action = 'left_for_service_teardown_identity_unconfirmed';
          } else if (rows[0].client_sessions !== 0) {
            scratchState.action = 'left_for_service_teardown_sessions_connected';
          } else {
            const dropped = await within(() => admin.client.query(`DROP DATABASE "${scratch.receipt.name}"`),
              capped(TEARDOWN_CAP_MS.scratchDrop));
            scratchState.action = dropped.ok ? 'dropped' : `drop_${outcomeLabel(dropped)}_left_for_service_teardown`;
          }
        }
        const gone = await within(() => admin.client.query(SQL_SCRATCH_PRESENT, [scratch.receipt.name, scratch.receipt.oid]),
          capped(TEARDOWN_CAP_MS.scratchRead));
        scratchState.absent = gone.ok ? gone.value.rows[0].n === 0 : null;
      }
      cleanup.scratch = scratchState;

      // 6. The job database, roles and settings, read again on every path that read them first.
      if (untouchedBefore !== null) {
        if (adminUsable()) {
          const after = await within(() => readJobState(admin.client), capped(TEARDOWN_CAP_MS.untouched));
          cleanup.untouched = after.ok ? {
            jobSchema: after.value.jobSchema === untouchedBefore.jobSchema,
            jobLedger: after.value.jobLedger === untouchedBefore.jobLedger,
            roles: after.value.cluster.roles === untouchedBefore.cluster.roles,
            roleSettings: after.value.cluster.role_settings === untouchedBefore.cluster.role_settings,
            serverSettings: after.value.cluster.server_settings === untouchedBefore.cluster.server_settings,
          } : `unread_${outcomeLabel(after)}`;
        } else {
          cleanup.untouched = 'unread_admin_unusable';
        }
        evidence.untouched = cleanup.untouched;
      }

      // 7. The admin client, last.
      cleanup.admin = admin === null ? 'never_opened' : await closeClient(admin, capped(TEARDOWN_CAP_MS.clientClose));

      // 8. The stage: the node_modules link removed by itself first, so removal
      // can never reach the job's installed tree; then the owned directory.
      if (stageRoot !== null) {
        try {
          if (linkPath !== null && lstatOrNull(linkPath)?.isSymbolicLink()) unlinkSync(linkPath);
          rmSync(stageRoot, { recursive: true, force: true });
          cleanup.stage = realpathOrNull(stageRoot) === null && realpathOrNull(BACKEND_MODULES) !== null
            ? 'removed' : 'not_removed';
        } catch (error) {
          cleanup.stage = `failed_${errorCode(error)}`;
        }
      }

      // 9. Unexpected client errors, on any client, at any time.
      cleanup.clientErrors = Object.fromEntries(clients.map((handle) => [handle.label, handle.errors]));

      evidence.budget.elapsedMs = Date.now() - T0;
      evidence.budget.withinHardDeadline = Date.now() <= HARD_DEADLINE;

      // The verdict is settled BEFORE the evidence line, so the line never
      // shows an outcome that a cleanup, untouched or client check withdrew.
      const problems = [];
      if (!['never_started', 'joined'].includes(cleanup.watcher)) problems.push('watcher');
      if (cleanup.processes.uncertain !== 0 || cleanup.processes.killedInTeardown !== 0) problems.push('processes');
      if (cleanup.blocker !== 'never_opened' && !(['rolled_back', 'not_open'].includes(cleanup.blocker.rolledBack)
        && cleanClose(cleanup.blocker.closed))) problems.push('blocker');
      if (!Object.values(cleanup.clients).every(cleanClose)) problems.push('clients');
      if (scratchState.createIssued && !(scratchState.owned
        ? scratchState.action === 'dropped' && scratchState.absent === true
        : scratchState.action === 'never_created')) problems.push('scratch');
      if (untouchedBefore !== null && !(cleanup.untouched && typeof cleanup.untouched === 'object'
        && Object.values(cleanup.untouched).every((value) => value === true))) problems.push('untouched');
      if (cleanup.admin !== 'never_opened' && !cleanClose(cleanup.admin)) problems.push('admin');
      if (stageRoot !== null && cleanup.stage !== 'removed') problems.push('stage');
      if (Object.values(cleanup.clientErrors).some((count) => count !== 0)) problems.push('client_errors');
      if (!evidence.budget.withinHardDeadline) problems.push('deadline');
      cleanup.problems = problems;
      if (primary === null && problems.length > 0) {
        primary = new Refusal(`HAW70_FAILROW_CLEANUP_${problems.join('_').toUpperCase()}`);
      }
      if (primary === null && evidence.outcome !== 'REFUSED_P3009_NAMED' && evidence.outcome !== 'STARTED_NO_PENDING') {
        primary = new Refusal('HAW70_FAILROW_NO_VALID_OUTCOME');
      }
      if (primary !== null) {
        evidence.failure = primary.message;
        evidence.outcome = 'INVALID';
        evidence.disposition = null;
      }
      t.diagnostic(`HAW70_FAILROW_EVIDENCE ${JSON.stringify(evidence)}`);
    }

    // The primary failure, as recorded; cleanup problems never replace it.
    if (primary !== null) throw primary;
  });
