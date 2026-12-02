import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';

/**
 * CONTRACT CHECKS FOR THE EXACT FAILURES THAT GENERIC SUITES CANNOT SEE.
 *
 * A duplicated one-shot installation, a caller using a deleted operation, a
 * seam applied after initialization and a token missing a required claim are
 * all integration faults between three files. The target, observer and
 * materializer suites pass regardless of any of them, which is why those 29
 * cases could not detect this unit being unable to finish `ready`.
 *
 * These are SOURCE contract assertions. Nothing is booted, connected or
 * requested, and they are not evidence that the application runs.
 */

const backend = resolve(import.meta.dirname, '..');
const read = (relative) => readFileSync(join(backend, relative), 'utf8');
const driver = read('scripts/haw70-released-app-driver.mjs');
const workflow = readFileSync(resolve(backend, '..', '.github', 'workflows', 'quality-gates.yml'), 'utf8');
const witness = read('src/tenants/tenant-health-mixed-version.database-integration.test.ts');
const strip = (source) => source
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .split('\n').filter((line) => !/^\s*(\/\/|\*)/.test(line)).join('\n');
const code = { driver: strip(driver), witness: strip(witness) };

test('the one-shot observer is installed exactly once, before the application', () => {
  const installs = [...code.driver.matchAll(/installHaw70NetworkDenial\(/g)];
  assert.equal(installs.length, 1,
    `the helper is one-shot, so a second installation makes ready fail; found ${installs.length}`);
  const boot = code.driver.indexOf('createHawkviewApp(');
  assert.ok(boot > 0, 'the driver must boot through the released factory');
  assert.ok(installs[0].index < boot,
    'the policy must be declared before the application starts, not widened afterwards');
});

test('the endpoint policy and the listeners come from one declaration', () => {
  // Predeclared reserved ports, used by the observer AND both listeners, so the
  // observer cannot disagree with what actually binds.
  assert.match(code.driver, /HAW70_WITNESS_API_PORT/);
  assert.match(code.driver, /HAW70_WITNESS_JWKS_PORT/);
  assert.match(code.driver, /localHttpPorts:\s*\[topology\.apiPort,\s*topology\.jwksPort\]/,
    'the policy must name exactly the two declared endpoints');
  assert.match(code.driver, /app\.listen\(topology\.apiPort/,
    'the application must bind the declared port, not an ephemeral one');
  assert.equal(/listen\(0\s*,/.test(code.driver), false,
    'an ephemeral port cannot be in a policy declared before boot');
});

test('external seams are applied before Nest initializes', () => {
  const boot = code.driver.indexOf('createHawkviewApp(');
  for (const seam of ['getTenantAccessToken', 'fetchGraphPage']) {
    const at = code.driver.indexOf(seam);
    assert.ok(at > 0, `${seam} must be seamed`);
    assert.ok(at < boot,
      `${seam} must be replaced BEFORE initialization: a connected collection acquires a `
        + 'token before any graph page, so an instance patched after boot cannot isolate it');
  }
  // The seam refuses rather than reaching a provider.
  assert.match(code.driver, /unexpected provider URL reached the seam/);
});

test('the witness calls only operations the driver still exports', () => {
  const exported = new Set([...code.driver.matchAll(/^\s{2}async ([a-zA-Z]+)\(/gm)].map((m) => m[1]));
  assert.ok(exported.size >= 6, `parsed ${exported.size} driver operations`);
  const called = new Set([...code.witness.matchAll(/send\('([a-zA-Z]+)'/g)].map((m) => m[1]));
  assert.ok(called.size > 0, 'the witness must drive the lifecycle through the line protocol');
  for (const operation of called) {
    assert.ok(exported.has(operation),
      `the witness calls a removed operation: ${operation} (driver exports ${[...exported].sort().join(', ')})`);
  }
  // And the ones the review found stale must be gone from both sides.
  for (const removed of ['scheduledSync', 'syncLicenses', 'list']) {
    assert.equal(called.has(removed), false, `${removed} was removed from the driver`);
  }
});

test('the witness uses the real routes and the reported topology', () => {
  assert.match(code.witness, /\/api\/tenants/);
  assert.match(code.witness, /\/api\/internal\/sync\/due-tenants/);
  assert.equal(/ready\.httpPort/.test(code.witness), false, 'ready returns topology, not httpPort');
  assert.match(code.witness, /topology\.apiPort/, 'requests must target the reported port');
  // Identity comes from the driver's mint, never from the parent.
  assert.match(code.witness, /send\('mintIdentity'/);
  assert.equal(/base64url/.test(code.witness), false,
    'a caller-supplied base64 subject is not authentication');
});

test('minted claims satisfy the released identity and session validators', () => {
  // Read from source: sub and session_id must be UUIDs, role must be
  // 'authenticated', is_anonymous must be false, and an interactive amr entry
  // must carry a numeric unix-second timestamp or the console session rejects
  // reauthentication.
  assert.match(code.driver, /role:\s*'authenticated'/);
  assert.match(code.driver, /is_anonymous:\s*false/);
  assert.match(code.driver, /amr:\s*\[\{\s*method:\s*'password',\s*timestamp:/);
  assert.match(code.driver, /Math\.floor\(Date\.now\(\)\s*\/\s*1000\)/,
    'the amr timestamp is in seconds');
  assert.match(code.driver, /session_id:\s*claims\.sessionId\s*\?\?\s*randomUUID\(\)/);
  assert.match(code.driver, /setAudience\('authenticated'\)/);
  // The witness subject must be a UUID, not a prefixed string.
  assert.match(code.witness, /const subject = randomUUID\(\)/);
  // Narrowly the SUBJECT: the scheduler shared secret legitimately uses a
  // prefixed string, and an over-broad pattern matched that instead.
  const subjectLine = /const subject = ([^\n]+)/.exec(code.witness)?.[1] ?? '';
  assert.equal(subjectLine.trim(), 'randomUUID()',
    `the identity subject must be a bare UUID, found: ${subjectLine.trim()}`);
});

test('the scheduled fixture is eligible and due', () => {
  // PENDING tenants and absent connections made the previous assertions vacuous.
  assert.match(code.witness, /'ACTIVE'/);
  assert.match(code.witness, /INSERT INTO tenant_connections/);
  assert.match(code.witness, /'CONNECTED'/);
  // And the assertions must be about work, not about liveness that predates it.
  assert.match(code.witness, /must advance the effective revision/);
});

test('shutdown is one-shot, does not double-drain, and failure propagates', () => {
  assert.match(code.driver, /if \(state\.closed\)/, 'close must be idempotent');
  assert.match(code.driver, /state\.closeFailure/, 'the first failure must be preserved');
  assert.match(code.driver, /HAW70_SHUTDOWN_INCOMPLETE/);
  // app.close() already runs the module destroy hooks; calling them again is
  // not independent drain evidence.
  const afterClose = code.driver.slice(code.driver.indexOf('nest close'));
  assert.equal(/onModuleDestroy/.test(afterClose), false,
    'the pool is drained once, by app.close()');
  // The child must not exit 0 after a failed shutdown.
  assert.match(code.driver, /process\.exit\(70\)/);
  // The parent must not swallow it either, and must await a real close.
  assert.match(code.witness, /if \(failure\) throw failure/);
  assert.match(code.witness, /once\('close'/);
  assert.equal(/catch\(\(\) => undefined\)[\s\S]{0,40}this\.child\.stdin\.end/.test(code.witness), false,
    'the parent must not suppress the shutdown error');
});

test('the token seam is the method a CONNECTED fixture actually takes, returning a string', () => {
  // A managed, connected collection acquires its token through
  // getCapturedManagedAccessToken, which returns result.accessToken -- a
  // string. Seaming getTenantAccessToken alone, and returning an object,
  // meant a connected collection could not acquire a token at all.
  assert.match(code.driver, /getCapturedManagedAccessToken\s*=\s*async/);
  assert.match(code.driver, /return token;/);
  assert.equal(/accessToken:\s*'/.test(code.driver), false,
    'the seam must return the token string, not an object wrapping it');
  assert.match(code.driver, /const token = 'synthetic-witness-access-token'/);
  // And the collector's token is checked against it, so a mismatch is visible.
  assert.match(code.driver, /tokenMatched: suppliedToken === token/);
});

test('endpoint responses are per endpoint, and an undeclared endpoint refuses by name', () => {
  // One shared payload cannot drive a collection that requests a dozen
  // endpoints in an order where an earlier resource fails before LICENSES.
  assert.equal(/state\.graphPayload/.test(code.driver), false,
    'the single shared payload must be gone');
  assert.match(code.driver, /declareGraphResponses/);
  assert.match(code.driver, /HAW70_GRAPH_RESPONSE_NOT_DECLARED/);
  assert.match(code.driver, /state\.unmapped\.push/,
    'an undeclared endpoint must be recorded so the scenario can name it');
  // Longest-prefix matching, so a specific path can override a general one.
  assert.match(code.driver, /entry\.prefix\.length > best\.prefix\.length/);
});

test('owned before listen, close is shared, and confinement is retained through termination', () => {
  const owned = code.driver.indexOf('state.app = app;');
  const listen = code.driver.indexOf('app.listen(topology.apiPort');
  assert.ok(owned > 0 && listen > owned,
    'a listen failure must still leave the application owned and closable');
  assert.match(code.driver, /if \(state\.closing\)/, 'concurrent shutdowns share one close');
  // CORRECTED: observation must be RETAINED through termination. Restoring the
  // transports after a failed or timed-out close would hand a possibly-live
  // application its network back exactly when the boundary matters most.
  assert.match(code.driver, /if \(problems\.length === 0\) \{\s*\n\s*await bounded\('observer restore'/,
    'the observer is restored ONLY after a clean close');
  assert.match(code.driver, /observerRestored: problems\.length === 0/,
    'and the response must say whether it was actually restored');
  // Asserted against the RAW source, because the rationale lives in a comment
  // and the stripped view deliberately drops comments.
  assert.match(driver, /RETAINED THROUGH TERMINATION/);
  assert.equal(/await bounded\('observer restore'[\s\S]{0,40}\n\s*finish\(\)/.test(code.driver), false,
    'the restore must not be unconditional');
});

test('the PostgreSQL fixture client is closed independently of the child', () => {
  // THE CLEANUP THAT WAS ACTUALLY MEANT. `f.end()` sat after `old.stop()` in
  // one finally block, so a throwing stop skipped it and leaked the fixture
  // connection. Each is now closed on its own.
  assert.match(code.witness, /finally \{[\s\S]*?await f\.end\(\)/,
    'the fixture client must be closed even when the child stop throws');
  const finallyBlock = /\} finally \{([\s\S]*?)\n  \}\)/.exec(code.witness)?.[1] ?? '';
  assert.match(finallyBlock, /try/, 'the two closes must not share one unguarded sequence');
});

test('the witness declares its scenario and names what is still undeclared', () => {
  assert.match(code.witness, /declareGraphResponses/);
  assert.match(code.witness, /subscribedSkus/, 'the LICENSES endpoint must be declared');
  assert.match(code.witness, /graphActivity/,
    'the witness must read back what was requested and what was undeclared');
  assert.match(code.witness, /unmapped/,
    'an undeclared endpoint must fail the witness with its URL, not pass silently');
});

test('the CI confinement is by effective destination, and its rejections are causal', () => {
  // A bare --dport accept admits that port at ANY address, and the published
  // service port is reached through Docker's nat redirection, so the filter
  // table sees the container address rather than loopback.
  assert.match(workflow, /-d 127\.0\.0\.1 -p tcp --dport 5432 -j ACCEPT/,
    'the database accept must be address-scoped');
  assert.match(workflow, /to-destination [^\n]*5432/,
    'the DNAT destination must be discovered rather than assumed');
  assert.match(workflow, /ctstate ESTABLISHED,RELATED -j ACCEPT/,
    'replies leave for the client ephemeral port and must be carried');
  // Each rejection control requires the REJECT rule's own counter to advance.
  assert.match(workflow, /REJECT \$\{before\} -> \$\{after\}/,
    'each control must report the counter it compared');
  for (const control of ['internet address', 'unlisted loopback port', 'remote same-port']) {
    assert.ok(workflow.includes(`probe '${control}'`), `missing causal control: ${control}`);
  }
  assert.match(workflow, /fixture database reachable/,
    'a positive control must prove the policy is not wrong in the other direction');
  assert.match(workflow, /the fixture database is unreachable from the confined uid/,
    'and that control must FAIL the step rather than warn');
});

test('the confined invocation declares what env -i cannot create, and cleanup is scoped', () => {
  // `env -i` creates nothing: the driver derives the checkout from
  // GITHUB_WORKSPACE, and a fresh dispatch never sets the migration profile.
  assert.match(workflow, /GITHUB_WORKSPACE="\$GITHUB_WORKSPACE"/);
  assert.match(workflow, /HAWKVIEW_CI_MIGRATION_PROFILE=fresh/);
  assert.match(workflow, /HAW70_WITNESS_API_PORT=38080/);
  assert.match(workflow, /HAW70_WITNESS_JWKS_PORT=38081/);
  // A survivor keeps the restriction rather than being handed a network.
  assert.match(workflow, /confinement RETAINED/);
  assert.match(workflow, /exit 1/);
  // Cleanup is this invocation's directory, not a glob a concurrent job shares.
  assert.match(workflow, /rm -rf "\$\{HAW70_SCRATCH\}"/);
  assert.equal(/rm -rf \/tmp\/haw70-witness-\*/.test(workflow), false,
    'a glob can remove another invocation\'s scratch directory');
});

test('the causal probes use a form bash can actually open', () => {
  // THE DEFECT THIS REPLACES: `/dev/tcp` takes HOST/PORT. The probes passed
  // HOST:PORT, which bash cannot open, so no packet was ever sent and the
  // REJECT counter could not advance -- the controls proved nothing.
  assert.match(workflow, /dev\/tcp\/\$\{host\}\/\$\{port\}/,
    'the probe must open HOST/PORT');
  assert.equal(/dev\/tcp\/\$\{target\}/.test(workflow), false,
    'the HOST:PORT form must be gone');
  for (const control of ['internet address', 'unlisted loopback port', 'remote same-port',
    'ipv6 undeclared loopback port']) {
    assert.ok(workflow.includes(`probe '${control}'`), `missing causal control: ${control}`);
  }
  // Descendant and UDP controls, each by their own counter.
  assert.match(workflow, /descendant process: REJECT/);
  assert.match(workflow, /udp name resolution: REJECT/);
});

test('the database accept is bound to the registered service, failing closed on ambiguity', () => {
  // Taking the first DNAT rule mentioning 5432 would bind whatever container
  // appeared first, which is not this job's registered service.
  assert.match(workflow, /ancestor=postgres:16-alpine/);
  assert.match(workflow, /test "\$\{count\}" -eq 1/,
    'exactly one registered service, or fail closed');
  assert.match(workflow, /--to-destination \$\{service_ip\}:5432/,
    'the discovered address must be the DNAT destination this job actually uses');
  // The unproved IPv6 database allowance is gone.
  assert.equal(/ip6tables -A HAW70_WITNESS_OUT -o lo -d ::1 -p tcp --dport 5432/.test(workflow), false);
});

test('declared endpoints are proven by a round trip, not a connect', () => {
  assert.match(workflow, /haw70-reply/, 'a reply body proves the response path');
  assert.match(workflow, /request and reply completed/);
  assert.match(workflow, /fixture database reachable/);
});

test('the child exit is latched from spawn and the reap is bounded', () => {
  // Attaching a close listener inside stop() misses a child that already
  // exited, and one that closes during the awaited shutdown.
  assert.match(code.witness, /child\.once\('close'/);
  assert.match(code.witness, /child\.once\('error'/);
  assert.match(code.witness, /application\.exit = \{/, 'the outcome is recorded whenever it happens');
  assert.match(code.witness, /if \(!this\.exit\)/, 'a closed child is not asked to shut down');
  assert.match(code.witness, /kill\('SIGTERM'\)[\s\S]{0,200}kill\('SIGKILL'\)/,
    'terminate, then kill, then wait for the actual close');
  assert.match(code.witness, /never closed within its bound/);
});

test('the managed authority is seeded through the real publisher', () => {
  // connection-verification-store refuses with
  // MANAGED_CREDENTIAL_CAPTURE_UNAVAILABLE before the token seam unless the
  // authority carries configurationRevision and the matching credential
  // reference, so the collection could not reach LICENSES without this.
  assert.match(code.witness, /publishManagedAuthority/);
  // `credentialReference` lives on the AUTHORITY and is set by the publisher.
  // An earlier assertion here expected the witness to write it onto
  // tenant_connections, which was the non-existent-column write now removed.
  assert.match(code.witness, /status, 'published'/);
  assert.match(code.witness, /expectedRevision: null/,
    'published only when absent, which the guard enforces');
  assert.match(code.witness, /ciphertext: Buffer\.from\('synthetic'\)/,
    'a synthetic sealed credential, as the existing consent fixture uses');
  // And the known USERS delta checkpoint, without which users fails first.
  assert.match(code.witness, /users\/delta/);
  assert.match(code.witness, /@odata\.deltaLink/);
  // Both fixture clients close independently.
  assert.match(code.witness, /seeder\.\$disconnect\(\)/);
});

test('the causal controls do not depend on an external route or a name cache', () => {
  // MEASURED LAST RUN: the external IPv6 control reported 0 -> 0, so it proved
  // nothing. ::1 is locally routable and, with no IPv6 database allowance, an
  // undeclared ::1 port is rejected by the same chain.
  assert.match(workflow, /probe 'ipv6 undeclared loopback port' ip6tables ::1 9/);
  assert.equal(/2606:2800/.test(workflow), false, 'the external IPv6 target must be gone');
  // A dns.lookup can be answered from NSS or a cache without emitting an
  // owner-matched datagram at all, so resolution is proven by an actual packet.
  assert.match(workflow, /socket\.send\(Buffer/);
  assert.match(workflow, /203\.0\.113\.1/, 'a forbidden literal address, not a name');
  assert.match(workflow, /udp name resolution: REJECT/);
  // Every attempt reports its own error, because the previous run suppressed
  // stderr and left the failure undiagnosable.
  assert.match(workflow, /attempt said:/);
  assert.match(workflow, /proves nothing/);
});

test('the fixture owns only what it acquired, and releases exactly that', () => {
  // The authority is a global singleton this fixture does not own.
  assert.match(code.witness, /already held/, 'an absent-singleton guard must fail closed');
  assert.match(witness, /GLOBAL SINGLETON/, 'and must say why it cannot simply publish');
  assert.match(code.witness, /WHERE configuration_revision = \$1::uuid/,
    'the reset must be constrained to this fixture\'s own revision');
  assert.match(code.witness, /DELETE FROM managed_connector_authority_revisions/);
  assert.match(code.witness, /hawkview-managed-revision:/, 'the tracked secret is released too');
  // Partial acquisition releases and closes before re-throwing the cause.
  // Against the RAW source: the rationale is a comment, and the stripped view
  // deliberately drops comments. I have now made this mistake twice, so the
  // rule is: prose lives in `witness`, code lives in `code.witness`.
  assert.match(witness, /PARTIAL ACQUISITION/);
  // THE REMOVED WRITE: tenant_connections has no configuration_revision column,
  // so that update did nothing behind a silent catch.
  assert.equal(/UPDATE tenant_connections[\s\S]{0,160}configuration_revision/.test(code.witness), false,
    'the non-existent column write must be gone');
  // The remaining catches are a DOCUMENTED best-effort release that still
  // re-throws the original cause; what must not return is a silent catch
  // hiding a fixture write that never worked.
  // The precise intent: the non-existent-column write is gone (asserted above),
  // and the one remaining catch on the release REPORTS rather than swallows.
  assert.match(code.witness, /could not be removed by reference/,
    'a release step that cannot complete must say so');
  assert.match(code.witness, /context\.diagnostic/,
    'and say it through the test context, not into nothing');
  assert.match(code.witness, /throw error/, 'the original cause is re-thrown');
});

test('a command to a dead child is refused, not left to time out', () => {
  assert.match(code.witness, /has already closed/);
  assert.match(code.witness, /input is closed, so \$\{op\} cannot be sent/);
  assert.match(code.witness, /if \(this\.spawnError\) return Promise\.reject/);
});
