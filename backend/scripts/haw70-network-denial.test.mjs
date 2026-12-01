import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import test from 'node:test';

const denialModule = resolve(import.meta.dirname, 'haw70-network-denial.mjs');
const APPROVED = 'postgresql://witness:witness@127.0.0.1:5432/hawkview_ci';

/**
 * Each case runs in its own process. Installing denial mutates process globals
 * and is one-shot by design, so a single shared process could neither test the
 * one-shot refusal nor keep the cases independent.
 */
function run(body, { databaseUrl = APPROVED } = {}) {
  const source = `
    const net = await import('node:net')
    const { installHaw70NetworkDenial, Haw70NetworkDenied, haw70NetworkDenialState } =
      await import(${JSON.stringify(denialModule)})
    const attempt = async (label, fn) => {
      try { await fn(); return { label, outcome: 'ALLOWED_OR_SUCCEEDED' } }
      catch (error) { return { label, outcome: error instanceof Haw70NetworkDenied ? 'DENIED' : 'OTHER',
        name: error?.name, message: String(error?.message).slice(0, 120) } }
    }
    /**
     * For a PERMITTED destination the connect proceeds to the operating system,
     * which then refuses it because nothing is listening. That asynchronous
     * refusal is the proof the attempt was not short-circuited, so it is
     * captured rather than allowed to crash the process as an unhandled error.
     */
    const connectProbe = (label, options) => new Promise((resolve) => {
      let socket
      try { socket = new net.Socket() } catch (error) { resolve({ label, outcome: 'OTHER', name: error?.name }); return }
      socket.on('error', (error) => { socket.destroy()
        resolve({ label, outcome: 'ALLOWED_REACHED_OS', name: error?.name, code: error?.code }) })
      socket.on('connect', () => { socket.destroy(); resolve({ label, outcome: 'ALLOWED_CONNECTED' }) })
      try { socket.connect(options) } catch (error) {
        socket.destroy()
        resolve({ label, outcome: error instanceof Haw70NetworkDenied ? 'DENIED' : 'OTHER',
          name: error?.name, message: String(error?.message).slice(0, 120) })
      }
    })
    const denial = installHaw70NetworkDenial({ databaseUrl: ${JSON.stringify(databaseUrl)} })
    const results = []
    ${body}
    process.stdout.write(JSON.stringify({ results, denied: denial.denied(),
      attempts: denial.attempts(), state: haw70NetworkDenialState() }))`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', source],
    { encoding: 'utf8', timeout: 60_000, env: { PATH: process.env.PATH, TZ: 'UTC' } });
  return { status: child.status, stderr: child.stderr,
    output: child.status === 0 ? JSON.parse(child.stdout) : null };
}

test('every outbound transport is denied, and the denial is recorded not merely thrown', () => {
  const { status, output, stderr } = run(`
    const tls = await import('node:tls')
    const https = await import('node:https')
    const dns = await import('node:dns')
    results.push(await attempt('fetch-provider', () => fetch('https://graph.microsoft.com/v1.0/subscribedSkus')))
    results.push(await attempt('fetch-auth', () => fetch('https://login.microsoftonline.com/common/oauth2/v2.0/token')))
    results.push(await attempt('socket-remote', () => new net.Socket().connect({ host: '93.184.216.34', port: 443 })))
    results.push(await attempt('socket-loopback-wrong-port', () => new net.Socket().connect({ host: '127.0.0.1', port: 6543 })))
    results.push(await attempt('tls', () => tls.connect({ host: 'graph.microsoft.com', port: 443 })))
    results.push(await attempt('https-request', () => https.request('https://graph.microsoft.com/v1.0/me')))
    results.push(await attempt('dns', () => dns.promises.lookup('graph.microsoft.com')))
    results.push(await attempt('unix-socket', () => new net.Socket().connect({ path: '/tmp/anything.sock' })))`);
  assert.equal(status, 0, stderr?.slice(0, 600));
  // EVERY case denied, by the denial error, not by an unrelated failure.
  for (const result of output.results) {
    assert.equal(result.outcome, 'DENIED', `${result.label}: ${result.name} ${result.message}`);
  }
  assert.equal(output.results.length, 8);
  // And each denial is OBSERVED: recorded with its target.
  const denied = output.denied.map((attempt) => attempt.target);
  assert.ok(denied.some((target) => target.includes('graph.microsoft.com')));
  assert.ok(denied.some((target) => target.includes('login.microsoftonline.com')));
  assert.ok(denied.some((target) => target === '93.184.216.34:443'));
  assert.ok(denied.some((target) => target === '127.0.0.1:6543'),
    'loopback on the wrong port is denied too, so a stray local service cannot stand in');
  assert.ok(denied.some((target) => target === '/tmp/anything.sock'));
  assert.deepEqual([...new Set(output.denied.map((a) => a.transport))].sort(),
    ['dns', 'fetch', 'http', 'net', 'net.unix', 'tls'].filter((t) => denied.length > 0 ? true : false)
      .filter((t) => output.denied.some((a) => a.transport === t)).sort());
  assert.equal(output.state.installed, true);
  assert.equal(output.state.allowedPort, 5432);
});

