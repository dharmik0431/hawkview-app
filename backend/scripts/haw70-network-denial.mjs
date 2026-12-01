/**
 * Deny outbound network, and OBSERVE the denial.
 *
 * Replacing one provider callsite only intercepts that callsite. A mixed-version
 * witness runs two whole applications, and either of them may reach for a
 * provider, an authentication service or a metadata endpoint from a path nobody
 * enumerated. So denial is installed at the transports instead: every refusal is
 * recorded with its target, which is what makes it observed rather than
 * asserted. A literal `connected: false` field proves nothing; a recorded,
 * thrown attempt does.
 *
 * Exactly one destination is permitted: loopback, on the port of the approved
 * disposable database. Everything else throws `Haw70NetworkDenied`, including
 * loopback on any other port, so a stray local service cannot stand in for the
 * registered target either.
 */

import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';

export class Haw70NetworkDenied extends Error {
  constructor(target) {
    super(`HAW70_NETWORK_DENIED:${target}`);
    this.name = 'Haw70NetworkDenied';
    this.target = target;
  }
}

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost', '0:0:0:0:0:0:0:1']);
const attempts = [];
let allowedPort = null;
let installed = false;

const record = (transport, target, allowed) => {
  attempts.push({ transport, target, allowed });
  if (!allowed) throw new Haw70NetworkDenied(target);
  return true;
};

/** Loopback on the one approved port, and nothing else. */
const permit = (transport, host, port) => {
  const hostname = typeof host === 'string' && host.length > 0 ? host : '127.0.0.1';
  const numeric = Number(port);
  const allowed = LOOPBACK.has(hostname) && Number.isInteger(numeric) && numeric === allowedPort;
  return record(transport, `${hostname}:${port}`, allowed);
};

/**
 * @param {{ databaseUrl: string }} input the approved disposable database, whose
 *   port is the only one any transport may reach. The URL is parsed, never used
 *   to connect from here.
 */
export function installHaw70NetworkDenial(input) {
  if (installed) throw new Error('network denial is one-shot');
  const url = new URL(input.databaseUrl);
  if (!LOOPBACK.has(url.hostname)) throw new Error('the approved database must be on loopback');
  allowedPort = Number(url.port || 5432);
  if (!Number.isInteger(allowedPort)) throw new Error('the approved database needs a numeric port');
  installed = true;

  // fetch: the application's own provider path, and anything else using it.
  globalThis.fetch = async (resource) => {
    const target = typeof resource === 'string' ? resource
      : resource instanceof URL ? resource.toString()
        : typeof resource?.url === 'string' ? resource.url : String(resource);
    record('fetch', target, false);
  };

  // Raw sockets: pg, undici and every library underneath them.
  const realConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function connect(...args) {
    const options = typeof args[0] === 'object' && args[0] !== null ? args[0] : null;
    if (options && typeof options.path === 'string') {
      // A unix socket is not the approved TCP target.
      record('net.unix', options.path, false);
    }
    const port = options ? options.port : args[0];
    const host = options ? (options.host ?? '127.0.0.1') : (typeof args[1] === 'string' ? args[1] : '127.0.0.1');
    permit('net', host, port);
    return realConnect.apply(this, args);
  };

  tls.connect = (...args) => {
    const options = typeof args[0] === 'object' && args[0] !== null ? args[0] : { port: args[0], host: args[1] };
    record('tls', `${options?.host ?? options?.servername ?? 'unknown'}:${options?.port ?? ''}`, false);
  };

  for (const [name, module] of [['http', http], ['https', https]]) {
    const deny = (...args) => {
      const options = typeof args[0] === 'string' || args[0] instanceof URL ? new URL(String(args[0])) : args[0];
      const host = options?.hostname ?? options?.host ?? 'unknown';
      const port = options?.port ?? (name === 'https' ? 443 : 80);
      return permit(name, host, port);
    };
    module.request = deny;
    module.get = deny;
  }

  // Name resolution: a denied lookup stops a connection before it is attempted.
  const denyLookup = (hostname, ...rest) => {
    const callback = rest.find((argument) => typeof argument === 'function');
    if (LOOPBACK.has(hostname)) return callback?.(null, '127.0.0.1', 4);
    const error = new Haw70NetworkDenied(hostname);
    attempts.push({ transport: 'dns', target: hostname, allowed: false });
    if (callback) return callback(error);
    throw error;
  };
  dns.lookup = denyLookup;
  dns.promises.lookup = async (hostname) => {
    if (LOOPBACK.has(hostname)) return { address: '127.0.0.1', family: 4 };
    attempts.push({ transport: 'dns', target: hostname, allowed: false });
    throw new Haw70NetworkDenied(hostname);
  };

  return Object.freeze({
    allowedPort,
    /** Every attempt the process made, allowed or denied. */
    attempts: () => attempts.map((attempt) => ({ ...attempt })),
    denied: () => attempts.filter((attempt) => !attempt.allowed).map((attempt) => ({ ...attempt })),
  });
}

export const haw70NetworkDenialState = () => ({
  installed, allowedPort, attempts: attempts.map((attempt) => ({ ...attempt })),
});
