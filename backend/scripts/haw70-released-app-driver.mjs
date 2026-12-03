/**
 * Drive the ACTUAL released application, in its own process, over a line
 * protocol.
 *
 * ORDER MATTERS HERE. The target guard runs BEFORE any application import and
 * before any connection, and its caller objects are DERIVED -- the checkout
 * from real `git rev-parse`, the old build from the materialization receipt --
 * so an environment that merely says the right thing cannot qualify a
 * different checkout. Then outbound observation is installed. Only then is the
 * released application imported.
 *
 * WHAT IS REAL. The released `PrismaService` with its own adapter and pool, the
 * released validation, transaction boundaries and persistence, the released
 * `SchedulerTokenVerifier` verifying a real `Authorization` header, and a real
 * HTTP server carrying real requests to the released controller. All against
 * the migrated candidate schema, with the released application's own generated
 * client.
 *
 * WHAT IS SYNTHETIC, and nothing else is: the single `fetchGraphPage` network
 * seam, the provider-facing constructor dependencies, and a barrier that parks
 * one identified transaction so genuine in-flight overlap can be observed.
 */

import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import {
  assertHaw70BoundsFitParent, createHaw70StartupLifecycle, HAW70_PARENT_BOUNDS,
} from './haw70-startup-lifecycle.mjs';
import {
  compileHaw70GraphScenario, createHaw70GraphLedger, createHaw70GraphTransport,
} from './haw70-graph-scenario.mjs';
import {
  digestHaw70GeneratedClient, realHaw70CandidateGit, verifyHaw70CandidateWorktree,
} from './haw70-candidate-identity.mjs';

const argument = (name) => {
  const index = process.argv.indexOf(`--${name}`);
  return index < 0 ? undefined : process.argv[index + 1];
};
const appRoot = argument('app-root');
const receiptPath = argument('receipt');
/**
 * THE ROLE. `released` (the default, and the only role the original witness
 * uses) runs the materialized released application and owns the identity
 * issuer. `candidate` runs the CANDIDATE application from the actual
 * checkout's own source and generated client, in its own process on its own
 * declared port, and verifies tokens against the SAME issuer the released
 * driver serves -- one Supabase project, as in production, so one minted
 * identity is valid at both processes during an overlap.
 */
const role = argument('role') ?? 'released';
if (role !== 'released' && role !== 'candidate') throw new Error('--role must be released or candidate');
/**
 * THE MEASUREMENT INSTRUMENTATION, NAMED AT LAUNCH. `capture` is the default
 * and what every launch without the flag gets: the candidate's pg capture seam
 * (below) and, in every role, the transaction hold. `none` is candidate-only
 * and installs NEITHER -- no wrapper on pg's Client.query or Pool.connect and
 * no Proxy around prisma.$transaction -- so the process serves through the
 * application's own request path, its logging included, carrying nothing of
 * this witness but what every role carries: the network policy, the startup
 * lifecycle and the provider seams. Such a process cannot open a capture, park
 * a transaction or report pool counters; the parent measures it from outside
 * and proves its work complete from the database. `ready` reports what was
 * actually installed, so the parent asserts the mode rather than assuming it.
 */
const instrumentationMode = argument('instrumentation') ?? 'capture';
if (instrumentationMode !== 'capture' && instrumentationMode !== 'none') {
  throw new Error('--instrumentation must be capture or none');
}
if (instrumentationMode === 'none' && role !== 'candidate') {
  throw new Error('only the candidate runs without instrumentation');
}
if (typeof appRoot !== 'string' || !isAbsolute(appRoot)) throw new Error('--app-root must be absolute');
if (typeof receiptPath !== 'string' || !isAbsolute(receiptPath)) throw new Error('--receipt must be absolute');
if (process.cwd() !== appRoot) throw new Error('the driver must run with cwd at the materialized app root');

// ---------------------------------------------------------------------------
// 1. QUALIFY THE TARGET, BEFORE ANY IMPORT OR CONNECTION.
// ---------------------------------------------------------------------------
const { assertHaw70MixedVersionWitnessTarget, HAW70_REGISTERED_CONNECTION } =
  await import(join(import.meta.dirname, 'haw70-mixed-version-target.mjs'));

