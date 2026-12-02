/**
 * Supporting observation for the witness's outbound boundary.
 *
 * WHAT THIS IS NOT. This is not the universal isolation claim, and must not be
 * described as one. It runs inside one process and patches that process's
 * transports; a grandchild process, a native addon, or any path that does not
 * go through these builtins is outside it. The universal claim is the
 * kernel-level egress restriction applied to the whole witness process tree in
 * the registered disposable CI step, which is enforced by the operating system
 * rather than by substitution. This module exists to OBSERVE and REFUSE at the
 * application's real transports, so the evidence names what was attempted.
 *
 * WHAT IT COVERS. The transports the two applications actually use: `fetch`,
 * raw and unix sockets, TLS, `http`/`https` request and get, and the DNS
 * surface the real `domain-dns-health.ts` uses -- `new Resolver()` from
 * `node:dns/promises` with `resolveTxt` and `resolveCname` -- which a
 * module-level `lookup` replacement does not reach at all.
 *
 * WHAT IT PERMITS. Loopback, on the exact fixture database port, and on the
 * declared local HTTP port the authenticated endpoint is served on. An allowed
 * HTTP call is DELEGATED to the real implementation, so the caller receives a
 * real `ClientRequest` and the request actually happens; returning a boolean
 * there would have broken the very endpoint the witness has to drive.
 */

import dns from 'node:dns';
import dnsPromises from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import util from 'node:util';

export class Haw70NetworkDenied extends Error {
  constructor(target) {
    super(`HAW70_NETWORK_DENIED:${target}`);
    this.name = 'Haw70NetworkDenied';
    this.target = target;
  }
}

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost', '0:0:0:0:0:0:0:1', '[::1]']);

/**
 * Every DNS method that can reach a resolver, on the module and on Resolver.
 * `resolveTlsa` (Node 22.15+) was missing, so it went unjudged and unrecorded;
 * a control now derives this set from the running Node and fails on any
 * `lookup*`, `resolve*` or `reverse*` function that is not listed here.
 */
export const DNS_METHODS = Object.freeze(['lookup', 'lookupService', 'resolve', 'resolve4',
  'resolve6', 'resolveAny', 'resolveCaa', 'resolveCname', 'resolveMx', 'resolveNaptr',
  'resolveNs', 'resolvePtr', 'resolveSoa', 'resolveSrv', 'resolveTlsa', 'resolveTxt', 'reverse']);

/**
 * The decision, as a pure function, so it can be tested exhaustively without
 * opening a single socket. The enforcement below is only this decision plus a
 * delegation.
 */
export function decideHaw70Destination(input) {
  const { transport, host, port, policy } = input;
  const hostname = typeof host === 'string' && host.length > 0 ? host : '127.0.0.1';
  const numeric = Number(port);
  const target = `${hostname}:${port ?? ''}`;
  // A unix socket is never the fixture TCP target.
  if (transport === 'unix') return { allowed: false, target: String(host ?? ''), reason: 'unix-socket' };
  // TLS is never needed: the fixture database and the local endpoint are plain.
  if (transport === 'tls') return { allowed: false, target, reason: 'tls-not-permitted' };
  if (transport === 'dns') return { allowed: LOOPBACK.has(hostname), target: hostname, reason: 'dns' };
  if (!LOOPBACK.has(hostname)) return { allowed: false, target, reason: 'not-loopback' };
  if (!Number.isInteger(numeric)) return { allowed: false, target, reason: 'no-port' };
  if (numeric === policy.databasePort) return { allowed: true, target, reason: 'fixture-database' };
  if (policy.localHttpPorts.includes(numeric)) return { allowed: true, target, reason: 'local-http' };
  return { allowed: false, target, reason: 'loopback-wrong-port' };
}

const attempts = [];
const realHttp = {};
const realDns = {};
let policy = null;
let installed = false;

