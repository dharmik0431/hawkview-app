/**
 * HAW-70, ONE PRISTINE-REFERENCE MEASUREMENT, VERIFICATION ONLY. NEVER MERGE.
 *
 * Why it exists. Run 50147638442 (job step 14) ended INVALID at the final
 * comparison: the trial's 2203 schema items equalled the registered job
 * database except relations (`c`) and constraints (`k`). That job database had
 * been used by the backend tests before (step 12), so it was never a proven
 * reference, and nothing ran after the mismatch. This file replaces that
 * reference with one it builds and proves itself, and keeps the job database
 * only for unchanged-state checks and a diagnostic comparison.
 *
 * TWO OWNED DATABASES, STRICTLY ONE AFTER THE OTHER, NEVER BOTH PRESENT.
 *   REFERENCE  `haw70_prref_<run>_<attempt>_<random>`, created blank from
 *              template0. The exact candidate c65467f `prisma migrate deploy`
 *              applies all 101 migrations once. Admitted only if two complete,
 *              quiet, identical captures show the full clean ledger (101
 *              finished rows in name order, none rolled back, no logs, steps
 *              >= 1, the staged checksums), a sound ledger table, no INVALID
 *              index, no NOT VALID constraint, the exact source index valid,
 *              per-object components that agree with the per-kind counts, and
 *              unchanged cluster roles; and only if every reference
 *              contamination control is refused for its own reason. Kept in
 *              memory only: digests, per-kind digests, the ledger rows, each
 *              table's row count and content digest, each sequence's state and
 *              the bounded per-object components (below). Then its client is
 *              closed, it is dropped with an ordinary DROP DATABASE (never
 *              FORCE) and its absence by name AND by OID is read back.
 *   TRIAL      `haw70_prtrial_<run>_<attempt>_<random>`, created blank from
 *              template0 only after that absence was read. Then, as in the
 *              sealed 374c11c6 design: the released 81; a released no-op; the
 *              genuine candidate failure under real ACCESS SHARE contention;
 *              the released start refusing with P3009 naming only the attempt;
 *              the exact admission with its controls. Only then is THE ONE
 *              RESOLVE TICKET issued, bound to the trial's name, OID and URL,
 *              never the reference's and never the job database's. Then the
 *              resolve; the ROLLBACK TIME ORDER enforced; the released start
 *              (nothing pending); the ordinary candidate deployment (all 20);
 *              the complete exact comparison with the pristine reference; the
 *              released and candidate final no-ops; the preserved attempt; the
 *              frozen-check mirrors. A comparison mismatch is recorded and the
 *              run CONTINUES through the no-ops, the attempt and the mirrors,
 *              so a divergence is never left without its later evidence.
 *
 * TRANSITION GUARDS. Before every create, Prisma step and resolve of an owned
 * database, and before the reference's drop, seven separately named conditions
 * are read and recorded: TARGET
 * (exactly the expected owned database: slot, name, OID, URL, prefix; never
 * the job database or the other slot's), OWNERSHIP (the catalog read just now,
 * by name OR OID: exactly the expected owned databases, never two), PROCESS
 * (no owned Prisma group alive, no observer loop running), BUDGET, CLEANUP
 * (nothing earlier left unreleased), FAILURE (nothing failed before) and ROLE
 * (the acting session is the registered role on the expected database; the
 * cluster role digests, always read on the same admin session, unchanged since
 * the start). Every Prisma spawn also re-checks that its URL addresses an owned
 * database and never the registered one. A RELEASE (the reference's in the
 * main path, either database's in the teardown) runs once per database, with
 * its own named checks (receipt, identity re-read, no connected session, no
 * live process, its clients closed, budget) but never FAILURE: it must also
 * run after a failure.
 *
 * ROLLBACK TIME ORDER, ENFORCED BEFORE ANY ORDINARY DEPLOY. Read on the
 * server after the resolve: rolled_back_at present, not before the attempt's
 * started_at, not before any other ledger event, not after the observation;
 * each as a server-side boolean AND a microsecond difference, which must agree.
 * Reversed or future times are MEASURED; a missing, unreadable, ambiguous or
 * self-contradicting record is INVALID. Its controls (reversed, reversed
 * against a later event, future, missing value, missing record, missing field,
 * non-numeric, contradicting, a second attempt row, a wrong event count, and
 * two positives) must all hold first.
 *
 * PER-OBJECT EVIDENCE, NEVER RAW DEFINITIONS. SQL_COMPONENTS returns, for every
 * item of the schema digest, its kind, its identity key, its SAFE fields raw
 * (catalog flags, positions, type names) and, for each SENSITIVE field (ACLs,
 * constraint, index and trigger definitions, defaults, function bodies,
 * configuration and ACLs, policy expressions and roles), only a server-side
 * sha256. This file keys every sha256 with a random per-run HMAC key that is
 * never printed, so a printed value cannot be reversed by dictionary, and
 * prints only its first 16 hex digits. Counts (ACL entries, policy roles, a
 * default's presence) are printed. Names are printed only for objects the
 * pristine reference holds (they come from the candidate's own migrations);
 * an object only another database holds is printed as `#` and a keyed digest
 * of its name. Grants, principals, definitions and row data are never printed.
 *
 * WHAT A RESULT MEANS. One of four classes:
 *   ADVANCED_WITH_PRESERVED_ATTEMPT_MATCHING_PRISTINE  every stage happened
 *       and was proved, and the trial equals the pristine reference
 *       completely: schema digest and item count, every kind's digest and
 *       positionless digest, every object's components, the data digest with
 *       every table and sequence, the finished ledger (plus exactly the one
 *       preserved attempt) and the trial's structure. A FIXTURE RESULT: not a
 *       rollout, revert or recovery proof; it authorises nothing; and the
 *       frozen exact-history, observer and reconciliation checks WOULD REJECT
 *       its history (mirrored, never executed; see `gates`).
 *   MEASURED             Prisma or PostgreSQL itself refused at a named stage,
 *       or the rollback times were reversed, with the state proved.
 *   MEASURED_DIVERGENCE  a valid pristine reference and a valid trial,
 *       every control held, every comparison instrument consistent, every
 *       later stage held (both final no-ops, the preserved attempt, the
 *       mirrors), and the two are not equal. The differences are listed per
 *       object and field; a later stage's own failure decides the class
 *       instead, with the recorded comparison kept.
 *   INVALID              anything that does not establish the question: a
 *       precondition, guard, control, reference, budget, cleanup or client
 *       failure, or a comparison instrument that disagrees with itself (a
 *       digest unequal while every component is equal, or the reverse).
 * The last three fail the test. A green test is NOT a release proof
 * (`releaseProof` is always false). Nothing is retried to turn a result green.
 *
 * WHERE IT MAY RUN. The registered disposable service of `Required quality
 * gates`, job `backend-quality`, step `Backend standalone script tests` (`node
 * --test scripts/*.test.mjs`), on an explicit `workflow_dispatch` with
 * `migration_profile=fresh`, at an inactive never-merge child whose only
 * parent is c65467f and whose only change adds this one file. Context, source,
 * pins and the registered connection string are checked before any module
 * beyond node builtins is imported and before any connection opens. Written:
 * only the two owned databases (CREATE and ordinary DROP, issued on the
 * registered connection) and, inside the trial, the blocker's LOCK and
 * Prisma's own writes. The job database is only read.
 *
 * RESOURCE AND DEADLINE POLICY. 374c11c6's, extended to two owned databases:
 * owned only on a positive receipt (CREATE returned and name, owner and OID
 * read back); released by the least forceful bounded action; uncertain means
 * left alone for GitHub's service teardown and the run is INVALID. No session
 * is terminated or cancelled, no DROP ... WITH (FORCE), and only owned process
 * groups are signalled, only on a window running out and only while their
 * leader is unreaped. See DEADLINES.
 *
 * EVIDENCE, RECONSTRUCTIBLE. Diagnostic lines, each part carrying the digest
 * of its whole set so the parts can be checked rejoined:
 *   HAW70_PRTRIAL_REFERENCE_LEDGER    the 101 raw reference ledger rows;
 *   HAW70_PRTRIAL_PRISTINE_COMPONENTS every pristine component record
 *                                     [kind, key, safe, keyed, counts, item];
 *   HAW70_PRTRIAL_HISTORY_BASELINE    the 81 raw trial baseline rows;
 *   HAW70_PRTRIAL_EVIDENCE            one line: classes, guards, controls,
 *     counts, digests, each trial stage's complete row delta, the comparison
 *     totals and bounded differences, the job-database diagnostic (labelled
 *     DIAGNOSTIC_ONLY), the executed gates and, separately, the mirrored
 *     frozen checks (labelled MIRROR_NOT_EXECUTED).
 * No URL, host, database name, credential, raw Prisma output, raw database
 * error, log text, row data, grant, principal or definition.
 */

import { spawn, spawnSync } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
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
const THIS_PATH = 'backend/scripts/haw70-pristine-reference-failed-attempt-trial.test.mjs';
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

/**
 * The only Prisma commands this file can spawn, as frozen argument lists.
 * `resolve` is exactly `--rolled-back` for the one failed name. There is no
 * `--applied` entry and no other way to build an argument list.
 * Read from the pinned cli.js (5fc5393f): `migrate resolve` parses
 * --rolled-back, --config and --schema, calls the engine's
 * markMigrationRolledBack for that name, and on success writes
 * "\nMigration <name> marked as rolled back.\n" to stdout, uncoloured.
 */
const PRISMA_COMMANDS = Object.freeze({
  deploy: Object.freeze(['migrate', 'deploy']),
  resolve: Object.freeze(['migrate', 'resolve', '--rolled-back', FAILED_NAME]),
});
const RESOLVE_SUCCESS_TEXT = `Migration ${FAILED_NAME} marked as rolled back.`;

/**
 * The index the candidate builds CONCURRENTLY (20261109150100). Its file says
 * that an INVALID copy means stop; the final schema must hold it valid.
 */
const EXACT_SOURCE_INDEX = 'tenant_health_snapshots_exact_source_key';

/**
 * FROZEN CHECKS THIS FILE MIRRORS AND NEVER IMPORTS OR CALLS. Each file is
 * bound by blob id at c65467f (and so at the child), and each cited line range
 * by the sha256 of its exact text ('\n'-joined, no trailing newline).
 */
const FROZEN_SOURCES = Object.freeze({
  witness: Object.freeze({ path: 'backend/scripts/haw70-upgrade-witness.ts',
    blob: '589089843de016c4892524611c0ca6dfcb97e501' }),
  runner: Object.freeze({ path: 'backend/scripts/haw70-upgrade-runner.ts',
    blob: '22b3d7d0996b5aa9319fa501d2b59ce9f2362cde' }),
  reconciliation: Object.freeze({ path: 'backend/src/tenants/tenant-health-historical-reconciliation.ts',
    blob: '7929d3ab3fe5769790093ebd50ba858872d5e1b6' }),
  reconciliationDoc: Object.freeze({ path: 'backend/docs/haw70-historical-reconciliation.md',
    blob: 'b649bf9c81606aeb4c2f3ef64096ca06183b3396' }),
  exactSourceIndex: Object.freeze({
    path: 'backend/prisma/migrations/20261109150100_tenant_health_exact_source_index/migration.sql' }),
});
const FROZEN_LINES = Object.freeze([
  // assertExactHistory: count 478, duplicate 480, rolled back 487, steps 488.
  { source: 'witness', from: 475, to: 493, sha256: 'd86a611b95f26a1226dd370d2f593f1954d7d8020852e8f7ca2799a11ed5ceea' },
  { source: 'witness', from: 501, to: 509, sha256: 'f325380f01bedbe756149183f9db87c39425df259b5d6127b075993bd459957f' },
  { source: 'witness', from: 520, to: 526, sha256: '91695ba30ca0da5ed294af8580a2c18f256be275ad462d87b39d391200dc4ffb' },
  // Boundary observer coverage: rolled back 1485, insert while open 1487, order 1490, final 1499.
  { source: 'witness', from: 1483, to: 1500, sha256: '16a35b7a67752f004421d3c25b48563461f7c51e5a35c8ac8ff23f4cfd719400' },
  // The witness's own history query, used verbatim below as SQL_WITNESS_HISTORY.
  { source: 'witness', from: 133, to: 140, sha256: 'a2d1b1b7d4810a9e90880b38141c3d02bd3754679390e94ec2c9ce4a085f9901' },
  // The clean-upgrade checks: baseline 490-493, candidate 569-573.
  { source: 'runner', from: 490, to: 493, sha256: 'deb80c9d48b3e875bfbc0aac6b80ec4e033e85b1c1039d4ca584bb735ae995ee' },
  { source: 'runner', from: 569, to: 573, sha256: '5088a9a1807afa1939308eb07a79eb47b07f3d9f543e022293c99bb710d7ae04' },
  // The unused experimental generation: header 4-6, pinned list 36-51, check 144-147.
  { source: 'reconciliation', from: 4, to: 6, sha256: '6573f44b806e8582ed619b83afb33ea780d1acea2207496db4377bd1d30afbbe' },
  { source: 'reconciliation', from: 36, to: 51, sha256: '8292118f30b0959d01af0c237034c598d927235d8f4ef24552a17d789d5eb0b6' },
  { source: 'reconciliation', from: 144, to: 147, sha256: 'dafc64623ac46fea2a90238b086bae56d9ae512044d168c120ec54856fed430c' },
  { source: 'reconciliationDoc', from: 50, to: 50, sha256: '1aafc07cd45a6fb2d996b44ff084d15dcc3267ef240aed63007f399941273404' },
  // The concurrent index's stop rule.
  { source: 'exactSourceIndex', from: 5, to: 6, sha256: '608ba69f44906d20f004c17148ecc47fd7fe6580b7159366b2fa94a1c46340c3' },
].map((entry) => Object.freeze(entry)));

/** reconciliation.ts 37-50, transcribed; requireSource re-parses those lines and requires equality. */
const RECONCILIATION_MIGRATIONS = Object.freeze([
  ['20261109150000_tenant_health_source_authority_foundation', 'ce0df409a71bcaae640557748e4b023fce897b12ed3859472bb6693b14dc06c7'],
  ['20261109150100_tenant_health_exact_source_index', '426dab1e008e8188fa5c7196ab1a571bc8442712512b00a48f66d81e81622646'],
  ['20261109150200_tenant_health_attach_source_key', '6b84872e74f195bca528c22e2eca3e06bf1c7cc9f3778a0cd8669962fc058635'],
  ['20261109150300_tenant_health_source_authority_table', '8e1f5a41f44e157628bbae851511e34e4e3da8d6193ea257b57c0871cc2364b3'],
  ['20261109150400_tenant_health_source_authority_backfill', 'ca7d4907b2db96076209b305442ae59ce234b85c9912ad48438281114b4a4917'],
  ['20261109150500_tenant_health_snapshot_constraint_validation', '7ff0babbe4bfbaa61ecc9233d96cbd5ecbe0b95cbaab2c29b62ac12346566f70'],
  ['20261113021500_tenant_health_tenant_deletion_tombstone', 'e8ea4e1eed85ba0b46aa2d6be3f978c24093c4b8331022318deb79ea9b84f127'],
  ['20261113031300_tenant_health_audit_source_revision', 'db6114320d6967d3366987b5730c3ae2ca849dd3dbe50fba5df754eb04188f3b'],
  ['20261113144000_tenant_health_authority_on_tenant_insert', '9c77445aab00277ef70415316aae8e5435c07adf7f7fa2bb982826ff02131ee2'],
  ['20261113170000_tenant_health_reconciliation_marker', '7ae8fb81a1ca8d7f4ef2b20c6d65ffd3fbd47836519f742485a9a7dc1fafec2e'],
  ['20261203120000_tenant_health_fold_headroom_floor', '2715ecbcb858e39e719c0c661065506b276f781cd64088ba5d6c2454bff1496b'],
].map((pair) => Object.freeze(pair)));

/** The two owned databases' name prefixes, and the one shape either name may have. */
const REFERENCE_PREFIX = 'haw70_prref_';
const TRIAL_PREFIX = 'haw70_prtrial_';
const OWNED_NAME = /^haw70_(prref|prtrial)_[0-9]{6,20}_[1-9][0-9]{0,3}_[0-9a-f]{16}$/;
/** The registered connection string up to its database name: every owned URL is this plus an owned name. */
const REGISTERED_BASE = REGISTERED_CONNECTION.slice(0, -REGISTERED_DATABASE.length);

/** Per-object evidence bounds. The 50147638442 schema had 2203 items. */
const COMPONENT_CAP = 6_000;
const DIFFERENCES_PER_KIND = 40;
const COMPONENTS_PER_LINE = 100;
const KEYED_DIGEST_HEX = 16;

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
// candidate deploy's settle bound; every capture as a whole by CAPTURE_CAP_MS;
// teardown waits by TEARDOWN_CAP_MS and HARD_DEADLINE.
//
// A step that starts just before WORK_DEADLINE can run past it by at most the
// sum of its own bounds. Every transition guard adds at most 27 s (one admin
// statement, 15, and one identity read, 12). The longest step is the trial's
// candidate failure step: 374c11c6's 97 s plus its guard, 124 s. Every
// reference step is shorter: create 91 (guard 27, CREATE 15, receipt 15,
// connect 10, identity and bypass 24); deploy 71.3 (guard 27, settle 10,
// group 5.2, quiet 29.1); each reference read 74.1 (capture 30, quiet 29.1,
// an admin read 15); drop 80 (guard 27, close 5, re-read 16, drop 16, state
// 16); the job-database diagnostic 38 (capture 30, rollback 8). The teardown caps
// sum to 172 s (watcher 15, processes 20, blocker rollback 8, three client
// closes 15; for the one owned database that can still be present, its
// re-read 16, drop 16 and absence read 16; one final state read for both
// slots and leftovers 16; untouched 45; admin close 5). The 300 s between the
// deadlines covers 124 + 172 = 296. TEST_TIMEOUT_MS is only a backstop above
// HARD_DEADLINE. The job's own timeout is 25 minutes, shared. Measured for
// comparison: 50147638442's whole fixture took 23 s.
//
// The resolve is never started unless RESOLVE_PREREQUISITE_WORK_MS of work
// time is left: the minimum windows of every later Prisma step plus typical
// reads, guards and the final comparison. That avoids starting a resolve that
// obviously cannot be followed; it is not a guarantee. If the budget still
// runs out after the resolve, the run is INVALID with the resolved history
// recorded, and the trial is dropped like any other owned database.
// ---------------------------------------------------------------------------

const TEST_TIMEOUT_MS = 650_000;
const HARD_BUDGET_MS = 600_000;
const WORK_BUDGET_MS = 300_000;
const DEPLOY_CAP_MS = Object.freeze({ reference: 120_000, baseline: 120_000, noop: 60_000, candidate: 45_000,
  releasedStart: 60_000, resolve: 60_000, releasedAfterResolve: 60_000, candidateFull: 120_000, releasedNoop: 60_000,
  candidateNoop: 60_000 });