const workspace = process.env.GITHUB_WORKSPACE;
if (typeof workspace !== 'string' || !isAbsolute(workspace)) {
  throw new Error('GITHUB_WORKSPACE must name the actual checkout');
}
/** Derived from the real repository, not supplied. */
const git = (...args) => {
  const result = spawnSync('/usr/bin/git', ['-C', workspace, ...args], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git ${args[0]} failed in the actual checkout`);
  return result.stdout.trim();
};
const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
const target = assertHaw70MixedVersionWitnessTarget({
  environment: process.env,
  expectedCandidateCommit: git('rev-parse', 'HEAD'),
  expectedReleasedCommit: receipt.releasedCommit,
  actualCheckout: { head: git('rev-parse', 'HEAD'), tree: git('rev-parse', 'HEAD^{tree}') },
  materializedOldBuild: {
    releasedCommit: receipt.releasedCommit,
    schemaSha256: receipt.generatedClient.schema.sha256,
    generatedClientFileCount: receipt.generatedClient.fileCount,
    generatedClientByteTotal: receipt.generatedClient.byteTotal,
  },
});

/**
 * THE CANDIDATE BUILD, BOUND BEFORE ANYTHING IS IMPORTED OR CONNECTED.
 *
 * A HEAD and tree read from Git are a label; the candidate imports the WORKING
 * TREE. So the candidate role refuses unless (haw70-candidate-identity.mjs):
 * every tracked file under backend/src and the load configuration hash to the
 * claimed commit's blobs with nothing untracked or linked beside them, and the
 * generated client it will load has exactly the digest the parent derived by
 * regenerating from that commit's schema with the pinned CLI
 * (`--candidate-client`). Both checks run here, before the network policy is
 * installed and before the first application import.
 */
function candidateBuild() {
  if (appRoot !== join(workspace, 'backend')) throw new Error('the candidate runs only from the actual checkout');
  const expectedClient = argument('candidate-client');
  if (!/^[0-9a-f]{64}$/.test(expectedClient ?? '')) {
    throw new Error('the candidate role needs the derived client digest (--candidate-client)');
  }
  const commit = git('rev-parse', 'HEAD');
  const source = verifyHaw70CandidateWorktree({ repositoryRoot: workspace, commit,
    git: realHaw70CandidateGit(workspace) });
  const client = digestHaw70GeneratedClient(join(appRoot, 'src', 'generated', 'prisma'));
  if (client.digest !== expectedClient) throw new Error('HAW70_CANDIDATE_CLIENT_NOT_DERIVED_FROM_THE_COMMIT');
  return Object.freeze({
    commit,
    tree: git('rev-parse', 'HEAD^{tree}'),
    source,
    schemaSha256: createHash('sha256').update(readFileSync(join(appRoot, 'prisma', 'schema.prisma'))).digest('hex'),
    generatedClient: client,
  });
}
const build = role === 'candidate'
  ? { role, ...candidateBuild() }
  : { role, releasedCommit: receipt.releasedCommit, schemaSha256: receipt.generatedClient.schema.sha256,
    generatedClient: { fileCount: receipt.generatedClient.fileCount, byteTotal: receipt.generatedClient.byteTotal } };

// ---------------------------------------------------------------------------
// 2. ONE CLOSED TOPOLOGY, DECLARED BEFORE ANYTHING IS IMPORTED OR BOUND.
//
// The ports are PREDECLARED and reserved rather than ephemeral, so the observer
// here, the privileged CI restriction in the workflow and the listeners below
// all derive from one declaration. The previous version installed the observer
// twice -- once with a fixed port before imports and again with ephemeral ports
// after the application had started -- and the helper is one-shot, so `ready`
// could only fail. It also meant the policy was mutated after the application
// was already running.
// ---------------------------------------------------------------------------
const port = (name) => {
  const value = Number(process.env[name]);
  if (!Number.isInteger(value) || value <= 0 || value > 65535) {
    throw new Error(`${name} must declare a reserved port`);
  }
  return value;
};
const topology = Object.freeze({
  // The candidate listens on its OWN declared port; the JWKS port is the
  // released driver's, which the candidate only reads.
  apiPort: port(role === 'candidate' ? 'HAW70_WITNESS_CANDIDATE_API_PORT' : 'HAW70_WITNESS_API_PORT'),
  jwksPort: port('HAW70_WITNESS_JWKS_PORT'),
  routes: Object.freeze({ tenants: '/api/tenants', scheduled: '/api/internal/sync/due-tenants' }),
});
if (topology.apiPort === topology.jwksPort) throw new Error('the two endpoints need distinct ports');

const { installHaw70NetworkDenial } = await import(join(import.meta.dirname, 'haw70-network-denial.mjs'));
/** THE ONLY INSTALLATION, before any application import or connection. */
const denial = installHaw70NetworkDenial({
  connection: HAW70_REGISTERED_CONNECTION,
  localHttpPorts: [topology.apiPort, topology.jwksPort],
});

// ---------------------------------------------------------------------------
// 3. THE RELEASED APPLICATION.
// ---------------------------------------------------------------------------
const released = (relative) => import(join(appRoot, 'src', relative));

/**
 * THE DECLARED GRAPH SCENARIO, compiled once and accounted per phase by the
 * pure engine in haw70-graph-scenario.mjs. A request is answered only by the
 * one route whose method, exact path, query shape, collector label, Accept and
 * $batch members it matches, in a phase that schedules that route, within the
 * route's count for the phase. Everything else is refused BY NAME, recorded
 * and thrown. There is no prefix match and no default response. (Run
 * 47011182141 showed what a prefix list does: 22 requests nobody declared.)
 */
let graphLedger = null;
let graphTransport = null;

/** The armed hold: one operation, one scope, one session. */
let hold = null;
const state = {
  app: null, prisma: null, sync: null, identity: null, seams: [],
  graph: null, beforeScenario: [], started: false,
};

/**
 * SECRET-FREE PROTOCOL OUTPUT. A function declaration rather than a const so
 * the lifecycle's marker sink below can reference it from a closure that runs
 * long after load, without depending on declaration order.
 */
function out(message) { process.stdout.write(`${JSON.stringify(message)}\n`); }

/**
 * THE OWNERSHIP CONTRACT FOR STARTUP AND SHUTDOWN.
 *
 * Why, at the strength it was observed. In run 46969192306 `ready` timed out
 * and the test reported that timeout, not a shutdown failure (MEASURED). So the
 * parent's `finally` called `stop()` and that shutdown returned normally
 * (INFERRED from control flow): the old version closed only what was already
 * registered on its state object, answered `drained: true` and restored the
 * transport observer without ever joining `construct()` (INFERRED from its
 * source). Whether `construct()` was still suspended then, at which stage and
 * holding what, was NOT measured. The defect does not depend on it: a
 * shutdown that cannot know whether a startup is in flight must not call
 * itself drained. Run 46986892168 at 4c8a43e then measured this contract
 * refusing exactly that, after identity-endpoint exceeded its bound.
 *
 * So acquisitions are funnelled through `adopt`, which closes anything
 * acquired after shutdown began, and shutdown JOINS the startup instead of
 * racing it. The bounds are held against the parent's own numbers at load, so
 * a child that could not answer inside the parent's timeouts fails before it
 * starts rather than producing another anonymous silence.
 */
assertHaw70BoundsFitParent(HAW70_PARENT_BOUNDS);
/** The request the current markers belong to, so the parent can correlate. */
let markerRequest = 0;
const lifecycle = createHaw70StartupLifecycle({
  restore: () => denial.restore?.() ?? false,
  emit: (event) => out({ haw70: 'lifecycle', request: markerRequest, ...event }),
});

/**
 * Park ONE identified write, in the application's own client.
 *
 * Not "the next transaction": the collector opens several and the sync-state
 * transitions are not the snapshot transaction. This parks only a transaction
 * that performed the intended write -- for licences, the released upsert keyed
 * on `customerTenantId_microsoftSkuId`, not a later broad delete -- records the
 * database session holding it, and announces that it is parked so the parent
 * observes the uncommitted state BEFORE it releases.
 */
function installHold(prisma) {
  const real = prisma.$transaction.bind(prisma);
  prisma.$transaction = (work, options) => {
    // Array form passes through: it takes a list of promises, not a callback.
    if (Array.isArray(work)) return real(work, options);
    // THE TRANSACTION'S OWN SETTLEMENT. A release resolves or rejects the
    // parked promise and returns; it does not see the COMMIT. The promise
    // Prisma returns for the whole interactive transaction settles only after
    // the commit (or the rollback) completes, so it is observed here and
    // attributed to the hold that parked inside it.
    const tracker = { armed: null };
    const outer = real(async (transaction) => {
      // THE TRANSACTION'S OWN CLOCK. Prisma expires an interactive transaction
      // after its timeout (5 s by default, and saveSnapshot passes none), so the
      // release reports how long this one had been open: a commit that came too
      // late would fail as an expiry, and the witness must be able to tell.
      const openedAt = Date.now();
      const touched = [];
      const watched = new Proxy(transaction, {
        get(client, field) {
          // THE CANDIDATE PUBLICATION HOLD. Parks this transaction at the
          // armed scope's `tenant_health_begin_publication` call: BEFORE it
          // runs (capture done, fold not begun -- ordering (b)), or AFTER it
          // ran (fold applied inside the still-open transaction -- the
          // failure-and-rollback case). The statement is the application's
          // own; only the timing of its transaction is held.
          if (field === '$queryRawUnsafe' && hold?.relation === 'publication') {
            const real = client.$queryRawUnsafe.bind(client);
            return async (sql, ...params) => {
              const armed = hold;
              const matches = armed && !armed.parked && typeof sql === 'string'
                && sql.includes('tenant_health_begin_publication(')
                && params[0] === armed.organizationId && params[1] === armed.customerTenantId;
              if (!matches) return real(sql, ...params);
              const park = async (begun) => {
                const session = await real('SELECT pg_backend_pid() AS pid');
                armed.parked = { sessionPid: Number(session[0].pid), at: armed.at, begun,
                  touched: [{ relation: 'publication', operation: 'tenant_health_begin_publication', key: armed.at }] };
                armed.openedAt = openedAt;
                armed.parkedAt = Date.now();
                tracker.armed = armed;
                armed.announceParked();
                await armed.promise;
              };
              if (armed.at === 'before-begin') {
                await park(null);
                return real(sql, ...params);
              }
              const result = await real(sql, ...params);
              await park(JSON.parse(JSON.stringify(result, (_key, value) =>
                (typeof value === 'bigint' ? value.toString() : value))));
              return result;
            };
          }
          if ((field === 'tenantLicense' || field === 'tenantEntraSnapshot') && hold) {
            return new Proxy(client[field], {
              get(delegate, operation) {
                const value = Reflect.get(delegate, operation, delegate);
                if (typeof value !== 'function') return value;
                return async (args) => {
                  const result = await value.call(delegate, args);
                  const where = args?.where ?? {};
                  const composite = where.customerTenantId_microsoftSkuId
                    ?? where.customerTenantId_resourceType;
                  const customerTenantId = composite?.customerTenantId ?? where.customerTenantId;
                  const organizationId = where.organizationId ?? args?.create?.organizationId;
                  const intended = hold.relation === 'tenantLicense'
                    ? String(operation) === 'upsert' && Boolean(where.customerTenantId_microsoftSkuId)
                    : String(operation) === 'upsert' || String(operation) === 'updateMany';
                  if (field === hold.relation && intended
                    && customerTenantId === hold.customerTenantId
                    && (organizationId === undefined || organizationId === hold.organizationId)) {
                    touched.push({ relation: field, operation: String(operation),
                      key: Object.keys(where).sort().join(',') });
                  }
                  return result;
                };
              },
            });
          }
          const value = Reflect.get(client, field, client);
          return typeof value === 'function' ? value.bind(client) : value;
        },
      });
      const result = await work(watched);
      if (hold && touched.length > 0 && !hold.parked) {
        const session = await transaction.$queryRawUnsafe('SELECT pg_backend_pid() AS pid');
        hold.parked = { sessionPid: Number(session[0].pid), touched: [...touched] };
        hold.openedAt = openedAt;
        hold.parkedAt = Date.now();
        tracker.armed = hold;
        hold.announceParked();
        await hold.promise;
      }
      return result;
    }, options);
    // A derived observer, never returned: the caller still receives `outer`
    // and handles its rejection itself, so nothing here goes unhandled.
    outer.then(() => tracker.armed?.markSettled({ outcome: 'committed', error: null }),
      (error) => tracker.armed?.markSettled({ outcome: 'rejected',
        error: String(error?.code ?? error?.name ?? 'Error') }));
    return outer;
  };
}

/**
 * OFFLINE IDENTITY MATERIAL, IN TWO SEPARATELY BOUNDED AND SEPARATELY OWNED
 * STEPS. Real RS256 keys, generated here, served from a loopback JWKS endpoint
 * so the RELEASED `IdentityTokenVerifier` performs its actual
 * `createRemoteJWKSet` verification against them. Only the key material and
 * its transport are fixture-local: the signature check, the `authenticated`
 * audience, the issuer, the MFA assurance rule, the console-session handling
 * and the organization resolution are all the application's own.
 *
 * STEP ONE is key material only. It is split from the endpoint below because a
 * keypair costs CPU and a listener costs a declared port, and when startup
 * stalls it matters which of the two it stalled in.
 */
async function identityKeys(declaredPort) {
  const { exportJWK, generateKeyPair, SignJWT } = await import('jose');
  const { publicKey, privateKey } = await generateKeyPair('RS256', { extractable: true });
  const jwk = { ...(await exportJWK(publicKey)), kid: 'haw70-witness', alg: 'RS256', use: 'sig' };
  const issuer = `http://127.0.0.1:${declaredPort}/auth/v1`;
  /** A REAL signed token, with the claims the released guard actually checks. */
  // THE CLAIMS THE RELEASED VALIDATOR ACTUALLY REQUIRES, read from source:
  // a UUID `sub`, `role: 'authenticated'`, `is_anonymous: false`, a UUID
  // `session_id`, and an `amr` entry whose method is interactive AND carries a
  // numeric unix-second timestamp -- without which
  // `interactiveAuthenticationTime` is undefined and ConsoleSessionService
  // rejects reauthentication. The previous mint omitted role, is_anonymous and
  // the timestamp, and used a prefixed non-UUID subject, so the valid case
  // could never reach the authorized route.
  const mint = async (claims) => new SignJWT({
    email: claims.email,
    role: 'authenticated',
    is_anonymous: false,
    aal: claims.assuranceLevel ?? 'aal2',
    session_id: claims.sessionId ?? randomUUID(),
    amr: [{ method: 'password', timestamp: Math.floor(Date.now() / 1000) }],
    ...claims.extra,
  })
    .setProtectedHeader({ alg: 'RS256', kid: 'haw70-witness' })
    .setSubject(claims.subject)
    .setIssuer(issuer)
    .setAudience('authenticated')
    .setIssuedAt()
    .setExpirationTime('10m')
    .sign(privateKey);
  return { jwk, jwksPort: declaredPort, issuer, mint, jwksServer: null };
}

/**
 * STEP TWO: the loopback JWKS endpoint, so the RELEASED
 * `IdentityTokenVerifier` performs its actual `createRemoteJWKSet`
 * verification against the keys above. Resolves with the bound server so the
 * caller can take ownership of it in the same tick it comes into existence.
 */
function listenJwks(identity) {
  const jwk = identity.jwk;
  const jwksServer = createServer((request, response) => {
    if (request.url !== '/auth/v1/.well-known/jwks.json') {
      response.writeHead(404).end('{}');
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ keys: [jwk] }));
  });
  return new Promise((resolveListen, reject) => {
    jwksServer.once('error', reject);
    jwksServer.listen(identity.jwksPort, '127.0.0.1', () => resolveListen(jwksServer));
  });
}

