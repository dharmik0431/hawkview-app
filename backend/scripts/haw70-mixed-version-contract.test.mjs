import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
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
const schema = read('prisma/schema.prisma');

/**
 * THE SCHEMA IS THE AUTHORITY HERE, not my own strings.
 *
 * The fixture previously inserted into `organization_memberships` with role
 * `OWNER`, where the model is `Membership` mapped to `memberships` with enum
 * `MSP_OWNER`. Every assertion about it passed, because the assertions only
 * compared the invented SQL against itself. These helpers read the checked-in
 * Prisma schema so a name that does not exist cannot be asserted into being.
 */
const mappedTables = new Set([...schema.matchAll(/@@map\("([^"]+)"\)/g)].map((m) => m[1]));
/**
 * Objects the MIGRATIONS create are real even though they are not Prisma
 * models -- the folding view is the obvious case. Read from the committed
 * migration SQL rather than waved through, so a genuinely absent name still
 * fails.
 */
const migrationDirectory = resolve(backend, 'prisma', 'migrations');
for (const entry of readdirSync(migrationDirectory, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  let sql = '';
  try { sql = readFileSync(join(migrationDirectory, entry.name, 'migration.sql'), 'utf8'); } catch { continue; }
  for (const created of sql.matchAll(
    /CREATE (?:OR REPLACE )?(?:TABLE|VIEW|MATERIALIZED VIEW)(?: IF NOT EXISTS)? "?(?:public\.)?"?([a-z_][a-z0-9_]*)"?/gi)) {
    mappedTables.add(created[1]);
  }
}
const models = new Set([...schema.matchAll(/^model (\w+) \{/gm)].map((m) => m[1]));
const enumMembers = new Set();
for (const block of schema.matchAll(/enum \w+ \{([^}]*)\}/g)) {
  for (const member of block[1].split('\n')) {
    const name = member.trim();
    if (/^[A-Z][A-Z0-9_]*$/.test(name)) enumMembers.add(name);
  }
}
const camelToModel = (accessor) => accessor.charAt(0).toUpperCase() + accessor.slice(1);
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
  assert.match(code.witness, /status: 'ACTIVE'/);
  assert.match(code.witness, /seeder\.tenantConnection\.create/,
    'the connection is created through the typed client');
  assert.match(code.witness, /status: 'CONNECTED'/);
  assert.match(code.witness, /connectionMode: 'HAWKVIEW_MANAGED'/);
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

test('a command to a dead child is refused, not left to time out', () => {
  assert.match(code.witness, /has already closed/);
  assert.match(code.witness, /input is closed, so \$\{op\} cannot be sent/);
  assert.match(code.witness, /if \(this\.spawnError\) return Promise\.reject/);
});

test('every SQL table the witness names exists in the checked-in schema', () => {
  // This is the check that was missing. `organization_memberships` does not
  // exist, and no amount of asserting my own SQL would have said so.
  const named = new Set();
  for (const match of code.witness.matchAll(
    /\b(?:FROM|INTO|UPDATE|DELETE FROM)\s+([a-z_][a-z0-9_]*)/g)) {
    named.add(match[1]);
  }
  assert.ok(named.size > 0, 'the witness does use SQL for the authority release');
  const unknown = [...named].filter((table) => !mappedTables.has(table));
  assert.deepEqual(unknown, [],
    `the witness names tables that are not in the schema: ${unknown.join(', ')}`);
  // And the three authority tables it must name are the real ones.
  for (const table of ['platform_microsoft_connectors',
    'managed_connector_authority_revisions', 'encrypted_secrets']) {
    assert.ok(mappedTables.has(table), `${table} must exist in the schema`);
    assert.ok(named.has(table), `the release must name ${table}`);
  }
  // The invented ones must be gone.
  for (const invented of ['organization_memberships', 'secrets']) {
    assert.equal(named.has(invented), false, `${invented} does not exist and must not be named`);
  }
});

test('every typed model and enum literal the witness uses exists', () => {
  const accessors = new Set([...code.witness.matchAll(/\bseeder\.([a-z][A-Za-z]*)\./g)]
    .map((m) => m[1]).filter((name) => !name.startsWith('$')));
  assert.ok(accessors.size >= 5, `parsed ${accessors.size} typed model accessors`);
  for (const accessor of accessors) {
    assert.ok(models.has(camelToModel(accessor)),
      `seeder.${accessor} does not correspond to a model (${camelToModel(accessor)})`);
  }
  // Enum literals passed in typed data must be real members.
  for (const match of code.witness.matchAll(/\b(?:role|status|connectionMode):\s*'([A-Z][A-Z0-9_]*)'/g)) {
    assert.ok(enumMembers.has(match[1]), `${match[1]} is not an enum member in the schema`);
  }
  // Specifically the one that was wrong.
  assert.match(code.witness, /role: 'MSP_OWNER'/);
  assert.equal(/role: 'OWNER'/.test(code.witness), false);
  assert.ok(enumMembers.has('MSP_OWNER'));
  assert.equal(enumMembers.has('OWNER'), false, 'OWNER is not a MembershipRole');
});

test('the authority release matches the existing physical fixture exactly', () => {
  // Both columns are NOT NULL, so the previous update-to-null could only have
  // violated them; the ledger is keyed by `revision`; the secret lives in
  // encrypted_secrets keyed by `id`.
  assert.match(code.witness,
    /DELETE FROM platform_microsoft_connectors WHERE id='default' AND configuration_revision=ANY/);
  assert.match(code.witness,
    /DELETE FROM managed_connector_authority_revisions WHERE revision=ANY/);
  assert.match(code.witness, /DELETE FROM encrypted_secrets WHERE id=ANY/);
  assert.equal(/UPDATE platform_microsoft_connectors/.test(code.witness), false,
    'the singleton is deleted, not nulled');
  assert.equal(/configuration_revision=ANY\(\$1::uuid\[\]\)[\s\S]{0,200}revision=ANY[\s\S]{0,200}reference/
    .test(code.witness), false, 'the secret is keyed by id, not by reference');
});

test('ownership begins at the first client and the first row', () => {
  const tryAt = code.witness.indexOf('  try {\n    observer = new pg.Client');
  const firstCreate = code.witness.indexOf('seeder.organization.create');
  assert.ok(tryAt > 0, 'the try must open before the client is created');
  assert.ok(firstCreate > tryAt, 'every create must be inside the guarded scope');
  // Ownership is recorded immediately after each acquisition.
  assert.match(code.witness, /owned\.organizationId = organization\.id/);
  assert.match(code.witness, /owned\.userId = user\.id/);
  assert.match(code.witness, /owned\.revisions\.push\(revision\)/);
  // And the revision is tracked BEFORE the publish result is asserted.
  const push = code.witness.indexOf('owned.revisions.push(revision)');
  const assertPublished = code.witness.indexOf("status: string }).status, 'published'");
  assert.ok(push > 0 && assertPublished > push,
    'a partial publication still leaves rows to release, so ownership precedes the assertion');
  // Cleanup keeps every error from release AND close.
  assert.match(code.witness, /\[\.\.\.await release\(\), \.\.\.await close\(\)\]/);
});

test('the rollback oracle asserts the exact persisted outer state', () => {
  assert.match(code.witness, /assert\.equal\(outer\.status, 'FAILED'/,
    'accepting any surviving row would pass on the wrong outcome');
  assert.ok(enumMembers.has('FAILED'), 'FAILED must be a real SyncStateStatus member');
});
