import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import dns from 'node:dns';
import dnsPromises from 'node:dns/promises';
import { resolve } from 'node:path';
import test from 'node:test';
import { DNS_METHODS, decideHaw70Destination } from './haw70-network-denial.mjs';

const denialModule = resolve(import.meta.dirname, 'haw70-network-denial.mjs');
const CONNECTION = 'postgresql://hawkview_ci:hawkview_ci@127.0.0.1:5432/hawkview_ci';
const POLICY = { databasePort: 5432, localHttpPorts: [38080] };

/**
 * NOTHING HERE OPENS A SOCKET.
 *
 * An earlier version of this suite opened loopback 5432 and asserted
 * ECONNREFUSED. The registered backend job runs `postgres:16-alpine` with
 * `ports: 5432:5432` and runs this standalone suite in the same job, so that
 * connection SUCCEEDS there and the assertion was wrong in the one environment
 * that matters. Allowed connections are therefore exercised only inside the
 * guarded registered witness, against the declared fixture. Here the decision
 * is tested as a pure function, and enforcement is tested on paths that refuse
 * before any syscall.
 */

test('the destination decision is pure, and every branch is named', () => {
  const decide = (transport, host, port) =>
    decideHaw70Destination({ transport, host, port, policy: POLICY });
  // Permitted: loopback on the fixture port and on a declared local HTTP port.
  for (const host of ['127.0.0.1', '::1', 'localhost', '0:0:0:0:0:0:0:1']) {
    assert.deepEqual(decide('net', host, 5432),
      { allowed: true, target: `${host}:5432`, reason: 'fixture-database' });
    assert.deepEqual(decide('http', host, 38080),
      { allowed: true, target: `${host}:38080`, reason: 'local-http' });
  }
  // Refused, each for its own stated reason.
  assert.equal(decide('net', '127.0.0.1', 6543).reason, 'loopback-wrong-port');
  assert.equal(decide('net', '93.184.216.34', 5432).reason, 'not-loopback');
  assert.equal(decide('net', '127.0.0.1', undefined).reason, 'no-port');
  assert.equal(decide('unix', '/tmp/pg.sock', null).reason, 'unix-socket');
  assert.equal(decide('tls', '127.0.0.1', 5432).reason, 'tls-not-permitted',
    'TLS is refused even on the fixture port: the fixture and local endpoint are plain');
  assert.equal(decide('dns', 'graph.microsoft.com', null).allowed, false);
  assert.equal(decide('dns', 'localhost', null).allowed, true);
  // NO INVENTED HOST: an absent host is refused, never judged as 127.0.0.1.
  for (const transport of ['net', 'http', 'dns']) {
    for (const host of ['', undefined, null]) {
      assert.deepEqual([decide(transport, host, 5432).allowed, decide(transport, host, 5432).reason],
        [false, 'no-host'], `${transport} ${host}`);
    }
  }
  // A caller-supplied lookup decides the address, so the name is not judged.
  assert.deepEqual(decideHaw70Destination({ transport: 'net', host: 'localhost', port: 5432,
    policy: POLICY, resolver: 'custom' }),
  { allowed: false, target: 'localhost:5432', reason: 'custom-lookup' });
  for (const host of ['graph.microsoft.com', 'login.microsoftonline.com', '169.254.169.254']) {
    assert.equal(decide('http', host, 80).allowed, false, host);
    assert.equal(decide('tls', host, 443).allowed, false, host);
  }
});

/** Each case in its own process: installation mutates globals and is one-shot. */
function run(body, { connection = CONNECTION, localHttpPorts = [38080], captureOriginals = false,
  before = '' } = {}) {
  const source = `
    const net = await import('node:net')
    ${captureOriginals ? `
    const dnsBefore = await import('node:dns')
    const dnsPromisesBefore = await import('node:dns/promises')
    const httpBefore = await import('node:http')
    const originals = {
      promisesResolveTxt: dnsPromisesBefore.default.resolveTxt,
      dnsLookup: dnsBefore.default.lookup,
      httpRequest: httpBefore.default.request,
      resolverResolveTxt: dnsPromisesBefore.Resolver.prototype.resolveTxt,
    }` : 'const originals = {}'}
    const { installHaw70NetworkDenial, Haw70NetworkDenied, haw70NetworkDenialState } =
      await import(${JSON.stringify(denialModule)})
    const attempt = async (label, fn) => {
      try { await fn(); return { label, outcome: 'NOT_DENIED' } }
      catch (error) { return { label, outcome: error instanceof Haw70NetworkDenied ? 'DENIED' : 'OTHER',
        name: error?.name, message: String(error?.message).slice(0, 140) } }
    }
    ${before}
    const denial = installHaw70NetworkDenial({ connection: ${JSON.stringify(connection)},
      localHttpPorts: ${JSON.stringify(localHttpPorts)} })
    const results = []
    ${body}
    process.stdout.write(JSON.stringify({ results, denied: denial.denied(),
      allowed: denial.allowed(), scope: denial.scope, state: haw70NetworkDenialState() }))`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', source],
    { encoding: 'utf8', timeout: 60_000, env: { PATH: process.env.PATH, TZ: 'UTC' } });
  return { status: child.status, stderr: child.stderr,
    output: child.status === 0 ? JSON.parse(child.stdout) : null };
}

test('every outbound transport is denied, and the denial is recorded not merely thrown', () => {
  const { status, output, stderr } = run(`
    const tls = await import('node:tls')
    const https = await import('node:https')
    const http = await import('node:http')
    results.push(await attempt('fetch-provider', () => fetch('https://graph.microsoft.com/v1.0/subscribedSkus')))
    results.push(await attempt('fetch-auth', () => fetch('https://login.microsoftonline.com/common/oauth2/v2.0/token')))
    results.push(await attempt('fetch-metadata', () => fetch('http://169.254.169.254/latest/meta-data/')))
    results.push(await attempt('socket-remote', () => new net.Socket().connect({ host: '93.184.216.34', port: 443 })))
    results.push(await attempt('socket-loopback-wrong-port', () => new net.Socket().connect({ host: '127.0.0.1', port: 6543 })))
    results.push(await attempt('unix-socket', () => new net.Socket().connect({ path: '/tmp/anything.sock' })))
    results.push(await attempt('tls', () => tls.connect({ host: 'graph.microsoft.com', port: 443 })))
    results.push(await attempt('https-request', () => https.request('https://graph.microsoft.com/v1.0/me')))
    results.push(await attempt('http-remote', () => http.request({ host: 'example.com', port: 80 })))`);
  assert.equal(status, 0, stderr?.slice(0, 600));
  for (const result of output.results) {
    assert.equal(result.outcome, 'DENIED', `${result.label}: ${result.name} ${result.message}`);
  }
  assert.equal(output.results.length, 9);
  const denied = output.denied.map((attempt) => attempt.target);
  assert.ok(denied.some((target) => target.includes('graph.microsoft.com')));
  assert.ok(denied.some((target) => target.includes('login.microsoftonline.com')));
  assert.ok(denied.some((target) => target.includes('169.254.169.254')),
    'the cloud metadata endpoint is denied too');
  assert.ok(denied.some((target) => target === '127.0.0.1:6543'));
  assert.ok(denied.some((target) => target === '/tmp/anything.sock'));
  assert.deepEqual(output.allowed, [], 'no connection was permitted by this suite');
  assert.match(output.scope, /single-process/, 'the module states its own scope honestly');
});

