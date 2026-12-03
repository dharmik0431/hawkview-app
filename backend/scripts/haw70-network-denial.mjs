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
 * EACH ENTRY POINT JUDGES THE DESTINATION NODE WILL ACTUALLY USE. Every
 * wrapper reproduces its builtin's own argument handling -- with Node's own
 * normalizer where Node exports one -- and only then judges. Reading the
 * arguments any other way judges a different destination from the one that is
 * connected: `net.connect` hands `socket.connect` an already-normalized
 * `[options, callback]` array, and reading that array's `.port` judged an
 * undefined port and refused the JWKS fetch that `jose` makes through `fetch`.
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
import { urlToHttpOptions } from 'node:url';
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
  const { transport, host, port, policy, resolver } = input;
  // NO INVENTED DEFAULT. An absent host used to be judged as 127.0.0.1, which
  // is not what any caller connects to. Each wrapper now supplies the host the
  // builtin itself would use, and a host that is still absent is refused.
  const hostname = typeof host === 'string' && host.length > 0 ? host : '';
  const numeric = Number(port);
  const target = `${hostname}:${port ?? ''}`;
  // A unix socket is never the fixture TCP target.
  if (transport === 'unix') return { allowed: false, target: String(host ?? ''), reason: 'unix-socket' };
  // TLS is never needed: the fixture database and the local endpoint are plain.
  if (transport === 'tls') return { allowed: false, target, reason: 'tls-not-permitted' };
  if (hostname === '') return { allowed: false, target, reason: 'no-host' };
  if (transport === 'dns') return { allowed: LOOPBACK.has(hostname), target: hostname, reason: 'dns' };
  // A caller-supplied `lookup` decides the address for a name, so the name
  // judged here would not be the address connected to.
  if (resolver === 'custom') return { allowed: false, target, reason: 'custom-lookup' };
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

const judge = (transport, host, port, resolver) => {
  const decision = decideHaw70Destination({ transport, host, port, policy, resolver });
  attempts.push({ transport, target: decision.target, allowed: decision.allowed, reason: decision.reason });
  if (!decision.allowed) throw new Haw70NetworkDenied(decision.target);
  return decision;
};

/**
 * NODE'S OWN CONNECT NORMALIZER AND ITS MARKER. `net.connect` normalizes its
 * arguments and passes `socket.connect` the resulting `[options, callback]`
 * array, marked with an internal symbol so it is not normalized twice. The
 * marker is recovered from Node's exported normalizer itself, never matched by
 * description: an unmarked array is plain options to Node, and judging its
 * first element instead would judge a different destination.
 */
const normalizeNetArgs = net._normalizeArgs;
const NORMALIZED = (() => {
  if (typeof normalizeNetArgs !== 'function') return undefined;
  const probe = normalizeNetArgs([]);
  const marks = Object.getOwnPropertySymbols(probe).filter((symbol) => probe[symbol] === true);
  return marks.length === 1 ? marks[0] : undefined;
})();

/** Exactly what `Socket.prototype.connect` and `lookupAndConnect` will use. */
export function haw70SocketDestination(args) {
  const normalized = Array.isArray(args[0]) && args[0][NORMALIZED] === true
    ? args[0] : normalizeNetArgs(args);
  const options = normalized[0] ?? {};
  // `const pipe = !!options.path`: any truthy path is a pipe, whatever else is set.
  if (options.path) return { transport: 'unix', host: String(options.path), port: null };
  const host = options.host || 'localhost';
  // Node skips the lookup for an IP literal and otherwise calls `options.lookup`
  // whenever it is not null.
  const resolver = options.lookup != null && net.isIP(String(host)) === 0 ? 'custom' : undefined;
  return { transport: 'net', host, port: options.port, resolver };
}

/** `tls.connect`'s own `normalizeConnectArgs`: options in args[1] or args[2] win. */
export function haw70TlsDestination(args) {
  const options = { ...(normalizeNetArgs(args)[0] ?? {}) };
  if (args[1] !== null && typeof args[1] === 'object') Object.assign(options, args[1]);
  else if (args[2] !== null && typeof args[2] === 'object') Object.assign(options, args[2]);
  return { transport: 'tls', host: options.path ? String(options.path) : (options.host || 'localhost'),
    port: options.path ? null : options.port };
}

