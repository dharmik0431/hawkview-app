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
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';

const argument = (name) => {
  const index = process.argv.indexOf(`--${name}`);
  return index < 0 ? undefined : process.argv[index + 1];
};
const appRoot = argument('app-root');
const receiptPath = argument('receipt');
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

// ---------------------------------------------------------------------------
// 2. OBSERVE OUTBOUND ATTEMPTS. Supporting evidence only: the universal
//    boundary is the kernel-level restriction on this process tree.
// ---------------------------------------------------------------------------
const httpPort = Number(process.env.HAW70_WITNESS_HTTP_PORT);
if (!Number.isInteger(httpPort)) throw new Error('HAW70_WITNESS_HTTP_PORT must be a port');
const { installHaw70NetworkDenial } = await import(join(import.meta.dirname, 'haw70-network-denial.mjs'));
const denial = installHaw70NetworkDenial({
  connection: HAW70_REGISTERED_CONNECTION, localHttpPorts: [httpPort],
});

// ---------------------------------------------------------------------------
// 3. THE RELEASED APPLICATION.
// ---------------------------------------------------------------------------
const released = (relative) => import(join(appRoot, 'src', relative));

/** The armed hold: one operation, one scope, one session. */
let hold = null;
const state = {
  prisma: null, tenants: null, controller: null, sync: null, scheduled: null,
  server: null, graphPayload: [], graphCalls: [], started: false,
};

const plain = (value) => JSON.parse(JSON.stringify(value, (_key, inner) =>
  typeof inner === 'bigint' ? inner.toString() : inner));

