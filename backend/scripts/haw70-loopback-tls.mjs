/**
 * AN ISOLATED, TRUSTED LOOPBACK TLS ENDPOINT FOR THE REAL CRON REQUESTER.
 *
 * The production requester (`scheduled-sync-trigger.mjs`) refuses any target
 * that is not `https:`, and the witness APIs listen on loopback HTTP. Nothing
 * here weakens that: no `NODE_TLS_REJECT_UNAUTHORIZED`, no fetch substitute,
 * no preload. The requester runs unmodified and performs its own full
 * certificate validation against ONE self-signed certificate that the witness
 * mints per run and hands to that one child as `NODE_EXTRA_CA_CERTS`. The
 * certificate names only `IP:127.0.0.1`, lives one hour, and its private key
 * never leaves the witness process.
 *
 * The forwarder terminates TLS on the DECLARED TLS port and relays the bytes
 * to one of exactly TWO declared loopback API ports -- the released and the
 * candidate process -- chosen per pass BY ROLE NAME. It reads all of those
 * ports itself from the same four names the workflow's egress step accepts for
 * the witness uid, so a caller cannot widen the destinations by passing a
 * number. Every relayed connection is recorded with the role and port it
 * reached and the certificate it was served.
 *
 * Pure DER, built here from node:crypto, because the backend has no X.509
 * library and the confined job must not depend on an external tool.
 */

import { createHash, createPrivateKey, generateKeyPairSync, randomBytes, sign, X509Certificate } from 'node:crypto';
import { connect as netConnect } from 'node:net';
import { createServer as createTlsServer } from 'node:tls';

const tlv = (tag, ...parts) => {
  const body = Buffer.concat(parts);
  const length = body.length;
  let header;
  if (length < 0x80) header = Buffer.from([tag, length]);
  else {
    const bytes = [];
    for (let rest = length; rest > 0; rest = Math.floor(rest / 256)) bytes.unshift(rest % 256);
    header = Buffer.from([tag, 0x80 | bytes.length, ...bytes]);
  }
  return Buffer.concat([header, body]);
};
const sequence = (...parts) => tlv(0x30, ...parts);
const set = (...parts) => tlv(0x31, ...parts);
const octets = (bytes) => tlv(0x04, bytes);
const bits = (bytes) => tlv(0x03, Buffer.from([0]), bytes);
const oid = (dotted) => {
  const [first, second, ...rest] = dotted.split('.').map(Number);
  const out = [40 * first + second];
  for (const value of rest) {
    const chunk = [value & 0x7f];
    for (let v = Math.floor(value / 128); v > 0; v = Math.floor(v / 128)) chunk.unshift(0x80 | (v & 0x7f));
    out.push(...chunk);
  }
  return tlv(0x06, Buffer.from(out));
};
const integer = (bytes) => {
  let value = Buffer.from(bytes);
  while (value.length > 1 && value[0] === 0 && value[1] < 0x80) value = value.subarray(1);
  if (value[0] >= 0x80) value = Buffer.concat([Buffer.from([0]), value]);
  return tlv(0x02, value);
};
const utcTime = (date) => {
  const iso = date.toISOString();
  const text = `${iso.slice(2, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}Z`;
  return tlv(0x17, Buffer.from(text, 'ascii'));
};
const commonName = (text) => sequence(set(sequence(oid('2.5.4.3'), tlv(0x0c, Buffer.from(text, 'utf8')))));
const ECDSA_SHA256 = sequence(oid('1.2.840.10045.4.3.2'));

/** The one host the endpoint answers for. */
export const HAW70_TLS_HOST = '127.0.0.1';
/**
 * THE FOUR DECLARED WITNESS PORTS, by the names the workflow declares and
 * accepts for the witness uid. The TLS listener and the two API upstreams are
 * read from here and nowhere else.
 */
export const HAW70_WITNESS_PORT_NAMES = Object.freeze({
  tls: 'HAW70_WITNESS_TLS_PORT',
  released: 'HAW70_WITNESS_API_PORT',
  candidate: 'HAW70_WITNESS_CANDIDATE_API_PORT',
  jwks: 'HAW70_WITNESS_JWKS_PORT',
});

/** The declared topology, refused unless all four are distinct unprivileged ports. */
export function haw70WitnessTlsTopology(env = process.env) {
  const topology = {};
  for (const [role, name] of Object.entries(HAW70_WITNESS_PORT_NAMES)) {
    const text = env?.[name];
    if (typeof text !== 'string' || !/^[1-9][0-9]{3,4}$/.test(text) || Number(text) < 1024 || Number(text) > 65535) {
      throw new Error(`${name} must declare an unprivileged port`);
    }
    topology[role] = Number(text);
  }
  if (new Set(Object.values(topology)).size !== 4) throw new Error('the four witness ports must be distinct');
  return Object.freeze(topology);
}