/**
 * THE CANDIDATE'S MEASUREMENT SEAM, for the authenticated tenant-list budget.
 *
 * It wraps the `pg` module the application's adapter itself loads (one
 * module instance: the materialized and the checkout node_modules resolve to
 * the same real path), so what it records is what the application sent:
 *
 *  - every promise-form statement: its text and parameters (kept only for the
 *    parent's plan replay, never printed), the backend pid, the rows returned,
 *    the elapsed time, and the bytes that client's socket read and wrote
 *    while the statement was in flight;
 *  - pool checkout: how many clients were out at once, how many checkouts
 *    were already queued when another was requested (read BEFORE the request
 *    joins the queue: pg-pool queues even a checkout an idle client serves on
 *    the next tick, so a count taken after would report waiting that never
 *    happened), the longest a checkout took to be served, and the pool's own
 *    configured maximum;
 *  - process memory, sampled every 20 ms while a capture is open, as peaks.
 *
 * Promise- and callback-form statements are both recorded: pg-pool's own
 * `pool.query`, which the adapter uses outside a transaction, reaches the
 * client in callback form. A submittable (streaming) query, or one carrying
 * its own callback inside the config, passes through uninstrumented and is
 * COUNTED, so an observation gap is reported rather than hidden.
 *
 * AGGREGATED BY SHAPE, NOT KEPT PER STATEMENT. The window runs inside the
 * process whose memory it measures, so retaining every statement's
 * parameters -- at fleet scale, a health payload of tens of kilobytes per
 * tenant -- would inflate the very peaks it reports. Each distinct SQL text
 * keeps counts, time, rows and socket bytes, and the FIRST occurrence's
 * parameters (for the parent's EXPLAIN), dropped when they exceed
 * HAW70_CAPTURE_VALUES_BYTES. A statement whose shape arrives after
 * HAW70_CAPTURE_SHAPES distinct shapes is counted as unshaped, not kept.
 */