test('the real Resolver DNS surface the application uses is covered', () => {
  // domain-dns-health.ts does `new Resolver()` from node:dns/promises and calls
  // resolveTxt and resolveCname. A module-level `lookup` replacement reaches
  // none of that, which was the finding. The Resolver classes on the two
  // modules are DIFFERENT objects, so both prototypes are patched.
  const { status, output, stderr } = run(`
    const dns = await import('node:dns')
    const dnsPromises = await import('node:dns/promises')
    results.push({ label: 'promises-same-object',
      outcome: dns.default.promises === dnsPromises.default ? 'SAME' : 'DIFFERENT' })
    results.push({ label: 'resolver-classes-distinct',
      outcome: dns.Resolver === dnsPromises.Resolver ? 'SAME' : 'DISTINCT' })
    const resolver = new dnsPromises.Resolver()
    results.push(await attempt('resolver.resolveTxt', () => resolver.resolveTxt('example.com')))
    results.push(await attempt('resolver.resolveCname', () => resolver.resolveCname('selector1._domainkey.example.com')))
    const callbackResolver = new dns.Resolver()
    results.push(await attempt('callback-resolver.resolveTxt', () => new Promise((ok, bad) =>
      callbackResolver.resolveTxt('example.com', (error) => error ? bad(error) : ok()))))
    results.push(await attempt('module-object.promises.resolveTxt', () => dns.default.promises.resolveTxt('example.com')))
    results.push(await attempt('module-object.lookup', () => new Promise((ok, bad) =>
      dns.default.lookup('graph.microsoft.com', (error) => error ? bad(error) : ok()))))`);
  assert.equal(status, 0, stderr?.slice(0, 700));
  const by = Object.fromEntries(output.results.map((r) => [r.label, r.outcome]));
  // Assumptions asserted, not assumed.
  assert.equal(by['promises-same-object'], 'SAME');
  assert.equal(by['resolver-classes-distinct'], 'DISTINCT',
    'node:dns and node:dns/promises expose different Resolver classes');
  // THE APPLICATION'S ACTUAL PATH is denied, on both Resolver classes.
  for (const label of ['resolver.resolveTxt', 'resolver.resolveCname',
    'callback-resolver.resolveTxt', 'module-object.promises.resolveTxt', 'module-object.lookup']) {
    assert.equal(by[label], 'DENIED', label);
  }
  assert.ok(output.denied.some((attempt) => attempt.target === 'example.com'));
  assert.ok(output.denied.some((attempt) => attempt.target.startsWith('selector1._domainkey')));
  assert.ok(output.denied.every((attempt) => attempt.reason === 'dns'));
});

test('MEASURED LIMIT: an ESM named import of a builtin function is not interceptable', () => {
  // PROVEN BY IDENTITY, NEVER BY INVOCATION.
  //
  // An earlier version of this control CALLED the unpatched
  // `dnsPromises.resolveTxt('example.com')`, which really does perform external
  // DNS resolution -- so the suite's own "nothing opens a socket" claim was
  // false. Reference comparison establishes the same fact with no resolution at
  // all: the namespace binding still points at the original function while the
  // module object points at the replacement.
  const { status, output, stderr } = run(`
    const dnsPromises = await import('node:dns/promises')
    const dns = await import('node:dns')
    const http = await import('node:http')
    // Captured BEFORE comparing, so "unchanged" is measured against the real
    // pre-install function rather than against an assumption.
    results.push({ label: 'promises-named-is-snapshot',
      outcome: dnsPromises.resolveTxt === originals.promisesResolveTxt ? 'UNCHANGED' : 'REPLACED' })
    results.push({ label: 'promises-module-object-is-patched',
      outcome: dnsPromises.default.resolveTxt === originals.promisesResolveTxt ? 'UNCHANGED' : 'REPLACED' })
    results.push({ label: 'dns-named-is-snapshot',
      outcome: dns.lookup === originals.dnsLookup ? 'UNCHANGED' : 'REPLACED' })
    results.push({ label: 'dns-module-object-is-patched',
      outcome: dns.default.lookup === originals.dnsLookup ? 'UNCHANGED' : 'REPLACED' })
    results.push({ label: 'http-named-is-snapshot',
      outcome: http.request === originals.httpRequest ? 'UNCHANGED' : 'REPLACED' })
    results.push({ label: 'http-module-object-is-patched',
      outcome: http.default.request === originals.httpRequest ? 'UNCHANGED' : 'REPLACED' })
    // A CLASS is shared, which is why the application's Resolver path IS
    // covered while these module functions are not.
    results.push({ label: 'resolver-prototype-is-patched',
      outcome: dnsPromises.Resolver.prototype.resolveTxt === originals.resolverResolveTxt ? 'UNCHANGED' : 'REPLACED' })`,
  { captureOriginals: true });
  assert.equal(status, 0, stderr?.slice(0, 700));
  const by = Object.fromEntries(output.results.map((r) => [r.label, r.outcome]));
  // The escape, measured: the namespace bindings are untouched...
  assert.equal(by['promises-named-is-snapshot'], 'UNCHANGED');
  assert.equal(by['dns-named-is-snapshot'], 'UNCHANGED');
  assert.equal(by['http-named-is-snapshot'], 'UNCHANGED');
  // ...while the module objects and the shared class really were replaced, so
  // this is a statement about ESM binding semantics, not a failed patch.
  assert.equal(by['promises-module-object-is-patched'], 'REPLACED');
  assert.equal(by['dns-module-object-is-patched'], 'REPLACED');
  assert.equal(by['http-module-object-is-patched'], 'REPLACED');
  assert.equal(by['resolver-prototype-is-patched'], 'REPLACED');
  // Nothing was resolved, connected or recorded by this control.
  assert.deepEqual(output.denied, []);
  assert.deepEqual(output.allowed, []);
});

test('every DNS method name in the covered set is actually replaced', () => {
  const { status, output } = run(`
    const dns = await import('node:dns')
    const dnsPromises = await import('node:dns/promises')
    const names = ${JSON.stringify(DNS_METHODS)}
    const unreplaced = []
    for (const name of names) {
      for (const [where, holder] of [['dns', dns.default], ['promises', dnsPromises.default],
        ['Resolver', dns.Resolver.prototype], ['promisesResolver', dnsPromises.Resolver.prototype]]) {
        const fn = holder?.[name]
        if (typeof fn !== 'function') continue
        if (!/denied|judge|hostname/.test(String(fn))) unreplaced.push(where + '.' + name)
      }
    }
    results.push({ label: 'unreplaced', outcome: unreplaced.length === 0 ? 'ALL_REPLACED' : unreplaced.join(',') })`);
  assert.equal(status, 0);
  assert.equal(output.results[0].outcome, 'ALL_REPLACED', output.results[0].outcome);
});