const loopbackOctets = (address) => {
  const match = /^127\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$/.exec(address ?? '');
  const octets = match ? [127, ...match.slice(1).map(Number)] : null;
  if (!octets || octets.some((value) => value > 255)) throw new Error('the certificate names one loopback address');
  return octets;
};
/** The certificate's whole life; a witness run is minutes long. */
export const HAW70_TLS_LIFETIME_MS = 60 * 60 * 1000;

/**
 * Mint one self-signed P-256 certificate for `IP:127.0.0.1`.
 *
 * Self-signed and marked as a CA so that the ONE certificate is both the
 * trust anchor the child is given and the certificate the endpoint presents.
 * No other name is present, so a request to any other host fails validation.
 *
 * `address` exists ONLY for the hostname negative control: a certificate the
 * child trusts but that names a different loopback address, so the control
 * shows the requester checks the NAME and not only the anchor. It must be a
 * 127/8 literal; the endpoint itself always presents the 127.0.0.1 one.
 */
export function createHaw70LoopbackCertificate({ now = new Date(), lifetimeMs = HAW70_TLS_LIFETIME_MS,
  address = HAW70_TLS_HOST } = {}) {
  const addressOctets = loopbackOctets(address);
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw new TypeError('now must be a valid Date');
  if (!Number.isInteger(lifetimeMs) || lifetimeMs <= 0 || lifetimeMs > HAW70_TLS_LIFETIME_MS) {
    throw new RangeError('the loopback certificate lives at most one hour');
  }
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  // The subject public key BIT STRING's contents, for the key identifier.
  const keyBits = spki.subarray(spki.length - 65);
  const keyId = createHash('sha1').update(keyBits).digest();
  const name = commonName('haw70-witness-loopback');
  // Back-dated one minute so a clock read a moment later is still inside.
  const notBefore = new Date(now.getTime() - 60_000);
  const notAfter = new Date(now.getTime() + lifetimeMs);
  const serial = randomBytes(16);
  serial[0] &= 0x7f;
  const extensions = tlv(0xa3, sequence(
    // basicConstraints, critical, cA TRUE
    sequence(oid('2.5.29.19'), tlv(0x01, Buffer.from([0xff])), octets(sequence(tlv(0x01, Buffer.from([0xff]))))),
    // subjectKeyIdentifier
    sequence(oid('2.5.29.14'), octets(octets(keyId))),
    // authorityKeyIdentifier [0] keyIdentifier
    sequence(oid('2.5.29.35'), octets(sequence(tlv(0x80, keyId)))),
    // subjectAltName: the one iPAddress and nothing else
    sequence(oid('2.5.29.17'), octets(sequence(tlv(0x87, Buffer.from(addressOctets))))),
  ));
  const tbs = sequence(
    tlv(0xa0, integer([2])),
    integer(serial),
    ECDSA_SHA256,
    name,
    sequence(utcTime(notBefore), utcTime(notAfter)),
    name,
    spki,
    extensions,
  );
  const signature = sign('sha256', tbs, privateKey);
  const der = sequence(tbs, ECDSA_SHA256, bits(signature));
  const certPem = `-----BEGIN CERTIFICATE-----\n${der.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`;
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const certificate = new X509Certificate(certPem);
  return Object.freeze({
    address,
    certPem,
    keyPem,
    fingerprint256: certificate.fingerprint256,
    validFrom: certificate.validFrom,
    validTo: certificate.validTo,
  });
}

/**
 * Check a minted certificate offline: it parses, it verifies under its own
 * key, it names 127.0.0.1 and no host name, it is a CA, the key matches and
 * the clock is inside its window. Returns the list of failures, empty when
 * every check holds.
 */
export function haw70LoopbackCertificateMismatches({ certPem, keyPem }, { now = new Date(), address = HAW70_TLS_HOST } = {}) {
  const failures = [];
  loopbackOctets(address);
  let certificate;
  try { certificate = new X509Certificate(certPem); } catch { return ['the certificate does not parse']; }
  if (!certificate.verify(certificate.publicKey)) failures.push('the certificate is not self-signed under its own key');
  if (certificate.checkIP(address) !== address) failures.push(`the certificate does not name ${address}`);
  if (certificate.checkHost('localhost') !== undefined) failures.push('the certificate names a host');
  if (certificate.subjectAltName !== `IP Address:${address}`) failures.push(`unexpected names: ${certificate.subjectAltName}`);
  if (certificate.ca !== true) failures.push('the certificate is not its own trust anchor');
  try {
    if (!certificate.checkPrivateKey(createPrivateKey(keyPem))) failures.push('the key does not match');
  } catch { failures.push('the key does not parse'); }
  const from = Date.parse(certificate.validFrom);
  const to = Date.parse(certificate.validTo);
  if (!(from <= now.getTime() && now.getTime() < to)) failures.push('the clock is outside the validity window');
  if (to - from > HAW70_TLS_LIFETIME_MS + 61_000) failures.push('the validity window is longer than one hour');
  return failures;
}

