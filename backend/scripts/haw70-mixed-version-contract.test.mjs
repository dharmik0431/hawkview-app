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

/**
 * A COMMENT-STRIPPED VIEW OF THE WORKFLOW. The step below deliberately
 * EXPLAINS in prose why it refuses `chmod o+x`, so a forbidden-token search
 * over the raw file would match its own denial. Only full-line comments are
 * removed, so nothing inside a shell string is touched.
 */
const yamlCode = workflow.split('\n')
  .filter((line) => !/^\s*#/.test(line)).join('\n');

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

// ---------------------------------------------------------------------------
// THE LAUNCH BOUNDARY. Run 46931409864 reached the witness step and died on
// `Could not find 'src/tenants/...'`, which node prints identically for a
// missing path, an unsearchable ancestor and a loader it never resolved. These
// cases bind the measurement that replaces that guess -- and they are source
// assertions, not evidence that any of it runs.
// ---------------------------------------------------------------------------

test('the launch boundary is measured as the confined uid before the witness starts', () => {
  const measure = yamlCode.indexOf('Measure the HAW-70 witness launch boundary');
  const run = yamlCode.indexOf('HAW-70 mixed-version witness, old and candidate on one schema');
  assert.ok(measure > 0, 'the launch boundary must be measured');
  assert.ok(measure < run, 'the measurement must precede the witness, not explain it afterwards');
  assert.match(yamlCode,
    /sudo -u haw70witness env -i[\s\S]{0,600}?"\$\{scratch\}\/launch-boundary\.mjs"/,
    'the probe must run as the confined uid under the same closed environment');
  assert.match(yamlCode, /scripts\/haw70-witness-launch-boundary\.mjs/,
    'and it must come from the reviewed source in this commit');
  // Both steps state the directory they depend on rather than inheriting it
  // silently from the job default.
  const steps = yamlCode.slice(measure, run + 4000);
  assert.equal((steps.match(/working-directory: backend/g) ?? []).length >= 2, true,
    'the measurement and the witness must each declare their working directory');
});

test('the workflow branches on the probe verdict the module actually defines', async () => {
  // A number copied into YAML drifts from the module that produces it. This
  // compares them instead of trusting the comment.
  const { VERDICTS } = await import('./haw70-witness-launch-boundary.mjs');
  assert.equal(VERDICTS.traverse, 11);
  assert.match(yamlCode, /if \[ "\$\{verdict\}" -ne 11 \]/,
    'only the traversal verdict may be answerable by a grant');
  assert.match(yamlCode, /exit "\$\{verdict\}"/,
    'every other verdict must propagate, not be absorbed');
  for (const [name, code] of Object.entries(VERDICTS)) {
    if (name === 'reachable' || name === 'traverse') continue;
    assert.equal(yamlCode.includes(`-eq ${code} `), false,
      `${name} must not get its own permission branch in the workflow`);
  }
});

test('the grant is per-uid, search-only, bounded, and never a broad widening', () => {
  assert.match(yamlCode, /sudo setfacl -m 'u:haw70witness:--x'/,
    'the grant must name the one uid and give search only');
  for (const widening of ['chmod o+x', 'chmod -R', 'setfacl -R', 'chown -R',
    'chmod 0777', 'usermod -aG']) {
    assert.equal(yamlCode.includes(widening), false,
      `${widening} widens beyond the witness and must not appear`);
  }
  assert.match(yamlCode, /command -v setfacl[\s\S]{0,200}?exit 11/,
    'a missing setfacl must fail closed rather than fall back to a wider change');
  assert.match(yamlCode, /for round in 1 2 3 4; do/, 'the grant loop must be bounded');
  assert.match(yamlCode, /did not converge in three rounds/,
    'an unconverged grant must be reported, not retried forever');
});

test('the grant targets the shallowest denial, because access resolves the whole path', () => {
  // The probe prints the components root-first, so the first DENIED line IS
  // the shallowest; granting the deepest would change nothing.
  assert.match(yamlCode, /\$1=="search" && \$2=="DENIED" \{print \$3; exit\}/,
    'the blocker must be read as the first, shallowest denial');
  assert.match(yamlCode, /reported a traversal fault without naming a component/,
    'a traversal verdict with no named component must refuse rather than guess');
});

test('every grant is revoked and its removal verified, before the uid is deleted', () => {
  const revoke = yamlCode.indexOf("setfacl -x 'u:haw70witness'");
  const userdel = yamlCode.indexOf('userdel haw70witness');
  assert.ok(revoke > 0, 'the grants must be revoked in the release step');
  assert.ok(userdel > 0);
  assert.ok(revoke < userdel,
    'a grant must be removed while the account still exists, not left behind it');
  assert.match(yamlCode, /the traversal grant on \$\{directory\} survived teardown/,
    'the removal must be verified rather than assumed');
  assert.match(yamlCode, /HAW70_WITNESS_ACL_GRANTS=\$\{granted\}/,
    'the revoke must act on exactly what was granted, recorded at grant time');
});

test('ownership is recorded BEFORE the grant, so no acquisition escapes the inventory', () => {
  // The defect: the export used to sit after the whole retry loop, so a grant
  // followed by a dependency fault, by exhausted retries or by a setfacl that
  // failed after applying left the always-run teardown with no inventory. The
  // EXECUTED proof of this is haw70-witness-acl-lifecycle.test.mjs; this binds
  // the order in source so it cannot drift back silently.
  const record = yamlCode.indexOf('echo "HAW70_WITNESS_ACL_GRANTS=${granted}" >> "$GITHUB_ENV"');
  const grant = yamlCode.indexOf("sudo setfacl -m 'u:haw70witness:--x'");
  const loopEnd = yamlCode.indexOf('traversal granted on:');
  assert.ok(record > 0, 'the inventory must be exported from the measuring step');
  assert.ok(record < grant,
    'the record must be written before the permission change it owns');
  assert.ok(record < loopEnd, 'the record must not wait for the loop to finish');
  assert.equal((yamlCode.match(/HAW70_WITNESS_ACL_GRANTS=\$\{granted\}/g) ?? []).length, 1,
    'one writer only, so the teardown cannot read a stale cumulative value');
});

test('the cleanup identity survives an unproved revocation', () => {
  assert.match(yamlCode, /if \[ "\$\{revoked\}" -eq 1 \]; then\n\s*sudo userdel haw70witness/,
    'userdel must be gated on every revocation being proved');
  assert.match(yamlCode, /the witness account is RETAINED: a traversal grant is still present/,
    'an unproved revocation must say why the account stays');
  assert.match(yamlCode, /witness uid RETAINED deliberately/,
    'the final uid check must distinguish deliberate retention from a leak');
  assert.match(yamlCode, /traversal grants RETAINED with the account/,
    'a surviving process keeps its grants, and they must be named');
  const retained = yamlCode.indexOf('no traversal grant is present on');
  assert.ok(retained > 0,
    'a recorded component with no entry is the ordinary record-before-grant shape, not a failure');
});

test('teardown ownership is three-valued, and only a proved absence releases it', () => {
  // A `getfacl | grep` condition cannot tell a successful read with no match
  // from a read that failed, and the earlier version spent that ambiguity on
  // `userdel`. The EXECUTED proof is haw70-witness-acl-lifecycle.test.mjs;
  // this binds the contract in source.
  assert.match(yamlCode, /acl_state\(\) \{/, 'the inspection must be a named classifier');
  for (const state of ['unknown:getfacl-unavailable', 'unknown:getfacl-status-',
    'unknown:unresolvable-path', 'absent-entry', 'absent-object', 'present']) {
    assert.ok(yamlCode.includes(state), `${state} is not one of the classified states`);
  }
  assert.equal(yamlCode.includes("getfacl -p \"${directory}\" 2>/dev/null | grep -qF"), false,
    'an inspection must never be a pipeline whose failure reads as "no match"');
  assert.match(yamlCode, /output="\$\(sudo getfacl -p -- "\$\{directory\}" 2>\/dev\/null\)"\n\s*rc=\$\?/,
    'the read and its status must be captured separately');
  assert.match(yamlCode, /if \[ "\$\{rc\}" -eq 0 \]; then/,
    'the captured status must actually decide whether the read succeeded');
  assert.match(yamlCode, /is UNKNOWN \(\$\{after\}\)/,
    'a revocation whose result cannot be read must be reported as unknown');
  assert.match(yamlCode, /the state of \$\{directory\} is UNKNOWN \(\$\{before\}\); it is not released/,
    'an unknown state must not be released');
  // Absence must be DEMONSTRATED, not inferred from a failed read.
  assert.match(yamlCode, /if sudo test -e "\$\{directory\}"; then\n\s*printf 'unknown:getfacl-status/,
    'a path root can still stat is unknown, never absent');
  assert.match(yamlCode, /if sudo test -d "\$\{parent\}"; then printf 'absent-object'/,
    'absence requires a parent root can stat');
  // And every unknown branch has to reach the same retention decision.
  const unknowns = (yamlCode.match(/revoked=0/g) ?? []).length;
  assert.ok(unknowns >= 4,
    `only ${unknowns} branches retain ownership; failed read, failed post-read, failed removal and a surviving entry all must`);
});

test('the lifecycle harness resolves control commands hermetically', () => {
  const lifecycle = read('scripts/haw70-witness-acl-lifecycle.test.mjs');
  // The AUTHORITATIVE definition, not an incidental occurrence of the same
  // string: an earlier version of this assertion matched a one-off `PATH:` in
  // a single case and kept passing while the harness-wide value was widened.
  assert.match(lifecycle, /const harnessPath = \(box\) => `\$\{box\.bin\}:\$\{box\.sys\}`/,
    'the one harness PATH must be the box only');
  assert.match(lifecycle, /PATH: harnessPath\(box\)/,
    'every step must run with that one PATH');
  // Every PATH the harness sets must be the harness value, the PATH a run
  // reported, or the one-off lookup that BUILDS the allowlist. A widened
  // literal anywhere else is what this catches.
  const permitted = new Set(['harnessPath(box)', 'path',
    "'/usr/bin:/bin:/usr/sbin:/sbin'"]);
  for (const match of lifecycle.matchAll(/PATH: ([^,}\n]+)/g)) {
    assert.ok(permitted.has(match[1].trim()),
      `the harness sets PATH to ${match[1].trim()}, which is not the hermetic value`);
  }
  assert.equal(lifecycle.includes('/usr/bin:/bin`'), false,
    'the old permissive PATH must be gone');
  assert.match(lifecycle, /const ALLOWED = \[/, 'the allowlist must be explicit');
  for (const forbidden of ['setfacl', 'getfacl', 'namei', 'sudo', 'userdel', 'node']) {
    assert.match(lifecycle,
      new RegExp(`assert\\.equal\\(ALLOWED\\.includes\\(forbidden\\), false`),
      'the allowlist must be asserted not to contain a control command');
    assert.ok(lifecycle.includes(`'${forbidden}'`), `${forbidden} is not covered`);
  }
  assert.match(lifecycle, /still resolves to \$\{resolved\.stdout\.trim\(\)\} after its double was removed/,
    'absence must be measured on the host, not assumed');
});

test('the dependency contract is derived from the suite, and invents no generated client.js', () => {
  const probe = read('scripts/haw70-witness-launch-boundary.mjs');
  const code = probe.split('\n').filter((line) => !/^\s*(?:\*|\/\*|\/\/)/.test(line)).join('\n');
  assert.equal(code.includes("'client.js'"), false,
    'the generated client must never be asserted as a hand-written filename');
  assert.match(code, /fs\.readFileSync\(suitePath/,
    "the set must be read out of the suite's own bytes");
  assert.match(code, /export function moduleCandidates/,
    'the loader extension rule must be explicit and testable');
  assert.match(code, /export function gitStoreDependencies/,
    'the git store must be read from what .git is, not assumed to be a directory');
  // The probe is staged outside the tree it measures, so it may import node:
  // builtins only -- a derivation that reached for a package would break that.
  for (const match of code.matchAll(/^import .*? from '([^']+)'/gm)) {
    assert.match(match[1], /^node:/, `the probe may not import ${match[1]}`);
  }
});

test('the executed lifecycle suite is present and drives the real step scripts', () => {
  const lifecycle = read('scripts/haw70-witness-acl-lifecycle.test.mjs');
  assert.match(lifecycle, /Measure the HAW-70 witness launch boundary and grant only what it names/,
    'the acquisition step must be extracted from the workflow, not retyped');
  assert.match(lifecycle, /Release the HAW-70 witness confinement/);
  assert.match(lifecycle, /NEGATIVE CONTROL/,
    'the suite must prove it detects the defect it was written for');
  for (const scenario of ['dependency fault', 'fails AFTER applying', 'exhausted retries',
    'unproved revocation']) {
    assert.ok(lifecycle.includes(scenario), `${scenario} is not exercised`);
  }
});

test('the confined invocation pins its working directory and fails closed', () => {
  assert.match(yamlCode, /cd '\$\{GITHUB_WORKSPACE\}\/backend' \|\| exit 64/,
    'the witness must stand where it was measured, and refuse if it cannot');
  assert.match(yamlCode, /exec '\$\{node_bin\}'/,
    'the shell must hand over to node rather than wrap it');
  // The suite stays RELATIVE: that is the form the probe validated, and the
  // form node resolves against the directory just pinned. An absolute path
  // would move the cwd dependency to `--import tsx`, which only resolves from
  // backend/node_modules.
  assert.match(yamlCode,
    /src\/tenants\/tenant-health-mixed-version\.database-integration\.test\.ts"/,
    'the suite path must stay relative to the pinned directory');
});

test('an absent namei cannot abort the measurement', () => {
  assert.match(yamlCode, /namei -mol "\$\{PWD\}\/\$\{suite\}" \|\| echo/,
    'namei ships in util-linux-extra and is not guaranteed, so it must be guarded');
});

// ---------------------------------------------------------------------------
// OWNERSHIP, FROM ACQUISITION THROUGH STARTUP TO CLEANUP OUTCOME.
// ---------------------------------------------------------------------------

test('ownership is retained unless every release statement actually completed', () => {
  const clears = [...code.witness.matchAll(/owned\.revisions\.length = 0/g)];
  assert.equal(clears.length, 1, 'there must be exactly one place that drops ownership');
  const guard = code.witness.indexOf(
    'if (singleton !== undefined && ledger !== undefined && secret !== undefined) {');
  assert.ok(guard > 0, 'the three release statements must be checked individually');
  assert.ok(guard < clears[0].index,
    'ownership may only be dropped inside the branch where all three succeeded');
  assert.match(code.witness, /revision\(s\) remain/,
    'retained ownership after a failed release must be reported');
});

test('a superseded authority singleton is its own reported outcome', () => {
  assert.match(code.witness, /rowCount === 0/,
    'a zero-match singleton delete must be detected, not averaged into success');
  assert.match(code.witness, /so it was superseded/);
  // The ledger and secret are keyed on this fixture's own revisions, so a
  // supersession does not stop them being released.
  const supersede = code.witness.indexOf('rowCount === 0');
  const ledger = code.witness.indexOf("DELETE FROM managed_connector_authority_revisions");
  assert.ok(ledger < supersede,
    'the owned ledger row must be released before supersession is evaluated');
});

test('child startup is inside the region that guarantees fixture cleanup', () => {
  const declare = code.witness.indexOf('let old: ReleasedApplication | undefined');
  const open = code.witness.indexOf('try {', declare);
  const start = code.witness.indexOf('old = await ReleasedApplication.start(');
  assert.ok(declare > 0, 'the handle must exist before the guarded region');
  assert.ok(open > declare && start > open,
    'startup must happen inside the try, so a throw still reaches f.end()');
  assert.equal(code.witness.includes('const old = await ReleasedApplication.start('), false,
    'startup must not sit between the fixture acquisition and the try');
  assert.match(code.witness, /if \(old !== undefined\) \{\s*\n\s*try \{\s*\n\s*await old\.stop\(\)/,
    'the finally must stop a child that was started and skip one that never was');
  const fin = code.witness.indexOf('await f.end()', start);
  assert.ok(fin > start, 'the fixture must still be released after the child is stopped');
});

test('a failure after the spawn kills the child it created', () => {
  const spawn = code.witness.indexOf('const application = new ReleasedApplication(child)');
  const kill = code.witness.indexOf("child.kill('SIGKILL')", spawn);
  const ret = code.witness.indexOf('return application', spawn);
  assert.ok(spawn > 0 && kill > spawn && kill < ret,
    'a throw during listener attachment must not leave a confined process with no handle');
});

test('the witness reads no port the workflow does not declare', () => {
  assert.equal(code.witness.includes('HAW70_WITNESS_HTTP_PORT'), false,
    'that name was never set by any step and silently defaulted onto the API port');
  for (const name of ['HAW70_WITNESS_API_PORT', 'HAW70_WITNESS_JWKS_PORT']) {
    assert.ok(code.witness.includes(name), `${name} must be read from the declared topology`);
    assert.ok(yamlCode.includes(name), `${name} must be declared by the workflow`);
  }
});

test('the generator cannot attempt an outbound update check inside the confinement', () => {
  const materializer = strip(read('scripts/haw70-released-app-materializer.mjs'));
  assert.match(materializer, /CHECKPOINT_DISABLE: '1'/,
    'the CLI suppresses its version check only when it detects CI, and this env drops CI');
  assert.match(materializer, /CI: 'true'/);
  const env = materializer.indexOf("DOTENV_CONFIG_PATH: '/dev/null'");
  const checkpoint = materializer.indexOf("CHECKPOINT_DISABLE: '1'");
  assert.ok(env > 0 && checkpoint > env,
    'the setting must be inside the closed generator environment, not elsewhere');
});

test('the probe is staged outside the tree it tests, bound to the reviewed bytes', () => {
  // If traversal into the checkout is exactly what is denied, a probe READ
  // from the checkout could not load either, and the step would report node's
  // module error instead of the verdict it exists to produce.
  assert.match(yamlCode, /sudo install -o haw70witness[\s\S]{0,160}?launch-boundary\.mjs/,
    'the probe must be staged into the witness-owned scratch');
  assert.match(yamlCode, /-m 0500/, 'the staged copy must not be writable by the witness');
  assert.match(yamlCode, /the staged probe does not match the reviewed source/,
    'the staged copy must be bound by hash to the source this commit carries');
  assert.match(yamlCode, /"\$\{node_bin\}" "\$\{scratch\}\/launch-boundary\.mjs"/,
    'the staged copy, not the in-tree path, is what runs');
  // Staging only works because the probe needs nothing from node_modules.
  const probe = read('scripts/haw70-witness-launch-boundary.mjs');
  const specifiers = [...probe.matchAll(/(?:^import .*? from|await import\()\s*'([^']+)'/gm)]
    .map((match) => match[1]);
  assert.ok(specifiers.length >= 3, 'the probe should have imports to check');
  for (const specifier of specifiers) {
    assert.ok(specifier.startsWith('node:'),
      `${specifier} is not a builtin, so the staged probe could not resolve it from /tmp`);
  }
});

test('the measurement and the witness pin the same released identity', () => {
  const literals = new Set(
    [...yamlCode.matchAll(/HAWKVIEW_HAW70_RELEASED_COMMIT=([0-9a-f]{40})/g)].map((m) => m[1]));
  assert.equal(literals.size, 1,
    `the boundary and the witness must validate one released commit, found ${[...literals].join(', ')}`);
  assert.equal((yamlCode.match(/HAWKVIEW_HAW70_RELEASED_COMMIT=[0-9a-f]{40}/g) ?? []).length, 2,
    'both the measurement and the witness must pin it explicitly');
});

test('the production image build can resolve everything the witness imports', () => {
  // A required check was red at 7d68888 and 2999785 for this and nothing else:
  // the image build runs the same `tsc -p tsconfig.json --noEmit` as CI, over
  // the same `src/**/*.ts` program, but the builder stage did not carry the
  // directory one file in that program reaches into. The dispatch runs never
  // showed it, because the witness failure suppressed the later step.
  const tsconfig = JSON.parse(read('tsconfig.json').replace(/^\s*\/\/.*$/gm, ''));
  assert.deepEqual(tsconfig.include, ['src/**/*.ts'],
    'the premise of this check is that the image typechecks exactly src/**/*.ts');
  const dockerfile = read('Dockerfile');
  const runtimeAt = dockerfile.indexOf('AS runtime');
  assert.ok(runtimeAt > 0);
  const builder = dockerfile.slice(0, runtimeAt);
  const runtime = dockerfile.slice(runtimeAt);
  const copied = new Set([...builder.matchAll(/^COPY\s+(.+?)\s+\.(?:\/\S*)?$/gm)]
    .flatMap((match) => match[1].split(/\s+/)));
  const escaping = [...code.witness.matchAll(/from '((?:\.\.\/)+)([^'/]+)\//g)]
    .filter((match) => match[1].length >= 6)
    .map((match) => match[2]);
  assert.ok(escaping.length > 0, 'the witness does reach outside src/, which is the whole point');
  for (const directory of new Set(escaping)) {
    assert.ok(copied.has(directory),
      `the witness imports from ${directory}/, so the image builder must copy it; copies: ${
        [...copied].join(', ')}`);
  }
  // And the fix must NOT be to ship test tooling: the runtime stage still takes
  // only the scripts it runs.
  const runtimeScripts = [...runtime.matchAll(/^COPY\s+(scripts\/\S+)/gm)].map((m) => m[1]);
  assert.deepEqual(runtimeScripts.sort(), [
    'scripts/prepare-geolite.mjs', 'scripts/scheduled-sync-trigger.mjs',
    'scripts/trigger-scheduled-sync.mjs',
  ], 'the runtime image must keep taking exactly the three scripts it executes');
  assert.equal(/^COPY\s+scripts\s/m.test(runtime), false,
    'the whole scripts directory must not be shipped in the runtime image');
});