const HAW70_CAPTURE_SHAPES = 2_000;
const HAW70_CAPTURE_VALUES_BYTES = 256 * 1024;
const serializeHaw70Values = (params) => (Array.isArray(params) ? params.map((value) => (typeof value === 'bigint'
  ? value.toString() : value instanceof Date ? value.toISOString()
    : Buffer.isBuffer(value) ? `\\x${value.toString('hex')}` : value)) : []);
let capture = null;
const instrumentation = { installed: false, poolMax: null };
/** Whether the transaction hold wraps the application's client in this process. */
let holdInstalled = false;
async function installInstrumentation() {
  if (instrumentation.installed) throw new Error('instrumentation is one-shot');
  instrumentation.installed = true;
  const pg = (await import('pg')).default;
  const realQuery = pg.Client.prototype.query;
  pg.Client.prototype.query = function query(config, values, callback) {
    const active = capture;
    if (!active) return realQuery.call(this, config, values, callback);
    const streaming = config !== null && typeof config === 'object' && typeof config.submit === 'function';
    if (streaming || (config && typeof config === 'object' && typeof config.callback === 'function')) {
      active.uninstrumented += 1;
      return realQuery.call(this, config, values, callback);
    }
    const text = typeof config === 'string' ? config : config?.text;
    const params = Array.isArray(values) ? values : (config && typeof config === 'object' ? config.values : undefined);
    const stream = this.connection?.stream;
    const before = { read: stream?.bytesRead ?? null, written: stream?.bytesWritten ?? null };
    if (stream && !active.sockets.has(stream)) {
      active.sockets.set(stream, { read: before.read ?? 0, written: before.written ?? 0 });
    }
    active.statementsIssued += 1;
    active.inFlight += 1;
    active.peakInFlight = Math.max(active.peakInFlight, active.inFlight);
    const started = performance.now();
    const record = (result, error) => {
      active.inFlight -= 1;
      active.statementCount += 1;
      const key = typeof text === 'string' ? text : '<no text>';
      let shape = active.shapes.get(key);
      if (shape === undefined) {
        if (active.shapes.size >= HAW70_CAPTURE_SHAPES) { active.statementsUnshaped += 1; return; }
        let firstValues = serializeHaw70Values(params);
        let valuesRetained = true;
        let valuesChars = 0;
        try {
          valuesChars = JSON.stringify(firstValues).length;
          if (valuesChars > HAW70_CAPTURE_VALUES_BYTES) { firstValues = null; valuesRetained = false; valuesChars = 0; }
        } catch { firstValues = null; valuesRetained = false; valuesChars = 0; }
        shape = { text: key, count: 0, totalMs: 0, maxMs: 0, rows: 0, returned: 0, bytesRead: 0, bytesWritten: 0,
          errors: 0, errorCodes: new Set(), firstValues, valuesRetained, valuesChars, pids: new Set() };
        active.shapes.set(key, shape);
      }
      const results = Array.isArray(result) ? result : result ? [result] : [];
      const ms = performance.now() - started;
      shape.count += 1;
      shape.totalMs += ms;
      shape.maxMs = Math.max(shape.maxMs, ms);
      shape.rows += results.reduce((sum, one) => sum + (Number.isInteger(one?.rowCount) ? one.rowCount
        : one?.rows?.length ?? 0), 0);
      shape.returned += results.reduce((sum, one) => sum + (Array.isArray(one?.rows) ? one.rows.length : 0), 0);
      if (stream && before.read !== null) shape.bytesRead += stream.bytesRead - before.read;
      if (stream && before.written !== null) shape.bytesWritten += stream.bytesWritten - before.written;
      if (this.processID) shape.pids.add(this.processID);
      if (error) { shape.errors += 1; shape.errorCodes.add(String(error.code ?? error.name)); }
    };
    if (typeof values === 'function') {
      return realQuery.call(this, config, (error, result) => { record(error ? null : result, error); values(error, result); });
    }
    if (typeof callback === 'function') {
      return realQuery.call(this, config, values,
        (error, result) => { record(error ? null : result, error); callback(error, result); });
    }
    const pending = realQuery.call(this, config, values);
    return pending.then((result) => { record(result, null); return result; },
      (error) => { record(null, error); throw error; });
  };
  const realConnect = pg.Pool.prototype.connect;
  pg.Pool.prototype.connect = function connect(callback) {
    const pool = this;
    instrumentation.poolMax = pool.options?.max ?? null;
    const requestedAt = performance.now();
    const track = (client) => {
      const active = capture;
      if (!active || !client) return;
      active.checkedOut += 1;
      active.peakCheckedOut = Math.max(active.peakCheckedOut, active.checkedOut);
      active.peakCheckoutWaitMs = Math.max(active.peakCheckoutWaitMs, performance.now() - requestedAt);
      active.peakTotal = Math.max(active.peakTotal, pool.totalCount ?? 0);
      if (client.processID) active.pids.add(client.processID);
      const release = client.release;
      let released = false;
      client.release = function patchedRelease(...args) {
        if (!released) { released = true; active.checkedOut -= 1; }
        client.release = release;
        return release.apply(this, args);
      };
    };
    // Read BEFORE this request joins pg-pool's queue: the checkouts already
    // waiting ahead of it.
    const queuedAhead = () => {
      const active = capture;
      if (!active) return;
      active.connectRequests += 1;
      active.peakWaiting = Math.max(active.peakWaiting, pool.waitingCount ?? 0);
      active.peakTotal = Math.max(active.peakTotal, pool.totalCount ?? 0);
    };
    queuedAhead();
    if (typeof callback === 'function') {
      return realConnect.call(this, (error, client, done) => {
        if (!error) track(client);
        else if (capture) capture.connectErrors += 1;
        callback(error, client, done);
      });
    }
    const pending = realConnect.call(this);
    return pending.then((client) => { track(client); return client; },
      (error) => { if (capture) capture.connectErrors += 1; throw error; });
  };
}