/**
 * `dns.lookup` and `dns.lookupService` carry Node's promisify metadata as an
 * own symbol property, which is why `util.promisify(dns.lookup)` resolves
 * `{ address, family }`. A bare wrapper drops it and silently changes that
 * shape, so the wrapper carries the original's own symbols. Except
 * `util.promisify.custom`: copying that would hand `util.promisify` the
 * original itself, and a promisified call would bypass the judge entirely.
 */
const carryOwnSymbols = (wrapper, real) => {
  for (const symbol of Object.getOwnPropertySymbols(real)) {
    if (symbol === util.promisify.custom) continue;
    Object.defineProperty(wrapper, symbol, Object.getOwnPropertyDescriptor(real, symbol));
  }
  return wrapper;
};

const judge = (transport, host, port) => {
  const decision = decideHaw70Destination({ transport, host, port, policy });
  attempts.push({ transport, target: decision.target, allowed: decision.allowed, reason: decision.reason });
  if (!decision.allowed) throw new Haw70NetworkDenied(decision.target);
  return decision;
};

/**
 * @param {{ connection: string, localHttpPorts: readonly number[] }} input the
 *   EXACT registered fixture connection and the declared local HTTP ports. The
 *   connection is parsed for its port and never used to connect from here.
 */
export function installHaw70NetworkDenial(input) {
  if (installed) throw new Error('network denial is one-shot');
  if (Object.keys(input).sort().join(',') !== 'connection,localHttpPorts') {
    throw new Error('exact input keys are required');
  }
  const url = new URL(input.connection);
  if (!LOOPBACK.has(url.hostname)) throw new Error('the approved database must be on loopback');
  if (url.search !== '' || url.hash !== '') throw new Error('the approved connection carries no query or fragment');
  const databasePort = Number(url.port || 5432);
  if (!Number.isInteger(databasePort)) throw new Error('the approved database needs a numeric port');
  const localHttpPorts = [...input.localHttpPorts];
  for (const port of localHttpPorts) {
    if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error('a local HTTP port must be a port');
    if (port === databasePort) throw new Error('the local HTTP port must not be the database port');
  }
  policy = Object.freeze({ databasePort, localHttpPorts: Object.freeze(localHttpPorts) });
  installed = true;

  const realFetch = globalThis.fetch;
  globalThis.fetch = async (resource, init) => {
    const raw = typeof resource === 'string' ? resource
      : resource instanceof URL ? resource.toString()
        : typeof resource?.url === 'string' ? resource.url : String(resource);
    let parsed = null;
    try { parsed = new URL(raw); } catch { /* unparsable is simply not loopback */ }
    const transport = parsed?.protocol === 'https:' ? 'tls' : 'http';
    const port = parsed ? Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80)) : NaN;
    judge(transport, parsed?.hostname ?? raw, port);
    // Permitted: the real request happens.
    return realFetch(resource, init);
  };

  const realConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function connect(...args) {
    const options = typeof args[0] === 'object' && args[0] !== null ? args[0] : null;
    if (options && typeof options.path === 'string') judge('unix', options.path, null);
    const port = options ? options.port : args[0];
    const host = options ? (options.host ?? '127.0.0.1')
      : (typeof args[1] === 'string' ? args[1] : '127.0.0.1');
    judge('net', host, port);
    return realConnect.apply(this, args);
  };

  const realTlsConnect = tls.connect;
  tls.connect = (...args) => {
    const options = typeof args[0] === 'object' && args[0] !== null ? args[0] : { port: args[0], host: args[1] };
    judge('tls', options?.host ?? options?.servername ?? 'unknown', options?.port);
    return realTlsConnect.apply(tls, args);
  };

  // http and https: DELEGATE when permitted, so a real ClientRequest is
  // returned and the request is actually performed.
  for (const [name, module, fallbackPort] of [['http', http, 80], ['https', https, 443]]) {
    for (const method of ['request', 'get']) {
      const real = module[method].bind(module);
      realHttp[`${name}.${method}`] = module[method];
      module[method] = (...args) => {
        const first = args[0];
        const options = typeof first === 'string' || first instanceof URL ? new URL(String(first)) : (first ?? {});
        const host = options.hostname ?? options.host ?? '127.0.0.1';
        const port = Number(options.port ?? fallbackPort);
        judge(name === 'https' ? 'tls' : 'http', host, port);
        return real(...args);
      };
    }
  }

  // THE DNS SURFACE THE APPLICATION ACTUALLY USES, including Resolver
  // instances. `node:dns/promises` and `dns.promises` are the same object, so
  // patching the prototype once covers both import spellings.
  //
  // A PERMITTED CALL IS DELEGATED, EXACTLY. The earlier wrappers judged a
  // permitted name and then simply returned: a callback that was never called,
  // a promise that resolved to undefined. Node's `server.listen(port, host)`
  // resolves an explicit host through `dns.lookup(address, { all: true },
  // callback)` and binds only inside that callback, so a permitted loopback
  // bind could never complete. Now the captured original runs with the
  // caller's receiver and every argument, so options, results, errors and
  // callback-versus-promise behaviour are the real API's own. A refused name
  // never reaches the original, on any of the four families.
  const asCallback = (real) => carryOwnSymbols(function judgedDnsCallback(hostname, ...rest) {
    try {
      judge('dns', hostname, null);
    } catch (error) {
      // The callback is the last argument, as Node itself requires. Without
      // one, the refusal is thrown, as the real API throws for a missing one.
      const callback = typeof rest.at(-1) === 'function' ? rest.at(-1) : undefined;
      if (callback === undefined) throw error;
      // Never synchronously: a real DNS callback is always asynchronous.
      process.nextTick(callback, error);
      return undefined;
    }
    return Reflect.apply(real, this, [hostname, ...rest]);
  }, real);
  const asPromise = (real) => carryOwnSymbols(function judgedDnsPromise(hostname, ...rest) {
    try {
      judge('dns', hostname, null);
    } catch (error) {
      // A promise API refuses by rejecting, never by throwing synchronously.
      return Promise.reject(error);
    }
    return Reflect.apply(real, this, [hostname, ...rest]);
  }, real);
  for (const method of DNS_METHODS) {
    for (const [where, holder, wrap] of [
      ['dns', dns, asCallback],
      ['promises', dnsPromises, asPromise],
      ['Resolver', dns.Resolver?.prototype, asCallback],
      ['promisesResolver', dnsPromises.Resolver?.prototype, asPromise],
    ]) {
      if (typeof holder?.[method] !== 'function') continue;
      realDns[`${where}.${method}`] = holder[method];
      holder[method] = wrap(holder[method]);
    }
  }

  /**
   * Put the real transports back. The substitutions are process globals, so a
   * caller whose application failed to close must still be able to restore them
   * independently rather than leaving them installed for whatever runs next.
   */
  const restore = () => {
    if (!installed) return false;
    globalThis.fetch = realFetch;
    net.Socket.prototype.connect = realConnect;
    tls.connect = realTlsConnect;
    for (const [name, module] of [['http', http], ['https', https]]) {
      for (const method of ['request', 'get']) {
        if (realHttp[`${name}.${method}`]) module[method] = realHttp[`${name}.${method}`];
      }
    }
    for (const [key, value] of Object.entries(realDns)) {
      const [where, method] = key.split('.');
      const holder = where === 'dns' ? dns : where === 'promises' ? dnsPromises
        : where === 'Resolver' ? dns.Resolver.prototype : dnsPromises.Resolver.prototype;
      holder[method] = value;
    }
    installed = false;
    return true;
  };

  return Object.freeze({
    policy,
    restore,
    scope: 'single-process transport observation; the universal boundary is the '
      + 'kernel-level egress restriction on the witness process tree',
    attempts: () => attempts.map((attempt) => ({ ...attempt })),
    denied: () => attempts.filter((attempt) => !attempt.allowed).map((attempt) => ({ ...attempt })),
    allowed: () => attempts.filter((attempt) => attempt.allowed).map((attempt) => ({ ...attempt })),
  });
}

export const haw70NetworkDenialState = () => ({
  installed, policy, attempts: attempts.map((attempt) => ({ ...attempt })),
});
