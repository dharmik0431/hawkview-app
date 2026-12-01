/**
 * Drive the ACTUAL released application, in its own process, over a line
 * protocol.
 *
 * The parent witness orchestrates; this driver only constructs the released
 * classes and calls their real methods. Everything underneath the one network
 * seam is released code: the released Prisma service and its real pool, the
 * released validation, the released transaction boundaries and the released
 * persistence, all against the MIGRATED candidate schema.
 *
 * Three things are deliberately synthetic, and nothing else is:
 *   1. `fetchGraphPage`, the single network method, is replaced by a canned
 *      Response, so no provider or tenant is ever contacted.
 *   2. The provider-facing constructor dependencies are inert doubles. The
 *      database-facing ones are real.
 *   3. `$transaction` may be wrapped with a barrier, so the parent can hold a
 *      released transaction open and observe genuine in-flight old work.
 *
 * Run with cwd at the materialized app root, which is how the released
 * `tsconfig.json` applies to the released sources.
 */

import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';

const appRootIndex = process.argv.indexOf('--app-root');
if (appRootIndex < 0) throw new Error('--app-root is required');
const appRoot = process.argv[appRootIndex + 1];
if (typeof appRoot !== 'string' || !isAbsolute(appRoot)) throw new Error('--app-root must be absolute');
if (process.cwd() !== appRoot) throw new Error('the driver must run with cwd at the materialized app root');

const released = (relative) => import(join(appRoot, 'src', relative));

/** The barrier a parked released transaction is waiting on, if any, and the
 *  signal that it has finished its work and is now parked. */
let barrier = null;
let announceReached = null;
let reached = null;

const state = { prisma: null, tenants: null, controller: null, sync: null, graphPayload: [], graphCalls: [] };

async function construct() {
  const { PrismaService } = await released('prisma/prisma.service.js');
  const { TenantsService } = await released('tenants/tenants.service.js');
  const { TenantsController } = await released('tenants/tenants.controller.js');
  const { TenantSyncService } = await released('tenants/tenant-sync.service.js');
  const { ChangeEvidenceService } = await released('changes/change-evidence.service.js');

  // The REAL released Prisma service: its own adapter, pool and UTC session
  // initialisation, from DATABASE_URL, against the migrated schema.
  const prisma = new PrismaService();
  await prisma.onModuleInit?.();

  // A barrier-aware view of the real client. The work inside is released code;
  // the barrier only delays when that released transaction finishes.
  const barriered = new Proxy(prisma, {
    get(target, property) {
      if (property === '$transaction') {
        return (work, options) => target.$transaction(async (transaction) => {
          const result = await work(transaction);
          // The released work is DONE and uncommitted at this point, which is
          // exactly the in-flight state the parent needs to observe.
          if (barrier) { announceReached?.(); await barrier; }
          return result;
        }, options);
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  const inert = new Proxy({}, { get: () => async () => undefined });
  const notifications = { resolveIncident: async () => undefined, publishIncident: async () => undefined };
  const tenants = new TenantsService(barriered, { getAccessContract: () => ({}) }, notifications);
  const sync = new TenantSyncService(barriered, inert, inert, notifications, new ChangeEvidenceService(), inert);
  // THE ONLY NETWORK SEAM. Asserting the URL here means a released code path
  // that tried to reach anything else would fail loudly rather than silently
  // escaping isolation.
  sync.fetchGraphPage = async (url, token, label) => {
    state.graphCalls.push({ url, token, label });
    if (!url.startsWith('https://graph.microsoft.com/')) throw new Error(`unexpected provider URL: ${url}`);
    return new Response(JSON.stringify({ value: state.graphPayload }), { status: 200 });
  };
  Object.assign(state, { prisma, tenants, controller: new TenantsController(tenants, sync), sync });
}

/** JSON the parent can compare: Dates as ISO, BigInt as text, nothing dropped. */
const plain = (value) => JSON.parse(JSON.stringify(value, (_key, inner) =>
  typeof inner === 'bigint' ? inner.toString() : inner));

const operations = {
  async ready() {
    await construct();
    return { releasedCommitRoot: appRoot, constructed: ['PrismaService', 'TenantsService',
      'TenantsController', 'TenantSyncService'] };
  },
  /** The actual authenticated API path: controller in, served response out. */
  async list({ identity }) {
    const response = await state.controller.list({ auth: identity });
    return { response: plain(response), tenantCount: response?.tenants?.length ?? null };
  },
  /** A real old source write, through the released collector. */
  async syncLicenses({ tenant, payload }) {
    state.graphPayload = payload ?? [];
    const before = state.graphCalls.length;
    await state.sync.syncLicenses(tenant, 'synthetic-token');
    return { graphCalls: state.graphCalls.slice(before) };
  },
  /** Park the NEXT released transaction after its work, before it commits. */
  async armHold() {
    if (barrier) throw new Error('a released transaction is already held');
    let settle;
    barrier = new Promise((resolve, reject) => { settle = { resolve, reject }; });
    barrier.settle = settle;
    reached = new Promise((resolve) => { announceReached = resolve; });
    return { armed: true };
  },
  /** Resolve once that transaction has done its work and is parked uncommitted. */
  async awaitHoldReached() {
    if (!reached) throw new Error('no hold is armed');
    await reached;
    return { parked: true };
  },
  /** Let it finish, either way. A rollback throws inside the released
   *  transaction, so the released code's own rollback path runs. */
  async releaseHold({ outcome }) {
    if (!barrier) throw new Error('no held transaction');
    const settle = barrier.settle;
    barrier = null;
    reached = null;
    announceReached = null;
    if (outcome === 'rollback') settle.reject(new Error('HAW70_RELEASED_OLD_WORK_ROLLBACK'));
    else settle.resolve();
    return { outcome: outcome === 'rollback' ? 'rollback' : 'commit' };
  },
  async graphCalls() { return { calls: state.graphCalls }; },
  async shutdown() { await state.prisma?.onModuleDestroy?.(); return { shutdown: true }; },
};

const out = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', (line) => {
  const text = line.trim();
  if (text.length === 0) return;
  let command;
  try { command = JSON.parse(text); } catch { out({ ok: false, error: 'unparsable command' }); return; }
  const handler = operations[command.op];
  if (!handler) { out({ id: command.id, ok: false, error: `unknown op: ${command.op}` }); return; }
  // Deliberately NOT awaited in sequence: a held transaction must be able to
  // stay open while the parent issues further commands.
  Promise.resolve()
    .then(() => handler(command))
    .then((result) => out({ id: command.id, ok: true, result }))
    .catch((error) => out({ id: command.id, ok: false,
      error: error instanceof Error ? `${error.name}: ${error.message}` : String(error) }));
});