function memorySample() {
  const memory = process.memoryUsage();
  return { rss: memory.rss, heapUsed: memory.heapUsed, heapTotal: memory.heapTotal,
    external: memory.external, arrayBuffers: memory.arrayBuffers };
}

/**
 * THE STARTUP, AS OWNED PHASES.
 *
 * Every phase has its own bound and its own fixed marker, so a stall names
 * itself instead of consuming the parent's whole `ready` timeout anonymously.
 * Every resource is taken through `adopt`, so one acquired during a
 * concurrent shutdown is closed by this function rather than orphaned.
 * The ORDER is unchanged from the version that reached the runner: the
 * provider-facing prototypes are imported and patched before anything
 * constructs the Nest module graph.
 */
async function construct() {
  if (state.started) throw new Error('startup is one-shot');
  state.started = true;

  // 1. Identity material and its endpoint FIRST, because the released
  //    `IdentityTokenVerifier` reads SUPABASE_URL in its constructor.
  // The candidate owns no issuer: it verifies against the released driver's
  // loopback JWKS, which must already be serving on the declared port.
  if (role === 'released') {
    const identity = await lifecycle.phase('identity-keys', () => identityKeys(topology.jwksPort));
    await lifecycle.phase('identity-endpoint', async ({ adopt }) => {
      const server = await listenJwks(identity);
      // OWNED IN THE SAME TICK IT EXISTS. A server bound and then abandoned by a
      // concurrent shutdown holds a declared port with nobody left to close it.
      adopt('jwks-server', server, (bound) => new Promise((resolveClose, reject) => {
        bound.close((error) => (error ? reject(error) : resolveClose()));
      }));
      identity.jwksServer = server;
    });
    state.identity = identity;
  }
  process.env.SUPABASE_URL = `http://127.0.0.1:${topology.jwksPort}`;

  // 2. THE REAL APPLICATION, through the real factory. `bootstrap.ts` is the
  //    only NestFactory.create call in the codebase and takes a module
  //    parameter expressly so a test boots through the same factory, options
  //    and middleware order. So the global IdentityAuthGuard, the pipes and
  //    the middleware here are the application's own, not a stand-in.
  // EXTERNAL SEAMS BEFORE NEST INITIALIZES.
  //
  // Two corrections live here. The managed path a CONNECTED fixture takes is
  // `getCapturedManagedAccessToken`, not `getTenantAccessToken`, and it returns
  // `result.accessToken` -- a STRING. The previous seam patched the wrong method
  // and returned an object, so a connected collection could not acquire a token
  // at all.
  //
  // And in this scenario a full scheduled pass makes exactly 32 Graph
  // requests across 26 of the 29 resources it settles -- CSV reports,
  // singletons, delta links, $batch POSTs; the witness holds each pass to that
  // schedule -- so a prefix list of JSON bodies cannot drive it (run
  // 47011182141 refused 22 of them). The
  // driver therefore answers ONLY from the one declared, compiled scenario
  // (see haw70-graph-scenario.mjs), and anything outside it is refused by name.
  const { MicrosoftConsentService, SyncClass, graphErrorPath } = await lifecycle.phase('released-imports', async () => {
    const sync = await released('tenants/tenant-sync.service.js');
    const visit = await released('tenants/tenant-visit-lifecycle.js');
    return {
      MicrosoftConsentService:
        (await released('microsoft/microsoft-consent.service.js')).MicrosoftConsentService,
      SyncClass: sync.TenantSyncService,
      // THE RELEASED ERROR PATH, from the module instances the application
      // itself uses, so a declared failure is thrown as the collector throws it.
      graphErrorPath: {
        MicrosoftGraphCollectionError: sync.MicrosoftGraphCollectionError,
        readGraphOperationalError: sync.readGraphOperationalError,
        assertTenantVisitLifecycleActive: visit.assertTenantVisitLifecycleActive,
      },
    };
  });
  await lifecycle.phase('seams', async () => {
    state.seams = [];
    const token = 'synthetic-witness-access-token';
    MicrosoftConsentService.prototype.getCapturedManagedAccessToken = async (authority, microsoftTenantId) => {
      state.seams.push({ seam: 'getCapturedManagedAccessToken', microsoftTenantId });
      return token;
    };
    MicrosoftConsentService.prototype.getTenantAccessToken = async (input) => {
      state.seams.push({ seam: 'getTenantAccessToken', microsoftTenantId: input?.microsoftTenantId ?? null });
      return token;
    };
    state.graph = { token, errorPath: graphErrorPath };
    // THE CANDIDATE'S MEASUREMENT SEAM, installed before Nest constructs the
    // pool so every connection the application opens is observed. Inert
    // until `captureBegin`; it changes no argument and no result.
    if (role === 'candidate' && instrumentationMode === 'capture') await installInstrumentation();
    // THE RELEASED fetchGraphPage IS REPLACED, and the transport re-states its
    // body: the lifecycle checks before and after, the Authorization and
    // Accept defaults, the 4th argument (method, body, headers, accepted
    // statuses) and the status gate, with the released classes, so a declared
    // failure is the failure production would raise. NOT reproduced: what
    // fetchMicrosoftWithRetry adds around the fetch -- its per-attempt timeout,
    // deadline check, retry and backoff. Every declared failure status is one
    // the released retry predicate does not retry (a control asserts it), so
    // call counts cannot differ for that reason.
    // A request before the scenario is declared is recorded and refused too.
    SyncClass.prototype.fetchGraphPage = async function fetchGraphPage(url, suppliedToken, label, options) {
      if (!graphTransport) {
        state.beforeScenario.push({ url: String(url), label, tokenMatched: suppliedToken === token });
        throw new Error(`HAW70_GRAPH_RESPONSE_NOT_DECLARED:no-scenario:${label}:${url}`);
      }
      return graphTransport(url, suppliedToken, label, options);
    };
  });

  const { createHawkviewApp, Haw70WitnessModule } =
    await lifecycle.phase('module-construction', async () => {
      const bootstrap = await released('bootstrap.js');
      const { buildHaw70WitnessModule } =
        await import(join(import.meta.dirname, 'haw70-released-app-module.mjs'));
      const built = await buildHaw70WitnessModule(released, {});
      return { createHawkviewApp: bootstrap.createHawkviewApp,
        Haw70WitnessModule: built.Haw70WitnessModule };
    });

  const app = await lifecycle.phase('nest-factory', async ({ adopt }) => {
    const created = await createHawkviewApp(Haw70WitnessModule);
    // OWNED BEFORE IT LISTENS. If `listen` throws -- a port already taken, for
    // instance -- the application is still constructed and still holds a pool,
    // so recording ownership afterwards leaked it on exactly the failure path
    // that most needs closing.
    adopt('nest-app', created, (instance) => instance.close());
    state.app = created;
    return created;
  });

  // The DECLARED port, so the observer and the CI restriction already describe
  // this endpoint rather than being widened to match it afterwards.
  await lifecycle.phase('listen', async ({ undoIfClosing }) => {
    await app.listen(topology.apiPort, '127.0.0.1');
    // A LISTEN THAT COMPLETES AFTER SHUTDOWN BEGAN HAS NO OWNER: the app was
    // already closed in reverse order, so this socket would stay bound to a
    // declared port. Undone here, by its acquirer, and recorded as late.
    undoIfClosing('http-listener', () => new Promise((resolveClose) => {
      const server = app.getHttpServer?.();
      if (!server || typeof server.close !== 'function') { resolveClose(); return; }
      server.close(() => resolveClose());
    }));
  });

  // 3. The single provider-network seam, applied to the CONTAINER's own
  //    instance so dependency injection stays real. THE HOLD WRAPS THE
  //    CONTAINER'S OWN CLIENT: previously it wrapped a client this driver
  //    constructed, which the application never used once DI became real.
  await lifecycle.phase('providers', async () => {
    const { PrismaService } = await released('prisma/prisma.service.js');
    const prisma = app.get(PrismaService);
    if (instrumentationMode === 'capture') {
      installHold(prisma);
      holdInstalled = true;
    }
    state.prisma = prisma;
    state.sync = app.get(SyncClass);
  });

  // TRUTHFUL READY, not a label. The only path to this return runs after the
  // listen phase and after both providers were acquired, and it still checks
  // rather than asserting its own success: an answer of `ready` means the
  // released application is listening with its providers in hand.
  if (state.app === null || state.prisma === null || state.sync === null) {
    throw new Error('ready refused: the application is not listening with its providers acquired');
  }
  return {
    role,
    build,
    topology: { ...topology, issuer: `http://127.0.0.1:${topology.jwksPort}/auth/v1` },
    target: { candidateCommit: target.candidateCommit, releasedCommit: target.releasedCommit },
    oldClientFileCount: receipt.generatedClient.fileCount,
    denialScope: denial.scope,
    instrumentation: { mode: instrumentationMode, pgCapture: instrumentation.installed, transactionHold: holdInstalled },
    listening: true,
    providersAcquired: ['prisma', 'sync'],
    phases: lifecycle.evidence().completed,
  };
}