/** Node's `isURL`: duck-typed, so a URL-shaped plain object is a URL to Node. */
const isUrlLike = (value) => Boolean(value?.href && value.protocol
  && value.auth === undefined && value.path === undefined);

/**
 * Exactly what `ClientRequest` will connect to. A URL first argument becomes
 * options and a following options object OVERRIDES it; `hostname` wins over
 * `host`; `socketPath` makes it a pipe; the port falls back through
 * `defaultPort` and the agent's own default.
 */
export function haw70HttpDestination(secure, args) {
  let input = args[0];
  let options = args[1];
  if (typeof input === 'string') input = urlToHttpOptions(new URL(input));
  else if (input instanceof URL || isUrlLike(input)) input = urlToHttpOptions(input);
  else { options = input; input = null; }
  const merged = typeof options === 'function' ? { ...(input ?? {}) } : Object.assign({ ...(input ?? {}) }, options);
  const transport = secure ? 'tls' : 'http';
  if (merged.socketPath) return { transport: secure ? 'tls' : 'unix', host: String(merged.socketPath), port: null };
  const defaultAgent = merged._defaultAgent || (secure ? https.globalAgent : http.globalAgent);
  let agent = merged.agent;
  if (agent === false) agent = defaultAgent;
  else if (agent === null || agent === undefined) {
    agent = typeof merged.createConnection === 'function' ? undefined : defaultAgent;
  }
  const defaultPort = merged.defaultPort || agent?.defaultPort;
  return { transport, host: merged.hostname || merged.host || 'localhost', port: merged.port || defaultPort || 80 };
}

/** What undici's `fetch` will request: a Request's URL, otherwise the string form. */
export function haw70FetchDestination(resource) {
  const raw = typeof Request === 'function' && resource instanceof Request ? resource.url : String(resource);
  let parsed = null;
  try { parsed = new URL(raw); } catch { /* unparsable is simply not loopback */ }
  if (parsed === null) return { transport: 'http', host: raw, port: NaN };
  const secure = parsed.protocol === 'https:';
  return { transport: secure ? 'tls' : 'http', host: parsed.hostname,
    port: Number(parsed.port || (secure ? 443 : 80)) };
}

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
  if (NORMALIZED === undefined) {
    throw new Error('net._normalizeArgs and its marker are required to judge socket.connect faithfully');
  }
  policy = Object.freeze({ databasePort, localHttpPorts: Object.freeze(localHttpPorts) });
  installed = true;

  // `fetch` judges the URL undici will request. A permitted call is the real
  // call, with every argument; redirects and any `init.dispatcher` still reach
  // the socket wrapper below, which judges what is actually connected.
  const realFetch = globalThis.fetch;
  globalThis.fetch = async function fetch(...args) {
    const { transport, host, port } = haw70FetchDestination(args[0]);
    judge(transport, host, port);
    return Reflect.apply(realFetch, this, args);
  };

  // THE SOCKET IS THE BACKSTOP every TCP client in this process reaches:
  // undici's connector, the http agent, pg. The ORIGINAL arguments are passed
  // on untouched -- including Node's marked array -- with the caller's receiver.
  const realConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function connect(...args) {
    const { transport, host, port, resolver } = haw70SocketDestination(args);
    judge(transport, host, port, resolver);
    return Reflect.apply(realConnect, this, args);
  };

  const realTlsConnect = tls.connect;
  tls.connect = function connect(...args) {
    const { transport, host, port } = haw70TlsDestination(args);
    judge(transport, host, port);
    return Reflect.apply(realTlsConnect, this, args);
  };

  // http and https: DELEGATE when permitted, so a real ClientRequest is
  // returned and the request is actually performed.
  for (const [name, module] of [['http', http], ['https', https]]) {
    for (const method of ['request', 'get']) {
      const real = module[method];
      realHttp[`${name}.${method}`] = real;
      module[method] = function request(...args) {
        const { transport, host, port } = haw70HttpDestination(name === 'https', args);
        judge(transport, host, port);
        return Reflect.apply(real, this, args);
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
