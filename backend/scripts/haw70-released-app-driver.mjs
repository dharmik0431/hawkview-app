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
import { randomUUID } from 'node:crypto';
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
  app: null, prisma: null, sync: null, identity: null, denial: null,
  graphPayload: [], graphCalls: [], started: false,
};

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
    return real(async (transaction) => {
      const touched = [];
      const watched = new Proxy(transaction, {
        get(client, field) {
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
        hold.announceParked();
        await hold.promise;
      }
      return result;
    }, options);
  };
}

/**
 * Offline identity material. Real RS256 keys, generated here, served from a
 * loopback JWKS endpoint so the RELEASED `IdentityTokenVerifier` performs its
 * actual `createRemoteJWKSet` verification against them. Only the key material
 * and its transport are fixture-local: the signature check, the `authenticated`
 * audience, the issuer, the MFA assurance rule, the console-session handling
 * and the organization resolution are all the application's own.
 */
async function identityMaterial() {
  const { exportJWK, generateKeyPair, SignJWT } = await import('jose');
  const { publicKey, privateKey } = await generateKeyPair('RS256', { extractable: true });
  const jwk = { ...(await exportJWK(publicKey)), kid: 'haw70-witness', alg: 'RS256', use: 'sig' };
  const jwksServer = createServer((request, response) => {
    if (request.url !== '/auth/v1/.well-known/jwks.json') {
      response.writeHead(404).end('{}');
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ keys: [jwk] }));
  });
  await new Promise((resolveListen, reject) => {
    jwksServer.once('error', reject);
    jwksServer.listen(0, '127.0.0.1', resolveListen);
  });
  const jwksPort = jwksServer.address().port;
  const issuer = `http://127.0.0.1:${jwksPort}/auth/v1`;
  /** A REAL signed token, with the claims the released guard actually checks. */
  const mint = async (claims) => new SignJWT({
    email: claims.email, aal: claims.assuranceLevel ?? 'aal2',
    session_id: claims.sessionId ?? randomUUID(),
    amr: [{ method: claims.assuranceLevel === 'aal1' ? 'password' : 'mfa' }],
    ...claims.extra,
  })
    .setProtectedHeader({ alg: 'RS256', kid: 'haw70-witness' })
    .setSubject(claims.subject)
    .setIssuer(issuer)
    .setAudience('authenticated')
    .setIssuedAt()
    .setExpirationTime('10m')
    .sign(privateKey);
  return { jwksServer, jwksPort, issuer, mint };
}

async function construct() {
  if (state.started) throw new Error('startup is one-shot');
  state.started = true;

  // 1. Identity material and its endpoint FIRST, because the released
  //    `IdentityTokenVerifier` reads SUPABASE_URL in its constructor.
  const identity = await identityMaterial();
  process.env.SUPABASE_URL = `http://127.0.0.1:${identity.jwksPort}`;
  state.identity = identity;

  // 2. THE REAL APPLICATION, through the real factory. `bootstrap.ts` is the
  //    only NestFactory.create call in the codebase and takes a module
  //    parameter expressly so a test boots through the same factory, options
  //    and middleware order. So the global IdentityAuthGuard, the pipes and
  //    the middleware here are the application's own, not a stand-in.
  const { createHawkviewApp } = await released('bootstrap.js');
  const { buildHaw70WitnessModule } = await import(join(import.meta.dirname, 'haw70-released-app-module.mjs'));
  const { Haw70WitnessModule } = await buildHaw70WitnessModule(released, {});
  const app = await createHawkviewApp(Haw70WitnessModule);
  await app.listen(0, '127.0.0.1');
  const apiPort = app.getHttpServer().address().port;
  state.app = app;

  // 3. The single provider-network seam, applied to the CONTAINER's own
  //    instance so dependency injection stays real.
  // THE HOLD WRAPS THE CONTAINER'S OWN CLIENT. Previously it wrapped a client
  // this driver constructed, which the application never used once DI became
  // real. Patching the injected instance keeps one client for everything.
  const { PrismaService } = await released('prisma/prisma.service.js');
  const prisma = app.get(PrismaService);
  installHold(prisma);
  state.prisma = prisma;

  const { TenantSyncService } = await released('tenants/tenant-sync.service.js');
  const sync = app.get(TenantSyncService);
  sync.fetchGraphPage = async (url, token, label) => {
    state.graphCalls.push({ url, token, label });
    if (!url.startsWith('https://graph.microsoft.com/')) throw new Error(`unexpected provider URL: ${url}`);
    return new Response(JSON.stringify({ value: state.graphPayload }), { status: 200 });
  };
  state.sync = sync;

  // 4. OUTBOUND POLICY DERIVED FROM THE ACTUAL TOPOLOGY, not an assumed count:
  //    exactly the ports this process really bound, plus the fixture database.
  const { installHaw70NetworkDenial } = await import(join(import.meta.dirname, 'haw70-network-denial.mjs'));
  state.denial = installHaw70NetworkDenial({
    connection: HAW70_REGISTERED_CONNECTION,
    localHttpPorts: [apiPort, identity.jwksPort],
  });

  return {
    topology: { apiPort, jwksPort: identity.jwksPort, issuer: identity.issuer,
      routes: { tenants: '/api/tenants', scheduled: '/api/internal/sync/due-tenants' } },
    target: { candidateCommit: target.candidateCommit, releasedCommit: target.releasedCommit },
    oldClientFileCount: receipt.generatedClient.fileCount,
    denialScope: state.denial.scope,
  };
}

const operations = {
  async ready() { return construct(); },
  /** A real signed token for the real guard; the parent never fabricates auth. */
  async mintIdentity({ subject, email, assuranceLevel, sessionId }) {
    return { token: await state.identity.mint({ subject, email, assuranceLevel, sessionId }) };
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
  async outboundAttempts() {
    return { attempts: state.denial.attempts(), denied: state.denial.denied() };
  },
  /** Bounded cleanup, safe to call after any failure. */
  /**
   * Bounded drain that cannot report success on failure. Suppressing the Prisma
   * disconnect left a live pool behind while answering `shutdown: true`.
   */
  /**
   * Bounded drain for the whole application, which cannot report success on
   * failure. Each stage has its own bound and its own recorded problem, and a
   * still-parked transaction at shutdown is itself a problem rather than
   * something to clear quietly.
   */
  async shutdown() {
    const problems = [];
    const bounded = async (label, action, ms) => {
      let timer;
      try {
        await Promise.race([
          action(),
          new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error('timeout')), ms); }),
        ]);
      } catch (error) {
        problems.push(`${label}: ${String(error?.message ?? error).slice(0, 180)}`);
      } finally { clearTimeout(timer); }
    };
    if (hold) {
      const settle = hold.settle; hold = null;
      settle.reject(new Error('HAW70_SHUTDOWN'));
      problems.push('a held transaction was still parked at shutdown');
    }
    if (state.app) await bounded('nest close', () => state.app.close(), 30_000);
    if (state.identity?.jwksServer) {
      await bounded('jwks close', () => new Promise((resolveClose, reject) =>
        state.identity.jwksServer.close((error) => error ? reject(error) : resolveClose())), 15_000);
    }
    // The pool is drained explicitly and its failure is REPORTED, not
    // swallowed: a suppressed disconnect left a live client behind while this
    // answered success.
    if (state.prisma) {
      await bounded('prisma disconnect', () => state.prisma.onModuleDestroy?.()
        ?? state.prisma.$disconnect?.(), 20_000);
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