const operations = {
  /**
   * ONE startup, owned. The returned promise may reject on the startup bound
   * while the work underneath it continues -- nothing cancels a promise -- so
   * that work stays tracked and `shutdown` awaits it before claiming a drain.
   */
  async ready(command) {
    markerRequest = Number.isFinite(command?.id) ? command.id : 0;
    return lifecycle.startup(construct);
  },
  /**
   * DECLARE THE ONE SCENARIO, once. It is compiled here, so an incoherent
   * scenario -- an aliased route, an untraced follow-on, an outcome the
   * representations contradict -- fails before any request.
   */
  async declareGraphScenario({ scenario }) {
    if (graphLedger) throw new Error('the graph scenario is declared once');
    if (!state.graph) throw new Error('the seams are not installed');
    const compiled = compileHaw70GraphScenario(scenario);
    graphLedger = createHaw70GraphLedger(compiled);
    graphTransport = createHaw70GraphTransport({
      ledger: graphLedger, token: state.graph.token, released: state.graph.errorPath,
    });
    return { routes: compiled.routes.length, phases: [...compiled.phases] };
  },
  /** Advance to the next declared phase; out of order is refused and thrown. */
  async enterGraphPhase({ phase }) {
    if (!graphLedger) throw new Error('no graph scenario is declared');
    return { phase: graphLedger.enter(phase) };
  },
  /** One phase's exact per-route counts, what it missed and what it refused. */
  async graphPhaseReport({ phase }) {
    if (!graphLedger) throw new Error('no graph scenario is declared');
    return graphLedger.report(phase);
  },
  /** Every refusal, transition and token check so far; calls by count only. */
  async graphActivity() {
    const activity = graphLedger?.activity();
    return {
      phase: activity?.phase ?? null,
      requests: activity?.requests ?? 0,
      refusals: activity?.refusals ?? [],
      transitions: activity?.transitions ?? [],
      tokenMismatches: (activity?.tokenMismatches ?? 0)
        + state.beforeScenario.filter((call) => !call.tokenMatched).length,
      beforeScenario: state.beforeScenario,
      seams: state.seams,
    };
  },
  /** A real signed token for the real guard; the parent never fabricates auth. */
  /**
   * OWNED BEFORE MINTED. The released guard inserts a console_sessions row on
   * the first verified aal2 request, before account resolution, and only the
   * parent's fixture can release it -- so a mint must carry the session id the
   * fixture already recorded, never one invented here.
   */
  async mintIdentity({ subject, email, assuranceLevel, sessionId }) {
    if (role !== 'released' || !state.identity) {
      throw new Error('only the released driver owns the issuer; the candidate verifies tokens it minted');
    }
    if (typeof sessionId !== 'string'
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(sessionId)) {
      throw new Error('mintIdentity requires the session id the fixture already owns');
    }
    return { token: await state.identity.mint({ subject, email, assuranceLevel, sessionId }) };
  },
  /** Arm a hold on ONE relation and scope. */
  async armHold({ relation, organizationId, customerTenantId, at }) {
    if (!holdInstalled) throw new Error('no transaction hold is installed in this process');
    if (hold) throw new Error('a hold is already armed');
    if (relation === 'publication') {
      if (role !== 'candidate') throw new Error('only the candidate publishes; a publication hold is candidate-only');
      if (at !== 'before-begin' && at !== 'after-begin') throw new Error('a publication hold parks before-begin or after-begin');
    } else if (relation !== 'tenantLicense' && relation !== 'tenantEntraSnapshot') {
      throw new Error('a hold must name a watched relation');
    }
    if (typeof organizationId !== 'string' || typeof customerTenantId !== 'string') {
      throw new Error('a hold must name its organization and tenant');
    }
    let settle;
    let announceParked;
    let announceSettled;
    const parked = new Promise((resolve) => { announceParked = resolve; });
    const settled = new Promise((resolve) => { announceSettled = resolve; });
    hold = {
      relation, organizationId, customerTenantId, at: relation === 'publication' ? at : null,
      parked: null, parkedSignal: parked, announceParked,
      settledSignal: settled,
      markSettled: (evidence) => announceSettled({ ...evidence, at: Date.now() }),
      promise: new Promise((resolve, reject) => { settle = { resolve, reject }; }),
    };
    // A hold that is armed and then abandoned still has its promise rejected at
    // shutdown. Without this the rejection is unhandled and can take the
    // process down in a way that looks unrelated.
    hold.promise.catch(() => undefined);
    hold.settle = settle;
    return { armed: { relation, organizationId, customerTenantId, at: hold.at } };
  },
  /** Resolve only once the armed transaction is genuinely parked. */
  async awaitHoldParked({ timeoutMs }) {
    if (!hold) throw new Error('no hold is armed');
    const bound = Number.isInteger(timeoutMs) ? timeoutMs : 60_000;
    let timer;
    const expiry = new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('HAW70_HOLD_NEVER_PARKED')), bound);
    });
    try {
      await Promise.race([hold.parkedSignal, expiry]);
    } finally { clearTimeout(timer); }
    return { parked: hold.parked };
  },
  /**
   * Release the parked transaction. `transactionOpenMs` and `heldMs` are HOLD
   * timing, taken at the release instant: they say the release came inside
   * the transaction's deadline, NOT that the commit happened. With
   * `awaitSettledMs` the call also waits, bounded, for the interactive
   * transaction's own promise to settle -- the commit or the rollback having
   * actually completed -- and reports that separately as `settled`, with the
   * transaction's age at completion. A completion not seen within the bound is
   * `settled: null` and `settleTimedOut: true`, never a guess.
   */
  async releaseHold({ outcome, awaitSettledMs }) {
    if (!hold) throw new Error('no held transaction');
    if (!hold.parked) throw new Error('a hold cannot be released before it parks');
    const armed = hold;
    const settle = armed.settle;
    const releasedAt = Date.now();
    const timing = { transactionOpenMs: releasedAt - armed.openedAt, heldMs: releasedAt - armed.parkedAt };
    hold = null;
    if (outcome === 'rollback') settle.reject(new Error('HAW70_RELEASED_OLD_WORK_ROLLBACK'));
    else settle.resolve();
    const released = { outcome: outcome === 'rollback' ? 'rollback' : 'commit', ...timing };
    if (!Number.isInteger(awaitSettledMs) || awaitSettledMs <= 0) return released;
    let timer;
    const expiry = new Promise((resolve) => { timer = setTimeout(() => resolve(null), awaitSettledMs); });
    try {
      const evidence = await Promise.race([armed.settledSignal, expiry]);
      if (evidence === null) return { ...released, settled: null, settleTimedOut: true };
      return { ...released, settleTimedOut: false, settled: { outcome: evidence.outcome, error: evidence.error,
        transactionOpenMs: evidence.at - armed.openedAt, afterReleaseMs: evidence.at - releasedAt } };
    } finally { clearTimeout(timer); }
  },
  /**
   * OPEN A MEASUREMENT WINDOW (candidate only). Statements, pool checkouts and
   * memory peaks from here to captureEnd belong to it; one window at a time.
   */
  async captureBegin({ label }) {
    if (role !== 'candidate' || !instrumentation.installed) throw new Error('capture is candidate-only');
    if (capture) throw new Error('a capture is already open');
    if (typeof label !== 'string' || label.length === 0 || label.length > 64) throw new Error('a capture needs a label');
    const baseline = memorySample();
    capture = {
      label, startedAt: performance.now(), baseline, peak: { ...baseline }, samples: 0,
      peakRssSample: { ...baseline, sample: 0, atMs: 0, source: 'baseline' },
      shapes: new Map(), statementsIssued: 0, statementCount: 0, statementsUnshaped: 0, uninstrumented: 0,
      inFlight: 0, peakInFlight: 0, sockets: new Map(),
      checkedOut: 0, peakCheckedOut: 0, peakWaiting: 0, peakCheckoutWaitMs: 0, peakTotal: 0, connectRequests: 0,
      connectErrors: 0,
      pids: new Set(),
    };
    const sample = () => {
      if (!capture) return;
      const now = memorySample();
      capture.samples += 1;
      if (now.rss > capture.peak.rss) {
        capture.peakRssSample = { ...now, sample: capture.samples, atMs: performance.now() - capture.startedAt,
          source: 'interval' };
      }
      for (const key of Object.keys(now)) capture.peak[key] = Math.max(capture.peak[key], now[key]);
    };
    capture.timer = setInterval(sample, 20);
    capture.timer.unref?.();
    return { label, baseline };
  },
  /**
   * CLOSE THE WINDOW ON DRAINED WORK. The window stays open -- still recording
   * -- until no captured statement is in flight and no pool checkout is out,
   * continuously for `quietMs`, bounded by `drainMs`. A statement that
   * settles after the close would otherwise be dropped from the result while
   * its time, rows and bytes belonged to the window. The close reports whether
   * it drained, how long it waited, what was still out at the close, how many
   * statements were issued through the wrapped client and how many completed,
   * and whether the shape table holds every completed one (shaped plus the
   * unshaped count). That last is a consistency check on the table, not a
   * completeness proof: completeness rests on the drain (nothing in flight,
   * nothing checked out) and on the uninstrumented count being zero. A
   * statement sent around the wrapped `pg` module entirely is not seen here.
   * Memory is SAMPLED every 20 ms, so its peak is a sampled peak: a higher
   * instant between samples is not seen.
   */
  async captureEnd({ drainMs, quietMs } = {}) {
    if (!capture) throw new Error('no capture is open');
    const closing = capture;
    const drainBound = Number.isInteger(drainMs) && drainMs > 0 ? drainMs : 10_000;
    const quietBound = Number.isInteger(quietMs) && quietMs > 0 ? quietMs : 50;
    const drainStarted = performance.now();
    let quietSince = null;
    for (;;) {
      const idle = closing.inFlight === 0 && closing.checkedOut === 0;
      const now = performance.now();
      if (idle) quietSince ??= now; else quietSince = null;
      if (quietSince !== null && now - quietSince >= quietBound) break;
      if (now - drainStarted >= drainBound) break;
      await new Promise((resolve) => { setTimeout(resolve, 5); });
    }
    const closure = { drained: closing.inFlight === 0 && closing.checkedOut === 0
      && quietSince !== null && performance.now() - quietSince >= quietBound,
    waitedMs: performance.now() - drainStarted, drainBoundMs: drainBound, quietMs: quietBound,
    inFlightAtClose: closing.inFlight, checkedOutAtClose: closing.checkedOut };
    clearInterval(closing.timer);
    const end = memorySample();
    if (end.rss > closing.peak.rss) {
      closing.peakRssSample = { ...end, sample: closing.samples + 1, atMs: performance.now() - closing.startedAt,
        source: 'end' };
    }
    for (const key of Object.keys(end)) closing.peak[key] = Math.max(closing.peak[key], end[key]);
    capture = null;
    let socketRead = 0;
    let socketWritten = 0;
    for (const [stream, start] of closing.sockets) {
      socketRead += (stream.bytesRead ?? start.read) - start.read;
      socketWritten += (stream.bytesWritten ?? start.written) - start.written;
    }
    const shaped = [...closing.shapes.values()].reduce((sum, shape) => sum + shape.count, 0);
    return {
      label: closing.label,
      elapsedMs: performance.now() - closing.startedAt,
      closure: { ...closure, statementsIssued: closing.statementsIssued, statementsRecorded: closing.statementCount,
        statementsShaped: shaped, statementsUnshaped: closing.statementsUnshaped,
        accounted: shaped + closing.statementsUnshaped === closing.statementCount },
      memory: { baseline: closing.baseline, sampledPeak: closing.peak, end, samples: closing.samples,
        sampleIntervalMs: 20, peakRssSample: closing.peakRssSample },
      pool: { configuredMax: instrumentation.poolMax, peakCheckedOut: closing.peakCheckedOut,
        checkedOutAtEnd: closing.checkedOut, peakWaiting: closing.peakWaiting,
        peakCheckoutWaitMs: closing.peakCheckoutWaitMs, peakTotal: closing.peakTotal,
        connectRequests: closing.connectRequests, connectErrors: closing.connectErrors,
        backendPids: [...closing.pids].sort((a, b) => a - b) },
      database: { statementCount: closing.statementCount, distinctShapes: closing.shapes.size,
        statementsUnshaped: closing.statementsUnshaped, uninstrumented: closing.uninstrumented,
        peakInFlight: closing.peakInFlight, socketsObserved: closing.sockets.size,
        socketBytesRead: socketRead, socketBytesWritten: socketWritten,
        // WHAT THE OBSERVER ITSELF HELD at the close, as lengths only: every
        // distinct SQL text and every retained first-values serialization.
        retained: [...closing.shapes.values()].reduce((sum, shape) => ({
          textChars: sum.textChars + shape.text.length, valueChars: sum.valueChars + shape.valuesChars,
          valuesDropped: sum.valuesDropped + (shape.valuesRetained ? 0 : 1) }),
        { textChars: 0, valueChars: 0, valuesDropped: 0 }) },
      shapes: [...closing.shapes.values()].map((shape) => ({ ...shape, errorCodes: [...shape.errorCodes],
        pids: [...shape.pids].sort((a, b) => a - b) })),
    };
  },
  /**
   * An instantaneous sample, outside any window: memory, the pool's configured
   * maximum when the capture seam saw it (null without instrumentation), the
   * mode this process runs in, and the bytes its stdout still has queued.
   */
  async metrics() {
    if (role !== 'candidate') throw new Error('metrics are candidate-only');
    return { memory: memorySample(), poolMax: instrumentation.poolMax, captureOpen: capture !== null,
      instrumentation: instrumentationMode, stdoutQueuedBytes: process.stdout.writableLength ?? null };
  },
  async outboundAttempts() { return { attempts: denial.attempts(), denied: denial.denied() }; },
  /**
   * ONE-SHOT, IDEMPOTENT, AND HONEST, delegated to the lifecycle contract.
   *
   * What it now does that the previous version did not: it JOINS the in-flight
   * startup before closing anything, closes owned resources in reverse
   * allocation order, and restores the transport observer only when the join
   * and every close succeeded. When the drain cannot be proved the observer
   * stays installed, the confinement is retained and this call FAILS -- it
   * does not answer `drained: true` over a startup that is still running,
   * which, inferred from run 46969192306's control flow and the old source,
   * is what the previous version could do.
   *
   * The first failure is preserved and re-thrown on every later call, so a
   * caller cannot retry its way to success.
   */
  async shutdown() {
    return lifecycle.shutdown({
      beforeJoin: () => {
        // A PARKED HOLD BLOCKS THE JOIN. `app.close()` cannot drain a pool
        // whose transaction is still parked, and the startup cannot finish
        // either, so the hold is released BEFORE anything is awaited. Its
        // presence is still reported as a problem rather than absorbed.
        if (!hold) return;
        const settle = hold.settle;
        hold = null;
        settle.reject(new Error('HAW70_SHUTDOWN'));
        throw new Error('a held transaction was still parked at shutdown');
      },
    });
  },
};

createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', (line) => {
  const text = line.trim();
  if (text.length === 0) return;
  let command;
  try { command = JSON.parse(text); } catch { out({ ok: false, error: 'unparsable command' }); return; }
  const handler = operations[command.op];
  if (!handler) { out({ id: command.id, ok: false, error: `unknown op: ${command.op}` }); return; }
  // Deliberately concurrent: a parked transaction must stay parked while the
  // parent issues further commands.
  Promise.resolve()
    .then(() => handler(command))
    .then((result) => out({ id: command.id, ok: true, result }))
    .catch((error) => out({ id: command.id, ok: false,
      error: error instanceof Error ? `${error.name}: ${error.message}` : String(error) }));
});
// Bounded lifetime: a parent that dies must not leave a parked transaction and
// an open pool behind.
// Bounded lifetime that propagates failure. Exiting 0 after a failed shutdown
// turned an incomplete drain into a success for the parent.
const closeAndExit = async () => {
  try {
    await operations.shutdown();
    process.exit(0);
  } catch (error) {
    process.stderr.write(`${String(error?.message ?? error)}\n`);
    process.exit(70);
  }
};
process.on('disconnect', closeAndExit);
process.stdin.on('end', closeAndExit);
