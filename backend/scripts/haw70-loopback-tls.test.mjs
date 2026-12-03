// Nonconnecting controls for the loopback TLS endpoint. No socket is opened
// and nothing listens: the certificate is checked offline with
// X509Certificate, and the forwarder runs against injected server and
// connection doubles. Whether undici in the confined child actually trusts the
// certificate through NODE_EXTRA_CA_CERTS is measured only in the registered
// witness, with an untrusting negative control beside it.

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Duplex } from 'node:stream';

/** A socket double that records writes and never echoes them back. */
function socketDouble() {
  const socket = new Duplex({ read() {}, write(chunk, _encoding, callback) { socket.written.push(chunk); callback(); } });
  socket.written = [];
  const destroy = socket.destroy.bind(socket);
  socket.destroy = function () { this.destroyedByForwarder = true; return destroy(); };
  return socket;
}
import test from 'node:test';
import {
  createHaw70LoopbackCertificate, haw70LoopbackCertificateMismatches, haw70WitnessTlsTopology, HAW70_TLS_LIFETIME_MS,
  startHaw70TlsForwarder,
} from './haw70-loopback-tls.mjs';

/** The workflow's declared values, as the confined invocation passes them. */
const ENV = Object.freeze({ HAW70_WITNESS_API_PORT: '38080', HAW70_WITNESS_JWKS_PORT: '38081',
  HAW70_WITNESS_CANDIDATE_API_PORT: '38082', HAW70_WITNESS_TLS_PORT: '38083' });

test('the minted certificate is self-signed, names only 127.0.0.1 and lives at most an hour', () => {
  const now = new Date('2026-12-03T12:00:00Z');
  const certificate = createHaw70LoopbackCertificate({ now });
  assert.deepEqual(haw70LoopbackCertificateMismatches(certificate, { now }), []);
  assert.match(certificate.certPem, /^-----BEGIN CERTIFICATE-----\n/);
  assert.match(certificate.keyPem, /^-----BEGIN PRIVATE KEY-----\n/);
  assert.equal(Date.parse(certificate.validTo) - now.getTime(), HAW70_TLS_LIFETIME_MS);
  // Two mints never share a key or a fingerprint.
  const other = createHaw70LoopbackCertificate({ now });
  assert.notEqual(other.fingerprint256, certificate.fingerprint256);
  assert.notEqual(other.keyPem, certificate.keyPem);
});

test('the offline check fails on a foreign key, an expired clock and an over-long lifetime request', () => {
  const now = new Date('2026-12-03T12:00:00Z');
  const certificate = createHaw70LoopbackCertificate({ now });
  const other = createHaw70LoopbackCertificate({ now });
  assert.deepEqual(haw70LoopbackCertificateMismatches({ certPem: certificate.certPem, keyPem: other.keyPem }, { now }),
    ['the key does not match']);
  assert.deepEqual(haw70LoopbackCertificateMismatches(certificate, { now: new Date(now.getTime() + 2 * HAW70_TLS_LIFETIME_MS) }),
    ['the clock is outside the validity window']);
  assert.deepEqual(haw70LoopbackCertificateMismatches({ certPem: 'not a certificate', keyPem: certificate.keyPem }),
    ['the certificate does not parse']);
  assert.throws(() => createHaw70LoopbackCertificate({ now, lifetimeMs: HAW70_TLS_LIFETIME_MS + 1 }), /at most one hour/);
});

test('a certificate for another loopback address is minted only on request, and checks out only for that address', () => {
  const now = new Date('2026-12-03T12:00:00Z');
  const other = createHaw70LoopbackCertificate({ now, address: '127.0.0.2' });
  assert.equal(other.address, '127.0.0.2');
  assert.deepEqual(haw70LoopbackCertificateMismatches(other, { now, address: '127.0.0.2' }), []);
  assert.deepEqual(haw70LoopbackCertificateMismatches(other, { now }),
    ['the certificate does not name 127.0.0.1', 'unexpected names: IP Address:127.0.0.2']);
  for (const address of ['10.0.0.1', '127.0.0.256', 'localhost', '::1']) {
    assert.throws(() => createHaw70LoopbackCertificate({ now, address }), /one loopback address/, address);
  }
});

test('the topology is exactly the four declared, distinct, unprivileged ports', () => {
  assert.deepEqual({ ...haw70WitnessTlsTopology(ENV) }, { tls: 38083, released: 38080, candidate: 38082, jwks: 38081 });
  for (const [label, change] of [
    ['missing', { HAW70_WITNESS_TLS_PORT: undefined }],
    ['privileged', { HAW70_WITNESS_TLS_PORT: '443' }],
    ['not a number', { HAW70_WITNESS_CANDIDATE_API_PORT: '38082abc' }],
    ['out of range', { HAW70_WITNESS_API_PORT: '70000' }],
    ['shared with an API', { HAW70_WITNESS_TLS_PORT: '38080' }],
    ['candidate on the released port', { HAW70_WITNESS_CANDIDATE_API_PORT: '38080' }],
  ]) {
    assert.throws(() => haw70WitnessTlsTopology({ ...ENV, ...change }), /port/, label);
  }
});

function doubles() {
  const servers = [];
  const targets = [];
  const createServer = (options, onConnection) => {
    const server = new EventEmitter();
    Object.assign(server, {
      options,
      contexts: [],
      onConnection,
      listening: null,
      listen(port, host, callback) { server.listening = { port, host }; callback(); },
      setSecureContext(context) { server.contexts.push(context); },
      close(callback) { server.closed = true; callback(); },
    });
    servers.push(server);
    return server;
  };
  const connect = (where) => {
    const target = socketDouble();
    target.where = where;
    targets.push(target);
    return target;
  };
  return { servers, targets, createServer, connect };
}