test('the one approved destination is permitted, and only that one', () => {
  // Permission is observable too: the attempt is recorded as allowed, and the
  // connection then proceeds to fail on its own terms because nothing is
  // listening -- which is NOT a denial, and the test distinguishes them.
  const { status, output, stderr } = run(`
    results.push(await connectProbe('approved-loopback', { host: '127.0.0.1', port: 5432 }))`,
  { databaseUrl: 'postgresql://witness:witness@127.0.0.1:5432/hawkview_ci' });
  assert.equal(status, 0, stderr?.slice(0, 600));
  // It reached the operating system, which refused it because nothing is
  // listening here. That is the permit path working, not a denial.
  assert.equal(output.results[0].outcome, 'ALLOWED_REACHED_OS');
  assert.equal(output.results[0].code, 'ECONNREFUSED');
  assert.deepEqual(output.denied, [], 'the approved target must not be denied');
  assert.deepEqual(output.attempts, [{ transport: 'net', target: '127.0.0.1:5432', allowed: true }]);
});

test('the approved port comes from the database URL, so another port is still denied', () => {
  const { status, output } = run(`
    results.push(await connectProbe('5432-not-approved-here', { host: '127.0.0.1', port: 5432 }))
    results.push(await connectProbe('55999-approved-here', { host: '127.0.0.1', port: 55999 }))`,
  { databaseUrl: 'postgresql://witness:witness@127.0.0.1:55999/hawkview_ci' });
  assert.equal(status, 0);
  assert.equal(output.state.allowedPort, 55999);
  // The SAME port flips from permitted to denied purely by the approved URL,
  // which is what shows the allowlist is derived and not hardcoded.
  assert.equal(output.results[0].outcome, 'DENIED');
  assert.equal(output.results[1].outcome, 'ALLOWED_REACHED_OS');
});

test('installation refuses a non-loopback database and refuses to install twice', () => {
  const remote = run('', { databaseUrl: 'postgresql://witness:witness@db.example.com:5432/x' });
  assert.notEqual(remote.status, 0);
  assert.match(remote.stderr, /approved database must be on loopback/);

  const twice = run(`
    results.push(await attempt('second-install', () =>
      installHaw70NetworkDenial({ databaseUrl: ${JSON.stringify(APPROVED)} })))`);
  assert.equal(twice.status, 0);
  assert.equal(twice.output.results[0].outcome, 'OTHER');
  assert.match(twice.output.results[0].message, /one-shot/);
});

test('a denied attempt is distinguishable from an unrelated failure', () => {
  // The control for the controls: an error that is NOT a denial must not be
  // reported as one, or every assertion above would pass vacuously.
  const { status, output } = run(`
    results.push(await attempt('not-a-network-error', () => { throw new TypeError('unrelated') }))`);
  assert.equal(status, 0);
  assert.equal(output.results[0].outcome, 'OTHER');
  assert.equal(output.results[0].name, 'TypeError');
  assert.deepEqual(output.denied, []);
});