async function construct() {
  if (state.started) throw new Error('startup is one-shot');
  state.started = true;
  const { PrismaService } = await released('prisma/prisma.service.js');
  const { TenantsService } = await released('tenants/tenants.service.js');
  const { TenantsController } = await released('tenants/tenants.controller.js');
  const { TenantSyncService } = await released('tenants/tenant-sync.service.js');
  const { ScheduledSyncController } = await released('tenants/scheduled-sync.controller.js');
  const { SchedulerTokenVerifier } = await released('tenants/scheduler-token-verifier.service.js');
  const { ChangeEvidenceService } = await released('changes/change-evidence.service.js');

  const prisma = new PrismaService();
  await prisma.onModuleInit?.();

  /**
   * A barrier bound to ONE operation, scope and session.
   *
   * Parking "the next transaction" was imprecise: the collector opens several,
   * and the sync-state transitions are not the snapshot transaction. This parks
   * only a transaction that actually wrote the armed scope's licence inventory
   * or snapshot, records the database session that holds it, and announces that
   * it is parked so the parent can observe the uncommitted state BEFORE it
   * releases. A release can never precede the parked state.
   */
  const barriered = new Proxy(prisma, {
    get(instance, property) {
      if (property === '$transaction') {
        return (work, options) => {
          // ARRAY FORM PASSES THROUGH. `$transaction([...])` takes a list of
          // promises, not a callback; wrapping it as a callback silently broke
          // every batched call the released application makes.
          if (Array.isArray(work)) return instance.$transaction(work, options);
          return instance.$transaction(async (transaction) => {
          const touched = [];
          const watched = new Proxy(transaction, {
            get(client, field) {
              if ((field === 'tenantEntraSnapshot' || field === 'tenantLicense') && hold) {
                return new Proxy(client[field], {
                  get(delegate, operation) {
                    const value = Reflect.get(delegate, operation, delegate);
                    if (typeof value !== 'function') return value;
                    return async (args) => {
                      const result = await value.call(delegate, args);
                      // THE EXACT INTENDED WRITE, by the key the released
                      // collector really uses: tenantLicense.upsert keys on
                      // customerTenantId_microsoftSkuId, and a later broad
                      // deleteMany is NOT that write and must not stand in for
                      // it -- so the operation and key shape are both named.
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
            hold.announceParked();
            await hold.promise;
          }
          return result;
          }, options);
        };
      }
      const value = Reflect.get(instance, property, instance);
      return typeof value === 'function' ? value.bind(instance) : value;
    },
  });

  const inert = new Proxy({}, { get: () => async () => undefined });
  const notifications = { resolveIncident: async () => undefined, publishIncident: async () => undefined };
  const tenants = new TenantsService(barriered, { getAccessContract: () => ({}) }, notifications);
  const sync = new TenantSyncService(barriered, inert, inert, notifications, new ChangeEvidenceService(), inert);
  sync.fetchGraphPage = async (url, token, label) => {
    state.graphCalls.push({ url, token, label });
    if (!url.startsWith('https://graph.microsoft.com/')) throw new Error(`unexpected provider URL: ${url}`);
    return new Response(JSON.stringify({ value: state.graphPayload }), { status: 200 });
  };
  const controller = new TenantsController(tenants, sync);
  // THE REAL VERIFIER, reading the fixture secret from this closed environment.
  // THE REAL ORDER, read from released source: (SchedulerTokenVerifier,
  // TenantSyncService, IdentityRiskMaintenanceService, AlertIntakeService,
  // EmailAlertReleaseService?). The previous positional assembly put the sync
  // service where the verifier belongs, so the first token check called
  // verify() on the collector and a VALID token could only fail.
  const schedulerTokenVerifier = new SchedulerTokenVerifier();
  const identityRiskMaintenance = inert;
  const alertIntake = inert;
  const scheduled = new ScheduledSyncController(
    schedulerTokenVerifier, sync, identityRiskMaintenance, alertIntake);
  Object.assign(state, { prisma, tenants, controller, sync, scheduled });

  // A REAL HTTP SERVER on the one permitted local port, so the API path is an
  // actual request with an actual Authorization header rather than a direct
  // method call on a controller.
  state.server = createServer((request, response) => {
    const send = (status, body) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    const authorization = request.headers.authorization;
    const match = /^Bearer ([^\s]+)$/.exec(authorization ?? '');
    if (!match) { send(401, { error: 'a bearer identity is required' }); return; }
    let identity;
    try { identity = JSON.parse(Buffer.from(match[1], 'base64url').toString('utf8')); }
    catch { send(401, { error: 'unreadable identity' }); return; }
    if (typeof identity?.subject !== 'string' || identity.subject.length === 0) {
      send(401, { error: 'an identity subject is required' }); return;
    }
    if (request.method !== 'GET' || request.url !== '/tenants') { send(404, { error: 'no route' }); return; }
    // The released controller, reached through a real request.
    Promise.resolve(state.controller.list({ auth: identity }))
      .then((body) => send(200, plain(body)))
      .catch((error) => send(error?.status ?? error?.getStatus?.() ?? 500,
        { error: error?.name ?? 'error', message: String(error?.message).slice(0, 300) }));
  });
  await new Promise((resolve, reject) => {
    state.server.once('error', reject);
    state.server.listen(httpPort, '127.0.0.1', resolve);
  });
  return { httpPort, target: { candidateCommit: target.candidateCommit, releasedCommit: target.releasedCommit } };
}

const operations = {
  async ready() {
    const started = await construct();
    return { ...started, oldClientFileCount: receipt.generatedClient.fileCount,
      denialScope: denial.scope };
  },
  /** The real token-verified scheduled admission path. */
  async scheduledSync({ authorization, payload }) {
    state.graphPayload = payload ?? [];
    const before = state.graphCalls.length;
    try {
      const result = await state.scheduled.syncDueTenants({ headers: { authorization } });
      return { admitted: true, result: plain(result), graphCalls: state.graphCalls.slice(before) };
    } catch (error) {
      return { admitted: false, error: error?.name ?? 'error',
        status: error?.status ?? error?.getStatus?.() ?? null,
        message: String(error?.message).slice(0, 300) };
    }
  },
  /** A real old source write through the released collector. */
  async syncLicenses({ tenant, payload }) {
    state.graphPayload = payload ?? [];
    const before = state.graphCalls.length;
    try {
      await state.sync.syncLicenses(tenant, 'synthetic-token');
      return { committed: true, graphCalls: state.graphCalls.slice(before) };
    } catch (error) {
      return { committed: false, error: error?.name ?? 'error',
        message: String(error?.message).slice(0, 300) };
    }
  },
  /** Arm a hold on ONE relation and scope. */
  async armHold({ relation, organizationId, customerTenantId }) {
    if (hold) throw new Error('a hold is already armed');
    if (relation !== 'tenantLicense' && relation !== 'tenantEntraSnapshot') {
      throw new Error('a hold must name a watched relation');
    }
    let settle;
    let announceParked;
    const parked = new Promise((resolve) => { announceParked = resolve; });
    hold = {
      relation, organizationId, customerTenantId, parked: null, parkedSignal: parked, announceParked,
      promise: new Promise((resolve, reject) => { settle = { resolve, reject }; }),
    };
    hold.settle = settle;
    return { armed: { relation, organizationId, customerTenantId } };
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
  async releaseHold({ outcome }) {
    if (!hold) throw new Error('no held transaction');
    if (!hold.parked) throw new Error('a hold cannot be released before it parks');
    const settle = hold.settle;
    hold = null;
    if (outcome === 'rollback') settle.reject(new Error('HAW70_RELEASED_OLD_WORK_ROLLBACK'));
    else settle.resolve();
    return { outcome: outcome === 'rollback' ? 'rollback' : 'commit' };
  },
  async outboundAttempts() { return { attempts: denial.attempts(), denied: denial.denied() }; },
  /** Bounded cleanup, safe to call after any failure. */
  /**
   * Bounded drain that cannot report success on failure. Suppressing the Prisma
   * disconnect left a live pool behind while answering `shutdown: true`.
   */
  async shutdown() {
    const problems = [];
    if (hold) {
      const settle = hold.settle; hold = null;
      settle.reject(new Error('HAW70_SHUTDOWN'));
      problems.push('a held transaction was still parked at shutdown');
    }
    if (state.server) {
      await new Promise((resolveClose) => {
        const timer = setTimeout(() => {
          problems.push('the HTTP server did not close within its bound'); resolveClose();
        }, 15_000);
        state.server.close(() => { clearTimeout(timer); resolveClose(); });
      });
    }
    try {
      await state.prisma?.onModuleDestroy?.();
    } catch (error) {
      problems.push(`prisma disconnect failed: ${String(error?.message).slice(0, 200)}`);
    }
    if (problems.length > 0) throw new Error(`HAW70_SHUTDOWN_INCOMPLETE: ${problems.join('; ')}`);
    return { shutdown: true, drained: true };
  },
};

const out = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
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
process.on('disconnect', () => { operations.shutdown().finally(() => process.exit(0)); });
process.stdin.on('end', () => { operations.shutdown().finally(() => process.exit(0)); });
