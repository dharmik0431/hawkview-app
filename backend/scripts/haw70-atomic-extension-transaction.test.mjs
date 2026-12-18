/**
 * HAW-70 ATOMIC EXTENSION TRANSACTION, PROVED OR FALSIFIED ON REAL SQL.
 *
 * VERIFICATION ONLY. A never-merge, single-file child of the unchanged
 * candidate c65467f, run once in the existing registered fresh job
 * (backend-quality, "Backend standalone script tests"). It adds no
 * production path, edits no source, package, frozen gate, workflow or
 * startup, and authorises nothing. The frozen 81 -> 101 clean-upgrade route
 * (haw70-upgrade-witness.ts and haw70-upgrade-runner.ts) stays a separate,
 * mandatory gate; this file only re-checks that those gates are present and
 * unchanged, and its result cannot qualify any substitute for them.
 *
 * THE HYPOTHESIS. After an unmodified, real Prisma `migrate deploy` of the
 * released 81, ONE bounded, all-or-nothing PostgreSQL transaction can carry
 * the real effects of all 20 candidate-only migrations, plus a private
 * version/checksum/effect receipt committed with them, with ZERO further
 * Prisma history writes; and an old (released) start before or after it,
 * client loss before COMMIT, a lost acknowledgement after COMMIT, contention
 * and a competing starter all leave a coherent state.
 *
 * HOW. Two positively owned disposable databases, strictly one at a time,
 * reusing 8cd6b435's target, source, ownership, time, evidence and cleanup
 * safeguards:
 *
 *   REFERENCE  blank -> real released Prisma deploy (81) -> witness-shaped
 *              populated fixture -> the legacy writer (rolled back) -> real
 *              candidate Prisma deploy of exactly the 20 -> the legacy writer
 *              again -> two quiet captures -> behaviour probes (rolled
 *              back). Kept in memory, then its client closed, an ordinary
 *              DROP, and its absence read back.
 *   TRIAL      blank -> the same released deploy and fixture -> raw baseline
 *              history (every column, xmin, ctid) and full capture; then:
 *     1. CONTENTION. A pre-existing reader holds ACCESS SHARE on snapshots.
 *        The extension's first ALTER waits at most its lock bound and is
 *        refused (55P03); incoming readers and writers queued behind it are
 *        observed and timed; everything is rolled back and unchanged.
 *     2. CLIENT LOSS BEFORE COMMIT. The full extension runs and pauses
 *        before COMMIT; this file destroys its own socket; an independent
 *        observer waits for the backend to end and proves nothing changed.
 *        Then the old-first released deploy: NO_PENDING, history unchanged.
 *     3. COMMIT, LOST ACKNOWLEDGEMENT. The full extension pauses before
 *        COMMIT while incoming readers and writers are observed blocked and
 *        a competing starter is refused without ownership; COMMIT is written
 *        raw, the reply is never read, and the socket is destroyed once the
 *        observer sees the commit. The observer verifies the receipt against
 *        independently recomputed effects; the old-first released deploy is
 *        NO_PENDING with history unchanged; a replay is a verified no-op;
 *        two captures 1 s apart agree; the trial equals the reference per
 *        object, per table and per sequence, apart from exactly the declared
 *        receipt objects and the declared random column; the behaviour
 *        probes agree with the reference's.
 *
 * THE EXTENSION. The 20 scripts' own bytes, split into top-level statements
 * and bound individually (blob, sha256, statement count, statement boundary
 * digest, envelope, position in the candidate's 101 and in the exact name-set
 * difference). Each script's own envelope -- BEGIN, its two SET LOCAL
 * timeouts and COMMIT -- is bound and verified but not sent (the one outer
 * transaction and its stricter clamps replace it; see DEADLINES); every other
 * statement is sent verbatim, one per simple-protocol query, in Prisma's name
 * order. Declared additions, each a bound constant of this file: the
 * ownership try-lock; the start-state read; before every statement, one
 * clamp of lock_timeout, statement_timeout and
 * idle_in_transaction_session_timeout to the hold deadline; at every
 * migration boundary, the deferred-check flush (SET CONSTRAINTS ALL
 * IMMEDIATE, then ALL DEFERRED once every deferrable constraint is shown
 * INITIALLY DEFERRED); the receipt. ONE declared deviation, byte-bound: the
 * single CONCURRENTLY token of 20261109150100 is removed, because a
 * concurrent build cannot run in a transaction. NECESSITY PROBES, each in a
 * savepoint rolled back: the verbatim concurrent build must fail 25001; an
 * ALTER of the authority table before the flush after the backfill must fail
 * 55006, and succeed after it. The headroom anchor (20261203120000, nextval
 * of a sequence created by 20261130190000 in the same transaction) is read in
 * the transaction and compared with the reference after commit.
 *
 * ONE MEASUREMENT PATH. Every statement any starter sends goes through one
 * operation recorder (kind, role, place, monotonic start and end, and for a
 * failure its SERVER or CLIENT origin and code); after a client-origin
 * failure nothing more is sent on that session. Every stage's observations
 * become one structured record through a pure judge, and ONE adjudicator
 * decides the verdict once, from those records and the cleanup record, with
 * one precedence: cleanup, then a stage's expectation failure, then an
 * unusable observation, and only then a finding. The controls drive the
 * same recorder, starter, judges and adjudicator on scripted, never real,
 * inputs, and assert each control's stage, reason and outcome.
 *
 * OUTCOMES. PROVED_ON_FIXTURE (green; still not a rollout proof);
 * FALSIFIED (red: a concrete measured failure, e.g. the first failing
 * migration, statement and SQLSTATE with a clean rollback proven, or a
 * property that did not hold); DIVERGENCE (red: valid trial unequal to the
 * valid reference); INVALID (red: any instrument, time, scope, provenance or
 * cleanup doubt). Not exercised, and recorded as such: the full API web
 * service and sync scheduler/cron processes, production-sized data and load,
 * server crash, network partition and any rollout.
 *
 * Writes: CREATE DATABASE and ordinary DROP DATABASE of the owned databases
 * (on the registered connection, never into the job database's contents);
 * Prisma's own deploy writes; the fixture; and, in the owned trial only, the
 * extension transactions, the competing and replay starters (rolled back),
 * the holder's read transaction, the legacy writer and the behaviour probes
 * (each rolled back). No resolve, no history write, no provider, no FORCE,
 * no termination or cancellation of any session this file did not open:
 * only its own sockets are destroyed.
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
import { performance } from 'node:perf_hooks';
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
const THIS_PATH = 'backend/scripts/haw70-atomic-extension-transaction.test.mjs';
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

/**
 * THE 20, each bound individually: name, 1-based position in the candidate's
 * sorted 101, blob id, byte length, top-level statement count, sha256 of the
 * file, sha256 of its statement end offsets joined by ',' (the statement
 * boundaries this file's splitter must reproduce) and its envelope. Their
 * order here is Prisma's application order (name order). Derived when
 * authored from the exact name-set difference 101 - 81; requireSource derives
 * it again from Git and requires equality.
 */
const MIGRATION_PINS = Object.freeze([
  { name: '20261109150000_tenant_health_source_authority_foundation',
    position: 79, blob: 'cf4689d113cb270fbc72eae0540447cc40226722', bytes: 1620, statements: 5,
    sha256: 'ce0df409a71bcaae640557748e4b023fce897b12ed3859472bb6693b14dc06c7',
    boundaries: '59f6c3061a64308d6368219824410e8161e5f07b58707327910ce4f55020ab19', envelope: 'BEGIN_COMMIT' },
  { name: '20261109150100_tenant_health_exact_source_index',
    position: 80, blob: '951ee0c5b94ed1033ca7a3bc15b4a1e0e9ca9525', bytes: 661, statements: 1,
    sha256: '426dab1e008e8188fa5c7196ab1a571bc8442712512b00a48f66d81e81622646',
    boundaries: 'fc9e91cc78e1817d80b4ba8c2dc9a638d0c57959825ee34f5e3d7688ad80dfb9', envelope: 'NONE' },
  { name: '20261109150200_tenant_health_attach_source_key',
    position: 81, blob: '893a2fbda7a74907aba5fd827faa05565073f521', bytes: 397, statements: 5,
    sha256: '6b84872e74f195bca528c22e2eca3e06bf1c7cc9f3778a0cd8669962fc058635',
    boundaries: '24447a6fd906ae64c80a19de260f884ee91293b699e6cc7bf9dad00dad9fbd7d', envelope: 'BEGIN_COMMIT' },
  { name: '20261109150300_tenant_health_source_authority_table',
    position: 82, blob: '79c3d733790c868146f781720a043812508f8e80', bytes: 7350, statements: 11,
    sha256: '8e1f5a41f44e157628bbae851511e34e4e3da8d6193ea257b57c0871cc2364b3',
    boundaries: 'df6e48473a436f1266f80eee289e6d94acc87d37e4573f7afe153f7ccc64d865', envelope: 'BEGIN_COMMIT' },
  { name: '20261109150400_tenant_health_source_authority_backfill',
    position: 83, blob: '418989f0039c38a4886572d344e1dc240d62030a', bytes: 640, statements: 1,
    sha256: 'ca7d4907b2db96076209b305442ae59ce234b85c9912ad48438281114b4a4917',
    boundaries: '2cfd4b162e427e8e59a2fedf7d5d138eb696d08b98ad9765da0af1690c77b280', envelope: 'NONE' },
  { name: '20261109150500_tenant_health_snapshot_constraint_validation',
    position: 84, blob: '5c10e8057d587793cf60b4eef2b53f71186d316d', bytes: 803, statements: 5,
    sha256: '7ff0babbe4bfbaa61ecc9233d96cbd5ecbe0b95cbaab2c29b62ac12346566f70',
    boundaries: '3d4290d17f19a325be612d1b82729793b0914b8de3af7b74fb0fe8d9f9bae7d7', envelope: 'NONE' },
  { name: '20261113021500_tenant_health_tenant_deletion_tombstone',
    position: 87, blob: '820ca6f57d7711c0e8c22a24e7698032fe23528b', bytes: 7475, statements: 9,
    sha256: 'e8ea4e1eed85ba0b46aa2d6be3f978c24093c4b8331022318deb79ea9b84f127',
    boundaries: '42cffe2b3915571c3376d24aa7a25d26fcbf0e85869d437c489a489918bc6f5b', envelope: 'BEGIN_COMMIT' },
  { name: '20261113031300_tenant_health_audit_source_revision',
    position: 88, blob: '7f116215f23b12ed755e07da4c48c331f9e07c2a', bytes: 9698, statements: 11,
    sha256: 'db6114320d6967d3366987b5730c3ae2ca849dd3dbe50fba5df754eb04188f3b',
    boundaries: '8182d2f37ba09a13fea846da6eb54240e930df3479f2700fdafac30e4c92cb41', envelope: 'BEGIN_COMMIT' },
  { name: '20261113144000_tenant_health_authority_on_tenant_insert',
    position: 89, blob: '509ac90722fd4c507e1f57571fff1b293a7d43b0', bytes: 6032, statements: 9,
    sha256: '9c77445aab00277ef70415316aae8e5435c07adf7f7fa2bb982826ff02131ee2',
    boundaries: '485f102718baf51afb388a09ec9af7a8094f28c2be1d425851c348f12374556f', envelope: 'BEGIN_COMMIT' },
  { name: '20261113170000_tenant_health_reconciliation_marker',
    position: 90, blob: 'fc0be69e57b653bb660f30c749ca2ef46962f0bb', bytes: 7079, statements: 14,
    sha256: '7ae8fb81a1ca8d7f4ef2b20c6d65ffd3fbd47836519f742485a9a7dc1fafec2e',
    boundaries: '2ff31ba3d0535f16f9f0d2d2293f387428bda84b6c41b5ca7627dcc3c2ff1f12', envelope: 'BEGIN_COMMIT' },
  { name: '20261114191500_tenant_health_sync_state_source_revision',
    position: 91, blob: '978e453911a4dcb47e1b944c2dccd79dde8b801a', bytes: 9067, statements: 11,
    sha256: '938a0b6d3152ed3925f81ee8327edb42480db33f50f4bcd701bf4fd58d4fad75',
    boundaries: '3d9899cad13db3071775baa33c6503aff21dce674e256157fbbb27b4a2a99aec', envelope: 'BEGIN_COMMIT' },
  { name: '20261114233000_tenant_health_writer_row_security_guard',
    position: 92, blob: '572dd24e68cf58da933b32d5897521e54e6de983', bytes: 922, statements: 8,
    sha256: '226cbffabea76f7b02e07143ab2cddbc6f0cc51164f737b85aeabadf7a304fda',
    boundaries: '92a5108d30f25f0d29cf8971c138cc996bec75125e51f6d5b5dbc3af947f87f3', envelope: 'BEGIN_COMMIT' },
  { name: '20261115003500_tenant_health_truncate_refusal',
    position: 93, blob: 'd9a09b8595cdcde4fc5f789b41bf47b1a3bbd7a9', bytes: 7096, statements: 20,
    sha256: 'c62a5d954eb1f35f2d6695c2bcd63a12a8ac716670d389e5126e8c3c17918896',
    boundaries: '269980b10072335febafada32637440ea007a514dcaf4f043c3d70d237b39a50', envelope: 'BEGIN_COMMIT' },
  { name: '20261116024500_tenant_health_input_snapshot_source_revision',
    position: 94, blob: '2c04f6043e4476682e0451f988b043b59b5f84b2', bytes: 10111, statements: 13,
    sha256: '8edc37db95b7d148c754784c695e3e1f29fb7b9e5b069aaa89cd9409690bf84b',
    boundaries: '0a0470ec9c26b2199559b5f9e6905b3b6c213a7b727aa0994530e3fe9bc07ae3', envelope: 'BEGIN_COMMIT' },
  { name: '20261130190000_tenant_health_source_invalidation_log',
    position: 96, blob: 'e0ae1f8180d67dd98c0bc6794e9def15665795d9', bytes: 23084, statements: 24,
    sha256: '57340af85deeae6315d703a3549f3966333a7f531e3cebbcc70da4ec8656f468',
    boundaries: '1b0d40db7ae6e19b50e153f0fd668c411e23cf95960160d8e6021b63650cac2c', envelope: 'BEGIN_COMMIT' },
  { name: '20261130190100_tenant_health_lifecycle_discards_pending',
    position: 97, blob: '22ccf9cff6b91170c9f3ce1d6ed86494df920a3d', bytes: 11866, statements: 6,
    sha256: '38e32e19623bc987333e88ef602a8993a6971ceda6cfde9a7e4484f140a2bcaa',
    boundaries: '5892e3eb516a8b2cd3916ce830287d343441e58a85ee587f52aa2a95dc0694b9', envelope: 'BEGIN_COMMIT' },
  { name: '20261130190200_tenant_health_remaining_input_writers',
    position: 98, blob: '2beb6604538812ba9683c454cd3271d3f6bdcb73', bytes: 25218, statements: 36,
    sha256: '4b4fc37b4aefb27bd86b0257e91aab9385f3ae0d177154f5eb9a27b970588d97',
    boundaries: '45c9d004e233826b1772449f4d769d64ce57b9262be7d1842ea4604e9285a9e9', envelope: 'BEGIN_COMMIT' },
  { name: '20261130190300_tenant_health_fold_coherence_and_retrofit',
    position: 99, blob: 'dc6a568d9281b1ec4ccacc4a68e897f4b07a5286', bytes: 26201, statements: 16,
    sha256: '48c67234be8afed9dfb54be1f972ca1456353ce354547df0d3b7eeb985452e0e',
    boundaries: '4439e7c65bde590cdf9a4c71610d34d3ed19b745e1baf4c5eb4bb401007c27a7', envelope: 'BEGIN_COMMIT' },
  { name: '20261130190400_tenant_health_fold_headroom_reserve',
    position: 100, blob: '46d9b2fda3a18c48ea491304b3145aa9e4110451', bytes: 8064, statements: 10,
    sha256: '634415d9b7453e89a0f38f3dc34d44e6005bfccbc667348f5ca1d8dc39b1f1f2',
    boundaries: '493c918610d328264c1b29684c169b13e20aeb7b1f9138e7b36502f14e352f84', envelope: 'BEGIN_COMMIT' },
  { name: '20261203120000_tenant_health_fold_headroom_floor',
    position: 101, blob: '2a20d242c30ca681ca81132ae8c04ab293867f6d', bytes: 25370, statements: 17,
    sha256: '2715ecbcb858e39e719c0c661065506b276f781cd64088ba5d6c2454bff1496b',
    boundaries: 'de9c3547cfc8110fc35ea70ebe09ace9f42e75faecd2ff7c149c68ddd51bb517', envelope: 'BEGIN_COMMIT' },
].map((entry) => Object.freeze(entry)));
const CANDIDATE_ONLY = Object.freeze(MIGRATION_PINS.map((pin) => pin.name));
/** The released names that sort between the 20; already applied at baseline, so never re-applied. */
const INTERLEAVED_RELEASED = Object.freeze([
  '20261113005500_tenant_audit_reconciliation_work',
  '20261113015000_tenant_audit_reconciliation_revision_guard',
  '20261126210000_m365_audit_attempt_observation',
]);
/** The text of each envelope statement once comments and surrounding whitespace are removed. */
const ENVELOPE_TEXT = Object.freeze({ begin: 'BEGIN;', commit: 'COMMIT;',
  lock: "SET LOCAL lock_timeout = '5s';", statement: "SET LOCAL statement_timeout = '15s';" });

/**
 * THE ONE DECLARED DEVIATION. 20261109150100's single statement builds the
 * exact source index CONCURRENTLY, which PostgreSQL refuses inside any
 * transaction block (25001). Inside the extension only, exactly this token
 * (with its one following space) is removed at this byte offset of the file;
 * the result is bound by sha256. The verbatim statement is still sent first,
 * in a savepoint, and must fail 25001.
 */
const DEVIATION = Object.freeze({
  name: '20261109150100_tenant_health_exact_source_index', statement: 0, offset: 451, token: 'CONCURRENTLY ',
  deviatedSha256: '42f83cfd85d5e68c2d6f01a870f1255478159362dda15a3b8cd3556cea64373f' });
/** The backfill after which deferred pointer checks are pending, and the anchor statement of the headroom floor. */
const BACKFILL_NAME = '20261109150400_tenant_health_source_authority_backfill';
const ANCHOR = Object.freeze({ name: '20261203120000_tenant_health_fold_headroom_floor', statement: 4 });
/** The sequence the anchor draws from, created inside the same transaction by 20261130190000. */
const ANCHOR_SEQUENCE = 'public.tenant_health_source_invalidations_id_seq';
/**
 * Constructs counted in each script's code text (comments blanked, string
 * bodies kept): every count must equal the one pinned here, all others 0.
 */
const HAZARD_PATTERNS = Object.freeze({
  concurrently: /\bCONCURRENTLY\b/gi, deferrable: /\bDEFERRABLE\b/gi, setConstraints: /\bSET\s+CONSTRAINTS\b/gi,
  advisory: /\bpg_(try_)?advisory/gi, addValue: /\bADD\s+VALUE\b/gi, vacuum: /\bVACUUM\b/gi,
  constraintTrigger: /\bCONSTRAINT\s+TRIGGER\b/gi, setval: /\bsetval\b/gi, nextval: /\bnextval\b/gi,
  notify: /\b(NOTIFY|LISTEN)\b/gi, prepareTransaction: /\bPREPARE\s+TRANSACTION\b/gi, dblink: /\bdblink/gi,
  temporary: /\bTEMP(ORARY)?\s+TABLE\b/gi, onCommit: /\bON\s+COMMIT\b/gi,
});
const HAZARD_COUNTS = Object.freeze({
  '20261109150100_tenant_health_exact_source_index': Object.freeze({ concurrently: 1 }),
  '20261109150300_tenant_health_source_authority_table': Object.freeze({ deferrable: 1 }),
  '20261203120000_tenant_health_fold_headroom_floor': Object.freeze({ nextval: 5 }),
});
/** A top-level statement that controls the transaction. Only the bound envelope may be one. */
const TRANSACTION_CONTROL = /^(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|START\s+TRANSACTION|END|ABORT|PREPARE)\b/i;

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

/** Prisma's migration advisory lock: `SELECT pg_advisory_lock(72707369)` (engine binary). Never taken here. */
const PRISMA_ADVISORY_KEY = 72707369;
/** The extension's own ownership key, transaction-scoped, distinct from Prisma's. */
const EXTENSION_OWNER_KEY = 1212241719;

/** The only Prisma command this file can spawn. There is no resolve and no other argument list. */
const PRISMA_COMMANDS = Object.freeze({ deploy: Object.freeze(['migrate', 'deploy']) });

/** The index the candidate builds CONCURRENTLY (20261109150100). The final schema must hold it valid. */
const EXACT_SOURCE_INDEX = 'tenant_health_snapshots_exact_source_key';

/**
 * THE FROZEN GATES THIS FILE LEAVES MANDATORY. Read, never imported or
 * called: each file bound by blob id at c65467f (and so at the child), each
 * cited range by the sha256 of its exact text ('\n'-joined, no trailing
 * newline). They require real two-phase Prisma additions and exact history,
 * which this experiment does not produce; they are cited, not satisfied.
 */
const FROZEN_SOURCES = Object.freeze({
  witness: Object.freeze({ path: 'backend/scripts/haw70-upgrade-witness.ts',
    blob: '589089843de016c4892524611c0ca6dfcb97e501' }),
  runner: Object.freeze({ path: 'backend/scripts/haw70-upgrade-runner.ts',
    blob: '22b3d7d0996b5aa9319fa501d2b59ce9f2362cde' }),
  exactSourceIndex: Object.freeze({
    path: 'backend/prisma/migrations/20261109150100_tenant_health_exact_source_index/migration.sql',
    blob: '951ee0c5b94ed1033ca7a3bc15b4a1e0e9ca9525' }),
});
const FROZEN_LINES = Object.freeze([
  // The ordered row-event observer (an AFTER INSERT OR UPDATE trigger on the ledger) and its coverage checks.
  { source: 'witness', from: 1369, to: 1396,
    sha256: '40e3de23bbdbd2cdb9394ae9f5cfb16b4a36997634144f56feb89555559bcd47' },
  { source: 'witness', from: 1483, to: 1500,
    sha256: '16a35b7a67752f004421d3c25b48563461f7c51e5a35c8ac8ff23f4cfd719400' },
  // assertExactHistory.
  { source: 'witness', from: 475, to: 493, sha256: 'd86a611b95f26a1226dd370d2f593f1954d7d8020852e8f7ca2799a11ed5ceea' },
  // The inventory pins 81/101/20, the exact candidate history, and the fixed Prisma argv.
  { source: 'runner', from: 424, to: 429, sha256: '55e9a3ff0b6a016de7dc767eea09eb6aad08ebbdec98536729fd0aa96aea85a0' },
  { source: 'runner', from: 553, to: 573, sha256: '933b0068ffe219817482012e9def528a424e4080c95055fa07157064fc790708' },
  { source: 'runner', from: 1030, to: 1031,
    sha256: 'a35908165b8d6bc9f72a945e0e3fed2d26e28fb94a2eb1f08d3979f3e1f284b2' },
  // The concurrent index's stop rule.
  { source: 'exactSourceIndex', from: 5, to: 6,
    sha256: '608ba69f44906d20f004c17148ecc47fd7fe6580b7159366b2fa94a1c46340c3' },
].map((entry) => Object.freeze(entry)));

/** The two owned databases' name prefixes, and the one shape either name may have. */
const REFERENCE_PREFIX = 'haw70_axref_';
const TRIAL_PREFIX = 'haw70_axtrial_';
const OWNED_NAME = /^haw70_(axref|axtrial)_[0-9]{6,20}_[1-9][0-9]{0,3}_[0-9a-f]{16}$/;
/** The registered connection string up to its database name: every owned URL is this plus an owned name. */
const REGISTERED_BASE = REGISTERED_CONNECTION.slice(0, -REGISTERED_DATABASE.length);

// ---------------------------------------------------------------------------
// THE EXTENSION'S OWN STATEMENTS. Constants; their digest is part of the
// receipt's source digest. Nothing else is ever sent by an extension session.
// ---------------------------------------------------------------------------

const RECEIPT_SCHEMA = 'haw70_extension_receipt';
const RECEIPT_TABLE = `${RECEIPT_SCHEMA}.receipt`;
const RECEIPT_VERSION = 1;
/**
 * THE RECEIPT'S EXACT OBJECTS: kind and key as SQL_COMPONENTS reports them,
 * `safe` and `counts` exactly as it reports them, and `text`, the one
 * defining text of the kind (column default, index or constraint definition)
 * whose server-side sha256 SQL_COMPONENTS carries; `null` for the ACL of the
 * schema and relations, which SQL_RECEIPT_PRIVACY checks instead. Written
 * from the receipt DDL and PostgreSQL 16's deparsing, never observed; the
 * clear-text definitions are printed for audit (SQL_RECEIPT_DEFINITIONS), so
 * a mismatch shows whether this constant or the receipt is wrong. Index columns
 * are pg_attribute rows too, so the primary key's index contributes
 * `receipt_pkey|singleton` as kind a (attnotnull false), as
 * `public._prisma_migrations_pkey|id` does in 50166477176's evidence. These
 * fourteen objects and nothing else may exist in the trial beyond the
 * reference. PostgreSQL 16 records NOT NULL outside pg_constraint.
 */
const RECEIPT_EXPECTED = Object.freeze([
  ['n', 'haw70_extension_receipt', [], [1], null],
  ['c', 'haw70_extension_receipt.receipt', ['r', 'p', 'false', 'false'], [1], null],
  ['c', 'haw70_extension_receipt.receipt_pkey', ['i', 'p', 'false', 'false'], [-1], null],
  ['a', 'haw70_extension_receipt.receipt_pkey|singleton', ['1', 'boolean', 'false', '', ''], [0], ''],
  ['a', 'haw70_extension_receipt.receipt|singleton', ['1', 'boolean', 'true', '', ''], [1], 'true'],
  ['a', 'haw70_extension_receipt.receipt|version', ['2', 'integer', 'true', '', ''], [0], ''],
  ['a', 'haw70_extension_receipt.receipt|source_digest', ['3', 'text', 'true', '', ''], [0], ''],
  ['a', 'haw70_extension_receipt.receipt|schema_digest', ['4', 'text', 'true', '', ''], [0], ''],
  ['a', 'haw70_extension_receipt.receipt|table_digest', ['5', 'text', 'true', '', ''], [0], ''],
  ['a', 'haw70_extension_receipt.receipt|migrations', ['6', 'integer', 'true', '', ''], [0], ''],
  ['i', 'haw70_extension_receipt.receipt_pkey', ['true', 'true', 'true'], [],
    'CREATE UNIQUE INDEX receipt_pkey ON haw70_extension_receipt.receipt USING btree (singleton)'],
  ['k', 'haw70_extension_receipt|receipt||receipt_pkey', ['p', 'true', 'false', 'false'], [],
    'PRIMARY KEY (singleton)'],
  ['k', 'haw70_extension_receipt|receipt||receipt_singleton_check', ['c', 'true', 'false', 'false'], [],
    'CHECK (singleton)'],
  ['k', 'haw70_extension_receipt|receipt||receipt_version_check', ['c', 'true', 'false', 'false'], [],
    'CHECK ((version = 1))'],
].map(([kind, key, safe, counts, text]) => Object.freeze({ kind, key, safe: Object.freeze(safe),
  counts: Object.freeze(counts), text })));
const RECEIPT_DDL = Object.freeze([
  'CREATE SCHEMA haw70_extension_receipt',
  'REVOKE ALL ON SCHEMA haw70_extension_receipt FROM PUBLIC',
  `CREATE TABLE haw70_extension_receipt.receipt (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    version integer NOT NULL CHECK (version = 1),
    source_digest text NOT NULL,
    schema_digest text NOT NULL,
    table_digest text NOT NULL,
    migrations integer NOT NULL)`,
  'REVOKE ALL ON haw70_extension_receipt.receipt FROM PUBLIC',
  `DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON SCHEMA haw70_extension_receipt FROM anon;
    REVOKE ALL ON haw70_extension_receipt.receipt FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON SCHEMA haw70_extension_receipt FROM authenticated;
    REVOKE ALL ON haw70_extension_receipt.receipt FROM authenticated;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'service_role') THEN
    REVOKE ALL ON SCHEMA haw70_extension_receipt FROM service_role;
    REVOKE ALL ON haw70_extension_receipt.receipt FROM service_role;
  END IF;
END $$`,
]);

const EXT_SQL = Object.freeze({
  pid: 'SELECT pg_backend_pid() AS pid',
  begin: 'BEGIN ISOLATION LEVEL READ COMMITTED',
  own: 'SELECT pg_try_advisory_xact_lock($1::bigint) AS owned',
  history: `SELECT migration_name::text AS name, checksum::text AS checksum, finished_at IS NOT NULL AS finished,
    rolled_back_at IS NOT NULL AS rolled_back
    FROM public."_prisma_migrations" ORDER BY migration_name COLLATE "C", id COLLATE "C"`,
  sentinels: `SELECT
    (to_regclass('public.tenant_health_source_authorities') IS NOT NULL)::int
    + (to_regclass('public.tenant_health_snapshots_exact_source_key') IS NOT NULL)::int
    + (to_regclass('public.tenant_health_observation_sequence') IS NOT NULL)::int
    + (to_regclass('public.tenant_health_source_invalidations') IS NOT NULL)::int
    + (to_regclass('public.tenant_health_source_invalidations_id_seq') IS NOT NULL)::int
    + (to_regclass('public.tenant_health_reconciliation_generations') IS NOT NULL)::int
    + (SELECT count(*)::int FROM pg_attribute WHERE attrelid = 'public.tenant_health_snapshots'::regclass
        AND attname IN ('source_incarnation', 'source_revision', 'observation_sequence') AND NOT attisdropped)
    AS present, 9 AS total,
    (to_regnamespace('haw70_extension_receipt') IS NOT NULL) AS receipt_schema,
    (to_regclass('haw70_extension_receipt.receipt') IS NOT NULL) AS receipt_table`,
  receiptRows: `SELECT version, source_digest, schema_digest, table_digest, migrations
    FROM haw70_extension_receipt.receipt`,
  flushImmediate: 'SET CONSTRAINTS ALL IMMEDIATE',
  flushDeferred: 'SET CONSTRAINTS ALL DEFERRED',
  deferrable: `SELECT
    (SELECT count(*)::int FROM pg_constraint WHERE condeferrable) AS deferrable_constraints,
    (SELECT count(*)::int FROM pg_constraint WHERE condeferrable AND NOT condeferred) AS immediate_constraints,
    (SELECT count(*)::int FROM pg_trigger WHERE tgdeferrable) AS deferrable_triggers,
    (SELECT count(*)::int FROM pg_trigger WHERE tgdeferrable AND NOT tginitdeferred) AS immediate_triggers`,
  savepoint: 'SAVEPOINT haw70_atomic_probe',
  rollbackTo: 'ROLLBACK TO SAVEPOINT haw70_atomic_probe',
  release: 'RELEASE SAVEPOINT haw70_atomic_probe',
  deferredProbe: 'ALTER TABLE "tenant_health_source_authorities" '
    + 'VALIDATE CONSTRAINT "tenant_health_source_authorities_exact_pointer_fkey"',
  anchorExists: `SELECT to_regclass('public.tenant_health_source_invalidations_id_seq') IS NOT NULL AS present`,
  anchorState: `SELECT last_value::text AS last_value, is_called FROM public.tenant_health_source_invalidations_id_seq`,
  headroom: `SELECT count(*)::int AS rows, count(DISTINCT headroom_id_floor)::int AS floors,
    coalesce(min(headroom_id_floor)::text, '') AS floor,
    count(DISTINCT headroom_revision_floor)::int AS revision_floors,
    coalesce(min(headroom_revision_floor)::text, '') AS revision_floor FROM public.tenant_health_source_authorities`,
  receiptInsert: `INSERT INTO haw70_extension_receipt.receipt
    (version, source_digest, schema_digest, table_digest, migrations) VALUES ($1, $2, $3, $4, $5)`,
  rollback: 'ROLLBACK',
});
/** The raw protocol message for COMMIT: 'Q', int32 length (4 + 7), "COMMIT\0". */
const RAW_COMMIT = Buffer.from([0x51, 0x00, 0x00, 0x00, 0x0b, 0x43, 0x4f, 0x4d, 0x4d, 0x49, 0x54, 0x00]);

// ---------------------------------------------------------------------------
// THE FIXTURE. Witness-shaped (haw70-upgrade-witness.ts 67-108: two
// organizations, three tenants across them, three legacy snapshots for one
// tenant, one sync state for its sibling) with fixed identifiers and fixed
// timestamps instead of now(), so the reference and the trial hold the same
// bytes. BASELINE-COMPATIBLE: no HAW-70 column is named.
// ---------------------------------------------------------------------------

const FIXTURE = Object.freeze({
  primary: '7a700000-0000-4000-8000-000000000001', secondary: '7a700000-0000-4000-8000-000000000002',
  withSnapshots: '7a700000-0000-4000-8000-000000000011', sibling: '7a700000-0000-4000-8000-000000000012',
  otherOrganization: '7a700000-0000-4000-8000-000000000013',
  msWithSnapshots: '7a700000-0000-4000-8000-000000000021', msSibling: '7a700000-0000-4000-8000-000000000022',
  msOther: '7a700000-0000-4000-8000-000000000023',
  snapshots: Object.freeze(['7a700000-0000-4000-8000-000000000031', '7a700000-0000-4000-8000-000000000032',
    '7a700000-0000-4000-8000-000000000033']),
  syncState: '7a700000-0000-4000-8000-000000000041',
  probeSnapshot: '7a700000-0000-4000-8000-000000000051', probeTenant: '7a700000-0000-4000-8000-000000000052',
  probeMicrosoftTenant: '7a700000-0000-4000-8000-000000000053',
  taggedSameScope: '7a700000-0000-4000-8000-000000000054', taggedWrongScope: '7a700000-0000-4000-8000-000000000055',
  taggedScopeA: '7a700000-0000-4000-8000-000000000056', taggedScopeB: '7a700000-0000-4000-8000-000000000057',
  at: '2026-10-04T00:00:00.000Z',
});
/** haw70-upgrade-witness.ts 52-59, the same three legacy snapshots. */
const SNAPSHOT_ROWS = Object.freeze([
  Object.freeze({ at: '2026-10-01T00:00:00.000Z', model: 3, status: 'HEALTHY',
    payload: '{"haw70Fixture":true,"ordinal":1,"detail":{"collectors":["USERS"],"nested":[1,2,3]}}' }),
  Object.freeze({ at: '2026-10-02T12:30:00.000Z', model: 3, status: 'DEGRADED',
    payload: '{"haw70Fixture":true,"ordinal":2,"detail":{"collectors":["USERS"],"nested":[]}}' }),
  Object.freeze({ at: '2026-10-03T23:59:59.000Z', model: 4, status: 'UNKNOWN',
    payload: '{"haw70Fixture":true,"ordinal":3,"detail":null}' }),
]);
const FIXTURE_STATEMENTS = Object.freeze([
  Object.freeze({ name: 'organizations',
    sql: `INSERT INTO "organizations" ("id", "name", "slug", "status", "created_at", "updated_at")
      VALUES ($1, 'HAW-70 atomic fixture primary', 'haw70-atomic-fixture-primary', 'ACTIVE', $3, $3),
             ($2, 'HAW-70 atomic fixture secondary', 'haw70-atomic-fixture-secondary', 'ACTIVE', $3, $3)`,
    parameters: [FIXTURE.primary, FIXTURE.secondary, FIXTURE.at] }),
  Object.freeze({ name: 'customer_tenants',
    sql: `INSERT INTO "customer_tenants"
        ("id", "organization_id", "microsoft_tenant_id", "display_name", "status", "created_at", "updated_at")
      VALUES ($1, $2, $3, 'HAW-70 atomic fixture with snapshots', 'ACTIVE', $10, $10),
             ($4, $5, $6, 'HAW-70 atomic fixture sibling', 'ACTIVE', $10, $10),
             ($7, $8, $9, 'HAW-70 atomic fixture other organization', 'ACTIVE', $10, $10)`,
    parameters: [FIXTURE.withSnapshots, FIXTURE.primary, FIXTURE.msWithSnapshots, FIXTURE.sibling, FIXTURE.primary,
      FIXTURE.msSibling, FIXTURE.otherOrganization, FIXTURE.secondary, FIXTURE.msOther, FIXTURE.at] }),
  Object.freeze({ name: 'tenant_health_snapshots',
    sql: `INSERT INTO "tenant_health_snapshots"
        ("id", "organization_id", "customer_tenant_id", "health_model_version", "overall_status", "payload",
         "evaluated_at", "created_at")
      VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::timestamptz, $22::timestamptz),
             ($8, $9, $10, $11, $12, $13::jsonb, $14::timestamptz, $22::timestamptz),
             ($15, $16, $17, $18, $19, $20::jsonb, $21::timestamptz, $22::timestamptz)`,
    parameters: [...SNAPSHOT_ROWS.flatMap((row, index) => [FIXTURE.snapshots[index], FIXTURE.primary,
      FIXTURE.withSnapshots, row.model, row.status, row.payload, row.at]), FIXTURE.at] }),
  Object.freeze({ name: 'sync_states',
    sql: `INSERT INTO "sync_states"
        ("id", "organization_id", "customer_tenant_id", "resource_type", "status", "consecutive_failures",
         "created_at", "updated_at")
      VALUES ($1, $2, $3, 'USERS', 'IDLE', 0, $4, $4)`,
    parameters: [FIXTURE.syncState, FIXTURE.primary, FIXTURE.sibling, FIXTURE.at] }),
]);

/**
 * THE LEGACY WRITER: an old (8acedbf-shaped) snapshot INSERT that names no
 * HAW-70 column, always inside its own transaction and always rolled back.
 * Run at the same two points in both databases (before the 20, after them),
 * so any sequence it moves moves identically in both.
 */
const LEGACY_WRITER = Object.freeze({
  sql: `INSERT INTO "tenant_health_snapshots"
      ("id", "organization_id", "customer_tenant_id", "health_model_version", "overall_status", "payload",
       "evaluated_at", "created_at")
    VALUES ($1, $2, $3, 4, 'HEALTHY', '{"haw70AtomicProbe":true}'::jsonb, $4::timestamptz, $4::timestamptz)`,
  parameters: [FIXTURE.probeSnapshot, FIXTURE.primary, FIXTURE.withSnapshots, FIXTURE.at] });
/** JSON with every object's keys sorted, recursively: the one form every probe label and expectation uses. */
function stableJson(value) {
  const order = (inner) => (Array.isArray(inner) ? inner.map(order)
    : inner !== null && typeof inner === 'object' && !(inner instanceof Date)
      ? Object.fromEntries(Object.keys(inner).sort().map((key) => [key, order(inner[key])]))
      : typeof inner === 'bigint' ? inner.toString() : inner);
  return JSON.stringify(order(value));
}
/** The three tenant scopes, in (organization, tenant) order: the order every per-scope read returns. */
const SCOPES = Object.freeze([
  Object.freeze({ name: 'withSnapshots', organization: FIXTURE.primary, tenant: FIXTURE.withSnapshots }),
  Object.freeze({ name: 'sibling', organization: FIXTURE.primary, tenant: FIXTURE.sibling }),
  Object.freeze({ name: 'otherOrganization', organization: FIXTURE.secondary, tenant: FIXTURE.otherOrganization }),
]);
/**
 * SCOPED READS, each with its exact required result on every side: a reader
 * that is rejected, settles with an error or returns another count never
 * passes. The snapshot read is the one the hold blocks.
 */
const SCOPED_SNAPSHOT_READ = Object.freeze({ sql: `SELECT count(*)::int AS n FROM "tenant_health_snapshots"
    WHERE "organization_id" = $1 AND "customer_tenant_id" = $2`,
parameters: [FIXTURE.primary, FIXTURE.withSnapshots], expected: 'ok|1|{"n":3}' });
const SCOPED_TENANT_READ = Object.freeze({
  sql: 'SELECT count(*)::int AS n FROM "customer_tenants" WHERE "organization_id" = $1',
  parameters: [FIXTURE.primary], expected: 'ok|1|{"n":2}' });
const HOLDER_READ = 'SELECT 1 AS one FROM "tenant_health_snapshots" LIMIT 1';
/** The legacy writer's one required result: one row inserted, then always rolled back. */
const LEGACY_WRITER_EXPECTED = 'ok|1|null';

/**
 * THE FIXTURE READ BACK against its own constants, independently of any
 * other database: every required legacy value, row for row. `after` adds that
 * every legacy snapshot is still untagged once the 20 exist.
 */
const FIXTURE_READBACK = Object.freeze([
  Object.freeze({ name: 'organizations', expected: { n: 2, exact: 2 }, sql: `SELECT count(*)::int AS n,
    count(*) FILTER (WHERE "status"::text = 'ACTIVE' AND "created_at" = $3 AND "updated_at" = $3 AND (
      ("id" = $1 AND "name" = 'HAW-70 atomic fixture primary' AND "slug" = 'haw70-atomic-fixture-primary')
      OR ("id" = $2 AND "name" = 'HAW-70 atomic fixture secondary'
        AND "slug" = 'haw70-atomic-fixture-secondary')))::int AS exact
    FROM "organizations"`,
  parameters: [FIXTURE.primary, FIXTURE.secondary, FIXTURE.at] }),
  Object.freeze({ name: 'customer_tenants', expected: { n: 3, exact: 3 }, sql: `SELECT count(*)::int AS n,
    count(*) FILTER (WHERE "status"::text = 'ACTIVE' AND "created_at" = $10 AND "updated_at" = $10 AND (
      ("id" = $1 AND "organization_id" = $2 AND "microsoft_tenant_id"::text = $3
        AND "display_name" = 'HAW-70 atomic fixture with snapshots')
      OR ("id" = $4 AND "organization_id" = $5 AND "microsoft_tenant_id"::text = $6
        AND "display_name" = 'HAW-70 atomic fixture sibling')
      OR ("id" = $7 AND "organization_id" = $8 AND "microsoft_tenant_id"::text = $9
        AND "display_name" = 'HAW-70 atomic fixture other organization')))::int AS exact
    FROM "customer_tenants"`,
  parameters: [FIXTURE.withSnapshots, FIXTURE.primary, FIXTURE.msWithSnapshots, FIXTURE.sibling, FIXTURE.primary,
    FIXTURE.msSibling, FIXTURE.otherOrganization, FIXTURE.secondary, FIXTURE.msOther, FIXTURE.at] }),
  Object.freeze({ name: 'tenant_health_snapshots', expected: { n: 3, exact: 3 }, sql: `SELECT count(*)::int AS n,
    count(*) FILTER (WHERE "organization_id" = $1 AND "customer_tenant_id" = $2 AND "created_at" = $3 AND (
      ("id" = $4 AND "health_model_version" = $5 AND "overall_status"::text = $6 AND "payload" = $7::jsonb
        AND "evaluated_at" = $8::timestamptz)
      OR ("id" = $9 AND "health_model_version" = $10 AND "overall_status"::text = $11 AND "payload" = $12::jsonb
        AND "evaluated_at" = $13::timestamptz)
      OR ("id" = $14 AND "health_model_version" = $15 AND "overall_status"::text = $16 AND "payload" = $17::jsonb
        AND "evaluated_at" = $18::timestamptz)))::int AS exact
    FROM "tenant_health_snapshots"`,
  parameters: [FIXTURE.primary, FIXTURE.withSnapshots, FIXTURE.at, ...SNAPSHOT_ROWS.flatMap((row, index) => [
    FIXTURE.snapshots[index], row.model, row.status, row.payload, row.at])] }),
  Object.freeze({ name: 'sync_states', expected: { n: 1, exact: 1 }, sql: `SELECT count(*)::int AS n,
    count(*) FILTER (WHERE "id" = $1 AND "organization_id" = $2 AND "customer_tenant_id" = $3
      AND "resource_type"::text = 'USERS' AND "status"::text = 'IDLE' AND "consecutive_failures" = 0
      AND "created_at" = $4 AND "updated_at" = $4)::int AS exact
    FROM "sync_states"`,
  parameters: [FIXTURE.syncState, FIXTURE.primary, FIXTURE.sibling, FIXTURE.at] }),
]);
const FIXTURE_UNTAGGED_AFTER = Object.freeze({ sql: `SELECT count(*)::int AS n FROM "tenant_health_snapshots"
    WHERE num_nonnulls("source_incarnation", "source_revision", "observation_sequence") = 0`, expected: 3 });

/**
 * DERIVED FROM THE 20'S TEXT, NOT FROM ANY OBSERVATION. On this fixture the
 * only DML among the 20 is 150400's backfill (one authority per tenant:
 * revision 1, live, no pointer, sequence 0) and 120000's anchor block, whose
 * nextval is the first call on 190000's new sequence; nothing else calls it
 * before. So every side must read: anchor 1, every headroom_id_floor 1, every
 * headroom_revision_floor 1 (revision 1 plus 0 pending), sequence called.
 */
const EXPECTED_ANCHOR = Object.freeze({ lastValue: '1', isCalled: true, rows: 3, floors: 1, floor: '1',
  revisionFloors: 1, revisionFloor: '1' });
const SQL_BACKFILL = `SELECT organization_id::text AS organization, customer_tenant_id::text AS tenant,
    source_revision::text AS revision, live, current_snapshot_id IS NULL AS no_pointer,
    current_observation_sequence::text AS sequence
  FROM public.tenant_health_source_authorities ORDER BY organization_id, customer_tenant_id`;
const EXPECTED_BACKFILL = Object.freeze(SCOPES.map((scope) => Object.freeze({ organization: scope.organization,
  tenant: scope.tenant, revision: '1', live: true, no_pointer: true, sequence: '0' })));
/** Sequence properties the 20 create, from their text: 150300 (AS bigint START 1 NO CYCLE) and 190000 (bigserial). */
const SQL_SEQUENCE_PROPERTIES = `SELECT n.nspname::text || '.' || c.relname::text AS name,
    format_type(s.seqtypid, NULL) AS type,
    s.seqstart::text AS start, s.seqincrement::text AS increment, s.seqmin::text AS min, s.seqmax::text AS max,
    s.seqcache::text AS cache, s.seqcycle AS cycle,
    coalesce((SELECT tn.nspname::text || '.' || t.relname::text || '.' || a.attname::text
      FROM pg_depend d JOIN pg_class t ON t.oid = d.refobjid JOIN pg_namespace tn ON tn.oid = t.relnamespace
      JOIN pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid
      WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.refclassid = 'pg_class'::regclass
        AND d.refobjsubid > 0 AND d.deptype IN ('a', 'i')), '') AS owned_by,
    (coalesce(c.relacl, acldefault('s', c.relowner)) = acldefault('s', c.relowner)) AS owner_only_default_acl
  FROM pg_sequence s JOIN pg_class c ON c.oid = s.seqrelid JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relname IN ('tenant_health_observation_sequence',
    'tenant_health_source_invalidations_id_seq')
  ORDER BY 1`;
const EXPECTED_SEQUENCES = Object.freeze([
  Object.freeze({ name: 'public.tenant_health_observation_sequence', type: 'bigint', start: '1', increment: '1',
    min: '1', max: '9223372036854775807', cache: '1', cycle: false, owned_by: '', owner_only_default_acl: true }),
  Object.freeze({ name: 'public.tenant_health_source_invalidations_id_seq', type: 'bigint', start: '1',
    increment: '1', min: '1', max: '9223372036854775807', cache: '1', cycle: false,
    owned_by: 'public.tenant_health_source_invalidations.id', owner_only_default_acl: true }),
]);
const SQL_SEQUENCE_STATE = `SELECT
    (SELECT last_value::text || '|' || is_called::text
      FROM public.tenant_health_source_invalidations_id_seq) AS invalidations,
    (SELECT last_value::text || '|' || is_called::text
      FROM public.tenant_health_observation_sequence) AS observations`;
/** After the 20, before any probe: the anchor's one call, and the observation sequence never called. */
const EXPECTED_SEQUENCE_STATE = Object.freeze({ invalidations: '1|true', observations: '1|false' });
/** Values a 'last|called' sequence state has handed out (START 1, INCREMENT 1); a safe integer or a refusal. */
const consumedOf = (state) => {
  const [last, called] = String(state).split('|');
  requireThat(/^[0-9]{1,15}$/.test(last) && ['true', 'false'].includes(called), 'HAW70_ATOMIC_SEQUENCE_STATE_FORMAT');
  return Number(last) - (called === 'true' ? 0 : 1);
};
/**
 * The effective authority view (190000, never replaced by a later one of the
 * 20): its exact columns and types, relkind, privacy and the two relations its
 * body reads, all from 190000's text. Its deparsed body is a server-version
 * rendering that cannot be derived offline: its digest is recorded and must
 * be equal on both sides, and the body's meaning is bound by the exact
 * effective states below (nothing pending; one pending append).
 */
const SQL_VIEW_SHAPE = `SELECT
    (SELECT array_agg(a.attname::text || ' ' || format_type(a.atttypid, a.atttypmod) ORDER BY a.attnum)
      FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS columns,
    c.relkind = 'v' AS is_view,
    coalesce(c.relacl, acldefault('r', c.relowner)) = acldefault('r', c.relowner) AS owner_only_default_acl,
    (SELECT coalesce(array_agg(dep ORDER BY dep), ARRAY[]::text[]) FROM (
      SELECT DISTINCT rn.nspname::text || '.' || rc.relname::text AS dep
      FROM pg_rewrite r
      JOIN pg_depend d ON d.classid = 'pg_rewrite'::regclass AND d.objid = r.oid
        AND d.refclassid = 'pg_class'::regclass
      JOIN pg_class rc ON rc.oid = d.refobjid JOIN pg_namespace rn ON rn.oid = rc.relnamespace
      WHERE r.ev_class = c.oid AND rc.oid <> c.oid) AS deps) AS depends_on,
    md5(pg_get_viewdef(c.oid)) AS body_md5
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relname = 'tenant_health_source_authority_state'`;
const EXPECTED_VIEW_COLUMNS = Object.freeze(['organization_id uuid', 'customer_tenant_id uuid', 'incarnation uuid',
  'live boolean', 'source_revision bigint', 'current_snapshot_id uuid', 'current_observation_sequence bigint',
  'committed_source_revision bigint', 'pending_invalidations bigint', 'highest_pending_id bigint']);
const EXPECTED_VIEW_SHAPE = Object.freeze({ columns: EXPECTED_VIEW_COLUMNS, is_view: true,
  owner_only_default_acl: true,
  depends_on: Object.freeze(['public.tenant_health_source_authorities',
    'public.tenant_health_source_invalidations']) });
const SQL_EFFECTIVE_STATE = `SELECT coalesce(jsonb_agg(jsonb_build_object('organization', organization_id::text,
    'tenant', customer_tenant_id::text, 'live', live, 'revision', source_revision::text,
    'pointer', current_snapshot_id::text, 'sequence', current_observation_sequence::text,
    'committed', committed_source_revision::text, 'pending', pending_invalidations::text)
    ORDER BY organization_id, customer_tenant_id), '[]'::jsonb) AS state
  FROM public.tenant_health_source_authority_state`;
const effectiveScope = (scope, { live = true, revision = '1', pointer = null, sequence = '0', committed = '1',
  pending = '0' } = {}) => ({ organization: scope.organization, tenant: scope.tenant, live, revision, pointer,
  sequence, committed, pending });
/** The exact effective state of the three fixture scopes after the 20, before any probe: nothing pending. */
const EXPECTED_EFFECTIVE_AFTER = Object.freeze(SCOPES.map((scope) => effectiveScope(scope)));

/**
 * A TAGGED SNAPSHOT: a valid snapshot in scope (`$2`, `$3`) whose three tags
 * are copied, in the same statement, from the authority of scope (`$4`,
 * `$5`); the observation sequence is 1. The positive and the negative pointer
 * probes differ ONLY in the snapshot's tenant.
 */
const TAGGED_SNAPSHOT_INSERT = `INSERT INTO "tenant_health_snapshots"
    ("id", "organization_id", "customer_tenant_id", "health_model_version", "overall_status", "payload",
     "evaluated_at", "created_at", "source_incarnation", "source_revision", "observation_sequence")
  SELECT $1::uuid, $2::uuid, $3::uuid, 4, 'HEALTHY', '{"haw70AtomicTagged":true}'::jsonb, $6::timestamptz,
    $6::timestamptz, authority.incarnation, authority.source_revision, 1
  FROM public.tenant_health_source_authorities AS authority
  WHERE authority.organization_id = $4::uuid AND authority.customer_tenant_id = $5::uuid`;
const tagged = (id, snapshotScope, tagScope) => [TAGGED_SNAPSHOT_INSERT, [id, snapshotScope.organization,
  snapshotScope.tenant, tagScope.organization, tagScope.tenant, FIXTURE.at]];
const POINT_AUTHORITY = `UPDATE public.tenant_health_source_authorities
    SET current_snapshot_id = $1::uuid, current_observation_sequence = 1
  WHERE organization_id = $2::uuid AND customer_tenant_id = $3::uuid`;
const point = (scope, id) => [POINT_AUTHORITY, [id, scope.organization, scope.tenant]];
const SCOPE_A = SCOPES[0];
const SCOPE_B = SCOPES[1];
const SCOPE_C = SCOPES[2];
const OK = (rows, row = null) => `ok|${rows}|${row === null ? 'null' : stableJson(row)}`;
const OK_NONE = 'ok|-|null';
const REJECT = (code, constraint = '', message = '') => `reject|${code}|${constraint}|${message}`;

/**
 * BEHAVIOUR PROBES, after the comparison captures, identically in both
 * databases, each in its own transaction and rolled back. EVERY STEP HAS ITS
 * OWN REQUIRED RESULT, written here from the 20's text, never taken from the
 * reference: a success is `ok|rowCount|row`, an intentional rejection
 * `reject|SQLSTATE|constraint|message`, each exact. A probe stops at its first
 * unexpected step. `sequence` is the exact advance each probe causes on
 * 190000's invalidation id sequence (nextval is not transactional); the
 * observation sequence never moves.
 */
const BEHAVIOUR_PROBES = Object.freeze([
  Object.freeze({ name: 'legacy_snapshot_insert', sequence: 0, steps: Object.freeze([
    [LEGACY_WRITER.sql, LEGACY_WRITER.parameters, OK(1)],
    [SCOPED_SNAPSHOT_READ.sql, SCOPED_SNAPSHOT_READ.parameters, OK(1, { n: 4 })],
    ['SELECT count(*)::int AS n FROM "tenant_health_snapshots" WHERE "id" = $1 AND num_nonnulls("source_incarnation", '
      + '"source_revision", "observation_sequence") = 0', [FIXTURE.probeSnapshot], OK(1, { n: 1 })],
  ]) }),
  Object.freeze({ name: 'tagged_same_scope_pointer_accepted', sequence: 0, steps: Object.freeze([
    [...tagged(FIXTURE.taggedSameScope, SCOPE_B, SCOPE_B), OK(1)],
    [...point(SCOPE_B, FIXTURE.taggedSameScope), OK(1)],
    ['SET CONSTRAINTS ALL IMMEDIATE', [], OK_NONE],
    [`SELECT current_snapshot_id::text AS pointer, current_observation_sequence::text AS sequence,
        source_revision::text AS revision, pending_invalidations::text AS pending
      FROM public.tenant_health_source_authority_state WHERE organization_id = $1 AND customer_tenant_id = $2`,
    [SCOPE_B.organization, SCOPE_B.tenant],
    OK(1, { pointer: FIXTURE.taggedSameScope, sequence: '1', revision: '1', pending: '0' })],
  ]) }),
  Object.freeze({ name: 'tagged_wrong_scope_pointer_rejected', sequence: 0, steps: Object.freeze([
    [...tagged(FIXTURE.taggedWrongScope, SCOPE_A, SCOPE_B), OK(1)],
    [...point(SCOPE_B, FIXTURE.taggedWrongScope), OK(1)],
    ['SET CONSTRAINTS ALL IMMEDIATE', [], REJECT('sqlstate_23503',
      'tenant_health_source_authorities_exact_pointer_fkey')],
  ]) }),
  Object.freeze({ name: 'audit_truncate_refused', sequence: 0, steps: Object.freeze([
    ['TRUNCATE "directory_audit_logs"', [], REJECT('sqlstate_55000', '',
      'TENANT_HEALTH_TRUNCATE_REQUIRES_VERSIONED_DELETE')],
  ]) }),
  Object.freeze({ name: 'new_tenant_authorized', sequence: 1, steps: Object.freeze([
    [`INSERT INTO "customer_tenants"
        ("id", "organization_id", "microsoft_tenant_id", "display_name", "status", "created_at", "updated_at")
      VALUES ($1, $2, $3, 'HAW-70 atomic probe tenant', 'ACTIVE', $4, $4)`,
    [FIXTURE.probeTenant, FIXTURE.primary, FIXTURE.probeMicrosoftTenant, FIXTURE.at], OK(1)],
    [`SELECT live, source_revision::text AS revision, (current_snapshot_id IS NULL) AS no_pointer,
        pending_invalidations::text AS pending
      FROM public.tenant_health_source_authority_state WHERE organization_id = $1 AND customer_tenant_id = $2`,
    [FIXTURE.primary, FIXTURE.probeTenant], OK(1, { live: true, revision: '1', no_pointer: true, pending: '0' })],
  ]) }),
  Object.freeze({ name: 'tenant_delete_tombstoned', sequence: 1, steps: Object.freeze([
    ['DELETE FROM "customer_tenants" WHERE "id" = $1', [SCOPE_C.tenant], OK(1)],
    [`SELECT live, source_revision::text AS revision, (current_snapshot_id IS NULL) AS no_pointer
      FROM public.tenant_health_source_authorities WHERE organization_id = $1 AND customer_tenant_id = $2`,
    [SCOPE_C.organization, SCOPE_C.tenant], OK(1, { live: false, revision: '2', no_pointer: true })],
  ]) }),
  Object.freeze({ name: 'writer_invalidation_isolated_by_scope', sequence: 1, steps: Object.freeze([
    [...tagged(FIXTURE.taggedScopeA, SCOPE_A, SCOPE_A), OK(1)],
    [...tagged(FIXTURE.taggedScopeB, SCOPE_B, SCOPE_B), OK(1)],
    [...point(SCOPE_A, FIXTURE.taggedScopeA), OK(1)],
    [...point(SCOPE_B, FIXTURE.taggedScopeB), OK(1)],
    ['SET CONSTRAINTS ALL IMMEDIATE', [], OK_NONE],
    ['UPDATE "sync_states" SET "status" = \'IDLE\', "updated_at" = $2 WHERE "id" = $1',
      [FIXTURE.syncState, FIXTURE.at], OK(1)],
    [SQL_EFFECTIVE_STATE, [], OK(1, { state: [
      effectiveScope(SCOPE_A, { pointer: FIXTURE.taggedScopeA, sequence: '1' }),
      effectiveScope(SCOPE_B, { revision: '2', pending: '1' }),
      effectiveScope(SCOPE_C)] })],
    [`SELECT current_snapshot_id::text AS pointer, source_revision::text AS revision
      FROM public.tenant_health_source_authorities WHERE organization_id = $1 AND customer_tenant_id = $2`,
    [SCOPE_B.organization, SCOPE_B.tenant], OK(1, { pointer: FIXTURE.taggedScopeB, revision: '1' })],
  ]) }),
]);
/** Per-object evidence bounds. */
const COMPONENT_CAP = 6_000;
const DIFFERENCES_PER_KIND = 40;
const COMPONENTS_PER_LINE = 100;
const KEYED_DIGEST_HEX = 16;

// ---------------------------------------------------------------------------
// DEADLINES. 8cd6b435's policy for acquisition, use, exceptions and teardown,
// with an explicit cleanup reserve. EVERY deadline and every elapsed time in
// this file is read from one MONOTONIC clock (monotonicNow); no wall-clock
// step can lengthen or shorten a wait, a cap or a measured interval.
//
//   T0              the test function starts.
//   WORK_DEADLINE   T0 + WORK_BUDGET_MS. No step starts and nothing is
//                   acquired after it; no Git call or deploy window extends
//                   past it.
//   WORK_LIMIT      HARD_DEADLINE - CLEANUP_RESERVE_MS. No work wait of any
//                   kind (owned work, observation, capture, settling) extends
//                   past it, so the teardown always keeps its whole reserve.
//   HARD_DEADLINE   T0 + HARD_BUDGET_MS = WORK_DEADLINE + WORK_OVERRUN_MS +
//                   CLEANUP_RESERVE_MS. No teardown wait extends past it.
//                   What teardown cannot confirm by then is recorded as
//                   uncertain (the run is INVALID) and left to GitHub's job and
//                   service teardown; only local, instantaneous actions on this
//                   file's own resources (destroying its sockets and pipes)
//                   still happen.
//
// THE HOLD, GUARANTEED by server timers alone (PostgreSQL 16 has no
// transaction_timeout), under HOLD_ASSUMPTIONS: one extension transaction
// holds its locks for at most HOLD_BUDGET_MS of the SERVER's clock from its
// own BEGIN. The guarantee is ACCOUNTED from the operations actually sent
// (holdAudit, over the operation recorder's records), never assumed:
//   BEFORE THE FIRST CLAMP only that clamp, or a ROLLBACK, runs, under the
//   session's own bounds (idle IDLE_FLOOR_MS, statement
//   EXTENSION_STATEMENT_CAP_MS): at most PRE_CLAMP_MS, below the hold.
//   EACH CLAMP is one statement that reads the server clock itself
//   (transaction_timestamp() and clock_timestamp(): no client clock and no
//   network lag enters it), takes L = what is left minus CLAMP_MARGIN_MS
//   and, for the k operations the caller sends before the next clamp, sets
//   per slot (k + 2 slots: the k operations, the next clamp, and a ROLLBACK
//   should that clamp refuse):
//     B = floor(L / (k + 2)); statement_timeout S = min(15 s, B - IDLE_FLOOR_MS);
//     lock_timeout = min(3 s, S); idle_in_transaction_session_timeout I = B - S;
//     so (k + 2) * (S + I) <= L.
//   An idle timer restarts after every statement, so the idle bound is per
//   slot and never "what is left". A clamp that cannot give S >= 500 ms and
//   I >= 1 s refuses and sets nothing; the ROLLBACK then runs in the slot the
//   previous clamp reserved for it.
//   NO SENT OPERATION SETS A TIMEOUT. A sent SET LOCAL statement_timeout
//   would govern the NEXT statement, which is the next clamp, before that
//   clamp reads the clock: R2 sent the 20 scripts' envelope SET LOCALs
//   (lock_timeout 5 s, statement_timeout 15 s) verbatim, so each following
//   clamp ran under 15 s instead of its slot's S and could overrun its slot
//   by up to 15 s - S. R3 binds those two envelope statements to the plan
//   and never sends them, as it never sends the envelope's BEGIN and COMMIT:
//   not sending them can only tighten a real statement's bounds, since
//   every clamp sets S <= 15 s and a lock wait <= 3 s. The plan refuses any
//   other statement whose code names a timeout setting, and the audit
//   refuses any sent operation (clamps aside) whose code does.
//   THE PAUSE clamp, after the receipt, sets for the one remaining operation
//   (the COMMIT) S = COMMIT_RESERVE_MS and I = L - S: the server ends the
//   idle wait by the deadline less the COMMIT's own slot.
//   ROLLBACK and COMMIT always run in a slot an applied clamp reserved; no
//   timer can interrupt either once it runs (an ASSUMPTION, below).
//   LAG never enters the guarantee: the server clock alone decides.
// ASSUMPTIONS, recorded with the guarantee because no timer bounds them: a
// clamp, a ROLLBACK and the COMMIT take no lock wait and complete promptly;
// the server enforces its timers promptly; the session is the extension's
// own (no pooler); a clamp's own execution after its clock read stays within
// CLAMP_MARGIN_MS.
// OBSERVED, never guaranteed, and each REQUIRED: the client's interval from
// sending BEGIN to observing the end (it contains the server's hold, lag
// included, so it is an upper bound and must itself be within
// HOLD_BUDGET_MS, or the observation is inconclusive: INVALID); the
// observer's server-side lock-wait and transaction ages; each clamp's round
// trip; every client path's elapsed time (each starter, the competitor, the
// replay, and every incoming request, through the loss and the COMMIT), each
// against its own cap.
//
// OWNED WORK. Every query or starter this file starts on a session runs under
// a cap. A cap that expires POISONS the session: its socket (this file's own)
// is destroyed, the work is joined for at most JOIN_CAP_MS, the backend's
// absence is read, and the session is never used again. So does any
// CLIENT-origin failure (originOf): after it the operation recorder sends
// nothing more on that session -- no ROLLBACK, ROLLBACK TO or RELEASE. Work
// still unjoined at the teardown's own join makes the run INVALID. Every wait
// (pollUntil) is bounded by what is left of its deadline, read by read, and
// a success observed after its deadline is a miss; the teardown passes what
// is left of its own allowance into every wait it starts. ONE ABSOLUTE
// DEADLINE per observation: each of its reads (readAllBy), each /proc scan
// and pause of a group wait (awaitGroupEmpty) is rechecked against it before
// and after, and nothing that ended past it counts. ONE ADMISSION RULE per
// run (admitRun): every judge admits a starter or blocking run first, by its
// own deadline, cap, observed hold and audit, whatever its outcome.
// ---------------------------------------------------------------------------

/** The one clock for every deadline and elapsed time: monotonic, whole milliseconds. */
const monotonicNow = () => Math.floor(performance.now());

/** A step that starts just before WORK_DEADLINE: deploy guard 27, settle 10, group 5, quiet 29 (8cd6b435). */
const WORK_OVERRUN_MS = 80_000;
const WORK_BUDGET_MS = 300_000;
const DEPLOY_CAP_MS = Object.freeze({ released: 120_000, candidate: 120_000, releasedNoop: 60_000 });
const MINIMUM_DEPLOY_WINDOW_MS = 20_000;
/** A full deployment builds an index concurrently and validates constraints: never a short window. */
const MINIMUM_FULL_DEPLOY_WINDOW_MS = 60_000;
/** What a transition that only reads, creates, writes the fixture or drops must still have left. */
const MINIMUM_TRANSITION_WORK_MS = 10_000;
/** The whole lock-holding interval of one extension transaction, from the SERVER's transaction start. */
const HOLD_BUDGET_MS = 30_000;
/** Each extension statement's lock wait: stricter than the scripts' own 5 s. */
const EXTENSION_LOCK_WAIT_MS = 3_000;
/** Each extension statement's run time: the scripts' own declared statement bound. */
const EXTENSION_STATEMENT_CAP_MS = 15_000;
/** A clamp that would leave a statement less than this refuses: insufficient time is never stretched. */
const MINIMUM_STATEMENT_MS = 500;
/** Each idle gap of the extension transaction is bounded by at least, and in a work slot exactly, this. */
const IDLE_FLOOR_MS = 1_000;
/** The clamp's own execution after it reads the server clock. */
const CLAMP_MARGIN_MS = 100;
/** The COMMIT's own statement bound, reserved by the pause clamp. */
const COMMIT_RESERVE_MS = 2_000;
/** After the pause clamp the observer's checks need at least this before the COMMIT or the loss. */
const MINIMUM_PAUSE_MS = 4_000;
/** Before the first clamp: the idle gap after BEGIN, the first clamp under the session's bound, and its margin. */
const PRE_CLAMP_MS = IDLE_FLOOR_MS + EXTENSION_STATEMENT_CAP_MS + CLAMP_MARGIN_MS;
/** How far past a server timer an observed SERVER-side wait may run before the timer counts as unenforced. */
const SERVER_TIMER_SLACK_MS = 500;
/** The client's bound on one whole starter: the server ends it by HOLD_BUDGET_MS; the rest is lag. */
const STARTER_CAP_MS = HOLD_BUDGET_MS + 3_000;
/** An attempt step starts only with this much work time left: its starter, observation, settling, captures. */
const ATTEMPT_WORK_MS = HOLD_BUDGET_MS + 40_000;
/** The competing starter's bounded wait for the ownership key. */
const COMPETITOR_LOCK_WAIT_MS = 1_000;
/** The competitor's whole path: its starter, its blocking request and its ROLLBACK. */
const COMPETITOR_CAP_MS = 8_000;
/** The client-measured blocking request may exceed its server lock wait by at most this (lag); more is inconclusive. */
const COMPETITOR_LAG_MS = 1_000;
/** Before the competitor starts, the paused extension must still have at least this left on its own pause. */
const COMPETITOR_PAUSE_NEED_MS = COMPETITOR_CAP_MS + 2_000;
/** Incoming sessions' lock and statement bounds: they outlast any hold, so they end by its end, never by their own. */
const INCOMING_WAIT_MS = HOLD_BUDGET_MS + 5_000;
/** The client's bound on one incoming request: above the server's own, below the client library's. */
const INCOMING_CAP_MS = INCOMING_WAIT_MS + 3_000;
/** A request queued behind the extension must settle within this after the extension's end released it. */
const INCOMING_RELEASE_MS = 5_000;
/** How long the observer waits for one expected state before the observation is INVALID. */
const OBSERVE_CAP_MS = 5_000;
/** The observer never waits on a lock longer than this: every observer read is non-blocking or fails fast. */
const OBSERVER_LOCK_WAIT_MS = 500;
/** One observer or reference read, client cap: above the server's own 10 s statement bound. */
const READ_CAP_MS = 12_000;
/** One admin statement (CREATE or DROP DATABASE, catalog reads), client cap: above the server's own 12 s. */
const ADMIN_CAP_MS = 14_000;
const POLL_FAST_MS = 25;
/** No poll read starts with less than this left: a shorter read cap could only expire and poison its reader. */
const POLL_READ_FLOOR_MS = 500;
const CAPTURE_CAP_MS = 30_000;
/** After a session's socket is destroyed: how long its work may take to settle. */
const JOIN_CAP_MS = 5_000;
/** After an owned SIGKILL: how long the leader's exit may take. */
const KILL_GRACE_MS = 5_000;
/** After the leader's exit: how long the pipes may take to close before this file destroys its ends. */
const STREAM_DRAIN_MS = 5_000;
/** After the leader is reaped: how long the group may take to empty (read from /proc). */
const GROUP_EXIT_WAIT_MS = 5_000;
const BACKEND_EXIT_WAIT_MS = 5_000;
const POLL_INTERVAL_MS = 100;
const GIT_TIMEOUT_MS = 60_000;
const MINIMUM_GIT_WINDOW_MS = 1_000;
/** A backend notices a vanished client even while it waits on a lock (PostgreSQL 14+, Linux). */
const CONNECTION_CHECK = '-c client_connection_check_interval=1000';
/** Per client: statement_timeout (server) below query_timeout (client), so the server acts first. */
const OBSERVER_OPTIONS = Object.freeze({ connectionTimeoutMillis: 10_000, statement_timeout: 10_000,
  lock_timeout: OBSERVER_LOCK_WAIT_MS, query_timeout: 15_000, options: CONNECTION_CHECK });
/** Admin: as 8cd6b435, with the client cap above the server's. */
const ADMIN_OPTIONS = Object.freeze({ connectionTimeoutMillis: 10_000, statement_timeout: 12_000, query_timeout: 15_000 });
/** Before its first clamp the extension session is bounded by the statement cap and one idle floor. */
const EXTENSION_OPTIONS = Object.freeze({ connectionTimeoutMillis: 10_000,
  statement_timeout: EXTENSION_STATEMENT_CAP_MS, lock_timeout: EXTENSION_LOCK_WAIT_MS,
  query_timeout: EXTENSION_STATEMENT_CAP_MS + 5_000, idle_in_transaction_session_timeout: IDLE_FLOOR_MS,
  options: CONNECTION_CHECK });
const HOLDER_OPTIONS = Object.freeze({ connectionTimeoutMillis: 10_000, statement_timeout: 5_000, query_timeout: 7_000,
  idle_in_transaction_session_timeout: 60_000, options: CONNECTION_CHECK });
const INCOMING_OPTIONS = Object.freeze({ connectionTimeoutMillis: 10_000, statement_timeout: INCOMING_WAIT_MS,
  lock_timeout: INCOMING_WAIT_MS, query_timeout: INCOMING_WAIT_MS + 5_000, idle_in_transaction_session_timeout: 60_000,
  options: CONNECTION_CHECK });
const COMPETITOR_OPTIONS = Object.freeze({ connectionTimeoutMillis: 10_000, statement_timeout: 5_000,
  lock_timeout: COMPETITOR_LOCK_WAIT_MS, query_timeout: 7_000, idle_in_transaction_session_timeout: 30_000,
  options: CONNECTION_CHECK });
/** Each at least the client bound of what it waits for, so a cap never cuts a wait the server would still end. */
const TEARDOWN_CAP_MS = Object.freeze({ processes: 20_000, auxRollback: 8_000, clientClose: 5_000, pending: 10_000,
  liveWork: 10_000, poisoned: 10_000, ownedRead: 16_000, ownedDrop: 16_000, untouched: 45_000 });
/** Every session this file can open: admin, reference, observer, holder, reader, writer, reader2, competitor,
 * and four starters. */
const CLIENT_HANDLES_MAX = 12;
/**
 * The teardown's whole worst case: processes; two auxiliary rollbacks; every
 * client close (admin's included); pending and owned-work joins; poisoned
 * backends' reads; for the one owned database that can still be present its
 * re-read, drop and absence read; one final state read; untouched.
 */
const CLEANUP_RESERVE_MS = TEARDOWN_CAP_MS.processes + 2 * TEARDOWN_CAP_MS.auxRollback
  + CLIENT_HANDLES_MAX * TEARDOWN_CAP_MS.clientClose + TEARDOWN_CAP_MS.pending + TEARDOWN_CAP_MS.liveWork
  + TEARDOWN_CAP_MS.poisoned + 3 * TEARDOWN_CAP_MS.ownedRead + TEARDOWN_CAP_MS.ownedDrop + TEARDOWN_CAP_MS.untouched;
const HARD_BUDGET_MS = WORK_BUDGET_MS + WORK_OVERRUN_MS + CLEANUP_RESERVE_MS;
/** A backstop above HARD_DEADLINE only; the job's own timeout is 25 minutes, shared. */
const TEST_TIMEOUT_MS = HARD_BUDGET_MS + 50_000;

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
// SMALL HELPERS (8cd6b435). Refusals carry a fixed label only -- never a value.
// ---------------------------------------------------------------------------

class Refusal extends Error {
  constructor(label) {
    super(label);
    this.name = 'Haw70AtomicRefusal';
  }
}
const refuse = (label) => { throw new Refusal(label); };
const requireThat = (condition, label) => { if (!condition) refuse(label); };

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const gitBlobId = (bytes) => createHash('sha1')
  .update(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes])).digest('hex');
const sleep = (ms) => new Promise((done) => { setTimeout(done, ms); });
const byPath = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * WHERE A FAILURE CAME FROM, decided before its code is read. SERVER only for
 * an instance of the client library's own DatabaseError class (bound once,
 * when the library is loaded; the controls bind a stand-in constructed the
 * same way) that also has the shape pg-protocol's parser gives an
 * ErrorResponse: name 'error', a numeric length, a server severity, a
 * five-character SQLSTATE, and no Node system-error field. Everything else is
 * CLIENT: a Node system error (EPIPE is five capitals, and never a SQLSTATE),
 * the library's own timeout or connection error, a look-alike object, or
 * anything uncoded. A client-origin failure says nothing about the server's
 * state: the session is never used again.
 */
const SERVER_SEVERITIES = Object.freeze(['ERROR', 'FATAL', 'PANIC']);
const SERVER_ERROR = { class: null };
function originOf(error, errorClass = SERVER_ERROR.class) {
  try {
    return typeof errorClass === 'function' && error instanceof errorClass && error.name === 'error'
      && typeof error.length === 'number' && SERVER_SEVERITIES.includes(error.severity)
      && typeof error.code === 'string' && /^[0-9A-Z]{5}$/.test(error.code)
      && !('syscall' in error) && !('errno' in error) ? 'server' : 'client';
  } catch {
    return 'client';
  }
}
/** A code for evidence, never a message: a SQLSTATE only with server origin; else a Node system code; else uncoded. */
function codeOf(error, errorClass = SERVER_ERROR.class) {
  if (originOf(error, errorClass) === 'server') return `sqlstate_${error.code}`;
  const code = error !== null && typeof error === 'object' ? error.code : undefined;
  if (typeof code === 'string' && /^E[A-Z0-9_]{2,30}$/.test(code)) return `node_${code}`;
  return 'uncoded';
}
/** The file's one code for any failure, against the bound library class. */
function errorCode(error) {
  return codeOf(error);
}
/** Bind the installed library's DatabaseError once; nothing is server-origin before this. */
function bindServerErrorClass(errorClass) {
  requireThat(SERVER_ERROR.class === null && typeof errorClass === 'function', 'HAW70_ATOMIC_MODULES_ERROR_CLASS');
  SERVER_ERROR.class = errorClass;
}

/** A stand-in for pg-protocol's DatabaseError, with its constructor's signature: (message, length, name). */
class SyntheticDatabaseError extends Error {
  constructor(message, length, name) {
    super(message);
    this.length = length;
    this.name = name;
  }
}
/** An ErrorResponse exactly as pg-protocol's parser builds one: constructed, then severity and code set. */
const serverErrorOf = (errorClass, code) => {
  const error = new errorClass(`synthetic ${code}`, -1, 'error');
  error.severity = 'ERROR';
  error.code = code;
  return error;
};
/** A Node system error as the net module raises it. */
const systemErrorOf = (code, errno, syscall) => Object.assign(new Error(`${syscall} ${code}`),
  { code, errno, syscall });
/** The client library's own query timeout (pg 8.22.0 client.js): an uncoded Error. */
const clientTimeoutError = () => new Error('Query read timeout');
/**
 * THE ORIGIN CONTROLS, run once on the stand-in before any module is loaded
 * and again on the installed class before any database step: each failure
 * must get exactly its origin and its code.
 */
const ORIGIN_CONTROLS = Object.freeze([
  ['server_sqlstate', (errorClass) => serverErrorOf(errorClass, '22023'), 'server', 'sqlstate_22023'],
  ['epipe_is_not_a_sqlstate', () => systemErrorOf('EPIPE', -32, 'write'), 'client', 'node_EPIPE'],
  ['econnreset', () => systemErrorOf('ECONNRESET', -54, 'read'), 'client', 'node_ECONNRESET'],
  ['library_timeout', () => clientTimeoutError(), 'client', 'uncoded'],
  ['server_shape_without_the_class', () => Object.assign(new Error('look-alike'), { name: 'error', length: -1,
    severity: 'ERROR', code: '22023' }), 'client', 'uncoded'],
  ['class_with_system_fields', (errorClass) => Object.assign(serverErrorOf(errorClass, '57P01'),
    { errno: -32, syscall: 'write' }), 'client', 'uncoded'],
  ['class_as_a_notice', (errorClass) => Object.assign(serverErrorOf(errorClass, '22023'), { name: 'notice' }),
    'client', 'uncoded'],
  ['class_without_severity', (errorClass) => Object.assign(serverErrorOf(errorClass, '22023'),
    { severity: undefined }), 'client', 'uncoded'],
].map((entry) => Object.freeze(entry)));
function runOriginControls(errorClass) {
  return ORIGIN_CONTROLS.map(([name, build, origin, code]) => {
    let held = false;
    try {
      const error = build(errorClass);
      held = originOf(error, errorClass) === origin && codeOf(error, errorClass) === code;
    } catch {
      held = false;
    }
    return { name, expected: `${origin}|${code}`, held };
  });
}

/**
 * Work that outlived a cap: kept until it settles, so the teardown can join
 * it (joinLiveWork) and a run can never end with work of its own still live.
 */
const LIVE_WORK = new Set();

/**
 * Run `start()` for at most `ms`. Settles with `{ ok, value }`,
 * `{ ok: false, error }`, `{ ok: false, timedOut: true, live }` or, when no
 * time is left, `{ ok: false, skipped: true }` without starting anything.
 * Never rejects and never waits past `ms`. A timed-out `start()` is NOT
 * stopped here: it is registered in LIVE_WORK under `label` and handed back
 * as `live`, so its caller stops it (a session's caller poisons the session)
 * and joins it; the teardown joins whatever is left.
 */
async function within(start, ms, label = 'unlabelled') {
  if (!(ms > 0)) return { ok: false, skipped: true };
  let timer = null;
  const timeout = new Promise((done) => { timer = setTimeout(() => done({ ok: false, timedOut: true }), ms); });
  const work = Promise.resolve().then(start).then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }));
  const result = await Promise.race([work, timeout]);
  clearTimeout(timer);
  if (result.timedOut === true) {
    const entry = { label, settled: false };
    LIVE_WORK.add(entry);
    work.then(() => { entry.settled = true; LIVE_WORK.delete(entry); });
    return { ok: false, timedOut: true, live: work };
  }
  return result;
}
/** Wait at most `ms` for an already started promise that never rejects; never registers anything. */
async function joinFor(promise, ms) {
  if (!(ms > 0)) return false;
  let timer = null;
  const timeout = new Promise((done) => { timer = setTimeout(() => done(false), ms); });
  const joined = await Promise.race([promise.then(() => true), timeout]);
  clearTimeout(timer);
  return joined;
}
/** The teardown's join of every live work item; what is still live after `ms` is counted, never forgotten. */
async function joinLiveWork(ms) {
  const before = LIVE_WORK.size;
  const labels = [...LIVE_WORK].map((entry) => entry.label);
  const end = monotonicNow() + Math.max(0, ms);
  while (LIVE_WORK.size > 0 && monotonicNow() < end) await sleep(Math.min(POLL_FAST_MS, end - monotonicNow()));
  return { liveAtStart: before, labels, unsettled: LIVE_WORK.size };
}
const outcomeLabel = (result) => (result.ok ? 'ok' : result.skipped ? 'skipped_deadline' : result.refused
  ? 'refused_poisoned_session' : result.timedOut ? 'timeout' : `failed_${errorCode(result.error)}`);

/** A client-origin failure (originOf): the session's protocol state is unknown, so it is never used again. */
const clientSideFailure = (code) => code === 'uncoded' || code.startsWith('node_');
/**
 * POISON one of this file's own sessions: mark it, destroy this file's own
 * socket (nothing is sent; the server sees the connection end; pg rejects
 * every queued query of the session) and close the handle. Never another
 * session. Idempotent; the first reason is kept.
 */
function poisonHandle(handle, reason) {
  if (handle === null || handle === undefined) return false;
  if (!handle.poisoned) handle.poisoned = reason;
  if (handle.socket !== null && !handle.socket.destroyed) handle.socket.destroy();
  if (!handle.closed) {
    handle.closed = true;
    handle.closeResult = 'poisoned_socket_destroyed';
  }
  return true;
}

/**
 * POLL BY A MONOTONIC DEADLINE, the one wait every observation uses. A read
 * starts only while at least `floor` (and more than nothing) is left, and is
 * handed what is left, so its own cap never reaches past the deadline and is
 * never so short that it could only expire (an expired cap poisons the
 * reader's session); a value that holds counts only if its read ENDED by the
 * deadline: a late success is a miss (`late`). Never sleeps past the
 * deadline. A miss carries its last value and read count. A read is handed
 * the deadline too, so a read made of several reads (readAllBy) bounds each
 * by it.
 */
async function pollUntil({ read, holds, deadline, now = monotonicNow, pause = sleep, interval = POLL_FAST_MS,
  floor = 0 }) {
  const startedAt = now();
  let value = null;
  let reads = 0;
  let late = false;
  for (;;) {
    const left = deadline - now();
    if (!(left > 0 && left >= floor)) break;
    value = await read(left, deadline);
    reads += 1;
    const endedAt = now();
    let held = false;
    try { held = holds(value) === true; } catch { held = false; }
    if (held) {
      if (endedAt <= deadline) return { ok: true, late: false, reads, waitedMs: endedAt - startedAt, value };
      late = true;
      break;
    }
    const rest = deadline - now();
    if (!(rest > 0)) break;
    await pause(Math.min(interval, rest));
  }
  return { ok: false, late, reads, waitedMs: now() - startedAt, value };
}
/**
 * SEVERAL READS AS ONE OBSERVATION, by the observation's own absolute
 * deadline: each read starts only while at least `floor` (and more than
 * nothing) is left, is handed what is left WHEN IT STARTS -- never an earlier
 * read's allowance -- and counts only if it ended by the deadline. One read
 * not started, or ended late, makes the whole incomplete; nothing is inferred
 * from the reads that did complete. A read's own failure is not caught here.
 */
async function readAllBy({ reads, deadline, now = monotonicNow, floor = 0 }) {
  const values = {};
  for (const [name, read] of reads) {
    const left = deadline - now();
    if (!(left > 0 && left >= floor)) return { complete: false, missing: name, why: 'no_time', values };
    const value = await read(left);
    if (now() > deadline) return { complete: false, missing: name, why: 'late', values };
    values[name] = value;
  }
  return { complete: true, missing: null, why: null, values };
}
/** A fake monotonic clock for the controls: reads and pauses advance it by declared amounts only. */
const fakeClock = () => {
  const clock = { t: 0 };
  clock.now = () => clock.t;
  clock.pause = async (ms) => { clock.t += ms; };
  return clock;
};

/** Git is used only before WORK_DEADLINE, each call bounded by what is left of it. */
const GIT_CLOCK = { workDeadline: 0 };
function gitTimeout() {
  const ms = Math.min(GIT_TIMEOUT_MS, GIT_CLOCK.workDeadline - monotonicNow());
  requireThat(ms >= MINIMUM_GIT_WINDOW_MS, 'HAW70_ATOMIC_BUDGET_GIT');
  return ms;
}
function git(args, { encoding = 'utf8' } = {}) {
  const result = spawnSync('/usr/bin/git', ['-C', REPO_ROOT, ...args],
    { encoding, timeout: gitTimeout(), maxBuffer: 16 * 1024 * 1024 });
  if (result.error || result.status !== 0) refuse(`HAW70_ATOMIC_GIT_${String(args[0]).toUpperCase()}`);
  return result.stdout;
}
/** The reused staging module's Git reader, under the same bound. It may run /usr/bin/git and nothing else. */
function boundedGitSpawnSync(command, args, options) {
  requireThat(command === '/usr/bin/git', 'HAW70_ATOMIC_STAGE_SPAWN');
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
// 1. CONTEXT (8cd6b435). The registered disposable GitHub service, the fresh
// profile of a dispatched run, and nothing else.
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
  requireThat(process.platform === 'linux', 'HAW70_ATOMIC_CONTEXT_PLATFORM');
  requireThat(/^v22\./.test(process.version), 'HAW70_ATOMIC_CONTEXT_NODE');
  for (const key of Object.keys(env)) {
    if (FORBIDDEN_PREFIX.test(key) || FORBIDDEN_EXACT.test(key)
      || (/DATABASE_URL$/i.test(key) && key !== 'DATABASE_URL')) {
      requireThat(env[key] === undefined, 'HAW70_ATOMIC_CONTEXT_FORBIDDEN_VARIABLE');
    }
  }
  const hawkviewKeys = Object.keys(env).filter((key) => /^HAWKVIEW_/i.test(key)).sort(byPath);
  requireThat(hawkviewKeys.join(',') === JOB_HAWKVIEW_KEYS.join(','), 'HAW70_ATOMIC_CONTEXT_STEP');
  for (const key of JOB_HAWKVIEW_KEYS) requireThat(env[key] === '1', 'HAW70_ATOMIC_CONTEXT_STEP');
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
  for (const [key, value] of Object.entries(required)) requireThat(env[key] === value, 'HAW70_ATOMIC_CONTEXT_RUNNER');
  requireThat(typeof env.GITHUB_SHA === 'string' && /^[0-9a-f]{40}$/.test(env.GITHUB_SHA), 'HAW70_ATOMIC_CONTEXT_SHA');
  requireThat(env.GITHUB_WORKFLOW_SHA === env.GITHUB_SHA, 'HAW70_ATOMIC_CONTEXT_SHA');
  requireThat(env.GITHUB_SHA !== CANDIDATE_COMMIT && env.GITHUB_SHA !== RELEASED_COMMIT, 'HAW70_ATOMIC_CONTEXT_SHA');
  requireThat(typeof env.GITHUB_RUN_ID === 'string' && /^[0-9]{6,20}$/.test(env.GITHUB_RUN_ID), 'HAW70_ATOMIC_CONTEXT_RUN');
  requireThat(typeof env.GITHUB_RUN_ATTEMPT === 'string' && /^[1-9][0-9]{0,3}$/.test(env.GITHUB_RUN_ATTEMPT),
    'HAW70_ATOMIC_CONTEXT_RUN');
  requireThat(typeof env.GITHUB_REF === 'string' && /^refs\/heads\/[A-Za-z0-9._\/-]+$/.test(env.GITHUB_REF),
    'HAW70_ATOMIC_CONTEXT_REF');
  requireThat(env.GITHUB_REF !== 'refs/heads/main', 'HAW70_ATOMIC_CONTEXT_REF');
  requireThat(env.GITHUB_WORKFLOW_REF === `${REPOSITORY}/.github/workflows/quality-gates.yml@${env.GITHUB_REF}`,
    'HAW70_ATOMIC_CONTEXT_REF');
  requireThat(env.DATABASE_URL === REGISTERED_CONNECTION, 'HAW70_ATOMIC_CONTEXT_TARGET');
  requireThat(REGISTERED_CONNECTION.endsWith(`/${REGISTERED_DATABASE}`), 'HAW70_ATOMIC_CONTEXT_TARGET');

  // The standalone step's environment does not carry the dispatch input, so it
  // is read from the event payload the runner wrote. It must be explicit.
  requireThat(typeof env.GITHUB_EVENT_PATH === 'string' && isAbsolute(env.GITHUB_EVENT_PATH),
    'HAW70_ATOMIC_CONTEXT_EVENT');
  const stat = lstatOrNull(env.GITHUB_EVENT_PATH);
  requireThat(stat !== null && stat.isFile() && stat.size > 0 && stat.size < 1024 * 1024, 'HAW70_ATOMIC_CONTEXT_EVENT');
  let event = null;
  try { event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')); } catch { event = null; }
  requireThat(Boolean(event) && typeof event === 'object', 'HAW70_ATOMIC_CONTEXT_EVENT');
  requireThat(Boolean(event.inputs) && typeof event.inputs === 'object'
    && event.inputs.migration_profile === 'fresh', 'HAW70_ATOMIC_CONTEXT_PROFILE');
  requireThat(event.ref === env.GITHUB_REF, 'HAW70_ATOMIC_CONTEXT_EVENT');
  requireThat(event.repository?.full_name === REPOSITORY, 'HAW70_ATOMIC_CONTEXT_EVENT');

  // This file runs from the checked-out workspace, in the step's directory.
  requireThat(typeof env.GITHUB_WORKSPACE === 'string'
    && samePath(env.GITHUB_WORKSPACE, REPO_ROOT), 'HAW70_ATOMIC_CONTEXT_WORKSPACE');
  requireThat(samePath(process.cwd(), BACKEND_ROOT), 'HAW70_ATOMIC_CONTEXT_WORKSPACE');
  // Group membership is read from /proc; without it no deploy may start.
  requireThat(lstatOrNull('/proc/self/stat') !== null, 'HAW70_ATOMIC_CONTEXT_PROC');
  return Object.freeze({ head: env.GITHUB_SHA, runId: env.GITHUB_RUN_ID, runAttempt: env.GITHUB_RUN_ATTEMPT });
}

// ---------------------------------------------------------------------------
// 2. SOURCE. The never-merge child, both commits, the exact name-set
// difference, the frozen gates and the toolchain, from Git.
// ---------------------------------------------------------------------------

function requireSource(context) {
  requireThat(samePath(gitLine(['rev-parse', '--show-toplevel']), REPO_ROOT), 'HAW70_ATOMIC_SOURCE_REPOSITORY');
  requireThat(gitLine(['rev-parse', '--is-shallow-repository']) === 'false', 'HAW70_ATOMIC_SOURCE_SHALLOW');
  requireThat(gitLine(['for-each-ref', '--format=%(refname)', 'refs/replace/']) === '', 'HAW70_ATOMIC_SOURCE_REPLACE');

  // The child: HEAD is the dispatched commit, its only parent is the frozen
  // candidate, and its only change is the addition of this file.
  const head = gitLine(['rev-parse', '--verify', 'HEAD^{commit}']);
  requireThat(head === context.head, 'HAW70_ATOMIC_SOURCE_HEAD');
  requireThat(gitLine(['rev-list', '--parents', '-n', '1', head]) === `${head} ${CANDIDATE_COMMIT}`,
    'HAW70_ATOMIC_SOURCE_PARENT');
  requireThat(gitLine(['rev-parse', '--verify', `${CANDIDATE_COMMIT}^{tree}`]) === CANDIDATE_TREE,
    'HAW70_ATOMIC_SOURCE_CANDIDATE_TREE');
  requireThat(gitLine(['rev-parse', '--verify', `${RELEASED_COMMIT}^{tree}`]) === RELEASED_TREE,
    'HAW70_ATOMIC_SOURCE_RELEASED_TREE');
  const ancestry = spawnSync('/usr/bin/git', ['-C', REPO_ROOT, 'merge-base', '--is-ancestor', RELEASED_COMMIT,
    CANDIDATE_COMMIT], { timeout: gitTimeout() });
  requireThat(!ancestry.error && ancestry.status === 0, 'HAW70_ATOMIC_SOURCE_ANCESTRY');
  const changed = git(['diff-tree', '-r', '-z', '--no-renames', '--name-status', CANDIDATE_COMMIT, head])
    .split('\0').filter(Boolean);
  requireThat(changed.length === 2 && changed[0] === 'A' && changed[1] === THIS_PATH, 'HAW70_ATOMIC_SOURCE_DIFF');
  requireThat(relative(REPO_ROOT, THIS_FILE).split(sep).join('/') === THIS_PATH, 'HAW70_ATOMIC_SOURCE_SELF');
  requireThat(gitBlobId(readFileSync(THIS_FILE)) === blobAt(head, THIS_PATH), 'HAW70_ATOMIC_SOURCE_SELF');

  // Pinned inputs at both commits, and the reused modules' running bytes.
  for (const [commit, blobs] of Object.entries(PINNED_BLOBS)) {
    for (const [path, id] of Object.entries(blobs)) requireThat(blobAt(commit, path) === id, 'HAW70_ATOMIC_SOURCE_PIN');
  }
  for (const path of REUSED_MODULES) {
    const id = PINNED_BLOBS[CANDIDATE_COMMIT][path];
    requireThat(blobAt(head, path) === id, 'HAW70_ATOMIC_SOURCE_MODULE');
    requireThat(gitBlobId(readFileSync(join(REPO_ROOT, path))) === id, 'HAW70_ATOMIC_SOURCE_MODULE');
  }

  // The released start's own migration step, read from the released blobs.
  const releasedDockerfile = blobBytes(PINNED_BLOBS[RELEASED_COMMIT]['backend/Dockerfile']).toString('utf8');
  requireThat(releasedDockerfile.split('\n').filter((line) => line.startsWith('CMD ')).join('\n')
    === RELEASED_START_COMMAND, 'HAW70_ATOMIC_SOURCE_RELEASED_START');
  const releasedPackage = JSON.parse(blobBytes(PINNED_BLOBS[RELEASED_COMMIT]['backend/package.json']).toString('utf8'));
  requireThat(releasedPackage.scripts?.['db:migrate:deploy'] === 'prisma migrate deploy',
    'HAW70_ATOMIC_SOURCE_RELEASED_START');

  // THE EXACT NAME-SET DIFFERENCE. The 81 released migrations, all carried
  // unchanged by the candidate; no released-only name; exactly the 20
  // candidate-only directories, each a single migration.sql with its pinned
  // blob, at its pinned position in the sorted 101, with exactly the three
  // pinned released names interleaved between the first and the last.
  const released = lsTree(RELEASED_COMMIT, [MIGRATIONS_PREFIX]);
  const candidate = lsTree(CANDIDATE_COMMIT, [MIGRATIONS_PREFIX]);
  const releasedNames = migrationNames(released);
  const candidateNames = migrationNames(candidate);
  requireThat(new Set(releasedNames).size === RELEASED_MIGRATIONS.count
    && releasedNames.length === RELEASED_MIGRATIONS.count, 'HAW70_ATOMIC_SOURCE_RELEASED_MIGRATIONS');
  requireThat(new Set(candidateNames).size === CANDIDATE_MIGRATIONS.count
    && candidateNames.length === CANDIDATE_MIGRATIONS.count, 'HAW70_ATOMIC_SOURCE_CANDIDATE_MIGRATIONS');
  const candidateById = new Map(candidate.map((entry) => [entry.path, entry.id]));
  for (const entry of released) {
    requireThat(candidateById.get(entry.path) === entry.id, 'HAW70_ATOMIC_SOURCE_CARRIED');
  }
  requireThat(releasedNames.every((name) => candidateNames.includes(name)), 'HAW70_ATOMIC_SOURCE_RELEASED_ONLY');
  const candidateOnly = candidateNames.filter((name) => !releasedNames.includes(name));
  requireThat(candidateOnly.join(',') === CANDIDATE_ONLY.join(','), 'HAW70_ATOMIC_SOURCE_CANDIDATE_ONLY');
  requireThat([...CANDIDATE_ONLY].sort(byPath).join(',') === CANDIDATE_ONLY.join(','), 'HAW70_ATOMIC_SOURCE_ORDER');
  for (const pin of MIGRATION_PINS) {
    const files = candidate.filter((entry) => entry.path.startsWith(`${MIGRATIONS_PREFIX}${pin.name}/`));
    requireThat(files.length === 1 && files[0].path === `${MIGRATIONS_PREFIX}${pin.name}/migration.sql`
      && files[0].type === 'blob' && files[0].mode === '100644' && files[0].id === pin.blob,
    'HAW70_ATOMIC_SOURCE_MIGRATION_BLOB');
    requireThat(candidateNames.indexOf(pin.name) + 1 === pin.position, 'HAW70_ATOMIC_SOURCE_POSITION');
  }
  const first = candidateNames.indexOf(CANDIDATE_ONLY[0]);
  const last = candidateNames.indexOf(CANDIDATE_ONLY[CANDIDATE_ONLY.length - 1]);
  requireThat(candidateNames.slice(first, last + 1).filter((name) => releasedNames.includes(name)).join(',')
    === INTERLEAVED_RELEASED.join(','), 'HAW70_ATOMIC_SOURCE_INTERLEAVED');

  // The installed toolchain the job's `npm ci` produced from the pinned lock.
  requireThat(readVersion(join(BACKEND_MODULES, 'prisma', 'package.json')) === PRISMA_VERSION,
    'HAW70_ATOMIC_SOURCE_PRISMA');
  requireThat(readVersion(join(BACKEND_MODULES, '@prisma', 'engines', 'package.json')) === PRISMA_VERSION,
    'HAW70_ATOMIC_SOURCE_PRISMA');
  requireThat(readVersion(join(BACKEND_MODULES, '@prisma', 'engines-version', 'package.json'))
    === PRISMA_ENGINES_VERSION, 'HAW70_ATOMIC_SOURCE_PRISMA');
  requireThat(sha256(readFileSync(CLI_ENTRY)) === PRISMA_INDEX_SHA256, 'HAW70_ATOMIC_SOURCE_PRISMA');
  requireThat(sha256(readFileSync(join(BACKEND_MODULES, 'prisma', 'build', 'cli.js'))) === PRISMA_CLI_SHA256,
    'HAW70_ATOMIC_SOURCE_PRISMA');
  requireThat(readVersion(join(BACKEND_MODULES, 'pg', 'package.json')) === PG_VERSION, 'HAW70_ATOMIC_SOURCE_PG');
  // The platform engine is downloaded at install, so it is recorded, not pinned.
  const engines = readdirSync(join(BACKEND_MODULES, '@prisma', 'engines'))
    .filter((name) => /^schema-engine-[A-Za-z0-9._-]+$/.test(name)).sort(byPath)
    .map((name) => ({ file: name, sha256: sha256(readFileSync(join(BACKEND_MODULES, '@prisma', 'engines', name))) }));
  requireThat(engines.length >= 1, 'HAW70_ATOMIC_SOURCE_ENGINE');

  // The frozen gates stay present and unchanged: the same blobs at c65467f
  // and at the child, every cited line range by digest.
  const frozenText = {};
  for (const [key, entry] of Object.entries(FROZEN_SOURCES)) {
    const id = blobAt(CANDIDATE_COMMIT, entry.path);
    requireThat(id === entry.blob && blobAt(head, entry.path) === id, 'HAW70_ATOMIC_SOURCE_FROZEN');
    frozenText[key] = blobBytes(id).toString('utf8').split('\n');
  }
  for (const range of FROZEN_LINES) {
    const text = frozenText[range.source].slice(range.from - 1, range.to).join('\n');
    requireThat(sha256(Buffer.from(text, 'utf8')) === range.sha256, 'HAW70_ATOMIC_SOURCE_FROZEN_LINES');
  }

  return Object.freeze({ head, releasedNames, candidateNames, engines });
}

// ---------------------------------------------------------------------------
// 2b. THE PLAN. Pure: the staged script bytes in, the bound statements out.
// ---------------------------------------------------------------------------

const DOLLAR_TAG = /\$([A-Za-z_][A-Za-z_0-9]*)?\$/y;
const WORD_CHAR = /[A-Za-z0-9_]/;

/**
 * Top-level statements of one ASCII script: comments (-- lines and nested block comments),
 * '' strings, E'' strings with backslash escapes, "" identifiers and $tag$
 * bodies are skipped; a ';' outside parentheses ends a statement, which keeps
 * its leading comments. The same rules as the static scan that produced each
 * pin's boundary digest, so equal digests mean equal statements. Comment
 * spans are returned so code text can be read without them. An unterminated
 * quote or body refuses.
 */
function scanSql(sql) {
  const statements = [];
  const comments = [];
  const n = sql.length;
  const afterWord = (k) => k > 0 && WORD_CHAR.test(sql[k - 1]);
  let i = 0;
  let start = 0;
  let depth = 0;
  while (i < n) {
    const c = sql[i];
    if (sql.startsWith('--', i)) {
      const j = sql.indexOf('\n', i);
      comments.push([i, j < 0 ? n : j]);
      i = j < 0 ? n : j + 1;
      continue;
    }
    if (sql.startsWith('/*', i)) {
      const from = i;
      let nested = 1;
      i += 2;
      while (i < n && nested > 0) {
        if (sql.startsWith('/*', i)) { nested += 1; i += 2; } else if (sql.startsWith('*/', i)) { nested -= 1; i += 2; }
        else i += 1;
      }
      comments.push([from, i]);
      continue;
    }
    if ((c === 'e' || c === 'E') && sql[i + 1] === "'" && !afterWord(i)) {
      i += 2;
      let closed = false;
      while (i < n) {
        if (sql[i] === '\\') { i += 2; continue; }
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") { i += 2; continue; }
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      requireThat(closed, 'HAW70_ATOMIC_PLAN_UNTERMINATED');
      continue;
    }
    if (c === "'") {
      i += 1;
      let closed = false;
      while (i < n) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") { i += 2; continue; }
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      requireThat(closed, 'HAW70_ATOMIC_PLAN_UNTERMINATED');
      continue;
    }
    if (c === '"') {
      const j = sql.indexOf('"', i + 1);
      requireThat(j > i, 'HAW70_ATOMIC_PLAN_UNTERMINATED');
      i = j + 1;
      continue;
    }
    if (c === '$' && !afterWord(i)) {
      DOLLAR_TAG.lastIndex = i;
      const match = DOLLAR_TAG.exec(sql);
      if (match !== null) {
        const tag = match[0];
        const j = sql.indexOf(tag, i + tag.length);
        requireThat(j >= 0, 'HAW70_ATOMIC_PLAN_UNTERMINATED');
        i = j + tag.length;
        continue;
      }
    }
    if (c === '(') depth += 1;
    else if (c === ')') depth -= 1;
    else if (c === ';' && depth === 0) {
      statements.push({ start, end: i + 1 });
      start = i + 1;
    }
    i += 1;
  }
  return { statements, restStart: start, comments };
}

/** The script with every comment character blanked (newlines kept): code and string bodies only. */
function codeText(sql, comments) {
  const chars = [...sql];
  for (const [from, to] of comments) for (let k = from; k < to; k += 1) if (chars[k] !== '\n') chars[k] = ' ';
  return chars.join('');
}

/**
 * A statement whose CODE (comments blanked) names a timeout setting. Sent,
 * it would govern the statement after it -- the next clamp -- before that
 * clamp reads the clock, so no such statement is ever sent (see DEADLINES).
 */
const TIMEOUT_SETTING = new RegExp(`\\b(${['statement_timeout', 'lock_timeout',
  'idle_in_transaction_session_timeout', 'idle_session_timeout', 'transaction_timeout'].join('|')})\\b`, 'i');
const setsTimeout = (sql) => TIMEOUT_SETTING.test(codeText(sql, scanSql(sql).comments));

/**
 * THE PLAN: for each of the 20, its statements in order, each with its role:
 * `envelope_begin`, `envelope_setting` (the script's own two SET LOCAL
 * timeouts) and `envelope_commit` (each bound to its exact text, never sent:
 * the one outer transaction and its clamps replace the envelope),
 * `deviated` (the one bound deviation) or `verbatim`. Refuses on any byte,
 * boundary, envelope, hazard-count or deviation mismatch, and on any sent
 * statement whose code names a timeout setting. `sourceDigest` binds every
 * migration's identity and order and every extension constant.
 */
function buildPlan(scripts) {
  let sent = 0;
  const migrations = MIGRATION_PINS.map((pin, index) => {
    const bytes = scripts.get(pin.name);
    requireThat(Buffer.isBuffer(bytes) && bytes.length === pin.bytes && sha256(bytes) === pin.sha256
      && gitBlobId(bytes) === pin.blob, 'HAW70_ATOMIC_PLAN_BYTES');
    requireThat(bytes.every((byte) => byte < 0x80), 'HAW70_ATOMIC_PLAN_ASCII');
    const text = bytes.toString('latin1');
    const scanned = scanSql(text);
    const code = codeText(text, scanned.comments);
    requireThat(code.slice(scanned.restStart).trim() === '', 'HAW70_ATOMIC_PLAN_TRAILING');
    requireThat(scanned.statements.length === pin.statements
      && sha256(scanned.statements.map((statement) => statement.end).join(',')) === pin.boundaries,
    'HAW70_ATOMIC_PLAN_BOUNDARIES');
    const expected = HAZARD_COUNTS[pin.name] ?? {};
    for (const [key, pattern] of Object.entries(HAZARD_PATTERNS)) {
      requireThat((code.match(pattern) ?? []).length === (expected[key] ?? 0), 'HAW70_ATOMIC_PLAN_HAZARD');
    }
    const last = scanned.statements.length - 1;
    const statements = scanned.statements.map(({ start, end }, j) => {
      const sql = text.slice(start, end);
      const bare = code.slice(start, end).trim().replace(/\s+/g, ' ');
      let role = 'verbatim';
      let deviated = null;
      if (pin.envelope === 'BEGIN_COMMIT' && j === 0) {
        requireThat(bare === ENVELOPE_TEXT.begin, 'HAW70_ATOMIC_PLAN_ENVELOPE');
        role = 'envelope_begin';
      } else if (pin.envelope === 'BEGIN_COMMIT' && j === last) {
        requireThat(bare === ENVELOPE_TEXT.commit, 'HAW70_ATOMIC_PLAN_ENVELOPE');
        role = 'envelope_commit';
      } else if (pin.envelope === 'BEGIN_COMMIT' && (j === 1 || j === 2)) {
        requireThat(bare === (j === 1 ? ENVELOPE_TEXT.lock : ENVELOPE_TEXT.statement), 'HAW70_ATOMIC_PLAN_ENVELOPE');
        role = 'envelope_setting';
      } else {
        requireThat(pin.envelope === 'BEGIN_COMMIT' || pin.envelope === 'NONE', 'HAW70_ATOMIC_PLAN_ENVELOPE');
        requireThat(!TRANSACTION_CONTROL.test(bare) && !/^SET\s+LOCAL\b/i.test(bare), 'HAW70_ATOMIC_PLAN_CONTROL');
      }
      if (pin.name === DEVIATION.name && j === DEVIATION.statement) {
        const at = DEVIATION.offset - start;
        requireThat(text.indexOf(DEVIATION.token) === DEVIATION.offset && text.split(DEVIATION.token).length === 2
          && sql.slice(at, at + DEVIATION.token.length) === DEVIATION.token, 'HAW70_ATOMIC_PLAN_DEVIATION');
        deviated = `${sql.slice(0, at)}${sql.slice(at + DEVIATION.token.length)}`;
        requireThat(sha256(Buffer.from(deviated, 'latin1')) === DEVIATION.deviatedSha256
          && !/CONCURRENTLY/i.test(deviated), 'HAW70_ATOMIC_PLAN_DEVIATION');
        role = 'deviated';
      }
      if (!role.startsWith('envelope_')) {
        requireThat(!TIMEOUT_SETTING.test(code.slice(start, end)), 'HAW70_ATOMIC_PLAN_TIMEOUT_SETTING');
        sent += 1;
      }
      return Object.freeze({ index: j, start, end, role, sql, deviated });
    });
    requireThat(pin.name !== DEVIATION.name || statements[DEVIATION.statement].role === 'deviated',
      'HAW70_ATOMIC_PLAN_DEVIATION');
    return Object.freeze({ index, name: pin.name, position: pin.position, sha256: pin.sha256,
      envelope: pin.envelope, statements: Object.freeze(statements) });
  });
  const extensionDigest = sha256(canonical({ ddl: RECEIPT_DDL, sql: EXT_SQL, deviation: DEVIATION,
    rawCommit: RAW_COMMIT.toString('hex'), owner: EXTENSION_OWNER_KEY, lockWaitMs: EXTENSION_LOCK_WAIT_MS,
    statementCapMs: EXTENSION_STATEMENT_CAP_MS, holdMs: HOLD_BUDGET_MS, minimumStatementMs: MINIMUM_STATEMENT_MS }));
  const sourceDigest = sha256(canonical({ version: RECEIPT_VERSION, extension: extensionDigest,
    migrations: MIGRATION_PINS.map((pin) => [pin.name, pin.position, pin.blob, pin.sha256, pin.boundaries,
      pin.envelope]) }));
  return Object.freeze({ migrations: Object.freeze(migrations), sent, extensionDigest, sourceDigest });
}

// ---------------------------------------------------------------------------
// 3. SQL (8cd6b435's catalog queries, then this file's own). Every capture
// runs in a REPEATABLE READ READ ONLY transaction. In every digest
// expression each operand of `||` is text.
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
      WHERE datname LIKE 'haw70\_axref\_%' OR datname LIKE 'haw70\_axtrial\_%') AS prefixed) g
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
 * THIS FILE'S OWN OBSERVER QUERIES, read-only, on the owned trial database.
 * Every lock one backend holds or awaits: relation locks name their table
 * (or '#uncommitted' for a relation the observer cannot yet see), every other
 * lock its type only. Unordered: the caller sorts.
 */
const SQL_LOCK_SET = `
  SELECT l.locktype::text AS locktype, l.mode::text AS mode, l.granted,
         CASE WHEN l.locktype = 'relation'
              THEN coalesce(n.nspname::text || '.' || c.relname::text, '#uncommitted') ELSE '' END AS target
  FROM pg_locks l
  LEFT JOIN pg_class c ON c.oid = l.relation AND l.database = (SELECT oid FROM pg_database
    WHERE datname = current_database())
  LEFT JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE l.pid = $1::int`;

/**
 * Each listed backend: its state, what it waits on, who blocks it, its
 * transaction age and its transaction's start (an identity: one open
 * transaction keeps one start), and its longest current lock wait
 * (pg_locks.waitstart, PostgreSQL 14+; -1 when it waits on no lock), all
 * server-side and lag-free.
 */
const SQL_SESSION_STATE = `
  SELECT a.pid, a.state::text AS state, coalesce(a.wait_event_type::text, '') AS wait_event_type,
         pg_blocking_pids(a.pid) AS blockers,
         CASE WHEN a.xact_start IS NULL THEN NULL
              ELSE ((extract(epoch FROM (clock_timestamp() - a.xact_start)) * 1000)::bigint)::text END AS xact_ms,
         CASE WHEN a.xact_start IS NULL THEN NULL
              ELSE ((extract(epoch FROM a.xact_start) * 1000000)::bigint)::text END AS xact_start_us,
         (SELECT coalesce(max(floor(extract(epoch FROM (clock_timestamp() - l.waitstart)) * 1000)::bigint), -1)
            FROM pg_locks l WHERE l.pid = a.pid AND NOT l.granted)::text AS lock_wait_ms
  FROM pg_stat_activity a WHERE a.pid = ANY($1::int[])`;

/** Which backends hold the extension's ownership key in the connected database. */
const SQL_OWNER_HOLDERS = `
  SELECT coalesce(array_agg(l.pid ORDER BY l.pid), ARRAY[]::int[]) AS holders FROM pg_locks l
  WHERE l.locktype = 'advisory' AND l.database = $1::oid AND l.classid = 0 AND l.objid = $2::oid
    AND l.objsubid = 1 AND l.granted`;

/** Whether one backend still exists, and how many locks it holds. */
const SQL_BACKEND_PRESENT = `
  SELECT (SELECT count(*)::int FROM pg_stat_activity WHERE pid = $1::int) AS sessions,
         (SELECT count(*)::int FROM pg_locks WHERE pid = $1::int) AS locks`;

/**
 * The receipt is private, read as equalities with the owner-only defaults: the
 * schema's and the table's effective ACLs equal acldefault for their owner
 * (an explicit ACL equal to the default, as REVOKE leaves it, is owner-only
 * too), no column ACL, no default privilege scoped to the schema, and exactly
 * the table and its primary key index in the schema.
 */
const SQL_RECEIPT_PRIVACY = `
  SELECT
    (SELECT coalesce(n.nspacl, acldefault('n', n.nspowner)) = acldefault('n', n.nspowner) FROM pg_namespace n
      WHERE n.nspname = 'haw70_extension_receipt') AS schema_owner_only,
    (SELECT coalesce(c.relacl, acldefault('r', c.relowner)) = acldefault('r', c.relowner) FROM pg_class c
      WHERE c.oid = to_regclass('haw70_extension_receipt.receipt')) AS table_owner_only,
    (SELECT count(*)::int FROM pg_attribute t WHERE t.attrelid = to_regclass('haw70_extension_receipt.receipt')
      AND t.attacl IS NOT NULL) AS column_acls,
    (SELECT count(*)::int FROM pg_default_acl d
      WHERE d.defaclnamespace = to_regnamespace('haw70_extension_receipt')::oid) AS schema_default_acls,
    (SELECT count(*)::int FROM pg_class c
      WHERE c.relnamespace = to_regnamespace('haw70_extension_receipt')::oid) AS relations`;
const EXPECTED_RECEIPT_PRIVACY = Object.freeze({ schema_owner_only: true, table_owner_only: true, column_acls: 0,
  schema_default_acls: 0, relations: 2 });
/**
 * Whether the receipt is visible to ANOTHER session: catalog lookups only
 * (to_regnamespace, to_regclass), which take no lock on the receipt, so this
 * read never waits behind an open extension transaction.
 */
const SQL_RECEIPT_VISIBLE = `SELECT (to_regnamespace('haw70_extension_receipt') IS NOT NULL) AS schema,
    (to_regclass('haw70_extension_receipt.receipt') IS NOT NULL) AS table`;
/**
 * The receipt's own definitions in clear text: every column default, index
 * and constraint in its schema. They are this file's own DDL and carry no
 * data. They check only RECEIPT_EXPECTED's static derivation of PostgreSQL
 * 16's deparsing: a mismatch is an EXPECTATION refusal (INVALID), never a
 * finding. The measured receipt check compares the keyed components.
 */
const SQL_RECEIPT_DEFINITIONS = `
  SELECT
    coalesce((SELECT jsonb_object_agg(c.relname::text || '|' || a.attname::text,
        coalesce(pg_get_expr(d.adbin, d.adrelid), ''))
      FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
      LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE c.relnamespace = to_regnamespace('haw70_extension_receipt')::oid AND a.attnum > 0
        AND NOT a.attisdropped), '{}'::jsonb) AS defaults,
    coalesce((SELECT jsonb_object_agg(ic.relname::text, pg_get_indexdef(i.indexrelid))
      FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid
      WHERE ic.relnamespace = to_regnamespace('haw70_extension_receipt')::oid), '{}'::jsonb) AS indexes,
    coalesce((SELECT jsonb_object_agg(con.conname::text, pg_get_constraintdef(con.oid))
      FROM pg_constraint con
      WHERE con.connamespace = to_regnamespace('haw70_extension_receipt')::oid), '{}'::jsonb) AS constraints`;

/**
 * The authority table without its one declared random column, and that
 * column's own properties. `identity` (scope and incarnation) is kept in
 * memory only, to show the random values are stable once committed.
 */
const SQL_AUTHORITIES_PROJECTION = String.raw`
  SELECT count(*)::int AS n,
         coalesce(md5(string_agg((to_jsonb(t) - 'incarnation')::text, E'\n'
           ORDER BY (to_jsonb(t) - 'incarnation')::text COLLATE "C")), '') AS projected,
         count(t.incarnation)::int AS incarnations, count(DISTINCT t.incarnation)::int AS distinct_incarnations,
         coalesce(md5(string_agg(t.organization_id::text || '|' || t.customer_tenant_id::text || '|'
           || t.incarnation::text, E'\n' ORDER BY (t.organization_id::text || '|' || t.customer_tenant_id::text)
           COLLATE "C")), '') AS identity
  FROM public.tenant_health_source_authorities t`;
const AUTHORITIES_TABLE = 'public.tenant_health_source_authorities';
const RANDOM_COLUMNS = Object.freeze({ [AUTHORITIES_TABLE]: Object.freeze(['incarnation']) });

/** Every user table but the ledger, with its live columns in position order. Same filter as SQL_DATA_TABLES. */
const SQL_TABLE_COLUMNS = String.raw`
  SELECT n.nspname::text AS nsp, c.relname::text AS rel, array_agg(a.attname::text ORDER BY a.attnum) AS cols
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_attribute a ON a.attrelid = c.oid
  WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
    AND n.nspname NOT LIKE 'pg\_temp\_%' AND n.nspname NOT LIKE 'pg\_toast\_temp\_%'
    AND c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped
    AND NOT (n.nspname = 'public' AND c.relname = '_prisma_migrations')
  GROUP BY n.nspname, c.relname ORDER BY n.nspname::text COLLATE "C", c.relname::text COLLATE "C"`;
/**
 * LEGACY PRESERVATION: one table's rows restricted to the columns named in
 * $1 (the baseline's own columns), as a count and a digest. Equal before and
 * after means every baseline value of every baseline row is unchanged.
 */
const sqlLegacyDigest = (nsp, rel) => String.raw`
  SELECT count(*)::text AS n, coalesce(md5(string_agg(x, E'\n' ORDER BY x COLLATE "C")), '') AS h
  FROM (SELECT (SELECT coalesce(jsonb_object_agg(e.key, e.value), '{}'::jsonb) FROM jsonb_each(to_jsonb(t)) e
                 WHERE e.key = ANY($1::text[]))::text AS x
        FROM ${quoteIdent(nsp)}.${quoteIdent(rel)} t) s`;

// ---------------------------------------------------------------------------
// 4. OWNED DATABASE CLIENTS (8cd6b435). Each is constructed with a socket
// this file creates, so its shutdown is always bounded: `end()` within a cap,
// else the socket is destroyed locally. Every client 'error' event is
// counted; any count fails the run, except after a deliberate loss.
// ---------------------------------------------------------------------------

function makeClient(pg, registry, label, connectionString, options) {
  const handle = { label, client: null, socket: null, connected: false, closed: false, closeResult: null, errors: 0 };
  registry.push(handle);
  handle.client = new pg.Client({ ...options, connectionString, application_name: `haw70-atomic-${label}`,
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

/**
 * A DELIBERATE CLIENT LOSS: this file destroys its own socket of one of its
 * own clients. Nothing is sent to the server and no other session is
 * touched; the server sees the connection end. Errors counted before this
 * moment are kept separately and must be zero; errors after it are the
 * library reporting the loss.
 */
function loseClient(handle) {
  if (handle.closed) return false;
  handle.errorsBeforeLoss = handle.errors;
  handle.lost = true;
  if (handle.socket !== null && !handle.socket.destroyed) handle.socket.destroy();
  handle.closed = true;
  handle.closeResult = 'lost_by_design';
  return true;
}
/** A handle's close result is clean, or it was lost by design with no error before the loss. */
const closedCleanly = (handle) => cleanClose(handle.closeResult)
  || (handle.lost === true && handle.closeResult === 'lost_by_design' && handle.errorsBeforeLoss === 0);
/** Errors that count against the run: all of them, or those before a deliberate loss. */
const countedErrors = (handle) => (handle.lost === true ? handle.errorsBeforeLoss : handle.errors);

/**
 * COMMIT WITH THE ACKNOWLEDGEMENT LOST. Reads on the client's own socket are
 * paused first, so the client library never sees the server's reply; then
 * the raw Query('COMMIT') message is written. Settles when the bytes were
 * handed to the kernel. Whether the commit happened is decided only by the
 * independent observer, never by this client.
 */
function writeRawCommit(handle, capMs) {
  return within(() => new Promise((done, fail) => {
    requireThat(handle.socket !== null && !handle.socket.destroyed && handle.client.getTransactionStatus() === 'T',
      'HAW70_ATOMIC_RAW_COMMIT_STATE');
    handle.socket.pause();
    handle.socket.write(RAW_COMMIT, (error) => (error ? fail(error) : done(true)));
  }), capMs);
}

// ---------------------------------------------------------------------------
// 5. OWNED PRISMA PROCESSES (8cd6b435). The reviewed released-deploy runner's
// closed environment, run async as the leader of its own new session and
// process group. Signalled only while positively owned; afterwards only
// read. Every spawn is the one frozen `deploy` command against an OWNED
// database's URL only (re-checked at the spawn, never the registered job
// database). There is no resolve.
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
 * After the leader is reaped: read /proc only, by ONE absolute monotonic
 * `deadline`, until two scans a poll apart find no member of the group.
 * 'gone' needs a scan, a pause and a second scan ALL by the deadline, so the
 * time left is rechecked before each scan and each pause and after the
 * second scan: with no room for the whole confirmation nothing more is
 * scanned or slept ('unconfirmed_no_time', or 'remains_unsignalled' once a
 * scan has seen members), and a second scan that ends after the deadline
 * never confirms ('unconfirmed_late'). 'gone' is final; anything else is
 * uncertain and nothing is signalled. `now`, `pause` and `scan` are the
 * clock, the sleep and the /proc read; the controls pass fakes.
 */
async function awaitGroupEmpty(entry, deadline, options = {}) {
  const now = options.now ?? monotonicNow;
  const pause = options.pause ?? sleep;
  const scan = options.scan ?? groupMemberCount;
  if (entry.group === 'gone') return 'gone';
  if (!entry.groupOwned) return 'unverifiable_group_unconfirmed';
  if (leaderUnreaped(entry)) return 'leader_unreaped';
  if (!Number.isFinite(deadline)) return 'unconfirmed_no_deadline';
  let seenMembers = false;
  for (;;) {
    // Room for the first scan, the pause and the second scan, all by the deadline.
    if (!(deadline - now() > POLL_INTERVAL_MS)) return seenMembers ? 'remains_unsignalled' : 'unconfirmed_no_time';
    const first = scan(entry.pid);
    if (first === null) return 'unverifiable';
    if (first === 0) {
      if (!(deadline - now() > POLL_INTERVAL_MS)) return 'unconfirmed_no_time';
      await pause(POLL_INTERVAL_MS);
      if (!(deadline - now() > 0)) return 'unconfirmed_late';
      const second = scan(entry.pid);
      if (second === null) return 'unverifiable';
      if (now() > deadline) return 'unconfirmed_late';
      if (second === 0) {
        entry.group = 'gone';
        return 'gone';
      }
    }
    seenMembers = true;
    if (!(deadline - now() > POLL_INTERVAL_MS)) return 'remains_unsignalled';
    await pause(POLL_INTERVAL_MS);
  }
}

/**
 * The pinned Prisma CLI `migrate deploy`, against one owned database:
 * `target` is that database's receipt ({ name, oid }) and `databaseUrl` must
 * be exactly the registered base plus its name. Every wait is bounded: at
 * `timeoutMs` the owned group is SIGKILLed (only while its leader is
 * unreaped); after the leader's exit the pipes get STREAM_DRAIN_MS before
 * this file destroys its own ends; and the promise settles by
 * `timeoutMs + KILL_GRACE_MS + STREAM_DRAIN_MS` at the latest.
 */
function runPrisma({ command, appRoot, databaseUrl, target, home, timeoutMs, registry }) {
  const args = PRISMA_COMMANDS[command];
  requireThat(Array.isArray(args) && Object.isFrozen(args), 'HAW70_ATOMIC_PRISMA_COMMAND');
  requireThat(target !== null && typeof target === 'object' && typeof target.name === 'string'
    && OWNED_NAME.test(target.name) && typeof target.oid === 'string' && /^[0-9]+$/.test(target.oid)
    && databaseUrl === `${REGISTERED_BASE}${target.name}` && databaseUrl !== REGISTERED_CONNECTION,
  'HAW70_ATOMIC_PRISMA_TARGET');
  return new Promise((settle) => {
    const startedAt = monotonicNow();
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
        startedAt, exitedAt: entry.exitedAt, durationMs: (entry.exitedAt ?? monotonicNow()) - startedAt,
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
      entry.exitedAt = monotonicNow();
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
 * Teardown for every deploy this test started, by ONE absolute deadline
 * (`capMs` from now). A leader still unreaped is positively owned, so its
 * group may be SIGKILLed (a local, instantaneous action on this file's own
 * child) and its exit awaited for what is left; every group is then read
 * from /proc until empty, by the earlier of its own allowance and that same
 * deadline -- with nothing left, nothing is scanned and the group stays
 * uncertain. Nothing that was reaped is ever signalled.
 */
async function settleChildren(registry, capMs) {
  const end = monotonicNow() + Math.max(0, capMs);
  const left = () => Math.max(0, end - monotonicNow());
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
    const state = await awaitGroupEmpty(entry, Math.min(end, monotonicNow() + GROUP_EXIT_WAIT_MS));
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
    foundFailed: text.includes('migrate found failed migrations in the target database'),
    noPending: text.includes('No pending migrations to apply.'),
    allApplied: text.includes('All migrations have been successfully applied.'),
    releasedFound: text.includes(`${RELEASED_MIGRATIONS.count} migrations found in prisma/migrations`),
    candidateFound: text.includes(`${CANDIDATE_MIGRATIONS.count} migrations found in prisma/migrations`),
    // Every Prisma error code in the output (P1xxx connection, P3xxx migrate).
    prismaCodes: [...new Set([...text.matchAll(/\bP[0-9]{4}\b/g)].map((match) => match[0]))].sort(byPath),
    // The applied-migrations tree printed by a deploy that applied something.
    appliedList: [...new Set([...text.matchAll(/\b([0-9]{14}_[a-z0-9_]+)\//g)].map((match) => match[1]))].sort(byPath),
  });
}

/**
 * A Prisma refusal this file can call MEASURED: a clean, unkilled run that
 * exited non-zero reporting a migrate (P3xxx) code and no connection (P1xxx)
 * code. Anything else that is not success is unrelated, so INVALID.
 */
const measuredRefusal = (run, seen) => cleanRun(run) && run.status !== 0
  && seen.prismaCodes.some((code) => code.startsWith('P3')) && !seen.prismaCodes.some((code) => code.startsWith('P1'));

/** The released deployment onto a blank database: all 81 released migrations, every one applied and listed. */
function classifyReleasedFull(run, seen, names) {
  if (cleanRun(run) && run.status === 0 && seen.releasedFound && seen.allApplied && !seen.noPending && !seen.p3009
    && seen.prismaCodes.length === 0 && seen.appliedList.join(',') === names.join(',')) return 'APPLIED_ALL_81';
  if (measuredRefusal(run, seen)) return 'REFUSED';
  return 'UNRELATED';
}

/** The candidate deployment on the populated released baseline: exactly the 20, all applied. */
function classifyCandidateTwenty(run, seen) {
  if (cleanRun(run) && run.status === 0 && seen.candidateFound && seen.allApplied && !seen.noPending
    && seen.prismaCodes.length === 0
    && seen.appliedList.join(',') === [...CANDIDATE_ONLY].sort(byPath).join(',')) return 'APPLIED_ALL_20';
  if (measuredRefusal(run, seen)) return seen.p3009 ? 'REFUSED_P3009' : seen.p3018 ? 'REFUSED_P3018' : 'REFUSED';
  return 'UNRELATED';
}

/** THE OLD-FIRST START: the released deploy must find all 81 applied and nothing to do. */
function classifyReleasedNoop(run, seen) {
  if (cleanRun(run) && run.status === 0 && seen.releasedFound && seen.noPending && !seen.allApplied
    && seen.appliedList.length === 0 && seen.prismaCodes.length === 0) return 'NO_PENDING';
  if (measuredRefusal(run, seen)) return seen.p3009 ? 'REFUSED_P3009' : 'REFUSED';
  return 'UNRELATED';
}

// ---------------------------------------------------------------------------
// 7. PURE EVIDENCE. No I/O and no database: captured values in, labels and
// reasons out. Every decision that gates the outcome is a pure function
// here, and every such function's controls run on copies of the real values.
// ---------------------------------------------------------------------------

/** The witness's canonical JSON (haw70-upgrade-witness.ts 454-455). */
const canonical = (value) => JSON.stringify(value, (_, inner) => (typeof inner === 'bigint' ? inner.toString() : inner));

/** The raw identity of one ledger row, every field of SQL_HISTORY_RAW in a fixed order. */
const HISTORY_FIELDS = Object.freeze(['id', 'migration_name', 'checksum', 'started_at', 'finished_at', 'rolled_back_at',
  'steps', 'logs_null', 'logs_digest', 'logs_lock_timeout', 'logs_named', 'xmin', 'ctid',
  'rolled_back_not_before_start']);
const rawRow = (row) => Object.fromEntries(HISTORY_FIELDS.map((field) => [field, row[field] ?? null]));

/** Raw baseline rows per diagnostic line: keeps each evidence line short. */
const HISTORY_ROWS_PER_LINE = 20;

/** Everything a capture holds, as one comparable string. */
const captureKey = (value) => canonical({ rows: value.rows, ledgerTable: value.ledgerTable, schema: value.schema,
  data: value.data, roles: value.roles });

/**
 * No ledger row hidden from the reader (it bypasses row security; the table
 * itself has row security ENABLED by released migration 20260909120000), and
 * nothing that rewrites or redirects rows: no user trigger, no rule, no child
 * table. `row_count` is read by the same reader in the same snapshot, so it is
 * a consistency check of the read, not a hidden-row detector.
 */
const ledgerTableSound = (table, rowCount) => table.relkind === 'r' && table.reader_bypasses_rls === true
  && table.triggers === 0 && table.rules === 0 && table.children === 0 && table.row_count === rowCount;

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

const ZEROS = '0'.repeat(64);

/**
 * THE STARTER'S DECISION, read inside its own transaction after it took the
 * ownership key. One label, first match wins:
 *   REFUSED_HELD       another starter owns the key: touch nothing;
 *   REFUSED_HISTORY    the Prisma ledger is not exactly the released 81, all
 *                      finished, none rolled back, each with its checksum
 *                      (an unfinished row, a candidate row or any drift);
 *   VERIFY             the receipt exists: exactly one row, this version,
 *                      this source digest, 20 migrations, every effect
 *                      sentinel present; the schema is then compared;
 *   REFUSED_DRIFT      a receipt exists but is not exactly that;
 *   APPLY              no receipt schema and no effect sentinel at all;
 *   REFUSED_PARTIAL    anything in between;
 *   REFUSED_MALFORMED  the state could not be read as expected.
 */
function decideStart(state) {
  try {
    if (state.owned !== true) return { action: 'REFUSED_HELD' };
    const { history, expected, sentinels, receiptRows } = state;
    const historyExact = Array.isArray(history) && Array.isArray(expected) && expected.length > 0
      && history.length === expected.length
      && history.every((row, index) => row.name === expected[index].name && row.checksum === expected[index].checksum
        && row.finished === true && row.rolled_back === false);
    if (!historyExact) return { action: 'REFUSED_HISTORY' };
    const complete = sentinels.present === sentinels.total && sentinels.total === 9;
    if (sentinels.receipt_table === true) {
      const exact = sentinels.receipt_schema === true && complete && Array.isArray(receiptRows)
        && receiptRows.length === 1 && receiptRows[0].version === RECEIPT_VERSION
        && receiptRows[0].source_digest === state.sourceDigest && receiptRows[0].migrations === CANDIDATE_ONLY.length;
      return { action: exact ? 'VERIFY' : 'REFUSED_DRIFT' };
    }
    if (sentinels.receipt_schema === false && sentinels.present === 0 && sentinels.total === 9) {
      return { action: 'APPLY' };
    }
    return { action: 'REFUSED_PARTIAL' };
  } catch {
    return { action: 'REFUSED_MALFORMED' };
  }
}

/** After VERIFY: the receipt describes this source and the schema now present, or the start refuses. */
function verifyReceipt({ receipt, schemaDigest, sourceDigest }) {
  try {
    return receipt.version === RECEIPT_VERSION && receipt.source_digest === sourceDigest
      && receipt.migrations === CANDIDATE_ONLY.length && typeof schemaDigest === 'string'
      && receipt.schema_digest === schemaDigest ? 'NOOP_VERIFIED' : 'REFUSED_DRIFT';
  } catch {
    return 'REFUSED_DRIFT';
  }
}

const validReceiptRow = (state) => ({ version: RECEIPT_VERSION, source_digest: state.sourceDigest,
  schema_digest: ZEROS, table_digest: ZEROS, migrations: CANDIDATE_ONLY.length });
const withReceipt = (state, rows) => {
  state.sentinels.receipt_schema = true;
  state.sentinels.receipt_table = true;
  state.sentinels.present = state.sentinels.total;
  state.receiptRows = rows;
};
const withoutReceipt = (state, present, schema) => {
  state.sentinels.receipt_schema = schema;
  state.sentinels.receipt_table = false;
  state.sentinels.present = present;
  state.receiptRows = null;
};
/** The decision's controls, each applied to both SYNTHETIC known-good start states (APPLY and VERIFY). */
const START_CONTROLS = Object.freeze([
  ['not_owned', (c) => { c.owned = false; }, 'REFUSED_HELD'],
  ['history_unfinished_candidate_row', (c) => {
    c.history.push({ name: CANDIDATE_ONLY[0], checksum: MIGRATION_PINS[0].sha256, finished: false,
      rolled_back: false });
  }, 'REFUSED_HISTORY'],
  ['history_finished_candidate_row', (c) => {
    c.history.push({ name: CANDIDATE_ONLY[0], checksum: MIGRATION_PINS[0].sha256, finished: true,
      rolled_back: false });
  }, 'REFUSED_HISTORY'],
  ['history_released_unfinished', (c) => { c.history[0].finished = false; }, 'REFUSED_HISTORY'],
  ['history_released_rolled_back', (c) => { c.history[0].rolled_back = true; }, 'REFUSED_HISTORY'],
  ['history_checksum_drift', (c) => { c.history[c.history.length - 1].checksum = ZEROS; }, 'REFUSED_HISTORY'],
  ['history_row_missing', (c) => { c.history.pop(); }, 'REFUSED_HISTORY'],
  ['partial_effects_without_receipt', (c) => { withoutReceipt(c, 1, false); }, 'REFUSED_PARTIAL'],
  ['receipt_schema_without_table', (c) => { withoutReceipt(c, 0, true); }, 'REFUSED_PARTIAL'],
  ['receipt_other_source', (c) => { withReceipt(c, [{ ...validReceiptRow(c), source_digest: ZEROS }]); },
    'REFUSED_DRIFT'],
  ['receipt_other_version', (c) => { withReceipt(c, [{ ...validReceiptRow(c), version: RECEIPT_VERSION + 1 }]); },
    'REFUSED_DRIFT'],
  ['receipt_two_rows', (c) => { withReceipt(c, [validReceiptRow(c), validReceiptRow(c)]); }, 'REFUSED_DRIFT'],
  ['receipt_without_every_effect', (c) => {
    withReceipt(c, [validReceiptRow(c)]);
    c.sentinels.present -= 1;
  }, 'REFUSED_DRIFT'],
  ['receipt_exact', (c) => { withReceipt(c, [validReceiptRow(c)]); }, 'VERIFY'],
  ['no_effects_no_receipt', (c) => { withoutReceipt(c, 0, false); }, 'APPLY'],
  ['malformed', (c) => { c.sentinels = null; }, 'REFUSED_MALFORMED'],
].map((entry) => Object.freeze(entry)));

/**
 * SYNTHETIC KNOWN-GOOD INPUTS, built from constants only and never from an
 * observation: every control of this file starts from one of these, so no
 * real observation ever serves as its own control and no real read has to
 * succeed before a corruption can be detected.
 */
const syntheticDigest = (label) => sha256(`haw70-atomic-synthetic\n${label}`);
const SYNTHETIC_EXPECTED = Object.freeze([0, 1, 2].map((index) => Object.freeze({
  name: `2026080${index}000000_haw70_atomic_synthetic_${index}`, checksum: syntheticDigest(`checksum.${index}`) })));
const syntheticStartState = () => ({ owned: true,
  history: SYNTHETIC_EXPECTED.map((entry) => ({ name: entry.name, checksum: entry.checksum, finished: true,
    rolled_back: false })),
  expected: SYNTHETIC_EXPECTED.map((entry) => ({ ...entry })),
  sentinels: { present: 0, total: 9, receipt_schema: false, receipt_table: false }, receiptRows: null,
  sourceDigest: syntheticDigest('source') });
const SYNTHETIC_START_BASES = Object.freeze([
  ['apply', () => syntheticStartState(), 'APPLY'],
  ['verify', () => { const state = syntheticStartState(); withReceipt(state, [validReceiptRow(state)]); return state; },
    'VERIFY'],
]);

/** Each base must yield its own label; each control, applied to each base, must yield its expected label. */
function runStartControls() {
  const results = [];
  for (const [base, build, label] of SYNTHETIC_START_BASES) {
    const state = build();
    const original = canonical(state);
    const baseLabel = decideStart(state).action;
    results.push({ name: `${base}:known_good`, expected: label, held: baseLabel === label });
    for (const [name, mutate, expected] of START_CONTROLS) {
      const copy = structuredClone(state);
      let mutated = true;
      try { mutate(copy); } catch { mutated = false; }
      const changed = canonical(copy) !== original;
      results.push({ name: `${base}:${name}`, expected,
        held: mutated && (changed || baseLabel === expected) && decideStart(copy).action === expected });
    }
  }
  return results;
}

/** The starter's receipt verification, on a synthetic known-good input and its corruptions. */
const syntheticReceiptInput = () => ({ receipt: { version: RECEIPT_VERSION, source_digest: syntheticDigest('source'),
  schema_digest: syntheticDigest('schema'), table_digest: syntheticDigest('table'), migrations: CANDIDATE_ONLY.length },
schemaDigest: syntheticDigest('schema'), sourceDigest: syntheticDigest('source') });
const RECEIPT_CONTROLS = Object.freeze([
  ['known_good', () => {}, 'NOOP_VERIFIED'],
  ['schema_changed', (c) => { c.schemaDigest = ZEROS; }, 'REFUSED_DRIFT'],
  ['source_changed', (c) => { c.sourceDigest = ZEROS; }, 'REFUSED_DRIFT'],
  ['version_changed', (c) => { c.receipt.version = RECEIPT_VERSION + 1; }, 'REFUSED_DRIFT'],
  ['count_changed', (c) => { c.receipt.migrations = CANDIDATE_ONLY.length - 1; }, 'REFUSED_DRIFT'],
  ['schema_unread', (c) => { c.schemaDigest = null; }, 'REFUSED_DRIFT'],
  ['malformed', (c) => { c.receipt = null; }, 'REFUSED_DRIFT'],
].map((entry) => Object.freeze(entry)));
function runReceiptControls() {
  return RECEIPT_CONTROLS.map(([name, mutate, expected]) => {
    const copy = syntheticReceiptInput();
    let mutated = true;
    try { mutate(copy); } catch { mutated = false; }
    return { name, expected, held: mutated && verifyReceipt(copy) === expected };
  });
}

/**
 * THE OBSERVER'S INDEPENDENT RECEIPT CHECK, after the commit: exactly one
 * row; equal, field for field, to the row the starter wrote; describing this
 * source, this version, 20 migrations; and both digests equal to what the
 * observer recomputes itself from the committed database.
 */
function receiptMatchesEffects({ rows, written, schemaDigest, tableDigest, sourceDigest }) {
  const reasons = new Set();
  try {
    if (!Array.isArray(rows) || rows.length !== 1) {
      reasons.add('ROW_COUNT');
    } else {
      const row = rows[0];
      if (canonical(sortedPairs(row)) !== canonical(sortedPairs(written))) reasons.add('WRITTEN_NOT_COMMITTED');
      if (row.version !== RECEIPT_VERSION || row.source_digest !== sourceDigest
        || row.migrations !== CANDIDATE_ONLY.length) reasons.add('IDENTITY');
      if (typeof schemaDigest !== 'string' || row.schema_digest !== schemaDigest) reasons.add('SCHEMA_DIGEST');
      if (typeof tableDigest !== 'string' || row.table_digest !== tableDigest) reasons.add('TABLE_DIGEST');
    }
  } catch {
    reasons.add('MALFORMED_EVIDENCE');
  }
  return { ok: reasons.size === 0, reasons: [...reasons].sort(byPath) };
}
const syntheticEffects = () => {
  const input = syntheticReceiptInput();
  return { rows: [{ ...input.receipt }], written: { ...input.receipt }, schemaDigest: input.schemaDigest,
    tableDigest: input.receipt.table_digest, sourceDigest: input.sourceDigest };
};
const RECEIPT_EFFECT_CONTROLS = Object.freeze([
  ['known_good', () => {}, null],
  ['two_rows', (c) => { c.rows.push({ ...c.rows[0] }); }, 'ROW_COUNT'],
  ['no_row', (c) => { c.rows = []; }, 'ROW_COUNT'],
  ['written_differs', (c) => { c.written.table_digest = ZEROS; }, 'WRITTEN_NOT_COMMITTED'],
  ['other_source', (c) => { c.sourceDigest = ZEROS; }, 'IDENTITY'],
  ['schema_drift', (c) => { c.schemaDigest = ZEROS; }, 'SCHEMA_DIGEST'],
  ['table_drift', (c) => { c.tableDigest = ZEROS; }, 'TABLE_DIGEST'],
  ['malformed', (c) => { c.rows = [null]; }, 'MALFORMED_EVIDENCE'],
].map((entry) => Object.freeze(entry)));
function runReceiptEffectControls() {
  return RECEIPT_EFFECT_CONTROLS.map(([name, mutate, expected]) => {
    const copy = syntheticEffects();
    let mutated = true;
    try { mutate(copy); } catch { mutated = false; }
    const verdict = receiptMatchesEffects(copy);
    return { name, expected, held: mutated && (expected === null ? verdict.ok
      : !verdict.ok && verdict.reasons.includes(expected)) };
  });
}

/**
 * ONE PRISMA LEDGER, VALIDATED ROW BY ROW against the expected names and
 * checksums (from the staged, pinned bytes), with an auditable receipt per
 * row: [name, checksum equal, finished, not rolled back, applied steps 1,
 * logs null]. Exact only when the names are unique, in the ledger read's
 * order, exactly the expected list, and every flag of every row holds.
 */
function validateHistory(rows, expected) {
  const receipts = [];
  try {
    const names = rows.map((row) => row.migration_name);
    const byName = new Map(expected.map((entry) => [entry.name, entry.checksum]));
    for (const row of rows) {
      receipts.push([row.migration_name, byName.has(row.migration_name)
        && row.checksum === byName.get(row.migration_name), row.finished_at !== null && row.finished_at !== undefined,
      row.rolled_back_at === null, row.steps === '1', row.logs_null === true]);
    }
    const unique = new Set(names).size === names.length;
    const exactNames = canonical(names) === canonical(expected.map((entry) => entry.name));
    const failing = receipts.filter((receipt) => !receipt.slice(1).every((flag) => flag === true)).length;
    return { ok: unique && exactNames && failing === 0 && rows.length === expected.length && expected.length > 0,
      rows: rows.length, expected: expected.length, unique, exactNames, failing, receipts,
      digest: sha256(canonical(receipts)) };
  } catch {
    return { ok: false, malformed: true, rows: null, expected: null, unique: false, exactNames: false, failing: null,
      receipts, digest: null };
  }
}
const syntheticHistoryRows = () => SYNTHETIC_EXPECTED.map((entry, index) => ({ id: `id-${index}`,
  migration_name: entry.name, checksum: entry.checksum, started_at: 't0', finished_at: 't1', rolled_back_at: null,
  steps: '1', logs_null: true }));
const HISTORY_CONTROLS = Object.freeze([
  ['known_good', () => {}, true],
  ['duplicate_name', (c) => { c[1].migration_name = c[0].migration_name; }, false],
  ['row_missing', (c) => { c.pop(); }, false],
  ['row_extra', (c) => { c.push({ ...c[0], migration_name: `${c[0].migration_name}_extra` }); }, false],
  ['order_changed', (c) => { c.reverse(); }, false],
  ['checksum_drift', (c) => { c[2].checksum = ZEROS; }, false],
  ['unfinished', (c) => { c[0].finished_at = null; }, false],
  ['rolled_back', (c) => { c[1].rolled_back_at = 't2'; }, false],
  ['steps_zero', (c) => { c[2].steps = '0'; }, false],
  ['logs_present', (c) => { c[0].logs_null = false; }, false],
  ['malformed', (c) => { c[0] = null; }, false],
].map((entry) => Object.freeze(entry)));
function runHistoryControls() {
  return HISTORY_CONTROLS.map(([name, mutate, expected]) => {
    const rows = syntheticHistoryRows();
    let mutated = true;
    try { mutate(rows); } catch { mutated = false; }
    return { name, expected, held: mutated && validateHistory(rows, SYNTHETIC_EXPECTED).ok === expected };
  });
}

/** Whether a component belongs to the receipt's private schema (SQL_COMPONENTS key shapes). */
const inReceipt = (component) => component.key === RECEIPT_SCHEMA || component.key.startsWith(`${RECEIPT_SCHEMA}.`)
  || component.key.startsWith(`${RECEIPT_SCHEMA}|`);
const sortedPairs = (object) => Object.keys(object).sort(byPath).map((key) => [key, object[key]]);

/** A component as SQL_COMPONENTS plus keyComponents would carry it, built from RECEIPT_EXPECTED's clear values. */
const expectedReceiptComponent = (entry, key) => ({ kind: entry.kind, key: entry.key, safe: [...entry.safe],
  sens: entry.text === null ? null : COMPONENT_FIELDS[entry.kind].sens
    .map((field) => keyedDigest(key, `${entry.kind}.${field}`, sha256(entry.text))),
  counts: [...entry.counts] });
/**
 * THE RECEIPT'S OBJECTS, EXACTLY: every RECEIPT_EXPECTED object present with
 * its kind, key, safe fields, counts and (where it has one) its defining
 * text's keyed digest; nothing else in the receipt's schema. The receipt's
 * ACLs are SQL_RECEIPT_PRIVACY's. Names only, never a value.
 */
function validateReceiptObjects(components, key) {
  const missing = [];
  const changed = [];
  let extra = 0;
  try {
    const present = new Map(components.filter(inReceipt).map((component) => [`${component.kind}\n${component.key}`,
      component]));
    const wanted = new Set();
    for (const entry of RECEIPT_EXPECTED) {
      const id = `${entry.kind}\n${entry.key}`;
      wanted.add(id);
      const seen = present.get(id);
      if (seen === undefined) { missing.push(`${entry.kind}|${entry.key}`); continue; }
      const expected = expectedReceiptComponent(entry, key);
      const fields = [];
      if (canonical(seen.safe) !== canonical(expected.safe)) fields.push('safe');
      if (canonical(seen.counts) !== canonical(expected.counts)) fields.push('counts');
      if (expected.sens !== null && canonical(seen.sens) !== canonical(expected.sens)) fields.push('definition');
      if (fields.length > 0) changed.push({ object: `${entry.kind}|${entry.key}`, fields });
    }
    extra = [...present.keys()].filter((id) => !wanted.has(id)).length;
    return { ok: missing.length === 0 && changed.length === 0 && extra === 0, expected: RECEIPT_EXPECTED.length,
      present: present.size, missing, changed, extra };
  } catch {
    return { ok: false, malformed: true, expected: RECEIPT_EXPECTED.length, present: null, missing, changed, extra };
  }
}
/** The receipt's objects as the extension should leave them: synthetic, from the expectations alone. */
const syntheticReceiptComponents = (key) => RECEIPT_EXPECTED.map((entry) => {
  const component = expectedReceiptComponent(entry, key);
  return { ...component, sens: component.sens ?? [OTHER_KEYED], item: keyedDigest(key, `${entry.kind}.item`,
    syntheticDigest(`receipt.${entry.kind}.${entry.key}`)) };
});
const RECEIPT_OBJECT_CONTROLS = Object.freeze([
  ['known_good', () => {}, true],
  ['index_attribute_missing', (c) => {
    c.splice(c.findIndex((x) => x.key === `${RECEIPT_SCHEMA}.receipt_pkey|singleton`), 1);
  }, false],
  ['object_extra', (c) => {
    c.push({ kind: 'c', key: `${RECEIPT_SCHEMA}.extra`, safe: ['r', 'p', 'false', 'false'], sens: [OTHER_KEYED],
      counts: [1], item: OTHER_KEYED });
  }, false],
  ['not_null_changed', (c) => { c.find((x) => x.key === `${RECEIPT_TABLE}|version`).safe[2] = 'false'; }, false],
  ['default_changed', (c) => { c.find((x) => x.key === `${RECEIPT_TABLE}|singleton`).sens[0] = OTHER_KEYED; }, false],
  ['check_changed', (c) => {
    c.find((x) => x.key === `${RECEIPT_SCHEMA}|receipt||receipt_version_check`).sens[0] = OTHER_KEYED;
  }, false],
  ['acl_entry_added', (c) => { c.find((x) => x.key === RECEIPT_TABLE).counts[0] = 2; }, false],
  ['index_definition_changed', (c) => {
    c.find((x) => x.kind === 'i' && x.key === `${RECEIPT_SCHEMA}.receipt_pkey`).sens[0] = OTHER_KEYED;
  }, false],
].map((entry) => Object.freeze(entry)));
function runReceiptObjectControls(key) {
  return RECEIPT_OBJECT_CONTROLS.map(([name, mutate, expected]) => {
    const components = syntheticReceiptComponents(key);
    let mutated = true;
    try { mutate(components); } catch { mutated = false; }
    return { name, expected, held: mutated && validateReceiptObjects(components, key).ok === expected };
  });
}

/**
 * THE TRIAL AGAINST THE REFERENCE, a measurement only between two sides that
 * each passed their own exact checks. Equal only when: the reference holds no
 * receipt object; the trial's receipt objects are exactly RECEIPT_EXPECTED
 * (validateReceiptObjects); every other object equal per field (8cd6b435's
 * compareComponents); both structures sound; every reference table equal by
 * row count and content, except the authority table, equal without its
 * declared random column, whose values are all present and distinct; every
 * sequence equal; exactly one trial-only table, the receipt's; roles and
 * settings equal.
 */
function compareTrial(reference, trial, key) {
  const reasons = new Set();
  const flag = (condition, reason) => { if (!condition) reasons.add(reason); };
  let components = null;
  let receiptObjects = null;
  const data = [];
  try {
    flag(!reference.components.some(inReceipt), 'REFERENCE_HOLDS_RECEIPT');
    const rest = trial.components.filter((component) => !inReceipt(component));
    receiptObjects = validateReceiptObjects(trial.components, key);
    flag(receiptObjects.ok, 'RECEIPT_OBJECTS');
    components = compareComponents(reference.components, rest, key);
    flag(components.consistent, 'COMPONENTS_INCONSISTENT');
    flag(components.equal, 'COMPONENTS');
    flag(structureSound(reference.structure) && structureSound(trial.structure), 'STRUCTURE');
    const index = (entries) => new Map(entries.map((entry) => [`${entry.kind}\n${entry.name}`, entry]));
    const left = index(reference.data.entries);
    const right = index(trial.data.entries);
    for (const [id, mine] of left) {
      const theirs = right.get(id);
      if (theirs === undefined) data.push({ op: 'missing', kind: mine.kind, name: mine.name });
      else if (mine.kind === 'r' && mine.name === AUTHORITIES_TABLE) {
        if (mine.n !== theirs.n || reference.authorities.n !== trial.authorities.n
          || reference.authorities.projected !== trial.authorities.projected) {
          data.push({ op: 'changed', kind: 'r', name: mine.name, rows: [mine.n, theirs.n], projectionEqual: false });
        }
      } else if (mine.kind === 'r' && (mine.n !== theirs.n || mine.h !== theirs.h)) {
        data.push({ op: 'changed', kind: 'r', name: mine.name, rows: [mine.n, theirs.n],
          contentEqual: mine.h === theirs.h });
      } else if (mine.kind === 's' && mine.value !== theirs.value) {
        data.push({ op: 'changed', kind: 's', name: mine.name, stateEqual: false });
      }
    }
    const extra = [...right.keys()].filter((id) => !left.has(id));
    flag(extra.length === 1 && extra[0] === `r\n${RECEIPT_TABLE}`, 'DATA_EXTRA');
    flag(data.length === 0, 'DATA');
    const random = trial.authorities;
    flag(random.n > 0 && random.incarnations === random.n && random.distinct_incarnations === random.n
      && reference.authorities.incarnations === reference.authorities.n, 'RANDOM_COLUMN');
    flag(canonical(rolesOf(trial.roles)) === canonical(rolesOf(reference.roles)), 'ROLES');
  } catch {
    reasons.add('MALFORMED_EVIDENCE');
  }
  return { equal: reasons.size === 0, reasons: [...reasons].sort(byPath), receiptObjects,
    components: components === null ? null : { totals: components.totals, differences: components.differences,
      unlisted: components.unlisted },
    data: data.slice(0, DIFFERENCES_PER_KIND), dataDifferences: data.length };
}

/** A synthetic reference and trial that are equal by construction: the comparison's known-good input. */
function syntheticSides(key) {
  const component = (kind, name, safe, counts, label) => ({ kind, key: name, safe,
    sens: COMPONENT_FIELDS[kind].sens.map((field) => keyedDigest(key, `${kind}.${field}`,
      syntheticDigest(`${label}.${field}`))),
    counts, item: keyedDigest(key, `${kind}.item`, syntheticDigest(`${label}.item`)) });
  const shared = () => [
    component('c', 'public.customer_tenants', ['r', 'p', 'false', 'false'], [-1], 'tenants'),
    component('i', `public.${EXACT_SOURCE_INDEX}`, ['true', 'true', 'true'], [], 'index'),
    component('t', 'public.tenant_health_snapshots|tenant_health_refuse_truncate', ['O'], [], 'trigger'),
  ];
  const structure = () => ({ unusable_indexes: 0, unvalidated_constraints: 0, exact_source_index_present: 1,
    exact_source_index_valid: 1 });
  const entries = () => [
    { kind: 'r', name: 'public.customer_tenants', n: '3', h: syntheticDigest('tenants.rows').slice(0, 32) },
    { kind: 'r', name: AUTHORITIES_TABLE, n: '3', h: syntheticDigest('authorities.rows').slice(0, 32) },
    { kind: 's', name: 'public.tenant_health_source_invalidations_id_seq', value: '1' },
  ];
  const authorities = () => ({ n: 3, projected: syntheticDigest('projected').slice(0, 32), incarnations: 3,
    distinct_incarnations: 3 });
  const roles = () => ({ roles: syntheticDigest('roles'), role_settings: syntheticDigest('role_settings'),
    server_settings: syntheticDigest('server_settings') });
  return {
    reference: { components: shared(), structure: structure(), data: { entries: entries() },
      authorities: authorities(), roles: roles() },
    trial: { components: [...shared(), ...syntheticReceiptComponents(key)], structure: structure(),
      data: { entries: [...entries(), { kind: 'r', name: RECEIPT_TABLE, n: '1', h: syntheticDigest('receipt') }] },
      authorities: { ...authorities(), projected: authorities().projected }, roles: roles() },
  };
}
/** The comparison's controls, each on a fresh synthetic pair: known-good equal, each corruption under its reason. */
const COMPARISON_CONTROLS = Object.freeze([
  ['known_good', () => {}, null],
  ['object_missing', (s) => { s.trial.components = s.trial.components.filter((x) => x.kind !== 'i'
    || x.key !== `public.${EXACT_SOURCE_INDEX}`); }, 'COMPONENTS'],
  ['object_changed', (s) => {
    const target = s.trial.components.find((x) => x.kind === 't');
    target.safe[0] = 'D';
    target.item = OTHER_KEYED;
  }, 'COMPONENTS'],
  ['object_inconsistent', (s) => { s.trial.components.find((x) => x.kind === 't').safe[0] = 'D'; },
    'COMPONENTS_INCONSISTENT'],
  ['receipt_index_attribute_missing', (s) => {
    s.trial.components = s.trial.components.filter((x) => x.key !== `${RECEIPT_SCHEMA}.receipt_pkey|singleton`);
  }, 'RECEIPT_OBJECTS'],
  ['receipt_in_reference', (s) => { s.reference.components.push(syntheticReceiptComponents(OTHER_KEYED)[0]); },
    'REFERENCE_HOLDS_RECEIPT'],
  ['table_changed', (s) => { s.trial.data.entries[0].h = ZEROS.slice(0, 32); }, 'DATA'],
  ['table_missing', (s) => { s.trial.data.entries.splice(0, 1); }, 'DATA'],
  ['authority_projection_changed', (s) => { s.trial.authorities.projected = ZEROS.slice(0, 32); }, 'DATA'],
  ['sequence_changed', (s) => { s.trial.data.entries[2].value = '2'; }, 'DATA'],
  ['table_extra', (s) => { s.trial.data.entries.push({ kind: 'r', name: 'public.extra', n: '0', h: '' }); },
    'DATA_EXTRA'],
  ['random_column_repeated', (s) => { s.trial.authorities.distinct_incarnations -= 1; }, 'RANDOM_COLUMN'],
  ['structure_invalid', (s) => { s.trial.structure.unusable_indexes += 1; }, 'STRUCTURE'],
  ['roles_changed', (s) => { s.trial.roles.roles = ZEROS; }, 'ROLES'],
  ['malformed', (s) => { s.trial.data = null; }, 'MALFORMED_EVIDENCE'],
].map((entry) => Object.freeze(entry)));
function runComparisonControls(key) {
  return COMPARISON_CONTROLS.map(([name, mutate, expected]) => {
    const sides = syntheticSides(key);
    const original = canonical(sides);
    let mutated = true;
    try { mutate(sides); } catch { mutated = false; }
    const verdict = compareTrial(sides.reference, sides.trial, key);
    const held = expected === null ? mutated && verdict.equal
      : mutated && canonical(sides) !== original && !verdict.equal && verdict.reasons.includes(expected);
    return { name, expected, held };
  });
}

/**
 * THE STARTER'S FAILURE, CLASSIFIED FROM THE FAILING OPERATION ITSELF (the
 * operation recorder's record: its own kind and role, its origin and code),
 * never from a phase label set before some other statement. MEASURED (a
 * finding about the extension's design) only for a SERVER-origin failure of
 * the extension's OWN SQL -- one of the 20's statements as planned, a
 * boundary flush (what that script's own COMMIT would have checked), the
 * receipt's DDL or row -- with a SQLSTATE outside the time, contention,
 * connection, resource, operator and internal classes; or the declared design
 * limit, stopped right after a boundary read. Everything else is INVALID
 * with its cause: a clamp or any other instrument operation (a 22023 from a
 * clamp is the clamp's), a CLIENT-origin failure (EPIPE, a library timeout,
 * a disconnect: the harness), time or contention, environment, an unproven
 * condition (a probe whose PostgreSQL semantics did not hold), or an error
 * of the starter's own code. Never a design failure.
 */
const HARNESS_SQLSTATE_CLASSES = Object.freeze(['08', '53', '57', '58', 'XX']);
const HARNESS_SQLSTATES = Object.freeze(['25P03', '55P03', '57014', '40P01', '40001']);
const MEASURABLE_KINDS = Object.freeze({ statement: Object.freeze(['verbatim', 'deviated']), flush: null,
  receipt_ddl: null, receipt_insert: null });
/** A code that says nothing about the design: client-origin, time, contention, connection, resource or internal. */
const harnessFailure = (code) => clientSideFailure(code) || (/^sqlstate_[0-9A-Z]{5}$/.test(code)
  && (HARNESS_SQLSTATES.includes(code.slice(9)) || HARNESS_SQLSTATE_CLASSES.includes(code.slice(9, 11))));
function classifyStarterFailure(failure) {
  try {
    if (failure.by === 'stop') {
      if (failure.reason === 'DEFERRABLE_INITIALLY_IMMEDIATE') {
        return failure.afterKind === 'boundary_read'
          ? { class: 'MEASURED', cause: 'design_limit_deferrable_initially_immediate' }
          : { class: 'INVALID', cause: 'malformed' };
      }
      if (failure.reason === 'HOLD_EXHAUSTED' || failure.reason === 'PAUSE_TOO_SHORT') {
        return { class: 'INVALID', cause: 'time' };
      }
      if (failure.reason === 'CLIENT_UNCERTAIN' || failure.reason === 'CLIENT_DEADLINE') {
        return { class: 'INVALID', cause: 'harness_client' };
      }
      return { class: 'INVALID', cause: 'unproven_condition' };
    }
    if (failure.by === 'error') return { class: 'INVALID', cause: 'harness_error' };
    if (failure.by !== 'operation') return { class: 'INVALID', cause: 'malformed' };
    const { kind, role, origin, code } = failure;
    if (typeof kind !== 'string' || typeof code !== 'string') return { class: 'INVALID', cause: 'malformed' };
    if (origin !== 'server') return { class: 'INVALID', cause: 'harness_client' };
    const match = /^sqlstate_([0-9A-Z]{5})$/.exec(code);
    if (match === null) return { class: 'INVALID', cause: 'malformed' };
    if (HARNESS_SQLSTATES.includes(match[1])) return { class: 'INVALID', cause: 'time_or_contention' };
    if (HARNESS_SQLSTATE_CLASSES.includes(match[1].slice(0, 2))) return { class: 'INVALID', cause: 'environment' };
    if (!Object.hasOwn(MEASURABLE_KINDS, kind)) return { class: 'INVALID', cause: `instrument_${kind}` };
    const roles = MEASURABLE_KINDS[kind];
    if (roles !== null && !roles.includes(role)) return { class: 'INVALID', cause: 'instrument_role' };
    return { class: 'MEASURED', cause: kind === 'statement' ? 'extension_statement' : kind };
  } catch {
    return { class: 'INVALID', cause: 'malformed' };
  }
}

/** Exact equality in stableJson form: the one comparator for every required value. */
const exactly = (observed, expected) => {
  try { return stableJson(observed) === stableJson(expected); } catch { return false; }
};
const EXACT_CONTROLS = Object.freeze([
  ['known_good', (c) => c, true],
  ['value_changed', (c) => ({ ...c, lastValue: '2' }), false],
  ['type_changed', (c) => ({ ...c, rows: '3' }), false],
  ['field_missing', (c) => { const copy = { ...c }; delete copy.floor; return copy; }, false],
  ['field_extra', (c) => ({ ...c, extra: true }), false],
  ['order_only', (c) => Object.fromEntries(Object.entries(c).reverse()), true],
].map((entry) => Object.freeze(entry)));
function runExactControls() {
  return EXACT_CONTROLS.map(([name, change, expected]) => ({ name, expected,
    held: exactly(change({ ...EXPECTED_ANCHOR }), EXPECTED_ANCHOR) === expected }));
}

/**
 * ONE SIDE'S BEHAVIOUR, judged alone against BEHAVIOUR_PROBES: every step's
 * label exactly as required, and the invalidation sequence advanced by exactly
 * the probe's declared amount (nextval is not transactional; the rollback
 * does not return it). Two sides that fail the same way both fail.
 */
function behaviourVerdict(observed) {
  const failing = [];
  try {
    for (const probe of BEHAVIOUR_PROBES) {
      const seen = observed[probe.name];
      const steps = probe.steps.map((step) => step[2]);
      if (seen === undefined || !exactly(seen.steps, steps) || seen.sequenceDelta !== String(probe.sequence)
        || seen.rolledBack !== 'rolled_back') failing.push(probe.name);
    }
    if (Object.keys(observed).length !== BEHAVIOUR_PROBES.length) failing.push('#probe_set');
  } catch {
    failing.push('#malformed');
  }
  return { ok: failing.length === 0, failing };
}
const syntheticBehaviour = () => Object.fromEntries(BEHAVIOUR_PROBES.map((probe) => [probe.name, {
  steps: probe.steps.map((step) => step[2]), sequenceDelta: String(probe.sequence), rolledBack: 'rolled_back' }]));
const BEHAVIOUR_CONTROLS = Object.freeze([
  ['known_good', () => {}, true],
  ['positive_pointer_rejected', (c) => {
    c.tagged_same_scope_pointer_accepted.steps[2] = REJECT('sqlstate_23503',
      'tenant_health_source_authorities_exact_pointer_fkey');
  }, false],
  ['negative_pointer_accepted', (c) => { c.tagged_wrong_scope_pointer_rejected.steps[2] = OK_NONE; }, false],
  ['negative_rejected_for_another_reason', (c) => {
    c.tagged_wrong_scope_pointer_rejected.steps[2] = REJECT('sqlstate_23503', 'other_fkey');
  }, false],
  ['probe_stopped_early', (c) => { c.writer_invalidation_isolated_by_scope.steps.pop(); }, false],
  ['legacy_writer_failed', (c) => { c.legacy_snapshot_insert.steps[0] = REJECT('sqlstate_23502'); }, false],
  ['invalidation_not_isolated', (c) => {
    c.writer_invalidation_isolated_by_scope.steps[6] = OK(1, { state: [] });
  }, false],
  ['sequence_unaccounted', (c) => { c.new_tenant_authorized.sequenceDelta = '2'; }, false],
  ['rollback_unconfirmed', (c) => { c.tenant_delete_tombstoned.rolledBack = 'failed_transaction_status'; }, false],
  ['probe_missing', (c) => { delete c.audit_truncate_refused; }, false],
].map((entry) => Object.freeze(entry)));
function runBehaviourControls() {
  return BEHAVIOUR_CONTROLS.map(([name, mutate, expected]) => {
    const observed = syntheticBehaviour();
    let mutated = true;
    try { mutate(observed); } catch { mutated = false; }
    return { name, expected, held: mutated && behaviourVerdict(observed).ok === expected };
  });
}

/**
 * JUST BEFORE A LOSS OR A COMMIT, read by the observer with non-blocking
 * reads only: the extension's backend is live and idle in its open
 * transaction; it alone holds the ownership key; it holds the snapshot
 * table's ACCESS EXCLUSIVE lock and waits for nothing; the receipt is not
 * visible to any other session; every intended incoming request is waiting
 * on a lock behind it; and the server's pause still leaves enough time.
 */
function interruptionReady({ extPid, session, holders, locks, receipt, queued, pauseLeftMs, needMs }) {
  const reasons = new Set();
  const flag = (condition, reason) => { if (!condition) reasons.add(reason); };
  try {
    flag(session !== undefined && session !== null && session.state === 'idle in transaction'
      && session.wait !== 'Lock', 'EXTENSION_NOT_OPEN');
    flag(Array.isArray(holders) && holders.length === 1 && holders[0] === extPid, 'OWNERSHIP');
    flag(locks.waiting === 0 && (locks.relations.AccessExclusiveLock ?? []).includes('public.tenant_health_snapshots'),
      'LOCKS');
    flag(receipt.schema === false && receipt.table === false, 'RECEIPT_VISIBLE');
    flag(Array.isArray(queued) && queued.every((entry) => entry.state !== undefined && entry.state.wait === 'Lock'
      && entry.state.blockers.includes(extPid)), 'QUEUED');
    flag(Number.isFinite(pauseLeftMs) && pauseLeftMs >= needMs, 'PAUSE_LEFT');
  } catch {
    reasons.add('MALFORMED_EVIDENCE');
  }
  return { ok: reasons.size === 0, reasons: [...reasons].sort(byPath) };
}
const syntheticInterruption = () => ({ extPid: 101, session: { state: 'idle in transaction', wait: '', blockers: [],
  xactMs: '2000' }, holders: [101], locks: { relations: { AccessExclusiveLock: ['public.tenant_health_snapshots'] },
  uncommitted: 0, waiting: 0, other: 1 }, receipt: { schema: false, table: false },
queued: [{ name: 'reader', state: { state: 'active', wait: 'Lock', blockers: [101], xactMs: '10' } }],
pauseLeftMs: 9_000, needMs: 2_000 });
const INTERRUPTION_CONTROLS = Object.freeze([
  ['known_good', () => {}, null],
  ['backend_gone', (c) => { c.session = undefined; }, 'EXTENSION_NOT_OPEN'],
  ['backend_running', (c) => { c.session.state = 'active'; }, 'EXTENSION_NOT_OPEN'],
  ['backend_aborted', (c) => { c.session.state = 'idle in transaction (aborted)'; }, 'EXTENSION_NOT_OPEN'],
  ['other_owner', (c) => { c.holders = [102]; }, 'OWNERSHIP'],
  ['no_owner', (c) => { c.holders = []; }, 'OWNERSHIP'],
  ['lock_released', (c) => { c.locks.relations = {}; }, 'LOCKS'],
  ['lock_waiting', (c) => { c.locks.waiting = 1; }, 'LOCKS'],
  ['receipt_visible', (c) => { c.receipt.table = true; }, 'RECEIPT_VISIBLE'],
  ['request_not_waiting', (c) => { c.queued[0].state.wait = ''; }, 'QUEUED'],
  ['request_behind_other', (c) => { c.queued[0].state.blockers = [102]; }, 'QUEUED'],
  ['request_gone', (c) => { c.queued[0].state = undefined; }, 'QUEUED'],
  ['pause_short', (c) => { c.pauseLeftMs = c.needMs - 1; }, 'PAUSE_LEFT'],
  ['malformed', (c) => { c.locks = null; }, 'MALFORMED_EVIDENCE'],
].map((entry) => Object.freeze(entry)));
function runInterruptionControls() {
  return INTERRUPTION_CONTROLS.map(([name, mutate, expected]) => {
    const input = syntheticInterruption();
    let mutated = true;
    try { mutate(input); } catch { mutated = false; }
    const verdict = interruptionReady(input);
    return { name, expected, held: mutated && (expected === null ? verdict.ok
      : !verdict.ok && verdict.reasons.includes(expected)) };
  });
}

/** What the replay does NOT show, recorded with its verdict. */
const REPLAY_LIMITS = Object.freeze([
  'verifies_ownership_history_sentinels_receipt_row_and_schema_digest_only',
  'does_not_recompute_the_table_digest_inside_the_starter',
  'cannot_detect_data_only_drift_after_the_commit',
  'one_replay_on_one_fixture_not_a_restart_or_failover',
]);
/**
 * THE REPLAY, BOUND TO THE VERIFIED EFFECTS: a VERIFY decision that verified
 * the receipt, rolled back, within its caps, that read in its own
 * transaction exactly the receipt row the observer verified, and computed
 * exactly the schema digest the observer verified; the database unchanged.
 */
function replayBound({ run, verified, unchanged, elapsedMs }) {
  const reasons = new Set();
  const flag = (condition, reason) => { if (!condition) reasons.add(reason); };
  try {
    flag(run.decision === 'VERIFY' && run.verify === 'NOOP_VERIFIED', 'DECISION');
    flag(run.rolledBack === 'rolled_back', 'ROLLED_BACK');
    flag(Array.isArray(run.state.receiptRows) && run.state.receiptRows.length === 1
      && canonical(sortedPairs(run.state.receiptRows[0])) === canonical(sortedPairs(verified.row)), 'RECEIPT_ROW');
    flag(typeof run.verifyDigest === 'string' && run.verifyDigest === verified.schemaDigest, 'SCHEMA_DIGEST');
    flag(unchanged === true, 'UNCHANGED');
    flag(Number.isFinite(elapsedMs) && elapsedMs <= STARTER_CAP_MS && Number.isFinite(run.endedAtMs)
      && Number.isFinite(run.beganAtMs) && run.endedAtMs - run.beganAtMs <= HOLD_BUDGET_MS, 'ELAPSED');
  } catch {
    reasons.add('MALFORMED_EVIDENCE');
  }
  return { ok: reasons.size === 0, reasons: [...reasons].sort(byPath), limits: REPLAY_LIMITS };
}
const syntheticReplay = () => {
  const row = { ...syntheticReceiptInput().receipt };
  return { run: { decision: 'VERIFY', verify: 'NOOP_VERIFIED', rolledBack: 'rolled_back',
    state: { receiptRows: [{ ...row }] }, verifyDigest: row.schema_digest, beganAtMs: 1_000, endedAtMs: 2_000 },
  verified: { row, schemaDigest: row.schema_digest }, unchanged: true, elapsedMs: 1_500 };
};
const REPLAY_CONTROLS = Object.freeze([
  ['known_good', () => {}, null],
  ['applied_again', (c) => { c.run.decision = 'APPLY'; }, 'DECISION'],
  ['drift_refused', (c) => { c.run.verify = 'REFUSED_DRIFT'; }, 'DECISION'],
  ['not_rolled_back', (c) => { c.run.rolledBack = 'timeout'; }, 'ROLLED_BACK'],
  ['other_row', (c) => { c.run.state.receiptRows[0].table_digest = ZEROS; }, 'RECEIPT_ROW'],
  ['other_schema', (c) => { c.run.verifyDigest = ZEROS; }, 'SCHEMA_DIGEST'],
  ['changed_database', (c) => { c.unchanged = false; }, 'UNCHANGED'],
  ['over_cap', (c) => { c.elapsedMs = STARTER_CAP_MS + 1; }, 'ELAPSED'],
  ['malformed', (c) => { c.run.state = null; }, 'MALFORMED_EVIDENCE'],
].map((entry) => Object.freeze(entry)));
function runReplayControls() {
  return REPLAY_CONTROLS.map(([name, mutate, expected]) => {
    const input = syntheticReplay();
    let mutated = true;
    try { mutate(input); } catch { mutated = false; }
    const verdict = replayBound(input);
    return { name, expected, held: mutated && (expected === null ? verdict.ok
      : !verdict.ok && verdict.reasons.includes(expected)) };
  });
}

/** One backend's locks, summarised: tables per granted mode, and counts of the rest. Values are catalog names. */
function summarizeLocks(rows) {
  const byMode = {};
  let uncommitted = 0;
  let waiting = 0;
  let other = 0;
  for (const row of rows) {
    if (!row.granted) waiting += 1;
    if (row.locktype !== 'relation') { other += 1; continue; }
    if (row.target === '#uncommitted') { uncommitted += 1; continue; }
    if (!row.target.startsWith('public.')) { other += 1; continue; }
    (byMode[row.mode] ??= []).push(row.target);
  }
  for (const mode of Object.keys(byMode)) byMode[mode].sort(byPath);
  return { relations: Object.fromEntries(sortedPairs(byMode)), uncommitted, waiting, other };
}

/**
 * THE TRANSITION GUARD (8cd6b435), before every create, deploy, attempt,
 * write and drop of an owned database. Seven separately named conditions;
 * every failed one is listed:
 *   TARGET     exactly the expected owned database (slot, name, OID, URL),
 *              whose name carries that slot's prefix; never the job database
 *              and never the other slot's database;
 *   OWNERSHIP  the catalog read just now (by name OR OID): exactly the
 *              expected owned databases exist, never two, no other prefixed;
 *   PROCESS    no owned Prisma group alive;
 *   BUDGET     the work time left covers this transition's minimum;
 *   CLEANUP    nothing earlier is left unreleased (the reference's client
 *              and database before any trial step; any open auxiliary
 *              transaction or earlier extension session before an attempt);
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
    flag(state.processes.alive === 0, 'PROCESS');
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

/** The guard's controls, each applied to both SYNTHETIC known-good guard states (create and act). */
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
  ['budget_short', (c) => { c.budget.leftMs = c.budget.needMs - 1; }, 'BUDGET'],
  ['cleanup_reference_client_open', (c) => { c.cleanup.unreleased = ['reference_client']; }, 'CLEANUP'],
  ['cleanup_reference_drop_failed', (c) => { c.cleanup.unreleased = ['reference_database']; }, 'CLEANUP'],
  ['cleanup_auxiliary_transaction_open', (c) => { c.cleanup.unreleased = ['holder_transaction']; }, 'CLEANUP'],
  ['prior_failure', (c) => { c.failure = 'HAW70_ATOMIC_CONTROL'; }, 'FAILURE'],
  ['role_confusion_current_user', (c) => { c.session.current_user_name = 'postgres'; }, 'ROLE'],
  ['role_confusion_session_user', (c) => { c.session.session_user_name = 'postgres'; }, 'ROLE'],
  ['role_confusion_session_database', (c) => {
    c.session.database_name = c.expectedSessionDatabase === REGISTERED_DATABASE ? c.other.name : REGISTERED_DATABASE;
  }, 'ROLE'],
  ['role_confusion_cluster_roles_changed', (c) => { c.roles.now.roles = ZEROS; }, 'ROLE'],
  ['malformed', (c) => { c.target = null; }, 'MALFORMED_EVIDENCE'],
].map((entry) => Object.freeze(entry)));

/** Two synthetic guard states, from constants only: a trial creation and a trial action. */
function syntheticGuardStates() {
  const name = `${TRIAL_PREFIX}100000_1_${'0'.repeat(16)}`;
  const other = `${REFERENCE_PREFIX}100000_1_${'1'.repeat(16)}`;
  const roles = { roles: syntheticDigest('roles'), role_settings: syntheticDigest('role_settings'),
    server_settings: syntheticDigest('server_settings') };
  const common = (phase) => ({ transition: `synthetic_trial_${phase}`,
    target: { slot: 'trial', name, oid: phase === 'act' ? '16384' : null, url: `${REGISTERED_BASE}${name}` },
    expected: { slot: 'trial', name, oid: phase === 'act' ? '16384' : null, url: `${REGISTERED_BASE}${name}` },
    other: { name: other, oid: '16385' },
    catalog: phase === 'act' ? { reference: 0, trial: 1, prefixed: 1 } : { reference: 0, trial: 0, prefixed: 0 },
    expectedCatalog: phase === 'act' ? { reference: 0, trial: 1 } : { reference: 0, trial: 0 },
    processes: { alive: 0 }, budget: { leftMs: 60_000, needMs: MINIMUM_TRANSITION_WORK_MS },
    cleanup: { unreleased: [] }, failure: null,
    session: { database_name: phase === 'act' ? name : REGISTERED_DATABASE, current_user_name: REGISTERED_ROLE,
      session_user_name: REGISTERED_ROLE },
    expectedSessionDatabase: phase === 'act' ? name : REGISTERED_DATABASE,
    roles: { before: { ...roles }, now: { ...roles } } });
  return [common('create'), common('act')];
}
/** Each synthetic state must pass; each control, applied to each, must be refused under its own reason. */
function runTransitionGuardControls() {
  const results = [];
  for (const state of syntheticGuardStates()) {
    const original = canonical(state);
    results.push({ name: `${state.transition}:known_good`, expected: null, held: transitionGuard(state).ok });
    for (const [name, mutate, expected] of TRANSITION_GUARD_CONTROLS) {
      const copy = structuredClone(state);
      let mutated = true;
      try { mutate(copy); } catch { mutated = false; }
      const verdict = transitionGuard(copy);
      results.push({ name: `${state.transition}:${name}`, expected,
        held: mutated && canonical(copy) !== original && !verdict.ok && verdict.reasons.includes(expected) });
    }
  }
  return results;
}

// ---------------------------------------------------------------------------
// 5f. ONE ADJUDICATOR. Every stage's observations -- prerequisites, every
// attempt, preservation, the comparison -- become ONE structured record
// through ONE pure judge per stage; the real run and the controls call the
// same judges. A record lists reasons in four kinds: `expectation` (an
// expected value this file wrote, or the reference, did not hold), `unusable`
// (an observation that cannot decide: an instrument, time, scope or
// provenance doubt), `falsified` (a measured property of the design that did
// not hold) and `divergent` (two valid sides differ). A stage's outcome takes
// the first non-empty kind in that order, so a finding is admitted only on
// usable observations. The verdict is decided ONCE, by `adjudicate`, at the
// end: the cleanup record first, then the first stage that did not pass, then
// every REQUIRED stage in order, reached and passed, and the flow done.
// ---------------------------------------------------------------------------

const PROVED_OUTCOME = 'PROVED_ON_FIXTURE_NOT_A_ROLLOUT_PROOF';
const REQUIRED_STAGES = Object.freeze([
  'synthetic_controls_before_any_database_step', 'context_and_source', 'installed_error_class_controls',
  'stage_and_plan', 'service_identity', 'reference_released', 'reference_baseline', 'reference_candidate',
  'reference_admission', 'reference_dropped_before_trial', 'trial_released', 'trial_baseline',
  'bounded_conflict_refusal', 'first_full_apply_reached_receipt', 'client_loss_before_commit_left_nothing',
  'old_first_start_after_client_loss', 'second_full_apply_reached_receipt',
  'competing_start_refused_without_ownership', 'commit_with_lost_acknowledgement_observed',
  'receipt_verified_independently', 'old_first_start_after_commit', 'replay_bound_to_verified_effects',
  'repeat_validation', 'required_outcomes_on_each_side', 'comparison',
]);
const RECORD_KINDS = Object.freeze(['expectation', 'unusable', 'falsified', 'divergent']);
const KIND_OUTCOME = Object.freeze({ expectation: 'INVALID', unusable: 'INVALID', falsified: 'FALSIFIED',
  divergent: 'DIVERGENCE' });
/** A reason as a record carries it: upper case, digits and underscores only. */
const reasonOf = (text) => String(text).toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'UNNAMED';
/** The one record shape; reasons de-duplicated and sorted, `values` kept for the evidence only. */
function stageRecord(stage, kinds = {}, values = null) {
  const record = { stage, values };
  for (const kind of RECORD_KINDS) record[kind] = [...new Set((kinds[kind] ?? []).map(reasonOf))].sort(byPath);
  return record;
}
/** One record's outcome: PASS, or the first non-empty kind's outcome. A malformed record is INVALID. */
function adjudicateStage(record) {
  const malformed = { outcome: 'INVALID', kind: 'unusable', reasons: ['MALFORMED_STAGE_RECORD'] };
  try {
    if (record === null || typeof record !== 'object' || typeof record.stage !== 'string'
      || !/^[a-z0-9_]+$/.test(record.stage)) return malformed;
    for (const kind of RECORD_KINDS) {
      if (!Array.isArray(record[kind]) || !record[kind].every((reason) => typeof reason === 'string'
        && /^[A-Z0-9_]+$/.test(reason))) return malformed;
    }
    for (const kind of RECORD_KINDS) {
      if (record[kind].length > 0) return { outcome: KIND_OUTCOME[kind], kind, reasons: [...record[kind]] };
    }
    return { outcome: 'PASS', kind: null, reasons: [] };
  } catch {
    return malformed;
  }
}
/**
 * THE VERDICT, once: a cleanup problem makes the run INVALID whatever was
 * found; else the first stage that did not pass decides; else every REQUIRED
 * stage must be present, in order, and the flow done, for
 * PROVED_ON_FIXTURE_NOT_A_ROLLOUT_PROOF.
 */
function adjudicate({ records, cleanup, done }) {
  const verdict = (outcome, stage, kind, reasons) => ({ outcome, stage, kind, reasons });
  try {
    if (cleanup === null || typeof cleanup !== 'object' || cleanup.stage !== 'cleanup') {
      return verdict('INVALID', 'cleanup', 'unusable', ['MALFORMED_CLEANUP_RECORD']);
    }
    const cleaned = adjudicateStage(cleanup);
    if (cleaned.outcome !== 'PASS') return verdict('INVALID', 'cleanup', cleaned.kind, cleaned.reasons);
    if (!Array.isArray(records)) return verdict('INVALID', null, 'unusable', ['MALFORMED_RECORDS']);
    for (const record of records) {
      const judged = adjudicateStage(record);
      if (judged.outcome !== 'PASS') {
        return verdict(judged.outcome, typeof record?.stage === 'string' ? record.stage : null, judged.kind,
          judged.reasons);
      }
    }
    const names = records.map((record) => record.stage);
    const last = names.length > 0 ? names[names.length - 1] : null;
    if (names.length !== REQUIRED_STAGES.length || names.some((name, index) => name !== REQUIRED_STAGES[index])) {
      return verdict('INVALID', last, 'unusable', ['STAGES_INCOMPLETE']);
    }
    if (done !== true) return verdict('INVALID', last, 'unusable', ['NOT_DONE']);
    return verdict(PROVED_OUTCOME, null, null, []);
  } catch {
    return verdict('INVALID', null, 'unusable', ['MALFORMED_RECORDS']);
  }
}

// -- Shared pieces of the judges.
/** Names whose check is not exactly `true`, sorted: a malformed check fails. */
const failingOf = (checks) => Object.keys(checks ?? {}).filter((name) => checks[name] !== true).sort(byPath);
/** A wait that ended by its deadline with its condition holding; a late success is not one. */
const waitedInTime = (poll) => poll !== null && typeof poll === 'object' && poll.ok === true && poll.late === false;
/** The lock bound in force for the operation at `seq`: the last applied clamp before it. */
function governingLockMs(ops, seq) {
  for (let index = seq - 1; index >= 0; index -= 1) {
    const op = ops[index];
    if (op.kind === 'clamp' && op.outcome === 'ok' && op.clamp?.applied === true) return op.clamp.lockMs;
  }
  return Number.NaN;
}
/** The guarantee as accounted (holdAudit): a sent override is the design's; anything else is the instrument's. */
function auditInto(ops, unusable, falsified) {
  const audit = holdAudit(ops);
  if (audit.ok) return audit;
  if (audit.reason === 'OVERRIDE' && audit.kind === 'statement') falsified.push('HOLD_OVERRIDE');
  else unusable.push(`HOLD_AUDIT_${audit.reason}`);
  return audit;
}
/** The OBSERVED hold, from sending BEGIN to observing the end: an upper bound; above the budget it decides nothing. */
function observedHold(run, endMs, unusable) {
  const ms = endMs - run.beganAtMs;
  if (!(Number.isFinite(ms) && ms >= 0 && ms <= HOLD_BUDGET_MS)) unusable.push('HOLD_OBSERVED_EXCEEDED');
  return ms;
}
/**
 * THE ONE ADMISSION RULE for every run a judge consumes -- paused, failed,
 * refused or verified, real or scripted -- applied FIRST and never skipped by
 * an outcome: the run carries its own start and the absolute monotonic
 * deadline its recorder enforced, both finite, the deadline no later than
 * `capMs` after the start; every operation it SENT ended by that deadline,
 * and so did the run (a paused run ends with its last operation); and its end
 * is within `capMs` of its start. For a starter (`hold`), also the OBSERVED
 * hold from sending BEGIN to `holdEndMs` (by default that same end) within
 * HOLD_BUDGET_MS, and the operations' audit (auditInto). Missing, malformed
 * or late evidence is `unusable`, which outranks every finding: a finding or
 * a success stands only on evidence that was on time.
 */
function admitRun(run, options, unusable, falsified) {
  const { capMs, prefix } = options;
  const holdEndMs = options.holdEndMs ?? null;
  const ops = Array.isArray(run.ops) ? run.ops : [];
  const sent = ops.filter((op) => op?.sent === true);
  const endMs = run.endedAtMs ?? (sent.length > 0 ? sent[sent.length - 1].endedMs : Number.NaN);
  const { startedAtMs, deadlineMs } = run;
  if (!([startedAtMs, deadlineMs, endMs].every(Number.isFinite) && startedAtMs <= deadlineMs
    && deadlineMs - startedAtMs <= capMs)) {
    unusable.push(`${prefix}_TIME_MALFORMED`);
  } else {
    if (!(endMs <= deadlineMs && sent.every((op) => Number.isFinite(op.endedMs) && op.endedMs <= deadlineMs))) {
      unusable.push(`${prefix}_LATE`);
    }
    if (!(endMs - startedAtMs <= capMs)) unusable.push(`${prefix}_OVER_CAP`);
  }
  const admitted = { startedAtMs, deadlineMs, endMs, elapsedMs: endMs - startedAtMs, holdMs: null, audit: null };
  if (options.hold === false) return admitted;
  return { ...admitted, holdMs: observedHold(run, holdEndMs ?? endMs, unusable),
    audit: auditInto(ops, unusable, falsified) };
}
/** The commit's two reads, each by the observation's deadline (readAllBy): the receipt, then the key's holders. */
const commitReads = (readReceipt, readHolders) => [['receipt', readReceipt], ['holders', readHolders]];
/** The commit observed: BOTH reads complete in time, the receipt visible and no holder of the key. */
const commitObserved = (value) => value?.complete === true && value.values.receipt?.table === true
  && Array.isArray(value.values.holders) && value.values.holders.length === 0;
/**
 * EVERY INCOMING REQUEST, its elapsed time enforced: settled; within
 * INCOMING_CAP_MS of being issued; when it was queued behind the extension,
 * settled no earlier than the release could start (`from`) and no later than
 * INCOMING_RELEASE_MS after the end was observed (`by`); and its label
 * measured. A measured wrong label is a finding; anything else cannot decide.
 */
function incomingInto(entries, { from, by }, prefix, unusable, falsified) {
  const elapsed = [];
  for (const entry of entries) {
    const name = `${prefix}_INCOMING_${reasonOf(entry.name)}`;
    if (!Number.isFinite(entry.settledMs)) {
      unusable.push(`${name}_UNSETTLED`);
      elapsed.push({ name: entry.name, elapsedMs: null, label: 'unsettled' });
      continue;
    }
    const ms = entry.settledMs - entry.issuedMs;
    elapsed.push({ name: entry.name, elapsedMs: ms, label: entry.label });
    if (!(Number.isFinite(ms) && ms >= 0 && ms <= INCOMING_CAP_MS)) unusable.push(`${name}_OVER_CAP`);
    if (entry.queued === true) {
      if (!(Number.isFinite(from) && entry.settledMs >= from)) unusable.push(`${name}_SETTLED_BEFORE_RELEASE`);
      if (!(Number.isFinite(by) && entry.settledMs <= by)) unusable.push(`${name}_NOT_RELEASED`);
    }
    if (entry.label === entry.expected) continue;
    const code = typeof entry.label === 'string' && entry.label.startsWith('reject|') ? entry.label.split('|')[1]
      : null;
    const measured = (typeof entry.label === 'string' && entry.label.startsWith('ok|'))
      || (code !== null && !harnessFailure(code));
    if (measured) falsified.push(name);
    else unusable.push(`${name}_UNMEASURED`);
  }
  return elapsed;
}

/**
 * EVERY REQUIRED OUTCOME OF ONE SIDE, judged on the raw values read, never
 * on a pass/fail the reader computed: the fixture read back, the scoped
 * reads, the legacy writer, and after the 20 the legacy values PRESERVED
 * (every baseline table restricted to its baseline columns, equal to its own
 * baseline digest, table for table), the backfill, the anchor, the
 * sequences, the view and the effective state. A value that cannot be read
 * as expected is malformed, never a pass.
 */
const preserved = (before, now) => {
  const names = Object.keys(before).sort(byPath);
  return names.length > 0 && Object.keys(now).length === names.length
    && names.every((name) => typeof before[name] === 'string' && now[name] === before[name]);
};
function requiredVerdict(stage, observed) {
  const checks = {};
  const malformed = [];
  const check = (name, compute) => {
    try { checks[name] = compute() === true; } catch { malformed.push(name); }
  };
  for (const entry of FIXTURE_READBACK) {
    check(`fixture_${entry.name}`, () => exactly(observed.fixture[entry.name], entry.expected));
  }
  check('scoped_snapshot_read', () => observed.scopedSnapshot === SCOPED_SNAPSHOT_READ.expected);
  check('scoped_tenant_read', () => observed.scopedTenant === SCOPED_TENANT_READ.expected);
  check('legacy_writer', () => exactly(observed.writer, { label: LEGACY_WRITER_EXPECTED, rolledBack: 'rolled_back' }));
  if (stage === 'after') {
    check('legacy_values_preserved', () => preserved(observed.legacy.before, observed.legacy.now));
    check('fixture_untagged', () => observed.after.untagged === FIXTURE_UNTAGGED_AFTER.expected);
    check('backfill', () => exactly(observed.after.backfill, EXPECTED_BACKFILL));
    check('anchor', () => exactly(observed.after.anchor, EXPECTED_ANCHOR));
    check('sequence_properties', () => exactly(observed.after.sequenceProperties, EXPECTED_SEQUENCES));
    check('sequence_state', () => exactly(observed.after.sequenceState, EXPECTED_SEQUENCE_STATE));
    check('view_shape', () => exactly(observed.after.viewShape, EXPECTED_VIEW_SHAPE));
    check('effective_state', () => exactly(observed.after.effectiveState, EXPECTED_EFFECTIVE_AFTER));
  }
  return { failing: failingOf(checks), malformed: malformed.sort(byPath) };
}
/** The behaviour probes' final sequence state, from the expected state and each probe's declared advance. */
const expectedBehaviourFinal = () => ({ invalidations: `${consumedOf(EXPECTED_SEQUENCE_STATE.invalidations)
  + BEHAVIOUR_PROBES.reduce((sum, probe) => sum + probe.sequence, 0)}|true`,
observations: EXPECTED_SEQUENCE_STATE.observations });
/** One side's behaviour: wrong steps are `failing`; an unreadable observation is `malformed`. */
function behaviourChecks(behaviour) {
  try {
    const verdict = behaviourVerdict(behaviour.observed);
    const failing = verdict.failing.filter((name) => !name.startsWith('#'));
    const malformed = verdict.failing.filter((name) => name.startsWith('#'));
    if (!exactly(behaviour.final, expectedBehaviourFinal())) failing.push('final_sequence_state');
    return { failing, malformed };
  } catch {
    return { failing: [], malformed: ['#malformed'] };
  }
}
/** The receipt's clear definitions, as RECEIPT_EXPECTED states them: a static derivation of PG16's deparse. */
const expectedReceiptDefinitions = () => ({
  defaults: Object.fromEntries(RECEIPT_EXPECTED.filter((entry) => entry.kind === 'a')
    .map((entry) => [entry.key.slice(RECEIPT_SCHEMA.length + 1), entry.text])),
  indexes: Object.fromEntries(RECEIPT_EXPECTED.filter((entry) => entry.kind === 'i')
    .map((entry) => [entry.key.slice(RECEIPT_SCHEMA.length + 1), entry.text])),
  constraints: Object.fromEntries(RECEIPT_EXPECTED.filter((entry) => entry.kind === 'k')
    .map((entry) => [entry.key.split('|')[3], entry.text])),
});

// -- The judges, one per stage: observations in, reasons out; no I/O.
/** Prerequisites as named checks: an expectation of this file's, or an instrument condition. */
const judgeChecks = (obs) => ({ expectation: failingOf(obs.expectation), unusable: failingOf(obs.unusable),
  values: obs.values ?? null });
/** Control sets: every set complete and every control held, or the expectation failed. */
const judgeControls = (obs) => {
  const expectation = obs.sets.length === 0 ? ['CONTROL_SETS_EMPTY'] : [];
  for (const set of obs.sets) {
    if (!(set.count === set.expected && set.held === set.count)) expectation.push(`CONTROL_${set.name}`);
  }
  return { expectation, values: { sets: obs.sets.map(({ name, count, held, failed }) => ({ name, count, held,
    failed })) } };
};
/** Required outcomes: the reference's are expectations; the trial's baseline cannot decide; after it, findings. */
const judgeRequired = (side, stage, obs) => {
  const label = side === 'reference' ? `REFERENCE_${stage}` : stage === 'baseline' ? 'TRIAL_BASELINE' : 'REQUIRED';
  // Not read (its deploy did not complete): its own checks decide, never a read that could not run.
  if (obs.required === null) {
    return { expectation: failingOf(obs.expectation), unusable: [...failingOf(obs.unusable), `${label}_UNREAD`] };
  }
  const verdict = requiredVerdict(stage, obs.required);
  const named = verdict.failing.map((name) => `${label}_${name}`);
  const kinds = { expectation: failingOf(obs.expectation), unusable: [...failingOf(obs.unusable),
    ...verdict.malformed.map((name) => `${label}_${name}_MALFORMED`)] };
  if (side === 'reference') kinds.expectation.push(...named);
  else if (stage === 'baseline') kinds.unusable.push(...named);
  else kinds.falsified = named;
  return { ...kinds, values: { failing: verdict.failing, malformed: verdict.malformed } };
};
const judgeReferenceAdmission = (obs) => {
  const behaviour = behaviourChecks(obs.behaviour);
  return { expectation: [...failingOf(obs.admitted).map((name) => `REFERENCE_${name}`),
    ...behaviour.failing.map((name) => `REFERENCE_BEHAVIOUR_${name}`)],
  unusable: behaviour.malformed.map((name) => `REFERENCE_BEHAVIOUR_${name}`) };
};
/**
 * CONTENTION: a finding only from a usable refusal. Usable: the extension's
 * own statement at CONTENTION_EXPECTED refused by the SERVER with 55P03 and
 * rolled back; its wait behind the holder and the incoming requests' wait
 * behind it each observed in time; at least one server-side lock-wait sample;
 * the auxiliary rollbacks and the close clean. Then the ACTUAL wait is
 * judged against the governing clamp's lock bound: the server's own samples
 * above it (plus slack) falsify the bound; a client-observed duration above
 * it with no such sample is lag or unobserved, and decides nothing.
 */
function judgeContention(obs) {
  const unusable = [];
  const falsified = [];
  const { run } = obs;
  if (run === null || run === undefined) return { unusable: ['CONTENTION_STARTER_NOT_SETTLED'] };
  const admitted = admitRun(run, { capMs: STARTER_CAP_MS, prefix: 'CONTENTION' }, unusable, falsified);
  const failure = run.failure ?? {};
  if (!(run.pid === obs.extPid && run.decision === 'APPLY' && run.status === 'failed')) {
    unusable.push('CONTENTION_STARTER_SHAPE');
  }
  if (!(failure.by === 'operation' && failure.kind === 'statement' && failure.origin === 'server'
    && failure.code === 'sqlstate_55P03' && failure.migration === CONTENTION_EXPECTED.migration
    && failure.statement === CONTENTION_EXPECTED.statement)) unusable.push('CONTENTION_REFUSAL_SHAPE');
  if (run.rolledBack !== 'rolled_back') unusable.push('CONTENTION_NOT_ROLLED_BACK');
  if (!waitedInTime(obs.waiting)) unusable.push('CONTENTION_WAIT_UNOBSERVED');
  if (!waitedInTime(obs.queued)) unusable.push('CONTENTION_QUEUE_UNOBSERVED');
  const samples = (obs.lockWaits ?? []).filter((value) => Number.isFinite(value) && value >= 0);
  if (samples.length === 0) unusable.push('CONTENTION_LOCK_WAIT_UNSAMPLED');
  if (!(obs.rollbacks?.writer === 'rolled_back' && obs.rollbacks?.holder === 'rolled_back')) {
    unusable.push('CONTENTION_ROLLBACKS');
  }
  if (obs.closed !== true) unusable.push('CONTENTION_CLOSE');
  const op = Number.isInteger(failure.seq) ? run.ops[failure.seq] : undefined;
  const lockMs = op === undefined ? Number.NaN : governingLockMs(run.ops, failure.seq);
  const opMs = op === undefined ? Number.NaN : op.endedMs - op.startedMs;
  if (!Number.isFinite(lockMs) || !Number.isFinite(opMs)) unusable.push('CONTENTION_WAIT_UNMEASURED');
  const serverMaxMs = samples.length > 0 ? Math.max(...samples) : null;
  const bound = lockMs + SERVER_TIMER_SLACK_MS;
  if (serverMaxMs !== null && Number.isFinite(bound) && serverMaxMs > bound) {
    falsified.push('CONTENTION_WAIT_UNBOUNDED');
  } else if (Number.isFinite(opMs) && Number.isFinite(bound) && opMs > bound + COMPETITOR_LAG_MS) {
    unusable.push('CONTENTION_WAIT_INCONCLUSIVE');
  }
  const incoming = incomingInto(obs.incoming, { from: op?.startedMs, by: run.endedAtMs + INCOMING_RELEASE_MS },
    'CONTENTION', unusable, falsified);
  if (typeof obs.unchanged !== 'boolean') unusable.push('CONTENTION_STATE_UNREAD');
  else if (!obs.unchanged) falsified.push('CONTENTION_LEFT_STATE');
  return { unusable, falsified, values: { lockMs, opMs, serverMaxMs, samples: samples.length, incoming,
    admitted } };
}
/** THE OLD-FIRST START: NO_PENDING with the ledger unchanged; a refusal or a history write is a finding. */
function judgeOldStart(obs) {
  const unusable = [];
  const falsified = [];
  if (obs === null || obs === undefined) return { unusable: ['OLD_START_NOT_RUN'], falsified };
  if (obs.quiet !== true) unusable.push('OLD_START_NOT_QUIET');
  if (obs.group !== 'gone') unusable.push('OLD_START_LEFTOVER');
  if (typeof obs.classification !== 'string') unusable.push('OLD_START_UNCLASSIFIED');
  else if (obs.classification.startsWith('REFUSED')) falsified.push('OLD_START_REFUSED');
  else if (obs.classification !== 'NO_PENDING') unusable.push('OLD_START_UNRELATED');
  if (typeof obs.historyUnchanged !== 'boolean') unusable.push('OLD_START_HISTORY_UNREAD');
  else if (!obs.historyUnchanged) falsified.push('HISTORY_WRITE');
  return { unusable, falsified,
    values: { classification: obs.classification, historyUnchanged: obs.historyUnchanged } };
}
/**
 * A FULL APPLY, admitted first (admitRun) whatever its outcome: paused with
 * its shape exact and its anchor as required; or failed. A failure is
 * classified from its own operation: INVALID causes decide nothing; a
 * MEASURED one is a finding only with the run admitted (on time, its hold
 * observed within the budget, its operations audited) and its rollback, the
 * session's close, the state after it and the old start after it all
 * observed.
 */
function judgeApplied(obs) {
  const unusable = [];
  const falsified = [];
  const { run } = obs;
  if (run === null || run === undefined) return { unusable: ['STARTER_NOT_SETTLED'] };
  const admitted = admitRun(run, { capMs: STARTER_CAP_MS, prefix: 'STARTER' }, unusable, falsified);
  if (run.pid !== obs.extPid) unusable.push('STARTER_SESSION');
  if (run.status === 'failed') {
    const classified = classifyStarterFailure(run.failure);
    const cause = `STARTER_${classified.cause}`;
    const values = { failure: run.failure, class: classified.class, cause: classified.cause,
      rolledBack: run.rolledBack, admitted };
    if (classified.class !== 'MEASURED') return { unusable: [...unusable, cause], falsified, values };
    if (run.rolledBack !== 'rolled_back') unusable.push('STARTER_NOT_ROLLED_BACK');
    const after = obs.afterFailure;
    if (after === null || after === undefined) {
      unusable.push('STARTER_FAILURE_UNOBSERVED');
    } else {
      if (after.closed !== true) unusable.push('STARTER_CLOSE');
      if (typeof after.unchanged !== 'boolean') unusable.push('STARTER_STATE_UNREAD');
      else if (!after.unchanged) falsified.push('FAILED_ATTEMPT_LEFT_EFFECTS');
      const old = judgeOldStart(after.oldStart);
      unusable.push(...old.unusable);
      falsified.push(...old.falsified);
    }
    falsified.push(cause);
    return { unusable, falsified, values };
  }
  if (run.status !== 'paused') {
    return { unusable: [...unusable, `STARTER_STATUS_${run.status}`], falsified, values: { admitted } };
  }
  const { shape } = obs;
  if (!(run.decision === 'APPLY' && run.probes.length === shape.probes && run.probes.every((entry) => entry.held)
    && run.sent === shape.sent && run.envelopeBound === shape.envelopeBound
    && run.boundaries.length === shape.migrations && run.statementsPerMigration.length === shape.migrations
    && run.anchor !== null && run.receipt !== null && run.pause?.applied === true)) unusable.push('APPLY_SHAPE');
  if (!exactly(run.anchor, EXPECTED_ANCHOR)) falsified.push('ANCHOR_IN_TRANSACTION');
  return { unusable, falsified, values: { admitted, pause: run.pause } };
}
/**
 * A LOSS OR A COMMIT just before which the extension was ready (paused,
 * owning, holding, receipt invisible, requests queued in time); after which
 * the end was observed IN TIME (a late commit or backend exit decides
 * nothing), the owner key free, no client error before the loss, the writer
 * rolled back, the observed hold within the budget, every incoming request
 * settled in time and released; for the loss, the state unchanged.
 */
function judgeInterrupt(kind, obs) {
  const prefix = kind === 'loss' ? 'CLIENT_LOSS' : 'COMMIT';
  const unusable = [];
  const falsified = [];
  const { run } = obs;
  if (!(run !== null && run !== undefined && run.status === 'paused' && run.pid === obs.extPid)) {
    return { unusable: [`${prefix}_RUN`] };
  }
  // Admitted first: the hold observed from BEGIN to the end observed after the interruption.
  const admitted = admitRun(run, { capMs: STARTER_CAP_MS, prefix, holdEndMs: obs.endObservedMs ?? null }, unusable,
    falsified);
  const ready = obs.ready?.ok === true && waitedInTime(obs.queued);
  if (obs.ready?.ok !== true) {
    unusable.push(`${prefix}_NOT_READY`,
      ...(obs.ready?.reasons ?? []).map((reason) => `${prefix}_NOT_READY_${reason}`));
  }
  if (!waitedInTime(obs.queued)) unusable.push(`${prefix}_QUEUE_UNOBSERVED`);
  // Not ready: nothing was interrupted, so nothing after it was observed.
  if (!ready) return { unusable, falsified, values: { ready: obs.ready ?? null, admitted } };
  if (kind === 'commit') {
    if (obs.written !== 'ok') unusable.push('COMMIT_NOT_WRITTEN');
    if (!waitedInTime(obs.committed)) unusable.push('COMMIT_UNOBSERVED');
  }
  if (!waitedInTime(obs.gone)) unusable.push(`${prefix}_BACKEND_NOT_GONE`);
  if (obs.holdersAfter !== 0) unusable.push(`${prefix}_OWNER_HELD_AFTER`);
  if (obs.errorsBeforeLoss !== 0) unusable.push(`${prefix}_CLIENT_ERRORS`);
  if (obs.writerRollback !== 'rolled_back') unusable.push(`${prefix}_WRITER_ROLLBACK`);
  const incoming = incomingInto(obs.incoming, { from: obs.interruptAtMs, by: obs.endObservedMs + INCOMING_RELEASE_MS },
    prefix, unusable, falsified);
  if (kind === 'loss') {
    if (typeof obs.unchanged !== 'boolean') unusable.push('CLIENT_LOSS_STATE_UNREAD');
    else if (!obs.unchanged) falsified.push('CLIENT_LOSS_LEFT_EFFECTS');
  }
  return { unusable, falsified, values: { admitted, incoming, ready: obs.ready } };
}
/**
 * THE COMPETITOR, a finding only with OVERLAP PROVEN: the observer saw the
 * extension's backend alone holding the key, idle in the SAME open
 * transaction (one transaction start), in a read that ended before the
 * competitor's first operation and again in one that started after its
 * last; an advisory transaction lock is held until that transaction ends.
 * The actual wait is the blocking request's own operation, within its lock
 * wait and the lag allowance; the whole path within its cap. Both runs are
 * admitted first (admitRun), on ONE shared deadline: the refused starter is
 * a starter like any other, its hold and audit included.
 */
function judgeCompetitor(obs) {
  const unusable = [];
  const falsified = [];
  const { starter, blocking, before, after } = obs;
  if (!(Number.isFinite(obs.pauseLeftMs) && obs.pauseLeftMs >= COMPETITOR_PAUSE_NEED_MS)) {
    return { unusable: ['COMPETITOR_PAUSE_SHORT'], values: { pauseLeftMs: obs.pauseLeftMs } };
  }
  if (starter === null || starter === undefined || blocking === null || blocking === undefined) {
    return { unusable: ['COMPETITOR_NOT_SETTLED'] };
  }
  const admittedStarter = admitRun(starter, { capMs: COMPETITOR_CAP_MS, prefix: 'COMPETITOR_STARTER' }, unusable,
    falsified);
  const admittedBlocking = admitRun(blocking, { capMs: COMPETITOR_CAP_MS, prefix: 'COMPETITOR_BLOCKING',
    hold: false }, unusable, falsified);
  if (starter.deadlineMs !== blocking.deadlineMs) unusable.push('COMPETITOR_DEADLINE_NOT_SHARED');
  const ops = [...starter.ops, ...blocking.ops];
  const first = ops.length > 0 ? Math.min(...ops.map((op) => op.startedMs)) : Number.NaN;
  const last = ops.length > 0 ? Math.max(...ops.map((op) => op.endedMs)) : Number.NaN;
  const held = (read) => Array.isArray(read?.holders) && read.holders.length === 1 && read.holders[0] === obs.extPid
    && read.session?.state === 'idle in transaction' && typeof read.session?.xactStartUs === 'string'
    && read.session.xactStartUs !== '';
  const overlap = held(before) && held(after) && before.session.xactStartUs === after.session.xactStartUs
    && Number.isFinite(first) && Number.isFinite(last) && before.readEndedMs <= first && last <= after.readStartedMs;
  if (!overlap) unusable.push('COMPETITOR_OVERLAP_UNPROVEN');
  if (!(obs.endedMs - obs.startedMs <= COMPETITOR_CAP_MS)) unusable.push('COMPETITOR_OVER_CAP');
  const owned = starter.state?.owned === true;
  if (!owned && !(starter.decision === 'REFUSED_HELD' && starter.rolledBack === 'rolled_back'
    && starter.failure === null)) unusable.push('COMPETITOR_STARTER_SHAPE');
  if (blocking.acquired === null || blocking.request === null) {
    unusable.push('COMPETITOR_REQUEST_UNOBSERVED');
  } else if (blocking.acquired === false) {
    const { origin, code, waitMs } = blocking.request;
    if (!(origin === 'server' && code === 'sqlstate_55P03' && waitMs >= COMPETITOR_LOCK_WAIT_MS - 100
      && waitMs <= COMPETITOR_LOCK_WAIT_MS + COMPETITOR_LAG_MS)) unusable.push('COMPETITOR_WAIT_INCONCLUSIVE');
  }
  if (blocking.rolledBack !== 'rolled_back') unusable.push('COMPETITOR_ROLLBACK');
  if (owned || blocking.acquired === true) falsified.push('COMPETING_OWNERSHIP');
  return { unusable, falsified, values: { overlap, elapsedMs: obs.endedMs - obs.startedMs,
    waitMs: blocking.request?.waitMs ?? null, decision: starter.decision, admittedStarter, admittedBlocking } };
}
/** THE RECEIPT, against effects the observer recomputed: definitions are this file's expectation; the rest findings. */
function judgeReceipt(obs) {
  const effects = receiptMatchesEffects(obs);
  const verdict = verifyReceipt({ receipt: obs.rows?.[0] ?? null, schemaDigest: obs.schemaDigest,
    sourceDigest: obs.sourceDigest });
  const expectation = exactly(obs.definitions, expectedReceiptDefinitions()) ? [] : ['RECEIPT_DEFINITIONS'];
  const unusable = effects.reasons.includes('MALFORMED_EVIDENCE') ? ['RECEIPT_MALFORMED'] : [];
  const falsified = unusable.length > 0 ? [] : effects.reasons.map((reason) => `RECEIPT_${reason}`);
  if (verdict !== 'NOOP_VERIFIED') falsified.push('RECEIPT_NOT_VERIFIED');
  if (!exactly(obs.privacy, EXPECTED_RECEIPT_PRIVACY)) falsified.push('RECEIPT_PRIVACY');
  return { expectation, unusable, falsified, values: { effects, verdict, rows: obs.rows?.length ?? null } };
}
/**
 * THE REPLAY, admitted first (admitRun) whether it failed or verified, then
 * bound to the verified effects; a refusal or another decision is a finding,
 * a doubt is not.
 */
function judgeReplay(obs) {
  const unusable = [];
  const falsified = [];
  const { run } = obs;
  if (run === null || run === undefined) return { unusable: ['REPLAY_NOT_SETTLED'] };
  const admitted = admitRun(run, { capMs: STARTER_CAP_MS, prefix: 'REPLAY' }, unusable, falsified);
  if (obs.closed !== true) unusable.push('REPLAY_CLOSE');
  if (run.failure !== null) {
    const classified = classifyStarterFailure(run.failure);
    if (run.rolledBack !== 'rolled_back') unusable.push('REPLAY_NOT_ROLLED_BACK');
    (classified.class === 'MEASURED' ? falsified : unusable).push(`REPLAY_${classified.cause}`);
    return { unusable, falsified, values: { failure: run.failure, ...classified, admitted } };
  }
  const bound = replayBound({ run, verified: obs.verified, unchanged: obs.unchanged, elapsedMs: obs.elapsedMs });
  for (const reason of bound.reasons) {
    (['DECISION', 'RECEIPT_ROW', 'SCHEMA_DIGEST', 'UNCHANGED'].includes(reason) ? falsified : unusable)
      .push(`REPLAY_${reason}`);
  }
  return { unusable, falsified, values: { bound, admitted } };
}
const judgeRepeat = (obs) => {
  const unusable = [];
  const falsified = [];
  if (obs.quiet !== true) unusable.push('TRIAL_NOT_QUIET');
  if (obs.stable !== true) unusable.push('TRIAL_UNSTABLE');
  if (obs.ledgerTable !== true) unusable.push('TRIAL_LEDGER_TABLE');
  if (typeof obs.historyUnchanged !== 'boolean' || typeof obs.historyOk !== 'boolean') {
    unusable.push('TRIAL_HISTORY_UNREAD');
  } else if (!(obs.historyUnchanged && obs.historyOk)) {
    falsified.push('HISTORY_WRITE');
  }
  return { unusable, falsified };
};
/** THE TRIAL'S REQUIRED OUTCOMES (the reference already met the same ones) and its behaviour: misses are findings. */
const judgeTrialRequired = (obs) => {
  const required = judgeRequired('trial', 'after', obs);
  const behaviour = behaviourChecks(obs.behaviour);
  return { unusable: [...required.unusable, ...behaviour.malformed.map((name) => `BEHAVIOUR_${name}`)],
    falsified: [...required.falsified, ...behaviour.failing.map((name) => `BEHAVIOUR_${name}`)],
    values: { required: required.values, behaviour } };
};
/** THE COMPARISON, between two sides that each passed alone: malformed or inconsistent input cannot decide. */
function judgeComparison(obs, { key }) {
  const comparison = compareTrial(obs.reference, obs.trial, key);
  const unusable = comparison.reasons.filter((reason) => ['MALFORMED_EVIDENCE', 'COMPONENTS_INCONSISTENT',
    'REFERENCE_HOLDS_RECEIPT'].includes(reason));
  const falsified = comparison.reasons.filter((reason) => reason === 'RECEIPT_OBJECTS');
  const divergent = comparison.reasons.filter((reason) => !unusable.includes(reason) && !falsified.includes(reason));
  const views = [obs.referenceAfter?.viewBodyMd5, obs.trialAfter?.viewBodyMd5];
  if (!views.every((view) => typeof view === 'string' && /^[0-9a-f]{32}$/.test(view))) {
    unusable.push('VIEW_BODY_UNREAD');
  }
  else if (views[0] !== views[1]) divergent.push('VIEW_BODY');
  const legacy = [obs.referenceAfter?.legacy, obs.trialAfter?.legacy];
  if (!legacy.every((digests) => digests !== null && typeof digests === 'object' && Object.keys(digests).length > 0)) {
    unusable.push('LEGACY_UNREAD');
  } else if (canonical(sortedPairs(legacy[0])) !== canonical(sortedPairs(legacy[1]))) {
    divergent.push('LEGACY');
  }
  return { unusable, falsified, divergent, values: { comparison } };
}
/** THE JUDGES, by stage: the real run and every control call these and nothing else. */
const JUDGES = Object.freeze({
  synthetic_controls_before_any_database_step: judgeControls,
  context_and_source: judgeChecks,
  installed_error_class_controls: judgeControls,
  stage_and_plan: judgeChecks,
  service_identity: judgeChecks,
  reference_released: judgeChecks,
  reference_baseline: (obs) => judgeRequired('reference', 'baseline', obs),
  reference_candidate: (obs) => judgeRequired('reference', 'after', obs),
  reference_admission: judgeReferenceAdmission,
  reference_dropped_before_trial: judgeChecks,
  trial_released: judgeChecks,
  trial_baseline: (obs) => judgeRequired('trial', 'baseline', obs),
  bounded_conflict_refusal: judgeContention,
  first_full_apply_reached_receipt: judgeApplied,
  client_loss_before_commit_left_nothing: (obs) => judgeInterrupt('loss', obs),
  old_first_start_after_client_loss: judgeOldStart,
  second_full_apply_reached_receipt: judgeApplied,
  competing_start_refused_without_ownership: judgeCompetitor,
  commit_with_lost_acknowledgement_observed: (obs) => judgeInterrupt('commit', obs),
  receipt_verified_independently: judgeReceipt,
  old_first_start_after_commit: judgeOldStart,
  replay_bound_to_verified_effects: judgeReplay,
  repeat_validation: judgeRepeat,
  required_outcomes_on_each_side: judgeTrialRequired,
  comparison: judgeComparison,
});
/** One stage judged: a judge that cannot read its observation leaves the stage unusable, never passed. */
function judgeStage(stage, obs, context) {
  try {
    const judge = JUDGES[stage];
    if (typeof judge !== 'function') return stageRecord(stage, { unusable: ['UNKNOWN_STAGE'] });
    const kinds = judge(obs, context);
    return stageRecord(stage, kinds, kinds.values ?? null);
  } catch {
    return stageRecord(stage, { unusable: ['OBSERVATION_MALFORMED'] });
  }
}
/**
 * EVERY CLEANUP PROBLEM, from the teardown's own record: processes, sessions,
 * transactions, owned work, poisoned backends, owned databases, leftovers,
 * the job database untouched, the admin session, the stage, client errors
 * and the hard deadline. Pure: the teardown records, this names.
 */
function cleanupProblems({ cleanup, extensionsClosed, poisoned, adminOpened, untouchedRead, staged,
  withinHardDeadline }) {
  const problems = [];
  const add = (condition, name) => { if (!condition) problems.push(name); };
  try {
    add(cleanup.processes.uncertain === 0 && cleanup.processes.killedInTeardown === 0, 'processes');
    add(extensionsClosed === true, 'extensions');
    add(['rolled_back', 'not_open'].includes(cleanup.holder), 'holder');
    add(['rolled_back', 'not_open'].includes(cleanup.writer), 'writer');
    add(Object.values(cleanup.clients).every(cleanClose), 'clients');
    add(cleanup.pending.unsettled === 0, 'pending');
    add(cleanup.liveWork.unsettled === 0, 'live_work');
    add(poisoned === 0, 'poisoned_sessions');
    add(cleanup.poisoned.every((entry) => entry.backendGone === true), 'poisoned_backends');
    for (const slot of ['reference', 'trial']) {
      const state = cleanup.owned[slot];
      add(!state.createIssued || (state.owned ? state.action === 'dropped' && state.absent === true
        : state.action === 'never_created'), `owned_${slot}`);
    }
    add(!(adminOpened && untouchedRead) || (cleanup.leftovers !== null && typeof cleanup.leftovers === 'object'
      && cleanup.leftovers.reference === 0 && cleanup.leftovers.trial === 0 && cleanup.leftovers.prefixed === 0),
    'leftovers');
    add(!untouchedRead || (cleanup.untouched !== null && typeof cleanup.untouched === 'object'
      && Object.values(cleanup.untouched).every((value) => value === true)), 'untouched');
    add(!adminOpened || cleanClose(cleanup.admin), 'admin');
    add(!staged || cleanup.stage === 'removed', 'stage');
    add(Object.values(cleanup.clientErrors).every((count) => count === 0), 'client_errors');
    add(withinHardDeadline === true, 'deadline');
  } catch {
    problems.push('record_malformed');
  }
  return problems;
}
/** The cleanup as a record: every problem the teardown found, each a reason. */
const judgeCleanup = (problems) => stageRecord('cleanup', {
  unusable: Array.isArray(problems) ? problems.map((problem) => `CLEANUP_${problem}`) : ['CLEANUP_UNREAD'] });
/** Every stage judged in order, stopping at the first that does not pass, as the real flow stops. */
function judgeAll(observations, context) {
  const records = [];
  for (const stage of REQUIRED_STAGES) {
    const record = judgeStage(stage, observations[stage], context);
    records.push(record);
    if (adjudicateStage(record).outcome !== 'PASS') break;
  }
  return records;
}
// ---------------------------------------------------------------------------
// 6. THE EXTENSION STARTER. One function, used by every attempt, by the
// competing starter, by the replay and by every scripted control; nothing
// else sends an extension statement, and every statement it sends goes
// through one operation recorder. It never commits: an APPLY returns PAUSED
// with the transaction open under the pause clamp, and the caller then loses
// the client or commits raw.
// ---------------------------------------------------------------------------

/** Where the contention attempt must be refused: 20261109150000's first ALTER, on the snapshot table. */
const CONTENTION_EXPECTED = Object.freeze({ migration: 0, statement: 3,
  text: 'ALTER TABLE "tenant_health_snapshots"' });
/** The competing starter's BLOCKING ownership request, bounded by its session's 1 s lock_timeout. */
const COMPETITOR_BLOCKING_SQL = 'SELECT pg_advisory_xact_lock($1::bigint)';

/**
 * THE CLAMP, computed by the SERVER from its own clock (see DEADLINES): L is
 * what is left of HOLD_BUDGET_MS since this transaction's start, less the
 * margin; for k statements before the next clamp each of k + 2 slots gets
 * B = L / (k + 2), statement S = min(cap, B - idle floor), idle I = B - S.
 * Applied only if S and I reach their minimums; otherwise nothing is set and
 * `applied` is NULL. Parameters: $1 hold, $2 margin, $3 k, $4 statement cap,
 * $5 idle floor, $6 lock wait cap, $7 minimum statement.
 */
const SQL_CLAMP = `
  WITH remaining AS (
    SELECT floor(extract(epoch FROM (transaction_timestamp() + $1::double precision * interval '1 millisecond'
      - clock_timestamp())) * 1000)::bigint - $2::bigint AS l
  ), slot AS (
    SELECT l, least($4::bigint, l / ($3::bigint + 2) - $5::bigint) AS s, l / ($3::bigint + 2) AS b FROM remaining
  )
  SELECT l::text AS left_ms, s::text AS statement_ms, (b - s)::text AS idle_ms, least($6::bigint, s)::text AS lock_ms,
    CASE WHEN s >= $7::bigint AND b - s >= $5::bigint THEN
      set_config('statement_timeout', s::text, true) || '|'
      || set_config('lock_timeout', least($6::bigint, s)::text, true) || '|'
      || set_config('idle_in_transaction_session_timeout', (b - s)::text, true)
    END AS applied
  FROM slot`;
/**
 * THE PAUSE CLAMP, after the receipt row: one statement is left (COMMIT), so
 * S = COMMIT_RESERVE_MS and the one idle gap I = L - S, applied only if I
 * leaves MINIMUM_PAUSE_MS. Parameters: $1 hold, $2 margin, $3 commit reserve,
 * $4 minimum pause, $5 lock wait cap.
 */
const SQL_PAUSE_CLAMP = `
  WITH remaining AS (
    SELECT floor(extract(epoch FROM (transaction_timestamp() + $1::double precision * interval '1 millisecond'
      - clock_timestamp())) * 1000)::bigint - $2::bigint AS l
  )
  SELECT l::text AS left_ms, $3::bigint::text AS statement_ms, (l - $3::bigint)::text AS idle_ms,
    CASE WHEN l - $3::bigint >= $4::bigint THEN
      set_config('statement_timeout', $3::bigint::text, true) || '|'
      || set_config('lock_timeout', least($5::bigint, $3::bigint)::text, true) || '|'
      || set_config('idle_in_transaction_session_timeout', (l - $3::bigint)::text, true)
    END AS applied
  FROM remaining`;
/** The guarantee's assumptions, recorded with every hold. */
const HOLD_ASSUMPTIONS = Object.freeze(['clamp_rollback_and_commit_take_no_lock_wait',
  'server_enforces_statement_and_idle_timers_promptly', 'session_is_the_extensions_own_without_a_pooler',
  'clamp_execution_after_its_clock_read_within_margin']);

/** A sent operation that failed: its record (origin and code included) is the failure. */
class OperationFailure extends Error {
  constructor(op) {
    super(`HAW70_ATOMIC_OPERATION_${op.kind.toUpperCase()}_${op.code}`);
    this.op = op;
  }
}
/** The starter's own stop, by a named reason; never a server's or a client library's failure. */
class StarterStop extends Error {
  constructor(reason) {
    super(`HAW70_ATOMIC_STOP_${reason}`);
    this.reason = reason;
  }
}
/** Whether an operation's code names a timeout; a text that cannot be scanned is neither (null). */
const overridesOf = (kind, text) => {
  if (kind === 'clamp' || kind === 'pause_clamp') return false;
  try { return setsTimeout(text); } catch { return null; }
};

/**
 * THE OPERATION RECORDER, the one path by which any starter -- every attempt,
 * the competitor, the replay, and every scripted control -- sends anything.
 * Each operation is recorded BEFORE it is sent: its sequence, its own kind
 * and place (migration, statement, role, probe), whether its code names a
 * timeout, its monotonic start and end, and for a failure its origin
 * (originOf: SERVER or CLIENT) and code. A CLIENT-origin failure makes the
 * session UNCERTAIN: every later send is refused (CLIENT_UNCERTAIN) and
 * nothing more -- no ROLLBACK, ROLLBACK TO or RELEASE -- reaches the
 * session; its owner poisons it. A send at or past the deadline is refused
 * too (CLIENT_DEADLINE). `note` records what is not a sent statement (the raw
 * COMMIT, the loss).
 */
function createRecorder({ client, errorClass = SERVER_ERROR.class, now = monotonicNow,
  deadline = Number.POSITIVE_INFINITY }) {
  const ops = [];
  const state = { uncertain: null, refused: 0 };
  const send = async (kind, text, values, place = {}) => {
    if (state.uncertain !== null) {
      state.refused += 1;
      throw new StarterStop('CLIENT_UNCERTAIN');
    }
    if (!(deadline - now() > 0)) {
      state.refused += 1;
      throw new StarterStop('CLIENT_DEADLINE');
    }
    const op = { seq: ops.length, kind, ...place, sent: true, overrides: overridesOf(kind, text), startedMs: now(),
      endedMs: null, outcome: 'sent', origin: null, code: null };
    ops.push(op);
    let result;
    try {
      result = values === undefined ? await client.query(text) : await client.query(text, values);
    } catch (error) {
      op.endedMs = now();
      op.outcome = 'failed';
      op.origin = originOf(error, errorClass);
      op.code = codeOf(error, errorClass);
      if (op.origin !== 'server') state.uncertain = op.seq;
      throw new OperationFailure(op);
    }
    op.endedMs = now();
    op.outcome = 'ok';
    return { rows: result?.rows ?? [], rowCount: result?.rowCount ?? null, op };
  };
  const note = (kind, outcome) => appendNote(ops, kind, outcome, now());
  return { ops, state, send, note };
}
/** An event that is not a sent statement (the raw COMMIT, the loss), appended to a run's own operations. */
function appendNote(ops, kind, outcome, at) {
  const op = { seq: ops.length, kind, sent: false, overrides: false, startedMs: at, endedMs: at, outcome, origin: null,
    code: null };
  ops.push(op);
  return op;
}
/** A failure as evidence: the failing operation itself, the starter's stop after the last operation, or an error. */
function failureOf(error, ops, beganAtMs) {
  if (error instanceof OperationFailure) {
    const { seq, kind, role = null, migration = null, statement = null, probe = null, origin, code } = error.op;
    return { by: 'operation', seq, kind, role, migration, statement, probe, origin, code,
      durationMs: error.op.endedMs - error.op.startedMs,
      sinceBeginMs: beganAtMs === null ? null : error.op.endedMs - beganAtMs };
  }
  const last = ops.length > 0 ? ops[ops.length - 1] : null;
  if (error instanceof StarterStop) {
    return { by: 'stop', reason: error.reason, afterSeq: last === null ? null : last.seq,
      afterKind: last === null ? null : last.kind };
  }
  return { by: 'error', code: errorCode(error), afterSeq: last === null ? null : last.seq };
}
/** The operations as evidence: counts by kind, every failure (at most 8), the last 6, and a digest of all. */
function opsSummary(ops) {
  const byKind = {};
  for (const op of ops) byKind[op.kind] = (byKind[op.kind] ?? 0) + 1;
  const failed = ops.filter((op) => op.outcome === 'failed');
  return { count: ops.length, byKind: Object.fromEntries(sortedPairs(byKind)),
    failed: failed.slice(0, 8).map(({ seq, kind, origin, code }) => ({ seq, kind, origin, code })),
    tail: ops.slice(-6), digest: sha256(stableJson(ops)) };
}

/**
 * THE HOLD AUDIT: the guarantee ACCOUNTED from the operations actually sent
 * (see DEADLINES), never assumed. After BEGIN two slots exist, under the
 * session's own bounds: one for the first clamp, one for a ROLLBACK. An
 * applied clamp for k grants k free slots, one clamp slot and one end slot
 * (ROLLBACK or COMMIT); the pause clamp grants the end slot only. Every sent
 * operation (and the raw COMMIT) takes a slot it is allowed: any operation a
 * free one; a clamp a free or the clamp slot; a ROLLBACK or the COMMIT any.
 * Every applied clamp's own figures are re-checked: (k + 2) * (S + I) <= L,
 * S within [minimum, cap], I >= the idle floor, lock <= S; the pause's
 * S = the commit reserve and S + I <= L with I >= the minimum pause. Fails
 * on: an operation before BEGIN (BEFORE_BEGIN) or after the end (AFTER_END);
 * one with no slot (UNCOVERED); one whose code names a timeout (OVERRIDE) or
 * cannot be scanned (UNSCANNED); a clamp's figures (CLAMP_ARITHMETIC); a
 * malformed record (MALFORMED).
 */
function holdAudit(ops) {
  const audit = { ok: false, reason: null, seq: null, kind: null, role: null, clamps: 0, refusedClamps: 0,
    minLeftMs: null, minStatementMs: null, minIdleMs: null, maxClampRoundTripMs: 0, slotsLeft: null };
  const fail = (reason, op) => ({ ...audit, ok: false, reason, seq: op?.seq ?? null, kind: op?.kind ?? null,
    role: op?.role ?? null });
  const low = (current, value) => (current === null ? value : Math.min(current, value));
  try {
    let slots = null;
    let ended = false;
    for (const op of ops) {
      if (slots === null) {
        if (op.sent === true && op.kind === 'pid') continue;
        if (op.sent !== true || op.kind !== 'begin') return fail('BEFORE_BEGIN', op);
        if (op.outcome === 'ok') slots = { free: 0, clamp: 1, end: 1 };
        continue;
      }
      if (ended) return fail('AFTER_END', op);
      if (op.sent === false) {
        if (op.kind === 'loss') { ended = true; continue; }
        if (op.kind !== 'commit_raw') return fail('MALFORMED', op);
      } else {
        if (op.overrides === true) return fail('OVERRIDE', op);
        if (op.overrides !== false) return fail('UNSCANNED', op);
      }
      if (op.kind === 'rollback' || op.kind === 'commit_raw') {
        if (slots.end > 0) slots.end -= 1;
        else if (slots.free > 0) slots.free -= 1;
        else if (slots.clamp > 0) slots.clamp -= 1;
        else return fail('UNCOVERED', op);
        ended = true;
        continue;
      }
      if (op.kind === 'clamp' || op.kind === 'pause_clamp') {
        if (slots.free > 0) slots.free -= 1;
        else if (slots.clamp > 0) slots.clamp -= 1;
        else return fail('UNCOVERED', op);
        audit.maxClampRoundTripMs = Math.max(audit.maxClampRoundTripMs, op.endedMs - op.startedMs);
        const figures = op.kind === 'clamp' ? op.clamp : op.pause;
        if (op.outcome !== 'ok' || figures === undefined || figures.applied !== true) {
          audit.refusedClamps += 1;
          continue;
        }
        const { leftMs: l, statementMs: s, idleMs: i } = figures;
        if (![l, s, i].every(Number.isFinite)) return fail('CLAMP_ARITHMETIC', op);
        if (op.kind === 'clamp') {
          const { k, lockMs } = figures;
          if (!(Number.isInteger(k) && k >= 1 && (k + 2) * (s + i) <= l && s >= MINIMUM_STATEMENT_MS
            && s <= EXTENSION_STATEMENT_CAP_MS && i >= IDLE_FLOOR_MS && Number.isFinite(lockMs) && lockMs <= s
            && lockMs <= EXTENSION_LOCK_WAIT_MS)) return fail('CLAMP_ARITHMETIC', op);
          slots = { free: k, clamp: 1, end: 1 };
        } else {
          if (!(s === COMMIT_RESERVE_MS && s + i <= l && i >= MINIMUM_PAUSE_MS)) return fail('CLAMP_ARITHMETIC', op);
          slots = { free: 0, clamp: 0, end: 1 };
        }
        audit.clamps += 1;
        audit.minLeftMs = low(audit.minLeftMs, l);
        audit.minStatementMs = low(audit.minStatementMs, s);
        audit.minIdleMs = low(audit.minIdleMs, i);
        continue;
      }
      if (slots.free > 0) slots.free -= 1;
      else return fail('UNCOVERED', op);
    }
    if (slots === null) return fail('NOT_BEGUN', null);
    return { ...audit, ok: true, slotsLeft: slots.free + slots.clamp + slots.end };
  } catch {
    return fail('MALFORMED', null);
  }
}

/** The read-only table digest the receipt carries: every user table but the ledger and the receipt itself. */
async function tableDigestOn(send, before = async () => {}) {
  await before();
  const tables = (await send('read_tables', SQL_DATA_TABLES)).rows
    .filter(({ nsp, rel }) => `${nsp}.${rel}` !== RECEIPT_TABLE);
  const lines = [];
  for (const { nsp, rel } of tables) {
    await before();
    const digest = (await send('read_table', sqlTableDigest(nsp, rel))).rows[0];
    lines.push(`r|${nsp}.${rel}|${digest.n}|${digest.h}`);
  }
  lines.sort(byPath);
  return { digest: sha256(lines.join('\n')), tables: lines.length };
}
/** A plain client as a `send`, for the observer's own reads (never an extension statement). */
const plainSend = (client) => async (kind, text, values) => {
  const result = values === undefined ? await client.query(text) : await client.query(text, values);
  return { rows: result.rows, rowCount: result.rowCount, op: null };
};

/**
 * THE STARTER, on `handle`'s own session, every statement through one
 * operation recorder:
 *   BEGIN (READ COMMITTED); the hold starts at the server's transaction start.
 *   Before EVERY later operation group: one server-clock clamp for the k
 *   operations up to the next clamp (k = 1; k = 4 before a probe's
 *   SAVEPOINT, which covers the probe, its ROLLBACK TO and its RELEASE,
 *   since settings made inside a savepoint are undone by ROLLBACK TO). A
 *   refused clamp stops the starter (HOLD_EXHAUSTED). The scripts' own
 *   envelope (BEGIN, two SET LOCAL timeouts, COMMIT) is bound, never sent.
 *   OWNERSHIP: pg_try_advisory_xact_lock on EXTENSION_OWNER_KEY. Never waits.
 *   DECISION: decideStart on the ledger and sentinels read in this same
 *   transaction. VERIFY reads the receipt row and the schema digest and is
 *   verifyReceipt's.
 *   APPLY: the 20 in order; at the one deviation the verbatim statement
 *   first, as a probe, expected 25001; after every migration the boundary
 *   flush, read and re-defer; after the backfill the deferred-check probe
 *   before (55006) and after (success) the flush; a probe whose SERVER
 *   outcome is not the expected one stops the starter (PROBE_UNPROVEN), and
 *   a CLIENT-origin probe failure is the session's failure, never an
 *   observation; after the anchor statement, the sequence and both floors;
 *   then the receipt DDL, the in-transaction digests, the receipt row and
 *   the pause clamp.
 * The failure is the failing operation's own record (failureOf). A
 * transaction still open ends in ROLLBACK unless the session is uncertain;
 * then nothing is sent and the caller poisons it. Never retries; never
 * commits; the recorder's deadline and the caller's cap bound the whole.
 * The result carries the run's own start and that deadline: a judge admits
 * it only through admitRun, whatever its outcome.
 */
async function runStarter({ handle, plan, expected, errorClass = SERVER_ERROR.class, now = monotonicNow,
  deadline = Number.POSITIVE_INFINITY }) {
  const recorder = createRecorder({ client: handle.client, errorClass, now, deadline });
  const { send } = recorder;
  // Its own start and the absolute deadline its recorder enforces: what admitRun admits it by.
  const result = { startedAtMs: now(), deadlineMs: deadline, pid: null, beganAtMs: null, endedAtMs: null, state: null,
    decision: null, verify: null, verifyDigest: null, failure: null, status: 'started', rolledBack: 'not_open',
    poison: false, sent: 0, envelopeBound: 0, probes: [], boundaries: [], anchor: null, receipt: null,
    receiptDigests: null, statementsPerMigration: [], pause: null, ops: recorder.ops, recorder: recorder.state };
  const clamp = async (k, place = {}) => {
    const { rows, op } = await send('clamp', SQL_CLAMP, [HOLD_BUDGET_MS, CLAMP_MARGIN_MS, k,
      EXTENSION_STATEMENT_CAP_MS, IDLE_FLOOR_MS, EXTENSION_LOCK_WAIT_MS, MINIMUM_STATEMENT_MS], place);
    const row = rows[0] ?? {};
    op.clamp = { k, leftMs: Number(row.left_ms), statementMs: Number(row.statement_ms), idleMs: Number(row.idle_ms),
      lockMs: Number(row.lock_ms), applied: typeof row.applied === 'string' };
    if (!op.clamp.applied) throw new StarterStop('HOLD_EXHAUSTED');
  };
  const rollback = async () => {
    try {
      await send('rollback', EXT_SQL.rollback);
      let status = null;
      try { status = handle.client.getTransactionStatus(); } catch { status = null; }
      result.rolledBack = status === 'I' ? 'rolled_back' : 'failed_transaction_status';
    } catch (error) {
      if (error instanceof OperationFailure && error.op.origin === 'server') {
        result.rolledBack = `failed_${error.op.code}`;
      } else {
        result.rolledBack = error instanceof StarterStop ? `not_sent_${error.reason.toLowerCase()}`
          : `failed_${error instanceof OperationFailure ? error.op.code : errorCode(error)}`;
        result.poison = true;
      }
    }
  };
  const probe = async (name, text, expectedCode, place) => {
    await clamp(4, place);
    await send('savepoint', EXT_SQL.savepoint, undefined, place);
    let observed = 'ok';
    let tookMs = null;
    try {
      const { op } = await send('probe', text, undefined, { ...place, probe: name });
      tookMs = op.endedMs - op.startedMs;
    } catch (error) {
      // Only a SERVER outcome is an observation; anything else is the session's failure (uncertain).
      if (!(error instanceof OperationFailure) || error.op.origin !== 'server') throw error;
      observed = error.op.code;
      tookMs = error.op.endedMs - error.op.startedMs;
    }
    await send('rollback_to', EXT_SQL.rollbackTo, undefined, place);
    await send('release', EXT_SQL.release, undefined, place);
    const held = observed === expectedCode;
    result.probes.push({ name, expected: expectedCode, observed, held, tookMs });
    if (!held) throw new StarterStop('PROBE_UNPROVEN');
  };

  try {
    result.pid = (await send('pid', EXT_SQL.pid)).rows[0].pid;
    const began = await send('begin', EXT_SQL.begin);
    result.beganAtMs = began.op.startedMs;
    result.rolledBack = 'open';
    await clamp(1);
    const owned = (await send('own', EXT_SQL.own, [EXTENSION_OWNER_KEY])).rows[0].owned === true;
    let state = { owned, history: null, expected, sentinels: null, receiptRows: null, sourceDigest: plan.sourceDigest };
    if (owned) {
      await clamp(1);
      const history = (await send('read_history', EXT_SQL.history)).rows.map((row) => ({ name: row.name,
        checksum: row.checksum, finished: row.finished, rolled_back: row.rolled_back }));
      await clamp(1);
      const sentinels = { ...(await send('read_sentinels', EXT_SQL.sentinels)).rows[0] };
      let receiptRows = null;
      if (sentinels.receipt_table === true) {
        await clamp(1);
        receiptRows = (await send('read_receipt', EXT_SQL.receiptRows)).rows.map((row) => ({ ...row }));
      }
      state = { ...state, history, sentinels, receiptRows };
    }
    result.state = structuredClone(state);
    result.decision = decideStart(state).action;
    if (result.decision === 'VERIFY') {
      await clamp(1);
      result.verifyDigest = (await send('read_schema', SQL_SCHEMA_DIGEST)).rows[0].digest;
      result.verify = verifyReceipt({ receipt: state.receiptRows[0], schemaDigest: result.verifyDigest,
        sourceDigest: plan.sourceDigest });
    }
    if (result.decision !== 'APPLY') {
      result.status = result.decision === 'VERIFY' ? 'verified' : 'refused';
      await rollback();
      result.endedAtMs = now();
      return result;
    }

    // APPLY: the 20, statement by statement, in Prisma's name order.
    for (const migration of plan.migrations) {
      let sentHere = 0;
      for (const statement of migration.statements) {
        if (statement.role.startsWith('envelope_')) {
          result.envelopeBound += 1;
          continue;
        }
        const place = { migration: migration.index, statement: statement.index, role: statement.role };
        if (statement.role === 'deviated') {
          await probe('verbatim_concurrent_build', statement.sql, 'sqlstate_25001', place);
          await clamp(1, place);
          await send('statement', statement.deviated, undefined, place);
        } else {
          await clamp(1, place);
          await send('statement', statement.sql, undefined, place);
        }
        result.sent += 1;
        sentHere += 1;
        if (migration.name === ANCHOR.name && statement.index === ANCHOR.statement) {
          await clamp(1, place);
          const sequence = (await send('anchor_read', EXT_SQL.anchorState, undefined, place)).rows[0];
          await clamp(1, place);
          const floors = (await send('anchor_read', EXT_SQL.headroom, undefined, place)).rows[0];
          result.anchor = { lastValue: sequence.last_value, isCalled: sequence.is_called, rows: floors.rows,
            floors: floors.floors, floor: floors.floor, revisionFloors: floors.revision_floors,
            revisionFloor: floors.revision_floor };
        }
      }
      result.statementsPerMigration.push(sentHere);
      // THE BOUNDARY: what each script's own COMMIT would have checked, checked here.
      const at = { migration: migration.index };
      if (migration.name === BACKFILL_NAME) {
        await probe('alter_with_pending_deferred_checks', EXT_SQL.deferredProbe, 'sqlstate_55006', at);
      }
      await clamp(1, at);
      await send('flush', EXT_SQL.flushImmediate, undefined, at);
      await clamp(1, at);
      const deferrable = { ...(await send('boundary_read', EXT_SQL.deferrable, undefined, at)).rows[0] };
      result.boundaries.push({ migration: migration.index, ...deferrable });
      // Re-deferring is the scripts' own semantics only if every deferrable object is INITIALLY DEFERRED.
      if (deferrable.immediate_constraints !== 0 || deferrable.immediate_triggers !== 0) {
        throw new StarterStop('DEFERRABLE_INITIALLY_IMMEDIATE');
      }
      await clamp(1, at);
      await send('defer', EXT_SQL.flushDeferred, undefined, at);
      if (migration.name === BACKFILL_NAME) await probe('alter_after_flush', EXT_SQL.deferredProbe, 'ok', at);
    }

    // THE RECEIPT, in the same transaction as every effect.
    for (const text of RECEIPT_DDL) {
      await clamp(1);
      await send('receipt_ddl', text);
    }
    await clamp(1);
    const schema = (await send('read_schema', SQL_SCHEMA_DIGEST)).rows[0];
    const tables = await tableDigestOn(send, () => clamp(1));
    result.receiptDigests = { schema: schema.digest, schemaItems: schema.items, table: tables.digest,
      tables: tables.tables };
    await clamp(1);
    await send('receipt_insert', EXT_SQL.receiptInsert, [RECEIPT_VERSION, plan.sourceDigest, schema.digest,
      tables.digest, CANDIDATE_ONLY.length]);
    result.receipt = { version: RECEIPT_VERSION, source_digest: plan.sourceDigest, schema_digest: schema.digest,
      table_digest: tables.digest, migrations: CANDIDATE_ONLY.length };

    // THE PAUSE: one operation (COMMIT) left; the server ends the idle wait by the deadline.
    const paused = await send('pause_clamp', SQL_PAUSE_CLAMP, [HOLD_BUDGET_MS, CLAMP_MARGIN_MS, COMMIT_RESERVE_MS,
      MINIMUM_PAUSE_MS, EXTENSION_LOCK_WAIT_MS]);
    const row = paused.rows[0] ?? {};
    paused.op.pause = { leftMs: Number(row.left_ms), idleMs: Number(row.idle_ms), statementMs: Number(row.statement_ms),
      applied: typeof row.applied === 'string' };
    // The server's idle timer starts when the clamp completes, never before it was sent: the pause is open
    // at least until `openUntilMs` on this file's clock.
    result.pause = { ...paused.op.pause, roundTripMs: paused.op.endedMs - paused.op.startedMs,
      openUntilMs: paused.op.startedMs + Number(row.idle_ms) };
    if (!result.pause.applied) throw new StarterStop('PAUSE_TOO_SHORT');
    result.status = 'paused';
    return result;
  } catch (error) {
    result.status = 'failed';
    result.failure = failureOf(error, recorder.ops, result.beganAtMs);
    if (recorder.state.uncertain !== null) {
      result.poison = true;
      if (result.rolledBack === 'open') result.rolledBack = 'not_sent_client_uncertain';
    } else if (result.rolledBack === 'open') {
      await rollback();
    }
    result.endedAtMs = now();
    return result;
  }
}

/**
 * THE COMPETITOR'S BLOCKING REQUEST, through the same recorder: BEGIN, then
 * a request for the ownership key that WAITS (bounded by its session's own
 * lock_timeout), then ROLLBACK. The actual wait is the request's own
 * operation: from its send to its outcome, never from before BEGIN. Only a
 * SERVER outcome is an observation; a client-origin failure poisons.
 */
async function runBlocking({ handle, errorClass = SERVER_ERROR.class, now = monotonicNow,
  deadline = Number.POSITIVE_INFINITY }) {
  const recorder = createRecorder({ client: handle.client, errorClass, now, deadline });
  const result = { startedAtMs: now(), deadlineMs: deadline, acquired: null, request: null, rolledBack: 'not_open',
    poison: false, failure: null, ops: recorder.ops };
  try {
    await recorder.send('begin', EXT_SQL.begin);
    result.rolledBack = 'open';
    let op;
    try {
      op = (await recorder.send('acquire', COMPETITOR_BLOCKING_SQL, [EXTENSION_OWNER_KEY])).op;
      result.acquired = true;
    } catch (error) {
      if (!(error instanceof OperationFailure) || error.op.origin !== 'server') throw error;
      op = error.op;
      result.acquired = false;
    }
    result.request = { seq: op.seq, origin: op.origin, code: op.code, startedMs: op.startedMs, endedMs: op.endedMs,
      waitMs: op.endedMs - op.startedMs };
    await recorder.send('rollback', EXT_SQL.rollback);
    let status = null;
    try { status = handle.client.getTransactionStatus(); } catch { status = null; }
    result.rolledBack = status === 'I' ? 'rolled_back' : 'failed_transaction_status';
  } catch (error) {
    result.failure = failureOf(error, recorder.ops, null);
    if (recorder.state.uncertain !== null || error instanceof StarterStop || !(error instanceof OperationFailure)) {
      result.poison = true;
      if (result.rolledBack === 'open') result.rolledBack = 'not_sent_client_uncertain';
    } else if (result.rolledBack === 'open') {
      result.rolledBack = `failed_${error.op.code}`;
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// 6b. THE SAME STARTER, SCRIPTED. A scripted session answers the starter's
// own texts by identity, on a fake monotonic clock (one unit per query, plus
// a fault's declared delay); faults are keyed by text and occurrence and
// raise exactly what the library raises: a server ErrorResponse built as
// pg-protocol builds one, a Node system error, or pg's own uncoded timeout.
// No socket, no database. The controls run runStarter, runBlocking,
// holdAudit, classifyStarterFailure, the judges and the adjudicator -- the
// code the real attempts run -- on these inputs.
// ---------------------------------------------------------------------------

/** A synthetic plan with the real plan's shape: a deviation, the backfill's probes, the anchor and an envelope. */
const SYNTHETIC_STATEMENT = Object.freeze({
  first: 'SELECT 1 AS haw70_atomic_synthetic_first',
  verbatimConcurrent: 'CREATE INDEX CONCURRENTLY haw70_atomic_synthetic_index ON haw70_atomic_synthetic (a)',
  deviated: 'CREATE INDEX haw70_atomic_synthetic_index ON haw70_atomic_synthetic (a)',
  second: 'SELECT 2 AS haw70_atomic_synthetic_second',
  contention: 'ALTER TABLE "tenant_health_snapshots" ADD COLUMN haw70_atomic_synthetic integer',
  backfill: 'UPDATE haw70_atomic_synthetic SET a = 1',
  beforeAnchor: 'SELECT 3 AS haw70_atomic_synthetic_before_anchor',
  anchor: 'SELECT 4 AS haw70_atomic_synthetic_anchor',
  override: "SET LOCAL statement_timeout = '15s'",
});
function syntheticPlan({ override = false } = {}) {
  const statement = (index, role, sql, deviated = null) => Object.freeze({ index, start: 0, end: sql.length, role, sql,
    deviated });
  const s = SYNTHETIC_STATEMENT;
  const migrations = [
    { index: 0, name: '20260900000000_haw70_atomic_synthetic_first', statements: [statement(0, 'verbatim', s.first),
      statement(1, 'deviated', s.verbatimConcurrent, s.deviated),
      statement(2, 'verbatim', override ? s.override : s.second), statement(3, 'verbatim', s.contention)] },
    { index: 1, name: BACKFILL_NAME, statements: [statement(0, 'verbatim', s.backfill)] },
    { index: 2, name: ANCHOR.name, statements: [statement(0, 'envelope_begin', ENVELOPE_TEXT.begin),
      statement(1, 'envelope_setting', ENVELOPE_TEXT.lock), statement(2, 'envelope_setting', ENVELOPE_TEXT.statement),
      statement(3, 'verbatim', s.beforeAnchor), statement(ANCHOR.statement, 'verbatim', s.anchor),
      statement(5, 'envelope_commit', ENVELOPE_TEXT.commit)] },
  ].map((migration) => Object.freeze({ ...migration, statements: Object.freeze(migration.statements) }));
  return Object.freeze({ migrations: Object.freeze(migrations), sent: 7, sourceDigest: syntheticDigest('source') });
}
/** What a synthetic APPLY must show: its shape, as judgeApplied's APPLY_SHAPE reads them. */
const SYNTHETIC_SHAPE = Object.freeze({ sent: 7, envelopeBound: 4, migrations: 3, probes: 3 });
/** The known-good faults of a synthetic APPLY: each probe's expected server outcome. */
const syntheticProbeFaults = (errorClass) => [
  { text: SYNTHETIC_STATEMENT.verbatimConcurrent, occurrence: 1, error: () => serverErrorOf(errorClass, '25001') },
  { text: EXT_SQL.deferredProbe, occurrence: 1, error: () => serverErrorOf(errorClass, '55006') },
];

/**
 * A SCRIPTED SESSION on `clock`. Its transaction status follows BEGIN,
 * ROLLBACK, ROLLBACK TO and a server error inside a transaction. The clamps
 * are computed as the server computes them, from the clock since BEGIN.
 */
function scriptedSession({ clock, errorClass, faults = [], answers = {} }) {
  const sent = [];
  const seen = new Map();
  let status = 'I';
  let beganAt = null;
  const left = (values) => Number(values[0]) - (clock.t - beganAt) - Number(values[1]);
  const answer = (text, values) => {
    if (text === EXT_SQL.pid) return [{ pid: answers.pid ?? 4242 }];
    if (text === EXT_SQL.begin) {
      status = 'T';
      beganAt = clock.t;
      return [];
    }
    if (text === EXT_SQL.rollback) {
      status = 'I';
      return [];
    }
    if (text === EXT_SQL.rollbackTo) {
      status = 'T';
      return [];
    }
    if (text === SQL_CLAMP) {
      const l = left(values);
      const [, , k, cap, idle, lockCap, minimum] = values.map(Number);
      const b = Math.floor(l / (k + 2));
      const s = Math.min(cap, b - idle);
      const applied = answers.clampRefused !== true && s >= minimum && b - s >= idle;
      return [{ left_ms: String(l), statement_ms: String(s), idle_ms: String(b - s),
        lock_ms: String(Math.min(lockCap, s)), applied: applied ? `${s}|${Math.min(lockCap, s)}|${b - s}` : null }];
    }
    if (text === SQL_PAUSE_CLAMP) {
      const l = left(values);
      const [, , reserve, minimum] = values.map(Number);
      const applied = answers.pauseRefused !== true && l - reserve >= minimum;
      return [{ left_ms: String(l), statement_ms: String(reserve), idle_ms: String(l - reserve),
        applied: applied ? `${reserve}|${reserve}|${l - reserve}` : null }];
    }
    if (text === EXT_SQL.own) return [{ owned: answers.owned ?? true }];
    if (text === EXT_SQL.history) {
      return SYNTHETIC_EXPECTED.map((entry) => ({ name: entry.name, checksum: entry.checksum, finished: true,
        rolled_back: false }));
    }
    if (text === EXT_SQL.sentinels) {
      return [answers.sentinels ?? { present: 0, total: 9, receipt_schema: false, receipt_table: false }];
    }
    if (text === EXT_SQL.receiptRows) return (answers.receiptRows ?? []).map((row) => ({ ...row }));
    if (text === EXT_SQL.deferrable) {
      return [answers.deferrable ?? { deferrable_constraints: 2, immediate_constraints: 0, deferrable_triggers: 0,
        immediate_triggers: 0 }];
    }
    if (text === EXT_SQL.anchorState) return [{ last_value: EXPECTED_ANCHOR.lastValue, is_called: true }];
    if (text === EXT_SQL.headroom) {
      return [{ rows: EXPECTED_ANCHOR.rows, floors: EXPECTED_ANCHOR.floors, floor: EXPECTED_ANCHOR.floor,
        revision_floors: EXPECTED_ANCHOR.revisionFloors, revision_floor: EXPECTED_ANCHOR.revisionFloor }];
    }
    if (text === SQL_SCHEMA_DIGEST) return [{ digest: syntheticDigest('schema'), items: 1 }];
    if (text === COMPETITOR_BLOCKING_SQL) return [{ pg_advisory_xact_lock: '' }];
    return [];
  };
  const client = {
    query: async (text, values) => {
      const occurrence = (seen.get(text) ?? 0) + 1;
      seen.set(text, occurrence);
      sent.push(text);
      clock.t += 1;
      const fault = faults.find((entry) => entry.text === text && entry.occurrence === occurrence);
      if (fault !== undefined) {
        clock.t += fault.delayMs ?? 0;
        if (fault.error !== undefined) {
          const error = fault.error();
          if (originOf(error, errorClass) === 'server' && status === 'T') status = 'E';
          throw error;
        }
      }
      const rows = answer(text, values);
      return { rows, rowCount: rows.length };
    },
    getTransactionStatus: () => status,
  };
  return { handle: { client, label: 'scripted' }, sent };
}
/**
 * One scripted starter run: its result, what the session received, and the
 * clock. Its deadline is absolute and finite, as every real run's is: by
 * default `capMs` after the clock's start.
 */
async function scriptedStarter({ errorClass, faults = [], answers = {}, plan = syntheticPlan(), deadline = null,
  capMs = STARTER_CAP_MS, probeFaults = true }) {
  const clock = fakeClock();
  const session = scriptedSession({ clock, errorClass, answers,
    faults: [...(probeFaults ? syntheticProbeFaults(errorClass) : []), ...faults] });
  const run = await runStarter({ handle: session.handle, plan, expected: SYNTHETIC_EXPECTED.map((entry) => ({
    ...entry })), errorClass, now: clock.now, deadline: deadline ?? clock.t + capMs });
  return { run, sent: session.sent, clock };
}
async function scriptedBlocking({ errorClass, faults = [] }) {
  const clock = fakeClock();
  const session = scriptedSession({ clock, errorClass, faults });
  return { run: await runBlocking({ handle: session.handle, errorClass, now: clock.now,
    deadline: clock.t + COMPETITOR_CAP_MS }), sent: session.sent };
}
/** The receipt row a scripted VERIFY reads: exactly what a synthetic APPLY writes. */
const syntheticReceiptRow = () => ({ version: RECEIPT_VERSION, source_digest: syntheticDigest('source'),
  schema_digest: syntheticDigest('schema'), table_digest: sha256(''), migrations: CANDIDATE_ONLY.length });
const SYNTHETIC_COMPLETE = Object.freeze({ present: 9, total: 9, receipt_schema: true, receipt_table: true });
/** Nothing was sent after the operation at `seq`: the session received exactly seq + 1 statements. */
const nothingAfter = (scripted, seq) => scripted.run.ops.length === seq + 1 && scripted.sent.length === seq + 1;
const indexOfStatement = (ops, migration, statement) => ops.findIndex((op) => op.kind === 'statement'
  && op.migration === migration && op.statement === statement);

/**
 * THE STARTER CONTROLS: the real starter on scripted sessions. Each names
 * what must hold of its result, its operations and what the session
 * received; each is hand-traced in the R3 and R4 review notes.
 */
const STARTER_CONTROLS = Object.freeze([
  ['apply_known_good', {}, ({ run }) => run.status === 'paused' && run.decision === 'APPLY'
    && run.failure === null && run.sent === SYNTHETIC_SHAPE.sent && run.envelopeBound === SYNTHETIC_SHAPE.envelopeBound
    && run.probes.length === SYNTHETIC_SHAPE.probes && run.probes.every((entry) => entry.held)
    && run.boundaries.length === SYNTHETIC_SHAPE.migrations && exactly(run.anchor, EXPECTED_ANCHOR)
    && run.pause.applied === true && holdAudit(run.ops).ok
    && !run.ops.some((op) => op.kind === 'statement' && op.overrides !== false)],
  ['clamp_failure_is_the_clamps', { faults: (e) => [{ text: SQL_CLAMP, occurrence: 4,
    error: () => serverErrorOf(e, '22023') }] }, ({ run }) => run.failure.by === 'operation'
    && run.failure.kind === 'clamp' && run.failure.origin === 'server' && run.failure.code === 'sqlstate_22023'
    && classifyStarterFailure(run.failure).cause === 'instrument_clamp'
    && classifyStarterFailure(run.failure).class === 'INVALID' && run.rolledBack === 'rolled_back'
    && indexOfStatement(run.ops, 0, 0) === -1],
  ['epipe_is_client_and_stops_every_send', { faults: (e) => [{ text: SYNTHETIC_STATEMENT.second, occurrence: 1,
    error: () => systemErrorOf('EPIPE', -32, 'write') }] }, (scripted) => scripted.run.failure.origin === 'client'
    && scripted.run.failure.code === 'node_EPIPE'
    && classifyStarterFailure(scripted.run.failure).cause === 'harness_client'
    && scripted.run.poison === true && scripted.run.rolledBack === 'not_sent_client_uncertain'
    && nothingAfter(scripted, scripted.run.failure.seq)],
  ['probe_client_timeout_sends_nothing_more', { faults: (e) => [{ text: SYNTHETIC_STATEMENT.verbatimConcurrent,
    occurrence: 1, error: () => clientTimeoutError() }], probeFaults: false }, (scripted) => scripted.run.failure.kind
    === 'probe' && scripted.run.failure.origin === 'client' && scripted.run.failure.code === 'uncoded'
    && scripted.run.poison === true && scripted.run.probes.length === 0
    && nothingAfter(scripted, scripted.run.failure.seq)
    && !scripted.sent.includes(EXT_SQL.rollbackTo) && !scripted.sent.includes(EXT_SQL.release)
    && !scripted.sent.includes(EXT_SQL.rollback)],
  ['probe_server_outcome_is_an_observation', {}, ({ run }) => run.probes[0].observed === 'sqlstate_25001'
    && run.ops.some((op) => op.kind === 'probe' && op.outcome === 'failed' && op.origin === 'server')],
  ['contention_is_the_statements_own_wait', { faults: (e) => [{ text: SQL_CLAMP, occurrence: 2, delayMs: 2_100 },
    { text: SYNTHETIC_STATEMENT.contention, occurrence: 1, delayMs: EXTENSION_LOCK_WAIT_MS,
      error: () => serverErrorOf(e, '55P03') }] }, ({ run }) => run.failure.kind === 'statement'
    && run.failure.migration === CONTENTION_EXPECTED.migration
    && run.failure.statement === CONTENTION_EXPECTED.statement
    && run.failure.code === 'sqlstate_55P03' && run.failure.durationMs === EXTENSION_LOCK_WAIT_MS + 1
    && run.failure.sinceBeginMs > EXTENSION_LOCK_WAIT_MS + 2_000 && run.rolledBack === 'rolled_back'
    && classifyStarterFailure(run.failure).cause === 'time_or_contention'],
  ['extension_statement_failure_is_measured', { faults: (e) => [{ text: SYNTHETIC_STATEMENT.second, occurrence: 1,
    error: () => serverErrorOf(e, '42P07') }] }, ({ run }) => classifyStarterFailure(run.failure).class === 'MEASURED'
    && classifyStarterFailure(run.failure).cause === 'extension_statement' && run.rolledBack === 'rolled_back'],
  ['not_owned_touches_nothing', { answers: { owned: false } }, ({ run }) => run.decision === 'REFUSED_HELD'
    && run.status === 'refused' && run.rolledBack === 'rolled_back' && !run.ops.some((op) => op.kind === 'statement')],
  ['replay_verifies', { answers: { sentinels: SYNTHETIC_COMPLETE, receiptRows: [syntheticReceiptRow()] } },
    ({ run }) => run.decision === 'VERIFY' && run.verify === 'NOOP_VERIFIED' && run.status === 'verified'
    && run.rolledBack === 'rolled_back' && holdAudit(run.ops).ok],
  ['sent_timeout_override_is_audited', { plan: () => syntheticPlan({ override: true }) }, ({ run }) => run.status
    === 'paused' && holdAudit(run.ops).reason === 'OVERRIDE' && holdAudit(run.ops).kind === 'statement'],
  ['deferrable_immediate_is_the_design_limit', { answers: { deferrable: { deferrable_constraints: 2,
    immediate_constraints: 1, deferrable_triggers: 0, immediate_triggers: 0 } } },
  ({ run }) => run.failure.by === 'stop'
    && run.failure.reason === 'DEFERRABLE_INITIALLY_IMMEDIATE' && run.failure.afterKind === 'boundary_read'
    && classifyStarterFailure(run.failure).class === 'MEASURED' && run.rolledBack === 'rolled_back'],
  ['refused_clamp_stops_in_time', { answers: { clampRefused: true } }, ({ run }) => run.failure.reason
    === 'HOLD_EXHAUSTED' && classifyStarterFailure(run.failure).cause === 'time' && run.rolledBack === 'rolled_back'
    && holdAudit(run.ops).ok],
  ['refused_pause_stops_in_time', { answers: { pauseRefused: true } }, ({ run }) => run.failure.reason
    === 'PAUSE_TOO_SHORT' && classifyStarterFailure(run.failure).cause === 'time' && run.rolledBack === 'rolled_back'
    && holdAudit(run.ops).ok],
  ['deadline_refuses_every_later_send', { deadline: 10 }, (scripted) => scripted.run.failure.reason
    === 'CLIENT_DEADLINE' && classifyStarterFailure(scripted.run.failure).cause === 'harness_client'
    && scripted.run.poison === true && scripted.run.rolledBack === 'not_sent_client_deadline'
    && scripted.sent.length === 10],
].map((entry) => Object.freeze(entry)));
/** The audit's own controls, on the known-good APPLY's operations: each corruption under its reason. */
const AUDIT_CONTROLS = Object.freeze([
  ['known_good', () => {}, null],
  ['statement_before_the_first_clamp', (ops) => { ops.splice(2, 1); }, 'UNCOVERED'],
  ['operation_without_its_clamp', (ops) => {
    ops.splice(ops.findIndex((op) => op.kind === 'receipt_insert') - 1, 1);
  }, 'UNCOVERED'],
  ['clamp_over_its_slots', (ops) => { ops.find((op) => op.kind === 'clamp').clamp.statementMs = 20_000; },
    'CLAMP_ARITHMETIC'],
  ['pause_without_commit_reserve', (ops) => { ops.find((op) => op.kind === 'pause_clamp').pause.statementMs = 15_000; },
    'CLAMP_ARITHMETIC'],
  ['unscannable_text', (ops) => { ops.find((op) => op.kind === 'statement').overrides = null; }, 'UNSCANNED'],
  ['operation_after_the_end', (ops) => { ops.push({ ...ops[ops.length - 1], kind: 'rollback' },
    { ...ops[ops.length - 1], kind: 'read_schema' }); }, 'AFTER_END'],
  ['nothing_before_begin', (ops) => { ops.splice(1, 1); }, 'BEFORE_BEGIN'],
  ['malformed', (ops) => { ops[3] = null; }, 'MALFORMED'],
].map((entry) => Object.freeze(entry)));
/** The blocking request's controls: the actual wait is its own operation; a client failure sends nothing more. */
const BLOCKING_CONTROLS = Object.freeze([
  ['refused_after_its_wait', (e) => [{ text: COMPETITOR_BLOCKING_SQL, occurrence: 1, delayMs: COMPETITOR_LOCK_WAIT_MS,
    error: () => serverErrorOf(e, '55P03') }], ({ run }) => run.acquired === false && run.request.origin === 'server'
    && run.request.code === 'sqlstate_55P03' && run.request.waitMs === COMPETITOR_LOCK_WAIT_MS + 1
    && run.rolledBack === 'rolled_back' && run.poison === false],
  ['acquired_is_recorded', () => [], ({ run }) => run.acquired === true && run.rolledBack === 'rolled_back'],
  ['client_loss_sends_nothing_more', () => [{ text: COMPETITOR_BLOCKING_SQL, occurrence: 1,
    error: () => systemErrorOf('ECONNRESET', -54, 'read') }], (scripted) => scripted.run.poison === true
    && scripted.run.acquired === null && scripted.sent.length === 2 && !scripted.sent.includes(EXT_SQL.rollback)],
].map((entry) => Object.freeze(entry)));
/** The one monotonic wait's controls, on a fake clock: success only by the deadline; every read bounded. */
const POLL_CONTROLS = Object.freeze([
  ['holds_in_time', { deadline: 100, step: 10, values: [false, true] },
    (r) => r.ok === true && r.late === false && r.reads === 2 && r.waitedMs === 45],
  ['late_success_is_a_miss', { deadline: 100, step: 150, values: [true] },
    (r) => r.ok === false && r.late === true && r.reads === 1],
  ['never_holds_stops_at_the_deadline', { deadline: 30, step: 10, values: [false] },
    (r) => r.ok === false && r.late === false && r.reads === 1 && r.waitedMs === 30],
  ['no_time_reads_nothing', { deadline: 0, step: 10, values: [true] }, (r) => r.ok === false && r.reads === 0],
  ['each_read_gets_what_is_left', { deadline: 100, step: 60, values: [false] },
    (r, lefts) => r.ok === false && r.reads === 2 && exactly(lefts, [100, 15])],
  ['a_throwing_check_is_a_miss', { deadline: 30, step: 10, values: ['throw'] },
    (r) => r.ok === false && r.late === false],
  ['no_read_starts_below_the_floor', { deadline: 100, step: 60, values: [false], floor: 50 },
    (r, lefts) => r.ok === false && r.late === false && r.reads === 1 && exactly(lefts, [100]) && r.waitedMs === 85],
].map((entry) => Object.freeze(entry)));
async function runPollControls() {
  const results = [];
  for (const [name, input, holds] of POLL_CONTROLS) {
    const { deadline, step, values } = input;
    const floor = input.floor ?? 0;
    const clock = fakeClock();
    const lefts = [];
    let reads = 0;
    let held = false;
    try {
      const result = await pollUntil({ deadline, now: clock.now, pause: clock.pause, interval: 25, floor,
        read: async (left) => {
          lefts.push(left);
          clock.t += step;
          const value = values[Math.min(reads, values.length - 1)];
          reads += 1;
          return value;
        },
        holds: (value) => {
          if (value === 'throw') throw new Error('synthetic');
          return value;
        } });
      held = holds(result, lefts);
    } catch {
      held = false;
    }
    results.push({ name, held });
  }
  return results;
}
async function runStarterControls(errorClass) {
  const results = [];
  for (const [name, options, holds] of STARTER_CONTROLS) {
    let held = false;
    try {
      const scripted = await scriptedStarter({ errorClass, faults: options.faults?.(errorClass) ?? [],
        answers: options.answers ?? {}, plan: options.plan?.() ?? syntheticPlan(), deadline: options.deadline,
        probeFaults: options.probeFaults ?? true });
      held = holds(scripted) === true;
    } catch {
      held = false;
    }
    results.push({ name, held });
  }
  const base = (await scriptedStarter({ errorClass })).run.ops;
  for (const [name, mutate, expected] of AUDIT_CONTROLS) {
    let held = false;
    try {
      const ops = structuredClone(base);
      mutate(ops);
      const audit = holdAudit(ops);
      held = expected === null ? audit.ok : !audit.ok && audit.reason === expected;
    } catch {
      held = false;
    }
    results.push({ name: `audit:${name}`, held });
  }
  for (const [name, faults, holds] of BLOCKING_CONTROLS) {
    let held = false;
    try {
      held = holds(await scriptedBlocking({ errorClass, faults: faults(errorClass) })) === true;
    } catch {
      held = false;
    }
    results.push({ name: `blocking:${name}`, held });
  }
  return results;
}
const STARTER_CONTROL_COUNT = STARTER_CONTROLS.length + AUDIT_CONTROLS.length + BLOCKING_CONTROLS.length;

// ---------------------------------------------------------------------------
// 6c. THE ADJUDICATION CONTROLS. One known-good observation per stage --
// every starter run among them a real runStarter or runBlocking on a scripted
// session -- judged by JUDGES and decided by `adjudicate`, exactly as the
// real run is; then each control changes the observations, the cleanup or the
// records and names the outcome, the stage and one reason the verdict must
// carry. A control that reaches the right outcome for another reason fails.
// ---------------------------------------------------------------------------

const SYNTHETIC_PID = 4242;
const SYNTHETIC_MD5 = '0'.repeat(32);
/** One side's raw required observations, exactly as requiredVerdict expects them. */
const syntheticRequired = () => ({
  fixture: Object.fromEntries(FIXTURE_READBACK.map((entry) => [entry.name, { ...entry.expected }])),
  scopedSnapshot: SCOPED_SNAPSHOT_READ.expected,
  scopedTenant: SCOPED_TENANT_READ.expected,
  writer: { label: LEGACY_WRITER_EXPECTED, rolledBack: 'rolled_back' },
  legacy: { before: { 'public.customer_tenants': `3|${SYNTHETIC_MD5}`, 'public.organizations': `2|${SYNTHETIC_MD5}` },
    now: { 'public.customer_tenants': `3|${SYNTHETIC_MD5}`, 'public.organizations': `2|${SYNTHETIC_MD5}` } },
  after: { untagged: FIXTURE_UNTAGGED_AFTER.expected, backfill: structuredClone(EXPECTED_BACKFILL),
    anchor: { ...EXPECTED_ANCHOR }, sequenceProperties: structuredClone(EXPECTED_SEQUENCES),
    sequenceState: { ...EXPECTED_SEQUENCE_STATE }, viewShape: structuredClone(EXPECTED_VIEW_SHAPE),
    effectiveState: structuredClone(EXPECTED_EFFECTIVE_AFTER) },
});
const syntheticBehaviourSide = () => ({ observed: syntheticBehaviour(), final: expectedBehaviourFinal() });
const syntheticOldStart = () => ({ quiet: true, group: 'gone', classification: 'NO_PENDING', historyUnchanged: true });
const inTime = () => ({ ok: true, late: false });
/** The scripted contention: 2.1 s before the clamp that governs it, then its own 3 s lock wait, refused. */
const contentionFaults = (errorClass, waitMs = EXTENSION_LOCK_WAIT_MS) => [
  { text: SQL_CLAMP, occurrence: 2, delayMs: 2_100 },
  { text: SYNTHETIC_STATEMENT.contention, occurrence: 1, delayMs: waitMs,
    error: () => serverErrorOf(errorClass, '55P03') },
];
/** The last operation's end on the run's own clock: a paused run has no end of its own. */
const lastEndOf = (run) => run.ops[run.ops.length - 1].endedMs;
/** An incoming request as the flow records it. */
const incomingEntry = (name, expected, issuedMs, settledMs, queued) => ({ name, expected, label: expected, issuedMs,
  settledMs, queued });
/** An interruption of a paused run: the loss or the raw COMMIT noted on the run's own operations. */
function syntheticInterrupt(run, kind) {
  const tail = lastEndOf(run);
  appendNote(run.ops, kind === 'loss' ? 'loss' : 'commit_raw', 'ok', tail + 10);
  const obs = { run, extPid: SYNTHETIC_PID, ready: { ok: true, reasons: [] }, queued: inTime(), gone: inTime(),
    holdersAfter: 0, errorsBeforeLoss: 0, writerRollback: 'rolled_back', interruptAtMs: tail + 10,
    endObservedMs: tail + 60, incoming: [
      incomingEntry('reader', SCOPED_SNAPSHOT_READ.expected, tail + 2, tail + 30, true),
      incomingEntry('writer', LEGACY_WRITER_EXPECTED, tail + 3, tail + 31, true)] };
  if (kind === 'loss') return { ...obs, unchanged: true };
  obs.incoming.push(incomingEntry('tenants', SCOPED_TENANT_READ.expected, tail + 4, tail + 5, false));
  return { ...obs, written: 'ok', committed: inTime() };
}
/** The competitor around a paused extension: overlap proven by reads before its first and after its last operation. */
const syntheticCompetitor = (starter, blocking) => ({ extPid: SYNTHETIC_PID, pauseLeftMs: COMPETITOR_PAUSE_NEED_MS + 1,
  starter, blocking, startedMs: -20, endedMs: 1_020,
  before: { holders: [SYNTHETIC_PID], session: { state: 'idle in transaction', xactStartUs: '1000' },
    readStartedMs: -20, readEndedMs: -10 },
  after: { holders: [SYNTHETIC_PID], session: { state: 'idle in transaction', xactStartUs: '1000' },
    readStartedMs: 1_010, readEndedMs: 1_020 } });
/** A measured starter failure, its rollback, close, state and old start all observed. */
const failureObserved = () => ({ closed: true, unchanged: true, oldStart: syntheticOldStart() });
const scriptedRun = async (errorClass, options = {}) => (await scriptedStarter({ errorClass, ...options })).run;
/** A measured failure of the synthetic plan's second statement, answered `delayMs` after it was sent. */
const measuredFailureAfter = (errorClass, delayMs = 0) => ({ text: SYNTHETIC_STATEMENT.second, occurrence: 1,
  delayMs, error: () => serverErrorOf(errorClass, '42P07') });
/** The run's ROLLBACK answered `delayMs` after it was sent: sent in time, ended when the clock says. */
const rollbackAfter = (delayMs) => ({ text: EXT_SQL.rollback, occurrence: 1, delayMs });
/**
 * THE REAL GROUP WAIT (awaitGroupEmpty) on a fake clock, for a reaped,
 * positively owned group: `counts` are what the scans return, `scanMs` what
 * each scan takes; what was scanned and paused is counted.
 */
async function scriptedGroupWait({ leftMs, counts, scanMs = [] }) {
  const clock = fakeClock();
  const done = { scans: 0, pauses: 0 };
  const entry = { pid: SYNTHETIC_PID, groupOwned: true, group: 'unsettled', child: { exitCode: 0, signalCode: null } };
  const state = await awaitGroupEmpty(entry, clock.t + leftMs, { now: clock.now,
    pause: async (ms) => {
      done.pauses += 1;
      clock.t += ms;
    },
    scan: () => {
      const count = counts[Math.min(done.scans, counts.length - 1)];
      clock.t += scanMs[done.scans] ?? 0;
      done.scans += 1;
      return count;
    } });
  return { state, ...done, endedMs: clock.t };
}
/**
 * THE REAL COMMIT OBSERVATION (pollUntil over readAllBy, commitReads,
 * commitObserved) on a fake clock, by the real OBSERVE_CAP_MS and floor:
 * each read takes its declared time; what each read was handed is recorded.
 */
async function scriptedCommitObservation({ receiptMs, holdersMs }) {
  const clock = fakeClock();
  const handed = [];
  const timed = (name, ms, value) => async (left) => {
    handed.push([name, left]);
    clock.t += ms;
    return value;
  };
  const committed = await pollUntil({ deadline: clock.t + OBSERVE_CAP_MS, now: clock.now, pause: clock.pause,
    floor: POLL_READ_FLOOR_MS, holds: commitObserved, read: (left, deadline) => readAllBy({ deadline,
      now: clock.now, floor: POLL_READ_FLOOR_MS, reads: commitReads(timed('receipt', receiptMs, { table: true }),
        timed('holders', holdersMs, [])) }) });
  return { committed, handed };
}

/** EVERY STAGE'S KNOWN-GOOD OBSERVATION: adjudicated, PROVED_ON_FIXTURE_NOT_A_ROLLOUT_PROOF. */
async function syntheticObservations(key, errorClass) {
  const apply = () => scriptedRun(errorClass);
  const contention = await scriptedRun(errorClass, { faults: contentionFaults(errorClass) });
  const refusal = contention.ops[contention.failure.seq];
  const replay = await scriptedRun(errorClass, { answers: { sentinels: SYNTHETIC_COMPLETE,
    receiptRows: [syntheticReceiptRow()] } });
  const refusedBlocking = (await scriptedBlocking({ errorClass, faults: [{ text: COMPETITOR_BLOCKING_SQL, occurrence: 1,
    delayMs: COMPETITOR_LOCK_WAIT_MS, error: () => serverErrorOf(errorClass, '55P03') }] })).run;
  const sides = syntheticSides(key);
  const legacy = syntheticRequired().legacy.now;
  return {
    synthetic_controls_before_any_database_step: { sets: [{ name: 'all', count: 1, expected: 1, held: 1,
      failed: [] }] },
    context_and_source: { expectation: { source: true }, unusable: { context: true } },
    installed_error_class_controls: { sets: [{ name: 'origin_installed', count: 1, expected: 1, held: 1,
      failed: [] }] },
    stage_and_plan: { expectation: { contention: true }, unusable: { stage: true } },
    service_identity: { unusable: { identity: true } },
    reference_released: { expectation: { applied_all_81: true }, unusable: { quiet: true, gone: true } },
    reference_baseline: { required: syntheticRequired() },
    reference_candidate: { required: syntheticRequired(), expectation: { applied_all_20: true },
      unusable: { quiet: true, gone: true } },
    reference_admission: { admitted: { quiet: true, stable: true }, behaviour: syntheticBehaviourSide() },
    reference_dropped_before_trial: { unusable: { closed: true, released: true } },
    trial_released: { unusable: { quiet: true, gone: true, applied_all_81: true } },
    trial_baseline: { required: syntheticRequired(), unusable: { columns: true, data: true } },
    bounded_conflict_refusal: { run: contention, extPid: SYNTHETIC_PID, waiting: inTime(), queued: inTime(),
      lockWaits: [EXTENSION_LOCK_WAIT_MS - 100], rollbacks: { writer: 'rolled_back', holder: 'rolled_back' },
      closed: true, unchanged: true, incoming: [
        incomingEntry('reader', SCOPED_SNAPSHOT_READ.expected, refusal.startedMs + 5, contention.endedAtMs + 1, true),
        incomingEntry('writer', LEGACY_WRITER_EXPECTED, refusal.startedMs + 6, contention.endedAtMs + 2, true)] },
    first_full_apply_reached_receipt: { run: await apply(), extPid: SYNTHETIC_PID, shape: SYNTHETIC_SHAPE,
      afterFailure: null },
    client_loss_before_commit_left_nothing: syntheticInterrupt(await apply(), 'loss'),
    old_first_start_after_client_loss: syntheticOldStart(),
    second_full_apply_reached_receipt: { run: await apply(), extPid: SYNTHETIC_PID, shape: SYNTHETIC_SHAPE,
      afterFailure: null },
    competing_start_refused_without_ownership: syntheticCompetitor(
      await scriptedRun(errorClass, { answers: { owned: false }, capMs: COMPETITOR_CAP_MS }), refusedBlocking),
    commit_with_lost_acknowledgement_observed: syntheticInterrupt(await apply(), 'commit'),
    receipt_verified_independently: { ...syntheticEffects(), definitions: expectedReceiptDefinitions(),
      privacy: { ...EXPECTED_RECEIPT_PRIVACY } },
    old_first_start_after_commit: syntheticOldStart(),
    replay_bound_to_verified_effects: { run: replay, closed: true, unchanged: true, elapsedMs: 50,
      verified: { row: syntheticReceiptRow(), schemaDigest: syntheticDigest('schema') } },
    repeat_validation: { quiet: true, stable: true, ledgerTable: true, historyUnchanged: true, historyOk: true },
    required_outcomes_on_each_side: { required: syntheticRequired(), behaviour: syntheticBehaviourSide() },
    comparison: { reference: sides.reference, trial: sides.trial,
      referenceAfter: { viewBodyMd5: SYNTHETIC_MD5, legacy: { ...legacy } },
      trialAfter: { viewBodyMd5: SYNTHETIC_MD5, legacy: { ...legacy } } },
  };
}

const PROVED = Object.freeze({ outcome: PROVED_OUTCOME, stage: null, reason: null });
const expect = (outcome, stage, reason) => Object.freeze({ outcome, stage, reason });
const APPLY_STAGE = 'first_full_apply_reached_receipt';
const CONTENTION_STAGE = 'bounded_conflict_refusal';
const COMPETITOR_STAGE = 'competing_start_refused_without_ownership';
const REPLAY_STAGE = 'replay_bound_to_verified_effects';
const LOSS_OLD_START_STAGE = 'old_first_start_after_client_loss';
const COMMIT_STAGE = 'commit_with_lost_acknowledgement_observed';
/**
 * THE ADJUDICATION CONTROLS: [name, change, expected]. `change` receives the
 * bundle { observations, cleanup, done, edit } and the error class; `edit`,
 * when set, changes the judged records before the verdict.
 */
const ADJUDICATION_CONTROLS = Object.freeze([
  ['known_good', () => {}, PROVED],
  // 1. The recorder's own operations: the failing operation is the one that failed, with its own origin.
  ['clamp_failure_is_the_clamps_not_a_migrations', async (o, e) => {
    o.observations[APPLY_STAGE].run = await scriptedRun(e, { faults: [{ text: SQL_CLAMP, occurrence: 4,
      error: () => serverErrorOf(e, '22023') }] });
  }, expect('INVALID', APPLY_STAGE, 'STARTER_INSTRUMENT_CLAMP')],
  ['epipe_is_the_clients_not_a_sqlstate', async (o, e) => {
    o.observations[APPLY_STAGE].run = await scriptedRun(e, { faults: [{ text: SYNTHETIC_STATEMENT.second,
      occurrence: 1, error: () => systemErrorOf('EPIPE', -32, 'write') }] });
  }, expect('INVALID', APPLY_STAGE, 'STARTER_HARNESS_CLIENT')],
  ['probe_client_timeout_is_the_clients', async (o, e) => {
    o.observations[APPLY_STAGE].run = await scriptedRun(e, { probeFaults: false, faults: [{
      text: SYNTHETIC_STATEMENT.verbatimConcurrent, occurrence: 1, error: () => clientTimeoutError() }] });
  }, expect('INVALID', APPLY_STAGE, 'STARTER_HARNESS_CLIENT')],
  ['measured_failure_without_its_effects_observed', async (o, e) => {
    o.observations[APPLY_STAGE].run = await scriptedRun(e, { faults: [{ text: SYNTHETIC_STATEMENT.second,
      occurrence: 1, error: () => serverErrorOf(e, '42P07') }] });
  }, expect('INVALID', APPLY_STAGE, 'STARTER_FAILURE_UNOBSERVED')],
  ['measured_failure_with_its_effects_observed', async (o, e) => {
    const stage = o.observations[APPLY_STAGE];
    stage.run = await scriptedRun(e, { faults: [{ text: SYNTHETIC_STATEMENT.second, occurrence: 1,
      error: () => serverErrorOf(e, '42P07') }] });
    stage.afterFailure = failureObserved();
  }, expect('FALSIFIED', APPLY_STAGE, 'STARTER_EXTENSION_STATEMENT')],
  ['measured_failure_that_left_effects', async (o, e) => {
    const stage = o.observations[APPLY_STAGE];
    stage.run = await scriptedRun(e, { faults: [{ text: SYNTHETIC_STATEMENT.second, occurrence: 1,
      error: () => serverErrorOf(e, '42P07') }] });
    stage.afterFailure = { ...failureObserved(), unchanged: false };
  }, expect('FALSIFIED', APPLY_STAGE, 'FAILED_ATTEMPT_LEFT_EFFECTS')],
  ['deferrable_immediate_is_a_finding_once_observed', async (o, e) => {
    const stage = o.observations[APPLY_STAGE];
    stage.run = await scriptedRun(e, { answers: { deferrable: { deferrable_constraints: 2, immediate_constraints: 1,
      deferrable_triggers: 0, immediate_triggers: 0 } } });
    stage.afterFailure = failureObserved();
  }, expect('FALSIFIED', APPLY_STAGE, 'STARTER_DESIGN_LIMIT_DEFERRABLE_INITIALLY_IMMEDIATE')],
  ['sent_timeout_override_is_a_finding', async (o, e) => {
    o.observations[APPLY_STAGE].run = await scriptedRun(e, { plan: syntheticPlan({ override: true }) });
  }, expect('FALSIFIED', APPLY_STAGE, 'HOLD_OVERRIDE')],
  ['anchor_outside_the_transaction', (o) => { o.observations[APPLY_STAGE].run.anchor.lastValue = '2'; },
    expect('FALSIFIED', APPLY_STAGE, 'ANCHOR_IN_TRANSACTION')],
  ['apply_short_of_its_shape', (o) => { o.observations[APPLY_STAGE].run.sent = SYNTHETIC_SHAPE.sent - 1; },
    expect('INVALID', APPLY_STAGE, 'APPLY_SHAPE')],
  // 2. Findings only from usable observations: the statement's own wait, proven queues, proven overlap.
  ['setup_before_the_clamp_is_not_the_wait', (o) => {
    const { failure } = o.observations[CONTENTION_STAGE].run;
    requireThat(failure.sinceBeginMs > EXTENSION_LOCK_WAIT_MS + 2_000 && failure.durationMs
      === EXTENSION_LOCK_WAIT_MS + 1, 'HAW70_ATOMIC_CONTROL_SETUP_SHAPE');
  }, PROVED],
  ['server_wait_beyond_its_bound', (o) => { o.observations[CONTENTION_STAGE].lockWaits = [4_000]; },
    expect('FALSIFIED', CONTENTION_STAGE, 'CONTENTION_WAIT_UNBOUNDED')],
  ['unbounded_wait_with_the_queue_unproven', (o) => {
    o.observations[CONTENTION_STAGE].lockWaits = [4_000];
    o.observations[CONTENTION_STAGE].queued = { ok: false, late: false };
  }, expect('INVALID', CONTENTION_STAGE, 'CONTENTION_QUEUE_UNOBSERVED')],
  ['queue_seen_only_after_its_deadline', (o) => {
    o.observations[CONTENTION_STAGE].queued = { ok: false, late: true };
  },
    expect('INVALID', CONTENTION_STAGE, 'CONTENTION_QUEUE_UNOBSERVED')],
  ['client_wait_beyond_its_bound_without_a_server_sample', async (o, e) => {
    o.observations[CONTENTION_STAGE].run = await scriptedRun(e, { faults: contentionFaults(e, 5_000) });
  }, expect('INVALID', CONTENTION_STAGE, 'CONTENTION_WAIT_INCONCLUSIVE')],
  ['no_server_wait_sample', (o) => { o.observations[CONTENTION_STAGE].lockWaits = [-1]; },
    expect('INVALID', CONTENTION_STAGE, 'CONTENTION_LOCK_WAIT_UNSAMPLED')],
  ['contention_refused_by_the_client', async (o, e) => {
    o.observations[CONTENTION_STAGE].run = await scriptedRun(e, { faults: [{ text: SYNTHETIC_STATEMENT.contention,
      occurrence: 1, error: () => clientTimeoutError() }] });
  }, expect('INVALID', CONTENTION_STAGE, 'CONTENTION_REFUSAL_SHAPE')],
  ['competitor_after_the_holder_ended', async (o, e) => {
    const stage = o.observations[COMPETITOR_STAGE];
    stage.blocking = (await scriptedBlocking({ errorClass: e })).run;
    stage.after = { ...stage.after, holders: [], session: { state: 'idle', xactStartUs: '' } };
  }, expect('INVALID', COMPETITOR_STAGE, 'COMPETITOR_OVERLAP_UNPROVEN')],
  ['competitor_across_another_transaction', (o) => {
    o.observations[COMPETITOR_STAGE].after.session.xactStartUs = '2000';
  }, expect('INVALID', COMPETITOR_STAGE, 'COMPETITOR_OVERLAP_UNPROVEN')],
  ['competitor_read_overlapping_its_request', (o) => { o.observations[COMPETITOR_STAGE].after.readStartedMs = 900; },
    expect('INVALID', COMPETITOR_STAGE, 'COMPETITOR_OVERLAP_UNPROVEN')],
  ['competitor_acquired_with_overlap_proven', async (o, e) => {
    o.observations[COMPETITOR_STAGE].blocking = (await scriptedBlocking({ errorClass: e })).run;
  }, expect('FALSIFIED', COMPETITOR_STAGE, 'COMPETING_OWNERSHIP')],
  ['competitor_refused_without_its_wait', (o) => { o.observations[COMPETITOR_STAGE].blocking.request.waitMs = 10; },
    expect('INVALID', COMPETITOR_STAGE, 'COMPETITOR_WAIT_INCONCLUSIVE')],
  ['competitor_without_pause_left', (o) => { o.observations[COMPETITOR_STAGE].pauseLeftMs = 1_000; },
    expect('INVALID', COMPETITOR_STAGE, 'COMPETITOR_PAUSE_SHORT')],
  // 2b. Deadlines and elapsed times: late success is a miss; every incoming request settles in time.
  ['commit_seen_only_after_its_deadline', (o) => {
    o.observations.commit_with_lost_acknowledgement_observed.committed = { ok: false, late: true };
  }, expect('INVALID', 'commit_with_lost_acknowledgement_observed', 'COMMIT_UNOBSERVED')],
  ['backend_exit_seen_only_after_its_deadline', (o) => {
    o.observations.client_loss_before_commit_left_nothing.gone = { ok: false, late: true };
  }, expect('INVALID', 'client_loss_before_commit_left_nothing', 'CLIENT_LOSS_BACKEND_NOT_GONE')],
  ['hold_observed_beyond_its_budget', (o) => {
    const stage = o.observations.client_loss_before_commit_left_nothing;
    stage.endObservedMs = stage.run.beganAtMs + HOLD_BUDGET_MS + 1;
  }, expect('INVALID', 'client_loss_before_commit_left_nothing', 'HOLD_OBSERVED_EXCEEDED')],
  ['incoming_request_over_its_cap', (o) => {
    const [reader] = o.observations.client_loss_before_commit_left_nothing.incoming;
    reader.settledMs = reader.issuedMs + INCOMING_CAP_MS + 1;
  }, expect('INVALID', 'client_loss_before_commit_left_nothing', 'CLIENT_LOSS_INCOMING_READER_OVER_CAP')],
  ['incoming_request_settled_before_the_loss', (o) => {
    const stage = o.observations.client_loss_before_commit_left_nothing;
    stage.incoming[1].settledMs = stage.interruptAtMs - 1;
  }, expect('INVALID', 'client_loss_before_commit_left_nothing', 'CLIENT_LOSS_INCOMING_WRITER_SETTLED_BEFORE_RELEASE')],
  ['incoming_request_wrong_and_measured', (o) => {
    o.observations.commit_with_lost_acknowledgement_observed.incoming[1].label = 'reject|sqlstate_23505||';
  }, expect('FALSIFIED', 'commit_with_lost_acknowledgement_observed', 'COMMIT_INCOMING_WRITER')],
  ['incoming_request_wrong_by_the_harness', (o) => {
    o.observations.commit_with_lost_acknowledgement_observed.incoming[1].label = 'reject|sqlstate_57014||';
  }, expect('INVALID', 'commit_with_lost_acknowledgement_observed', 'COMMIT_INCOMING_WRITER_UNMEASURED')],
  ['loss_that_left_effects', (o) => { o.observations.client_loss_before_commit_left_nothing.unchanged = false; },
    expect('FALSIFIED', 'client_loss_before_commit_left_nothing', 'CLIENT_LOSS_LEFT_EFFECTS')],
  ['old_start_refused', (o) => { o.observations.old_first_start_after_client_loss.classification = 'REFUSED_P3009'; },
    expect('FALSIFIED', 'old_first_start_after_client_loss', 'OLD_START_REFUSED')],
  ['old_start_refused_with_a_leftover_process', (o) => {
    Object.assign(o.observations.old_first_start_after_client_loss, { classification: 'REFUSED', group: 'alive' });
  }, expect('INVALID', 'old_first_start_after_client_loss', 'OLD_START_LEFTOVER')],
  // 2c. ONE DEADLINE, ONE ADMISSION RULE: each pair differs only in time or in the audit, through the real
  // starter, group wait and commit observation on a fake clock, then the same judges and adjudicator.
  ['measured_failure_observed_within_the_hold', async (o, e) => {
    const stage = o.observations[APPLY_STAGE];
    stage.run = await scriptedRun(e, { faults: [measuredFailureAfter(e, 28_000)] });
    requireThat(stage.run.rolledBack === 'rolled_back' && stage.run.endedAtMs - stage.run.beganAtMs <= HOLD_BUDGET_MS,
      'HAW70_ATOMIC_CONTROL_HOLD_SHAPE');
    stage.afterFailure = failureObserved();
  }, expect('FALSIFIED', APPLY_STAGE, 'STARTER_EXTENSION_STATEMENT')],
  ['measured_failure_observed_past_the_hold_inside_the_cap', async (o, e) => {
    const stage = o.observations[APPLY_STAGE];
    stage.run = await scriptedRun(e, { faults: [measuredFailureAfter(e, 31_000)] });
    requireThat(stage.run.rolledBack === 'rolled_back' && stage.run.endedAtMs - stage.run.beganAtMs > HOLD_BUDGET_MS
      && stage.run.endedAtMs < stage.run.deadlineMs, 'HAW70_ATOMIC_CONTROL_HOLD_SHAPE');
    stage.afterFailure = failureObserved();
  }, expect('INVALID', APPLY_STAGE, 'HOLD_OBSERVED_EXCEEDED')],
  ['measured_failure_with_an_unscanned_operation', async (o, e) => {
    const stage = o.observations[APPLY_STAGE];
    stage.run = await scriptedRun(e, { faults: [measuredFailureAfter(e)] });
    const failing = stage.run.ops[stage.run.failure.seq];
    requireThat(failing.kind === 'statement' && failing.outcome === 'failed', 'HAW70_ATOMIC_CONTROL_FAILING_OP');
    failing.overrides = null;
    stage.afterFailure = failureObserved();
  }, expect('INVALID', APPLY_STAGE, 'HOLD_AUDIT_UNSCANNED')],
  ['replay_failure_in_time_is_a_finding', async (o, e) => {
    o.observations[REPLAY_STAGE].run = await scriptedRun(e, { faults: [measuredFailureAfter(e)] });
  }, expect('FALSIFIED', REPLAY_STAGE, 'REPLAY_EXTENSION_STATEMENT')],
  ['replay_failure_ended_past_its_deadline', async (o, e) => {
    o.observations[REPLAY_STAGE].run = await scriptedRun(e, { faults: [measuredFailureAfter(e),
      rollbackAfter(33_500)] });
  }, expect('INVALID', REPLAY_STAGE, 'REPLAY_LATE')],
  ['replay_verified_past_its_deadline', async (o, e) => {
    o.observations[REPLAY_STAGE].run = await scriptedRun(e, { answers: { sentinels: SYNTHETIC_COMPLETE,
      receiptRows: [syntheticReceiptRow()] }, faults: [rollbackAfter(33_500)] });
  }, expect('INVALID', REPLAY_STAGE, 'REPLAY_LATE')],
  ['competitor_refusal_with_an_unscanned_operation', (o) => {
    const { starter } = o.observations[COMPETITOR_STAGE];
    const own = starter.ops.find((op) => op.kind === 'own');
    requireThat(starter.decision === 'REFUSED_HELD' && own !== undefined, 'HAW70_ATOMIC_CONTROL_COMPETITOR_SHAPE');
    own.overrides = null;
  }, expect('INVALID', COMPETITOR_STAGE, 'HOLD_AUDIT_UNSCANNED')],
  ['competitor_paths_on_two_deadlines', (o) => { o.observations[COMPETITOR_STAGE].blocking.deadlineMs -= 1; },
    expect('INVALID', COMPETITOR_STAGE, 'COMPETITOR_DEADLINE_NOT_SHARED')],
  ['group_confirmed_gone_with_time_left', async (o) => {
    const wait = await scriptedGroupWait({ leftMs: GROUP_EXIT_WAIT_MS, counts: [0] });
    requireThat(wait.state === 'gone' && wait.scans === 2 && wait.pauses === 1, 'HAW70_ATOMIC_CONTROL_GROUP_SHAPE');
    o.observations[LOSS_OLD_START_STAGE].group = wait.state;
  }, PROVED],
  ['group_wait_with_nothing_left_scans_nothing', async (o) => {
    const wait = await scriptedGroupWait({ leftMs: 0, counts: [0] });
    requireThat(wait.state === 'unconfirmed_no_time' && wait.scans === 0 && wait.pauses === 0,
      'HAW70_ATOMIC_CONTROL_GROUP_SHAPE');
    o.observations[LOSS_OLD_START_STAGE].group = wait.state;
  }, expect('INVALID', LOSS_OLD_START_STAGE, 'OLD_START_LEFTOVER')],
  ['second_scan_ended_by_the_deadline', async (o) => {
    const wait = await scriptedGroupWait({ leftMs: 1_000, counts: [0], scanMs: [0, 800] });
    requireThat(wait.state === 'gone' && wait.scans === 2 && wait.endedMs === 900, 'HAW70_ATOMIC_CONTROL_GROUP_SHAPE');
    o.observations[LOSS_OLD_START_STAGE].group = wait.state;
  }, PROVED],
  ['second_scan_ended_past_the_deadline', async (o) => {
    const wait = await scriptedGroupWait({ leftMs: 1_000, counts: [0], scanMs: [0, 950] });
    requireThat(wait.state === 'unconfirmed_late' && wait.scans === 2 && wait.endedMs === 1_050,
      'HAW70_ATOMIC_CONTROL_GROUP_SHAPE');
    o.observations[LOSS_OLD_START_STAGE].group = wait.state;
  }, expect('INVALID', LOSS_OLD_START_STAGE, 'OLD_START_LEFTOVER')],
  ['commit_reads_each_within_what_is_left', async (o) => {
    const { committed, handed } = await scriptedCommitObservation({ receiptMs: 1_000, holdersMs: 1_000 });
    requireThat(committed.ok === true && exactly(handed, [['receipt', OBSERVE_CAP_MS],
      ['holders', OBSERVE_CAP_MS - 1_000]]), 'HAW70_ATOMIC_CONTROL_COMMIT_SHAPE');
    o.observations[COMMIT_STAGE].committed = committed;
  }, PROVED],
  ['commit_first_read_exhausts_the_deadline', async (o) => {
    const { committed, handed } = await scriptedCommitObservation({ receiptMs: OBSERVE_CAP_MS - 400,
      holdersMs: 1_000 });
    requireThat(committed.ok === false && committed.late === false && committed.value.missing === 'holders'
      && committed.value.why === 'no_time' && exactly(handed, [['receipt', OBSERVE_CAP_MS]]),
    'HAW70_ATOMIC_CONTROL_COMMIT_SHAPE');
    o.observations[COMMIT_STAGE].committed = committed;
  }, expect('INVALID', COMMIT_STAGE, 'COMMIT_UNOBSERVED')],
  // 3. Receipt, replay, preservation, comparison and cleanup through the same adjudicator.
  ['receipt_definitions_unlike_the_expectation', (o) => {
    o.observations.receipt_verified_independently.definitions.indexes = {};
  }, expect('INVALID', 'receipt_verified_independently', 'RECEIPT_DEFINITIONS')],
  ['receipt_visible_to_others', (o) => { o.observations.receipt_verified_independently.privacy.column_acls = 1; },
    expect('FALSIFIED', 'receipt_verified_independently', 'RECEIPT_PRIVACY')],
  ['receipt_unlike_the_effects', (o) => { o.observations.receipt_verified_independently.tableDigest = ZEROS; },
    expect('FALSIFIED', 'receipt_verified_independently', 'RECEIPT_TABLE_DIGEST')],
  ['replay_bound_to_another_schema', (o) => {
    o.observations.replay_bound_to_verified_effects.verified.schemaDigest = ZEROS;
  }, expect('FALSIFIED', 'replay_bound_to_verified_effects', 'REPLAY_SCHEMA_DIGEST')],
  ['replay_over_its_cap', (o) => { o.observations.replay_bound_to_verified_effects.elapsedMs = STARTER_CAP_MS + 1; },
    expect('INVALID', 'replay_bound_to_verified_effects', 'REPLAY_ELAPSED')],
  ['trial_ledger_written', (o) => { o.observations.repeat_validation.historyUnchanged = false; },
    expect('FALSIFIED', 'repeat_validation', 'HISTORY_WRITE')],
  ['trial_legacy_values_changed', (o) => {
    o.observations.required_outcomes_on_each_side.required.legacy.now['public.organizations'] = `2|${'1'.repeat(32)}`;
  }, expect('FALSIFIED', 'required_outcomes_on_each_side', 'REQUIRED_LEGACY_VALUES_PRESERVED')],
  ['trial_legacy_table_missing', (o) => {
    delete o.observations.required_outcomes_on_each_side.required.legacy.now['public.organizations'];
  }, expect('FALSIFIED', 'required_outcomes_on_each_side', 'REQUIRED_LEGACY_VALUES_PRESERVED')],
  ['reference_legacy_values_changed', (o) => {
    o.observations.reference_candidate.required.legacy.now['public.organizations'] = `2|${'1'.repeat(32)}`;
  }, expect('INVALID', 'reference_candidate', 'REFERENCE_AFTER_LEGACY_VALUES_PRESERVED')],
  ['trial_baseline_unlike_its_fixture', (o) => {
    o.observations.trial_baseline.required.scopedSnapshot = 'ok|1|{"n":2}';
  },
    expect('INVALID', 'trial_baseline', 'TRIAL_BASELINE_SCOPED_SNAPSHOT_READ')],
  ['trial_behaviour_wrong', (o) => {
    o.observations.required_outcomes_on_each_side.behaviour.observed.new_tenant_authorized.sequenceDelta = '2';
  }, expect('FALSIFIED', 'required_outcomes_on_each_side', 'BEHAVIOUR_NEW_TENANT_AUTHORIZED')],
  ['comparison_input_malformed', (o) => { o.observations.comparison.trial = null; },
    expect('INVALID', 'comparison', 'MALFORMED_EVIDENCE')],
  ['data_diverges_between_valid_sides', (o) => {
    o.observations.comparison.trial.data.entries.find((entry) => entry.name === 'public.customer_tenants').h = ZEROS;
  }, expect('DIVERGENCE', 'comparison', 'DATA')],
  ['view_body_diverges_between_valid_sides', (o) => {
    o.observations.comparison.trialAfter.viewBodyMd5 = 'f'.repeat(32);
  }, expect('DIVERGENCE', 'comparison', 'VIEW_BODY')],
  ['legacy_values_diverge_between_valid_sides', (o) => {
    o.observations.comparison.trialAfter.legacy['public.organizations'] = `2|${'1'.repeat(32)}`;
  }, expect('DIVERGENCE', 'comparison', 'LEGACY')],
  ['cleanup_problem_overrides_a_finding', (o) => {
    o.observations.comparison.trialAfter.viewBodyMd5 = 'f'.repeat(32);
    o.cleanup = ['processes'];
  }, expect('INVALID', 'cleanup', 'CLEANUP_PROCESSES')],
  ['control_set_incomplete', (o) => {
    o.observations.synthetic_controls_before_any_database_step.sets[0].held = 0;
  }, expect('INVALID', 'synthetic_controls_before_any_database_step', 'CONTROL_ALL')],
  ['stage_observation_unreadable', (o) => { o.observations.repeat_validation = undefined; },
    expect('INVALID', 'repeat_validation', 'OBSERVATION_MALFORMED')],
  ['stage_record_malformed', (o) => {
    o.edit = (records) => { records[3].unusable = ['not a reason']; };
  }, expect('INVALID', 'stage_and_plan', 'MALFORMED_STAGE_RECORD')],
  ['stages_incomplete', (o) => { o.edit = (records) => { records.pop(); }; },
    expect('INVALID', 'required_outcomes_on_each_side', 'STAGES_INCOMPLETE')],
  ['stages_out_of_order', (o) => { o.edit = (records) => { records.reverse(); }; },
    expect('INVALID', 'synthetic_controls_before_any_database_step', 'STAGES_INCOMPLETE')],
  ['flow_not_done', (o) => { o.done = false; }, expect('INVALID', 'comparison', 'NOT_DONE')],
].map((entry) => Object.freeze(entry)));
/** Every control on fresh observations: the verdict's outcome, stage and one named reason, all three. */
async function runAdjudicationControls(key, errorClass) {
  const results = [];
  for (const [name, change, expected] of ADJUDICATION_CONTROLS) {
    let held = false;
    let verdict = null;
    try {
      const bundle = { observations: await syntheticObservations(key, errorClass), cleanup: [], done: true,
        edit: null };
      await change(bundle, errorClass);
      const records = judgeAll(bundle.observations, { key });
      if (bundle.edit !== null) bundle.edit(records);
      verdict = adjudicate({ records, cleanup: judgeCleanup(bundle.cleanup), done: bundle.done });
      held = verdict.outcome === expected.outcome && verdict.stage === expected.stage
        && (expected.reason === null ? verdict.reasons.length === 0 : verdict.reasons.includes(expected.reason));
    } catch {
      held = false;
    }
    results.push({ name, held, outcome: verdict?.outcome ?? null, stage: verdict?.stage ?? null });
  }
  return results;
}

/** What this file never exercises. Recorded in every evidence line; none of it is implied by a green run. */
const NOT_EXERCISED = Object.freeze([
  'frozen_81_to_101_two_phase_route_and_its_witness',
  'candidate_prisma_deploy_after_the_extension',
  'api_web_service_and_sync_scheduler_cron_processes',
  'production_sized_data_and_concurrent_load',
  'server_crash_restart_or_failover',
  'network_partition_other_than_this_files_own_socket_loss',
  'provider_rollout_and_release',
]);
/** The observer's own margin, before a loss or a COMMIT, on the server's pause deadline (client clock, early). */
const INTERRUPT_MARGIN_MS = 1_000;
/** A stage whose record did not pass: its record is already kept; the flow stops here. */
class StageStop extends Error {
  constructor(stage) {
    super(`HAW70_ATOMIC_STAGE_${stage.toUpperCase()}`);
    this.stage = stage;
  }
}

// ---------------------------------------------------------------------------
// 8. THE TEST
// ---------------------------------------------------------------------------

test('HAW-70: one bounded atomic extension transaction after the unmodified released 81, proved or falsified '
  + 'against a real candidate reference; registered disposable service only',
{ timeout: TEST_TIMEOUT_MS, concurrency: false }, async (t) => {
  const T0 = monotonicNow();
  const WORK_DEADLINE = T0 + WORK_BUDGET_MS;
  const HARD_DEADLINE = T0 + HARD_BUDGET_MS;
  const WORK_LIMIT = HARD_DEADLINE - CLEANUP_RESERVE_MS;
  GIT_CLOCK.workDeadline = WORK_DEADLINE;
  const workLeft = () => WORK_DEADLINE - monotonicNow();
  /** A main-flow wait never passes WORK_LIMIT, so the teardown always keeps its whole reserve. */
  const workCapped = (cap) => Math.min(cap, WORK_LIMIT - monotonicNow());
  /** A teardown wait never passes HARD_DEADLINE. */
  const capped = (cap) => Math.min(cap, HARD_DEADLINE - monotonicNow());
  /** This run's key for every keyed digest. Never printed and never placed in the evidence. */
  const KEY = randomBytes(32);

  const evidence = {
    kind: 'HAW70_ATOMIC_EXTENSION_TRANSACTION', version: 4, releaseProof: false, authorisesRollout: false,
    frozenRouteRemainsMandatory: true, qualifiesSubstitute: false, secondProductionLedger: false,
    outcome: 'INVALID', verdict: null, stages: [], disposition: null, failure: null, step: 'controls',
    budget: { workMs: WORK_BUDGET_MS, hardMs: HARD_BUDGET_MS, cleanupReserveMs: CLEANUP_RESERVE_MS,
      elapsedMs: null, withinHardDeadline: null, clock: 'monotonic' },
    // GUARANTEED: accounted per attempt by holdAudit from the operations sent (recorded here; ENFORCED by the
    // judges, through admitRun); OBSERVED: each stage's own client interval (stages[].values.admitted.holdMs),
    // never the guarantee.
    hold: { guaranteed: { boundMs: HOLD_BUDGET_MS, preClampMs: PRE_CLAMP_MS, by: 'server_clock_clamps_accounted',
      assumptions: HOLD_ASSUMPTIONS, audits: {}, enforcedBy: 'admitRun' }, observedIn: 'stages[].values.admitted' },
    controls: {}, context: null, source: null, toolchain: null, plan: null, server: null, transitions: {},
    prisma: {}, quiet: {}, reference: null, trial: {}, attempts: {}, commit: null, receipt: null, releasedStarts: {},
    replay: null, sides: {}, ownedWork: { started: 0, timedOut: 0, poisoned: [] },
    gates: { executedByThisFile: [], notExercised: NOT_EXERCISED }, untouched: null, cleanup: {},
  };
  let step = 'controls';
  /** A step starts only before WORK_DEADLINE. */
  const enter = (name) => {
    step = name;
    evidence.step = name;
    requireThat(monotonicNow() < WORK_DEADLINE, `HAW70_ATOMIC_BUDGET_${name.toUpperCase()}`);
  };
  /** An executed gate of this file, recorded only once it has passed. */
  const gate = (name) => { evidence.gates.executedByThisFile.push(name); };
  /** Every stage's record, in flow order. The verdict is decided once, by `adjudicate`, in the teardown. */
  const records = [];
  /** The stage whose observations are being taken: a refusal or an error before its record becomes its record. */
  let current = REQUIRED_STAGES[0];
  const notPassed = () => records.some((record) => adjudicateStage(record).outcome !== 'PASS');
  const keep = (record) => {
    records.push(record);
    const judged = adjudicateStage(record);
    evidence.stages.push({ stage: record.stage, outcome: judged.outcome, kind: judged.kind, reasons: judged.reasons,
      values: record.values });
    return judged;
  };
  /**
   * ADMIT one stage: its observations judged by its one judge (JUDGES, the
   * same code the controls run) into its record; a record that does not pass
   * stops the flow, so no later stage runs on an unusable or falsified state.
   */
  const admit = (name, observations) => {
    requireThat(name === current, 'HAW70_ATOMIC_STAGE_ORDER');
    if (keep(judgeStage(name, observations, { key: KEY })).outcome !== 'PASS') throw new StageStop(name);
    gate(name);
    current = REQUIRED_STAGES[REQUIRED_STAGES.indexOf(name) + 1] ?? 'done';
  };

  // Resources this test owns, each registered at its positive receipt.
  const clients = [];
  const children = [];
  /** Every owned work item started and not awaited at once; all are joined before reuse and in teardown. */
  const pending = [];
  let stageRoot = null;
  let linkPath = null;
  let pg = null;
  let admin = null;
  let referenceClient = null;
  let observer = null;
  const aux = { holder: null, reader: null, writer: null, reader2: null, competitor: null };
  const open = { holder: false, writer: false };
  const extensions = [];
  const ownedSlot = (slot, prefix) => ({ slot, prefix, name: null, url: null, createIssued: false,
    createSucceeded: false, receipt: null, dropped: false, absent: null, release: null });
  const owned = { reference: ownedSlot('reference', REFERENCE_PREFIX), trial: ownedSlot('trial', TRIAL_PREFIX) };
  let untouchedBefore = null;
  // Printed in the finally block, in parts.
  let referenceComponents = null;
  const historyReceipts = { reference: null, baseline: null };
  let receiptDefinitions = null;
  let home = null;
  /** Values the try block fixes once and the helpers below read. */
  const fixed = { plan: null, releasedExpected: null, trialOid: null };

  // -- OWNED WORK (see DEADLINES): capped, poisoned on expiry or a client-side error, never reused.
  const usable = (handle) => handle !== null && handle.connected && !handle.closed && !handle.poisoned;
  /** The session that reads a backend's presence: the observer, else admin, else none. */
  const presenceReader = () => (usable(observer) ? observer : usable(admin) ? admin : null);
  /**
   * POISON one of this file's sessions and join its work: its own socket is
   * destroyed (pg rejects every queued query), the work is joined for at most
   * JOIN_CAP_MS and, while a reader is usable, the backend's absence is read.
   */
  const poisonAndJoin = async (handle, reason, live, { teardown = false } = {}) => {
    poisonHandle(handle, reason);
    const joined = live === null ? true : await joinFor(live, teardown ? capped(JOIN_CAP_MS) : workCapped(JOIN_CAP_MS));
    const record = { session: handle.label, pid: handle.pid ?? null, reason, joined, backendGone: null };
    evidence.ownedWork.poisoned.push(record);
    const reader = presenceReader();
    if (handle.pid !== undefined && reader !== null && reader !== handle) {
      const gone = await backendGoneOn(reader, handle.pid, { teardown });
      record.backendGone = gone.ok;
    }
    return record;
  };
  /**
   * ONE OWNED WORK ITEM on one of this file's sessions: refused on a poisoned
   * or closed session; capped (by WORK_LIMIT in the main flow, by
   * HARD_DEADLINE in the teardown); on expiry or a client-side failure the
   * session is poisoned and joined. Never rejects.
   */
  const runOn = async (handle, label, work, capMs, { teardown = false } = {}) => {
    if (handle === null || !usable(handle)) return { ok: false, refused: true };
    evidence.ownedWork.started += 1;
    const result = await within(work, teardown ? capped(capMs) : workCapped(capMs), `${handle.label}:${label}`);
    if (result.timedOut) {
      evidence.ownedWork.timedOut += 1;
      await poisonAndJoin(handle, `${label}_timeout`, result.live, { teardown });
    } else if (!result.ok && !result.skipped && clientSideFailure(errorCode(result.error))) {
      await poisonAndJoin(handle, `${label}_${errorCode(result.error)}`, null, { teardown });
    }
    return result;
  };
  /** Owned work started now and settled later; its entry joins it. */
  const launch = (handle, label, work, capMs) => {
    const entry = { name: label, session: handle.label, issuedMs: monotonicNow(), settledMs: null, result: null };
    entry.promise = runOn(handle, label, work, capMs).then((result) => { entry.result = result; },
      (error) => { entry.result = { ok: false, error }; }).finally(() => { entry.settledMs = monotonicNow(); });
    pending.push(entry);
    return entry;
  };
  /** One statement as owned work; any failure stops the step (an instrument failure: INVALID). */
  const sql = async (handle, label, text, values = [], capMs = READ_CAP_MS) => {
    const result = await runOn(handle, label, () => handle.client.query(text, values), capMs);
    requireThat(result.ok, `HAW70_ATOMIC_INSTRUMENT_${label.toUpperCase()}_${outcomeLabel(result).toUpperCase()}`);
    return result.value;
  };
  const one = async (handle, label, text, values = [], capMs = READ_CAP_MS) => (await sql(handle, label, text, values,
    capMs)).rows[0];
  /** A result as the probes' label: `ok|rowCount|first row`, never a raw message. */
  const stepLabel = (result) => `ok|${result.rowCount ?? '-'}|${result.rows?.[0] === undefined ? 'null'
    : stableJson(result.rows[0])}`;
  /** A rejection as the probes' label: the code; the constraint and message only when they are the expected ones. */
  const rejectLabel = (error, expected) => {
    const [kind, , wantConstraint = '', wantMessage = ''] = expected.split('|');
    const constraint = typeof error?.constraint === 'string' && error.constraint !== ''
      ? (kind === 'reject' && error.constraint === wantConstraint ? wantConstraint : '#other') : '';
    const message = kind === 'reject' && wantMessage !== '' ? (error?.message === wantMessage ? wantMessage : '#other')
      : '';
    return `reject|${errorCode(error)}|${constraint}|${message}`;
  };
  /** A launched entry's label against its expected label. */
  const entryLabel = (entry, expected) => (entry.settledMs === null ? 'unsettled' : entry.result.ok
    ? stepLabel(entry.result.value) : entry.result.error !== undefined ? rejectLabel(entry.result.error, expected)
      : outcomeLabel(entry.result));
  /** Wait for launched entries: each is bounded by its own cap, so this join is bounded too. */
  const settleAll = async (entries) => {
    await Promise.all(entries.map((entry) => entry.promise));
    return entries.every((entry) => entry.settledMs !== null);
  };
  const adminUsable = () => usable(admin) && admin.errors === 0;
  const trialHandles = () => [observer, ...Object.values(aux), ...extensions].filter((handle) => handle !== null);
  /**
   * THE ONE WAIT (pollUntil): `read(leftMs)` until `holds`, by one monotonic
   * deadline -- the cap, never past WORK_LIMIT (HARD_DEADLINE in the
   * teardown), or a caller's earlier one. Each read is given what is left,
   * and none starts with less than POLL_READ_FLOOR_MS left; a success
   * observed after the deadline is a miss (`late`).
   */
  const waitFor = async (read, holds, capMs, { teardown = false, deadline = null } = {}) => {
    const end = monotonicNow() + Math.max(0, teardown ? capped(capMs) : workCapped(capMs));
    return pollUntil({ read, holds, deadline: deadline === null ? end : Math.min(end, deadline),
      floor: POLL_READ_FLOOR_MS });
  };
  /** One backend's absence, read on `reader` within what is left; an unreadable presence is never absence. */
  const backendGoneOn = async (reader, pid, { teardown = false, deadline = null } = {}) => waitFor(async (left) => {
    const read = await runOn(reader, 'backend_present', () => reader.client.query(SQL_BACKEND_PRESENT, [pid]),
      Math.min(OBSERVE_CAP_MS, left), { teardown });
    return read.ok ? read.value.rows[0] : null;
  }, (row) => row === null || (row.sessions === 0 && row.locks === 0), BACKEND_EXIT_WAIT_MS, { teardown, deadline })
    .then((wait) => ({ ok: wait.ok && wait.value !== null, late: wait.late, waitedMs: wait.waitedMs }));
  const backendGone = (pid) => backendGoneOn(observer, pid);

  // The job database and the cluster's roles and settings: read, never written.
  const readJobState = async (handle) => ({
    jobSchema: (await one(handle, 'job_schema', SQL_SCHEMA_DIGEST)).digest,
    jobLedger: sha256(JSON.stringify((await sql(handle, 'job_ledger', SQL_LEDGER, [DEVIATION.name])).rows)),
    cluster: await one(handle, 'job_roles', SQL_ROLES_DIGEST),
  });

  // -- Guards and owned databases (8cd6b435).
  const guardState = async () => one(admin, 'guard_state', SQL_GUARD_STATE, [owned.reference.name,
    owned.reference.receipt?.oid ?? null, owned.trial.name, owned.trial.receipt?.oid ?? null]);
  /** What is still unreleased that a transition of `slot` requires released. */
  const unreleased = (slot) => {
    const list = [];
    if (slot === 'trial') {
      if (referenceClient !== null && !cleanClose(referenceClient.closeResult)) list.push('reference_client');
      if (owned.reference.createIssued && !(owned.reference.dropped && owned.reference.absent === true)) {
        list.push('reference_database');
      }
      if (open.holder) list.push('holder_transaction');
      if (open.writer) list.push('writer_transaction');
      if (extensions.some((handle) => !handle.closed)) list.push('extension_session');
      if (pending.some((entry) => entry.settledMs === null)) list.push('pending_work');
      if (LIVE_WORK.size > 0) list.push('live_work');
      if (evidence.ownedWork.poisoned.length > 0) list.push('poisoned_session');
    }
    return list;
  };
  /**
   * THE TRANSITION GUARD, read and recorded; refuses on any failed condition.
   * `create`: before CREATE, on the admin session. `act`: on the slot's own
   * client, whose connected database's name and OID are read as the target.
   */
  const guard = async (transition, slot, { phase, needMs, client = null }) => {
    const entry = owned[slot];
    const otherEntry = owned[slot === 'reference' ? 'trial' : 'reference'];
    const acting = phase === 'create' ? admin : client;
    const catalog = await guardState();
    const session = { ...(await one(acting, 'guard_identity', SQL_IDENTITY)) };
    const connected = phase === 'act' ? { ...(await one(acting, 'guard_database', SQL_SESSION_DATABASE)) } : null;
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
      processes: { alive: children.filter((child) => child.group !== 'gone').length },
      budget: { leftMs: workLeft(), needMs },
      cleanup: { unreleased: unreleased(slot) },
      failure: notPassed() ? 'STAGE_NOT_PASSED' : null,
      session: { database_name: session.database_name, current_user_name: session.current_user_name,
        session_user_name: session.session_user_name },
      expectedSessionDatabase: phase === 'create' ? REGISTERED_DATABASE : entry.name,
      roles: { before: rolesOf(untouchedBefore.cluster), now: rolesOf(catalog) },
    };
    const verdict = transitionGuard(state);
    evidence.transitions[transition] = { ok: verdict.ok, reasons: verdict.reasons, catalog: state.catalog,
      needMs, checked: ['TARGET', 'OWNERSHIP', 'PROCESS', 'BUDGET', 'CLEANUP', 'FAILURE', 'ROLE'] };
    requireThat(verdict.ok, `HAW70_ATOMIC_GUARD_${transition.toUpperCase()}`);
    return state;
  };
  /**
   * CREATE one owned database from template0, after its guard. Owned only
   * once CREATE returned success AND its name, owner and OID were read back.
   * Its name is never printed.
   */
  const createOwned = async (slot, context) => {
    const entry = owned[slot];
    const name = `${entry.prefix}${context.runId}_${context.runAttempt}_${randomBytes(8).toString('hex')}`;
    requireThat(OWNED_NAME.test(name) && name.startsWith(entry.prefix) && name.length <= 63,
      'HAW70_ATOMIC_OWNED_NAME');
    entry.name = name;
    entry.url = `${REGISTERED_BASE}${name}`;
    requireThat(entry.url.startsWith(`postgresql://hawkview_ci:hawkview_ci@127.0.0.1:5432/${entry.prefix}`)
      && !/[?#]/.test(entry.url), 'HAW70_ATOMIC_OWNED_URL');
    await guard(`create_${slot}`, slot, { phase: 'create', needMs: MINIMUM_TRANSITION_WORK_MS });
    entry.createIssued = true;
    await sql(admin, 'create_database', `CREATE DATABASE "${name}" TEMPLATE template0`, [], ADMIN_CAP_MS);
    entry.createSucceeded = true;
    const created = (await sql(admin, 'created_identity', SQL_SCRATCH_IDENTITY, [name])).rows;
    requireThat(created.length === 1 && created[0].name === name && created[0].owner === REGISTERED_ROLE
      && typeof created[0].oid === 'string' && /^[0-9]+$/.test(created[0].oid), 'HAW70_ATOMIC_OWNED_RECEIPT');
    entry.receipt = Object.freeze({ name, oid: created[0].oid, owner: REGISTERED_ROLE });
    return entry;
  };
  /** One admin read or drop in a release: owned work under the teardown's cap; its result or null. */
  const adminRows = async (label, text, values, capMs) => {
    const read = await runOn(admin, label, () => admin.client.query(text, values), capMs, { teardown: true });
    return read.ok ? read.value.rows : null;
  };
  /**
   * RELEASE one owned database (8cd6b435): dropped only on a receipt, a
   * matching re-read and no connected client session; ordinary DROP, never
   * FORCE; otherwise left for the service teardown. Absence by name and OID
   * is read on every path that can read. ONE release per slot. Every admin
   * statement is owned work: a timed-out admin session is poisoned, never
   * reused, and what it could not confirm stays unconfirmed.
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
      const seen = await adminRows('name_present', SQL_NAME_PRESENT, [entry.name], TEARDOWN_CAP_MS.ownedRead);
      state.absent = seen === null ? null : seen[0].n === 0;
      state.action = state.absent === true ? 'never_created' : 'unverified_left_for_service_teardown';
      entry.absent = state.absent;
      return state;
    }
    const own = slot === 'reference' ? [referenceClient] : trialHandles();
    const checks = {
      ownership: true,
      process: children.every((child) => child.group === 'gone'),
      cleanup: own.every((handle) => handle === null || closedCleanly(handle)) && !open.holder && !open.writer
        && pending.every((entry2) => entry2.settledMs !== null) && LIVE_WORK.size === 0,
      budget: HARD_DEADLINE - monotonicNow() >= TEARDOWN_CAP_MS.ownedRead * 2 + TEARDOWN_CAP_MS.ownedDrop,
      target: null, sessions: null, failure: 'NOT_A_GATE_FOR_RELEASE',
    };
    state.checks = checks;
    const holds = [['process', checks.process], ['cleanup', checks.cleanup], ['budget', checks.budget]]
      .filter(([, ok]) => !ok).map(([label]) => label);
    if (holds.length > 0) {
      state.action = `left_for_service_teardown_${holds.join('_')}`;
    } else {
      const rows = await adminRows('owned_identity', SQL_SCRATCH_IDENTITY, [entry.receipt.name],
        TEARDOWN_CAP_MS.ownedRead);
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
        const dropped = await runOn(admin, 'drop_database', () => admin.client.query(
          `DROP DATABASE "${entry.receipt.name}"`), TEARDOWN_CAP_MS.ownedDrop, { teardown: true });
        state.action = dropped.ok ? 'dropped' : `drop_${outcomeLabel(dropped)}_left_for_service_teardown`;
      }
    }
    const gone = await adminRows('owned_present', SQL_SCRATCH_PRESENT, [entry.receipt.name, entry.receipt.oid],
      TEARDOWN_CAP_MS.ownedRead);
    state.absent = gone === null ? null : gone[0].n === 0;
    entry.dropped = state.action === 'dropped';
    entry.absent = state.absent;
    return state;
  };

  // -- Captures, quiet checks and Prisma steps, on any owned database (8cd6b435), every read owned work.
  const quietOn = async (handle, oid, label, allowed) => {
    const waited = await waitFor(async (left) => (await one(handle, 'other_clients', SQL_OTHER_CLIENTS,
      [oid, allowed], Math.min(OBSERVE_CAP_MS, left))).n, (others) => others === 0, BACKEND_EXIT_WAIT_MS);
    const locks = (await one(handle, 'prisma_locks', SQL_PRISMA_LOCKS, [oid, PRISMA_ADVISORY_KEY])).n;
    evidence.quiet[label] = { otherClients: waited.value, prismaLocks: locks };
    return waited.ok && locks === 0;
  };
  /**
   * ONE COMPLETE CAPTURE, in one REPEATABLE READ READ ONLY transaction on the
   * owned database's own client, as ONE owned work item: every ledger row raw,
   * the ledger table, the schema digest, every table's rows and every
   * sequence, the role digests; with `full`, also the per-kind digests, the
   * keyed per-object components, the structure and the authority table's
   * projection. A failed statement ends its transaction before the refusal.
   */
  const captureOn = async (handle, readsEveryRow, { full = false } = {}) => {
    const read = await runOn(handle, full ? 'capture_full' : 'capture', async () => {
      const client = handle.client;
      const first = async (text, values = []) => (await client.query(text, values)).rows[0];
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      try {
        const rows = (await client.query(SQL_HISTORY_RAW, [DEVIATION.name])).rows.map(rawRow);
        const ledgerTable = await first(SQL_LEDGER_TABLE);
        const schema = await first(SQL_SCHEMA_DIGEST);
        const tables = (await client.query(SQL_DATA_TABLES)).rows;
        const lines = [];
        const entries = [];
        for (const { nsp, rel } of tables) {
          const digest = await first(sqlTableDigest(nsp, rel));
          lines.push(`r|${nsp}.${rel}|${digest.n}|${digest.h}`);
          entries.push({ kind: 'r', name: `${nsp}.${rel}`, n: digest.n, h: digest.h });
        }
        for (const sequence of (await client.query(SQL_DATA_SEQUENCES)).rows) {
          lines.push(`s|${sequence.nsp}.${sequence.seq}|${sequence.last_value}`);
          entries.push({ kind: 's', name: `${sequence.nsp}.${sequence.seq}`, value: sequence.last_value });
        }
        const roles = await first(SQL_ROLES_DIGEST);
        const extra = full ? {
          kinds: (await client.query(SQL_SCHEMA_KINDS)).rows.map((row) => ({ kind: row.kind, items: row.items,
            digest: row.digest, positionless: row.positionless })),
          componentRows: (await client.query(SQL_COMPONENTS)).rows,
          structure: { ...(await first(SQL_STRUCTURE, [`public.${EXACT_SOURCE_INDEX}`])) },
          authorities: tables.some(({ nsp, rel }) => `${nsp}.${rel}` === AUTHORITIES_TABLE)
            ? { ...(await first(SQL_AUTHORITIES_PROJECTION)) } : null,
        } : null;
        await client.query('COMMIT');
        lines.sort(byPath);
        entries.sort((left, right) => byPath(`${left.kind}\n${left.name}`, `${right.kind}\n${right.name}`));
        return { rows, ledgerTable, schema: { digest: schema.digest, items: schema.items },
          data: { digest: sha256(lines.join('\n')), items: lines.length, tables: tables.length,
            complete: readsEveryRow, entries },
          roles: { roles: roles.roles, role_settings: roles.role_settings, server_settings: roles.server_settings },
          extra };
      } catch (error) {
        if (!clientSideFailure(errorCode(error))) await client.query('ROLLBACK').catch(() => {});
        throw error;
      }
    }, CAPTURE_CAP_MS);
    requireThat(read.ok, `HAW70_ATOMIC_CAPTURE_${outcomeLabel(read).toUpperCase()}`);
    const { extra, ...value } = read.value;
    if (!full) return value;
    const keyed = keyComponents(extra.componentRows, KEY);
    requireThat(keyed.ok, `HAW70_ATOMIC_${keyed.reason}`);
    requireThat(kindsAgree(extra.kinds, keyed.components), 'HAW70_ATOMIC_CAPTURE_KINDS');
    return { ...value, kinds: extra.kinds, components: keyed.components, structure: extra.structure,
      authorities: extra.authorities };
  };
  /** A full capture as one comparable string: everything, the identity of the random column included. */
  const fullKey = (read) => canonical({ capture: captureKey(read), kinds: read.kinds,
    components: componentsDigest(read.components), structure: read.structure, authorities: read.authorities });
  const prisma = async (label, appRoot, windowMs, slot) => {
    const entry = owned[slot];
    const run = await runPrisma({ command: 'deploy', appRoot, databaseUrl: entry.url,
      target: { name: entry.receipt.name, oid: entry.receipt.oid }, home, timeoutMs: windowMs, registry: children });
    // One absolute deadline for every scan and pause of the group wait; only an on-time 'gone' counts.
    const group = run.spawned ? await awaitGroupEmpty(run.entry, Math.min(monotonicNow() + GROUP_EXIT_WAIT_MS,
      WORK_LIMIT)) : 'not_spawned';
    const seen = markers(run.text);
    evidence.prisma[label] = { slot, command: 'deploy', status: run.status, signal: run.signal,
      timedOut: run.timedOut, killResult: run.killResult, spawned: run.spawned, groupOwned: run.groupOwned,
      spawnError: run.spawnError, exitConfirmed: run.exitConfirmed, streamsClosed: run.closed,
      streamsForced: run.streamsForced, overflow: run.overflow, windowMs, durationMs: run.durationMs, group,
      markers: seen };
    return { run, seen, group };
  };

  // -- Sessions and observation.
  /** One of this file's sessions: connected within a cap (a connect that outlives it is poisoned), its pid read. */
  const connectOn = async (label, url, options) => {
    const handle = makeClient(pg, clients, label, url, options);
    const connected = await within(() => connectClient(handle), workCapped(READ_CAP_MS), `${label}:connect`);
    if (!connected.ok) {
      if (connected.timedOut || clientSideFailure(errorCode(connected.error))) {
        await poisonAndJoin(handle, 'connect', connected.live ?? null);
      }
      refuse(`HAW70_ATOMIC_CONNECT_${label.toUpperCase()}_${outcomeLabel(connected).toUpperCase()}`);
    }
    handle.pid = (await one(handle, 'pid', EXT_SQL.pid)).pid;
    return handle;
  };
  /**
   * The observer's read of each listed backend: state, wait type, blockers,
   * server-side transaction age and start, and the server's own lock-wait
   * age (pg_locks.waitstart; -1 when not waiting or not yet stamped).
   */
  const statesOf = async (pids, capMs = READ_CAP_MS) => new Map((await sql(observer, 'session_state',
    SQL_SESSION_STATE, [pids], capMs)).rows.map((row) => [row.pid, { state: row.state, wait: row.wait_event_type,
    blockers: [...(row.blockers ?? [])], xactMs: row.xact_ms, xactStartUs: row.xact_start_us ?? '',
    lockWaitMs: Number(row.lock_wait_ms) }]));
  const waitingBehind = (states, pid, blockerPid) => {
    const entry = states.get(pid);
    return entry !== undefined && entry.wait === 'Lock' && entry.blockers.includes(blockerPid);
  };
  const lockSetOf = async (pid) => summarizeLocks((await sql(observer, 'lock_set', SQL_LOCK_SET, [pid])).rows
    .map((row) => ({ ...row })));
  /** ROLLBACK an auxiliary transaction once, as owned work; never retried. */
  const rollbackAux = async (name, { teardown = false } = {}) => {
    if (!open[name]) return 'not_open';
    open[name] = false;
    const handle = aux[name];
    const rolled = await runOn(handle, `${name}_rollback`, () => handle.client.query('ROLLBACK'),
      TEARDOWN_CAP_MS.auxRollback, { teardown });
    return !rolled.ok ? outcomeLabel(rolled)
      : handle.client.getTransactionStatus() === 'I' ? 'rolled_back' : 'failed_transaction_status';
  };
  /** BEGIN an auxiliary transaction, as owned work. */
  const beginAux = async (name) => {
    await sql(aux[name], `${name}_begin`, 'BEGIN');
    open[name] = true;
  };

  // -- The fixture and every REQUIRED outcome, judged on each side alone.
  /** THE FIXTURE, in one transaction, every value fixed: the same bytes in both databases. */
  const fixtureOn = async (handle) => {
    const done = await runOn(handle, 'fixture', async () => {
      await handle.client.query('BEGIN');
      const counts = {};
      for (const statement of FIXTURE_STATEMENTS) {
        counts[statement.name] = (await handle.client.query(statement.sql, statement.parameters)).rowCount;
      }
      await handle.client.query('COMMIT');
      return counts;
    }, READ_CAP_MS);
    requireThat(done.ok && done.value.organizations === 2 && done.value.customer_tenants === 3
      && done.value.tenant_health_snapshots === 3 && done.value.sync_states === 1, 'HAW70_ATOMIC_FIXTURE');
    return done.value;
  };
  /** `body` inside one transaction that is always rolled back; a failed statement still ends it first. */
  const rolledBack = async (handle, body) => {
    await handle.client.query('BEGIN');
    let value;
    try {
      value = await body();
    } catch (error) {
      if (!clientSideFailure(errorCode(error))) await handle.client.query('ROLLBACK').catch(() => {});
      throw error;
    }
    await handle.client.query('ROLLBACK');
    return { value, rolledBack: handle.client.getTransactionStatus() === 'I' ? 'rolled_back'
      : 'failed_transaction_status' };
  };
  /** One statement's label: a design-relevant rejection is a label; a harness failure is thrown (INVALID). */
  const labelOf = async (handle, text, values, expected) => {
    try {
      return stepLabel(await handle.client.query(text, values));
    } catch (error) {
      if (harnessFailure(errorCode(error))) throw error;
      return rejectLabel(error, expected);
    }
  };
  /** One statement in its own transaction, always rolled back: its label and the rollback's. */
  const rolledBackOn = async (handle, label, text, values, expected) => {
    const done = await runOn(handle, label, async () => {
      const result = await rolledBack(handle, () => labelOf(handle, text, values, expected));
      return { label: result.value, rolledBack: result.rolledBack };
    }, READ_CAP_MS);
    requireThat(done.ok, `HAW70_ATOMIC_INSTRUMENT_${label.toUpperCase()}_${outcomeLabel(done).toUpperCase()}`);
    return done.value;
  };
  /** A scoped read as a label: a design-relevant rejection is a label too, never a pass. */
  const scopedRead = async (handle, label, read) => {
    const done = await runOn(handle, label, () => labelOf(handle, read.sql, read.parameters, read.expected),
      READ_CAP_MS);
    requireThat(done.ok, `HAW70_ATOMIC_INSTRUMENT_${label.toUpperCase()}_${outcomeLabel(done).toUpperCase()}`);
    return done.value;
  };
  /** An incoming request as its judge reads it: its label and its own monotonic issue and settle times. */
  const incomingOf = (name, entry, expected, queued) => ({ name, expected, label: entryLabel(entry, expected),
    issuedMs: entry.issuedMs, settledMs: entry.settledMs, queued });
  /** The baseline's own tables and columns, by name. */
  const legacyColumnsOn = async (handle) => (await sql(handle, 'legacy_columns', SQL_TABLE_COLUMNS)).rows
    .map((row) => ({ nsp: row.nsp, rel: row.rel, cols: [...row.cols] }));
  /** Each baseline table restricted to its baseline columns, as a count and a digest. */
  const legacyDigestsOn = async (handle, columns) => {
    const digests = {};
    for (const { nsp, rel, cols } of columns) {
      const row = await one(handle, 'legacy_digest', sqlLegacyDigest(nsp, rel), [cols]);
      digests[`${nsp}.${rel}`] = `${row.n}|${row.h}`;
    }
    return digests;
  };
  /**
   * EVERY REQUIRED VALUE ON ONE SIDE, READ, NEVER JUDGED HERE: the fixture
   * read back, the scoped reads, the legacy writer; with `legacy`, every
   * baseline table restricted to its baseline columns now (its digest before
   * is carried); with `after`, the backfill, the anchor, the sequences, the
   * view and the effective state. requiredVerdict judges these raw values for
   * the reference and the trial alike.
   */
  const requiredOn = async (handle, stage, legacy) => {
    const observed = { fixture: {}, legacy: null, after: null, viewBodyMd5: null };
    for (const entry of FIXTURE_READBACK) {
      const row = await one(handle, `readback_${entry.name}`, entry.sql, entry.parameters);
      observed.fixture[entry.name] = { n: row.n, exact: row.exact };
    }
    observed.scopedSnapshot = await scopedRead(handle, 'scoped_snapshots', SCOPED_SNAPSHOT_READ);
    observed.scopedTenant = await scopedRead(handle, 'scoped_tenants', SCOPED_TENANT_READ);
    observed.writer = await rolledBackOn(handle, 'legacy_writer', LEGACY_WRITER.sql, LEGACY_WRITER.parameters,
      LEGACY_WRITER_EXPECTED);
    if (legacy !== null) {
      observed.legacy = { before: { ...legacy.before }, now: await legacyDigestsOn(handle, legacy.columns) };
    }
    if (stage === 'after') {
      const sequence = await one(handle, 'anchor_state', EXT_SQL.anchorState);
      const floors = await one(handle, 'headroom', EXT_SQL.headroom);
      const { body_md5: bodyMd5, ...viewShape } = { ...(await one(handle, 'view_shape', SQL_VIEW_SHAPE)) };
      observed.viewBodyMd5 = bodyMd5;
      observed.after = {
        untagged: (await one(handle, 'untagged', FIXTURE_UNTAGGED_AFTER.sql)).n,
        backfill: (await sql(handle, 'backfill', SQL_BACKFILL)).rows.map((row) => ({ ...row })),
        anchor: { lastValue: sequence.last_value, isCalled: sequence.is_called, rows: floors.rows,
          floors: floors.floors, floor: floors.floor, revisionFloors: floors.revision_floors,
          revisionFloor: floors.revision_floor },
        sequenceProperties: (await sql(handle, 'sequences', SQL_SEQUENCE_PROPERTIES)).rows.map((row) => ({ ...row })),
        sequenceState: { ...(await one(handle, 'sequence_state', SQL_SEQUENCE_STATE)) },
        viewShape,
        effectiveState: (await one(handle, 'effective_state', SQL_EFFECTIVE_STATE)).state,
      };
    }
    return observed;
  };
  /**
   * BEHAVIOUR PROBES on one side, each in its own transaction, rolled back:
   * every step's label (stopping at the first unexpected one), the rollback,
   * and the exact advance of both sequences across the probe.
   */
  const behaviourOn = async (handle) => {
    const observed = {};
    for (const probe of BEHAVIOUR_PROBES) {
      const before = { ...(await one(handle, 'sequence_state', SQL_SEQUENCE_STATE)) };
      const steps = [];
      const done = await runOn(handle, `probe_${probe.name}`, () => rolledBack(handle, async () => {
        for (const [text, values, expected] of probe.steps) {
          const label = await labelOf(handle, text, values, expected);
          steps.push(label);
          if (label !== expected) break;
        }
      }), READ_CAP_MS * 2);
      requireThat(done.ok, `HAW70_ATOMIC_INSTRUMENT_PROBE_${outcomeLabel(done).toUpperCase()}`);
      const after = { ...(await one(handle, 'sequence_state', SQL_SEQUENCE_STATE)) };
      observed[probe.name] = { steps, rolledBack: done.value.rolledBack,
        sequenceDelta: after.observations !== before.observations ? 'observation_sequence_moved'
          : String(consumedOf(after.invalidations) - consumedOf(before.invalidations)) };
    }
    // Read, never judged here: behaviourChecks judges both sides' observations alike.
    return { observed, final: { ...(await one(handle, 'sequence_state', SQL_SEQUENCE_STATE)) } };
  };

  // -- Starters and interruptions.
  /** A starter's own result, reduced for the evidence: never a digest of data, never a value of a row. */
  const starterRecord = (run) => ({ decision: run.decision, verify: run.verify, status: run.status,
    rolledBack: run.rolledBack, failure: run.failure, poison: run.poison, sent: run.sent,
    envelopeBound: run.envelopeBound, probes: run.probes, boundaries: run.boundaries.length,
    statementsPerMigration: run.statementsPerMigration, anchor: run.anchor, pause: run.pause,
    startedAtMs: run.startedAtMs, deadlineMs: run.deadlineMs, beganAtMs: run.beganAtMs, endedAtMs: run.endedAtMs,
    ops: opsSummary(run.ops), audit: holdAudit(run.ops) });
  /**
   * The starter as owned work on `handle`: its recorder refuses any send at
   * or past ONE absolute deadline -- its own cap's, or a caller's earlier
   * `sharedDeadline` (the competitor's whole path) -- and its judge admits
   * it only by that same deadline (admitRun); a client-side failure inside
   * it poisons the session too. The audit recorded here is evidence; the
   * judges enforce it.
   */
  const starterOn = async (handle, label, capMs = STARTER_CAP_MS, sharedDeadline = null) => {
    const startedMs = monotonicNow();
    const capDeadline = startedMs + Math.max(0, workCapped(capMs));
    const deadline = sharedDeadline === null ? capDeadline : Math.min(capDeadline, sharedDeadline);
    const result = await runOn(handle, label, () => runStarter({ handle, plan: fixed.plan,
      expected: fixed.releasedExpected, deadline }), capMs);
    if (result.ok) evidence.hold.guaranteed.audits[label] = holdAudit(result.value.ops);
    if (result.ok && result.value.poison) await poisonAndJoin(handle, `${label}_client_side`, null);
    return { ...result, elapsedMs: monotonicNow() - startedMs };
  };
  /** The starter launched as owned work and settled later. */
  const launchStarter = (handle, label) => {
    const entry = { name: label, session: handle.label, issuedMs: monotonicNow(), settledMs: null, result: null };
    entry.promise = starterOn(handle, label).then((result) => { entry.result = result; },
      (error) => { entry.result = { ok: false, error }; }).finally(() => { entry.settledMs = monotonicNow(); });
    pending.push(entry);
    return entry;
  };
  const ownerHolders = async (capMs = READ_CAP_MS) => (await one(observer, 'owner_holders', SQL_OWNER_HOLDERS,
    [fixed.trialOid, EXTENSION_OWNER_KEY], capMs)).holders;
  /**
   * JUST BEFORE A LOSS OR A COMMIT, non-blocking observer reads only
   * (pg_stat_activity, pg_locks, catalog lookups): interruptionReady's input.
   */
  const interruptionOn = async (handle, run, queued) => {
    const states = await statesOf([handle.pid, ...queued.map(([, pid]) => pid)]);
    const input = { extPid: handle.pid, session: states.get(handle.pid), holders: await ownerHolders(),
      locks: await lockSetOf(handle.pid), receipt: { ...(await one(observer, 'receipt_visible',
        SQL_RECEIPT_VISIBLE)) },
      queued: queued.map(([entry, pid]) => ({ name: entry.name,
        state: entry.settledMs === null ? states.get(pid) : undefined })),
      pauseLeftMs: run.pause.openUntilMs - monotonicNow(), needMs: INTERRUPT_MARGIN_MS };
    const verdict = interruptionReady(input);
    return { ok: verdict.ok, reasons: verdict.reasons, serverTransactionMs: input.session?.xactMs ?? null,
      pauseLeftMs: input.pauseLeftMs, holders: input.holders.length, locks: input.locks };
  };

  try {
    // -- 0. EVERY CONTROL, on synthetic known-good inputs and their corruptions only, before any database step.
    // No real observation serves as a control, and none has to succeed for a corruption to be detected. The
    // starter, audit, blocking, poll and adjudication controls run the very code the real stages run.
    enter('controls');
    const controlSets = [
      ['start', runStartControls(), SYNTHETIC_START_BASES.length * (START_CONTROLS.length + 1)],
      ['receipt', runReceiptControls(), RECEIPT_CONTROLS.length],
      ['receiptEffects', runReceiptEffectControls(), RECEIPT_EFFECT_CONTROLS.length],
      ['history', runHistoryControls(), HISTORY_CONTROLS.length],
      ['receiptObjects', runReceiptObjectControls(KEY), RECEIPT_OBJECT_CONTROLS.length],
      ['comparison', runComparisonControls(KEY), COMPARISON_CONTROLS.length],
      ['exact', runExactControls(), EXACT_CONTROLS.length],
      ['behaviour', runBehaviourControls(), BEHAVIOUR_CONTROLS.length],
      ['interruption', runInterruptionControls(), INTERRUPTION_CONTROLS.length],
      ['replay', runReplayControls(), REPLAY_CONTROLS.length],
      ['transitionGuard', runTransitionGuardControls(), 2 * (TRANSITION_GUARD_CONTROLS.length + 1)],
      ['origin', runOriginControls(SyntheticDatabaseError), ORIGIN_CONTROLS.length],
      ['poll', await runPollControls(), POLL_CONTROLS.length],
      ['starter', await runStarterControls(SyntheticDatabaseError), STARTER_CONTROL_COUNT],
      ['adjudication', await runAdjudicationControls(KEY, SyntheticDatabaseError), ADJUDICATION_CONTROLS.length],
    ];
    const sets = controlSets.map(([name, results, expected]) => ({ name, expected, count: results.length,
      held: results.filter((entry) => entry.held).length,
      failed: results.filter((entry) => !entry.held).map((entry) => entry.name) }));
    evidence.controls = Object.fromEntries(sets.map(({ name, ...set }) => [name, set]));
    admit('synthetic_controls_before_any_database_step', { sets });

    // -- 1 and 2: nothing beyond node builtins is loaded before these pass; each refuses on any mismatch.
    enter('context');
    const context = requireContext(process.env);
    evidence.context = { event: 'workflow_dispatch', profile: 'fresh', runId: context.runId,
      runAttempt: context.runAttempt };
    enter('source');
    const source = requireSource(context);
    evidence.source = { head: source.head, parent: CANDIDATE_COMMIT, parentTree: CANDIDATE_TREE,
      released: RELEASED_COMMIT, releasedTree: RELEASED_TREE, added: THIS_PATH,
      releasedMigrations: RELEASED_MIGRATIONS.count, candidateMigrations: CANDIDATE_MIGRATIONS.count,
      candidateOnly: CANDIDATE_ONLY, interleavedReleased: INTERLEAVED_RELEASED,
      frozenSources: Object.fromEntries(Object.entries(FROZEN_SOURCES).map(([key, entry]) => [key, entry.blob])),
      frozenLineRanges: FROZEN_LINES.length, prismaCommands: PRISMA_COMMANDS };
    evidence.toolchain = { node: process.version, prisma: PRISMA_VERSION, prismaCliSha256: PRISMA_CLI_SHA256,
      enginesVersion: PRISMA_ENGINES_VERSION, schemaEngines: source.engines, pg: PG_VERSION };
    admit('context_and_source', { expectation: { source: true }, unusable: { context: true } });

    // -- THE INSTALLED pg's own server error class, bound once, then its origin controls on that class.
    enter('modules');
    const staging = await import('./haw70-released-migrations.mjs');
    pg = (await import('pg')).default;
    requireThat(typeof pg?.Client === 'function' && typeof pg?.DatabaseError === 'function',
      'HAW70_ATOMIC_MODULES_PG');
    bindServerErrorClass(pg.DatabaseError);
    const installed = runOriginControls(pg.DatabaseError);
    const installedSet = { name: 'origin_installed', expected: ORIGIN_CONTROLS.length, count: installed.length,
      held: installed.filter((entry) => entry.held).length,
      failed: installed.filter((entry) => !entry.held).map((entry) => entry.name) };
    evidence.controls.originInstalled = installedSet;
    admit('installed_error_class_controls', { sets: [installedSet] });

    // -- Stages: released and candidate app roots from Git blobs only.
    enter('stage');
    const tree = staging.realHaw70MigrationTree(REPO_ROOT, boundedGitSpawnSync);
    stageRoot = mkdtempSync(join(tmpdir(), 'haw70-atomic-'));
    symlinkSync(BACKEND_MODULES, join(stageRoot, 'node_modules'));
    linkPath = join(stageRoot, 'node_modules');
    home = join(stageRoot, 'home');
    mkdirSync(home, { mode: 0o700 });
    const stage = (commit, name, pinned) => {
      const appRoot = join(stageRoot, name);
      mkdirSync(appRoot);
      for (const { source: path, staged } of staging.HAW70_RELEASED_DEPLOY_CONFIG) {
        const id = blobAt(commit, path);
        requireThat(id === PINNED_BLOBS[commit][path], 'HAW70_ATOMIC_STAGE_PIN');
        const bytes = blobBytes(id);
        requireThat(gitBlobId(bytes) === id, 'HAW70_ATOMIC_STAGE_BLOB');
        mkdirSync(dirname(join(appRoot, staged)), { recursive: true });
        writeFileSync(join(appRoot, staged), bytes, { mode: 0o644, flag: 'wx' });
      }
      const receipt = staging.materializeHaw70ReleasedMigrations({ releasedCommit: commit, appRoot, tree });
      const verified = staging.verifyHaw70ReleasedDeployInputs({ releasedCommit: commit, appRoot, tree });
      requireThat(receipt.count === pinned.count && receipt.treeDigest === pinned.treeDigest
        && verified.migrations.count === pinned.count && verified.migrations.treeDigest === pinned.treeDigest,
      'HAW70_ATOMIC_STAGE_DIGEST');
      return appRoot;
    };
    const releasedRoot = stage(RELEASED_COMMIT, 'released', RELEASED_MIGRATIONS);
    const candidateRoot = stage(CANDIDATE_COMMIT, 'candidate', CANDIDATE_MIGRATIONS);
    const scriptBytes = (root, name) => readFileSync(join(root, 'prisma', 'migrations', name, 'migration.sql'));
    const releasedChecksums = new Map(source.releasedNames.map((name) => [name,
      sha256(scriptBytes(releasedRoot, name))]));
    requireThat(source.releasedNames.every((name) => sha256(scriptBytes(candidateRoot, name))
      === releasedChecksums.get(name)), 'HAW70_ATOMIC_STAGE_CARRIED');
    const releasedExpected = source.releasedNames.map((name) => ({ name, checksum: releasedChecksums.get(name) }));
    /** The reference's whole expected ledger: the released 81 and the 20, each with its staged checksum, in order. */
    const candidateExpected = [...releasedExpected, ...CANDIDATE_ONLY.map((name) => ({ name,
      checksum: sha256(scriptBytes(candidateRoot, name)) }))].sort((left, right) => byPath(left.name, right.name));
    requireThat(releasedExpected.length === RELEASED_MIGRATIONS.count
      && candidateExpected.length === CANDIDATE_MIGRATIONS.count
      && new Set(candidateExpected.map((entry) => entry.name)).size === candidateExpected.length,
    'HAW70_ATOMIC_STAGE_EXPECTED_LEDGERS');
    fixed.releasedExpected = releasedExpected;

    // THE PLAN, from the staged candidate bytes: every statement bound; no sent statement sets a timeout.
    const plan = buildPlan(new Map(CANDIDATE_ONLY.map((name) => [name, scriptBytes(candidateRoot, name)])));
    fixed.plan = plan;
    const contention = plan.migrations[CONTENTION_EXPECTED.migration].statements[CONTENTION_EXPECTED.statement];
    const envelopeBound = plan.migrations.reduce((sum, migration) => sum + migration.statements
      .filter((statement) => statement.role.startsWith('envelope_')).length, 0);
    /** What every full apply must show: the plan's own figures (judgeApplied's APPLY_SHAPE). */
    const shape = Object.freeze({ sent: plan.sent, envelopeBound, migrations: CANDIDATE_ONLY.length, probes: 3 });
    evidence.plan = { migrations: plan.migrations.length, sent: plan.sent, envelopeBound,
      deviation: { name: DEVIATION.name, statement: DEVIATION.statement, offset: DEVIATION.offset,
        deviatedSha256: DEVIATION.deviatedSha256 },
      envelopes: Object.fromEntries(MIGRATION_PINS.map((pin) => [pin.name, pin.envelope])),
      sourceDigest: plan.sourceDigest, extensionDigest: plan.extensionDigest, contention: CONTENTION_EXPECTED };
    admit('stage_and_plan', {
      expectation: {
        contention_statement: contention.role === 'verbatim' && codeText(contention.sql,
          scanSql(contention.sql).comments).trim().startsWith(CONTENTION_EXPECTED.text),
        envelope_bound: envelopeBound === 4 * MIGRATION_PINS.filter((pin) => pin.envelope === 'BEGIN_COMMIT').length,
      },
      unusable: { staged: true } });

    /** A Prisma window never extends past WORK_DEADLINE, and is never below its minimum. */
    const deployWindow = (cap, minimum = MINIMUM_DEPLOY_WINDOW_MS) => {
      const available = Math.min(cap, workLeft());
      requireThat(available >= minimum, 'HAW70_ATOMIC_BUDGET_DEPLOY');
      return available;
    };

    // -- The registered service: identity, then the untouched-state digests.
    enter('admin');
    admin = await connectOn('admin', REGISTERED_CONNECTION, ADMIN_OPTIONS);
    const identity = await one(admin, 'identity', SQL_IDENTITY);
    evidence.server = { versionNum: identity.server_version_num };
    const serviceChecks = {
      identity: identity.current_user_name === REGISTERED_ROLE && identity.session_user_name === REGISTERED_ROLE
        && identity.database_name === REGISTERED_DATABASE,
      version: identity.server_version_num >= 160000 && identity.server_version_num < 170000,
      privilege: identity.may_create_database === true,
    };
    if (Object.values(serviceChecks).every((value) => value === true)) untouchedBefore = await readJobState(admin);
    admit('service_identity', { unusable: { ...serviceChecks, untouched_read: untouchedBefore !== null } });

    // ---------------------------------------------------------------------
    // THE REFERENCE: the real two-step Prisma route on the same fixture.
    // Every required outcome is judged against its own expected value; a
    // reference that misses one is no reference (INVALID, never a finding).
    // ---------------------------------------------------------------------
    enter('referenceCreate');
    await createOwned('reference', context);
    const referenceOid = owned.reference.receipt.oid;
    referenceClient = await connectOn('reference', owned.reference.url, OBSERVER_OPTIONS);
    const referenceIdentity = { ...(await one(referenceClient, 'identity', SQL_IDENTITY)) };
    requireThat(referenceIdentity.database_name === owned.reference.receipt.name
      && referenceIdentity.current_user_name === REGISTERED_ROLE
      && referenceIdentity.session_user_name === REGISTERED_ROLE, 'HAW70_ATOMIC_REFERENCE_IDENTITY');
    requireThat((await one(referenceClient, 'bypass', SQL_ROLE_BYPASS)).bypass === true,
      'HAW70_ATOMIC_REFERENCE_READER');

    enter('referenceReleased');
    await guard('reference_released', 'reference', { phase: 'act', client: referenceClient,
      needMs: MINIMUM_FULL_DEPLOY_WINDOW_MS });
    requireThat(await quietOn(referenceClient, referenceOid, 'beforeReferenceReleased', []),
      'HAW70_ATOMIC_NOT_QUIET_REFERENCE');
    const referenceReleased = await prisma('referenceReleased', releasedRoot,
      deployWindow(DEPLOY_CAP_MS.released, MINIMUM_FULL_DEPLOY_WINDOW_MS), 'reference');
    const referenceReleasedClass = classifyReleasedFull(referenceReleased.run, referenceReleased.seen,
      source.releasedNames);
    evidence.reference = { released: referenceReleasedClass };
    admit('reference_released', { expectation: { applied_all_81: referenceReleasedClass === 'APPLIED_ALL_81' },
      unusable: { process_gone: referenceReleased.group === 'gone' } });

    enter('referenceFixture');
    await guard('reference_fixture', 'reference', { phase: 'act', client: referenceClient,
      needMs: MINIMUM_TRANSITION_WORK_MS });
    await fixtureOn(referenceClient);
    const referenceColumns = await legacyColumnsOn(referenceClient);
    const referenceLegacyBefore = await legacyDigestsOn(referenceClient, referenceColumns);
    const referenceBaseline = await requiredOn(referenceClient, 'baseline', null);
    evidence.sides.referenceBaseline = referenceBaseline;
    admit('reference_baseline', { required: referenceBaseline });

    enter('referenceCandidate');
    await guard('reference_candidate', 'reference', { phase: 'act', client: referenceClient,
      needMs: MINIMUM_FULL_DEPLOY_WINDOW_MS });
    requireThat(await quietOn(referenceClient, referenceOid, 'beforeReferenceCandidate', []),
      'HAW70_ATOMIC_NOT_QUIET_REFERENCE');
    const referenceCandidate = await prisma('referenceCandidate', candidateRoot,
      deployWindow(DEPLOY_CAP_MS.candidate, MINIMUM_FULL_DEPLOY_WINDOW_MS), 'reference');
    const referenceCandidateClass = classifyCandidateTwenty(referenceCandidate.run, referenceCandidate.seen);
    evidence.reference.candidate = referenceCandidateClass;
    const referenceDeployed = { applied_all_20: referenceCandidateClass === 'APPLIED_ALL_20' };
    const referenceGone = { process_gone: referenceCandidate.group === 'gone' };
    // Read only once the 20 exist: a read of what never deployed could only fail as an instrument.
    const referenceAfter = referenceDeployed.applied_all_20 && referenceGone.process_gone
      ? await requiredOn(referenceClient, 'after', { columns: referenceColumns, before: referenceLegacyBefore })
      : null;
    evidence.sides.referenceAfter = referenceAfter;
    admit('reference_candidate', { required: referenceAfter, expectation: referenceDeployed,
      unusable: referenceGone });

    enter('referenceRead');
    const referenceQuietA = await quietOn(referenceClient, referenceOid, 'referenceA', []);
    const referenceA = await captureOn(referenceClient, true, { full: true });
    await sleep(1_000);
    const referenceB = await captureOn(referenceClient, true, { full: true });
    const referenceQuietB = await quietOn(referenceClient, referenceOid, 'referenceB', []);
    referenceComponents = referenceA.components;
    /** All 101 rows, each with its receipt: unique names in order, checksums, finished, one step, never rolled back. */
    const referenceHistory = validateHistory(referenceA.rows, candidateExpected);
    historyReceipts.reference = referenceHistory;
    // The probes run only after both captures: their sequence calls are not transactional.
    const referenceBehaviour = await behaviourOn(referenceClient);
    evidence.sides.referenceBehaviour = referenceBehaviour;
    const referenceAdmitted = {
      quiet: referenceQuietA && referenceQuietB,
      stable: fullKey(referenceA) === fullKey(referenceB),
      history: referenceHistory.ok,
      ledgerTable: ledgerTableSound(referenceA.ledgerTable, referenceA.rows.length),
      structure: structureSound(referenceA.structure),
      noReceipt: !referenceA.components.some(inReceipt),
      authorities: referenceA.authorities !== null && referenceA.authorities.n === 3
        && referenceA.authorities.incarnations === 3 && referenceA.authorities.distinct_incarnations === 3,
    };
    evidence.reference = { ...evidence.reference, admitted: referenceAdmitted,
      history: { rows: referenceHistory.rows, expected: referenceHistory.expected, unique: referenceHistory.unique,
        exactNames: referenceHistory.exactNames, failing: referenceHistory.failing, digest: referenceHistory.digest,
        printedAs: 'HAW70_ATOMIC_HISTORY_REFERENCE' },
      schema: referenceA.schema, kinds: referenceA.kinds, structure: referenceA.structure,
      components: { count: referenceA.components.length, byKind: countByKind(referenceA.components),
        digest: componentsDigest(referenceA.components), printedAs: 'HAW70_ATOMIC_REFERENCE_COMPONENTS' },
      data: { digest: referenceA.data.digest, items: referenceA.data.items, tables: referenceA.data.tables } };
    admit('reference_admission', { admitted: referenceAdmitted, behaviour: referenceBehaviour });
    const reference = Object.freeze({ components: referenceA.components, structure: referenceA.structure,
      data: referenceA.data, authorities: referenceA.authorities, roles: referenceA.roles });

    enter('referenceDrop');
    await guard('reference_drop', 'reference', { phase: 'act', client: referenceClient,
      needMs: MINIMUM_TRANSITION_WORK_MS });
    evidence.cleanup.referenceClient = await closeClient(referenceClient, workCapped(TEARDOWN_CAP_MS.clientClose));
    const referenceClientClean = cleanClose(evidence.cleanup.referenceClient) && referenceClient.errors === 0;
    const referenceRelease = referenceClientClean ? await releaseOwned('reference', 'main') : null;
    evidence.reference.release = referenceRelease;
    admit('reference_dropped_before_trial', { unusable: { client_closed: referenceClientClean,
      dropped: referenceRelease !== null && referenceRelease.action === 'dropped'
        && referenceRelease.absent === true } });

    // ---------------------------------------------------------------------
    // THE TRIAL: the unmodified released deploy, the same fixture, then the
    // extension only.
    // ---------------------------------------------------------------------
    enter('trialCreate');
    await createOwned('trial', context);
    fixed.trialOid = owned.trial.receipt.oid;
    const trialOid = fixed.trialOid;
    observer = await connectOn('observer', owned.trial.url, OBSERVER_OPTIONS);
    const observerIdentity = { ...(await one(observer, 'identity', SQL_IDENTITY)) };
    requireThat(observerIdentity.database_name === owned.trial.receipt.name
      && observerIdentity.current_user_name === REGISTERED_ROLE
      && observerIdentity.session_user_name === REGISTERED_ROLE, 'HAW70_ATOMIC_TRIAL_IDENTITY');
    requireThat((await one(observer, 'bypass', SQL_ROLE_BYPASS)).bypass === true, 'HAW70_ATOMIC_TRIAL_READER');

    enter('trialReleased');
    await guard('trial_released', 'trial', { phase: 'act', client: observer, needMs: MINIMUM_FULL_DEPLOY_WINDOW_MS });
    requireThat(await quietOn(observer, trialOid, 'beforeTrialReleased', []), 'HAW70_ATOMIC_NOT_QUIET_TRIAL');
    const trialReleased = await prisma('trialReleased', releasedRoot,
      deployWindow(DEPLOY_CAP_MS.released, MINIMUM_FULL_DEPLOY_WINDOW_MS), 'trial');
    const trialReleasedClass = classifyReleasedFull(trialReleased.run, trialReleased.seen, source.releasedNames);
    evidence.trial.released = trialReleasedClass;
    admit('trial_released', { unusable: { applied_all_81: trialReleasedClass === 'APPLIED_ALL_81',
      process_gone: trialReleased.group === 'gone' } });

    enter('trialBaseline');
    await guard('trial_fixture', 'trial', { phase: 'act', client: observer, needMs: MINIMUM_TRANSITION_WORK_MS });
    await fixtureOn(observer);
    const trialColumns = await legacyColumnsOn(observer);
    const trialLegacyBefore = await legacyDigestsOn(observer, trialColumns);
    const trialBaselineRequired = await requiredOn(observer, 'baseline', null);
    evidence.sides.trialBaseline = trialBaselineRequired;
    const trialBaselineQuiet = await quietOn(observer, trialOid, 'trialBaseline', []);
    const baseline = await captureOn(observer, true, { full: true });
    const baselineKey = fullKey(baseline);
    const baselineStart = { ...(await one(observer, 'sentinels', EXT_SQL.sentinels)) };
    /** All 81 rows, each with its receipt; the trial's ledger must then stay exactly these raw rows. */
    const baselineHistory = validateHistory(baseline.rows, releasedExpected);
    historyReceipts.baseline = baselineHistory;
    evidence.trial.baseline = { rows: baseline.rows.length, schema: baseline.schema,
      ledgerTable: ledgerTableSound(baseline.ledgerTable, baseline.rows.length), sentinels: baselineStart,
      history: { ok: baselineHistory.ok, failing: baselineHistory.failing, digest: baselineHistory.digest,
        printedAs: 'HAW70_ATOMIC_HISTORY_BASELINE' } };
    /** The trial's ledger, raw, must stay exactly the baseline's: zero further Prisma history writes. */
    const historyUnchanged = (read) => canonical(read.rows) === canonical(baseline.rows);
    admit('trial_baseline', { required: trialBaselineRequired, unusable: {
      columns_equal_reference: canonical(trialColumns) === canonical(referenceColumns),
      legacy_equal_reference: canonical(trialLegacyBefore) === canonical(referenceLegacyBefore),
      quiet: trialBaselineQuiet,
      history: baselineHistory.ok,
      ledger_table: evidence.trial.baseline.ledgerTable,
      sentinels: baselineStart.present === 0 && baselineStart.total === 9 && baselineStart.receipt_schema === false
        && baselineStart.receipt_table === false,
    } });

    // -- The attempts' shared steps.
    const auxPids = [];
    /**
     * THE OLD-FIRST START: the released image's own `migrate deploy`, real,
     * against the trial, only when the trial is quiet; its observations are
     * judgeOldStart's (a refusal or a history write is a finding only with
     * its process gone and the ledger read).
     */
    const oldFirstStart = async (label) => {
      await guard(`released_start_${label}`, 'trial', { phase: 'act', client: observer,
        needMs: MINIMUM_DEPLOY_WINDOW_MS });
      const quiet = await quietOn(observer, trialOid, `beforeReleasedStart_${label}`, auxPids);
      if (!quiet) return { quiet, group: null, classification: null, historyUnchanged: null };
      const started = await prisma(`releasedStart_${label}`, releasedRoot, deployWindow(DEPLOY_CAP_MS.releasedNoop),
        'trial');
      const classification = classifyReleasedNoop(started.run, started.seen);
      const after = started.group === 'gone' ? await captureOn(observer, true, { full: true }) : null;
      const observed = { quiet, group: started.group, classification,
        historyUnchanged: after === null ? null : historyUnchanged(after) };
      evidence.releasedStarts[label] = observed;
      return observed;
    };
    /**
     * A FAILED FULL APPLY's own aftermath, observed only for a MEASURED
     * cause (judgeApplied decides): the session closed, the state against the
     * baseline, and the old start. An INVALID cause needs none of them.
     */
    const afterFailureOf = async (run, handle, attempt) => {
      if (run === null || run.status !== 'failed' || classifyStarterFailure(run.failure).class !== 'MEASURED') {
        return null;
      }
      const closed = handle.closed ? cleanClose(handle.closeResult)
        : cleanClose(await closeClient(handle, workCapped(TEARDOWN_CAP_MS.clientClose)));
      const after = await captureOn(observer, true, { full: true });
      return { closed, unchanged: fullKey(after) === baselineKey,
        oldStart: await oldFirstStart(`after_${attempt}_failure`) };
    };
    const snapshotRead = (handle, label) => launch(handle, label, () => handle.client.query(SCOPED_SNAPSHOT_READ.sql,
      SCOPED_SNAPSHOT_READ.parameters), INCOMING_CAP_MS);
    const legacyWrite = (handle, label) => launch(handle, label, () => handle.client.query(LEGACY_WRITER.sql,
      LEGACY_WRITER.parameters), INCOMING_CAP_MS);
    /** Both incoming requests observed waiting behind `pid`, by one deadline; every read within what is left. */
    const queuedBehind = (pid, sample = (states) => states) => waitFor(async (left) => sample(await statesOf([pid,
      aux.reader.pid, aux.writer.pid], Math.min(OBSERVE_CAP_MS, left))),
    (states) => waitingBehind(states, aux.reader.pid, pid) && waitingBehind(states, aux.writer.pid, pid),
    OBSERVE_CAP_MS);

    // -- 1. CONTENTION: a pre-existing reader holds ACCESS SHARE on snapshots.
    enter('attemptContention');
    await guard('attempt_contention', 'trial', { phase: 'act', client: observer, needMs: ATTEMPT_WORK_MS });
    aux.holder = await connectOn('holder', owned.trial.url, HOLDER_OPTIONS);
    aux.reader = await connectOn('reader', owned.trial.url, INCOMING_OPTIONS);
    aux.writer = await connectOn('writer', owned.trial.url, INCOMING_OPTIONS);
    auxPids.push(aux.holder.pid, aux.reader.pid, aux.writer.pid);
    const ext1 = await connectOn('extension1', owned.trial.url, EXTENSION_OPTIONS);
    extensions.push(ext1);
    await beginAux('holder');
    await sql(aux.holder, 'holder_read', HOLDER_READ);
    await beginAux('writer');
    const run1 = launchStarter(ext1, 'starter_contention');
    /** The server's own lock-wait age of the extension's request, sampled on every read until its starter settles. */
    const lockWaits = [];
    const sampled = (states) => {
      const own = states.get(ext1.pid);
      if (own !== undefined) lockWaits.push(own.lockWaitMs);
      return states;
    };
    const ext1Waits = await waitFor(async (left) => sampled(await statesOf([ext1.pid], Math.min(OBSERVE_CAP_MS,
      left))), (states) => waitingBehind(states, ext1.pid, aux.holder.pid), OBSERVE_CAP_MS);
    const r1 = snapshotRead(aux.reader, 'reader_contention');
    const w1 = legacyWrite(aux.writer, 'writer_contention');
    const queued1 = await queuedBehind(ext1.pid, sampled);
    const sampling = await waitFor(async (left) => sampled(await statesOf([ext1.pid], Math.min(OBSERVE_CAP_MS,
      left))), () => run1.settledMs !== null, STARTER_CAP_MS);
    await settleAll([run1, r1, w1]);
    const contentionWriterRollback = await rollbackAux('writer');
    const contentionHolderRollback = await rollbackAux('holder');
    const contended = run1.result.ok ? run1.result.value : null;
    const contentionClosed = cleanClose(await closeClient(ext1, workCapped(TEARDOWN_CAP_MS.clientClose)));
    const afterContention = await captureOn(observer, true, { full: true });
    evidence.attempts.contention = {
      extensionObservedWaitingOnHolder: ext1Waits.ok, waitObservedAfterMs: ext1Waits.waitedMs,
      incomingObservedQueuedBehindExtension: queued1.ok, sampledUntilSettled: sampling.ok,
      lockWaitSamples: lockWaits.filter((value) => value >= 0).length,
      starter: contended === null ? outcomeLabel(run1.result) : starterRecord(contended),
      rollbacks: { writer: contentionWriterRollback, holder: contentionHolderRollback }, closed: contentionClosed,
    };
    admit('bounded_conflict_refusal', { run: contended, extPid: ext1.pid, waiting: ext1Waits, queued: queued1,
      lockWaits, rollbacks: { writer: contentionWriterRollback, holder: contentionHolderRollback },
      closed: contentionClosed, unchanged: fullKey(afterContention) === baselineKey,
      incoming: [incomingOf('reader', r1, SCOPED_SNAPSHOT_READ.expected, true),
        incomingOf('writer', w1, LEGACY_WRITER_EXPECTED, true)] });

    // -- 2. CLIENT LOSS BEFORE COMMIT, with a reader and a writer queued behind the paused extension.
    enter('attemptClientLoss');
    await guard('attempt_client_loss', 'trial', { phase: 'act', client: observer, needMs: ATTEMPT_WORK_MS });
    const ext2 = await connectOn('extension2', owned.trial.url, EXTENSION_OPTIONS);
    extensions.push(ext2);
    const run2Result = await starterOn(ext2, 'starter_client_loss');
    const run2 = run2Result.ok ? run2Result.value : null;
    evidence.attempts.clientLoss = { starter: run2 === null ? outcomeLabel(run2Result) : starterRecord(run2),
      clientElapsedMs: run2Result.elapsedMs };
    admit('first_full_apply_reached_receipt', { run: run2, extPid: ext2.pid, shape,
      afterFailure: await afterFailureOf(run2, ext2, 'client_loss') });
    // Issued only now, so each waits behind the paused extension's ACCESS EXCLUSIVE lock.
    await beginAux('writer');
    const r2 = snapshotRead(aux.reader, 'reader_client_loss');
    const w2 = legacyWrite(aux.writer, 'writer_client_loss');
    const queued2 = await queuedBehind(ext2.pid);
    // Just before the loss: the backend is live, idle in its open transaction, alone owning the key, holding
    // the lock, its receipt invisible, both requests waiting behind it and its pause not yet ending.
    const ready2 = await interruptionOn(ext2, run2, [[r2, aux.reader.pid], [w2, aux.writer.pid]]);
    evidence.attempts.clientLoss.ready = ready2;
    // Not ready: nothing is interrupted; the stage records why and stops (the teardown ends the session).
    if (!(queued2.ok && ready2.ok)) admit('client_loss_before_commit_left_nothing', { run: run2, extPid: ext2.pid,
      ready: ready2, queued: queued2 });
    const lossAtMs = monotonicNow();
    appendNote(run2.ops, 'loss', 'ok', lossAtMs);
    loseClient(ext2);
    const gone2 = await backendGone(ext2.pid);
    const gone2AtMs = monotonicNow();
    const holdersAfterLoss = await ownerHolders();
    await settleAll([r2, w2]);
    const lossWriterRollback = await rollbackAux('writer');
    const afterLoss = await captureOn(observer, true, { full: true });
    // The guarantee re-accounted with the loss as the transaction's end.
    evidence.hold.guaranteed.audits.starter_client_loss = holdAudit(run2.ops);
    evidence.attempts.clientLoss = { ...evidence.attempts.clientLoss, backendGone: gone2.ok,
      backendGoneLate: gone2.late,
      backendGoneAfterMs: gone2.waitedMs, ownerHoldersAfter: holdersAfterLoss.length,
      errorsBeforeLoss: ext2.errorsBeforeLoss, audit: holdAudit(run2.ops) };
    admit('client_loss_before_commit_left_nothing', { run: run2, extPid: ext2.pid, ready: ready2, queued: queued2,
      gone: gone2, holdersAfter: holdersAfterLoss.length, errorsBeforeLoss: ext2.errorsBeforeLoss,
      writerRollback: lossWriterRollback, interruptAtMs: lossAtMs, endObservedMs: gone2AtMs,
      unchanged: fullKey(afterLoss) === baselineKey,
      incoming: [incomingOf('reader', r2, SCOPED_SNAPSHOT_READ.expected, true),
        incomingOf('writer', w2, LEGACY_WRITER_EXPECTED, true)] });
    admit('old_first_start_after_client_loss', await oldFirstStart('afterClientLoss'));

    // -- 3. COMMIT WITH THE ACKNOWLEDGEMENT LOST.
    enter('attemptCommit');
    await guard('attempt_commit', 'trial', { phase: 'act', client: observer, needMs: ATTEMPT_WORK_MS });
    aux.reader2 = await connectOn('reader2', owned.trial.url, INCOMING_OPTIONS);
    aux.competitor = await connectOn('competitor', owned.trial.url, COMPETITOR_OPTIONS);
    auxPids.push(aux.reader2.pid, aux.competitor.pid);
    const ext3 = await connectOn('extension3', owned.trial.url, EXTENSION_OPTIONS);
    extensions.push(ext3);
    const run3Result = await starterOn(ext3, 'starter_commit');
    const run3 = run3Result.ok ? run3Result.value : null;
    evidence.attempts.commit = { starter: run3 === null ? outcomeLabel(run3Result) : starterRecord(run3),
      clientElapsedMs: run3Result.elapsedMs };
    admit('second_full_apply_reached_receipt', { run: run3, extPid: ext3.pid, shape,
      afterFailure: await afterFailureOf(run3, ext3, 'commit') });

    // Incoming sessions while the hold lasts: two on the snapshot table, one on the tenant table.
    await beginAux('writer');
    const r3 = snapshotRead(aux.reader, 'reader_commit');
    const w3 = legacyWrite(aux.writer, 'writer_commit');
    const o3 = launch(aux.reader2, 'reader_tenants_commit', () => aux.reader2.client.query(SCOPED_TENANT_READ.sql,
      SCOPED_TENANT_READ.parameters), INCOMING_CAP_MS);
    const queued3 = await queuedBehind(ext3.pid);
    const tenantsSettledDuringHold = await joinFor(o3.promise, workCapped(OBSERVE_CAP_MS));

    // THE COMPETING STARTER, as ONE path under ONE cap, only while the pause has room for it: the same
    // starter code, refused without ownership; then a bounded blocking request for the key, refused by its
    // own lock wait. OVERLAP is proven by the observer: the extension alone holding the key, idle in the SAME
    // transaction, in a read that ended before the competitor's first operation and in one that began after
    // its last; an advisory transaction lock outlives neither.
    const sessionRead = async () => {
      const readStartedMs = monotonicNow();
      const holders = await ownerHolders();
      const own = (await statesOf([ext3.pid])).get(ext3.pid);
      return { holders, session: own === undefined ? null : { state: own.state, xactStartUs: own.xactStartUs },
        readStartedMs, readEndedMs: monotonicNow() };
    };
    const competitorObservation = { extPid: ext3.pid, pauseLeftMs: run3.pause.openUntilMs - monotonicNow(),
      starter: null, blocking: null, before: null, after: null, startedMs: null, endedMs: null };
    if (competitorObservation.pauseLeftMs >= COMPETITOR_PAUSE_NEED_MS) {
      competitorObservation.before = await sessionRead();
      const startedMs = monotonicNow();
      const competitorDeadline = startedMs + Math.max(0, workCapped(COMPETITOR_CAP_MS));
      // ONE deadline for the whole path: the starter's recorder and the blocking request's both stop at it.
      const competing = await starterOn(aux.competitor, 'competitor_starter', COMPETITOR_CAP_MS, competitorDeadline);
      const blocking = await runOn(aux.competitor, 'competitor_blocking', () => runBlocking({ handle: aux.competitor,
        deadline: competitorDeadline }), Math.max(0, competitorDeadline - monotonicNow()));
      if (blocking.ok && blocking.value.poison) {
        await poisonAndJoin(aux.competitor, 'competitor_blocking_client_side', null);
      }
      competitorObservation.endedMs = monotonicNow();
      competitorObservation.startedMs = startedMs;
      competitorObservation.starter = competing.ok ? competing.value : null;
      competitorObservation.blocking = blocking.ok ? blocking.value : null;
      competitorObservation.after = await sessionRead();
    }
    evidence.attempts.commit.competitor = { pauseLeftMs: competitorObservation.pauseLeftMs,
      starter: competitorObservation.starter === null ? null : starterRecord(competitorObservation.starter),
      blocking: competitorObservation.blocking === null ? null : { acquired: competitorObservation.blocking.acquired,
        request: competitorObservation.blocking.request, rolledBack: competitorObservation.blocking.rolledBack,
        ops: opsSummary(competitorObservation.blocking.ops) },
      before: competitorObservation.before, after: competitorObservation.after,
      elapsedMs: competitorObservation.startedMs === null ? null
        : competitorObservation.endedMs - competitorObservation.startedMs, capMs: COMPETITOR_CAP_MS };
    admit('competing_start_refused_without_ownership', competitorObservation);

    // Just before the COMMIT, the same readiness as before the loss.
    const ready3 = await interruptionOn(ext3, run3, [[r3, aux.reader.pid], [w3, aux.writer.pid]]);
    evidence.attempts.commit.ready = ready3;
    if (!(queued3.ok && ready3.ok)) admit('commit_with_lost_acknowledgement_observed', { run: run3,
      extPid: ext3.pid, ready: ready3, queued: queued3 });
    // COMMIT, written raw; the reply is never read; the observer alone decides, by one deadline.
    const commitAtMs = monotonicNow();
    const written = await writeRawCommit(ext3, workCapped(OBSERVE_CAP_MS));
    appendNote(run3.ops, 'commit_raw', written.ok ? 'ok' : outcomeLabel(written), commitAtMs);
    if (!written.ok) await poisonAndJoin(ext3, `raw_commit_${outcomeLabel(written)}`, written.live ?? null);
    // Each of its two reads starts only with the floor left, is handed what is left when IT starts, and counts
    // only if it ended by the one deadline (readAllBy); an incomplete pair is a miss.
    const committed = await waitFor((left, deadline) => readAllBy({ deadline, floor: POLL_READ_FLOOR_MS,
      reads: commitReads(async (readLeft) => ({ ...(await one(observer, 'receipt_visible', SQL_RECEIPT_VISIBLE, [],
        Math.min(OBSERVE_CAP_MS, readLeft))) }), (readLeft) => ownerHolders(Math.min(OBSERVE_CAP_MS, readLeft))) }),
    commitObserved, OBSERVE_CAP_MS);
    const commitObservedMs = monotonicNow();
    loseClient(ext3);
    const gone3 = await backendGone(ext3.pid);
    const holdersAfterCommit = await ownerHolders();
    await settleAll([r3, w3, o3]);
    const commitWriterRollback = await rollbackAux('writer');
    // The guarantee re-accounted with the raw COMMIT in the slot the pause clamp reserved for it.
    evidence.hold.guaranteed.audits.starter_commit = holdAudit(run3.ops);
    evidence.commit = { written: outcomeLabel(written), observed: committed.ok, observedLate: committed.late,
      observedAfterMs: committed.waitedMs, observedReads: committed.value === null ? null
        : { complete: committed.value.complete, missing: committed.value.missing, why: committed.value.why },
      backendGone: gone3.ok, errorsBeforeLoss: ext3.errorsBeforeLoss,
      tenantsReaderCompletedDuringHold: tenantsSettledDuringHold, audit: holdAudit(run3.ops) };
    admit('commit_with_lost_acknowledgement_observed', { run: run3, extPid: ext3.pid, ready: ready3, queued: queued3,
      written: written.ok ? 'ok' : outcomeLabel(written), committed, gone: gone3,
      holdersAfter: holdersAfterCommit.length, errorsBeforeLoss: ext3.errorsBeforeLoss,
      writerRollback: commitWriterRollback, interruptAtMs: commitAtMs, endObservedMs: commitObservedMs,
      incoming: [incomingOf('reader', r3, SCOPED_SNAPSHOT_READ.expected, true),
        incomingOf('writer', w3, LEGACY_WRITER_EXPECTED, true),
        incomingOf('tenants', o3, SCOPED_TENANT_READ.expected, false)] });

    // -- THE RECEIPT, verified by the observer against effects it recomputes itself.
    enter('verifyReceipt');
    await guard('verify_receipt', 'trial', { phase: 'act', client: observer, needMs: MINIMUM_TRANSITION_WORK_MS });
    const receiptRows = (await sql(observer, 'receipt_rows', EXT_SQL.receiptRows)).rows.map((row) => ({ ...row }));
    const schemaNow = await one(observer, 'schema_digest', SQL_SCHEMA_DIGEST);
    const tablesNow = await runOn(observer, 'table_digest', () => tableDigestOn(plainSend(observer.client)),
      CAPTURE_CAP_MS);
    requireThat(tablesNow.ok, `HAW70_ATOMIC_INSTRUMENT_TABLE_DIGEST_${outcomeLabel(tablesNow).toUpperCase()}`);
    const privacy = { ...(await one(observer, 'receipt_privacy', SQL_RECEIPT_PRIVACY)) };
    receiptDefinitions = { ...(await one(observer, 'receipt_definitions', SQL_RECEIPT_DEFINITIONS)) };
    evidence.receipt = { rows: receiptRows.length, tables: tablesNow.value.tables, privacy,
      definitionsPrintedAs: 'HAW70_ATOMIC_RECEIPT_DEFINITIONS' };
    // A disagreement with the static derivation of the definitions is the expectation's, not the design's.
    admit('receipt_verified_independently', { rows: receiptRows, written: run3.receipt, schemaDigest: schemaNow.digest,
      tableDigest: tablesNow.value.digest, sourceDigest: plan.sourceDigest, definitions: receiptDefinitions,
      privacy });
    admit('old_first_start_after_commit', await oldFirstStart('afterCommit'));

    // -- THE REPLAY: the same starter again, bound to the effects the observer verified.
    enter('replay');
    await guard('replay', 'trial', { phase: 'act', client: observer, needMs: ATTEMPT_WORK_MS });
    const beforeReplay = await captureOn(observer, true, { full: true });
    const ext4 = await connectOn('extension4', owned.trial.url, EXTENSION_OPTIONS);
    extensions.push(ext4);
    const replayed = await starterOn(ext4, 'starter_replay');
    const replayClosed = await closeClient(ext4, workCapped(TEARDOWN_CAP_MS.clientClose));
    const afterReplay = await captureOn(observer, true, { full: true });
    evidence.replay = { starter: replayed.ok ? starterRecord(replayed.value) : outcomeLabel(replayed),
      clientElapsedMs: replayed.elapsedMs, closed: replayClosed };
    admit('replay_bound_to_verified_effects', { run: replayed.ok ? replayed.value : null,
      closed: cleanClose(replayClosed), verified: { row: receiptRows[0] ?? null, schemaDigest: schemaNow.digest },
      unchanged: fullKey(beforeReplay) === fullKey(afterReplay), elapsedMs: replayed.elapsedMs });

    // -- REPEAT VALIDATION, THE TRIAL'S OWN REQUIRED OUTCOMES, THEN THE COMPARISON WITH THE REFERENCE.
    enter('trialRead');
    const trialQuietA = await quietOn(observer, trialOid, 'trialA', auxPids);
    const trialA = await captureOn(observer, true, { full: true });
    await sleep(1_000);
    const trialB = await captureOn(observer, true, { full: true });
    const trialQuietB = await quietOn(observer, trialOid, 'trialB', auxPids);
    const trialHistory = validateHistory(trialA.rows, releasedExpected);
    evidence.trial.repeat = { stable: fullKey(trialA) === fullKey(trialB), historyUnchanged: historyUnchanged(trialA),
      history: { ok: trialHistory.ok, failing: trialHistory.failing, digest: trialHistory.digest,
        equalToBaseline: trialHistory.digest === baselineHistory.digest },
      ledgerTable: ledgerTableSound(trialA.ledgerTable, trialA.rows.length),
      structure: structureSound(trialA.structure),
      schema: trialA.schema, components: { count: trialA.components.length, byKind: countByKind(trialA.components),
        digest: componentsDigest(trialA.components) } };
    admit('repeat_validation', { quiet: trialQuietA && trialQuietB, stable: evidence.trial.repeat.stable,
      ledgerTable: evidence.trial.repeat.ledgerTable, historyUnchanged: evidence.trial.repeat.historyUnchanged,
      historyOk: trialHistory.ok });

    enter('trialRequired');
    // The same exact expectations the reference already met, judged by the same requiredVerdict: here a miss,
    // preservation included, is the extension's (FALSIFIED).
    const trialAfter = await requiredOn(observer, 'after', { columns: trialColumns, before: trialLegacyBefore });
    evidence.sides.trialAfter = trialAfter;
    const trialBehaviour = await behaviourOn(observer);
    evidence.sides.trialBehaviour = trialBehaviour;
    admit('required_outcomes_on_each_side', { required: trialAfter, behaviour: trialBehaviour });

    enter('compare');
    const trialSide = Object.freeze({ components: trialA.components, structure: trialA.structure, data: trialA.data,
      authorities: trialA.authorities, roles: trialA.roles });
    // A divergence is a finding only here, with every earlier stage passed and both sides valid.
    admit('comparison', { reference, trial: trialSide,
      referenceAfter: { viewBodyMd5: referenceAfter.viewBodyMd5, legacy: referenceAfter.legacy.now },
      trialAfter: { viewBodyMd5: trialAfter.viewBodyMd5, legacy: trialAfter.legacy.now } });
    step = 'done';
    evidence.step = 'done';
  } catch (error) {
    // A stage that did not pass has its record already. Anything else thrown is the record of the stage
    // being observed: an expectation of this file's, or an instrument, time or provenance condition.
    if (!(error instanceof StageStop)) {
      const label = error instanceof Refusal ? error.message.replace(/^HAW70_ATOMIC_/, '')
        : `STEP_${step}_${errorCode(error)}`;
      keep(stageRecord(current === 'done' ? 'cleanup' : current,
        { [label.startsWith('EXPECTATION_') ? 'expectation' : 'unusable']: [label] }));
    }
    evidence.failure = error.message;
  } finally {

    // TEARDOWN (8cd6b435's order and bounds): every step recorded, none
    // skipped by another's failure, every wait capped by HARD_DEADLINE.
    // Extension sessions first, so no lock this file holds outlives them.
    const cleanup = evidence.cleanup;

    // 1. Prisma processes: owned kills only, then /proc reads.
    cleanup.processes = await settleChildren(children, capped(TEARDOWN_CAP_MS.processes));

    // 2. Extension sessions: closed (ending any open transaction), lost by design, or poisoned.
    const extensionClosed = {};
    for (const handle of extensions) {
      extensionClosed[handle.label] = await closeClient(handle, capped(TEARDOWN_CAP_MS.clientClose));
    }
    cleanup.extensions = extensionClosed;

    // 3. The auxiliary transactions: ROLLBACK once each, never retried.
    cleanup.holder = await rollbackAux('holder', { teardown: true });
    cleanup.writer = await rollbackAux('writer', { teardown: true });

    // 4. Every other client except admin, closed or its own socket destroyed.
    const closed = {};
    for (const handle of clients) {
      if (handle === admin || extensions.includes(handle)) continue;
      closed[handle.label] = await closeClient(handle, capped(TEARDOWN_CAP_MS.clientClose));
    }
    cleanup.clients = closed;

    // 5. Owned work: every launched item joined, then every item that ever outlived its cap.
    const joinedPending = await joinFor(Promise.all(pending.map((entry) => entry.promise)),
      capped(TEARDOWN_CAP_MS.pending));
    cleanup.pending = { started: pending.length, joined: joinedPending,
      unsettled: pending.filter((entry) => entry.settledMs === null).length };
    cleanup.liveWork = await joinLiveWork(capped(TEARDOWN_CAP_MS.liveWork));

    // 6. Every poisoned session's backend, confirmed gone on the admin session where not yet confirmed, all
    // by ONE deadline: each wait is given only what is left of the poisoned allowance and no read starts at
    // or after it (an unconfirmed one stays a problem).
    const poisonedEnd = monotonicNow() + Math.max(0, capped(TEARDOWN_CAP_MS.poisoned));
    for (const record of evidence.ownedWork.poisoned) {
      if (record.backendGone === true || record.pid === null || !adminUsable() || monotonicNow() >= poisonedEnd) {
        continue;
      }
      record.backendGone = (await backendGoneOn(admin, record.pid, { teardown: true, deadline: poisonedEnd })).ok;
    }
    cleanup.poisoned = evidence.ownedWork.poisoned.map(({ session, reason, joined, backendGone }) => ({ session,
      reason, joined, backendGone }));

    // 7. The owned databases, each released at most once, then one read of both slots and every prefixed one.
    cleanup.owned = { reference: await releaseOwned('reference', 'teardown'),
      trial: await releaseOwned('trial', 'teardown') };
    if (adminUsable() && untouchedBefore !== null) {
      const final = await adminRows('guard_state', SQL_GUARD_STATE, [owned.reference.name,
        owned.reference.receipt?.oid ?? null, owned.trial.name, owned.trial.receipt?.oid ?? null],
      TEARDOWN_CAP_MS.ownedRead);
      cleanup.leftovers = final !== null ? { reference: final[0].reference, trial: final[0].trial,
        prefixed: final[0].prefixed } : 'unread';
    } else {
      cleanup.leftovers = admin === null ? 'never_connected' : 'unread_admin_unusable';
    }

    // 8. The job database, roles and settings, read again on every path that read them first.
    if (untouchedBefore !== null) {
      if (adminUsable()) {
        const third = TEARDOWN_CAP_MS.untouched / 3;
        const schema = await adminRows('job_schema', SQL_SCHEMA_DIGEST, [], third);
        const ledger = await adminRows('job_ledger', SQL_LEDGER, [DEVIATION.name], third);
        const roles = await adminRows('job_roles', SQL_ROLES_DIGEST, [], third);
        cleanup.untouched = schema !== null && ledger !== null && roles !== null ? {
          jobSchema: schema[0].digest === untouchedBefore.jobSchema,
          jobLedger: sha256(JSON.stringify(ledger)) === untouchedBefore.jobLedger,
          roles: roles[0].roles === untouchedBefore.cluster.roles,
          roleSettings: roles[0].role_settings === untouchedBefore.cluster.role_settings,
          serverSettings: roles[0].server_settings === untouchedBefore.cluster.server_settings,
        } : 'unread';
      } else {
        cleanup.untouched = 'unread_admin_unusable';
      }
      evidence.untouched = cleanup.untouched;
    }

    // 9. The admin client, last.
    cleanup.admin = admin === null ? 'never_opened' : await closeClient(admin, capped(TEARDOWN_CAP_MS.clientClose));

    // 10. The stage: the node_modules link removed by itself first, so removal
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

    // 11. Client errors, on any client, at any time; for a client lost by design, those before the loss.
    cleanup.clientErrors = Object.fromEntries(clients.map((handle) => [handle.label, countedErrors(handle)]));
    cleanup.lostByDesign = clients.filter((handle) => handle.lost === true).map((handle) => handle.label);

    evidence.budget.elapsedMs = monotonicNow() - T0;
    evidence.budget.withinHardDeadline = monotonicNow() <= HARD_DEADLINE;

    // THE VERDICT, decided ONCE by the one adjudicator over every stage's record and the cleanup's record,
    // BEFORE the evidence line: a cleanup problem makes the run INVALID whatever was found; then the first
    // stage that did not pass decides; a proof needs every required stage passed, in order, and the flow done.
    const problems = cleanupProblems({ cleanup, extensionsClosed: extensions.every(closedCleanly),
      poisoned: evidence.ownedWork.poisoned.length, adminOpened: admin !== null,
      untouchedRead: untouchedBefore !== null,
      staged: stageRoot !== null, withinHardDeadline: evidence.budget.withinHardDeadline });
    cleanup.problems = problems;
    const verdict = adjudicate({ records, cleanup: judgeCleanup(problems), done: step === 'done' });
    evidence.verdict = verdict;
    evidence.outcome = verdict.outcome;
    if (verdict.outcome === PROVED_OUTCOME) {
      evidence.disposition = 'FIXTURE_ONLY_FROZEN_81_TO_101_ROUTE_REMAINS_MANDATORY_NO_SUBSTITUTE_QUALIFIED';
      evidence.failure = null;
    } else {
      evidence.disposition = null;
      evidence.failure = `HAW70_ATOMIC_${verdict.outcome}_AT_${String(verdict.stage).toUpperCase()}_`
        + `${verdict.reasons.slice(0, 4).join('_')}`;
    }
    // Receipts in parts, each part carrying the digest of its whole set.
    const printParts = (label, items, perLine, digest, field) => {
      const parts = Math.ceil(items.length / perLine);
      for (let part = 0; part < parts; part += 1) {
        t.diagnostic(`${label} ${JSON.stringify({ part: part + 1, of: parts, digest, count: items.length,
          [field]: items.slice(part * perLine, (part + 1) * perLine) })}`);
      }
    };
    if (referenceComponents !== null) {
      printParts('HAW70_ATOMIC_REFERENCE_COMPONENTS', referenceComponents.map(componentRecord), COMPONENTS_PER_LINE,
        componentsDigest(referenceComponents), 'components');
    }
    for (const [label, history] of [['HAW70_ATOMIC_HISTORY_REFERENCE', historyReceipts.reference],
      ['HAW70_ATOMIC_HISTORY_BASELINE', historyReceipts.baseline]]) {
      if (history !== null && Array.isArray(history.receipts)) {
        printParts(label, history.receipts, HISTORY_ROWS_PER_LINE, history.digest, 'receipts');
      }
    }
    if (receiptDefinitions !== null) {
      t.diagnostic(`HAW70_ATOMIC_RECEIPT_DEFINITIONS ${JSON.stringify(receiptDefinitions)}`);
    }
    t.diagnostic(`HAW70_ATOMIC_EVIDENCE ${JSON.stringify(evidence)}`);
  }

  // Only the adjudicated verdict passes or fails this test: anything but a proof on the fixture is a refusal.
  if (evidence.outcome !== PROVED_OUTCOME) throw new Refusal(evidence.failure);
});