const MINIMUM_DEPLOY_WINDOW_MS = 20_000;
/** A full deployment builds an index concurrently and validates constraints: never a short window. */
const MINIMUM_FULL_DEPLOY_WINDOW_MS = 60_000;
/** resolve 20 + released 20 + full candidate 60 + two no-ops 40 minimum windows, plus 25 s of reads and guards. */
const RESOLVE_PREREQUISITE_WORK_MS = 165_000;
/** What a transition that only reads, creates or drops must still have left. */
const MINIMUM_TRANSITION_WORK_MS = 10_000;
const CAPTURE_CAP_MS = 30_000;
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
  clientClose: 5_000, ownedRead: 16_000, ownedDrop: 16_000, untouched: 45_000, diagnosticRollback: 8_000 });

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
    this.name = 'Haw70PrtrialRefusal';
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
  requireThat(ms >= MINIMUM_GIT_WINDOW_MS, 'HAW70_PRTRIAL_BUDGET_GIT');
  return ms;
}
function git(args, { encoding = 'utf8' } = {}) {
  const result = spawnSync('/usr/bin/git', ['-C', REPO_ROOT, ...args],
    { encoding, timeout: gitTimeout(), maxBuffer: 16 * 1024 * 1024 });
  if (result.error || result.status !== 0) refuse(`HAW70_PRTRIAL_GIT_${String(args[0]).toUpperCase()}`);
  return result.stdout;
}
/** The reused staging module's Git reader, under the same bound. It may run /usr/bin/git and nothing else. */
function boundedGitSpawnSync(command, args, options) {
  requireThat(command === '/usr/bin/git', 'HAW70_PRTRIAL_STAGE_SPAWN');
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
  requireThat(process.platform === 'linux', 'HAW70_PRTRIAL_CONTEXT_PLATFORM');
  requireThat(/^v22\./.test(process.version), 'HAW70_PRTRIAL_CONTEXT_NODE');
  for (const key of Object.keys(env)) {
    if (FORBIDDEN_PREFIX.test(key) || FORBIDDEN_EXACT.test(key)
      || (/DATABASE_URL$/i.test(key) && key !== 'DATABASE_URL')) {
      requireThat(env[key] === undefined, 'HAW70_PRTRIAL_CONTEXT_FORBIDDEN_VARIABLE');
    }
  }
  const hawkviewKeys = Object.keys(env).filter((key) => /^HAWKVIEW_/i.test(key)).sort(byPath);
  requireThat(hawkviewKeys.join(',') === JOB_HAWKVIEW_KEYS.join(','), 'HAW70_PRTRIAL_CONTEXT_STEP');
  for (const key of JOB_HAWKVIEW_KEYS) requireThat(env[key] === '1', 'HAW70_PRTRIAL_CONTEXT_STEP');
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
  for (const [key, value] of Object.entries(required)) requireThat(env[key] === value, 'HAW70_PRTRIAL_CONTEXT_RUNNER');
  requireThat(typeof env.GITHUB_SHA === 'string' && /^[0-9a-f]{40}$/.test(env.GITHUB_SHA), 'HAW70_PRTRIAL_CONTEXT_SHA');
  requireThat(env.GITHUB_WORKFLOW_SHA === env.GITHUB_SHA, 'HAW70_PRTRIAL_CONTEXT_SHA');
  requireThat(env.GITHUB_SHA !== CANDIDATE_COMMIT && env.GITHUB_SHA !== RELEASED_COMMIT, 'HAW70_PRTRIAL_CONTEXT_SHA');
  requireThat(typeof env.GITHUB_RUN_ID === 'string' && /^[0-9]{6,20}$/.test(env.GITHUB_RUN_ID), 'HAW70_PRTRIAL_CONTEXT_RUN');
  requireThat(typeof env.GITHUB_RUN_ATTEMPT === 'string' && /^[1-9][0-9]{0,3}$/.test(env.GITHUB_RUN_ATTEMPT),
    'HAW70_PRTRIAL_CONTEXT_RUN');
  requireThat(typeof env.GITHUB_REF === 'string' && /^refs\/heads\/[A-Za-z0-9._\/-]+$/.test(env.GITHUB_REF),
    'HAW70_PRTRIAL_CONTEXT_REF');
  requireThat(env.GITHUB_REF !== 'refs/heads/main', 'HAW70_PRTRIAL_CONTEXT_REF');
  requireThat(env.GITHUB_WORKFLOW_REF === `${REPOSITORY}/.github/workflows/quality-gates.yml@${env.GITHUB_REF}`,
    'HAW70_PRTRIAL_CONTEXT_REF');
  requireThat(env.DATABASE_URL === REGISTERED_CONNECTION, 'HAW70_PRTRIAL_CONTEXT_TARGET');
  requireThat(REGISTERED_CONNECTION.endsWith(`/${REGISTERED_DATABASE}`), 'HAW70_PRTRIAL_CONTEXT_TARGET');

  // The standalone step's environment does not carry the dispatch input, so it
  // is read from the event payload the runner wrote. It must be explicit.
  requireThat(typeof env.GITHUB_EVENT_PATH === 'string' && isAbsolute(env.GITHUB_EVENT_PATH),
    'HAW70_PRTRIAL_CONTEXT_EVENT');
  const stat = lstatOrNull(env.GITHUB_EVENT_PATH);
  requireThat(stat !== null && stat.isFile() && stat.size > 0 && stat.size < 1024 * 1024, 'HAW70_PRTRIAL_CONTEXT_EVENT');
  let event = null;
  try { event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')); } catch { event = null; }
  requireThat(Boolean(event) && typeof event === 'object', 'HAW70_PRTRIAL_CONTEXT_EVENT');
  requireThat(Boolean(event.inputs) && typeof event.inputs === 'object'
    && event.inputs.migration_profile === 'fresh', 'HAW70_PRTRIAL_CONTEXT_PROFILE');
  requireThat(event.ref === env.GITHUB_REF, 'HAW70_PRTRIAL_CONTEXT_EVENT');
  requireThat(event.repository?.full_name === REPOSITORY, 'HAW70_PRTRIAL_CONTEXT_EVENT');

  // This file runs from the checked-out workspace, in the step's directory.
  requireThat(typeof env.GITHUB_WORKSPACE === 'string'
    && samePath(env.GITHUB_WORKSPACE, REPO_ROOT), 'HAW70_PRTRIAL_CONTEXT_WORKSPACE');
  requireThat(samePath(process.cwd(), BACKEND_ROOT), 'HAW70_PRTRIAL_CONTEXT_WORKSPACE');
  // Group membership is read from /proc; without it no deploy may start.
  requireThat(lstatOrNull('/proc/self/stat') !== null, 'HAW70_PRTRIAL_CONTEXT_PROC');
  return Object.freeze({ head: env.GITHUB_SHA, runId: env.GITHUB_RUN_ID, runAttempt: env.GITHUB_RUN_ATTEMPT });
}

// ---------------------------------------------------------------------------
// 2. SOURCE. The never-merge child, both commits and the toolchain, from Git.
// ---------------------------------------------------------------------------

function requireSource(context) {
  requireThat(samePath(gitLine(['rev-parse', '--show-toplevel']), REPO_ROOT), 'HAW70_PRTRIAL_SOURCE_REPOSITORY');
  requireThat(gitLine(['rev-parse', '--is-shallow-repository']) === 'false', 'HAW70_PRTRIAL_SOURCE_SHALLOW');
  requireThat(gitLine(['for-each-ref', '--format=%(refname)', 'refs/replace/']) === '', 'HAW70_PRTRIAL_SOURCE_REPLACE');

  // The child: HEAD is the dispatched commit, its only parent is the frozen
  // candidate, and its only change is the addition of this file.
  const head = gitLine(['rev-parse', '--verify', 'HEAD^{commit}']);
  requireThat(head === context.head, 'HAW70_PRTRIAL_SOURCE_HEAD');
  requireThat(gitLine(['rev-list', '--parents', '-n', '1', head]) === `${head} ${CANDIDATE_COMMIT}`,
    'HAW70_PRTRIAL_SOURCE_PARENT');
  requireThat(gitLine(['rev-parse', '--verify', `${CANDIDATE_COMMIT}^{tree}`]) === CANDIDATE_TREE,
    'HAW70_PRTRIAL_SOURCE_CANDIDATE_TREE');
  requireThat(gitLine(['rev-parse', '--verify', `${RELEASED_COMMIT}^{tree}`]) === RELEASED_TREE,
    'HAW70_PRTRIAL_SOURCE_RELEASED_TREE');
  const ancestry = spawnSync('/usr/bin/git', ['-C', REPO_ROOT, 'merge-base', '--is-ancestor', RELEASED_COMMIT,
    CANDIDATE_COMMIT], { timeout: gitTimeout() });
  requireThat(!ancestry.error && ancestry.status === 0, 'HAW70_PRTRIAL_SOURCE_ANCESTRY');
  const changed = git(['diff-tree', '-r', '-z', '--no-renames', '--name-status', CANDIDATE_COMMIT, head])
    .split('\0').filter(Boolean);
  requireThat(changed.length === 2 && changed[0] === 'A' && changed[1] === THIS_PATH, 'HAW70_PRTRIAL_SOURCE_DIFF');
  requireThat(relative(REPO_ROOT, THIS_FILE).split(sep).join('/') === THIS_PATH, 'HAW70_PRTRIAL_SOURCE_SELF');
  requireThat(gitBlobId(readFileSync(THIS_FILE)) === blobAt(head, THIS_PATH), 'HAW70_PRTRIAL_SOURCE_SELF');

  // Pinned inputs at both commits, and the reused modules' running bytes.
  for (const [commit, blobs] of Object.entries(PINNED_BLOBS)) {
    for (const [path, id] of Object.entries(blobs)) requireThat(blobAt(commit, path) === id, 'HAW70_PRTRIAL_SOURCE_PIN');
  }
  for (const path of REUSED_MODULES) {
    const id = PINNED_BLOBS[CANDIDATE_COMMIT][path];
    requireThat(blobAt(head, path) === id, 'HAW70_PRTRIAL_SOURCE_MODULE');
    requireThat(gitBlobId(readFileSync(join(REPO_ROOT, path))) === id, 'HAW70_PRTRIAL_SOURCE_MODULE');
  }

  // The released start's own migration step, read from the released blobs.
  const releasedDockerfile = blobBytes(PINNED_BLOBS[RELEASED_COMMIT]['backend/Dockerfile']).toString('utf8');
  requireThat(releasedDockerfile.split('\n').filter((line) => line.startsWith('CMD ')).join('\n')
    === RELEASED_START_COMMAND, 'HAW70_PRTRIAL_SOURCE_RELEASED_START');
  const releasedPackage = JSON.parse(blobBytes(PINNED_BLOBS[RELEASED_COMMIT]['backend/package.json']).toString('utf8'));
  requireThat(releasedPackage.scripts?.['db:migrate:deploy'] === 'prisma migrate deploy',
    'HAW70_PRTRIAL_SOURCE_RELEASED_START');

  // The 81 released migrations, all carried unchanged by the candidate, plus
  // exactly the 20 candidate-only directories.
  const released = lsTree(RELEASED_COMMIT, [MIGRATIONS_PREFIX]);
  const candidate = lsTree(CANDIDATE_COMMIT, [MIGRATIONS_PREFIX]);
  const releasedNames = migrationNames(released);
  const candidateNames = migrationNames(candidate);
  requireThat(releasedNames.length === RELEASED_MIGRATIONS.count, 'HAW70_PRTRIAL_SOURCE_RELEASED_MIGRATIONS');
  requireThat(candidateNames.length === CANDIDATE_MIGRATIONS.count, 'HAW70_PRTRIAL_SOURCE_CANDIDATE_MIGRATIONS');
  const candidateById = new Map(candidate.map((entry) => [entry.path, entry.id]));
  for (const entry of released) {
    requireThat(candidateById.get(entry.path) === entry.id, 'HAW70_PRTRIAL_SOURCE_CARRIED');
  }
  const candidateOnly = candidateNames.filter((name) => !releasedNames.includes(name));
  requireThat(candidateOnly.join(',') === CANDIDATE_ONLY.join(','), 'HAW70_PRTRIAL_SOURCE_CANDIDATE_ONLY');
  requireThat(!releasedNames.includes(FAILED_NAME), 'HAW70_PRTRIAL_SOURCE_FAILED_NOT_RELEASED');
  requireThat(candidateById.get(`${MIGRATIONS_PREFIX}${FAILED_NAME}/migration.sql`) === FAILED_BLOB,
    'HAW70_PRTRIAL_SOURCE_FAILED_BLOB');
  const failedScript = blobBytes(FAILED_BLOB);
  requireThat(gitBlobId(failedScript) === FAILED_BLOB && sha256(failedScript) === FAILED_SHA256,
    'HAW70_PRTRIAL_SOURCE_FAILED_BLOB');
  const failedText = failedScript.toString('utf8');
  requireThat(failedText.includes("SET LOCAL lock_timeout = '5s';")
    && failedText.includes("SET LOCAL statement_timeout = '15s';")
    && failedText.includes('ALTER TABLE "tenant_health_snapshots"'), 'HAW70_PRTRIAL_SOURCE_FAILED_BLOB');
  // Prisma applies pending migrations in name order, so the failed one must be
  // the first candidate-only name.
  requireThat([...CANDIDATE_ONLY].sort(byPath)[0] === FAILED_NAME, 'HAW70_PRTRIAL_SOURCE_FAILED_ORDER');

  // The installed toolchain the job's `npm ci` produced from the pinned lock.
  requireThat(readVersion(join(BACKEND_MODULES, 'prisma', 'package.json')) === PRISMA_VERSION,
    'HAW70_PRTRIAL_SOURCE_PRISMA');
  requireThat(readVersion(join(BACKEND_MODULES, '@prisma', 'engines', 'package.json')) === PRISMA_VERSION,
    'HAW70_PRTRIAL_SOURCE_PRISMA');
  requireThat(readVersion(join(BACKEND_MODULES, '@prisma', 'engines-version', 'package.json'))
    === PRISMA_ENGINES_VERSION, 'HAW70_PRTRIAL_SOURCE_PRISMA');
  requireThat(sha256(readFileSync(CLI_ENTRY)) === PRISMA_INDEX_SHA256, 'HAW70_PRTRIAL_SOURCE_PRISMA');
  requireThat(sha256(readFileSync(join(BACKEND_MODULES, 'prisma', 'build', 'cli.js'))) === PRISMA_CLI_SHA256,
    'HAW70_PRTRIAL_SOURCE_PRISMA');
  requireThat(readVersion(join(BACKEND_MODULES, 'pg', 'package.json')) === PG_VERSION, 'HAW70_PRTRIAL_SOURCE_PG');
  // The platform engine is downloaded at install, so it is recorded, not pinned.
  const engines = readdirSync(join(BACKEND_MODULES, '@prisma', 'engines'))
    .filter((name) => /^schema-engine-[A-Za-z0-9._-]+$/.test(name)).sort(byPath)
    .map((name) => ({ file: name, sha256: sha256(readFileSync(join(BACKEND_MODULES, '@prisma', 'engines', name))) }));
  // Present before the first deploy, so the CLI never reaches for a download.
  requireThat(engines.length >= 1, 'HAW70_PRTRIAL_SOURCE_ENGINE');

  // The frozen checks this file mirrors: the same blobs at c65467f and at the
  // child, every cited line range by digest, the witness's history query
  // verbatim and the reconciliation's eleven pinned (name, checksum) pairs.
  const frozenText = {};
  for (const [key, entry] of Object.entries(FROZEN_SOURCES)) {
    const id = blobAt(CANDIDATE_COMMIT, entry.path);
    requireThat(entry.blob === undefined || id === entry.blob, 'HAW70_PRTRIAL_SOURCE_FROZEN');
    requireThat(blobAt(head, entry.path) === id, 'HAW70_PRTRIAL_SOURCE_FROZEN');
    frozenText[key] = blobBytes(id).toString('utf8').split('\n');
  }
  for (const range of FROZEN_LINES) {
    const text = frozenText[range.source].slice(range.from - 1, range.to).join('\n');
    requireThat(sha256(Buffer.from(text, 'utf8')) === range.sha256, 'HAW70_PRTRIAL_SOURCE_FROZEN_LINES');
  }
  const witnessText = frozenText.witness.join('\n');
  const historyStart = witnessText.indexOf('history: `');
  const historyEnd = historyStart < 0 ? -1 : witnessText.indexOf('`', historyStart + 'history: `'.length);
  requireThat(historyStart >= 0 && historyEnd > historyStart
    && witnessText.slice(historyStart + 'history: `'.length, historyEnd) === SQL_WITNESS_HISTORY,
  'HAW70_PRTRIAL_SOURCE_WITNESS_HISTORY');
  const pinnedPairs = frozenText.reconciliation.slice(36, 50).join('\n')
    .match(/\['[0-9]{14}_[a-z0-9_]+', '[0-9a-f]{64}'\]/g) ?? [];
  requireThat(pinnedPairs.length === RECONCILIATION_MIGRATIONS.length
    && pinnedPairs.every((pair, index) => pair
      === `['${RECONCILIATION_MIGRATIONS[index][0]}', '${RECONCILIATION_MIGRATIONS[index][1]}']`),
  'HAW70_PRTRIAL_SOURCE_RECONCILIATION_LIST');
  requireThat(RECONCILIATION_MIGRATIONS[0][0] === FAILED_NAME && RECONCILIATION_MIGRATIONS[0][1] === FAILED_SHA256,
    'HAW70_PRTRIAL_SOURCE_RECONCILIATION_LIST');

  return Object.freeze({ head, failedScript, failedText, releasedNames, engines });
}

// ---------------------------------------------------------------------------
// 3. SQL. Read-only catalog queries. The only writes are CREATE DATABASE and
// an ordinary DROP DATABASE of the two owned databases (issued on the
// registered connection; neither writes the job database's contents), the
// blocker's LOCK inside its own transaction in the trial, and Prisma's own
// writes from section 5's spawns. "Scratch" below means whichever owned
// database is current. Every capture runs in a REPEATABLE READ READ ONLY
// transaction. In every digest expression each operand of `||` is text:
// catalog "char", boolean, integer, real, name, oid[] and aclitem[] values are
// cast with an explicit `::text`, so no operator resolution is left to
// PostgreSQL.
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

/**
 * The guard's catalog state in ONE statement on the admin session: each owned
 * slot present by name OR OID (NULL parameters match nothing), every database
 * carrying either owned prefix, and the cluster role digests of
 * SQL_ROLES_DIGEST. Role digests are only ever compared with reads from this
 * same session, because `server_settings` can differ per connected database.
 */
const SQL_GUARD_STATE = String.raw`
  SELECT g.reference, g.trial, g.prefixed, r.roles, r.role_settings, r.server_settings
  FROM (SELECT
    (SELECT count(*)::int FROM pg_database WHERE datname = $1::text OR oid = $2::oid) AS reference,
    (SELECT count(*)::int FROM pg_database WHERE datname = $3::text OR oid = $4::oid) AS trial,
    (SELECT count(*)::int FROM pg_database
      WHERE datname LIKE 'haw70\_prref\_%' OR datname LIKE 'haw70\_prtrial\_%') AS prefixed) g
  CROSS JOIN (${SQL_ROLES_DIGEST}) r`;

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

/**
 * Every ledger row, RAW: every column as text plus the row's physical identity
 * (xmin, ctid). `logs` is reduced to a digest and two substring tests and is
 * never returned. Equal xmin and ctid mean the tuple was not rewritten.
 */
const SQL_HISTORY_RAW = `
  SELECT id::text AS id, migration_name::text AS migration_name, checksum::text AS checksum,
         started_at::text AS started_at, finished_at::text AS finished_at, rolled_back_at::text AS rolled_back_at,
         applied_steps_count::text AS steps,
         logs IS NULL AS logs_null,
         CASE WHEN logs IS NULL THEN NULL ELSE encode(sha256(convert_to(logs, 'UTF8')), 'hex') END AS logs_digest,
         coalesce(strpos(logs, '55P03') > 0, false) AS logs_lock_timeout,
         coalesce(strpos(logs, $1::text) > 0, false) AS logs_named,
         xmin::text AS xmin, ctid::text AS ctid,
         coalesce(rolled_back_at IS NOT NULL AND rolled_back_at >= started_at, false) AS rolled_back_not_before_start
  FROM public."_prisma_migrations"
  ORDER BY migration_name COLLATE "C", id COLLATE "C"`;

/**
 * The frozen witness's own history query (haw70-upgrade-witness.ts 133-140),
 * VERBATIM; requireSource checks it against the blob. Its rows feed only the
 * mirrors of the frozen checks. `logs` stays in memory and is never printed.
 */
const SQL_WITNESS_HISTORY = `SELECT "id", "migration_name", "checksum",
      "started_at"::text AS started_at,
      "finished_at"::text AS finished_at,
      "rolled_back_at"::text AS rolled_back_at,
      "applied_steps_count" AS steps,
      "logs",
      "finished_at" IS NOT NULL AS finished, "rolled_back_at" IS NOT NULL AS rolled_back
    FROM "_prisma_migrations" ORDER BY "migration_name"`;

/**
 * The ledger table itself: anything that could hide or rewrite its rows.
 * Released migration 20260909120000 line 66 ENABLES row security on
 * `_prisma_migrations`, so `rls` is true from the baseline on: the guarantee
 * that no ledger row is hidden is that the reading role bypasses row security
 * (superuser or BYPASSRLS, which overrides even FORCE), read here on the same
 * session that reads the rows. `rls` and `force_rls` are recorded and must not
 * change between stages.
 */
const SQL_LEDGER_TABLE = `
  SELECT c.relkind::text AS relkind, c.relrowsecurity AS rls, c.relforcerowsecurity AS force_rls,
         (SELECT r.rolsuper OR r.rolbypassrls FROM pg_roles r WHERE r.rolname = current_user) AS reader_bypasses_rls,
         (SELECT count(*)::int FROM pg_trigger t WHERE t.tgrelid = c.oid AND NOT t.tgisinternal) AS triggers,
         (SELECT count(*)::int FROM pg_rewrite r WHERE r.ev_class = c.oid) AS rules,
         (SELECT count(*)::int FROM pg_inherits i WHERE i.inhparent = c.oid) AS children,
         (SELECT count(*)::int FROM public."_prisma_migrations") AS row_count
  FROM pg_class c WHERE c.oid = 'public."_prisma_migrations"'::regclass`;

/** Whether the connected role reads every row regardless of row security. */
const SQL_ROLE_BYPASS = `
  SELECT (rolsuper OR rolbypassrls) AS bypass FROM pg_roles WHERE rolname = current_user`;

/** The connected database's OID, read on the session itself. */
const SQL_SESSION_DATABASE = `
  SELECT d.oid::text AS oid, d.datname::text AS name FROM pg_database d WHERE d.datname = current_database()`;

/** Every user table but the ledger, for the data digest. Same namespace filter as the schema digest. */
const SQL_DATA_TABLES = String.raw`
  SELECT n.nspname::text AS nsp, c.relname::text AS rel
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
    AND n.nspname NOT LIKE 'pg\_temp\_%' AND n.nspname NOT LIKE 'pg\_toast\_temp\_%'
    AND c.relkind IN ('r', 'p')
    AND NOT (n.nspname = 'public' AND c.relname = '_prisma_migrations')
  ORDER BY n.nspname COLLATE "C", c.relname COLLATE "C"`;

/** Every sequence's state: nextval is not transactional, so a rolled-back script can still move one. */
const SQL_DATA_SEQUENCES = String.raw`
  SELECT s.schemaname::text AS nsp, s.sequencename::text AS seq, coalesce(s.last_value::text, '') AS last_value
  FROM pg_sequences s
  WHERE s.schemaname NOT IN ('pg_catalog', 'information_schema')
    AND s.schemaname NOT LIKE 'pg\_temp\_%'
  ORDER BY s.schemaname COLLATE "C", s.sequencename COLLATE "C"`;

/** One table's rows, as a count and a digest of their sorted text forms. Identifiers come from the catalog. */
const quoteIdent = (name) => `"${String(name).split('"').join('""')}"`;
const sqlTableDigest = (nsp, rel) => String.raw`
  SELECT count(*)::text AS n,
         coalesce(md5(string_agg(t::text, E'\n' ORDER BY t::text COLLATE "C")), '') AS h
  FROM ${quoteIdent(nsp)}.${quoteIdent(rel)} t`;

/**
 * The schema digest per item kind, twice: as SQL_SCHEMA_DIGEST builds its
 * items, and with column positions removed ('a' items without attnum), so a
 * difference against the reference can be located to a kind and told apart
 * from a pure column-order difference. Same items and casts as
 * SQL_SCHEMA_DIGEST.
 */
const SQL_SCHEMA_KINDS = String.raw`
  WITH ns AS (
    SELECT n.oid, n.nspname::text AS nsp, coalesce(n.nspacl::text, '') AS nspacl FROM pg_namespace n
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
      AND n.nspname NOT LIKE 'pg\_temp\_%' AND n.nspname NOT LIKE 'pg\_toast\_temp\_%'
  ), items AS (
    SELECT 'n|' || ns.nsp || '|' || ns.nspacl AS x, NULL::text AS y FROM ns
    UNION ALL
    SELECT 'c|' || ns.nsp || '.' || c.relname::text || '|' || c.relkind::text || '|' || c.relpersistence::text || '|'
           || c.relrowsecurity::text || '|' || c.relforcerowsecurity::text || '|' || coalesce(c.relacl::text, ''), NULL
      FROM pg_class c JOIN ns ON ns.oid = c.relnamespace
    UNION ALL
    SELECT 'a|' || ns.nsp || '.' || c.relname::text || '|' || a.attnum::text || '|' || a.attname::text || '|'
           || format_type(a.atttypid, a.atttypmod) || '|' || a.attnotnull::text || '|' || a.attidentity::text || '|'
           || a.attgenerated::text || '|' || coalesce(pg_get_expr(d.adbin, d.adrelid), ''),
           'a|' || ns.nsp || '.' || c.relname::text || '|' || a.attname::text || '|'
           || format_type(a.atttypid, a.atttypmod) || '|' || a.attnotnull::text || '|' || a.attidentity::text || '|'
           || a.attgenerated::text || '|' || coalesce(pg_get_expr(d.adbin, d.adrelid), '')
      FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN ns ON ns.oid = c.relnamespace
      LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE a.attnum > 0 AND NOT a.attisdropped
    UNION ALL
    SELECT 'k|' || ns.nsp || '|' || coalesce(cr.relname::text, '') || '|' || con.conname::text || '|'
           || con.contype::text || '|' || con.convalidated::text || '|' || con.condeferrable::text || '|'
           || con.condeferred::text || '|' || pg_get_constraintdef(con.oid), NULL
      FROM pg_constraint con JOIN ns ON ns.oid = con.connamespace LEFT JOIN pg_class cr ON cr.oid = con.conrelid
    UNION ALL
    SELECT 'i|' || ns.nsp || '.' || ic.relname::text || '|' || i.indisvalid::text || '|' || i.indisready::text || '|'
           || i.indislive::text || '|' || pg_get_indexdef(i.indexrelid), NULL
      FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid JOIN ns ON ns.oid = ic.relnamespace
    UNION ALL
    SELECT 't|' || ns.nsp || '.' || tc.relname::text || '|' || t.tgname::text || '|' || t.tgenabled::text || '|'
           || pg_get_triggerdef(t.oid), NULL
      FROM pg_trigger t JOIN pg_class tc ON tc.oid = t.tgrelid JOIN ns ON ns.oid = tc.relnamespace
      WHERE NOT t.tgisinternal
    UNION ALL
    SELECT 'f|' || ns.nsp || '.' || p.proname::text || '(' || pg_get_function_identity_arguments(p.oid) || ')|'
           || p.prokind::text || '|' || p.prosecdef::text || '|' || p.provolatile::text || '|'
           || md5(coalesce(p.prosrc, '')) || '|' || coalesce(array_to_string(p.proconfig, ','), '') || '|'
           || coalesce(p.proacl::text, ''), NULL
      FROM pg_proc p JOIN ns ON ns.oid = p.pronamespace
    UNION ALL
    SELECT 'p|' || ns.nsp || '.' || pc.relname::text || '|' || pol.polname::text || '|' || pol.polcmd::text || '|'
           || pol.polpermissive::text || '|' || coalesce(pg_get_expr(pol.polqual, pol.polrelid), '') || '|'
           || coalesce(pg_get_expr(pol.polwithcheck, pol.polrelid), '') || '|' || coalesce(pol.polroles::text, ''), NULL
      FROM pg_policy pol JOIN pg_class pc ON pc.oid = pol.polrelid JOIN ns ON ns.oid = pc.relnamespace
    UNION ALL
    SELECT 'e|' || ns.nsp || '.' || ty.typname::text || '|' || e.enumsortorder::text || '|' || e.enumlabel::text, NULL
      FROM pg_enum e JOIN pg_type ty ON ty.oid = e.enumtypid JOIN ns ON ns.oid = ty.typnamespace
    UNION ALL
    SELECT 'x|' || ext.extname::text || '|' || ext.extversion, NULL FROM pg_extension ext
  )
  SELECT left(x, 1) AS kind, count(*)::int AS items,
         encode(sha256(convert_to(coalesce(string_agg(x, E'\n' ORDER BY x COLLATE "C"), ''), 'UTF8')), 'hex') AS digest,
         encode(sha256(convert_to(coalesce(string_agg(coalesce(y, x), E'\n' ORDER BY coalesce(y, x) COLLATE "C"), ''),
           'UTF8')), 'hex') AS positionless
  FROM items GROUP BY left(x, 1) ORDER BY left(x, 1) COLLATE "C"`;

/** Structural invariants of a completed schema: nothing INVALID, nothing NOT VALID, the exact source index. */
const SQL_STRUCTURE = String.raw`
  WITH ns AS (
    SELECT n.oid FROM pg_namespace n
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
      AND n.nspname NOT LIKE 'pg\_temp\_%' AND n.nspname NOT LIKE 'pg\_toast\_temp\_%'
  )
  SELECT
    (SELECT count(*)::int FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid JOIN ns ON ns.oid = ic.relnamespace
      WHERE NOT (i.indisvalid AND i.indisready AND i.indislive)) AS unusable_indexes,
    (SELECT count(*)::int FROM pg_constraint con JOIN ns ON ns.oid = con.connamespace
      WHERE NOT con.convalidated) AS unvalidated_constraints,
    (SELECT count(*)::int FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid
      WHERE ic.oid = to_regclass($1::text) AND i.indisunique AND i.indisvalid AND i.indisready AND i.indislive)
      AS exact_source_index_valid,
    (SELECT count(*)::int FROM pg_class ic WHERE ic.oid = to_regclass($1::text)) AS exact_source_index_present`;

/**
 * PER-OBJECT COMPONENTS: one row per item SQL_SCHEMA_DIGEST builds, same
 * namespaces and the same item text. `kind`; `key`, the item's identity;
 * `safe`, its non-sensitive fields raw (catalog flags, positions, type names);
 * `sens`, a SERVER-SIDE sha256 of each sensitive field (ACLs, definitions,
 * defaults, function bodies and configuration, policy expressions and roles),
 * so no raw value leaves the server; `counts`, non-sensitive sizes; `item`,
 * the sha256 of the exact item text the schema digest hashes, so equal `item`
 * values mean equal digest items. Field order is COMPONENT_FIELDS'.
 */
const SQL_COMPONENTS = String.raw`
  WITH ns AS (
    SELECT n.oid, n.nspname::text AS nsp, coalesce(n.nspacl::text, '') AS nspacl,
           CASE WHEN n.nspacl IS NULL THEN -1 ELSE cardinality(n.nspacl) END AS acl_entries
    FROM pg_namespace n
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
      AND n.nspname NOT LIKE 'pg\_temp\_%' AND n.nspname NOT LIKE 'pg\_toast\_temp\_%'
  ), items AS (
    SELECT 'n'::text AS kind, ns.nsp AS key, ARRAY[]::text[] AS safe, ARRAY[ns.nspacl] AS sens,
           ARRAY[ns.acl_entries] AS counts, 'n|' || ns.nsp || '|' || ns.nspacl AS x
      FROM ns
    UNION ALL
    SELECT 'c', ns.nsp || '.' || c.relname::text,
           ARRAY[c.relkind::text, c.relpersistence::text, c.relrowsecurity::text, c.relforcerowsecurity::text],
           ARRAY[coalesce(c.relacl::text, '')],
           ARRAY[CASE WHEN c.relacl IS NULL THEN -1 ELSE cardinality(c.relacl) END],
           'c|' || ns.nsp || '.' || c.relname::text || '|' || c.relkind::text || '|' || c.relpersistence::text || '|'
           || c.relrowsecurity::text || '|' || c.relforcerowsecurity::text || '|' || coalesce(c.relacl::text, '')
      FROM pg_class c JOIN ns ON ns.oid = c.relnamespace
    UNION ALL
    SELECT 'a', ns.nsp || '.' || c.relname::text || '|' || a.attname::text,
           ARRAY[a.attnum::text, format_type(a.atttypid, a.atttypmod), a.attnotnull::text, a.attidentity::text,
                 a.attgenerated::text],
           ARRAY[coalesce(pg_get_expr(d.adbin, d.adrelid), '')],
           ARRAY[CASE WHEN d.adbin IS NULL THEN 0 ELSE 1 END],
           'a|' || ns.nsp || '.' || c.relname::text || '|' || a.attnum::text || '|' || a.attname::text || '|'
           || format_type(a.atttypid, a.atttypmod) || '|' || a.attnotnull::text || '|' || a.attidentity::text || '|'
           || a.attgenerated::text || '|' || coalesce(pg_get_expr(d.adbin, d.adrelid), '')
      FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN ns ON ns.oid = c.relnamespace
      LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE a.attnum > 0 AND NOT a.attisdropped
    UNION ALL
    SELECT 'k', ns.nsp || '|' || coalesce(cr.relname::text, '') || '|' || coalesce(ct.typname::text, '') || '|'
           || con.conname::text,
           ARRAY[con.contype::text, con.convalidated::text, con.condeferrable::text, con.condeferred::text],
           ARRAY[pg_get_constraintdef(con.oid)], ARRAY[]::int[],
           'k|' || ns.nsp || '|' || coalesce(cr.relname::text, '') || '|' || con.conname::text || '|'
           || con.contype::text || '|' || con.convalidated::text || '|' || con.condeferrable::text || '|'
           || con.condeferred::text || '|' || pg_get_constraintdef(con.oid)
      FROM pg_constraint con JOIN ns ON ns.oid = con.connamespace LEFT JOIN pg_class cr ON cr.oid = con.conrelid
      LEFT JOIN pg_type ct ON ct.oid = con.contypid
    UNION ALL
    SELECT 'i', ns.nsp || '.' || ic.relname::text,
           ARRAY[i.indisvalid::text, i.indisready::text, i.indislive::text],
           ARRAY[pg_get_indexdef(i.indexrelid)], ARRAY[]::int[],
           'i|' || ns.nsp || '.' || ic.relname::text || '|' || i.indisvalid::text || '|' || i.indisready::text || '|'
           || i.indislive::text || '|' || pg_get_indexdef(i.indexrelid)
      FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid JOIN ns ON ns.oid = ic.relnamespace
    UNION ALL
    SELECT 't', ns.nsp || '.' || tc.relname::text || '|' || t.tgname::text,
           ARRAY[t.tgenabled::text], ARRAY[pg_get_triggerdef(t.oid)], ARRAY[]::int[],
           't|' || ns.nsp || '.' || tc.relname::text || '|' || t.tgname::text || '|' || t.tgenabled::text || '|'
           || pg_get_triggerdef(t.oid)
      FROM pg_trigger t JOIN pg_class tc ON tc.oid = t.tgrelid JOIN ns ON ns.oid = tc.relnamespace
      WHERE NOT t.tgisinternal
    UNION ALL
    SELECT 'f', ns.nsp || '.' || p.proname::text || '(' || pg_get_function_identity_arguments(p.oid) || ')',
           ARRAY[p.prokind::text, p.prosecdef::text, p.provolatile::text],
           ARRAY[md5(coalesce(p.prosrc, '')), coalesce(array_to_string(p.proconfig, ','), ''),
                 coalesce(p.proacl::text, '')],
           ARRAY[CASE WHEN p.proacl IS NULL THEN -1 ELSE cardinality(p.proacl) END],
           'f|' || ns.nsp || '.' || p.proname::text || '(' || pg_get_function_identity_arguments(p.oid) || ')|'
           || p.prokind::text || '|' || p.prosecdef::text || '|' || p.provolatile::text || '|'
           || md5(coalesce(p.prosrc, '')) || '|' || coalesce(array_to_string(p.proconfig, ','), '') || '|'
           || coalesce(p.proacl::text, '')
      FROM pg_proc p JOIN ns ON ns.oid = p.pronamespace
    UNION ALL
    SELECT 'p', ns.nsp || '.' || pc.relname::text || '|' || pol.polname::text,
           ARRAY[pol.polcmd::text, pol.polpermissive::text],
           ARRAY[coalesce(pg_get_expr(pol.polqual, pol.polrelid), ''),
                 coalesce(pg_get_expr(pol.polwithcheck, pol.polrelid), ''), coalesce(pol.polroles::text, '')],
           ARRAY[coalesce(cardinality(pol.polroles), 0)],
           'p|' || ns.nsp || '.' || pc.relname::text || '|' || pol.polname::text || '|' || pol.polcmd::text || '|'
           || pol.polpermissive::text || '|' || coalesce(pg_get_expr(pol.polqual, pol.polrelid), '') || '|'
           || coalesce(pg_get_expr(pol.polwithcheck, pol.polrelid), '') || '|' || coalesce(pol.polroles::text, '')
      FROM pg_policy pol JOIN pg_class pc ON pc.oid = pol.polrelid JOIN ns ON ns.oid = pc.relnamespace
    UNION ALL
    SELECT 'e', ns.nsp || '.' || ty.typname::text || '|' || e.enumlabel::text, ARRAY[e.enumsortorder::text],
           ARRAY[]::text[], ARRAY[]::int[],
           'e|' || ns.nsp || '.' || ty.typname::text || '|' || e.enumsortorder::text || '|' || e.enumlabel::text
      FROM pg_enum e JOIN pg_type ty ON ty.oid = e.enumtypid JOIN ns ON ns.oid = ty.typnamespace
    UNION ALL
    SELECT 'x', ext.extname::text, ARRAY[ext.extversion], ARRAY[]::text[], ARRAY[]::int[],
           'x|' || ext.extname::text || '|' || ext.extversion
      FROM pg_extension ext
  )
  SELECT items.kind, items.key, items.safe,
         ARRAY(SELECT encode(sha256(convert_to(u.v, 'UTF8')), 'hex')
               FROM unnest(items.sens) WITH ORDINALITY AS u(v, o) ORDER BY u.o) AS sens,
         items.counts, encode(sha256(convert_to(items.x, 'UTF8')), 'hex') AS item
  FROM items ORDER BY items.kind COLLATE "C", items.key COLLATE "C"`;

/**
 * THE ROLLBACK TIME ORDER, read on the trial after the resolve, server-side
 * only: every attempt row for the failed name (exactly one is expected); its
 * rolled_back_at against its own started_at, against the latest event of every
 * OTHER ledger row (started, finished or rolled back; GREATEST skips NULLs) and
 * against the observation's clock_timestamp(); each as a boolean AND as a
 * signed microsecond difference. A NULL rolled_back_at yields NULL booleans and
 * differences, never false: missing is told apart from reversed.
 */
const SQL_ROLLBACK_ORDER = `
  SELECT count(*) OVER ()::int AS attempts,
         (a.rolled_back_at IS NOT NULL) AS present,
         (a.rolled_back_at >= a.started_at) AS not_before_start,
         (a.rolled_back_at >= o.latest) AS not_before_other_events,
         (a.rolled_back_at <= clock_timestamp()) AS not_after_observation,
         ((extract(epoch FROM (a.rolled_back_at - a.started_at)) * 1000000)::bigint)::text AS after_start_us,
         ((extract(epoch FROM (a.rolled_back_at - o.latest)) * 1000000)::bigint)::text AS after_other_events_us,
         o.events AS other_events
  FROM public."_prisma_migrations" a
  CROSS JOIN LATERAL (
    SELECT max(greatest(e.started_at, e.finished_at, e.rolled_back_at)) AS latest, count(*)::int AS events
    FROM public."_prisma_migrations" e WHERE e.id <> a.id
  ) o
  WHERE a.migration_name = $1::text`;

// ---------------------------------------------------------------------------
// 4. OWNED DATABASE CLIENTS. Each is constructed with a socket this file
// creates, so its shutdown is always bounded: `end()` within a cap, else the
// socket is destroyed locally. Every client 'error' event is counted, and any
// count fails the run.
// ---------------------------------------------------------------------------

function makeClient(pg, registry, label, connectionString, options) {
  const handle = { label, client: null, socket: null, connected: false, closed: false, closeResult: null, errors: 0 };
  registry.push(handle);
  handle.client = new pg.Client({ ...options, connectionString, application_name: `haw70-prtrial-${label}`,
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
// 5. OWNED PRISMA PROCESSES. The reviewed released-deploy runner's closed
// environment, run async as the leader of its own new session and process
// group. Signalled only while positively owned; afterwards only read. Every
// spawn is one frozen PRISMA_COMMANDS entry against an OWNED database's URL
// only (re-checked at the spawn, never the registered job database); the one
// `resolve` spawn additionally needs the guard's single taken ticket, bound to
// the trial database's name, OID and URL.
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
 * THE RESOLVE GUARD. One ticket, issued only after the trial's admission and
 * every earlier guard, BOUND to the trial database's name, OID and URL (and
 * recording the dropped reference's name and OID, which it must never match);
 * taken only once, on that same target; the spawn below re-checks all of it
 * and that no resolve was ever spawned. There is no path that resets it.
 */
const RESOLVE_GUARD = { tickets: new WeakSet(), issued: 0, taken: 0, spawned: 0, bound: null, reference: null };
/** Pure: whether the guard would allow a resolve spawn in `state`. Used at the spawn and by the controls. */
function resolveGuardAllows(state) {
  try {
    const { bound, target, reference } = state;
    return state.issued === 1 && state.taken === 1 && state.spawned === 0 && bound !== null && reference !== null
      && typeof target.name === 'string' && OWNED_NAME.test(target.name) && target.name.startsWith(TRIAL_PREFIX)
      && target.name === bound.name && target.oid === bound.oid && target.url === bound.url
      && target.url === `${REGISTERED_BASE}${target.name}` && target.url !== REGISTERED_CONNECTION
      && typeof target.oid === 'string' && /^[0-9]+$/.test(target.oid)
      && target.name !== reference.name && target.oid !== reference.oid;
  } catch {
    return false;
  }
}
function issueResolveTicket({ bound, reference }) {
  requireThat(RESOLVE_GUARD.issued === 0 && RESOLVE_GUARD.taken === 0 && RESOLVE_GUARD.spawned === 0
    && RESOLVE_GUARD.bound === null, 'HAW70_PRTRIAL_RESOLVE_GUARD_ISSUE');
  requireThat(bound !== null && typeof bound === 'object' && typeof bound.name === 'string'
    && OWNED_NAME.test(bound.name) && bound.name.startsWith(TRIAL_PREFIX) && /^[0-9]+$/.test(bound.oid)
    && bound.url === `${REGISTERED_BASE}${bound.name}` && reference !== null && typeof reference === 'object'
    && typeof reference.name === 'string' && reference.name.startsWith(REFERENCE_PREFIX)
    && reference.name !== bound.name && reference.oid !== bound.oid, 'HAW70_PRTRIAL_RESOLVE_GUARD_BINDING');
  const ticket = Object.freeze({ kind: 'resolve-rolled-back-once', name: bound.name, oid: bound.oid });
  RESOLVE_GUARD.tickets.add(ticket);
  RESOLVE_GUARD.issued += 1;
  RESOLVE_GUARD.bound = Object.freeze({ name: bound.name, oid: bound.oid, url: bound.url });
  RESOLVE_GUARD.reference = Object.freeze({ name: reference.name, oid: reference.oid });
  return ticket;
}
function takeResolveTicket(ticket, target) {
  const bound = RESOLVE_GUARD.bound;
  requireThat(RESOLVE_GUARD.tickets.has(ticket) && RESOLVE_GUARD.taken === 0 && RESOLVE_GUARD.spawned === 0
    && bound !== null && ticket.name === bound.name && ticket.oid === bound.oid && target.name === bound.name
    && target.oid === bound.oid && target.url === bound.url, 'HAW70_PRTRIAL_RESOLVE_GUARD_TAKE');
  RESOLVE_GUARD.tickets.delete(ticket);
  RESOLVE_GUARD.taken += 1;
}
const guardCounts = () => ({ issued: RESOLVE_GUARD.issued, taken: RESOLVE_GUARD.taken, spawned: RESOLVE_GUARD.spawned,
  bound: RESOLVE_GUARD.bound !== null });

/**
 * One pinned Prisma CLI command from PRISMA_COMMANDS, against one owned
 * database: `target` is that database's receipt ({ name, oid }) and
 * `databaseUrl` must be exactly the registered base plus its name. Every wait
 * is bounded: at `timeoutMs` the owned group is SIGKILLed (only while its
 * leader is unreaped); after the leader's exit the pipes get STREAM_DRAIN_MS
 * before this file destroys its own ends; and the promise settles by
 * `timeoutMs + KILL_GRACE_MS + STREAM_DRAIN_MS` at the latest, whatever the
 * child does.
 */
function runPrisma({ command, appRoot, databaseUrl, target, home, timeoutMs, registry }) {
  const args = PRISMA_COMMANDS[command];
  requireThat(Array.isArray(args) && Object.isFrozen(args), 'HAW70_PRTRIAL_PRISMA_COMMAND');
  requireThat(target !== null && typeof target === 'object' && typeof target.name === 'string'
    && OWNED_NAME.test(target.name) && typeof target.oid === 'string' && /^[0-9]+$/.test(target.oid)
    && databaseUrl === `${REGISTERED_BASE}${target.name}` && databaseUrl !== REGISTERED_CONNECTION,
  'HAW70_PRTRIAL_PRISMA_TARGET');
  if (command === 'resolve') {
    requireThat(resolveGuardAllows({ issued: RESOLVE_GUARD.issued, taken: RESOLVE_GUARD.taken,
      spawned: RESOLVE_GUARD.spawned, bound: RESOLVE_GUARD.bound, reference: RESOLVE_GUARD.reference,
      target: { name: target.name, oid: target.oid, url: databaseUrl } }), 'HAW70_PRTRIAL_RESOLVE_GUARD_SPAWN');
    RESOLVE_GUARD.spawned += 1;
  }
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
      child = spawn(process.execPath, [CLI_ENTRY, ...args, '--config', join(appRoot, 'prisma.config.ts')], {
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

function markers(output) {
  // Colour escapes removed first: the CLI may wrap each applied name in one
  // (cli.js `fx` prints a box-drawing branch, then "<coloured name>/").
  const text = output.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '');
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
    // Every Prisma error code in the output (P1xxx connection, P3xxx migrate).
    prismaCodes: [...new Set([...text.matchAll(/\bP[0-9]{4}\b/g)].map((match) => match[0]))].sort(byPath),
    // The applied-migrations tree printed by a deploy that applied something.
    appliedList: [...new Set([...text.matchAll(/\b([0-9]{14}_[a-z0-9_]+)\//g)].map((match) => match[1]))].sort(byPath),
    rolledBackMarked: text.includes(RESOLVE_SUCCESS_TEXT),
    markedAsApplied: /marked as applied/i.test(text),
    // FAILED_NAME is [0-9a-z_] only, so it is literal inside the pattern.
    otherRolledBackMarked: new RegExp(`Migration (?!${FAILED_NAME} )\\S+ marked as rolled back`).test(text),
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

/**
 * A Prisma refusal this file can call MEASURED: a clean, unkilled run that
 * exited non-zero reporting a migrate (P3xxx) code and no connection (P1xxx)
 * code. Anything else that is not success is unrelated, so INVALID.
 */
const measuredRefusal = (run, seen) => cleanRun(run) && run.status !== 0
  && seen.prismaCodes.some((code) => code.startsWith('P3')) && !seen.prismaCodes.some((code) => code.startsWith('P1'));

/** The one resolve. */
function classifyResolve(run, seen) {
  if (cleanRun(run) && run.status === 0 && seen.rolledBackMarked && !seen.markedAsApplied
    && !seen.otherRolledBackMarked && seen.prismaCodes.length === 0 && !seen.foundFailed) return 'RESOLVED_ROLLED_BACK';
  if (measuredRefusal(run, seen) && !seen.rolledBackMarked) return 'REFUSED';
  return 'UNRELATED';
}

/** A deploy that must find nothing to apply. `found` names the marker for the expected migration count. */
function classifyNoPending(run, seen, found) {
  if (cleanRun(run) && run.status === 0 && seen[found] && seen.noPending && !seen.allApplied
    && seen.appliedList.length === 0 && seen.prismaCodes.length === 0) return 'NO_PENDING';
  if (measuredRefusal(run, seen)) return seen.p3009 ? 'REFUSED_P3009' : 'REFUSED';
  return 'UNRELATED';
}

/** The ordinary full candidate deployment: exactly the 20 candidate-only migrations, all applied. */
function classifyFullDeploy(run, seen) {
  if (cleanRun(run) && run.status === 0 && seen.candidateFound && seen.allApplied && !seen.noPending
    && seen.prismaCodes.length === 0
    && seen.appliedList.join(',') === [...CANDIDATE_ONLY].sort(byPath).join(',')) return 'APPLIED_ALL_20';
  if (measuredRefusal(run, seen)) return seen.p3009 ? 'REFUSED_P3009' : seen.p3018 ? 'REFUSED_P3018' : 'REFUSED';
  return 'UNRELATED';
}

/** The reference deployment: all 101 candidate migrations onto a blank database, every one applied and listed. */
function classifyReferenceDeploy(run, seen, names) {
  if (cleanRun(run) && run.status === 0 && seen.candidateFound && seen.allApplied && !seen.noPending && !seen.p3009
    && seen.prismaCodes.length === 0 && seen.appliedList.join(',') === names.join(',')) return 'APPLIED_ALL_101';
  if (measuredRefusal(run, seen)) return 'REFUSED';
  return 'UNRELATED';
}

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
// 7. PURE EVIDENCE. No I/O and no database: captured values in, reasons and
// deltas out. 7a, the trial's history: 374c11c6's admission and its controls,
// the transition and continuation checks, the frozen-check mirrors. 7b, the
// pristine reference, the per-object comparison, the rollback time order and
// the transition guards, each with its own controls.
// ---------------------------------------------------------------------------

/** A measured Prisma or PostgreSQL result at a named stage: a real finding, never INVALID, never green. */
class Measured extends Refusal {
  constructor(label) {
    super(label);
    this.name = 'Haw70PrtrialMeasured';
  }
}
const measured = (label) => { throw new Measured(label); };
/** A valid trial, unequal to a valid pristine reference, every instrument consistent: a finding of its own class. */
class Divergence extends Measured {
  constructor(label) {
    super(label);
    this.name = 'Haw70PrtrialDivergence';
  }
}

/** The witness's canonical JSON (haw70-upgrade-witness.ts 454-455). */
const canonical = (value) => JSON.stringify(value, (_, inner) => (typeof inner === 'bigint' ? inner.toString() : inner));

/** The raw identity of one ledger row, every field of SQL_HISTORY_RAW in a fixed order. */
const HISTORY_FIELDS = Object.freeze(['id', 'migration_name', 'checksum', 'started_at', 'finished_at', 'rolled_back_at',
  'steps', 'logs_null', 'logs_digest', 'logs_lock_timeout', 'logs_named', 'xmin', 'ctid',
  'rolled_back_not_before_start']);
const rawRow = (row) => Object.fromEntries(HISTORY_FIELDS.map((field) => [field, row[field] ?? null]));
/** Fields that a rolled-back transition may change on the attempt row: the timestamp, the derived flag, the tuple. */
const ROLLBACK_MAY_CHANGE = Object.freeze(['rolled_back_at', 'rolled_back_not_before_start', 'xmin', 'ctid']);

/** Raw baseline rows per diagnostic line: keeps each evidence line short. */
const HISTORY_ROWS_PER_LINE = 20;

/** Everything a capture holds, as one comparable string. */
const captureKey = (value) => canonical({ rows: value.rows, ledgerTable: value.ledgerTable, schema: value.schema,
  data: value.data, roles: value.roles });

/** Row-level delta by row id: added rows in full, removed rows in full, changed fields as [before, after]. */
function historyDelta(before, after) {
  const prior = new Map(before.map((row) => [row.id, row]));
  const next = new Map(after.map((row) => [row.id, row]));
  const delta = [];
  for (const row of after) {
    const old = prior.get(row.id);
    if (old === undefined) {
      delta.push({ op: 'added', row });
      continue;
    }
    const fields = {};
    for (const field of HISTORY_FIELDS) if (old[field] !== row[field]) fields[field] = [old[field], row[field]];
    if (Object.keys(fields).length > 0) delta.push({ op: 'changed', id: row.id, migration_name: row.migration_name, fields });
  }
  for (const row of before) if (!next.has(row.id)) delta.push({ op: 'removed', row });
  return delta;
}

const LOCK_FAILURES = Object.freeze(['DIRECT_SQLSTATE_55P03', 'INFERRED_FROM_25P02_WITH_WAIT_AND_TIMING']);
/**
 * No ledger row hidden from the reader (it bypasses row security; the table
 * itself has row security ENABLED by released migration 20260909120000), and
 * nothing that rewrites or redirects rows: no user trigger, no rule, no child
 * table. `row_count` is read by the same reader in the same snapshot, so it is
 * a consistency check of the read, not a hidden-row detector.
 */
const ledgerTableSound = (table, rowCount) => table.relkind === 'r' && table.reader_bypasses_rls === true
  && table.triggers === 0 && table.rules === 0 && table.children === 0 && table.row_count === rowCount;
/** The ledger table's definition, apart from its row count. */
const ledgerTableShape = (table) => canonical({ ...table, row_count: null });

/**
 * THE ADMISSION. Admits the one resolve only when every condition holds;
 * otherwise returns every failed condition. Any malformed input refuses.
 */
function admitResolve(input) {
  const reasons = new Set();
  const flag = (condition, reason) => { if (!condition) reasons.add(reason); };
  try {
    const { target } = input;
    const recheck = target.recheck;
    flag(Array.isArray(recheck) && recheck.length === 1 && recheck[0].oid === target.receipt.oid
      && recheck[0].name === target.receipt.name && recheck[0].owner === target.receipt.owner
      && target.receipt.owner === REGISTERED_ROLE, 'TARGET_IDENTITY');
    flag(Array.isArray(recheck) && recheck.length === 1 && recheck[0].client_sessions === 1, 'OTHER_SESSION');
    flag(target.session.oid === target.receipt.oid && target.session.name === target.receipt.name,
      'TARGET_SESSION_DATABASE');
    flag(target.sessionIdentity.database_name === target.receipt.name
      && target.sessionIdentity.current_user_name === REGISTERED_ROLE
      && target.sessionIdentity.session_user_name === REGISTERED_ROLE, 'TARGET_SESSION_ROLE');
    flag(typeof target.url === 'string' && target.url === target.expectedUrl && target.url !== REGISTERED_CONNECTION
      && target.url.endsWith(`/${target.receipt.name}`), 'TARGET_URL');

    flag(Array.isArray(input.reads) && input.reads.length === 2, 'READS');
    const [first, second] = input.reads;
    flag(captureKey(first) === captureKey(second), 'UNSTABLE');

    const rows = first.rows;
    flag(ledgerTableSound(first.ledgerTable, rows.length)
      && ledgerTableShape(first.ledgerTable) === ledgerTableShape(input.baseline.ledgerTable), 'LEDGER_TABLE');
    const ids = rows.map((row) => row.id);
    flag(new Set(ids).size === ids.length && ids.every((id) => typeof id === 'string' && id.length > 0), 'DUPLICATE_ID');
    const attempts = rows.filter((row) => row.migration_name === FAILED_NAME);
    const others = rows.filter((row) => row.migration_name !== FAILED_NAME);
    flag(attempts.length <= 1, 'EXTRA_ATTEMPT');
    flag(attempts.length >= 1, 'NO_ATTEMPT');
    flag(rows.length === RELEASED_MIGRATIONS.count + 1, 'ROW_COUNT');
    flag(others.every((row) => input.releasedNames.includes(row.migration_name)), 'EXTRA_ROW');
    flag(canonical(others) === canonical(input.baselineRows), 'BASELINE_ROWS');
    const attempt = attempts[0];
    if (attempt !== undefined) {
      flag(attempt.checksum === FAILED_SHA256, 'CHECKSUM');
      flag(attempt.steps === '0', 'STEPS');
      flag(attempt.finished_at === null, 'FINISHED');
      flag(attempt.rolled_back_at === null, 'ROLLED_BACK');
      flag(attempt.started_at !== null, 'NOT_STARTED');
      flag(canonical(attempt) === canonical(input.attemptAfterFailure), 'ATTEMPT_CHANGED');
      flag((input.failure.lockFailure === LOCK_FAILURES[0] && attempt.logs_null === false && attempt.logs_lock_timeout
        && attempt.logs_named) || (input.failure.lockFailure === LOCK_FAILURES[1] && attempt.logs_null === true), 'LOGS');
    }
    flag(first.schema.digest === input.baseline.schema.digest, 'PARTIAL_SCHEMA');
    flag(first.data.complete === true && first.data.digest === input.baseline.data.digest, 'PARTIAL_DATA');
    flag(canonical(first.roles) === canonical(input.baseline.roles), 'ROLES');

    flag(input.failure.valid === true && LOCK_FAILURES.includes(input.failure.lockFailure), 'FAILURE_EVIDENCE');
    flag(input.releasedStart.classification === 'REFUSED_P3009_NAMED'
      && canonical(input.releasedStart.failedList) === canonical([FAILED_NAME]), 'NO_P3009');
    flag(input.releasedStart.unchanged === true, 'RELEASED_START_EFFECT');
    flag(input.quiet.otherClients === 0, 'OTHER_SESSION');
    flag(input.quiet.prismaLocks === 0, 'LOCK_HOLDER');
    flag(input.resources.blockerClosed === true, 'BLOCKER');
    flag(input.resources.watcherJoined === true, 'WATCHER');
    flag(input.resources.groupsGone === true, 'PROCESSES');
    flag(input.guard.issued === 0 && input.guard.taken === 0 && input.guard.spawned === 0, 'REPEAT');
  } catch {
    reasons.add('MALFORMED_EVIDENCE');
  }
  return Object.freeze({ admitted: reasons.size === 0, reasons: [...reasons].sort(byPath) });
}

/** The attempt row(s) of one read, and a patch applied to them. Used only on copies. */
const attemptOf = (read) => read.rows.find((row) => row.migration_name === FAILED_NAME);
const firstBaselineRow = (read) => read.rows.find((row) => row.migration_name !== FAILED_NAME);
const patchAttempt = (read, patch) => {
  for (const row of read.rows) if (row.migration_name === FAILED_NAME) Object.assign(row, patch);
};
const bothReads = (input, change) => { for (const read of input.reads) change(read); };
const ZEROS = '0'.repeat(64);
const SYNTHETIC_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff';

/**
 * NEGATIVE ADMISSION CONTROLS. Each mutates a deep copy of the real admission
 * input (never the database) and must be refused for its expected reason.
 * Each must also actually change the copy, so no control passes vacuously.
 */
const ADMISSION_CONTROLS = Object.freeze([
  ['wrong_target_oid', (c) => { c.target.recheck[0].oid = `${c.target.recheck[0].oid}0`; }, 'TARGET_IDENTITY'],
  ['wrong_target_owner', (c) => { c.target.recheck[0].owner = 'postgres'; }, 'TARGET_IDENTITY'],
  ['wrong_target_absent', (c) => { c.target.recheck = []; }, 'TARGET_IDENTITY'],
  ['wrong_target_session_on_job_database', (c) => { c.target.sessionIdentity.database_name = REGISTERED_DATABASE; },
    'TARGET_SESSION_ROLE'],
  ['wrong_target_session_database_oid', (c) => { c.target.session.oid = '1'; }, 'TARGET_SESSION_DATABASE'],
  ['wrong_target_url_job_database', (c) => { c.target.url = REGISTERED_CONNECTION; }, 'TARGET_URL'],
  ['ambiguity_second_session', (c) => { c.target.recheck[0].client_sessions = 2; }, 'OTHER_SESSION'],
  ['ambiguity_other_client', (c) => { c.quiet.otherClients = 1; }, 'OTHER_SESSION'],
  ['ambiguity_advisory_lock_holder', (c) => { c.quiet.prismaLocks = 1; }, 'LOCK_HOLDER'],
  ['ambiguity_unstable_reads', (c) => { const row = firstBaselineRow(c.reads[1]); row.xmin = `${row.xmin}1`; },
    'UNSTABLE'],
  ['ambiguity_single_read', (c) => { c.reads.pop(); }, 'READS'],
  ['ambiguity_ledger_trigger', (c) => bothReads(c, (read) => { read.ledgerTable.triggers = 1; }), 'LEDGER_TABLE'],
  ['hidden_rows_reader_subject_to_row_security', (c) => bothReads(c, (read) => {
    read.ledgerTable.reader_bypasses_rls = false;
  }), 'LEDGER_TABLE'],
  ['hidden_rows_row_security_changed_since_baseline', (c) => bothReads(c, (read) => {
    read.ledgerTable.force_rls = !read.ledgerTable.force_rls;
  }), 'LEDGER_TABLE'],
  ['ledger_row_count_inconsistent', (c) => bothReads(c, (read) => { read.ledgerTable.row_count += 1; }), 'LEDGER_TABLE'],
  ['checksum', (c) => bothReads(c, (read) => patchAttempt(read, { checksum: ZEROS })), 'CHECKSUM'],
  ['steps_one_window_d', (c) => bothReads(c, (read) => patchAttempt(read, { steps: '1' })), 'STEPS'],
  ['finished_recorded', (c) => bothReads(c, (read) => patchAttempt(read, { finished_at: attemptOf(read).started_at })),
    'FINISHED'],
  ['already_rolled_back', (c) => bothReads(c, (read) => patchAttempt(read,
    { rolled_back_at: attemptOf(read).started_at })), 'ROLLED_BACK'],
  ['extra_attempt', (c) => bothReads(c, (read) => { read.rows.push({ ...attemptOf(read), id: SYNTHETIC_ID }); }),
    'EXTRA_ATTEMPT'],
  ['extra_row', (c) => bothReads(c, (read) => {
    read.rows.push({ ...attemptOf(read), id: SYNTHETIC_ID, migration_name: CANDIDATE_ONLY[1] });
  }), 'EXTRA_ROW'],
  ['no_attempt', (c) => bothReads(c, (read) => {
    read.rows = read.rows.filter((row) => row.migration_name !== FAILED_NAME);
  }), 'NO_ATTEMPT'],
  ['baseline_row_missing', (c) => bothReads(c, (read) => {
    read.rows.splice(read.rows.indexOf(firstBaselineRow(read)), 1);
  }), 'BASELINE_ROWS'],
  ['baseline_row_rewritten', (c) => bothReads(c, (read) => {
    const row = firstBaselineRow(read);
    row.xmin = `${row.xmin}1`;
  }), 'BASELINE_ROWS'],
  ['attempt_rewritten_since_failure', (c) => bothReads(c, (read) => patchAttempt(read, { ctid: '(999999,1)' })),
    'ATTEMPT_CHANGED'],
  ['logs_inconsistent', (c) => bothReads(c, (read) => patchAttempt(read, { logs_null: !attemptOf(read).logs_null })),
    'LOGS'],
  ['partial_effect_schema_window_c_or_e', (c) => bothReads(c, (read) => { read.schema.digest = ZEROS; }),
    'PARTIAL_SCHEMA'],
  ['partial_effect_data_backfill', (c) => bothReads(c, (read) => { read.data.digest = ZEROS; }), 'PARTIAL_DATA'],
  ['partial_effect_data_unreadable', (c) => bothReads(c, (read) => { read.data.complete = false; }), 'PARTIAL_DATA'],
  ['partial_effect_roles', (c) => bothReads(c, (read) => { read.roles.roles = ZEROS; }), 'ROLES'],
  ['failure_unrelated', (c) => { c.failure.lockFailure = 'NONE'; }, 'FAILURE_EVIDENCE'],
  ['failure_uncorroborated', (c) => { c.failure.valid = false; }, 'FAILURE_EVIDENCE'],
  ['no_p3009_started', (c) => { c.releasedStart.classification = 'STARTED_NO_PENDING'; }, 'NO_P3009'],
  ['p3009_names_other', (c) => { c.releasedStart.failedList = [CANDIDATE_ONLY[1]]; }, 'NO_P3009'],
  ['released_start_effect', (c) => { c.releasedStart.unchanged = false; }, 'RELEASED_START_EFFECT'],
  ['blocker_open', (c) => { c.resources.blockerClosed = false; }, 'BLOCKER'],
  ['watcher_running', (c) => { c.resources.watcherJoined = false; }, 'WATCHER'],
  ['process_remaining', (c) => { c.resources.groupsGone = false; }, 'PROCESSES'],
  ['extra_attempt_second_resolve', (c) => { c.guard.spawned = 1; }, 'REPEAT'],
  ['extra_attempt_ticket_taken', (c) => { c.guard.taken = 1; }, 'REPEAT'],
  ['malformed', (c) => { c.reads[0].rows = null; }, 'MALFORMED_EVIDENCE'],
].map((entry) => Object.freeze(entry)));

function runAdmissionControls(input) {
  const original = canonical(input);
  return ADMISSION_CONTROLS.map(([name, mutate, expected]) => {
    const copy = structuredClone(input);
    let mutated = true;
    try { mutate(copy); } catch { mutated = false; }
    const verdict = admitResolve(copy);
    return { name, expected, mutated, changed: canonical(copy) !== original, refused: !verdict.admitted,
      matched: verdict.reasons.includes(expected) };
  });
}

/**
 * The resolve guard's own controls, on copies of the one state that allows the
 * spawn: issued, taken, never spawned, bound to the trial and used on it, with
 * the dropped reference known. Every other state must be refused.
 */
const GUARD_CONTROLS = Object.freeze([
  ['never_issued', (s) => { s.issued = 0; s.taken = 0; }, false],
  ['issued_not_taken', (s) => { s.taken = 0; }, false],
  ['already_spawned', (s) => { s.spawned = 1; }, false],
  ['second_ticket', (s) => { s.issued = 2; s.taken = 2; s.spawned = 1; }, false],
  ['unbound_ticket', (s) => { s.bound = null; }, false],
  ['used_on_reference', (s) => {
    s.target = { name: s.reference.name, oid: s.reference.oid, url: `${REGISTERED_BASE}${s.reference.name}` };
  }, false],
  ['used_on_job_database', (s) => {
    s.target = { name: REGISTERED_DATABASE, oid: s.target.oid, url: REGISTERED_CONNECTION };
  }, false],
  ['bound_to_and_used_on_reference', (s) => {
    s.bound = { name: s.reference.name, oid: s.reference.oid, url: `${REGISTERED_BASE}${s.reference.name}` };
    s.target = { ...s.bound };
  }, false],
  ['other_oid', (s) => { s.target.oid = `${s.target.oid}0`; }, false],
  ['other_url', (s) => { s.target.url = `${s.target.url}?host=elsewhere`; }, false],
  ['reference_unknown', (s) => { s.reference = null; }, false],
  ['the_one_allowed_state', () => {}, true],
].map((entry) => Object.freeze(entry)));

function runGuardControls(allowed) {
  const original = canonical(allowed);
  return GUARD_CONTROLS.map(([name, mutate, expected]) => {
    const copy = structuredClone(allowed);
    let mutated = true;
    try { mutate(copy); } catch { mutated = false; }
    return { name, expected, held: mutated && (expected || canonical(copy) !== original)
      && resolveGuardAllows(copy) === expected };
  });
}

/**
 * The resolve's effect: the same rows; every row but the attempt identical
 * field for field; on the attempt only rolled_back_at set from NULL (and the
 * tuple rewritten by that one UPDATE); schema, data, roles and the ledger
 * table unchanged.
 */
function checkRolledBackTransition(before, after) {
  const reasons = new Set();
  const flag = (condition, reason) => { if (!condition) reasons.add(reason); };
  try {
    flag(after.rows.length === before.rows.length, 'ROW_COUNT');
    const prior = new Map(before.rows.map((row) => [row.id, row]));
    const next = new Set(after.rows.map((row) => row.id));
    for (const row of before.rows) flag(next.has(row.id), 'ROW_REMOVED');
    for (const row of after.rows) {
      const old = prior.get(row.id);
      if (old === undefined) {
        reasons.add('ROW_ADDED');
        continue;
      }
      if (row.migration_name !== FAILED_NAME) {
        flag(canonical(row) === canonical(old), 'OTHER_ROW_CHANGED');
        continue;
      }
      for (const field of HISTORY_FIELDS) {
        if (!ROLLBACK_MAY_CHANGE.includes(field)) flag(row[field] === old[field], 'ATTEMPT_FIELD_CHANGED');
      }
      flag(old.rolled_back_at === null && row.rolled_back_at !== null, 'NOT_ROLLED_BACK');
      flag(old.xmin !== row.xmin || old.ctid !== row.ctid, 'ATTEMPT_NOT_REWRITTEN');
    }
    flag(ledgerTableSound(after.ledgerTable, after.rows.length)
      && ledgerTableShape(after.ledgerTable) === ledgerTableShape(before.ledgerTable), 'LEDGER_TABLE');
    flag(after.schema.digest === before.schema.digest, 'SCHEMA_CHANGED');
    flag(after.data.complete === true && after.data.digest === before.data.digest, 'DATA_CHANGED');
    flag(canonical(after.roles) === canonical(before.roles), 'ROLES_CHANGED');
  } catch {
    reasons.add('MALFORMED_EVIDENCE');
  }
  return Object.freeze({ ok: reasons.size === 0, reasons: [...reasons].sort(byPath) });
}

/**
 * The transition check's own controls, on in-memory copies of the admitted
 * read. The one positive copy sets rolled_back_at and rewrites the tuple; it
 * must pass, and every negative one must fail for its reason.
 */
function runTransitionControls(before) {
  const rolledBack = (copy) => patchAttempt(copy, { rolled_back_at: attemptOf(copy).started_at,
    rolled_back_not_before_start: true, xmin: `${attemptOf(copy).xmin}1`, ctid: '(999999,2)' });
  const cases = [
    ['positive_expected_transition', (copy) => rolledBack(copy), null],
    ['unchanged', () => {}, 'NOT_ROLLED_BACK'],
    ['marked_applied_instead', (copy) => patchAttempt(copy, { finished_at: attemptOf(copy).started_at,
      xmin: `${attemptOf(copy).xmin}1` }), 'ATTEMPT_FIELD_CHANGED'],
    ['attempt_checksum_changed', (copy) => { rolledBack(copy); patchAttempt(copy, { checksum: ZEROS }); },
      'ATTEMPT_FIELD_CHANGED'],
    ['other_row_changed', (copy) => {
      rolledBack(copy);
      const row = firstBaselineRow(copy);
      row.rolled_back_at = row.started_at;
    }, 'OTHER_ROW_CHANGED'],
    ['row_added', (copy) => { rolledBack(copy); copy.rows.push({ ...attemptOf(copy), id: SYNTHETIC_ID }); }, 'ROW_ADDED'],
    ['row_deleted', (copy) => { copy.rows = copy.rows.filter((row) => row.migration_name !== FAILED_NAME); },
      'ROW_REMOVED'],
    ['schema_changed', (copy) => { rolledBack(copy); copy.schema.digest = ZEROS; }, 'SCHEMA_CHANGED'],
    ['data_changed', (copy) => { rolledBack(copy); copy.data.digest = ZEROS; }, 'DATA_CHANGED'],
    ['ledger_table_changed', (copy) => { rolledBack(copy); copy.ledgerTable.force_rls = !copy.ledgerTable.force_rls; },
      'LEDGER_TABLE'],
  ];
  return cases.map(([name, mutate, expected]) => {
    const copy = structuredClone(before);
    let mutated = true;
    try { mutate(copy); } catch { mutated = false; }
    const verdict = checkRolledBackTransition(before, copy);
    return { name, expected, mutated,
      held: expected === null ? verdict.ok : !verdict.ok && verdict.reasons.includes(expected) };
  });
}

/**
 * After the full candidate deployment: every earlier row (the 81 and the
 * rolled-back attempt) identical field for field; exactly 20 new rows, one per
 * candidate-only name, each finished, not rolled back, at least one step and
 * the staged file's checksum; nothing else.
 */
function checkContinuation({ baselineRows, resolved, after, checksums }) {
  const reasons = new Set();
  const flag = (condition, reason) => { if (!condition) reasons.add(reason); };
  let added = [];
  try {
    const rows = after.rows;
    flag(rows.length === RELEASED_MIGRATIONS.count + 1 + CANDIDATE_ONLY.length, 'ROW_COUNT');
    const ids = rows.map((row) => row.id);
    flag(new Set(ids).size === ids.length, 'DUPLICATE_ID');
    const byId = new Map(rows.map((row) => [row.id, row]));
    for (const old of resolved.rows) {
      const now = byId.get(old.id);
      flag(now !== undefined, 'PRESERVED_ROW_REMOVED');
      flag(now !== undefined && canonical(now) === canonical(old), 'PRESERVED_ROW_CHANGED');
    }
    const baselineIds = new Set(baselineRows.map((row) => row.id));
    flag(canonical(rows.filter((row) => baselineIds.has(row.id))) === canonical(baselineRows), 'BASELINE_ROWS');
    const prior = new Set(resolved.rows.map((row) => row.id));
    added = rows.filter((row) => !prior.has(row.id));
    flag(added.length === CANDIDATE_ONLY.length, 'ADDED_COUNT');
    flag(canonical(added.map((row) => row.migration_name).sort(byPath)) === canonical([...CANDIDATE_ONLY].sort(byPath)),
      'ADDED_NAMES');
    for (const row of added) {
      flag(row.checksum === checksums.get(row.migration_name), 'ADDED_CHECKSUM');
      flag(row.started_at !== null && row.finished_at !== null, 'ADDED_UNFINISHED');
      flag(row.rolled_back_at === null, 'ADDED_ROLLED_BACK');
      flag(/^[1-9][0-9]*$/.test(row.steps ?? ''), 'ADDED_STEPS');
    }
    const attempts = rows.filter((row) => row.migration_name === FAILED_NAME);
    flag(attempts.length === 2
      && attempts.filter((row) => row.rolled_back_at !== null && row.finished_at === null).length === 1
      && attempts.filter((row) => row.finished_at !== null && row.rolled_back_at === null).length === 1, 'ATTEMPT_PAIR');
    const live = rows.filter((row) => row.finished_at !== null && row.rolled_back_at === null);
    flag(live.length === RELEASED_MIGRATIONS.count + CANDIDATE_ONLY.length
      && new Set(live.map((row) => row.migration_name)).size === live.length, 'ONE_LIVE_ROW_PER_NAME');
    flag(ledgerTableSound(after.ledgerTable, rows.length)
      && ledgerTableShape(after.ledgerTable) === ledgerTableShape(resolved.ledgerTable), 'LEDGER_TABLE');
    flag(after.data.complete === true, 'DATA_UNREADABLE');
  } catch {
    reasons.add('MALFORMED_EVIDENCE');
  }
  return Object.freeze({ ok: reasons.size === 0, reasons: [...reasons].sort(byPath),
    added: added.map((row) => ({ id: row.id, migration_name: row.migration_name, checksum: row.checksum,
      started_at: row.started_at, finished_at: row.finished_at, steps: row.steps, logs_null: row.logs_null,
      xmin: row.xmin, ctid: row.ctid })) });
}

// -- MIRRORS OF THE FROZEN CHECKS. Transcribed, bound by FROZEN_LINES, never
// imported or called. Each returns the check that WOULD throw (null: passes).

/** haw70-upgrade-witness.ts 475-493. */
function mirrorAssertExactHistory(rows, expected, check) {
  if (rows.length !== expected.length) return `${check} row count`;
  const names = rows.map((row) => row.migration_name);
  if (new Set(names).size !== names.length) return `${check} duplicate migration`;
  const byName = new Map(rows.map((row) => [row.migration_name, row]));
  for (const entry of expected) {
    const row = byName.get(entry.name);
    if (row === undefined) return `${check} missing migration`;
    if (row.checksum !== entry.checksum) return `${check} checksum`;
    if (!row.finished) return `${check} unfinished migration`;
    if (row.rolled_back) return `${check} rolled-back migration`;
    if (!(row.steps >= 1)) return `${check} applied step count`;
  }
  for (const name of names) {
    if (!expected.some((entry) => entry.name === name)) return `${check} unexpected migration`;
  }
  return null;
}

/** haw70-upgrade-witness.ts 501-509. */
function mirrorBaselineHistoryRetained(saved, now) {
  const after = new Map(now.map((row) => [row.migration_name, row]));
  for (const row of saved) {
    const current = after.get(row.migration_name);
    if (current === undefined) return 'retained baseline history presence';
    if (canonical(current) !== canonical(row)) return 'retained baseline history row';
  }
  return null;
}

/** haw70-upgrade-witness.ts 520-526. */
function mirrorHistoryAdditions(saved, now, expectedAdditions) {
  const before = new Set(saved.map((row) => row.migration_name));
  const added = now.map((row) => row.migration_name).filter((name) => !before.has(name)).sort();
  if (canonical(added) !== canonical([...expectedAdditions].sort())) return 'history additions';
  return null;
}

/** tenant-health-historical-reconciliation.ts 139-147, over its own projection of the ledger. */
function mirrorReconciliationMigrations(rows) {
  const applied = rows.filter((row) => RECONCILIATION_MIGRATIONS.some(([name]) => name === row.migration_name))
    .map((row) => ({ migration_name: row.migration_name, checksum: row.checksum, finished: row.finished,
      rolled_back: row.rolled_back }));
  const failing = RECONCILIATION_MIGRATIONS.filter(([name, checksum]) => {
    const matches = applied.filter((row) => row.migration_name === name);
    return matches.length !== 1 || !matches[0].finished || matches[0].rolled_back || matches[0].checksum !== checksum;
  }).map(([name]) => name);
  return { throws: failing.length > 0 ? 'TENANT_HEALTH_RECONCILIATION_MIGRATIONS_UNVERIFIED' : null, failing };
}

/** haw70-upgrade-witness.ts 1482-1500, returning the line of the first failing condition. */
function mirrorObserverCoverage(boundaries, additions) {
  let current = -1;
  let finished = false;
  for (const boundary of boundaries) {
    if (boundary.rolledBack) return 1485;
    if (boundary.operation === 'INSERT') {
      if ((current >= 0 && !finished) || boundary.finished) return 1487;
      current += 1;
      finished = false;
      if (additions[current] !== boundary.migration) return 1490;
    } else if (boundary.operation === 'UPDATE') {
      if (current < 0 || additions[current] !== boundary.migration) return 1492;
      if (finished && !boundary.finished) return 1493;
      finished = boundary.finished;
    } else {
      return 1496;
    }
  }
  if (additions.length === 0 || current !== additions.length - 1 || !finished) return 1499;
  return null;
}

/**
 * The history writes an observer WOULD have recorded. DERIVED from the
 * captured deltas and Prisma's documented write order (insert, step, finish),
 * not observed: this fixture installs no observer.
 */
function derivedBoundaries({ attemptHadLogs, includeFailureAndResolve }) {
  const events = [];
  if (includeFailureAndResolve) {
    events.push({ operation: 'INSERT', migration: FAILED_NAME, finished: false, rolledBack: false });
    if (attemptHadLogs) events.push({ operation: 'UPDATE', migration: FAILED_NAME, finished: false, rolledBack: false });
    events.push({ operation: 'UPDATE', migration: FAILED_NAME, finished: false, rolledBack: true });
  }
  for (const name of [...CANDIDATE_ONLY].sort(byPath)) {
    events.push({ operation: 'INSERT', migration: name, finished: false, rolledBack: false });
    events.push({ operation: 'UPDATE', migration: name, finished: false, rolledBack: false });
    events.push({ operation: 'UPDATE', migration: name, finished: true, rolledBack: false });
  }
  return events;
}

const FROZEN_EXPECTED = Object.freeze({
  exactHistory: 'candidate history row count',
  baselineRetained: null,
  additions: 'history additions',
  reconciliation: 'TENANT_HEALTH_RECONCILIATION_MIGRATIONS_UNVERIFIED',
  observerWholeSequence: 1485,
  observerSecondDeployOnly: null,
  withoutAttemptExactHistory: null,
  withoutAttemptReconciliation: null,
});

// -- 7b. THE PRISTINE REFERENCE, THE COMPARISON, THE ROLLBACK TIME ORDER AND
// THE TRANSITION GUARDS.

/**
 * SQL_COMPONENTS' fields per kind, in its order. `safe` values are printed
 * raw; each `sens` value arrives as a server-side sha256 and is kept and
 * printed only keyed (keyedDigest); `counts` are printed.
 */
const COMPONENT_FIELDS = Object.freeze({
  a: Object.freeze({ safe: ['attnum', 'type', 'notNull', 'identity', 'generated'], sens: ['default'],
    counts: ['defaults'] }),
  c: Object.freeze({ safe: ['relkind', 'persistence', 'rowSecurity', 'forceRowSecurity'], sens: ['acl'],
    counts: ['aclEntries'] }),
  e: Object.freeze({ safe: ['sortOrder'], sens: [], counts: [] }),
  f: Object.freeze({ safe: ['prokind', 'securityDefiner', 'volatility'], sens: ['body', 'config', 'acl'],
    counts: ['aclEntries'] }),
  i: Object.freeze({ safe: ['valid', 'ready', 'live'], sens: ['definition'], counts: [] }),
  k: Object.freeze({ safe: ['contype', 'validated', 'deferrable', 'deferred'], sens: ['definition'], counts: [] }),
  n: Object.freeze({ safe: [], sens: ['acl'], counts: ['aclEntries'] }),
  p: Object.freeze({ safe: ['command', 'permissive'], sens: ['using', 'withCheck', 'roles'], counts: ['roles'] }),
  t: Object.freeze({ safe: ['enabled'], sens: ['definition'], counts: [] }),
  x: Object.freeze({ safe: ['version'], sens: [], counts: [] }),
});
const SHA256_HEX = /^[0-9a-f]{64}$/;
const OTHER_KEYED = 'f'.repeat(KEYED_DIGEST_HEX);

/** HMAC-SHA256 under this run's never-printed key, labelled per field, truncated to KEYED_DIGEST_HEX hex digits. */
const keyedDigest = (key, label, value) => createHmac('sha256', key).update(`${label}\n${value}`).digest('hex')
  .slice(0, KEYED_DIGEST_HEX);

/**
 * SQL_COMPONENTS' rows, validated and keyed, sorted by kind and key. Refuses
 * an unknown kind, a field count that does not match COMPONENT_FIELDS, a
 * sensitive value or item that is not a sha256, a duplicate key within a kind,
 * or more than COMPONENT_CAP rows.
 */
function keyComponents(rows, key) {
  if (!Array.isArray(rows)) return { ok: false, reason: 'COMPONENTS_MALFORMED', components: null };
  if (rows.length > COMPONENT_CAP) return { ok: false, reason: 'COMPONENTS_OVER_CAP', components: null };
  const seen = new Set();
  const components = [];
  for (const row of rows) {
    const fields = COMPONENT_FIELDS[row?.kind];
    if (fields === undefined || typeof row.key !== 'string' || row.key.length === 0
      || !Array.isArray(row.safe) || row.safe.length !== fields.safe.length
      || !row.safe.every((value) => typeof value === 'string')
      || !Array.isArray(row.sens) || row.sens.length !== fields.sens.length
      || !row.sens.every((value) => typeof value === 'string' && SHA256_HEX.test(value))
      || !Array.isArray(row.counts) || row.counts.length !== fields.counts.length
      || !row.counts.every(Number.isInteger) || typeof row.item !== 'string' || !SHA256_HEX.test(row.item)) {
      return { ok: false, reason: 'COMPONENTS_MALFORMED', components: null };
    }
    const id = `${row.kind}\n${row.key}`;
    if (seen.has(id)) return { ok: false, reason: 'COMPONENTS_DUPLICATE_KEY', components: null };
    seen.add(id);
    components.push({ kind: row.kind, key: row.key, safe: [...row.safe],
      sens: row.sens.map((value, index) => keyedDigest(key, `${row.kind}.${fields.sens[index]}`, value)),
      counts: [...row.counts], item: keyedDigest(key, `${row.kind}.item`, row.item) });
  }
  components.sort((left, right) => byPath(`${left.kind}\n${left.key}`, `${right.kind}\n${right.key}`));
  return { ok: true, reason: null, components };
}

/** The printed form of one component; the set's digest is sha256(canonical(records)). */
const componentRecord = (component) => [component.kind, component.key, component.safe, component.sens,
  component.counts, component.item];
const componentsDigest = (components) => sha256(canonical(components.map(componentRecord)));
const countByKind = (components) => {
  const counts = {};
  for (const component of components) counts[component.kind] = (counts[component.kind] ?? 0) + 1;
  return counts;
};
/** Whether SQL_SCHEMA_KINDS' per-kind counts and the components' counts are the same, kind for kind. */
const kindsAgree = (kinds, components) => {
  const counted = countByKind(components);
  const listed = Object.fromEntries(kinds.map((row) => [row.kind, row.items]));
  const pairs = (object) => Object.keys(object).sort(byPath).map((kind) => [kind, object[kind]]);
  return canonical(pairs(counted)) === canonical(pairs(listed));
};
const kindsSum = (kinds) => kinds.reduce((sum, row) => sum + row.items, 0);
const rolesOf = (value) => ({ roles: value.roles, role_settings: value.role_settings,
  server_settings: value.server_settings });
const structureSound = (structure) => structure !== null && typeof structure === 'object'
  && structure.unusable_indexes === 0 && structure.unvalidated_constraints === 0
  && structure.exact_source_index_present === 1 && structure.exact_source_index_valid === 1;
/** Everything a full capture holds, as one comparable string. */
const referenceKey = (read) => canonical({ rows: read.rows, ledgerTable: read.ledgerTable, schema: read.schema,
  data: read.data, roles: read.roles, kinds: read.kinds, components: read.components.map(componentRecord),
  structure: read.structure });

/**
 * THE REFERENCE ADMISSION. The pristine reference is admitted only when every
 * condition holds; otherwise every failed condition is returned. Any malformed
 * input refuses.
 */
function admitReference(input) {
  const reasons = new Set();
  const flag = (condition, reason) => { if (!condition) reasons.add(reason); };
  try {
    const { receipt, session, identity } = input;
    flag(typeof receipt.name === 'string' && OWNED_NAME.test(receipt.name) && receipt.name.startsWith(REFERENCE_PREFIX)
      && receipt.owner === REGISTERED_ROLE && typeof receipt.oid === 'string' && /^[0-9]+$/.test(receipt.oid)
      && session.oid === receipt.oid && session.name === receipt.name && identity.database_name === receipt.name,
    'IDENTITY');
    flag(identity.current_user_name === REGISTERED_ROLE && identity.session_user_name === REGISTERED_ROLE, 'ROLE');
    flag(input.deploy.classification === 'APPLIED_ALL_101', 'DEPLOY');
    flag(Array.isArray(input.reads) && input.reads.length === 2, 'READS');
    const [first, second] = input.reads;
    flag(referenceKey(first) === referenceKey(second), 'UNSTABLE');
    const rows = first.rows;
    flag(ledgerTableSound(first.ledgerTable, rows.length), 'LEDGER_TABLE');
    flag(rows.length === CANDIDATE_MIGRATIONS.count, 'ROW_COUNT');
    const ids = rows.map((row) => row.id);
    flag(new Set(ids).size === ids.length && ids.every((id) => typeof id === 'string' && id.length > 0),
      'DUPLICATE_ID');
    flag(rows.map((row) => row.migration_name).join(',') === input.candidateNames.join(','), 'NAMES');
    flag(rows.every((row) => row.finished_at !== null), 'UNFINISHED');
    flag(rows.every((row) => row.rolled_back_at === null), 'ROLLED_BACK');
    flag(rows.every((row) => row.logs_null === true), 'LOGS');
    flag(rows.every((row) => /^[1-9][0-9]*$/.test(row.steps)), 'STEPS');
    flag(rows.every((row) => row.checksum === input.checksums[row.migration_name]), 'CHECKSUM');
    flag(structureSound(first.structure), 'STRUCTURE');
    flag(first.components.length <= COMPONENT_CAP && kindsAgree(first.kinds, first.components)
      && kindsSum(first.kinds) === first.schema.items
      && new Set(first.components.map((component) => `${component.kind}\n${component.key}`)).size
        === first.components.length, 'COMPONENTS');
    flag(first.data.complete === true, 'DATA');
    flag(input.quiet.otherClients === 0 && input.quiet.prismaLocks === 0, 'QUIET');
    flag(canonical(rolesOf(input.rolesAfter)) === canonical(rolesOf(input.rolesBefore)), 'ROLES');
  } catch {
    reasons.add('MALFORMED_EVIDENCE');
  }
  return Object.freeze({ admitted: reasons.size === 0, reasons: [...reasons].sort(byPath) });
}

/**
 * REFERENCE CONTAMINATION, ROLE AND TARGET CONTROLS. Each mutates a deep copy
 * of the real reference admission input and must be refused for its reason.
 */
const REFERENCE_CONTROLS = Object.freeze([
  ['extra_ledger_row', (c) => bothReads(c, (r) => {
    r.rows.push({ ...r.rows[0], id: SYNTHETIC_ID });
    r.ledgerTable.row_count += 1;
  }), 'ROW_COUNT'],
  ['missing_ledger_row', (c) => bothReads(c, (r) => { r.rows.pop(); r.ledgerTable.row_count -= 1; }), 'ROW_COUNT'],
  ['unfinished_row', (c) => bothReads(c, (r) => { r.rows[0].finished_at = null; }), 'UNFINISHED'],
  ['rolled_back_row', (c) => bothReads(c, (r) => { r.rows[0].rolled_back_at = r.rows[0].started_at; }), 'ROLLED_BACK'],
  ['logs_present', (c) => bothReads(c, (r) => { r.rows[0].logs_null = false; r.rows[0].logs_digest = ZEROS; }), 'LOGS'],
  ['zero_steps', (c) => bothReads(c, (r) => { r.rows[0].steps = '0'; }), 'STEPS'],
  ['checksum_changed', (c) => bothReads(c, (r) => { r.rows[0].checksum = ZEROS; }), 'CHECKSUM'],
  ['foreign_name', (c) => bothReads(c, (r) => { r.rows[0].migration_name = '20990101000000_foreign'; }), 'NAMES'],
  ['duplicate_id', (c) => bothReads(c, (r) => { r.rows[1].id = r.rows[0].id; }), 'DUPLICATE_ID'],
  ['ledger_trigger', (c) => bothReads(c, (r) => { r.ledgerTable.triggers = 1; }), 'LEDGER_TABLE'],
  ['unvalidated_constraint', (c) => bothReads(c, (r) => { r.structure.unvalidated_constraints = 1; }), 'STRUCTURE'],
  ['unusable_index', (c) => bothReads(c, (r) => { r.structure.unusable_indexes = 1; }), 'STRUCTURE'],
  ['exact_source_index_missing', (c) => bothReads(c, (r) => {
    r.structure.exact_source_index_present = 0;
    r.structure.exact_source_index_valid = 0;
  }), 'STRUCTURE'],
  ['component_not_in_kinds', (c) => bothReads(c, (r) => {
    r.components.push({ ...r.components[0], key: `${r.components[0].key}_control_extra` });
  }), 'COMPONENTS'],
  ['duplicate_component_key', (c) => bothReads(c, (r) => {
    r.components.push({ ...r.components[0] });
    for (const row of r.kinds) if (row.kind === r.components[0].kind) row.items += 1;
    r.schema.items += 1;
  }), 'COMPONENTS'],
  ['kinds_disagree_with_schema_items', (c) => bothReads(c, (r) => { r.schema.items += 1; }), 'COMPONENTS'],
  ['unstable_ledger', (c) => { c.reads[1].rows[0].xmin = `${c.reads[1].rows[0].xmin}1`; }, 'UNSTABLE'],
  ['unstable_schema', (c) => { c.reads[1].schema.digest = ZEROS; }, 'UNSTABLE'],
  ['unstable_components', (c) => { c.reads[1].components[0].item = OTHER_KEYED; }, 'UNSTABLE'],
  ['unstable_data', (c) => { c.reads[1].data.digest = ZEROS; }, 'UNSTABLE'],
  ['data_incomplete', (c) => bothReads(c, (r) => { r.data.complete = false; }), 'DATA'],
  ['other_session', (c) => { c.quiet.otherClients = 1; }, 'QUIET'],
  ['lock_holder', (c) => { c.quiet.prismaLocks = 1; }, 'QUIET'],
  ['cluster_roles_changed', (c) => { c.rolesAfter.roles = ZEROS; }, 'ROLES'],
  ['session_on_job_database', (c) => { c.identity.database_name = REGISTERED_DATABASE; }, 'IDENTITY'],
  ['other_oid', (c) => { c.session.oid = `${c.session.oid}0`; }, 'IDENTITY'],
  ['trial_name_as_reference', (c) => {
    c.receipt.name = `${TRIAL_PREFIX}${c.receipt.name.slice(REFERENCE_PREFIX.length)}`;
  }, 'IDENTITY'],
  ['role_confusion_current_user', (c) => { c.identity.current_user_name = 'postgres'; }, 'ROLE'],
  ['role_confusion_session_user', (c) => { c.identity.session_user_name = 'postgres'; }, 'ROLE'],
  ['deploy_unrelated', (c) => { c.deploy.classification = 'UNRELATED'; }, 'DEPLOY'],
  ['malformed', (c) => { c.reads[0].rows = null; }, 'MALFORMED_EVIDENCE'],
].map((entry) => Object.freeze(entry)));

function runReferenceControls(input) {
  const original = canonical(input);
  return REFERENCE_CONTROLS.map(([name, mutate, expected]) => {
    const copy = structuredClone(input);
    let mutated = true;
    try { mutate(copy); } catch { mutated = false; }
    const verdict = admitReference(copy);
    return { name, expected, held: mutated && canonical(copy) !== original && !verdict.admitted
      && verdict.reasons.includes(expected) };
  });
}

/**
 * Per-object differences of `other` against the pristine components. Equal
 * objects have equal keyed item digests. For a changed object each differing
 * field is named: safe fields and counts with both values, sensitive fields
 * only as unequal. Keys are printed only for objects the pristine reference
 * holds; an object only `other` holds is printed as '#' and a keyed digest of
 * its key. At most DIFFERENCES_PER_KIND differences per kind are listed; the
 * totals are always complete. `consistent` is false if any object's item
 * digest and its fields disagree.
 */
function compareComponents(pristine, other, key) {
  const index = (list) => new Map(list.map((component) => [`${component.kind}\n${component.key}`, component]));
  const left = index(pristine);
  const right = index(other);
  const totals = {};
  const differences = {};
  let consistent = true;
  const total = (kind) => {
    totals[kind] ??= { pristine: 0, other: 0, missing: 0, extra: 0, changed: 0, fields: {} };
    differences[kind] ??= [];
    return totals[kind];
  };
  const list = (kind, entry) => { if (differences[kind].length < DIFFERENCES_PER_KIND) differences[kind].push(entry); };
  for (const component of pristine) total(component.kind).pristine += 1;
  for (const component of other) total(component.kind).other += 1;
  for (const [id, mine] of left) {
    const theirs = right.get(id);
    const kindTotal = total(mine.kind);
    if (theirs === undefined) {
      kindTotal.missing += 1;
      list(mine.kind, { op: 'missing', key: mine.key });
      continue;
    }
    const fields = COMPONENT_FIELDS[mine.kind];
    const changed = [];
    fields.safe.forEach((field, i) => {
      if (mine.safe[i] !== theirs.safe[i]) changed.push({ field, pristine: mine.safe[i], other: theirs.safe[i] });
    });
    fields.sens.forEach((field, i) => { if (mine.sens[i] !== theirs.sens[i]) changed.push({ field, equal: false }); });
    fields.counts.forEach((field, i) => {
      if (mine.counts[i] !== theirs.counts[i]) {
        changed.push({ field, pristine: mine.counts[i], other: theirs.counts[i] });
      }
    });
    const itemEqual = mine.item === theirs.item;
    if (itemEqual !== (changed.length === 0)) consistent = false;
    if (itemEqual && changed.length === 0) continue;
    kindTotal.changed += 1;
    for (const { field } of changed) kindTotal.fields[field] = (kindTotal.fields[field] ?? 0) + 1;
    list(mine.kind, { op: 'changed', key: mine.key, fields: changed });
  }
  for (const [id, theirs] of right) {
    if (left.has(id)) continue;
    total(theirs.kind).extra += 1;
    list(theirs.kind, { op: 'extra', key: `#${keyedDigest(key, `${theirs.kind}.key`, theirs.key)}` });
  }
  const kinds = Object.keys(totals).sort(byPath);
  const equal = kinds.every((kind) => totals[kind].missing === 0 && totals[kind].extra === 0
    && totals[kind].changed === 0);
  return { equal, consistent,
    totals: Object.fromEntries(kinds.map((kind) => [kind, totals[kind]])),
    differences: Object.fromEntries(kinds.map((kind) => [kind, differences[kind]])),
    unlisted: Object.fromEntries(kinds.map((kind) => [kind,
      totals[kind].missing + totals[kind].extra + totals[kind].changed - differences[kind].length])) };
}

/**
 * The data comparison: per table its row count and content digest, per
 * sequence its state. Printed: names the pristine reference holds, both row
 * counts, and whether content or state is equal. Never a row, a content
 * digest or a sequence value.
 */
function compareData(pristine, other, key) {
  const index = (entries) => new Map(entries.map((entry) => [`${entry.kind}\n${entry.name}`, entry]));
  const left = index(pristine.entries);
  const right = index(other.entries);
  const listed = [];
  let count = 0;
  const add = (entry) => {
    count += 1;
    if (listed.length < DIFFERENCES_PER_KIND) listed.push(entry);
  };
  for (const [id, mine] of left) {
    const theirs = right.get(id);
    if (theirs === undefined) add({ op: 'missing', kind: mine.kind, name: mine.name });
    else if (mine.kind === 'r' && (mine.n !== theirs.n || mine.h !== theirs.h)) {
      add({ op: 'changed', kind: 'r', name: mine.name, rows: [mine.n, theirs.n], contentEqual: mine.h === theirs.h });
    } else if (mine.kind === 's' && mine.value !== theirs.value) add({ op: 'changed', kind: 's', name: mine.name,
      stateEqual: false });
  }
  for (const [id, theirs] of right) {
    if (!left.has(id)) {
      add({ op: 'extra', kind: theirs.kind, name: `#${keyedDigest(key, `data.${theirs.kind}`, theirs.name)}` });
    }
  }
  const digestEqual = pristine.digest === other.digest;
  return { equal: count === 0 && digestEqual, digestEqual, differences: count, listed,
    consistent: (count === 0) === digestEqual };
}

/**
 * The trial's final ledger against the pristine one: the same 101 names, each
 * finished and not rolled back, with the same checksum, step count and no
 * logs; and exactly one more row, the preserved attempt (FAILED_NAME, its
 * checksum, rolled back, unfinished, 0 steps). Ids and times are per database
 * and not compared.
 */
function compareLedger(pristineRows, trialRows) {
  const reasons = new Set();
  const done = (row) => row.finished_at !== null && row.rolled_back_at === null;
  const finished = (rows) => rows.filter(done)
    .map((row) => canonical([row.migration_name, row.checksum, row.steps, row.logs_null])).sort(byPath);
  if (pristineRows.length !== CANDIDATE_MIGRATIONS.count || trialRows.length !== CANDIDATE_MIGRATIONS.count + 1) {
    reasons.add('ROW_COUNT');
  }
  if (canonical(finished(pristineRows)) !== canonical(finished(trialRows))) reasons.add('FINISHED_ROWS');
  const rest = trialRows.filter((row) => !done(row));
  if (rest.length !== 1 || rest[0].migration_name !== FAILED_NAME || rest[0].checksum !== FAILED_SHA256
    || rest[0].rolled_back_at === null || rest[0].finished_at !== null || rest[0].steps !== '0') {
    reasons.add('PRESERVED_ATTEMPT');
  }
  return { equivalent: reasons.size === 0, reasons: [...reasons].sort(byPath) };
}

/**
 * THE FINAL COMPARISON. `instrument` lists every reason the comparison itself
 * cannot be trusted; then the run is INVALID, never a divergence. `equal` is
 * true only for a complete exact match: schema digest and item count, every
 * kind's digest and positionless digest, every object's components, the data
 * digest with every table and sequence, the ledger equivalence and the trial's
 * structure.
 */
function comparePristine(pristine, trial, key) {
  const instrument = new Set();
  const components = compareComponents(pristine.components, trial.components, key);
  if (!components.consistent) instrument.add('COMPONENT_FIELDS_DISAGREE_WITH_ITEMS');
  for (const side of [pristine, trial]) {
    if (!kindsAgree(side.kinds, side.components)) instrument.add('KINDS_DISAGREE_WITH_COMPONENTS');
    if (kindsSum(side.kinds) !== side.schema.items) instrument.add('KINDS_DISAGREE_WITH_SCHEMA_ITEMS');
    if (side.data.complete !== true) instrument.add('DATA_INCOMPLETE');
  }
  const schemaEqual = pristine.schema.digest === trial.schema.digest && pristine.schema.items === trial.schema.items;
  if (schemaEqual !== components.equal) instrument.add('SCHEMA_DIGEST_DISAGREES_WITH_COMPONENTS');
  const byKind = (rows) => new Map(rows.map((row) => [row.kind, row]));
  const mine = byKind(pristine.kinds);
  const theirs = byKind(trial.kinds);
  const kinds = [...new Set([...mine.keys(), ...theirs.keys()])].sort(byPath).map((kind) => ({ kind,
    pristineItems: mine.get(kind)?.items ?? 0, items: theirs.get(kind)?.items ?? 0,
    equal: mine.get(kind)?.digest === theirs.get(kind)?.digest,
    positionlessEqual: mine.get(kind)?.positionless === theirs.get(kind)?.positionless }));
  for (const entry of kinds) {
    const kindTotal = components.totals[entry.kind];
    const componentsEqual = kindTotal === undefined
      || (kindTotal.missing === 0 && kindTotal.extra === 0 && kindTotal.changed === 0);
    if (entry.equal !== componentsEqual) instrument.add('KIND_DIGEST_DISAGREES_WITH_COMPONENTS');
  }
  const data = compareData(pristine.data, trial.data, key);
  if (!data.consistent) instrument.add('DATA_DIGEST_DISAGREES_WITH_ENTRIES');
  const ledger = compareLedger(pristine.rows, trial.rows);
  const structureHolds = structureSound(trial.structure);
  const equal = schemaEqual && kinds.every((entry) => entry.equal && entry.positionlessEqual) && components.equal
    && data.equal && ledger.equivalent && structureHolds;
  return { instrumentValid: instrument.size === 0, instrument: [...instrument].sort(byPath), equal, schemaEqual,
    kinds, components, data, ledger, structureHolds };
}

/**
 * The comparison's own controls, on a trial-shaped copy of the REAL pristine
 * set (its objects and data, its ledger plus one synthetic preserved attempt):
 * the unchanged copy must be equal; each injected difference must be found as
 * a divergence of its kind with the comparison still valid; and a digest that
 * disagrees with its own components must make the comparison INVALID, never a
 * divergence.
 */
function runComparisonControls(pristine, key) {
  const base = () => {
    const copy = structuredClone(pristine);
    const attempt = copy.rows.find((row) => row.migration_name === FAILED_NAME);
    copy.rows.push({ ...attempt, id: SYNTHETIC_ID, finished_at: null, rolled_back_at: attempt.started_at, steps: '0' });
    return copy;
  };
  const touchKind = (copy, kind) => {
    copy.schema.digest = ZEROS;
    for (const row of copy.kinds) {
      if (row.kind === kind) {
        row.digest = ZEROS;
        row.positionless = ZEROS;
      }
    }
  };
  const first = (copy, kind) => copy.components.find((component) => component.kind === kind);
  const resize = (copy, kind, by) => {
    for (const row of copy.kinds) if (row.kind === kind) row.items += by;
    copy.schema.items += by;
  };
  const cases = [
    ['unchanged_copy_equal', () => {}, (r) => r.instrumentValid && r.equal],
    ['acl_changed', (copy) => {
      const relation = first(copy, 'c');
      relation.sens[0] = OTHER_KEYED;
      relation.counts[0] += 1;
      relation.item = OTHER_KEYED;
      touchKind(copy, 'c');
    }, (r) => r.instrumentValid && !r.equal && r.components.totals.c.fields.acl === 1
      && r.components.totals.c.fields.aclEntries === 1],
    ['constraint_validation_changed', (copy) => {
      const constraint = first(copy, 'k');
      constraint.safe[1] = constraint.safe[1] === 'true' ? 'false' : 'true';
      constraint.item = OTHER_KEYED;
      touchKind(copy, 'k');
    }, (r) => r.instrumentValid && !r.equal && r.components.totals.k.fields.validated === 1],
    ['object_missing', (copy) => {
      const relation = first(copy, 'c');
      copy.components = copy.components.filter((component) => component !== relation);
      resize(copy, 'c', -1);
      touchKind(copy, 'c');
    }, (r) => r.instrumentValid && !r.equal && r.components.totals.c.missing === 1],
    ['object_extra_printed_keyed', (copy) => {
      const relation = first(copy, 'c');
      copy.components.push({ ...structuredClone(relation), key: `${relation.key}_control_extra`, item: OTHER_KEYED });
      resize(copy, 'c', 1);
      touchKind(copy, 'c');
    }, (r) => r.instrumentValid && !r.equal && r.components.totals.c.extra === 1
      && r.components.differences.c.some((entry) => entry.op === 'extra' && /^#[0-9a-f]{16}$/.test(entry.key))],
    ['data_row_added', (copy) => {
      const table = copy.data.entries.find((entry) => entry.kind === 'r');
      table.n = String(Number(table.n) + 1);
      table.h = OTHER_KEYED;
      copy.data.digest = ZEROS;
    }, (r) => r.instrumentValid && !r.equal && r.data.differences === 1],
    ['ledger_attempt_missing', (copy) => { copy.rows = copy.rows.filter((row) => row.id !== SYNTHETIC_ID); },
      (r) => r.instrumentValid && !r.equal && r.ledger.reasons.includes('PRESERVED_ATTEMPT')],
    ['structure_not_valid', (copy) => { copy.structure.unvalidated_constraints = 1; },
      (r) => r.instrumentValid && !r.equal && !r.structureHolds],
    ['digest_changed_without_component', (copy) => { copy.schema.digest = ZEROS; },
      (r) => !r.instrumentValid && r.instrument.includes('SCHEMA_DIGEST_DISAGREES_WITH_COMPONENTS')],
    ['component_changed_without_digest', (copy) => {
      const relation = first(copy, 'c');
      relation.sens[0] = OTHER_KEYED;
      relation.item = OTHER_KEYED;
    }, (r) => !r.instrumentValid && r.instrument.includes('SCHEMA_DIGEST_DISAGREES_WITH_COMPONENTS')],
    ['field_changed_without_item', (copy) => { first(copy, 'k').safe[0] = 'z'; },
      (r) => !r.instrumentValid && r.instrument.includes('COMPONENT_FIELDS_DISAGREE_WITH_ITEMS')],
    ['data_digest_without_entries', (copy) => { copy.data.digest = ZEROS; },
      (r) => !r.instrumentValid && r.instrument.includes('DATA_DIGEST_DISAGREES_WITH_ENTRIES')],
  ];
  return cases.map(([name, mutate, expect]) => {
    const copy = base();
    let mutated = true;
    try { mutate(copy); } catch { mutated = false; }
    let held = false;
    try { held = mutated && expect(comparePristine(pristine, copy, key)) === true; } catch { held = false; }
    return { name, held };
  });
}

const SIGNED_INTEGER = /^-?[0-9]+$/;
/**
 * THE ROLLBACK TIME ORDER. ORDERED only if exactly one attempt row exists, its
 * rolled_back_at is present, not before its own start, not before any other
 * ledger event and not after the observation, every boolean agrees with its
 * microsecond difference, and the other events number exactly
 * `expectedOthers`. REVERSED when that evidence is complete and consistent but
 * a time is out of order. Anything else is MISSING_EVIDENCE.
 */
function checkRollbackOrder(record, expectedOthers) {
  const missing = (reason) => Object.freeze({ order: 'MISSING_EVIDENCE', reasons: [reason] });
  try {
    if (record === null || typeof record !== 'object') return missing('NO_RECORD');
    if (record.attempts !== 1) return missing('ATTEMPT_ROWS');
    if (record.other_events !== expectedOthers) return missing('OTHER_EVENTS');
    if (record.present !== true) return missing('ROLLED_BACK_AT_ABSENT');
    for (const field of ['not_before_start', 'not_before_other_events', 'not_after_observation']) {
      if (typeof record[field] !== 'boolean') return missing(`${field.toUpperCase()}_UNREAD`);
    }
    for (const field of ['after_start_us', 'after_other_events_us']) {
      if (typeof record[field] !== 'string' || !SIGNED_INTEGER.test(record[field])) {
        return missing(`${field.toUpperCase()}_UNREAD`);
      }
    }
    if (record.not_before_start !== (BigInt(record.after_start_us) >= 0n)
      || record.not_before_other_events !== (BigInt(record.after_other_events_us) >= 0n)) {
      return missing('BOOLEAN_CONTRADICTS_DIFFERENCE');
    }
    const reasons = [];
    if (!record.not_before_start) reasons.push('BEFORE_ITS_START');
    if (!record.not_before_other_events) reasons.push('BEFORE_AN_OTHER_EVENT');
    if (!record.not_after_observation) reasons.push('AFTER_THE_OBSERVATION');
    return Object.freeze({ order: reasons.length === 0 ? 'ORDERED' : 'REVERSED', reasons });
  } catch {
    return missing('MALFORMED');
  }
}

/**
 * The order check's own controls. Their base is the REAL record made ordered
 * (its row and event counts kept, its times set equal), so a real reversal
 * cannot hide a control and a real missing record fails the positives.
 */
const ROLLBACK_ORDER_CONTROLS = Object.freeze([
  ['positive_equal_times', () => {}, 'ORDERED'],
  ['positive_later_times', (r) => { r.after_start_us = '1500'; r.after_other_events_us = '20'; }, 'ORDERED'],
  ['reversed_before_its_start', (r) => { r.not_before_start = false; r.after_start_us = '-1500'; }, 'REVERSED'],
  ['reversed_before_an_other_event', (r) => { r.not_before_other_events = false; r.after_other_events_us = '-20'; },
    'REVERSED'],
  ['reversed_after_the_observation', (r) => { r.not_after_observation = false; }, 'REVERSED'],
  ['missing_rolled_back_at', (r) => {
    Object.assign(r, { present: false, not_before_start: null, not_before_other_events: null,
      not_after_observation: null, after_start_us: null, after_other_events_us: null });
  }, 'MISSING_EVIDENCE'],
  ['missing_record', null, 'MISSING_EVIDENCE'],
  ['missing_field', (r) => { delete r.after_start_us; }, 'MISSING_EVIDENCE'],
  ['non_numeric_difference', (r) => { r.after_other_events_us = '1.5e3'; }, 'MISSING_EVIDENCE'],
  ['boolean_contradicts_difference', (r) => { r.after_start_us = '-1'; }, 'MISSING_EVIDENCE'],
  ['second_attempt_row', (r) => { r.attempts = 2; }, 'MISSING_EVIDENCE'],
  ['wrong_event_count', (r) => { r.other_events -= 1; }, 'MISSING_EVIDENCE'],
].map((entry) => Object.freeze(entry)));

function runRollbackOrderControls(record, expectedOthers) {
  const base = record !== null && typeof record === 'object' ? { ...record, present: true, not_before_start: true,
    not_before_other_events: true, not_after_observation: true, after_start_us: '0', after_other_events_us: '0' }
    : null;
  return ROLLBACK_ORDER_CONTROLS.map(([name, mutate, expected]) => {
    let copy = structuredClone(base);
    let mutated = base !== null;
    try {
      if (mutate === null) copy = null;
      else mutate(copy);
    } catch { mutated = false; }
    const changed = expected === 'ORDERED' || canonical(copy) !== canonical(base);
    return { name, expected, held: mutated && changed && checkRollbackOrder(copy, expectedOthers).order === expected };
  });
}

/**
 * THE TRANSITION GUARD, before every create, deploy, resolve and drop of an
 * owned database. Seven separately named conditions; every failed one is
 * listed:
 *   TARGET     exactly the expected owned database (slot, name, OID, URL),
 *              whose name carries that slot's prefix; never the job database
 *              and never the other slot's database;
 *   OWNERSHIP  the catalog read just now (by name OR OID): exactly the
 *              expected owned databases exist, never two, no other prefixed;
 *   PROCESS    no owned Prisma group alive and no observer loop running;
 *   BUDGET     the work time left covers this transition's minimum;
 *   CLEANUP    nothing earlier is left unreleased;
 *   FAILURE    nothing failed before;
 *   ROLE       the acting session is the registered role on the expected
 *              database, and the cluster role digests (read on the admin
 *              session) are unchanged since the start.
 */
function transitionGuard(state) {
  const reasons = new Set();
  const flag = (condition, reason) => { if (!condition) reasons.add(reason); };
  try {
    const { target, expected, other, catalog, expectedCatalog } = state;
    const prefix = expected.slot === 'reference' ? REFERENCE_PREFIX : expected.slot === 'trial' ? TRIAL_PREFIX : null;
    flag(prefix !== null && target.slot === expected.slot && target.name === expected.name
      && target.oid === expected.oid && target.url === expected.url && typeof target.name === 'string'
      && OWNED_NAME.test(target.name) && target.name.startsWith(prefix) && target.name !== REGISTERED_DATABASE
      && target.url === `${REGISTERED_BASE}${target.name}` && target.url !== REGISTERED_CONNECTION
      && (target.oid === null || (typeof target.oid === 'string' && /^[0-9]+$/.test(target.oid)))
      && (other === null || (other.name !== target.name && (target.oid === null || other.oid !== target.oid))),
    'TARGET');
    flag([catalog.reference, catalog.trial, catalog.prefixed].every(Number.isInteger)
      && catalog.reference === expectedCatalog.reference && catalog.trial === expectedCatalog.trial
      && catalog.prefixed === expectedCatalog.reference + expectedCatalog.trial && catalog.prefixed <= 1, 'OWNERSHIP');
    flag(state.processes.alive === 0 && state.processes.watcherRunning === false, 'PROCESS');
    flag(Number.isFinite(state.budget.leftMs) && state.budget.leftMs >= state.budget.needMs, 'BUDGET');
    flag(Array.isArray(state.cleanup.unreleased) && state.cleanup.unreleased.length === 0, 'CLEANUP');
    flag(state.failure === null, 'FAILURE');
    flag(state.session.current_user_name === REGISTERED_ROLE && state.session.session_user_name === REGISTERED_ROLE
      && state.session.database_name === state.expectedSessionDatabase
      && canonical(rolesOf(state.roles.now)) === canonical(rolesOf(state.roles.before)), 'ROLE');
  } catch {
    reasons.add('MALFORMED_EVIDENCE');
  }
  return Object.freeze({ ok: reasons.size === 0, reasons: [...reasons].sort(byPath) });
}

/** The guard's controls, run on copies of the real state at the trial's creation and at the resolve. */
const TRANSITION_GUARD_CONTROLS = Object.freeze([
  ['wrong_target_job_database', (c) => { c.target.name = REGISTERED_DATABASE; c.target.url = REGISTERED_CONNECTION; },
    'TARGET'],
  ['wrong_target_other_slot', (c) => { c.target.slot = c.target.slot === 'trial' ? 'reference' : 'trial'; }, 'TARGET'],
  ['wrong_target_other_database', (c) => {
    c.target.name = c.other.name;
    c.target.url = `${REGISTERED_BASE}${c.other.name}`;
  }, 'TARGET'],
  ['wrong_target_oid', (c) => { c.target.oid = `${c.target.oid ?? '1'}0`; }, 'TARGET'],
  ['wrong_target_url', (c) => { c.target.url = `${c.target.url}?host=elsewhere`; }, 'TARGET'],
  ['ownership_both_present', (c) => { c.catalog.reference = 1; c.catalog.trial = 1; c.catalog.prefixed = 2; },
    'OWNERSHIP'],
  ['ownership_unread', (c) => { c.catalog.reference = null; }, 'OWNERSHIP'],
  ['ownership_foreign_prefixed', (c) => { c.catalog.prefixed += 1; }, 'OWNERSHIP'],
  ['process_alive', (c) => { c.processes.alive = 1; }, 'PROCESS'],
  ['watcher_running', (c) => { c.processes.watcherRunning = true; }, 'PROCESS'],
  ['budget_short', (c) => { c.budget.leftMs = c.budget.needMs - 1; }, 'BUDGET'],
  ['cleanup_reference_client_open', (c) => { c.cleanup.unreleased = ['reference_client']; }, 'CLEANUP'],
  ['cleanup_reference_drop_failed', (c) => { c.cleanup.unreleased = ['reference_database']; }, 'CLEANUP'],
  ['prior_failure', (c) => { c.failure = 'HAW70_PRTRIAL_CONTROL'; }, 'FAILURE'],
  ['role_confusion_current_user', (c) => { c.session.current_user_name = 'postgres'; }, 'ROLE'],
  ['role_confusion_session_user', (c) => { c.session.session_user_name = 'postgres'; }, 'ROLE'],
  ['role_confusion_session_database', (c) => {
    c.session.database_name = c.expectedSessionDatabase === REGISTERED_DATABASE ? c.other.name : REGISTERED_DATABASE;
  }, 'ROLE'],
  ['role_confusion_cluster_roles_changed', (c) => { c.roles.now.roles = ZEROS; }, 'ROLE'],
  ['malformed', (c) => { c.target = null; }, 'MALFORMED_EVIDENCE'],
].map((entry) => Object.freeze(entry)));

function runTransitionGuardControls(state) {
  const original = canonical(state);
  const results = [{ name: `${state.transition}:positive_actual`, expected: null, held: transitionGuard(state).ok }];
  for (const [name, mutate, expected] of TRANSITION_GUARD_CONTROLS) {
    const copy = structuredClone(state);
    let mutated = true;
    try { mutate(copy); } catch { mutated = false; }
    const verdict = transitionGuard(copy);
    results.push({ name: `${state.transition}:${name}`, expected,
      held: mutated && canonical(copy) !== original && !verdict.ok && verdict.reasons.includes(expected) });
  }
  return results;
}

// ---------------------------------------------------------------------------
// 8. THE FIXTURE
// ---------------------------------------------------------------------------

test('HAW-70: pristine 101-migration reference, proved and dropped, then one failed-attempt trial compared '
  + 'with it; registered disposable service only', { timeout: TEST_TIMEOUT_MS, concurrency: false }, async (t) => {
  const T0 = Date.now();
  const WORK_DEADLINE = T0 + WORK_BUDGET_MS;
  const HARD_DEADLINE = T0 + HARD_BUDGET_MS;
  GIT_CLOCK.workDeadline = WORK_DEADLINE;
  const workLeft = () => WORK_DEADLINE - Date.now();
  /** A wait that never passes HARD_DEADLINE. */
  const capped = (cap) => Math.min(cap, HARD_DEADLINE - Date.now());
  /** This run's key for every keyed digest. Never printed and never placed in the evidence. */
  const KEY = randomBytes(32);

  const evidence = {
    kind: 'HAW70_PRISTINE_REFERENCE_FAILED_ATTEMPT_TRIAL', version: 1, releaseProof: false, authorisesRollout: false,
    outcome: 'INVALID', disposition: null, failure: null, step: 'context',
    budget: { workMs: WORK_BUDGET_MS, hardMs: HARD_BUDGET_MS, elapsedMs: null, withinHardDeadline: null },
    context: null, source: null, toolchain: null, server: null, transitions: {}, transitionGuardControls: {},
    prisma: {}, quiet: {}, reference: null, jobDiagnostic: null, observation: null, candidate: null,
    releasedStart: null, admission: null, resolve: null, rollbackOrder: null, continuation: null, comparison: null,
    noops: {}, preservedAttempt: null, gates: { executedByThisFile: [], mirroredNotExecuted: [] }, frozen: null,
    history: { baseline: null, stages: {} }, untouched: null, cleanup: {},
  };
  let primary = null;
  let step = 'context';
  /** A step starts only before WORK_DEADLINE. */
  const enter = (name) => {
    step = name;
    evidence.step = name;
    requireThat(Date.now() < WORK_DEADLINE, `HAW70_PRTRIAL_BUDGET_${name.toUpperCase()}`);
  };
  /** An executed gate of this file, recorded only once it has passed. */
  const gate = (name) => { evidence.gates.executedByThisFile.push(name); };

  // Resources this test owns, each registered at its positive receipt.
  const clients = [];
  const children = [];
  let stageRoot = null;
  let linkPath = null;
  let pg = null;
  let admin = null;
  let referenceClient = null;
  let observer = null;
  let blocker = null;
  let blockerTransactionOpen = false;
  let watcher = null;
  const ownedSlot = (slot, prefix) => ({ slot, prefix, name: null, url: null, createIssued: false,
    createSucceeded: false, receipt: null, dropped: false, absent: null, release: null });
  const owned = { reference: ownedSlot('reference', REFERENCE_PREFIX), trial: ownedSlot('trial', TRIAL_PREFIX) };
  let untouchedBefore = null;
  // Printed in the finally block, in parts: the reference's raw ledger rows,
  // the pristine components and the trial's raw baseline rows.
  let referenceRows = null;
  let pristineComponents = null;
  let baselineHistory = null;
  let pristine = null;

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

  // -- Guards and owned databases.
  /** One admin statement: each slot by name OR OID, every prefixed database, the cluster role digests. */
  const guardState = async () => one(admin.client, SQL_GUARD_STATE, [owned.reference.name,
    owned.reference.receipt?.oid ?? null, owned.trial.name, owned.trial.receipt?.oid ?? null]);
  /** What is still unreleased that a transition of `slot` requires released. */
  const unreleased = (slot, blockerMayBeOpen) => {
    const list = [];
    if (slot === 'trial') {
      if (referenceClient !== null && !cleanClose(referenceClient.closeResult)) list.push('reference_client');
      if (owned.reference.createIssued && !(owned.reference.dropped && owned.reference.absent === true)) {
        list.push('reference_database');
      }
      if (!blockerMayBeOpen && blocker !== null && !(cleanClose(blocker.closeResult) && !blockerTransactionOpen)) {
        list.push('blocker');
      }
    }
    return list;
  };
  /**
   * THE TRANSITION GUARD, read and recorded; refuses on any failed condition.
   * `create`: before CREATE, on the admin session. `act`: on the slot's own
   * client, whose connected database's name and OID are read as the target.
   */
  const guard = async (transition, slot, { phase, needMs, client = null, blockerMayBeOpen = false }) => {
    const entry = owned[slot];
    const otherEntry = owned[slot === 'reference' ? 'trial' : 'reference'];
    const acting = phase === 'create' ? admin : client;
    const catalog = await guardState();
    const session = { ...(await one(acting.client, SQL_IDENTITY)) };
    const connected = phase === 'act' ? { ...(await one(acting.client, SQL_SESSION_DATABASE)) } : null;
    const state = {
      transition,
      target: { slot, name: phase === 'act' ? connected.name : entry.name, oid: phase === 'act' ? connected.oid : null,
        url: entry.url },
      expected: { slot, name: entry.name, oid: phase === 'act' ? entry.receipt.oid : null,
        url: `${REGISTERED_BASE}${entry.name}` },
      other: otherEntry.receipt !== null ? { name: otherEntry.receipt.name, oid: otherEntry.receipt.oid }
        : otherEntry.name !== null ? { name: otherEntry.name, oid: null } : null,
      catalog: { reference: catalog.reference, trial: catalog.trial, prefixed: catalog.prefixed },
      expectedCatalog: phase === 'create' ? { reference: 0, trial: 0 }
        : { reference: slot === 'reference' ? 1 : 0, trial: slot === 'trial' ? 1 : 0 },
      processes: { alive: children.filter((entry) => entry.group !== 'gone').length,
        watcherRunning: watcher !== null && !watcher.joined },
      budget: { leftMs: workLeft(), needMs },
      cleanup: { unreleased: unreleased(slot, blockerMayBeOpen) },
      failure: primary === null ? null : primary.message,
      session: { database_name: session.database_name, current_user_name: session.current_user_name,
        session_user_name: session.session_user_name },
      expectedSessionDatabase: phase === 'create' ? REGISTERED_DATABASE : entry.name,
      roles: { before: rolesOf(untouchedBefore.cluster), now: rolesOf(catalog) },
    };
    const verdict = transitionGuard(state);
    evidence.transitions[transition] = { ok: verdict.ok, reasons: verdict.reasons, catalog: state.catalog,
      needMs, checked: ['TARGET', 'OWNERSHIP', 'PROCESS', 'BUDGET', 'CLEANUP', 'FAILURE', 'ROLE'] };
    requireThat(verdict.ok, `HAW70_PRTRIAL_GUARD_${transition.toUpperCase()}`);
    return state;
  };
  /** The guard's controls at one state; every control must hold. */
  const requireGuardControls = (state) => {
    const controls = runTransitionGuardControls(state);
    evidence.transitionGuardControls[state.transition] = controls.map(({ name, expected, held }) => ({ name,
      expected, held }));
    requireThat(controls.length === TRANSITION_GUARD_CONTROLS.length + 1 && controls.every((entry) => entry.held),
      `HAW70_PRTRIAL_GUARD_CONTROL_${state.transition.toUpperCase()}`);
  };
  /**
   * CREATE one owned database from template0, after its guard (and, for the
   * trial, the guard's controls). Owned only once CREATE returned success AND
   * its name, owner and OID were read back. Its name is never printed.
   */
  const createOwned = async (slot, context, { controls = false } = {}) => {
    const entry = owned[slot];
    const name = `${entry.prefix}${context.runId}_${context.runAttempt}_${randomBytes(8).toString('hex')}`;
    requireThat(OWNED_NAME.test(name) && name.startsWith(entry.prefix) && name.length <= 63,
      'HAW70_PRTRIAL_OWNED_NAME');
    entry.name = name;
    entry.url = `${REGISTERED_BASE}${name}`;
    requireThat(entry.url.startsWith(`postgresql://hawkview_ci:hawkview_ci@127.0.0.1:5432/${entry.prefix}`)
      && !/[?#]/.test(entry.url), 'HAW70_PRTRIAL_OWNED_URL');
    const state = await guard(`create_${slot}`, slot, { phase: 'create', needMs: MINIMUM_TRANSITION_WORK_MS });
    if (controls) requireGuardControls(state);
    entry.createIssued = true;
    await admin.client.query(`CREATE DATABASE "${name}" TEMPLATE template0`);
    entry.createSucceeded = true;
    const created = (await admin.client.query(SQL_SCRATCH_IDENTITY, [name])).rows;
    requireThat(created.length === 1 && created[0].name === name && created[0].owner === REGISTERED_ROLE
      && typeof created[0].oid === 'string' && /^[0-9]+$/.test(created[0].oid), 'HAW70_PRTRIAL_OWNED_RECEIPT');
    entry.receipt = Object.freeze({ name, oid: created[0].oid, owner: REGISTERED_ROLE });
    return entry;
  };
  /**
   * RELEASE one owned database: 374c11c6's scratch teardown, per slot, with
   * its checks named. Dropped only on a receipt, a matching re-read and no
   * connected client session; ordinary DROP, never FORCE. Otherwise left for
   * the service teardown. Absence by name and OID is read on every path that
   * can read. A release runs after any failure, so FAILURE does not gate it.
   * ONE release per slot, whatever its result: a later call (the teardown
   * after the main path) returns the recorded state and never drops again.
   */
  const releaseOwned = async (slot, where) => {
    const entry = owned[slot];
    if (entry.release !== null) return entry.release;
    const state = { createIssued: entry.createIssued, createSucceeded: entry.createSucceeded,
      owned: entry.receipt !== null, action: 'none', absent: null, releasedIn: where, checks: null };
    if (!entry.createIssued) return state;
    entry.release = state;
    if (!adminUsable()) {
      state.action = 'left_for_service_teardown_admin_unusable';
      return state;
    }
    if (entry.receipt === null) {
      // CREATE never positively succeeded with a captured identity: looked for, never dropped.
      const seen = await within(() => admin.client.query(SQL_NAME_PRESENT, [entry.name]),
        capped(TEARDOWN_CAP_MS.ownedRead));
      state.absent = seen.ok ? seen.value.rows[0].n === 0 : null;
      state.action = state.absent === true ? 'never_created' : 'unverified_left_for_service_teardown';
      entry.absent = state.absent;
      return state;
    }
    const own = slot === 'reference' ? [referenceClient] : [observer, blocker];
    const checks = {
      ownership: true,
      process: (watcher === null || watcher.joined) && children.every((entry) => entry.group === 'gone'),
      cleanup: own.every((handle) => handle === null || cleanClose(handle.closeResult))
        && !(slot === 'trial' && blockerTransactionOpen),
      budget: HARD_DEADLINE - Date.now() >= TEARDOWN_CAP_MS.ownedRead * 2 + TEARDOWN_CAP_MS.ownedDrop,
      target: null, sessions: null, failure: 'NOT_A_GATE_FOR_RELEASE',
    };
    state.checks = checks;
    const holds = [['process', checks.process], ['cleanup', checks.cleanup], ['budget', checks.budget]]
      .filter(([, ok]) => !ok).map(([label]) => label);
    if (holds.length > 0) {
      state.action = `left_for_service_teardown_${holds.join('_')}`;
    } else {
      const recheck = await within(() => admin.client.query(SQL_SCRATCH_IDENTITY, [entry.receipt.name]),
        capped(TEARDOWN_CAP_MS.ownedRead));
      const rows = recheck.ok ? recheck.value.rows : null;
      checks.target = rows !== null && rows.length === 1 && rows[0].oid === entry.receipt.oid
        && rows[0].name === entry.receipt.name && rows[0].owner === entry.receipt.owner;
      checks.sessions = checks.target ? rows[0].client_sessions : null;
      if (rows !== null && rows.length === 0) {
        state.action = 'unexpectedly_absent';
      } else if (!checks.target) {
        state.action = 'left_for_service_teardown_identity_unconfirmed';
      } else if (checks.sessions !== 0) {
        state.action = 'left_for_service_teardown_sessions_connected';
      } else {
        const dropped = await within(() => admin.client.query(`DROP DATABASE "${entry.receipt.name}"`),
          capped(TEARDOWN_CAP_MS.ownedDrop));
        state.action = dropped.ok ? 'dropped' : `drop_${outcomeLabel(dropped)}_left_for_service_teardown`;
      }
    }
    const gone = await within(() => admin.client.query(SQL_SCRATCH_PRESENT, [entry.receipt.name, entry.receipt.oid]),
      capped(TEARDOWN_CAP_MS.ownedRead));
    state.absent = gone.ok ? gone.value.rows[0].n === 0 : null;
    entry.dropped = state.action === 'dropped';
    entry.absent = state.absent;
    return state;
  };

  // -- Captures, quiet checks and Prisma steps, on any owned database.
  const quietOn = async (handle, oid, label, allowed) => {
    const end = Date.now() + BACKEND_EXIT_WAIT_MS;
    let others;
    for (;;) {
      others = (await one(handle.client, SQL_OTHER_CLIENTS, [oid, allowed])).n;
      if (others === 0 || Date.now() >= end) break;
      await sleep(POLL_INTERVAL_MS);
    }
    const locks = (await one(handle.client, SQL_PRISMA_LOCKS, [oid, PRISMA_ADVISORY_KEY])).n;
    evidence.quiet[label] = { otherClients: others, prismaLocks: locks };
    return others === 0 && locks === 0;
  };
  /**
   * ONE COMPLETE CAPTURE, in one REPEATABLE READ READ ONLY transaction on the
   * owned database's own client: every ledger row raw, the ledger table, the
   * schema digest, the data digest (every table's rows and every sequence,
   * with per-table and per-sequence entries kept in memory only) and the
   * session's role digests; with `full`, also the per-kind digests, the keyed
   * per-object components and the structure. Bounded as a whole; a capture
   * that does not finish refuses the run.
   */
  const captureOn = async (handle, readsEveryRow, { full = false } = {}) => {
    const read = await within(async () => {
      const client = handle.client;
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const rows = (await client.query(SQL_HISTORY_RAW, [FAILED_NAME])).rows.map(rawRow);
      const ledgerTable = await one(client, SQL_LEDGER_TABLE);
      const schema = await one(client, SQL_SCHEMA_DIGEST);
      const tables = (await client.query(SQL_DATA_TABLES)).rows;
      const lines = [];
      const entries = [];
      for (const { nsp, rel } of tables) {
        const digest = await one(client, sqlTableDigest(nsp, rel));
        lines.push(`r|${nsp}.${rel}|${digest.n}|${digest.h}`);
        entries.push({ kind: 'r', name: `${nsp}.${rel}`, n: digest.n, h: digest.h });
      }
      for (const sequence of (await client.query(SQL_DATA_SEQUENCES)).rows) {
        lines.push(`s|${sequence.nsp}.${sequence.seq}|${sequence.last_value}`);
        entries.push({ kind: 's', name: `${sequence.nsp}.${sequence.seq}`, value: sequence.last_value });
      }
      const roles = await one(client, SQL_ROLES_DIGEST);
      const extra = full ? {
        kinds: (await client.query(SQL_SCHEMA_KINDS)).rows.map((row) => ({ kind: row.kind, items: row.items,
          digest: row.digest, positionless: row.positionless })),
        componentRows: (await client.query(SQL_COMPONENTS)).rows,
        structure: { ...(await one(client, SQL_STRUCTURE, [`public.${EXACT_SOURCE_INDEX}`])) },
      } : null;
      await client.query('COMMIT');
      lines.sort(byPath);
      entries.sort((left, right) => byPath(`${left.kind}\n${left.name}`, `${right.kind}\n${right.name}`));
      return { rows, ledgerTable, schema: { digest: schema.digest, items: schema.items },
        data: { digest: sha256(lines.join('\n')), items: lines.length, tables: tables.length, complete: readsEveryRow,
          entries },
        roles: { roles: roles.roles, role_settings: roles.role_settings, server_settings: roles.server_settings },
        extra };
    }, Math.min(CAPTURE_CAP_MS, HARD_DEADLINE - Date.now()));
    requireThat(read.ok, `HAW70_PRTRIAL_CAPTURE_${outcomeLabel(read).toUpperCase()}`);
    const { extra, ...value } = read.value;
    if (!full) return value;
    const keyed = keyComponents(extra.componentRows, KEY);
    requireThat(keyed.ok, `HAW70_PRTRIAL_${keyed.reason}`);
    return { ...value, kinds: extra.kinds, components: keyed.components, structure: extra.structure };
  };
  let home = null;
  const prisma = async (label, command, appRoot, windowMs, slot) => {
    const entry = owned[slot];
    const run = await runPrisma({ command, appRoot, databaseUrl: entry.url,
      target: { name: entry.receipt.name, oid: entry.receipt.oid }, home, timeoutMs: windowMs, registry: children });
    const group = run.spawned ? await awaitGroupEmpty(run.entry, GROUP_EXIT_WAIT_MS) : 'not_spawned';
    const seen = markers(run.text);
    evidence.prisma[label] = { slot, command, status: run.status, signal: run.signal, timedOut: run.timedOut,
      killResult: run.killResult, spawned: run.spawned, groupOwned: run.groupOwned, spawnError: run.spawnError,
      exitConfirmed: run.exitConfirmed, streamsClosed: run.closed, streamsForced: run.streamsForced,
      overflow: run.overflow, windowMs, durationMs: run.durationMs, group, markers: seen };
    return { run, seen, group };
  };

  /**
   * THE JOB-DATABASE DIAGNOSTIC. Read only, on the admin session, in one
   * REPEATABLE READ READ ONLY transaction; compared with the pristine
   * reference per object and field. It explains; it never gates: no result of
   * it changes the outcome (an unusable admin session would, through the
   * later steps that need it).
   */
  const diagnoseJobDatabase = async (names, checksums) => {
    const read = await within(async () => {
      await admin.client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const ledger = (await admin.client.query(SQL_LEDGER, [FAILED_NAME])).rows;
      const schema = await one(admin.client, SQL_SCHEMA_DIGEST);
      const kinds = (await admin.client.query(SQL_SCHEMA_KINDS)).rows.map((row) => ({ kind: row.kind,
        items: row.items, digest: row.digest, positionless: row.positionless }));
      const componentRows = (await admin.client.query(SQL_COMPONENTS)).rows;
      const structure = { ...(await one(admin.client, SQL_STRUCTURE, [`public.${EXACT_SOURCE_INDEX}`])) };
      await admin.client.query('COMMIT');
      return { ledger, schema, kinds, componentRows, structure };
    }, Math.min(CAPTURE_CAP_MS, HARD_DEADLINE - Date.now()));
    const label = 'DIAGNOSTIC_ONLY_NOT_A_GATE';
    if (!read.ok) {
      const rolled = await within(() => admin.client.query('ROLLBACK'), capped(TEARDOWN_CAP_MS.diagnosticRollback));
      return { label, read: outcomeLabel(read), rollback: outcomeLabel(rolled) };
    }
    const { ledger, schema, kinds, componentRows, structure } = read.value;
    const keyed = keyComponents(componentRows, KEY);
    const byKind = new Map(kinds.map((row) => [row.kind, row]));
    return {
      label, read: 'ok', database: 'REGISTERED_JOB_DATABASE_AFTER_BACKEND_TESTS',
      ledger: { rows: ledger.length, namesEqualCandidate: ledger.map((row) => row.migration_name).join(',')
        === names.join(','), allFinished: ledger.every((row) => row.finished_at !== null),
      noneRolledBack: ledger.every((row) => row.rolled_back_at === null),
      checksumsEqualStaged: ledger.every((row) => row.checksum === checksums.get(row.migration_name)) },
      schema: { items: schema.items, pristineItems: pristine.schema.items,
        digestEqualPristine: schema.digest === pristine.schema.digest },
      kinds: pristine.kinds.map((row) => ({ kind: row.kind, pristineItems: row.items,
        items: byKind.get(row.kind)?.items ?? 0, equal: byKind.get(row.kind)?.digest === row.digest })),
      extraKinds: kinds.filter((row) => !pristine.kinds.some((mine) => mine.kind === row.kind)).length,
      structure, structureHolds: structureSound(structure),
      components: keyed.ok ? compareComponents(pristine.components, keyed.components, KEY) : keyed.reason,
    };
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
      candidateOnly: CANDIDATE_ONLY.length, failedMigration: FAILED_NAME, failedSha256: FAILED_SHA256,
      frozenSources: Object.fromEntries(Object.entries(FROZEN_SOURCES)
        .map(([key, entry]) => [key, entry.blob ?? null])),
      frozenLineRanges: FROZEN_LINES.length, prismaCommands: PRISMA_COMMANDS };
    evidence.toolchain = { node: process.version, prisma: PRISMA_VERSION, prismaCliSha256: PRISMA_CLI_SHA256,
      enginesVersion: PRISMA_ENGINES_VERSION, schemaEngines: source.engines, pg: PG_VERSION };
    gate('context_and_source');

    enter('modules');
    const staging = await import('./haw70-released-migrations.mjs');
    pg = (await import('pg')).default;
    requireThat(typeof pg?.Client === 'function', 'HAW70_PRTRIAL_MODULES_PG');

    // -- Stages: released and candidate app roots from Git blobs only.
    enter('stage');
    const tree = staging.realHaw70MigrationTree(REPO_ROOT, boundedGitSpawnSync);
    stageRoot = mkdtempSync(join(tmpdir(), 'haw70-prtrial-'));
    symlinkSync(BACKEND_MODULES, join(stageRoot, 'node_modules'));
    linkPath = join(stageRoot, 'node_modules');
    home = join(stageRoot, 'home');
    mkdirSync(home, { mode: 0o700 });
    const stage = (commit, name, pinned) => {
      const appRoot = join(stageRoot, name);
      mkdirSync(appRoot);
      for (const { source: path, staged } of staging.HAW70_RELEASED_DEPLOY_CONFIG) {
        const id = blobAt(commit, path);
        requireThat(id === PINNED_BLOBS[commit][path], 'HAW70_PRTRIAL_STAGE_PIN');
        const bytes = blobBytes(id);
        requireThat(gitBlobId(bytes) === id, 'HAW70_PRTRIAL_STAGE_BLOB');
        mkdirSync(dirname(join(appRoot, staged)), { recursive: true });
        writeFileSync(join(appRoot, staged), bytes, { mode: 0o644, flag: 'wx' });
      }
      const receipt = staging.materializeHaw70ReleasedMigrations({ releasedCommit: commit, appRoot, tree });
      const verified = staging.verifyHaw70ReleasedDeployInputs({ releasedCommit: commit, appRoot, tree });
      requireThat(receipt.count === pinned.count && receipt.treeDigest === pinned.treeDigest
        && verified.migrations.count === pinned.count && verified.migrations.treeDigest === pinned.treeDigest,
      'HAW70_PRTRIAL_STAGE_DIGEST');
      return appRoot;
    };
    const releasedRoot = stage(RELEASED_COMMIT, 'released', RELEASED_MIGRATIONS);
    const candidateRoot = stage(CANDIDATE_COMMIT, 'candidate', CANDIDATE_MIGRATIONS);
    const scriptChecksum = (root, name) => sha256(readFileSync(join(root, 'prisma', 'migrations', name,
      'migration.sql')));
    const releasedChecksums = new Map(source.releasedNames.map((name) => [name, scriptChecksum(releasedRoot, name)]));
    const candidateNames = [...source.releasedNames, ...CANDIDATE_ONLY].sort(byPath);
    const candidateChecksums = new Map(candidateNames.map((name) => [name, scriptChecksum(candidateRoot, name)]));
    requireThat(candidateChecksums.get(FAILED_NAME) === FAILED_SHA256
      && source.releasedNames.every((name) => candidateChecksums.get(name) === releasedChecksums.get(name)),
    'HAW70_PRTRIAL_STAGE_FAILED');
    // The reconciliation's eleven pins are the staged candidate files: its mirror judges real checksums.
    requireThat(RECONCILIATION_MIGRATIONS.every(([name, checksum]) => candidateChecksums.get(name) === checksum),
      'HAW70_PRTRIAL_STAGE_RECONCILIATION_PINS');
    const releasedExpected = source.releasedNames.map((name) => ({ name, checksum: releasedChecksums.get(name) }));
    const candidateExpected = candidateNames.map((name) => ({ name, checksum: candidateChecksums.get(name) }));
    gate('stage');

    /** A Prisma window never extends past WORK_DEADLINE, and is never below its minimum. */
    const deployWindow = (cap, minimum = MINIMUM_DEPLOY_WINDOW_MS) => {
      const available = Math.min(cap, workLeft());
      requireThat(available >= minimum, 'HAW70_PRTRIAL_BUDGET_DEPLOY');
      return available;
    };

    // -- The registered service: identity, then the untouched-state digests.
    enter('admin');
    admin = makeClient(pg, clients, 'admin', REGISTERED_CONNECTION, ADMIN_OPTIONS);
    await connectClient(admin);
    const identity = await one(admin.client, SQL_IDENTITY);
    requireThat(identity.current_user_name === REGISTERED_ROLE && identity.session_user_name === REGISTERED_ROLE
      && identity.database_name === REGISTERED_DATABASE, 'HAW70_PRTRIAL_SERVICE_IDENTITY');
    requireThat(identity.server_version_num >= 160000 && identity.server_version_num < 170000,
      'HAW70_PRTRIAL_SERVICE_VERSION');
    requireThat(identity.may_create_database === true, 'HAW70_PRTRIAL_SERVICE_PRIVILEGE');
    evidence.server = { versionNum: identity.server_version_num };
    untouchedBefore = await readJobState(admin.client);
    gate('service_identity');

    // -- THE PRISTINE REFERENCE. Blank from template0; all 101 deployed once by
    // the exact candidate; proved on two quiet, identical captures; kept in
    // memory; its client closed; dropped; its absence read back.
    enter('referenceCreate');
    await createOwned('reference', context);
    const referenceOid = owned.reference.receipt.oid;
    referenceClient = makeClient(pg, clients, 'reference', owned.reference.url, OBSERVER_OPTIONS);
    await connectClient(referenceClient);
    const referenceIdentity = { ...(await one(referenceClient.client, SQL_IDENTITY)) };
    requireThat(referenceIdentity.database_name === owned.reference.receipt.name
      && referenceIdentity.current_user_name === REGISTERED_ROLE
      && referenceIdentity.session_user_name === REGISTERED_ROLE, 'HAW70_PRTRIAL_REFERENCE_IDENTITY');
    const referenceReadsEveryRow = (await one(referenceClient.client, SQL_ROLE_BYPASS)).bypass === true;

    enter('referenceDeploy');
    await guard('reference_deploy', 'reference', { phase: 'act', client: referenceClient,
      needMs: MINIMUM_FULL_DEPLOY_WINDOW_MS });
    requireThat(await quietOn(referenceClient, referenceOid, 'beforeReference', []),
      'HAW70_PRTRIAL_NOT_QUIET_BEFOREREFERENCE');
    const referenceDeploy = await prisma('reference', 'deploy', candidateRoot,
      deployWindow(DEPLOY_CAP_MS.reference, MINIMUM_FULL_DEPLOY_WINDOW_MS), 'reference');
    const referenceClass = classifyReferenceDeploy(referenceDeploy.run, referenceDeploy.seen, candidateNames);
    evidence.reference = { deploy: { classification: referenceClass,
      appliedListed: referenceDeploy.seen.appliedList.length } };
    requireThat(referenceDeploy.group === 'gone', 'HAW70_PRTRIAL_REFERENCE_LEFTOVER');
    if (referenceClass === 'REFUSED') measured('HAW70_PRTRIAL_MEASURED_REFUSAL_REFERENCE_DEPLOY');
    requireThat(referenceClass === 'APPLIED_ALL_101', 'HAW70_PRTRIAL_REFERENCE_DEPLOY_UNRELATED');

    enter('referenceReadA');
    const referenceQuietA = await quietOn(referenceClient, referenceOid, 'referenceA', []);
    const referenceA = await captureOn(referenceClient, referenceReadsEveryRow, { full: true });
    referenceRows = referenceA.rows;
    pristineComponents = referenceA.components;
    await sleep(1_000);
    enter('referenceReadB');
    const referenceB = await captureOn(referenceClient, referenceReadsEveryRow, { full: true });
    const referenceQuietB = await quietOn(referenceClient, referenceOid, 'referenceB', []);
    const rolesAfterReference = rolesOf(await one(admin.client, SQL_ROLES_DIGEST));

    enter('referenceAdmission');
    const referenceInput = {
      receipt: { ...owned.reference.receipt },
      session: { ...(await one(referenceClient.client, SQL_SESSION_DATABASE)) },
      identity: referenceIdentity,
      deploy: { classification: referenceClass },
      reads: [referenceA, referenceB],
      quiet: { otherClients: Math.max(evidence.quiet.referenceA.otherClients, evidence.quiet.referenceB.otherClients),
        prismaLocks: Math.max(evidence.quiet.referenceA.prismaLocks, evidence.quiet.referenceB.prismaLocks) },
      candidateNames: [...candidateNames],
      checksums: Object.fromEntries(candidateChecksums),
      rolesBefore: rolesOf(untouchedBefore.cluster),
      rolesAfter: rolesAfterReference,
    };
    const referenceControls = runReferenceControls(referenceInput);
    const referenceVerdict = admitReference(referenceInput);
    evidence.reference = { ...evidence.reference, admission: referenceVerdict,
      quiet: { a: referenceQuietA, b: referenceQuietB }, readsEveryRow: referenceReadsEveryRow,
      controls: referenceControls,
      ledger: { rows: referenceA.rows.length, digest: sha256(canonical(referenceA.rows)),
        printedAs: 'HAW70_PRTRIAL_REFERENCE_LEDGER' },
      schema: referenceA.schema, kinds: referenceA.kinds, structure: referenceA.structure,
      data: { digest: referenceA.data.digest, items: referenceA.data.items, tables: referenceA.data.tables,
        complete: referenceA.data.complete },
      components: { count: referenceA.components.length, byKind: countByKind(referenceA.components),
        digest: componentsDigest(referenceA.components), printedAs: 'HAW70_PRTRIAL_PRISTINE_COMPONENTS' } };
    requireThat(referenceControls.length === REFERENCE_CONTROLS.length
      && referenceControls.every((entry) => entry.held), 'HAW70_PRTRIAL_REFERENCE_CONTROL');
    requireThat(referenceVerdict.admitted, 'HAW70_PRTRIAL_REFERENCE_REFUSED');
    pristine = Object.freeze({ receipt: { name: owned.reference.receipt.name, oid: referenceOid },
      rows: referenceA.rows, schema: referenceA.schema, kinds: referenceA.kinds, components: referenceA.components,
      data: referenceA.data, structure: referenceA.structure });
    gate('reference_admission');
    gate('reference_controls');

    enter('referenceDrop');
    await guard('reference_drop', 'reference', { phase: 'act', client: referenceClient,
      needMs: MINIMUM_TRANSITION_WORK_MS });
    evidence.cleanup.referenceClient = await closeClient(referenceClient, capped(TEARDOWN_CAP_MS.clientClose));
    requireThat(cleanClose(evidence.cleanup.referenceClient) && referenceClient.errors === 0,
      'HAW70_PRTRIAL_REFERENCE_CLIENT');
    const referenceRelease = await releaseOwned('reference', 'main');
    evidence.reference.release = referenceRelease;
    requireThat(referenceRelease.action === 'dropped' && referenceRelease.absent === true,
      'HAW70_PRTRIAL_REFERENCE_RELEASE');
    gate('reference_dropped_and_absent');

    // -- The job database, compared with the pristine reference. Diagnostic only.
    enter('jobDiagnostic');
    evidence.jobDiagnostic = await diagnoseJobDatabase(candidateNames, candidateChecksums);

    // -- THE TRIAL. Created only after the reference's absence was read back.
    enter('trialCreate');
    await createOwned('trial', context, { controls: true });
    const trialOid = owned.trial.receipt.oid;
    observer = makeClient(pg, clients, 'observer', owned.trial.url, OBSERVER_OPTIONS);
    await connectClient(observer);
    const trialIdentity = await one(observer.client, SQL_IDENTITY);
    requireThat(trialIdentity.database_name === owned.trial.receipt.name
      && trialIdentity.current_user_name === REGISTERED_ROLE && trialIdentity.session_user_name === REGISTERED_ROLE,
    'HAW70_PRTRIAL_TRIAL_IDENTITY');
    // Whether the data digest sees every row whatever row security a migration enables.
    const readsEveryRow = (await one(observer.client, SQL_ROLE_BYPASS)).bypass === true;
    evidence.server.readsEveryRow = readsEveryRow;
    gate('trial_created_after_reference_absent');

    const quiet = (label, allowed) => quietOn(observer, trialOid, label, allowed);
    const requireQuiet = async (label, allowed) => {
      requireThat(await quiet(label, allowed), `HAW70_PRTRIAL_NOT_QUIET_${label.toUpperCase()}`);
    };
    const capture = () => captureOn(observer, readsEveryRow);
    const trialGuard = (transition, needMs, options = {}) => guard(transition, 'trial', { phase: 'act',
      client: observer, needMs, ...options });
    let previousRows = null;
    /** Each stage's raw history: count, digest and the full row-level delta from the stage before. */
    const recordStage = (label, value) => {
      evidence.history.stages[label] = { rows: value.rows.length, digest: sha256(canonical(value.rows)),
        delta: previousRows === null ? null : historyDelta(previousRows, value.rows),
        schemaDigest: value.schema.digest, schemaItems: value.schema.items,
        dataDigest: value.data.digest, dataItems: value.data.items, dataComplete: value.data.complete,
        ledgerTable: value.ledgerTable };
      previousRows = value.rows;
    };
    /** After a Prisma step: its group gone, the trial quiet, then one capture. */
    const afterPrisma = async (label, result) => {
      requireThat(result.group === 'gone', `HAW70_PRTRIAL_${label.toUpperCase()}_LEFTOVER`);
      await requireQuiet(`after_${label}`, []);
      const value = await capture();
      recordStage(label, value);
      return value;
    };

    // -- Released deploy 1: the 81 baseline migrations onto the empty trial.
    enter('baseline');
    await trialGuard('trial_baseline', MINIMUM_DEPLOY_WINDOW_MS);
    const baseline = await prisma('baseline', 'deploy', releasedRoot, deployWindow(DEPLOY_CAP_MS.baseline), 'trial');
    requireThat(cleanRun(baseline.run) && baseline.run.status === 0 && baseline.seen.releasedFound
      && baseline.seen.allApplied && !baseline.seen.p3009, 'HAW70_PRTRIAL_BASELINE_DEPLOY');
    const baselineCapture = await afterPrisma('baseline', baseline);
    baselineHistory = baselineCapture.rows;
    evidence.history.baseline = { rows: baselineHistory.length, digest: sha256(canonical(baselineHistory)),
      printedAs: 'HAW70_PRTRIAL_HISTORY_BASELINE' };
    requireThat(baselineCapture.rows.length === RELEASED_MIGRATIONS.count
      && baselineCapture.rows.map((row) => row.migration_name).join(',') === source.releasedNames.join(',')
      && baselineCapture.rows.every((row) => row.finished_at !== null && row.rolled_back_at === null
        && row.checksum === releasedChecksums.get(row.migration_name) && /^[1-9][0-9]*$/.test(row.steps))
      && ledgerTableSound(baselineCapture.ledgerTable, RELEASED_MIGRATIONS.count), 'HAW70_PRTRIAL_BASELINE_LEDGER');
    requireThat(baselineCapture.data.complete, 'HAW70_PRTRIAL_DATA_DIGEST_INCOMPLETE');
    // The frozen witness's view of the clean baseline: its own query, and the
    // mirror must PASS here (a positive control of the mirror itself).
    const savedBaselineWitness = (await observer.client.query(SQL_WITNESS_HISTORY)).rows;
    requireThat(mirrorAssertExactHistory(savedBaselineWitness, releasedExpected, 'baseline history') === null,
      'HAW70_PRTRIAL_FROZEN_MIRROR_BASELINE');
    gate('trial_baseline');

    // -- Released deploy 2: a no-op that changes nothing at all.
    enter('noop');
    await trialGuard('trial_noop', MINIMUM_DEPLOY_WINDOW_MS);
    const noop = await prisma('noop', 'deploy', releasedRoot, deployWindow(DEPLOY_CAP_MS.noop), 'trial');
    requireThat(classifyNoPending(noop.run, noop.seen, 'releasedFound') === 'NO_PENDING', 'HAW70_PRTRIAL_NOOP_DEPLOY');
    requireThat(captureKey(await afterPrisma('noop', noop)) === captureKey(baselineCapture),
      'HAW70_PRTRIAL_NOOP_CHANGED');

    // -- The blocker: real contention, ACCESS SHARE held in an open transaction.
    enter('contention');
    await trialGuard('trial_contention', MINIMUM_DEPLOY_WINDOW_MS);
    const snapshotsOid = (await one(observer.client, 'SELECT to_regclass($1)::oid::text AS oid',
      [SNAPSHOTS_TABLE])).oid;
    requireThat(typeof snapshotsOid === 'string' && /^[0-9]+$/.test(snapshotsOid), 'HAW70_PRTRIAL_SNAPSHOTS');
    blocker = makeClient(pg, clients, 'blocker', owned.trial.url, BLOCKER_OPTIONS);
    await connectClient(blocker);
    // Owned from the moment BEGIN is sent: teardown then always tries ROLLBACK.
    blockerTransactionOpen = true;
    await blocker.client.query('BEGIN');
    await blocker.client.query(`LOCK TABLE ${SNAPSHOTS_TABLE} IN ACCESS SHARE MODE`);
    const held = await one(blocker.client, 'SELECT pg_backend_pid() AS pid, now()::text AS xact_start');
    const blockerPid = held.pid;
    await requireQuiet('beforeCandidate', [blockerPid]);

    // -- The genuine failure: the candidate deploy, observed while it runs
    // (R2's induction and corroboration, unchanged).
    enter('candidate');
    await trialGuard('trial_candidate_failure', MINIMUM_DEPLOY_WINDOW_MS, { blockerMayBeOpen: true });
    const candidateWindow = deployWindow(DEPLOY_CAP_MS.candidate);
    watcher = startWatcher({ observerClient: observer.client, scratchOid: trialOid, snapshotsOid,
      failedText: source.failedText, blockerPid, until: Date.now() + POLL_INTERVAL_MS * 2 + candidateWindow
        + KILL_GRACE_MS + STREAM_DRAIN_MS + GROUP_EXIT_WAIT_MS + 1_000 });
    let candidate = null;
    try {
      // The first poll runs before the spawn, so a miss is always recorded first.
      await sleep(POLL_INTERVAL_MS * 2);
      candidate = await prisma('candidate', 'deploy', candidateRoot, candidateWindow, 'trial');
    } finally {
      evidence.cleanup.watcherAfterCandidate = await joinWatcher(watcher, capped(TEARDOWN_CAP_MS.watcherJoin));
    }
    requireThat(watcher.joined, 'HAW70_PRTRIAL_WATCHER_UNJOINED');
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
    const failureCapture = await capture();
    recordStage('candidateFailure', failureCapture);
    const attempts = failureCapture.rows.filter((row) => row.migration_name === FAILED_NAME);
    const carried = failureCapture.rows.filter((row) => row.migration_name !== FAILED_NAME);
    const failedRow = attempts.length === 1 ? attempts[0] : null;
    const report = classifyCandidateReport(candidate.run, candidate.seen);
    const logsClass = failedRow === null ? 'absent'
      : failedRow.logs_null ? 'null'
        : failedRow.logs_lock_timeout && failedRow.logs_named ? 'names_migration_and_55P03' : 'other';
    const lockFailure = report === 'REPORTED_P3018_55P03' ? LOCK_FAILURES[0]
      : report === 'REPORTED_ABORTED_BLOCK_25P02' ? LOCK_FAILURES[1] : 'NONE';
    const corroboration = { waitObserved: watch.sightings > 0, endedUngranted: blockerHeldThroughout,
      observedWaitMs: evidence.observation.observedWaitMs, statementBoundMs: evidence.observation.statementBoundMs,
      lockTimeoutMs: FAILED_LOCK_TIMEOUT_MS, statementTimeoutMs: FAILED_STATEMENT_TIMEOUT_MS,
      notKilled: !candidate.run.timedOut && candidate.run.signal === null };
    evidence.candidate = { report, logs: logsClass, lockFailure, corroboration,
      baselineRowsUnchanged: canonical(carried) === canonical(baselineCapture.rows),
      schemaUnchanged: failureCapture.schema.digest === baselineCapture.schema.digest,
      dataUnchanged: failureCapture.data.digest === baselineCapture.data.digest };

    // The induction is valid only if every one of these holds (R2's checks,
    // with the 81 rows compared raw and the data digest added).
    requireThat(cleanRun(candidate.run) && candidate.run.status !== 0 && candidate.group === 'gone',
      'HAW70_PRTRIAL_CANDIDATE_RUN');
    requireThat(watch.pollErrors === 0 && !watch.endedByDeadline && watch.sightings > 0 && !watch.inconsistentPid
      && !watch.unexpectedWait, 'HAW70_PRTRIAL_CANDIDATE_NOT_OBSERVED');
    requireThat(blockerHeldThroughout, 'HAW70_PRTRIAL_CANDIDATE_BLOCKER_RELEASED');
    requireThat(quietAfterCandidate, 'HAW70_PRTRIAL_NOT_QUIET_AFTERCANDIDATE');
    requireThat(observedWaitMs !== null && observedWaitMs >= MINIMUM_OBSERVED_WAIT_MS
      && statementBoundMs !== null && statementBoundMs >= FAILED_LOCK_TIMEOUT_MS
      && statementBoundMs < FAILED_STATEMENT_TIMEOUT_MS && corroboration.notKilled,
    'HAW70_PRTRIAL_CANDIDATE_WAIT_WINDOW');
    requireThat((report === 'REPORTED_P3018_55P03' && logsClass === 'names_migration_and_55P03')
      || (report === 'REPORTED_ABORTED_BLOCK_25P02' && logsClass === 'null'), 'HAW70_PRTRIAL_CANDIDATE_REPORT');
    requireThat(failureCapture.rows.length === RELEASED_MIGRATIONS.count + 1 && failedRow !== null
      && failedRow.checksum === FAILED_SHA256 && failedRow.started_at !== null && failedRow.finished_at === null
      && failedRow.rolled_back_at === null && failedRow.steps === '0'
      && evidence.candidate.baselineRowsUnchanged, 'HAW70_PRTRIAL_CANDIDATE_LEDGER');
    requireThat(evidence.candidate.schemaUnchanged && evidence.candidate.dataUnchanged
      && canonical(failureCapture.roles) === canonical(baselineCapture.roles), 'HAW70_PRTRIAL_CANDIDATE_EFFECT');
    const attemptAfterFailure = failedRow;
    gate('trial_genuine_failure');

    // -- Release the blocker and prove the trial quiet and unchanged.
    enter('release');
    const releasedBlocker = await releaseBlocker();
    evidence.cleanup.blockerRelease = releasedBlocker;
    requireThat(releasedBlocker.rolledBack === 'rolled_back' && releasedBlocker.closed === 'closed',
      'HAW70_PRTRIAL_RELEASE_BLOCKER');
    await requireQuiet('beforeReleasedStart', []);
    const releaseCapture = await capture();
    recordStage('blockerReleased', releaseCapture);
    requireThat(captureKey(releaseCapture) === captureKey(failureCapture), 'HAW70_PRTRIAL_RELEASE_CHANGED');
    let failedDirectoryPresent = true;
    try { lstatSync(join(releasedRoot, 'prisma', 'migrations', FAILED_NAME)); } catch (error) {
      failedDirectoryPresent = error?.code !== 'ENOENT';
    }
    requireThat(!failedDirectoryPresent && !source.releasedNames.includes(FAILED_NAME),
      'HAW70_PRTRIAL_RELEASED_HAS_FAILED');
    const restaged = staging.verifyHaw70ReleasedDeployInputs({ releasedCommit: RELEASED_COMMIT, appRoot: releasedRoot,
      tree });
    requireThat(restaged.migrations.treeDigest === RELEASED_MIGRATIONS.treeDigest, 'HAW70_PRTRIAL_RELEASED_STAGE');

    // -- The released startup step, ONCE: it must refuse with P3009 naming
    // only the attempt, and change nothing. No retry on any outcome.
    enter('releasedStart');
    await trialGuard('trial_released_start', MINIMUM_DEPLOY_WINDOW_MS);
    const start = await prisma('releasedStart', 'deploy', releasedRoot, deployWindow(DEPLOY_CAP_MS.releasedStart),
      'trial');
    const startClass = classifyReleasedStart(start.run, start.seen);
    evidence.releasedStart = { classification: startClass, failedList: start.seen.failedList, unchanged: null };
    const startCapture = await afterPrisma('releasedStart', start);
    const startUnchanged = captureKey(startCapture) === captureKey(failureCapture);
    evidence.releasedStart = { classification: startClass, failedList: start.seen.failedList,
      namesOnlyFailedMigration: start.seen.failedList.length === 1 && start.seen.failedList[0] === FAILED_NAME,
      unchanged: startUnchanged };
    requireThat(startUnchanged, 'HAW70_PRTRIAL_RELEASED_START_CHANGED');
    if (startClass === 'STARTED_NO_PENDING') measured('HAW70_PRTRIAL_MEASURED_PRECONDITION_RELEASED_START_NOT_REFUSED');
    requireThat(startClass === 'REFUSED_P3009_NAMED', 'HAW70_PRTRIAL_RELEASED_START_UNRELATED');
    gate('trial_released_start_p3009');

    // -- ADMISSION. Target re-read, two separate complete reads, controls, verdict.
    enter('admissionTarget');
    const target = {
      receipt: { ...owned.trial.receipt },
      recheck: (await admin.client.query(SQL_SCRATCH_IDENTITY, [owned.trial.receipt.name])).rows
        .map((row) => ({ oid: row.oid, name: row.name, owner: row.owner, client_sessions: row.client_sessions })),
      session: { ...(await one(observer.client, SQL_SESSION_DATABASE)) },
      sessionIdentity: { ...(await one(observer.client, SQL_IDENTITY)) },
      url: owned.trial.url,
      expectedUrl: `${REGISTERED_BASE}${owned.trial.receipt.name}`,
    };
    enter('admissionReadA');
    const readA = await capture();
    const quietA = await quiet('admissionA', []);
    await sleep(1_000);
    enter('admissionReadB');
    const readB = await capture();
    const quietB = await quiet('admissionB', []);
    recordStage('admission', readB);

    enter('admission');
    const admissionInput = {
      target, reads: [readA, readB], baselineRows: baselineCapture.rows, releasedNames: [...source.releasedNames],
      baseline: { schema: baselineCapture.schema, data: baselineCapture.data, roles: baselineCapture.roles,
        ledgerTable: baselineCapture.ledgerTable },
      attemptAfterFailure, failure: { valid: true, lockFailure },
      releasedStart: { classification: startClass, failedList: [...start.seen.failedList], unchanged: startUnchanged },
      quiet: { otherClients: Math.max(evidence.quiet.admissionA.otherClients, evidence.quiet.admissionB.otherClients),
        prismaLocks: Math.max(evidence.quiet.admissionA.prismaLocks, evidence.quiet.admissionB.prismaLocks) },
      resources: { blockerClosed: blocker !== null && cleanClose(blocker.closeResult) && !blockerTransactionOpen,
        watcherJoined: watcher !== null && watcher.joined,
        groupsGone: children.every((entry) => entry.group === 'gone') },
      guard: { issued: RESOLVE_GUARD.issued, taken: RESOLVE_GUARD.taken, spawned: RESOLVE_GUARD.spawned },
    };
    const controls = runAdmissionControls(admissionInput);
    const ticketControls = runGuardControls({ issued: 1, taken: 1, spawned: 0,
      bound: { name: owned.trial.receipt.name, oid: trialOid, url: owned.trial.url },
      reference: { name: pristine.receipt.name, oid: pristine.receipt.oid },
      target: { name: owned.trial.receipt.name, oid: trialOid, url: owned.trial.url } });
    const transitionControls = runTransitionControls(readB);
    const verdict = admitResolve(admissionInput);
    evidence.admission = { quietA, quietB, verdict,
      controls: controls.map(({ name: label, expected, mutated, changed, refused, matched }) => ({ name: label,
        expected, held: mutated && changed && refused && matched })),
      ticketControls,
      transitionControls: transitionControls.map(({ name: label, expected, held: ok }) => ({ name: label, expected,
        held: ok })) };
    requireThat(controls.length === ADMISSION_CONTROLS.length
      && controls.every((entry) => entry.mutated && entry.changed && entry.refused && entry.matched),
    'HAW70_PRTRIAL_ADMISSION_CONTROL');
    requireThat(ticketControls.length === GUARD_CONTROLS.length && ticketControls.every((entry) => entry.held),
      'HAW70_PRTRIAL_TICKET_GUARD_CONTROL');
    requireThat(transitionControls.every((entry) => entry.mutated && entry.held), 'HAW70_PRTRIAL_TRANSITION_CONTROL');
    requireThat(verdict.admitted, 'HAW70_PRTRIAL_ADMISSION_REFUSED');
    gate('trial_admission_and_controls');

    // -- THE ONE RESOLVE. Its guard and the guard's controls first; then the
    // ticket, issued only now and bound to this trial; never retried.
    enter('resolve');
    requireThat(workLeft() >= RESOLVE_PREREQUISITE_WORK_MS, 'HAW70_PRTRIAL_BUDGET_BEFORE_RESOLVE');
    const resolveState = await trialGuard('trial_resolve', RESOLVE_PREREQUISITE_WORK_MS);
    requireGuardControls(resolveState);
    const resolveWindow = deployWindow(DEPLOY_CAP_MS.resolve);
    const trialTarget = { name: owned.trial.receipt.name, oid: trialOid, url: owned.trial.url };
    const ticket = issueResolveTicket({ bound: trialTarget, reference: pristine.receipt });
    takeResolveTicket(ticket, trialTarget);
    const resolved = await prisma('resolve', 'resolve', candidateRoot, resolveWindow, 'trial');
    const resolveClass = classifyResolve(resolved.run, resolved.seen);
    evidence.resolve = { classification: resolveClass, transition: null, invocations: guardCounts(),
      rolledBackNotBeforeStart: null };
    const afterResolve = await afterPrisma('resolve', resolved);
    const transition = checkRolledBackTransition(readB, afterResolve);
    const resolvedAttempt = afterResolve.rows.find((row) => row.migration_name === FAILED_NAME) ?? null;
    evidence.resolve.transition = transition;
    evidence.resolve.rolledBackNotBeforeStart = resolvedAttempt === null ? null
      : resolvedAttempt.rolled_back_not_before_start;
    if (resolveClass === 'REFUSED') {
      requireThat(captureKey(afterResolve) === captureKey(readB), 'HAW70_PRTRIAL_RESOLVE_REFUSED_WITH_EFFECT');
      measured('HAW70_PRTRIAL_MEASURED_REFUSAL_RESOLVE');
    }
    requireThat(resolveClass === 'RESOLVED_ROLLED_BACK', 'HAW70_PRTRIAL_RESOLVE_UNRELATED');
    requireThat(transition.ok, 'HAW70_PRTRIAL_RESOLVE_TRANSITION');
    gate('trial_one_bound_resolve');

    // -- THE ROLLBACK TIME ORDER, enforced before any ordinary deploy.
    enter('rollbackOrder');
    const orderRows = (await observer.client.query(SQL_ROLLBACK_ORDER, [FAILED_NAME])).rows;
    const orderRecord = orderRows.length === 0 ? null : { ...orderRows[0] };
    const orderControls = runRollbackOrderControls(orderRecord, RELEASED_MIGRATIONS.count);
    const order = checkRollbackOrder(orderRecord, RELEASED_MIGRATIONS.count);
    evidence.rollbackOrder = { order: order.order, reasons: order.reasons, enforcedBefore: 'releasedAfterResolve',
      record: orderRecord === null ? null : { attempts: orderRecord.attempts, present: orderRecord.present,
        notBeforeStart: orderRecord.not_before_start, notBeforeOtherEvents: orderRecord.not_before_other_events,
        notAfterObservation: orderRecord.not_after_observation, afterStartUs: orderRecord.after_start_us,
        afterOtherEventsUs: orderRecord.after_other_events_us, otherEvents: orderRecord.other_events },
      controls: orderControls };
    requireThat(orderControls.length === ROLLBACK_ORDER_CONTROLS.length && orderControls.every((entry) => entry.held),
      'HAW70_PRTRIAL_ROLLBACK_ORDER_CONTROL');
    if (order.order === 'REVERSED') measured(`HAW70_PRTRIAL_MEASURED_ROLLBACK_ORDER_${order.reasons.join('_')}`);
    requireThat(order.order === 'ORDERED', `HAW70_PRTRIAL_ROLLBACK_ORDER_${order.reasons.join('_')}`);
    gate('trial_rollback_order');

    // -- The released startup step again: nothing pending, nothing changed.
    enter('releasedAfterResolve');
    await trialGuard('trial_released_after_resolve', MINIMUM_DEPLOY_WINDOW_MS);
    const releasedAgain = await prisma('releasedAfterResolve', 'deploy', releasedRoot,
      deployWindow(DEPLOY_CAP_MS.releasedAfterResolve), 'trial');
    const releasedAgainClass = classifyNoPending(releasedAgain.run, releasedAgain.seen, 'releasedFound');
    evidence.noops.releasedAfterResolve = { classification: releasedAgainClass, unchanged: null };
    const afterReleasedAgain = await afterPrisma('releasedAfterResolve', releasedAgain);
    const releasedAgainUnchanged = captureKey(afterReleasedAgain) === captureKey(afterResolve);
    evidence.noops.releasedAfterResolve.unchanged = releasedAgainUnchanged;
    requireThat(releasedAgainUnchanged, 'HAW70_PRTRIAL_RELEASED_AFTER_RESOLVE_CHANGED');
    if (releasedAgainClass.startsWith('REFUSED')) {
      measured(`HAW70_PRTRIAL_MEASURED_REFUSAL_RELEASED_AFTER_RESOLVE_${releasedAgainClass}`);
    }
    requireThat(releasedAgainClass === 'NO_PENDING', 'HAW70_PRTRIAL_RELEASED_AFTER_RESOLVE_UNRELATED');
    gate('trial_released_after_resolve_no_pending');

    // -- The ordinary, complete candidate deployment. Never retried.
    enter('candidateFull');
    await trialGuard('trial_candidate_full', MINIMUM_FULL_DEPLOY_WINDOW_MS);
    const full = await prisma('candidateFull', 'deploy', candidateRoot,
      deployWindow(DEPLOY_CAP_MS.candidateFull, MINIMUM_FULL_DEPLOY_WINDOW_MS), 'trial');
    const fullClass = classifyFullDeploy(full.run, full.seen);
    evidence.continuation = { classification: fullClass, appliedListed: full.seen.appliedList.length };
    const afterFull = await afterPrisma('candidateFull', full);
    const continuation = checkContinuation({ baselineRows: baselineCapture.rows, resolved: afterResolve,
      after: afterFull, checksums: candidateChecksums });
    evidence.continuation = { classification: fullClass, appliedListed: full.seen.appliedList.length, ...continuation };
    if (fullClass.startsWith('REFUSED')) measured(`HAW70_PRTRIAL_MEASURED_REFUSAL_CANDIDATE_FULL_${fullClass}`);
    requireThat(fullClass === 'APPLIED_ALL_20', 'HAW70_PRTRIAL_CANDIDATE_FULL_UNRELATED');
    requireThat(continuation.ok, 'HAW70_PRTRIAL_CANDIDATE_FULL_HISTORY');
    gate('trial_ordinary_continuation');

    // -- THE COMPLETE EXACT COMPARISON WITH THE PRISTINE REFERENCE. Its
    // controls first; an inconsistent instrument is INVALID; a mismatch is
    // recorded and the run continues, so the later evidence still exists.
    enter('comparison');
    const finalCapture = await captureOn(observer, readsEveryRow, { full: true });
    requireThat(captureKey(finalCapture) === captureKey(afterFull), 'HAW70_PRTRIAL_COMPARISON_CAPTURE_CHANGED');
    const trialSet = { rows: finalCapture.rows, schema: finalCapture.schema, kinds: finalCapture.kinds,
      components: finalCapture.components, data: finalCapture.data, structure: finalCapture.structure };
    const comparisonControls = runComparisonControls(pristine, KEY);
    const comparison = comparePristine(pristine, trialSet, KEY);
    evidence.comparison = { reference: 'PRISTINE_101_MIGRATIONS_THIS_RUN', controls: comparisonControls,
      instrumentValid: comparison.instrumentValid, instrument: comparison.instrument, equal: comparison.equal,
      schema: { equal: comparison.schemaEqual, digest: trialSet.schema.digest, items: trialSet.schema.items,
        pristineDigest: pristine.schema.digest, pristineItems: pristine.schema.items },
      kinds: comparison.kinds, components: { digest: componentsDigest(trialSet.components),
        pristineDigest: componentsDigest(pristine.components), totals: comparison.components.totals,
        differences: comparison.components.differences, unlisted: comparison.components.unlisted },
      data: { digestEqual: comparison.data.digestEqual, differences: comparison.data.differences,
        listed: comparison.data.listed },
      ledger: comparison.ledger, structure: trialSet.structure, structureHolds: comparison.structureHolds };
    requireThat(comparisonControls.every((entry) => entry.held), 'HAW70_PRTRIAL_COMPARISON_CONTROL');
    requireThat(comparison.instrumentValid, 'HAW70_PRTRIAL_COMPARISON_INSTRUMENT');
    const divergent = !comparison.equal;
    gate(divergent ? 'comparison_recorded_divergent' : 'comparison_equal_to_pristine');

    // -- No-ops: released, then candidate. Nothing pending, nothing changed.
    enter('releasedNoop');
    await trialGuard('trial_released_noop', MINIMUM_DEPLOY_WINDOW_MS);
    const releasedNoop = await prisma('releasedNoop', 'deploy', releasedRoot, deployWindow(DEPLOY_CAP_MS.releasedNoop),
      'trial');
    const releasedNoopClass = classifyNoPending(releasedNoop.run, releasedNoop.seen, 'releasedFound');
    evidence.noops.released = { classification: releasedNoopClass, unchanged: null };
    const afterReleasedNoop = await afterPrisma('releasedNoop', releasedNoop);
    evidence.noops.released.unchanged = captureKey(afterReleasedNoop) === captureKey(afterFull);
    requireThat(evidence.noops.released.unchanged, 'HAW70_PRTRIAL_RELEASED_NOOP_CHANGED');
    if (releasedNoopClass.startsWith('REFUSED')) {
      measured(`HAW70_PRTRIAL_MEASURED_REFUSAL_RELEASED_NOOP_${releasedNoopClass}`);
    }
    requireThat(releasedNoopClass === 'NO_PENDING', 'HAW70_PRTRIAL_RELEASED_NOOP_UNRELATED');
    gate('final_released_noop');

    enter('candidateNoop');
    await trialGuard('trial_candidate_noop', MINIMUM_DEPLOY_WINDOW_MS);
    const candidateNoop = await prisma('candidateNoop', 'deploy', candidateRoot,
      deployWindow(DEPLOY_CAP_MS.candidateNoop), 'trial');
    const candidateNoopClass = classifyNoPending(candidateNoop.run, candidateNoop.seen, 'candidateFound');
    evidence.noops.candidate = { classification: candidateNoopClass, unchanged: null };
    const afterCandidateNoop = await afterPrisma('candidateNoop', candidateNoop);
    evidence.noops.candidate.unchanged = captureKey(afterCandidateNoop) === captureKey(afterFull);
    requireThat(evidence.noops.candidate.unchanged, 'HAW70_PRTRIAL_CANDIDATE_NOOP_CHANGED');
    if (candidateNoopClass.startsWith('REFUSED')) {
      measured(`HAW70_PRTRIAL_MEASURED_REFUSAL_CANDIDATE_NOOP_${candidateNoopClass}`);
    }
    requireThat(candidateNoopClass === 'NO_PENDING', 'HAW70_PRTRIAL_CANDIDATE_NOOP_UNRELATED');
    gate('final_candidate_noop');

    // -- The preserved attempt: the one rolled-back row, ordered, identical
    // since the resolve, after both no-ops.
    enter('preservedAttempt');
    const keptAttempts = afterCandidateNoop.rows.filter((row) => row.migration_name === FAILED_NAME
      && row.finished_at === null);
    evidence.preservedAttempt = { rows: keptAttempts.length,
      rolledBack: keptAttempts.length === 1 && keptAttempts[0].rolled_back_at !== null,
      identicalSinceResolve: keptAttempts.length === 1 && resolvedAttempt !== null
        && canonical(keptAttempts[0]) === canonical(resolvedAttempt),
      ordered: order.order === 'ORDERED' };
    requireThat(evidence.preservedAttempt.rows === 1 && evidence.preservedAttempt.rolledBack
      && evidence.preservedAttempt.identicalSinceResolve && evidence.preservedAttempt.ordered,
    'HAW70_PRTRIAL_PRESERVED_ATTEMPT');
    gate('preserved_attempt');

    // -- What the frozen checks WOULD say about this history. MIRRORS, NOT
    // EXECUTED: nothing under backend/src or the runner is imported or called,
    // and no mirror result is an executed gate of this file.
    enter('frozen');
    const witnessRows = (await observer.client.query(SQL_WITNESS_HISTORY)).rows;
    const withoutAttempt = witnessRows.filter((row) => !row.rolled_back);
    const attemptHadLogs = attemptAfterFailure.logs_null === false;
    const frozen = {
      exactHistory: mirrorAssertExactHistory(witnessRows, candidateExpected, 'candidate history'),
      baselineRetained: mirrorBaselineHistoryRetained(savedBaselineWitness, witnessRows),
      additions: mirrorHistoryAdditions(savedBaselineWitness, witnessRows, CANDIDATE_ONLY),
      reconciliation: mirrorReconciliationMigrations(witnessRows),
      observerWholeSequence: mirrorObserverCoverage(derivedBoundaries({ attemptHadLogs,
        includeFailureAndResolve: true }), [...CANDIDATE_ONLY].sort(byPath)),
      observerSecondDeployOnly: mirrorObserverCoverage(derivedBoundaries({ attemptHadLogs,
        includeFailureAndResolve: false }), [...CANDIDATE_ONLY].sort(byPath)),
      withoutAttemptExactHistory: mirrorAssertExactHistory(withoutAttempt, candidateExpected, 'candidate history'),
      withoutAttemptReconciliation: mirrorReconciliationMigrations(withoutAttempt),
      observerEvidence: 'DERIVED_NOT_OBSERVED',
    };
    evidence.frozen = { label: 'MIRROR_NOT_EXECUTED', executed: false, imported: false, ...frozen };
    evidence.gates.mirroredNotExecuted = Object.keys(frozen).filter((name) => name !== 'observerEvidence');
    requireThat(frozen.exactHistory === FROZEN_EXPECTED.exactHistory
      && frozen.baselineRetained === FROZEN_EXPECTED.baselineRetained
      && frozen.additions === FROZEN_EXPECTED.additions
      && frozen.reconciliation.throws === FROZEN_EXPECTED.reconciliation
      && canonical(frozen.reconciliation.failing) === canonical([FAILED_NAME])
      && frozen.observerWholeSequence === FROZEN_EXPECTED.observerWholeSequence
      && frozen.observerSecondDeployOnly === FROZEN_EXPECTED.observerSecondDeployOnly
      && frozen.withoutAttemptExactHistory === FROZEN_EXPECTED.withoutAttemptExactHistory
      && frozen.withoutAttemptReconciliation.throws === FROZEN_EXPECTED.withoutAttemptReconciliation,
    'HAW70_PRTRIAL_FROZEN_MIRROR');

    // A divergence is a finding only now, with every later stage evidenced.
    if (divergent) throw new Divergence('HAW70_PRTRIAL_MEASURED_DIVERGENCE_FROM_PRISTINE');
    evidence.outcome = 'ADVANCED_WITH_PRESERVED_ATTEMPT_MATCHING_PRISTINE';
    evidence.disposition = 'FIXTURE_ONLY_NOT_A_ROLLOUT_PROOF_FROZEN_CHECKS_REJECT_THIS_HISTORY';
    step = 'done';
    evidence.step = 'done';
  } catch (error) {
    primary = error instanceof Refusal ? error
      : new Refusal(`HAW70_PRTRIAL_STEP_${step.toUpperCase()}_${errorCode(error)}`);
    evidence.failure = primary.message;
    evidence.outcome = primary instanceof Divergence ? 'MEASURED_DIVERGENCE'
      : primary instanceof Measured ? 'MEASURED' : 'INVALID';
    evidence.disposition = null;
  } finally {
    // TEARDOWN, 374c11c6's order and bounds extended to two owned databases;
    // every step recorded, none skipped by another's failure.
    const cleanup = evidence.cleanup;

    // 1. The observer loop, before its client is touched.
    cleanup.watcher = watcher === null ? 'never_started'
      : await joinWatcher(watcher, capped(TEARDOWN_CAP_MS.watcherJoin));

    // 2. Prisma processes: owned kills only, then /proc reads.
    cleanup.processes = await settleChildren(children, capped(TEARDOWN_CAP_MS.processes));

    // 3. The blocker: ROLLBACK once, then closed regardless.
    cleanup.blocker = blocker === null ? 'never_opened' : await releaseBlocker();

    // 4. Every other client except admin (the reference client and the trial
    // observer), closed or its own socket destroyed; a closed one keeps its result.
    const closed = {};
    for (const handle of clients) {
      if (handle === admin || handle === blocker) continue;
      closed[handle.label] = await closeClient(handle, capped(TEARDOWN_CAP_MS.clientClose));
    }
    cleanup.clients = closed;

    // 5. The owned databases, each released at most once (the reference
    // normally already in the main path, whose recorded state is returned),
    // then one read of both slots and of every prefixed database.
    cleanup.owned = { reference: await releaseOwned('reference', 'teardown'),
      trial: await releaseOwned('trial', 'teardown') };
    if (adminUsable() && untouchedBefore !== null) {
      const final = await within(() => guardState(), capped(TEARDOWN_CAP_MS.ownedRead));
      cleanup.leftovers = final.ok ? { reference: final.value.reference, trial: final.value.trial,
        prefixed: final.value.prefixed } : `unread_${outcomeLabel(final)}`;
    } else {
      cleanup.leftovers = admin === null ? 'never_connected' : 'unread_admin_unusable';
    }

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
    // 10. The resolve guard's final state: at most one resolve was ever spawned.
    cleanup.resolveGuard = guardCounts();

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
    for (const slot of ['reference', 'trial']) {
      const state = cleanup.owned[slot];
      if (state.createIssued && !(state.owned ? state.action === 'dropped' && state.absent === true
        : state.action === 'never_created')) problems.push(`owned_${slot}`);
    }
    if (admin !== null && untouchedBefore !== null && !(cleanup.leftovers && typeof cleanup.leftovers === 'object'
      && cleanup.leftovers.reference === 0 && cleanup.leftovers.trial === 0 && cleanup.leftovers.prefixed === 0)) {
      problems.push('leftovers');
    }
    if (untouchedBefore !== null && !(cleanup.untouched && typeof cleanup.untouched === 'object'
      && Object.values(cleanup.untouched).every((value) => value === true))) problems.push('untouched');
    if (cleanup.admin !== 'never_opened' && !cleanClose(cleanup.admin)) problems.push('admin');
    if (stageRoot !== null && cleanup.stage !== 'removed') problems.push('stage');
    if (Object.values(cleanup.clientErrors).some((count) => count !== 0)) problems.push('client_errors');
    if (RESOLVE_GUARD.spawned > 1 || RESOLVE_GUARD.taken > 1 || RESOLVE_GUARD.issued > 1) {
      problems.push('resolve_guard');
    }
    if (!evidence.budget.withinHardDeadline) problems.push('deadline');
    cleanup.problems = problems;
    if (primary === null && problems.length > 0) {
      primary = new Refusal(`HAW70_PRTRIAL_CLEANUP_${problems.join('_').toUpperCase()}`);
    }
    if (primary === null && evidence.outcome !== 'ADVANCED_WITH_PRESERVED_ATTEMPT_MATCHING_PRISTINE') {
      primary = new Refusal('HAW70_PRTRIAL_NO_VALID_OUTCOME');
    }
    if (primary !== null) {
      evidence.failure = primary.message;
      // A measured result or divergence stands only with a clean teardown; otherwise the run is INVALID.
      evidence.outcome = problems.length > 0 || !(primary instanceof Measured) ? 'INVALID'
        : primary instanceof Divergence ? 'MEASURED_DIVERGENCE' : 'MEASURED';
      evidence.disposition = null;
    }
    // Receipts in parts, each part carrying the digest of its whole set.
    const printParts = (label, items, perLine, digest, field) => {
      const parts = Math.ceil(items.length / perLine);
      for (let part = 0; part < parts; part += 1) {
        t.diagnostic(`${label} ${JSON.stringify({ part: part + 1, of: parts, digest, count: items.length,
          [field]: items.slice(part * perLine, (part + 1) * perLine) })}`);
      }
    };
    if (referenceRows !== null) {
      printParts('HAW70_PRTRIAL_REFERENCE_LEDGER', referenceRows, HISTORY_ROWS_PER_LINE,
        sha256(canonical(referenceRows)), 'rows');
    }
    if (pristineComponents !== null) {
      printParts('HAW70_PRTRIAL_PRISTINE_COMPONENTS', pristineComponents.map(componentRecord), COMPONENTS_PER_LINE,
        componentsDigest(pristineComponents), 'components');
    }
    if (baselineHistory !== null) {
      printParts('HAW70_PRTRIAL_HISTORY_BASELINE', baselineHistory, HISTORY_ROWS_PER_LINE,
        sha256(canonical(baselineHistory)), 'rows');
    }
    t.diagnostic(`HAW70_PRTRIAL_EVIDENCE ${JSON.stringify(evidence)}`);
  }

  // The primary failure, as recorded; cleanup problems never replace it.
  if (primary !== null) throw primary;
});