test('an allowed local HTTP call keeps real request semantics', () => {
  // Proven WITHOUT a socket: `createConnection` is supplied, so the real
  // http.request path runs and returns a genuine ClientRequest while nothing
  // is connected. Returning a boolean from the permit decision -- the finding --
  // would fail every assertion here.
  const { status, output, stderr } = run(`
    const http = await import('node:http')
    const { Duplex } = await import('node:stream')
    const fake = () => { const socket = new Duplex({ read() {}, write(c, e, cb) { cb() } })
      socket.setKeepAlive = () => socket; socket.setNoDelay = () => socket
      socket.setTimeout = () => socket; socket.unref = () => socket; socket.ref = () => socket
      return socket }
    let request = null
    const outcome = await attempt('allowed-local-http', () => {
      // The module-object spelling, which is the patched path. The namespace
      // named export is the limitation recorded in the control above.
      request = http.default.request({ host: '127.0.0.1', port: 38080, path: '/tenants',
        createConnection: fake })
      return undefined
    })
    results.push(outcome)
    results.push({ label: 'is-client-request', outcome: request instanceof http.default.ClientRequest ? 'REAL' : 'NOT_REAL' })
    results.push({ label: 'has-end', outcome: typeof request?.end === 'function' ? 'YES' : 'NO' })
    results.push({ label: 'has-setHeader', outcome: typeof request?.setHeader === 'function' ? 'YES' : 'NO' })
    request?.on('error', () => {})
    request?.destroy()
    await new Promise((resolve) => setTimeout(resolve, 10))`);
  assert.equal(status, 0, stderr?.slice(0, 700));
  assert.equal(output.results[0].outcome, 'NOT_DENIED');
  assert.equal(output.results[1].outcome, 'REAL', 'an allowed call must return a real ClientRequest');
  assert.equal(output.results[2].outcome, 'YES');
  assert.equal(output.results[3].outcome, 'YES');
  assert.deepEqual(output.allowed.map((a) => [a.transport, a.target, a.reason]),
    [['http', '127.0.0.1:38080', 'local-http']]);
  assert.deepEqual(output.denied, []);
});

test('installation refuses anything but an exact loopback fixture, and is one-shot', () => {
  assert.match(run('', { connection: 'postgresql://u:p@db.example.com:5432/x' }).stderr,
    /approved database must be on loopback/);
  assert.match(run('', { connection: `${CONNECTION}?host=elsewhere` }).stderr,
    /no query or fragment/);
  assert.match(run('', { localHttpPorts: [5432] }).stderr, /must not be the database port/);
  assert.match(run('', { localHttpPorts: [0] }).stderr, /must be a port/);
  const twice = run(`results.push(await attempt('second', () =>
    installHaw70NetworkDenial({ connection: ${JSON.stringify(CONNECTION)}, localHttpPorts: [38080] })))`);
  assert.equal(twice.output.results[0].outcome, 'OTHER');
  assert.match(twice.output.results[0].message, /one-shot/);
});

test('a denied attempt is distinguishable from an unrelated failure', () => {
  const { status, output } = run(`
    results.push(await attempt('not-a-network-error', () => { throw new TypeError('unrelated') }))`);
  assert.equal(status, 0);
  assert.equal(output.results[0].outcome, 'OTHER');
  assert.equal(output.results[0].name, 'TypeError');
  assert.deepEqual(output.denied, []);
});

// ===========================================================================
// PERMITTED DNS COMPLETES. The earlier wrappers judged a permitted name and
// then returned: a callback that was never called, a promise that resolved to
// undefined. Node's `server.listen(port, '127.0.0.1')` binds only inside
// `dns.lookup(address, { all: true }, cb)`, and the old module reproduces
// NEVER_CALLED under the first control below. That this is what stalled run
// 46986892168 at `identity-endpoint` is INFERRED from that source and the
// run's phase marker; the run captured no trace inside the bind.
//
// STILL NO SOCKET AND NO DNS. Each "original" below is a DOUBLE installed
// BEFORE the observer, so the observer captures it exactly as it would capture
// Node's own function, and every permitted call lands on the double. The real
// bind, listener and database remain the registered confined witness's job.
// ===========================================================================

// A callback that never arrives must read as NEVER_CALLED, not as a hang.
const BOUNDED = `
    const bounded = (promise, label) => {
      let timer
      return Promise.race([promise, new Promise((resolve) => {
        timer = setTimeout(() => resolve({ never: label }), 2000)
      })]).finally(() => clearTimeout(timer))
    }`;

const DOUBLES = `
    const dns = await import('node:dns')
    const dnsPromises = await import('node:dns/promises')
    const util = await import('node:util')
    const calls = []
    const script = { lookup: 'ok', promise: 'ok' }
    const doubleError = Object.assign(new Error('double failure'), { code: 'EDOUBLE' })
    const returns = { lookup: { double: 'lookup-request' }, promise: null, resolverPromise: null }
    const doubles = {
      lookup: function lookupDouble(hostname, options, callback) {
        calls.push({ family: 'dns.lookup', receiver: this, args: [...arguments] })
        const done = typeof options === 'function' ? options : callback
        setImmediate(() => {
          if (script.lookup === 'error') return done(doubleError)
          if (typeof options === 'object' && options !== null && options.all === true) {
            return done(null, [{ address: '127.0.0.1', family: 4 }])
          }
          return done(null, '127.0.0.1', 4)
        })
        return returns.lookup
      },
      promisesLookup: function promisesLookupDouble(hostname, options) {
        calls.push({ family: 'promises.lookup', receiver: this, args: [...arguments] })
        returns.promise = script.promise === 'reject' ? Promise.reject(doubleError)
          : Promise.resolve([{ address: '127.0.0.1', family: 4 }])
        return returns.promise
      },
      resolve4: function resolve4Double(hostname, options, callback) {
        calls.push({ family: 'Resolver.resolve4', receiver: this, args: [...arguments] })
        const done = typeof options === 'function' ? options : callback
        setImmediate(() => done(null, [{ address: '127.0.0.1', ttl: 0 }]))
        return undefined
      },
      resolveTxt: function resolveTxtDouble(hostname) {
        calls.push({ family: 'promisesResolver.resolveTxt', receiver: this, args: [...arguments] })
        returns.resolverPromise = Promise.resolve([['v=double']])
        return returns.resolverPromise
      },
    }
    dns.default.lookup = doubles.lookup
    dnsPromises.default.lookup = doubles.promisesLookup
    dns.Resolver.prototype.resolve4 = doubles.resolve4
    dnsPromises.Resolver.prototype.resolveTxt = doubles.resolveTxt
    ${BOUNDED}`;

test('PERMITTED DNS COMPLETES: a callback lookup is delegated with its receiver, options, callback and results', () => {
  const { status, output, stderr } = run(`
    const options = { all: true }
    let returned = null
    let synchronous = null
    const first = await bounded(new Promise((resolve) => {
      let afterCall = false
      const callback = (error, addresses) => {
        synchronous = !afterCall
        resolve({ error, addresses, callback })
      }
      returned = dns.default.lookup('127.0.0.1', options, callback)
      afterCall = true
    }), 'all-true lookup')
    results.push({ label: 'all-true', outcome: first.never ? 'NEVER_CALLED'
      : JSON.stringify({ error: first.error ?? null, addresses: first.addresses }) })
    results.push({ label: 'delegated-once', outcome: String(calls.length) })
    results.push({ label: 'receiver', outcome: calls[0]?.receiver === dns.default ? 'MODULE' : 'OTHER' })
    results.push({ label: 'options-identity', outcome: calls[0]?.args[1] === options ? 'SAME' : 'DIFFERENT' })
    results.push({ label: 'callback-identity', outcome: calls[0]?.args[2] === first.callback ? 'SAME' : 'DIFFERENT' })
    results.push({ label: 'arity', outcome: String(calls[0]?.args.length) })
    results.push({ label: 'returned', outcome: returned === returns.lookup ? 'ORIGINAL_RESULT' : 'OTHER' })
    results.push({ label: 'asynchronous', outcome: synchronous === false ? 'ASYNC' : String(synchronous) })

    const twoArgument = await bounded(new Promise((resolve) => {
      dns.default.lookup('localhost', (error, address, family) => resolve({ error, address, family }))
    }), 'two-argument lookup')
    results.push({ label: 'two-argument', outcome: twoArgument.never ? 'NEVER_CALLED'
      : JSON.stringify({ error: twoArgument.error ?? null, address: twoArgument.address, family: twoArgument.family }) })
    results.push({ label: 'two-argument-arity', outcome: String(calls[1]?.args.length) })

    script.lookup = 'error'
    const failed = await bounded(new Promise((resolve) => {
      dns.default.lookup('::1', { family: 6 }, (error) => resolve({ error }))
    }), 'failing lookup')
    results.push({ label: 'error-identity', outcome: failed.never ? 'NEVER_CALLED'
      : failed.error === doubleError ? 'SAME_ERROR' : String(failed.error) })`, { before: DOUBLES });
  assert.equal(status, 0, stderr?.slice(0, 700));
  const outcome = Object.fromEntries(output.results.map((r) => [r.label, r.outcome]));
  assert.equal(outcome['all-true'], JSON.stringify({ error: null, addresses: [{ address: '127.0.0.1', family: 4 }] }),
    'the explicit-host bind path: lookup(address, { all: true }, callback) must call back with the real result');
  assert.equal(outcome['delegated-once'], '1');
  assert.equal(outcome.receiver, 'MODULE');
  assert.equal(outcome['options-identity'], 'SAME');
  assert.equal(outcome['callback-identity'], 'SAME');
  assert.equal(outcome.arity, '3');
  assert.equal(outcome.returned, 'ORIGINAL_RESULT');
  assert.equal(outcome.asynchronous, 'ASYNC');
  assert.equal(outcome['two-argument'], JSON.stringify({ error: null, address: '127.0.0.1', family: 4 }));
  assert.equal(outcome['two-argument-arity'], '2', 'no argument may be invented or dropped');
  assert.equal(outcome['error-identity'], 'SAME_ERROR', 'the original error reaches the caller unchanged');
  assert.deepEqual(output.allowed.map((a) => [a.transport, a.target]),
    [['dns', '127.0.0.1'], ['dns', 'localhost'], ['dns', '::1']], 'permitted calls are still recorded');
  assert.deepEqual(output.denied, []);
});