/**
 * Start the forwarder on the declared TLS port. Each accepted TLS connection
 * is relayed, as bytes, to `127.0.0.1:<upstream>` where `upstream` is the
 * port of the ROLE selected at ACCEPT time -- so changing the selection never
 * redirects a connection already open -- and the upstream is opened only when
 * the client sends its first application byte after a completed handshake.
 *
 * @param input.env          the declared ports (process.env in the witness).
 * @param input.certificate  from createHaw70LoopbackCertificate, for 127.0.0.1;
 *                           refused before listening if it does not check out.
 */
export async function startHaw70TlsForwarder({ env = process.env, certificate, now = () => new Date(),
  connect = netConnect, createServer = createTlsServer }) {
  const topology = haw70WitnessTlsTopology(env);
  const upstreams = Object.freeze({ released: topology.released, candidate: topology.candidate });
  const refused = haw70LoopbackCertificateMismatches(certificate ?? {}, { now: now() });
  if (refused.length > 0) throw new Error(`the endpoint certificate is refused: ${refused.join('; ')}`);
  let selected = null;
  let served = certificate.fingerprint256;
  const connections = [];
  const open = new Set();
  const context = (presented) => ({ key: presented.keyPem, cert: presented.certPem, minVersion: 'TLSv1.2' });
  const server = createServer(context(certificate), (client) => {
    const record = { index: connections.length, role: selected, upstream: selected === null ? null : upstreams[selected],
      served, acceptedAt: Date.now(), upstreamOpenedAt: null, fromClient: 0, toClient: 0, closedAt: null, error: null };
    connections.push(record);
    open.add(client);
    if (selected === null) {
      record.error = 'no upstream selected';
      client.destroy();
      return;
    }
    let target = null;
    // Idempotent: either side closing settles the pair once.
    let settled = false;
    const settle = (error) => {
      if (error && record.error === null) record.error = String(error.code ?? error.message ?? error);
      if (settled) return;
      settled = true;
      record.closedAt = Date.now();
      client.destroy();
      target?.destroy();
      open.delete(client);
      if (target !== null) open.delete(target);
    };
    client.on('error', settle);
    client.on('close', () => settle());
    // THE UPSTREAM OPENS ONLY ON THE CLIENT'S FIRST APPLICATION BYTE. A Node
    // client checks the anchor and the name AFTER the TLS handshake completes
    // and then destroys the socket without writing, so this server sees a
    // completed handshake even for a refused requester. Connecting upstream at
    // accept would open a socket to the API for every refusal; connecting on
    // the first decrypted byte means a refused requester opens none, and its
    // record says so (upstreamOpenedAt null, fromClient 0).
    client.once('data', (first) => {
      if (settled) return;
      client.pause();
      record.upstreamOpenedAt = Date.now();
      record.fromClient += first.length;
      target = connect({ host: HAW70_TLS_HOST, port: record.upstream });
      open.add(target);
      target.on('data', (chunk) => { record.toClient += chunk.length; });
      target.on('error', settle);
      target.on('close', () => settle());
      target.write(first);
      client.on('data', (chunk) => { record.fromClient += chunk.length; });
      client.pipe(target);
      target.pipe(client);
    });
  });
  // A failed handshake -- an untrusting client, for instance -- is recorded,
  // not thrown: the negative controls depend on observing it, with the
  // certificate that was being presented when it failed.
  const handshakeFailures = [];
  server.on('tlsClientError', (error) => {
    handshakeFailures.push({ code: String(error?.code ?? error?.message ?? error), served });
  });
  await new Promise((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(topology.tls, HAW70_TLS_HOST, () => resolveListen());
  });
  return {
    port: topology.tls,
    upstreams,
    /** Select the upstream BY ROLE; only the two declared API processes exist. */
    select(role) {
      if (!Object.hasOwn(upstreams, role)) throw new Error(`${String(role)} is not a declared API role`);
      selected = role;
      return upstreams[role];
    },
    /**
     * Present a different certificate to NEW handshakes. Only for the hostname
     * control; it must still be a minted loopback certificate that checks out
     * for the address it names.
     */
    present(next) {
      const mismatches = haw70LoopbackCertificateMismatches(next ?? {}, { now: now(), address: next?.address });
      if (mismatches.length > 0) throw new Error(`the presented certificate is refused: ${mismatches.join('; ')}`);
      server.setSecureContext(context(next));
      served = next.fingerprint256;
      return served;
    },
    connections: () => connections.map((record) => ({ ...record })),
    handshakeFailures: () => handshakeFailures.map((failure) => ({ ...failure })),
    async close() {
      for (const socket of open) socket.destroy();
      await new Promise((resolveClose) => server.close(() => resolveClose()));
    },
  };
}