test('the forwarder listens only on the declared TLS port and relays only to the role selected at accept time', async () => {
  const { servers, targets, createServer, connect } = doubles();
  const certificate = createHaw70LoopbackCertificate();
  const forwarder = await startHaw70TlsForwarder({ env: ENV, certificate, connect, createServer });
  const server = servers[0];
  assert.deepEqual(server.listening, { port: 38083, host: '127.0.0.1' });
  assert.equal(server.options.cert, certificate.certPem);
  assert.equal(server.options.minVersion, 'TLSv1.2');
  assert.deepEqual({ ...forwarder.upstreams }, { released: 38080, candidate: 38082 });
  // NO CALLER-SUPPLIED DESTINATION: not a number, not the JWKS or TLS port,
  // not an inherited property name.
  for (const bad of [38080, 38082, 9, 'jwks', 'tls', 'toString', undefined]) {
    assert.throws(() => forwarder.select(bad), /not a declared API role/, String(bad));
  }

  // No upstream selected: the connection is refused and recorded.
  const early = socketDouble();
  server.onConnection(early);
  assert.equal(early.destroyedByForwarder, true);
  assert.equal(targets.length, 0);

  assert.equal(forwarder.select('candidate'), 38082);
  // A REFUSED REQUESTER completes the handshake from this side (a Node client
  // checks trust and name afterwards) and closes without writing: no upstream
  // is opened for it, and its record says so.
  const refusedClient = socketDouble();
  server.onConnection(refusedClient);
  refusedClient.destroy();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(targets.length, 0, 'a client that never wrote opened no upstream');
  const client = socketDouble();
  server.onConnection(client);
  // A later selection does not redirect the open connection.
  assert.equal(forwarder.select('released'), 38080);
  assert.equal(targets.length, 0, 'nothing is opened upstream before the first application byte');
  client.push(Buffer.from('POST /'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(targets[0].where, { host: '127.0.0.1', port: 38082 },
    'the upstream is the role selected at accept, opened on the first byte');
  targets[0].push(Buffer.from('HTTP/1.1 201'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(Buffer.concat(targets[0].written).toString(), 'POST /', 'client bytes reach the upstream');
  assert.equal(Buffer.concat(client.written).toString(), 'HTTP/1.1 201', 'upstream bytes reach the client');
  targets[0].destroy();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(client.destroyedByForwarder, true, 'an upstream close closes the client');
  const records = forwarder.connections();
  assert.equal(records.length, 3);
  assert.equal(records[0].error, 'no upstream selected');
  assert.deepEqual([records[1].upstreamOpenedAt, records[1].fromClient, records[1].toClient], [null, 0, 0],
    'the refused client: accepted, never relayed, no upstream');
  assert.ok(records[1].closedAt !== null);
  assert.equal(records[2].role, 'candidate');
  assert.equal(records[2].upstream, 38082);
  assert.equal(records[2].served, certificate.fingerprint256);
  assert.equal(typeof records[2].upstreamOpenedAt, 'number');
  assert.equal(records[2].fromClient, 6);
  assert.equal(records[2].toClient, 12);
  assert.ok(records[2].closedAt !== null);
  server.emit('tlsClientError', Object.assign(new Error('x'), { code: 'ECONNRESET' }));
  assert.deepEqual(forwarder.handshakeFailures(), [{ code: 'ECONNRESET', served: certificate.fingerprint256 }]);

  // THE HOSTNAME CONTROL'S CERTIFICATE is presented only to new handshakes,
  // only if it checks out for its own address, and failures name it.
  const wrongName = createHaw70LoopbackCertificate({ address: '127.0.0.2' });
  assert.equal(forwarder.present(wrongName), wrongName.fingerprint256);
  assert.equal(server.contexts.at(-1).cert, wrongName.certPem);
  server.emit('tlsClientError', Object.assign(new Error('y'), { code: 'ERR_SSL_TLSV1_ALERT_BAD_CERTIFICATE' }));
  assert.equal(forwarder.handshakeFailures()[1].served, wrongName.fingerprint256);
  assert.throws(() => forwarder.present({ ...wrongName, keyPem: certificate.keyPem }), /refused/);
  assert.equal(forwarder.present(certificate), certificate.fingerprint256);
  await forwarder.close();
  assert.equal(server.closed, true);
});

test('the forwarder refuses an undeclared topology or a bad certificate before listening', async () => {
  const { servers, createServer, connect } = doubles();
  const certificate = createHaw70LoopbackCertificate();
  await assert.rejects(startHaw70TlsForwarder({ env: { ...ENV, HAW70_WITNESS_TLS_PORT: '38082' }, certificate,
    connect, createServer }), /distinct/);
  await assert.rejects(startHaw70TlsForwarder({ env: {}, certificate, connect, createServer }), /declare/);
  const expired = createHaw70LoopbackCertificate({ now: new Date('2026-01-01T00:00:00Z') });
  await assert.rejects(startHaw70TlsForwarder({ env: ENV, certificate: expired, connect, createServer }),
    /validity window/);
  await assert.rejects(startHaw70TlsForwarder({ env: ENV, certificate: createHaw70LoopbackCertificate({ address: '127.0.0.2' }),
    connect, createServer }), /does not name 127\.0\.0\.1/);
  assert.equal(servers.length, 0);
});