test('PERMITTED DNS COMPLETES: a promise lookup returns the original promise, result and rejection', () => {
  const { status, output, stderr } = run(`
    const options = { all: true }
    const returned = dnsPromises.default.lookup('localhost', options)
    results.push({ label: 'same-promise', outcome: returned === returns.promise ? 'SAME' : 'DIFFERENT' })
    const value = await bounded(returned, 'promise lookup')
    results.push({ label: 'value', outcome: JSON.stringify(value) })
    results.push({ label: 'receiver', outcome: calls[0]?.receiver === dnsPromises.default ? 'MODULE' : 'OTHER' })
    results.push({ label: 'options-identity', outcome: calls[0]?.args[1] === options ? 'SAME' : 'DIFFERENT' })
    results.push({ label: 'module-object-spelling', outcome: dns.default.promises.lookup === dnsPromises.default.lookup ? 'SAME' : 'DIFFERENT' })
    script.promise = 'reject'
    let rejection = 'NOT_REJECTED'
    try { await bounded(dns.default.promises.lookup('127.0.0.1'), 'rejecting lookup') }
    catch (error) { rejection = error === doubleError ? 'SAME_ERROR' : String(error) }
    results.push({ label: 'rejection', outcome: rejection })`, { before: DOUBLES });
  assert.equal(status, 0, stderr?.slice(0, 700));
  const outcome = Object.fromEntries(output.results.map((r) => [r.label, r.outcome]));
  assert.equal(outcome['same-promise'], 'SAME', 'the original promise itself is returned');
  assert.equal(outcome.value, JSON.stringify([{ address: '127.0.0.1', family: 4 }]),
    'a permitted promise must resolve to the real result, not undefined');
  assert.equal(outcome.receiver, 'MODULE');
  assert.equal(outcome['options-identity'], 'SAME');
  assert.equal(outcome['module-object-spelling'], 'SAME');
  assert.equal(outcome.rejection, 'SAME_ERROR');
});

test('PERMITTED DNS COMPLETES: both Resolver families keep their instance receiver and results', () => {
  const { status, output, stderr } = run(`
    const callbackResolver = new dns.Resolver()
    const options = { ttl: true }
    const answered = await bounded(new Promise((resolve) => {
      callbackResolver.resolve4('localhost', options, (error, records) => resolve({ error, records }))
    }), 'callback resolver')
    results.push({ label: 'callback-resolver', outcome: answered.never ? 'NEVER_CALLED'
      : JSON.stringify({ error: answered.error ?? null, records: answered.records }) })
    results.push({ label: 'callback-receiver', outcome: calls[0]?.receiver === callbackResolver ? 'INSTANCE' : 'OTHER' })
    results.push({ label: 'callback-options', outcome: calls[0]?.args[1] === options ? 'SAME' : 'DIFFERENT' })
    const promiseResolver = new dnsPromises.Resolver()
    const returned = promiseResolver.resolveTxt('localhost')
    results.push({ label: 'promise-identity', outcome: returned === returns.resolverPromise ? 'SAME' : 'DIFFERENT' })
    const records = await bounded(returned, 'promise resolver')
    results.push({ label: 'promise-resolver', outcome: JSON.stringify(records) })
    results.push({ label: 'promise-receiver', outcome: calls[1]?.receiver === promiseResolver ? 'INSTANCE' : 'OTHER' })`,
  { before: DOUBLES });
  assert.equal(status, 0, stderr?.slice(0, 700));
  const outcome = Object.fromEntries(output.results.map((r) => [r.label, r.outcome]));
  assert.equal(outcome['callback-resolver'], JSON.stringify({ error: null, records: [{ address: '127.0.0.1', ttl: 0 }] }));
  assert.equal(outcome['callback-receiver'], 'INSTANCE', 'a Resolver method needs its own instance as receiver');
  assert.equal(outcome['callback-options'], 'SAME');
  assert.equal(outcome['promise-identity'], 'SAME');
  assert.equal(outcome['promise-resolver'], JSON.stringify([['v=double']]));
  assert.equal(outcome['promise-receiver'], 'INSTANCE');
});

test('a refused DNS name never reaches the original, on any of the four families', () => {
  const { status, output, stderr } = run(`
    let synchronous = null
    const viaCallback = await bounded(new Promise((resolve) => {
      let afterCall = false
      dns.default.lookup('graph.microsoft.com', { all: true }, (error) => {
        synchronous = !afterCall
        resolve({ error })
      })
      afterCall = true
    }), 'denied lookup')
    results.push({ label: 'lookup', outcome: viaCallback.error instanceof Haw70NetworkDenied ? 'DENIED' : 'OTHER' })
    results.push({ label: 'lookup-asynchronous', outcome: synchronous === false ? 'ASYNC' : String(synchronous) })
    let returnedPromise = null
    let thrownSynchronously = false
    try { returnedPromise = dnsPromises.default.lookup('login.microsoftonline.com') } catch { thrownSynchronously = true }
    results.push({ label: 'promise-not-thrown', outcome: thrownSynchronously ? 'THREW' : 'RETURNED_PROMISE' })
    results.push(await attempt('promise-lookup', () => returnedPromise))
    results.push(await attempt('callback-resolver', () => new Promise((resolve, reject) =>
      new dns.Resolver().resolve4('example.com', (error) => error ? reject(error) : resolve()))))
    results.push(await attempt('promise-resolver', () => new dnsPromises.Resolver().resolveTxt('example.com')))
    results.push(await attempt('lookup-without-callback', () => dns.default.lookup('example.com')))
    results.push({ label: 'delegations', outcome: String(calls.length) })`, { before: DOUBLES });
  assert.equal(status, 0, stderr?.slice(0, 700));
  const outcome = Object.fromEntries(output.results.map((r) => [r.label, r.outcome]));
  assert.equal(outcome.lookup, 'DENIED');
  assert.equal(outcome['lookup-asynchronous'], 'ASYNC', 'a refusal arrives the way a DNS callback does');
  assert.equal(outcome['promise-not-thrown'], 'RETURNED_PROMISE', 'a promise API refuses by rejecting');
  for (const label of ['promise-lookup', 'callback-resolver', 'promise-resolver', 'lookup-without-callback']) {
    assert.equal(outcome[label], 'DENIED', label);
  }
  assert.equal(outcome.delegations, '0', 'a refused name must never reach the original');
  assert.equal(output.denied.length, 5);
  assert.deepEqual(output.allowed, []);
});

