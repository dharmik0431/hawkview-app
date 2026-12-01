import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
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
  for (const host of ['graph.microsoft.com', 'login.microsoftonline.com', '169.254.169.254']) {
    assert.equal(decide('http', host, 80).allowed, false, host);
    assert.equal(decide('tls', host, 443).allowed, false, host);
  }
});

/** Each case in its own process: installation mutates globals and is one-shot. */
function run(body, { connection = CONNECTION, localHttpPorts = [38080], captureOriginals = false } = {}) {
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