test('restore puts the captured originals back, on all four families', () => {
  const { status, output, stderr } = run(`
    const replaced = dns.default.lookup !== doubles.lookup
      && dnsPromises.default.lookup !== doubles.promisesLookup
      && dns.Resolver.prototype.resolve4 !== doubles.resolve4
      && dnsPromises.Resolver.prototype.resolveTxt !== doubles.resolveTxt
    results.push({ label: 'replaced-while-installed', outcome: replaced ? 'YES' : 'NO' })
    results.push({ label: 'restore', outcome: String(denial.restore()) })
    const back = dns.default.lookup === doubles.lookup
      && dnsPromises.default.lookup === doubles.promisesLookup
      && dns.Resolver.prototype.resolve4 === doubles.resolve4
      && dnsPromises.Resolver.prototype.resolveTxt === doubles.resolveTxt
    results.push({ label: 'originals-back', outcome: back ? 'YES' : 'NO' })`, { before: DOUBLES });
  assert.equal(status, 0, stderr?.slice(0, 700));
  const outcome = Object.fromEntries(output.results.map((r) => [r.label, r.outcome]));
  assert.equal(outcome['replaced-while-installed'], 'YES');
  assert.equal(outcome.restore, 'true');
  assert.equal(outcome['originals-back'], 'YES');
});

test("a promisified lookup keeps Node's own { address, family } shape", () => {
  // Node marks dns.lookup with an own symbol that tells util.promisify to
  // resolve { address, family }. A wrapper that drops it silently changes
  // every promisified caller. The double carries the REAL lookup's symbols and
  // is installed BEFORE the observer, so the observer captures it.
  const { status, output, stderr } = run(`
    const promisified = util.promisify(dns.default.lookup)
    const value = await bounded(promisified('localhost'), 'promisified lookup')
    results.push({ label: 'promisified', outcome: JSON.stringify(value) })
    results.push({ label: 'captured', outcome: delegated.length === 1 ? 'DOUBLE_REACHED' : String(delegated.length) })
    results.push({ label: 'no-custom-bypass', outcome: util.promisify.custom in dns.default.lookup ? 'BYPASS' : 'JUDGED' })`,
  { before: `
    const dns = await import('node:dns')
    const util = await import('node:util')
    const realLookup = dns.default.lookup
    const delegated = []
    const marked = function markedLookupDouble(hostname, options, callback) {
      delegated.push(hostname)
      const done = typeof options === 'function' ? options : callback
      setImmediate(() => done(null, '127.0.0.1', 4))
    }
    for (const symbol of Object.getOwnPropertySymbols(realLookup)) {
      Object.defineProperty(marked, symbol, Object.getOwnPropertyDescriptor(realLookup, symbol))
    }
    dns.default.lookup = marked
    ${BOUNDED}` });
  assert.equal(status, 0, stderr?.slice(0, 700));
  const outcome = Object.fromEntries(output.results.map((r) => [r.label, r.outcome]));
  assert.equal(outcome.promisified, JSON.stringify({ address: '127.0.0.1', family: 4 }));
  assert.equal(outcome.captured, 'DOUBLE_REACHED');
  assert.equal(outcome['no-custom-bypass'], 'JUDGED');
  assert.deepEqual(output.allowed.map((a) => [a.transport, a.target]), [['dns', 'localhost']]);
});

// Reflection only: nothing here is called. Walks each holder's prototype chain
// so a method inherited from a base class is not missed.
const DNS_HOLDERS = [['dns', dns], ['promises', dnsPromises],
  ['Resolver', dns.Resolver.prototype], ['promisesResolver', dnsPromises.Resolver.prototype]];
const resolverReaching = (holder) => {
  const names = new Set();
  for (let at = holder; at !== null && at !== Object.prototype; at = Object.getPrototypeOf(at)) {
    for (const name of Object.getOwnPropertyNames(at)) {
      if (/^(lookup|resolve|reverse)/.test(name) && typeof holder[name] === 'function') names.add(name);
    }
  }
  return [...names].sort();
};

test('every resolver-reaching DNS method on all four families is in the covered set', () => {
  const missing = [];
  let seen = 0;
  for (const [where, holder] of DNS_HOLDERS) {
    for (const name of resolverReaching(holder)) {
      seen += 1;
      if (!DNS_METHODS.includes(name)) missing.push(`${where}.${name}`);
    }
  }
  assert.ok(seen >= 4 * 10, `only ${seen} methods were found, so the walk itself is suspect`);
  assert.deepEqual(missing, [], 'an unlisted method goes unjudged and unrecorded');
});

// Every covered method on every family, replaced BEFORE the observer by a
// double that records being reached. A refusal must reach none of them.
const ALL_DOUBLES = `
    const dns = await import('node:dns')
    const dnsPromises = await import('node:dns/promises')
    const reached = []
    const families = [['dns', dns.default, 'callback'], ['promises', dnsPromises.default, 'promise'],
      ['Resolver', dns.Resolver.prototype, 'callback'],
      ['promisesResolver', dnsPromises.Resolver.prototype, 'promise']]
    for (const [where, holder, style] of families) {
      for (const method of ${JSON.stringify(DNS_METHODS)}) {
        if (typeof holder[method] !== 'function') continue
        holder[method] = style === 'callback'
          ? function callbackDouble(...args) {
            reached.push(where + '.' + method)
            const done = args.at(-1)
            if (typeof done === 'function') setImmediate(done, null, 'from-double')
          }
          : function promiseDouble() {
            reached.push(where + '.' + method)
            return Promise.resolve('from-double')
          }
      }
    }`;

test('a refusal keeps each family\'s own shape: callbacks called back later, promises rejected', () => {
  // The callback families refuse through the callback, never synchronously; the
  // promise families refuse by REJECTING, never by throwing. A promise Resolver
  // wrapped as a callback API would throw here, and nothing else would notice.
  const { status, output, stderr } = run(`
    const shapes = []
    for (const [where, holder, style] of families) {
      const receiver = where === 'Resolver' ? new dns.Resolver()
        : where === 'promisesResolver' ? new dnsPromises.Resolver() : holder
      for (const method of ${JSON.stringify(DNS_METHODS)}) {
        if (typeof holder[method] !== 'function') continue
        const target = method === 'lookupService' || method === 'reverse' ? '203.0.113.7' : 'example.com'
        const extra = method === 'lookupService' ? [443] : []
        let shape
        if (style === 'callback') {
          let afterCall = false
          let returned
          const answer = new Promise((resolve) => {
            try {
              returned = receiver[method](target, ...extra, (error) => resolve({ error, sync: !afterCall }))
            } catch (error) { resolve({ threw: error }) }
            afterCall = true
          })
          const got = await bounded(answer, method)
          shape = got.never ? 'NEVER_CALLED' : got.threw ? 'THREW'
            : got.sync ? 'CALLED_SYNCHRONOUSLY'
            : !(got.error instanceof Haw70NetworkDenied) ? 'NOT_DENIED'
            : returned !== undefined ? 'RETURNED_A_VALUE' : 'CALLED_BACK_DENIED'
        } else {
          let value
          try { value = receiver[method](target, ...extra) } catch { shape = 'THREW' }
          if (shape === undefined) {
            if (!(value instanceof Promise)) shape = 'NOT_A_PROMISE'
            else {
              const got = await bounded(value.then(() => ({ resolved: true }), (error) => ({ error })), method)
              shape = got.never ? 'NEVER_SETTLED' : got.resolved ? 'RESOLVED'
                : got.error instanceof Haw70NetworkDenied ? 'REJECTED_DENIED' : 'REJECTED_OTHER'
            }
          }
        }
        shapes.push([where, method, shape])
      }
    }
    results.push({ label: 'shapes', outcome: JSON.stringify(shapes) })
    results.push({ label: 'reached', outcome: JSON.stringify(reached) })`,
  { before: `${ALL_DOUBLES}\n${BOUNDED}` });
  assert.equal(status, 0, stderr?.slice(0, 700));
  const outcome = Object.fromEntries(output.results.map((r) => [r.label, r.outcome]));
  const shapes = JSON.parse(outcome.shapes);
  const expected = DNS_HOLDERS.flatMap(([where, holder]) => DNS_METHODS
    .filter((method) => typeof holder[method] === 'function')
    .map((method) => [where, method,
      where === 'dns' || where === 'Resolver' ? 'CALLED_BACK_DENIED' : 'REJECTED_DENIED']));
  assert.ok(expected.length >= 4 * 10, 'the families must actually have been walked');
  assert.deepEqual(shapes, expected);
  assert.deepEqual(JSON.parse(outcome.reached), [], 'a refused name must never reach the original');
  assert.equal(output.denied.length, expected.length, 'every refusal is recorded');
});

test('util.promisify cannot reach a captured original\'s custom form around the judge', () => {
  // The observer carries the original's own symbols, EXCEPT util.promisify.custom.
  // Here the captured original DOES carry one: copied across, util.promisify
  // would hand back that function itself and no call would ever be judged.
  const { status, output, stderr } = run(`
    const promisified = util.promisify(dns.default.lookup)
    results.push(await attempt('refused', () => bounded(promisified('example.com'), 'refused')))
    const value = await bounded(promisified('localhost'), 'permitted')
    results.push({ label: 'permitted', outcome: JSON.stringify(value) })
    results.push({ label: 'custom-carried', outcome: util.promisify.custom in dns.default.lookup ? 'YES' : 'NO' })
    results.push({ label: 'custom-reached', outcome: JSON.stringify(customReached) })
    results.push({ label: 'double-reached', outcome: JSON.stringify(doubleReached) })`,
  { before: `
    const dns = await import('node:dns')
    const util = await import('node:util')
    const customReached = []
    const doubleReached = []
    const original = function lookupWithCustom(hostname, options, callback) {
      doubleReached.push(hostname)
      const done = typeof options === 'function' ? options : callback
      setImmediate(() => done(null, '127.0.0.1', 4))
    }
    Object.defineProperty(original, util.promisify.custom, {
      value: async (hostname) => { customReached.push(hostname); return 'from-custom' },
    })
    dns.default.lookup = original
    ${BOUNDED}` });
  assert.equal(status, 0, stderr?.slice(0, 700));
  const outcome = Object.fromEntries(output.results.map((r) => [r.label, r.outcome]));
  assert.equal(outcome.refused, 'DENIED', 'a promisified call is judged like any other');
  assert.equal(outcome['custom-carried'], 'NO');
  assert.equal(outcome['custom-reached'], '[]', 'the custom form must never be reached');
  assert.equal(outcome.permitted, JSON.stringify('127.0.0.1'), 'a permitted call still completes');
  assert.equal(outcome['double-reached'], JSON.stringify(['localhost']));
  assert.deepEqual(output.denied.map((a) => [a.transport, a.target]), [['dns', 'example.com']]);
});

// ===========================================================================
// THE TRANSPORT ADAPTER BOUNDARY. Each entry point must judge the destination
// its builtin will actually use, and a permitted call must be the original
// call -- receiver, every argument, result and error. The socket wrapper read
// `net.connect`'s normalized `[options, callback]` array as flat options,
// judged an undefined port and refused the JWKS fetch `jose` makes through
// `fetch`. Every "original" below is a RECORDING DOUBLE installed BEFORE the
// observer, so the observer captures it as it would Node's own function and
// nothing is ever connected.
// ===========================================================================

const SOCKET_DOUBLE = `
    const socketCalls = []
    const socketScript = { throwSentinel: false, failAsync: false }
    const sentinel = Object.assign(new Error('HAW70_DOUBLE_SENTINEL'), { code: 'EHAW70SENTINEL' })
    net.Socket.prototype.connect = function connectDouble(...args) {
      socketCalls.push({ receiver: this, args })
      if (socketScript.throwSentinel) throw sentinel
      if (socketScript.failAsync) {
        process.nextTick(() => this.destroy(Object.assign(new Error('HAW70_DOUBLE_NO_CONNECT'),
          { code: 'EHAW70DOUBLE' })))
      }
      return this
    }
    const socketDouble = net.Socket.prototype.connect
    const marks = (array) => Object.getOwnPropertySymbols(array).filter((symbol) => array[symbol] === true).length`;

test('TRANSPORT: net.connect hands the socket a normalized array, judged and delegated exactly', () => {
  const { status, output, stderr } = run(`
    const cb = () => {}
    const returned = net.createConnection({ host: '127.0.0.1', port: 5432 }, cb)
    const first = socketCalls.at(-1)
    results.push({ label: 'normalized-reached', outcome: socketCalls.length === 1 ? 'REACHED' : String(socketCalls.length) })
    results.push({ label: 'normalized-receiver', outcome: first?.receiver === returned ? 'SAME' : 'DIFFERENT' })
    results.push({ label: 'normalized-array-untouched', outcome: first && first.args.length === 1
      && Array.isArray(first.args[0]) && marks(first.args[0]) === 1 && first.args[0][1] === cb
      && first.args[0][0].port === 5432 && first.args[0][0].host === '127.0.0.1' ? 'EXACT' : 'ALTERED' })
    const cb2 = () => {}
    net.connect(38080, cb2)
    results.push({ label: 'port-only-callback', outcome: socketCalls.at(-1)?.args[0]?.[1] === cb2 ? 'EXACT' : 'ALTERED' })
    const cb3 = () => {}
    const flat = new net.Socket()
    flat.connect(5432, '127.0.0.1', cb3)
    const third = socketCalls.at(-1)
    results.push({ label: 'flat-args', outcome: third?.receiver === flat && third.args.length === 3
      && third.args[0] === 5432 && third.args[1] === '127.0.0.1' && third.args[2] === cb3 ? 'EXACT' : 'ALTERED' })
    const options = { port: '38080', host: '::1' }
    new net.Socket().connect(options)
    results.push({ label: 'options-identity', outcome: socketCalls.at(-1)?.args[0] === options ? 'SAME' : 'COPIED' })
    net.createConnection({ host: '127.0.0.1', port: 5432,
      lookup: () => { throw new Error('Node never consults lookup for an IP literal') } })
    socketScript.throwSentinel = true
    let caught = null
    try { net.createConnection({ host: '127.0.0.1', port: 38080 }) } catch (error) { caught = error }
    socketScript.throwSentinel = false
    results.push({ label: 'original-error', outcome: caught === sentinel ? 'SAME_ERROR' : String(caught?.message) })
    results.push({ label: 'restore', outcome: String(denial.restore()) })
    results.push({ label: 'original-back', outcome: net.Socket.prototype.connect === socketDouble ? 'YES' : 'NO' })`,
  { before: SOCKET_DOUBLE });
  assert.equal(status, 0, stderr?.slice(0, 700));
  const outcome = Object.fromEntries(output.results.map((r) => [r.label, r.outcome]));
  assert.equal(outcome['normalized-reached'], 'REACHED', 'a permitted net.connect must reach the original');
  assert.equal(outcome['normalized-receiver'], 'SAME');
  assert.equal(outcome['normalized-array-untouched'], 'EXACT', 'Node\'s marked array passes through untouched');
  assert.equal(outcome['port-only-callback'], 'EXACT');
  assert.equal(outcome['flat-args'], 'EXACT');
  assert.equal(outcome['options-identity'], 'SAME');
  assert.equal(outcome['original-error'], 'SAME_ERROR', 'the original\'s own error reaches the caller');
  assert.equal(outcome.restore, 'true');
  assert.equal(outcome['original-back'], 'YES');
  assert.deepEqual(output.allowed.map((a) => [a.transport, a.target, a.reason]), [
    ['net', '127.0.0.1:5432', 'fixture-database'],
    ['net', 'localhost:38080', 'local-http'],
    ['net', '127.0.0.1:5432', 'fixture-database'],
    ['net', '::1:38080', 'local-http'],
    ['net', '127.0.0.1:5432', 'fixture-database'],
    ['net', '127.0.0.1:38080', 'local-http'],
  ], 'each judged as the destination Node will connect to, with Node\'s own default host');
  assert.deepEqual(output.denied, []);
});

test('TRANSPORT: a refused socket destination never reaches the original, in any call form', () => {
  const { status, output, stderr } = run(`
    results.push(await attempt('external', () => net.createConnection({ host: '93.184.216.34', port: 443 })))
    results.push(await attempt('pipe-string', () => net.createConnection('/tmp/haw70-denied.sock')))
    results.push(await attempt('path-wins', () => net.createConnection({ path: '/tmp/haw70-path.sock', host: '127.0.0.1', port: 5432 })))
    results.push(await attempt('wrong-port', () => net.connect(6543, '127.0.0.1')))
    results.push(await attempt('no-port', () => net.createConnection({ host: '127.0.0.1' })))
    results.push(await attempt('no-arguments', () => new net.Socket().connect()))
    results.push(await attempt('custom-lookup', () => net.createConnection({ host: 'localhost', port: 5432,
      lookup: (name, options, done) => done(null, '93.184.216.34', 4) })))
    // AN UNMARKED ARRAY IS OPTIONS TO NODE. Its own host and port are what Node
    // would connect to, whatever its first element says -- even with a symbol
    // that merely shares the real marker's description.
    const spoof = [{ host: '127.0.0.1', port: 5432 }]
    spoof.host = '93.184.216.34'
    spoof.port = 443
    spoof[Symbol('normalizedArgs')] = true
    results.push(await attempt('spoofed-array', () => new net.Socket().connect(spoof)))
    results.push({ label: 'reached', outcome: String(socketCalls.length) })`,
  { before: SOCKET_DOUBLE });
  assert.equal(status, 0, stderr?.slice(0, 700));
  const outcome = Object.fromEntries(output.results.map((r) => [r.label, r.outcome]));
  for (const label of ['external', 'pipe-string', 'path-wins', 'wrong-port', 'no-port', 'no-arguments',
    'custom-lookup', 'spoofed-array']) {
    assert.equal(outcome[label], 'DENIED', label);
  }
  assert.equal(outcome.reached, '0', 'a refused destination must never reach the original');
  assert.deepEqual(output.denied.map((a) => [a.transport, a.target, a.reason]), [
    ['net', '93.184.216.34:443', 'not-loopback'],
    ['unix', '/tmp/haw70-denied.sock', 'unix-socket'],
    ['unix', '/tmp/haw70-path.sock', 'unix-socket'],
    ['net', '127.0.0.1:6543', 'loopback-wrong-port'],
    ['net', '127.0.0.1:', 'no-port'],
    ['net', 'localhost:', 'no-port'],
    ['net', 'localhost:5432', 'custom-lookup'],
    ['net', '93.184.216.34:443', 'not-loopback'],
  ]);
  assert.deepEqual(output.allowed, []);
});

test('TRANSPORT: the JWKS chain -- jose, fetch, undici, net.connect -- reaches the socket with its real port', () => {
  // The released verifier's own path: jose's createRemoteJWKSet fetches the
  // key set through the global fetch, undici's connector calls net.connect, and
  // Node passes socket.connect its normalized array. The socket double fails
  // the connect itself, so the request ends without any connection, and its
  // error must surface through undici and jose unchanged.
  const { status, output, stderr } = run(`
    socketScript.failAsync = true
    const { createRemoteJWKSet, jwtVerify } = await import('jose')
    const jwks = createRemoteJWKSet(new URL('http://127.0.0.1:38081/auth/v1/.well-known/jwks.json'))
    const segment = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
    const token = segment({ alg: 'RS256', kid: 'haw70-witness' }) + '.' + segment({ sub: 'x' }) + '.c2ln'
    const verified = await bounded(jwtVerify(token, jwks).then(() => ({ ok: true }), (error) => ({ error })), 'jose')
    const chain = []
    for (let error = verified.error; error && chain.length < 6; error = error.cause) chain.push(error.code ?? error.name)
    results.push({ label: 'jose', outcome: verified.never ? 'NEVER_SETTLED' : verified.ok ? 'VERIFIED' : 'REJECTED' })
    results.push({ label: 'error-chain', outcome: JSON.stringify(chain) })
    const reached = socketCalls.find((call) => Array.isArray(call.args[0]))
    results.push({ label: 'socket', outcome: reached === undefined ? 'NOT_REACHED'
      : JSON.stringify([reached.args[0][0].host, reached.args[0][0].port, marks(reached.args[0])]) })`,
  { before: `${SOCKET_DOUBLE}\n${BOUNDED}`, localHttpPorts: [38080, 38081] });
  assert.equal(status, 0, stderr?.slice(0, 700));
  const outcome = Object.fromEntries(output.results.map((r) => [r.label, r.outcome]));
  // Undici hands net.connect the URL's own `port` STRING; Node accepts it, so
  // the observer must judge it as the port Node will use, not refuse it.
  assert.equal(outcome.socket, JSON.stringify(['127.0.0.1', '38081', 1]),
    'undici must reach the original socket with the JWKS port, through Node\'s marked array');
  assert.equal(outcome.jose, 'REJECTED');
  assert.ok(JSON.parse(outcome['error-chain']).includes('EHAW70DOUBLE'),
    `the original's own error must reach jose: ${outcome['error-chain']}`);
  assert.deepEqual(output.denied, [], 'nothing on the JWKS path may be refused');
  assert.deepEqual(output.allowed.map((a) => [a.transport, a.target, a.reason]), [
    ['http', '127.0.0.1:38081', 'local-http'],
    ['net', '127.0.0.1:38081', 'local-http'],
  ]);
});

const HTTP_DOUBLES = `
    const http = await import('node:http')
    const https = await import('node:https')
    const httpCalls = []
    const httpResult = { request: 'haw70-request' }
    for (const [name, module] of [['http', http.default], ['https', https.default]]) {
      for (const method of ['request', 'get']) {
        module[method] = function httpDouble(...args) {
          httpCalls.push({ name: name + '.' + method, receiver: this, args })
          return httpResult
        }
      }
    }
    const httpDoubles = { request: http.default.request, get: http.default.get }`;

test('TRANSPORT: http judges the destination ClientRequest will use, not the first argument', () => {
  const { status, output, stderr } = run(`
    results.push(await attempt('url-then-override', () =>
      http.default.request('http://127.0.0.1:38080/x', { hostname: 'example.com', port: 80 })))
    results.push(await attempt('url-shaped-then-override', () => http.default.request(
      { href: 'http://127.0.0.1:38080/', protocol: 'http:', hostname: '127.0.0.1', port: '38080' },
      { hostname: 'example.com', port: 80 })))
    results.push(await attempt('socket-path', () =>
      http.default.request({ socketPath: '/var/run/docker.sock', hostname: '127.0.0.1', port: 38080 })))
    results.push(await attempt('default-port', () => http.default.request({ hostname: '127.0.0.1' })))
    results.push(await attempt('https', () => https.default.request('https://127.0.0.1:38080/')))
    const before = httpCalls.length
    const onResponse = () => {}
    const got = http.default.get('http://127.0.0.1:38080/health', onResponse)
    const call = httpCalls.at(-1)
    results.push({ label: 'get-exact', outcome: got === httpResult && call.name === 'http.get'
      && call.receiver === http.default && call.args.length === 2
      && call.args[0] === 'http://127.0.0.1:38080/health' && call.args[1] === onResponse ? 'EXACT' : 'ALTERED' })
    const options = { hostname: '127.0.0.1', host: 'example.com', port: 38080 }
    http.default.request(options)
    results.push({ label: 'hostname-wins', outcome: httpCalls.at(-1).args[0] === options ? 'SAME' : 'COPIED' })
    http.default.request({ port: 38080 })
    results.push({ label: 'permitted-reached', outcome: String(httpCalls.length - before) })
    results.push({ label: 'refused-reached', outcome: String(before) })
    results.push({ label: 'restore', outcome: String(denial.restore()) })
    results.push({ label: 'originals-back', outcome: http.default.request === httpDoubles.request
      && http.default.get === httpDoubles.get ? 'YES' : 'NO' })`,
  { before: HTTP_DOUBLES });
  assert.equal(status, 0, stderr?.slice(0, 700));
  const outcome = Object.fromEntries(output.results.map((r) => [r.label, r.outcome]));
  for (const label of ['url-then-override', 'url-shaped-then-override', 'socket-path', 'default-port', 'https']) {
    assert.equal(outcome[label], 'DENIED', label);
  }
  assert.equal(outcome['refused-reached'], '0', 'a refused request must never reach the original');
  assert.equal(outcome['get-exact'], 'EXACT');
  assert.equal(outcome['hostname-wins'], 'SAME');
  assert.equal(outcome['permitted-reached'], '3');
  assert.equal(outcome['originals-back'], 'YES');
  assert.deepEqual(output.denied.map((a) => [a.transport, a.target, a.reason]), [
    ['http', 'example.com:80', 'not-loopback'],
    ['http', 'example.com:80', 'not-loopback'],
    ['unix', '/var/run/docker.sock', 'unix-socket'],
    ['http', '127.0.0.1:80', 'loopback-wrong-port'],
    ['tls', '127.0.0.1:38080', 'tls-not-permitted'],
  ]);
  assert.deepEqual(output.allowed.map((a) => [a.transport, a.target]), [
    ['http', '127.0.0.1:38080'], ['http', '127.0.0.1:38080'], ['http', 'localhost:38080']]);
});

test('TRANSPORT: fetch judges what undici will request, and delegates every argument', () => {
  const { status, output, stderr } = run(`
    const spoof = { url: 'http://127.0.0.1:38080/', toString: () => 'http://example.com/' }
    results.push(await attempt('to-string-wins', () => fetch(spoof)))
    results.push(await attempt('unparsable', () => fetch('not a url')))
    const request = new Request('http://127.0.0.1:38081/auth/v1/.well-known/jwks.json')
    const one = await fetch(request)
    const init = { headers: { accept: 'application/json' } }
    const two = await fetch('http://localhost:38080/api/tenants', init)
    await fetch(new URL('http://[::1]:38080/'))
    const calls = fetchCalls()
    results.push({ label: 'request-exact', outcome: one === fetchResult && calls[0].args.length === 1
      && calls[0].args[0] === request ? 'EXACT' : 'ALTERED' })
    results.push({ label: 'init-exact', outcome: two === fetchResult && calls[1].args.length === 2
      && calls[1].args[1] === init ? 'EXACT' : 'ALTERED' })
    results.push({ label: 'reached', outcome: String(calls.length) })
    results.push({ label: 'restore', outcome: String(denial.restore()) })
    results.push({ label: 'original-back', outcome: globalThis.fetch === fetchDouble ? 'YES' : 'NO' })`,
  { before: `
    const recorded = []
    const fetchResult = { haw70: 'response' }
    globalThis.fetch = async function fetchDouble(...args) {
      recorded.push({ receiver: this, args })
      return fetchResult
    }
    const fetchDouble = globalThis.fetch
    const fetchCalls = () => recorded`, localHttpPorts: [38080, 38081] });
  assert.equal(status, 0, stderr?.slice(0, 700));
  const outcome = Object.fromEntries(output.results.map((r) => [r.label, r.outcome]));
  assert.equal(outcome['to-string-wins'], 'DENIED', 'undici requests String(resource), not resource.url');
  assert.equal(outcome.unparsable, 'DENIED');
  assert.equal(outcome.reached, '3', 'only the three permitted calls reach the original');
  assert.equal(outcome['request-exact'], 'EXACT');
  assert.equal(outcome['init-exact'], 'EXACT');
  assert.equal(outcome['original-back'], 'YES');
  assert.deepEqual(output.denied.map((a) => [a.transport, a.target, a.reason]), [
    ['http', 'example.com:80', 'not-loopback'],
    // Undici would reject an unparsable resource itself; the observer refuses
    // it first, on the raw string, and never delegates it.
    ['http', 'not a url:NaN', 'not-loopback'],
  ]);
  assert.deepEqual(output.allowed.map((a) => [a.transport, a.target]), [
    ['http', '127.0.0.1:38081'], ['http', 'localhost:38080'], ['http', '[::1]:38080']]);
});

test('TRANSPORT: without Node\'s own normalizer and marker, install refuses and wraps nothing', () => {
  // Judging socket.connect depends on `net._normalizeArgs` and its marker
  // symbol. On a Node that lacks them the observer must refuse to start, not
  // fall back to reading arguments itself, and must leave every entry point as
  // it found it.
  const source = `
    const net = await import('node:net')
    const http = await import('node:http')
    net.default._normalizeArgs = undefined
    const before = { fetch: globalThis.fetch, connect: net.default.Socket.prototype.connect,
      request: http.default.request }
    const { installHaw70NetworkDenial, haw70NetworkDenialState } = await import(${JSON.stringify(denialModule)})
    let outcome
    try {
      installHaw70NetworkDenial({ connection: ${JSON.stringify(CONNECTION)}, localHttpPorts: [38080] })
      outcome = 'INSTALLED'
    } catch (error) { outcome = error.message }
    process.stdout.write(JSON.stringify({ outcome, installed: haw70NetworkDenialState().installed,
      untouched: globalThis.fetch === before.fetch && net.default.Socket.prototype.connect === before.connect
        && http.default.request === before.request }))`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', source],
    { encoding: 'utf8', timeout: 60_000, env: { PATH: process.env.PATH, TZ: 'UTC' } });
  assert.equal(child.status, 0, child.stderr?.slice(0, 700));
  assert.deepEqual(JSON.parse(child.stdout), {
    outcome: 'net._normalizeArgs and its marker are required to judge socket.connect faithfully',
    installed: false, untouched: true });
});
