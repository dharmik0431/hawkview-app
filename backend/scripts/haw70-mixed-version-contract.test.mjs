import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { HAW70_WITNESS_SUITES } from './haw70-witness-launch-boundary.mjs';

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
/** The integrated rollout, revert and fleet sequel the same confined step runs. */
const sequel = read('src/tenants/tenant-health-rollout-revert.database-integration.test.ts');
const strip = (source) => source
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .split('\n').filter((line) => !/^\s*(\/\/|\*)/.test(line)).join('\n');
const startupLifecycle = read('scripts/haw70-startup-lifecycle.mjs');
const protocolClient = read('scripts/haw70-released-app-client.mjs');
const lifecycleControls = read('scripts/haw70-startup-lifecycle.test.mjs');
const code = {
  driver: strip(driver), witness: strip(witness), sequel: strip(sequel),
  lifecycle: strip(startupLifecycle), client: strip(protocolClient),
  tls: strip(read('scripts/haw70-loopback-tls.mjs')),
};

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
  // The seam refuses rather than reaching a provider: before a scenario is
  // declared it records and throws, and afterwards it answers only through
  // the compiled scenario's transport.
  assert.match(code.driver, /HAW70_GRAPH_RESPONSE_NOT_DECLARED:no-scenario:/);
  assert.match(code.driver, /return graphTransport\(url, suppliedToken, label, options\);/);
});

test('the witness calls only operations the driver still exports', () => {
  const exported = new Set([...code.driver.matchAll(/^\s{2}async ([a-zA-Z]+)\(/gm)].map((m) => m[1]));
  assert.ok(exported.size >= 6, `parsed ${exported.size} driver operations`);
  const called = new Set([...`${code.witness}\n${code.sequel}`.matchAll(/send\('([a-zA-Z]+)'/g)].map((m) => m[1]));
  // EACH SUITE ON ITS OWN, as before the sequel existed: the union below
  // must not let one suite's calls stand in for the other's.
  assert.ok([...code.witness.matchAll(/send\('([a-zA-Z]+)'/g)].length > 0,
    'the witness must drive the lifecycle through the line protocol');
  assert.ok([...code.sequel.matchAll(/send\('([a-zA-Z]+)'/g)].length > 0, 'and so must the sequel');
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
  // The sequence moved into the lifecycle contract, which is where it is now
  // also driven by executable controls rather than only read.
  assert.match(code.lifecycle, /if \(closed\) \{/, 'close must be idempotent');
  assert.match(code.lifecycle, /closeFailure = new Error/, 'the first failure must be preserved');
  assert.match(code.lifecycle, /HAW70_SHUTDOWN_INCOMPLETE/);
  assert.match(code.lifecycle, /if \(closeFailure !== null\) throw closeFailure/,
    'a repeat call must re-throw the first failure, not retry its way to success');
  // app.close() already runs the module destroy hooks; calling them again is
  // not independent drain evidence.
  assert.equal(/onModuleDestroy/.test(code.driver), false,
    'the pool is drained once, by app.close()');
  // The child must not exit 0 after a failed shutdown.
  assert.match(code.driver, /process\.exit\(70\)/);
  // The parent must not swallow it either, and must await a real close.
  assert.match(code.client, /if \(failure !== undefined\) throw failure/);
  assert.match(code.client, /once\('close'/);
  assert.equal(/catch\(\(\) => undefined\)[\s\S]{0,40}this\.#child\.stdin\.end/.test(code.client), false,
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

test('the Graph seam answers only the one compiled scenario, and refuses everything else by name', () => {
  // Run 47011182141: a longest-prefix list of JSON bodies left 22 of a full
  // pass's requests undeclared. The seam now has no matcher of its own, no
  // response of its own and no default: it compiles the declared scenario
  // once and delegates every request to the engine's ledger and transport,
  // whose matcher, serializer and refusals haw70-graph-scenario.test.mjs drives.
  for (const gone of [/state\.graphPayload/, /graphResponses/, /matchGraphResponse/, /entry\.prefix/,
    /declareGraphResponses/, /state\.unmapped/, /new Response\(/]) {
    assert.equal(gone.test(code.driver), false, `the driver must not keep ${gone}`);
  }
  assert.match(code.driver, /from '\.\/haw70-graph-scenario\.mjs'/);
  assert.match(code.driver, /const compiled = compileHaw70GraphScenario\(scenario\);/,
    'an incoherent scenario fails at declaration, before any request');
  assert.match(code.driver, /if \(graphLedger\) throw new Error\('the graph scenario is declared once'\)/);
  assert.match(code.driver, /graphTransport = createHaw70GraphTransport\(\{\s*ledger: graphLedger, token: state\.graph\.token, released: state\.graph\.errorPath,/);
  // The released error path comes from the application's own module
  // instances, so a declared failure is thrown as the collector throws it.
  assert.match(code.driver, /MicrosoftGraphCollectionError: sync\.MicrosoftGraphCollectionError/);
  assert.match(code.driver, /readGraphOperationalError: sync\.readGraphOperationalError/);
  assert.match(code.driver, /assertTenantVisitLifecycleActive: visit\.assertTenantVisitLifecycleActive/);
  // A request before the scenario is declared is recorded, then refused.
  assert.match(code.driver, /state\.beforeScenario\.push\(/);
  for (const operation of ['declareGraphScenario', 'enterGraphPhase', 'graphPhaseReport', 'graphActivity']) {
    assert.match(code.driver, new RegExp(`^\\s{2}async ${operation}\\(`, 'm'), `${operation} is a driver operation`);
  }
});

test('owned before listen, close is shared, and confinement is retained through termination', () => {
  const owned = code.driver.indexOf("adopt('nest-app'");
  const listen = code.driver.indexOf('app.listen(topology.apiPort');
  assert.ok(owned > 0 && listen > owned,
    'a listen failure must still leave the application owned and closable');
  assert.match(code.lifecycle, /if \(closingPromise !== null\)/, 'concurrent shutdowns share one close');
  // Observation must be RETAINED through termination. Restoring the transports
  // after a failed or timed-out close would hand a possibly-live application
  // its network back exactly when the boundary matters most.
  assert.match(code.lifecycle,
    /if \(problems\.length === 0\) \{\s*\n\s*const problem = await bounded\('observer restore'/,
    'the observer is restored ONLY after a clean close');
  assert.match(code.lifecycle, /observerRestored: restoreObserved === true/,
    'and the response must say whether it was actually restored');
  // Asserted against the RAW source, because the rationale lives in a comment
  // and the stripped view deliberately drops comments.
  assert.match(startupLifecycle, /RESTORED LAST, AND ONLY ON A PROVED DRAIN/);
  assert.equal(/await bounded\('observer restore'[\s\S]{0,40}\n\s*finish\(\)/.test(code.lifecycle), false,
    'the restore must not be unconditional');
});

test('the PostgreSQL fixture client is closed independently of the child', () => {
  // THE CLEANUP THAT WAS ACTUALLY MEANT. `f.end()` sat after `old.stop()` in
  // one finally block, so a throwing stop skipped it and leaked the fixture
  // connection. Each is now closed on its own.
  const finallyBlock = /\} finally \{([\s\S]*?)\n  \}\)/.exec(code.witness)?.[1] ?? '';
  // THE WHOLE FINALLY IS ONE CALL into the client, whose wiring the executed
  // `finish:` controls drive. Nothing in the witness can throw before it, so
  // no evidence step can skip a cleanup or replace the primary.
  assert.match(finallyBlock.trim(), new RegExp('^await finishHaw70Witness\\(\\{\\s*app: old,\\s*primary,'
    + '\\s*diagnostic: \\(line\\) => context\\.diagnostic\\(line\\),'
    + '\\s*secrets: \\[schedulerSecret, \\.\\.\\.f\\.identifiers\\(\\)\\],'
    + "\\s*cleanups: \\[\\{ label: 'fixture end', run: \\(\\) => f\\.end\\(\\) \\}\\],"
    + '\\s*outboundTimeoutMs: 5_000,\\s*\\}\\)\\s*\\}$'),
  'the finally must be exactly the one finish call, with the fixture end as its cleanup');
  // Both closes are settled together, each run whatever the other did, the
  // child stop first.
  assert.match(code.client,
    /return settleHaw70Witness\(\{ primary, secrets: scrub, cleanups: \[haw70StopCleanup\(app, emit\), \.\.\.cleanups\] \}\)/,
    'the child stop is the client cleanup that reports the observed close, and the given cleanups follow it');
  assert.match(code.client, /label: 'released application stop',/);
});

test('the primary failure is kept beside every cleanup failure, never replaced', () => {
  // Run 46986892168's verdict read "refused shutdown" because the finally threw
  // the stop failure over the ready failure, and a fixture-end failure was
  // dropped whenever the stop had already failed.
  assert.match(code.witness, /\} catch \(error\) \{[\s\S]{0,200}primary = \{ error \}\s*\n\s*\} finally \{/,
    'the scenario failure must be captured, not left to be replaced');
  assert.equal(/stopFailure/.test(code.witness), false, 'no single slot may hold the one failure reported');
  assert.equal(/throw stopFailure/.test(code.witness), false);
  assert.match(code.witness, /secrets: \[schedulerSecret, \.\.\.f\.identifiers\(\)\]/,
    'the report scrubs the secret, the subjects and the session ids the witness holds');
  assert.match(code.client, /if \(primary !== undefined\) throw primary\.error/,
    'a primary alone is re-thrown as itself');
  assert.match(code.client, /the primary first, then every cleanup failure in order/);
});

test('the witness declares the one scenario and checks every pass by phase', () => {
  assert.equal(/declareGraphResponses|unmapped/.test(code.witness), false, 'the prefix list is gone');
  assert.match(code.witness, /from '\.\.\/\.\.\/scripts\/haw70-graph-scenario\.mjs'/);
  assert.match(code.witness, /const graph = buildHaw70WitnessScenario\(\{ microsoftTenantId: f\.microsoftTenantId,/);
  assert.match(code.witness, /send\('declareGraphScenario', \{ scenario: graph\.scenario \}\)/);
  // Every phase is entered, then verified whole: the exact aggregate, the
  // phase's Graph accounting, the declared resource outcomes.
  for (const phase of ['admission', 'held-commit', 'held-rollback', 'after-revert']) {
    assert.match(code.witness, new RegExp(`send\\('enterGraphPhase', \\{ phase: '${phase}' \\}\\)`), phase);
    assert.match(code.witness, new RegExp(`await verifyPass\\('${phase}', `), phase);
  }
  assert.match(code.witness, /assert\.deepEqual\(counts, EXPECTED_PASS_SUMMARY,/);
  assert.match(code.witness, /const EXPECTED_PASS_SUMMARY = \{ due: 1, succeeded: 0, partial: 1, failed: 0, skipped: 0 \}/);
  assert.match(code.witness, /assert\.deepEqual\(report\.refusals, \[\],/);
  assert.match(code.witness, /assert\.deepEqual\(report\.missing, \[\],/);
  assert.match(code.witness, /assert\.deepEqual\(haw70StateMismatches\(compiled, phase, states, baseline\), \[\],/);
  assert.equal(/const stateMismatches =/.test(code.witness), false,
    'one state oracle, shared with the offline controls that run it against the released writes');
  assert.match(code.witness, /assert\.equal\(activity\.tokenMismatches, 0,/);
  assert.match(code.witness, /assert\.deepEqual\(outbound\.denied, \[\],/);
});

test('the licence oracle is by value in every phase, and the rollback retains the prior success', () => {
  // A count stays one whether the rolled-back upsert committed or not; the
  // per-phase values cannot.
  assert.equal(/licencesBefore|licenseCount\(\), licencesBefore/.test(code.witness), false,
    'the count-only rollback oracle is gone');
  // Bound WITH the assertion verb, at the start of a statement line: the
  // call alone survives a weakened verb (notStrictEqual never fails against
  // a fresh []) or being moved into a trailing comment.
  const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const [phase, call] of [['admission', 'licence(afterAdmission.rows'], ['held-commit', 'licence(afterCommit.rows'],
    ['held-commit', 'licence(afterRollback.rows'], ['after-revert', 'licence(afterLater.rows']]) {
    assert.match(code.witness, new RegExp(`^\\s*assert\\.deepEqual\\(${escape(call)}, '${phase}'\\), \\[\\],`, 'm'),
      `${call} must be asserted equal to the ${phase} values`);
  }
  assert.match(code.witness, /^\s*assert\.notDeepEqual\(licence\(afterRollback\.rows, 'held-rollback'\), \[\],/m);
  assert.match(code.witness, /^\s*assert\.deepEqual\(licence\(duringCommit\.rows, 'admission'\), \[\],/m,
    'the held, uncommitted write is invisible to the separate session');
  assert.match(code.witness, /assert\.equal\(outer\.last_error_code, HAW70_ROLLBACK_REASON_CODE\)/);
  assert.match(code.witness, /assert\.equal\(outer\.consecutive_failures, 1\)/);
  assert.match(code.witness, /the prior lastSuccessfulAt is retained after the failure/);
  // The retained success is compared with the value read in the rollback
  // phase BEFORE its hold is armed -- not with a read taken after it.
  assert.match(code.witness,
    /assert\.equal\(outer\.last_successful_at\?\.getTime\(\), beforeRollback\.state\?\.last_successful_at\?\.getTime\(\),/);
  const rollbackPhase = code.witness.indexOf("send('enterGraphPhase', { phase: 'held-rollback' })");
  const rollbackBaseline = code.witness.indexOf('const beforeRollback = await licenceEvidence()');
  const rollbackArm = code.witness.indexOf("send('armHold'", rollbackPhase);
  assert.ok(rollbackPhase > 0 && rollbackBaseline > rollbackPhase && rollbackArm > rollbackBaseline,
    'the rollback baseline is read after the phase is entered and before the hold is armed');
  // The read during the held commit is taken while the hold is parked: after
  // it parks, before it is released.
  const parkedAt = code.witness.indexOf("send('awaitHoldParked'");
  const duringAt = code.witness.indexOf('const duringCommit = await licenceEvidence()');
  const releasedAt = code.witness.indexOf("send('releaseHold', { outcome: 'commit' })");
  assert.ok(parkedAt > 0 && duringAt > parkedAt && releasedAt > duringAt,
    'the during-commit read sits between the park and the release');
  assert.match(code.witness, /assert\.notEqual\(observerPid, parked\.parked\.sessionPid,/);
  assert.match(code.witness, /assert\.notEqual\(observerPid, parkedForRollback\.parked\.sessionPid,/);
  // NOT asserted, by instruction: the global authority revision is free to
  // move on the rollback pass, because other resources commit in it.
  assert.equal(/source_revision[^\n]*rollback|rollback[^\n]*source_revision/i.test(code.witness), false);
  const rollbackSlice = code.witness.slice(code.witness.indexOf("send('enterGraphPhase', { phase: 'held-rollback' })"),
    code.witness.indexOf("send('enterGraphPhase', { phase: 'after-revert' })"));
  assert.ok(rollbackSlice.length > 0, 'the rollback phase is bounded by the next phase');
  assert.equal(/source_revision|authority\(/.test(rollbackSlice), false,
    'nothing in the rollback phase asserts on the global authority revision');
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
  assert.match(workflow, /HAW70_WITNESS_CANDIDATE_API_PORT=38082/);
  assert.match(workflow, /HAW70_WITNESS_TLS_PORT=38083/);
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
  assert.match(code.client, /child\.once\('close'/);
  assert.match(code.client, /child\.once\('error'/);
  assert.match(code.client, /this\.exit = this\.#exitRecord\(/,
    'the outcome is recorded whenever it happens');
  assert.match(code.client, /if \(this\.exit === undefined\)/, 'a closed child is not asked to shut down');
  assert.match(code.client, /kill\('SIGTERM'\)[\s\S]{0,200}kill\('SIGKILL'\)/,
    'terminate, then kill, then wait for the actual close');
  assert.match(code.client, /never closed within its bound/);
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
  assert.match(code.client, /has already closed/);
  assert.match(code.client, /input is closed, so \$\{op\} cannot be sent/);
  assert.match(code.client, /if \(this\.spawnError !== undefined\) return Promise\.reject/);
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

test('every relation the sequel names exists, or is a catalog it only reads', () => {
  const named = new Set();
  for (const match of code.sequel.matchAll(/\b(?:FROM|INTO|UPDATE|DELETE FROM|JOIN)\s+([a-z_][a-z0-9_]*)/g)) {
    named.add(match[1]);
  }
  assert.ok(named.size > 0, 'the sequel reads and writes its fixture through SQL');
  // NOT SCHEMA TABLES, each named for what it is: catalogs and the migration
  // ledger it reads to prove the revert changed nothing, a set-returning
  // function, and the one CTE its fleet noise selects from.
  const readOnly = new Set(['pg_stat_activity', 'pg_sequences', 'pg_proc', 'pg_constraint', 'pg_class', 'pg_indexes',
    'pg_views', 'pg_trigger', 'pg_type', 'pg_enum', 'information_schema', '_prisma_migrations']);
  const local = new Set(['generate_series', 'chosen']);
  const unknown = [...named].filter((table) => !mappedTables.has(table) && !readOnly.has(table) && !local.has(table));
  assert.deepEqual(unknown, [], `the sequel names relations that are not in the schema: ${unknown.join(', ')}`);
  for (const ledger of readOnly) {
    assert.equal(new RegExp(`\\b(?:INTO|UPDATE|DELETE FROM|TRUNCATE)\\s+${ledger}\\b`).test(code.sequel), false,
      `the sequel must never write ${ledger}`);
  }
  assert.ok(named.has('_prisma_migrations'), 'the revert reads the migration ledger it claims is unchanged');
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
  // BOTH suites, relative, in the order the launch-boundary probe measured
  // them: the invocation names exactly HAW70_WITNESS_SUITES and ends there.
  const invocation = /--import tsx --test --test-concurrency=1 \\\n((?:\s+src\/[^\s"\\]+\.test\.ts(?: \\\n)?)+)"/
    .exec(yamlCode);
  assert.ok(invocation, 'the suite path must stay relative to the pinned directory');
  const invoked = invocation[1].split(/[\s\\]+/).filter(Boolean);
  assert.deepEqual(invoked, [...HAW70_WITNESS_SUITES],
    'the confined invocation runs exactly the suites the probe measured, relative and in order');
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
  const declare = code.witness.indexOf('let old: Haw70ReleasedAppClient | undefined');
  const open = code.witness.indexOf('try {', declare);
  const start = code.witness.indexOf('old = await Haw70ReleasedAppClient.start(');
  assert.ok(declare > 0, 'the handle must exist before the guarded region');
  assert.ok(open > declare && start > open,
    'startup must happen inside the try, so a throw still reaches f.end()');
  assert.equal(code.witness.includes('const old = await Haw70ReleasedAppClient.start('), false,
    'startup must not sit between the fixture acquisition and the try');
  assert.match(code.client,
    /if \(app === undefined\) return\s*\n\s*try \{\s*\n\s*const drain = await app\.stop\(\)/,
    'the stop cleanup must stop a child that was started and skip one that never was');
  assert.match(code.client,
    /\} finally \{\s*\n\s*emit\(\(\) => \(app\.exit === undefined \? 'child close: not observed'/,
    'the observed close must be reported whether or not the drain was proved, through the wrapped sink');
  // AND THE EVIDENCE COMES FIRST. Emitting it after the close would lose the
  // liveness and the last phase of the child whose silence is being explained.
  // Run 46969192306's timeout carried neither: by the 4ed4534 source, its child
  // emitted no phase markers and its timeout message named only the command.
  const finish = code.client.indexOf('export async function finishHaw70Witness(');
  const evidenceAt = code.client.indexOf('describeHaw70ChildEvidence(app, scrub)', finish);
  const outboundAt = code.client.indexOf('collectHaw70OutboundSummary(app,', finish);
  const stopAt = code.client.indexOf('haw70StopCleanup(app, emit)', finish);
  assert.ok(finish > 0 && evidenceAt > finish, 'the finish must read the client evidence');
  assert.ok(evidenceAt < outboundAt && outboundAt < stopAt,
    'the evidence and the outbound attempts must be emitted before anything is closed');
  assert.ok(code.witness.indexOf("cleanups: [{ label: 'fixture end', run: () => f.end() }]", start) > start,
    'the fixture must still be released, after the child is stopped');
});

test('a failure after the spawn kills the child it created', () => {
  const spawn = code.client.indexOf('const application = new Haw70ReleasedAppClient(child');
  const kill = code.client.indexOf("child.kill('SIGKILL')", spawn);
  const ret = code.client.indexOf('return application', spawn);
  assert.ok(spawn > 0 && kill > spawn && kill < ret,
    'a throw during listener attachment must not leave a confined process with no handle');
});

test('the witness reads no port the workflow does not declare', () => {
  assert.equal(code.witness.includes('HAW70_WITNESS_HTTP_PORT'), false,
    'that name was never set by any step and silently defaulted onto the API port');
  // EVERY PORT NAME the witness or the driver reads is one of the four
  // declared, and each is declared at all four places: the egress step's env,
  // its accept loop, its positive-control loop and the confined invocation --
  // with the same value at the step env and the invocation. A port the
  // policy does not accept could only fail inside the witness; a port the
  // policy accepts but nothing reads would be a widening for nothing.
  const names = ['HAW70_WITNESS_API_PORT', 'HAW70_WITNESS_JWKS_PORT',
    'HAW70_WITNESS_CANDIDATE_API_PORT', 'HAW70_WITNESS_TLS_PORT'];
  // THE READERS are both suites the confined step runs, the driver, and the
  // loopback TLS module that resolves the whole topology by name.
  const readers = { witness: code.witness, sequel: code.sequel, driver: code.driver, tls: code.tls };
  const readNames = new Set(Object.values(readers).flatMap((source) =>
    [...source.matchAll(/HAW70_WITNESS_[A-Z_]*PORT\b/g)].map((match) => match[0])));
  assert.deepEqual([...readNames].sort(), [...names].sort(), 'the readers read exactly the declared ports');
  const loops = [...yamlCode.matchAll(/for declared in ([^;]+); do/g)].map((match) => match[1]);
  assert.equal(loops.length, 2, 'one accept loop and one positive-control loop');
  const declaredNames = new Set([...yamlCode.matchAll(/HAW70_WITNESS_[A-Z_]*PORT\b/g)].map((match) => match[0]));
  assert.deepEqual([...declaredNames].sort(), [...names].sort(), 'the workflow declares no other witness port');
  // AND EACH SUITE READS ITS OWN PORTS ITSELF, as the inherited check
  // required of the witness: the union above must not let the driver or the
  // TLS module stand in for a suite that stopped reading its topology.
  const ownPorts = {
    witness: ['HAW70_WITNESS_API_PORT', 'HAW70_WITNESS_JWKS_PORT'],
    sequel: ['HAW70_WITNESS_API_PORT', 'HAW70_WITNESS_CANDIDATE_API_PORT'],
  };
  for (const [suite, own] of Object.entries(ownPorts)) {
    for (const name of own) {
      assert.ok(readers[suite].includes(name), `the ${suite} must read ${name} from the declared topology itself`);
    }
  }
  for (const name of names) {
    assert.ok(Object.values(readers).some((source) => source.includes(name)),
      `${name} must be read from the declared topology`);
    const stepValue = new RegExp(`${name}: '(\\d+)'`).exec(yamlCode)?.[1];
    const invocationValue = new RegExp(`${name}=(\\d+)`).exec(yamlCode)?.[1];
    assert.ok(stepValue, `${name} must be declared in the egress step env`);
    assert.equal(invocationValue, stepValue, `${name} must reach the confined invocation with the same value`);
    for (const loop of loops) assert.ok(loop.includes(`\${${name}}`), `${name} must be in both port loops`);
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

// ===========================================================================
// THE STARTUP/SHUTDOWN OWNERSHIP CONTRACT.
//
// Run 46969192306 timed out on `ready` and reported that timeout (measured).
// By control-flow inference and the old source, the parent's `stop()` then
// returned normally, after a shutdown that answered `drained: true` and
// restored the transport observer without joining `construct()`; the
// startup's actual state at that moment was not measured. These are source
// bindings; the executable controls in `haw70-startup-lifecycle.test.mjs`
// drive the same code.
// ===========================================================================

test('every startup acquisition goes through one funnel, and nothing else can own', () => {
  // The two closable resources are adopted, and the listener is sealed.
  assert.match(code.driver, /adopt\('jwks-server',/);
  assert.match(code.driver, /adopt\('nest-app',/);
  assert.match(code.driver, /undoIfClosing\('http-listener',/);
  // `adopt` either registers or hands the resource back to its acquirer to
  // close. There is no third branch and no way round it.
  assert.match(code.lifecycle, /const adopt = \(kind, resource, closer\) => \{[\s\S]{0,400}?undoIfClosing\(kind, \(\) => closer\(resource\)\)[\s\S]{0,200}?owned\.push/,
    'adopt must consult the late path before it can register anything');
  assert.match(code.lifecycle, /was undone by its acquirer, not adopted/);
  // And the driver must not close either resource behind the registry's back.
  const closers = code.driver.match(/\.close\(/g) ?? [];
  assert.ok(closers.length > 0);
  for (const stray of [/state\.app\.close\(/, /state\.identity\?\.jwksServer\.close\(/]) {
    assert.equal(stray.test(code.driver), false,
      'the driver must not close an owned resource outside its registered closer');
  }
});

test('shutdown joins the startup before it closes or restores anything', () => {
  const join_ = code.lifecycle.indexOf('const joined = await joinInflight(bounds.join)');
  const closeLoop = code.lifecycle.indexOf('for (const entry of [...owned].reverse())');
  const restore = code.lifecycle.indexOf("await bounded('observer restore'");
  assert.ok(join_ > 0, 'the shutdown must join the in-flight startup');
  assert.ok(join_ < closeLoop, 'the join must precede the closes');
  assert.ok(closeLoop < restore, 'the restore must follow every close');
  assert.match(code.lifecycle, /startup not joined/,
    'an unjoined startup must be named as a problem');
  // REVERSE ALLOCATION ORDER, so a listener is released before its application.
  assert.match(code.lifecycle, /\[\.\.\.owned\]\.reverse\(\)/);
  // A drain that cannot be proved must FAIL rather than answer drained.
  assert.match(code.lifecycle, /if \(problems\.length > 0\) \{[\s\S]{0,200}?throw closeFailure/);
  assert.equal(/drained: true[\s\S]{0,80}joinedStartup: joined\.joined/.test(code.lifecycle), false,
    'drained must never be reported alongside an unproved join');
});

test('a fired bound reports but does not cancel, so the work stays tracked', () => {
  // Nothing cancels a promise. Every phase and the startup itself are tracked,
  // and the join awaits those tracked promises rather than the raced ones.
  assert.match(code.lifecycle, /track\(name, work\)/);
  assert.match(code.lifecycle, /track\('startup', work\)/);
  assert.match(code.lifecycle, /Promise\.allSettled\(pending\.map\(\(entry\) => entry\.promise\)\)/);
  assert.match(startupLifecycle, /JOIN, never race-and-forget/);
  // A phase whose bound fired must stop any LATER phase from acquiring more.
  assert.match(code.lifecycle, /if \(exceeded && abandonedReason === null\) abandonedReason = `phase-exceeded:\$\{name\}`/);
  assert.match(code.lifecycle, /const assertAcquirable = \(phase\) => \{[\s\S]{0,400}?abandonedReason !== null/);
});

test('ready is answered only by a listening application with its providers', () => {
  const listen = code.driver.indexOf("lifecycle.phase('listen'");
  const providers = code.driver.indexOf("lifecycle.phase('providers'");
  const refuse = code.driver.indexOf('ready refused:');
  const answer = code.driver.indexOf('listening: true');
  assert.ok(listen > 0 && providers > listen, 'providers are acquired after the listen');
  assert.ok(refuse > providers && answer > refuse,
    'the truthful-ready check must sit between the last phase and the answer');
  assert.match(code.driver, /providersAcquired: \['prisma', 'sync'\]/);
  // And the parent checks it rather than trusting the label.
  assert.match(code.witness, /assert\.equal\(ready\.listening, true/);
  assert.match(code.witness, /assert\.deepEqual\(ready\.providersAcquired, \['prisma', 'sync'\]\)/);
  // A startup that finishes DURING a shutdown must not be reported as ready.
  assert.match(code.lifecycle, /reason: 'late-ready'/);
  assert.match(code.lifecycle, /startup completed after shutdown began, so ready is not reported/);
});

test('the marker vocabulary is fixed, and the parent refuses anything outside it', () => {
  // Fixed names, integers and milliseconds. Nothing else can be emitted, so no
  // caller can route a token or a fixture row into a progress marker.
  assert.match(code.lifecycle, /export const HAW70_STARTUP_PHASES = Object\.freeze\(\[/);
  assert.match(code.lifecycle, /export const HAW70_LIFECYCLE_EVENTS = Object\.freeze\(\[/);
  assert.match(code.lifecycle, /if \(!HAW70_LIFECYCLE_EVENTS\.includes\(event\)\) throw new Error/);
  assert.match(code.lifecycle, /if \(!PHASE_SET\.has\(name\)\) throw new Error\(`unknown startup phase/);
  assert.match(code.lifecycle, /if \(!RESOURCE_SET\.has\(kind\)\) throw new Error\(`unknown resource kind/);
  // The parent validates every field and drops the message otherwise.
  assert.match(code.client, /export function readHaw70Marker\(message\)/);
  assert.match(code.client, /if \(!EVENTS\.has\(message\.event\)\) return null/);
  assert.match(code.client, /if \(!PHASES\.has\(message\.phase\)\) return null/);
  assert.match(code.client, /if \(!KINDS\.has\(message\.kind\)\) return null/);
  assert.match(code.client, /if \(!Number\.isFinite\(message\[field\]\)\) return null/);
  // The driver's emitter spreads a lifecycle event and adds nothing of its own.
  assert.match(code.driver,
    /emit: \(event\) => out\(\{ haw70: 'lifecycle', request: markerRequest, \.\.\.event \}\)/);
});

test('every byte of child output leaves through the instance redaction', () => {
  // A secret handed to the client is scrubbed by IDENTITY, because no pattern
  // can recognise an arbitrary opaque string as sensitive.
  assert.match(code.client, /text = text\.split\(secret\)\.join\('\[redacted-known-secret\]'\)/);
  assert.match(code.client,
    /new Haw70ReleasedAppClient\(child, now, \[schedulerSecret, \.\.\.secrets\]\)/);
  // Nothing inside the class may call the bare function: the scrub list would
  // not be applied.
  const body = code.client.slice(code.client.indexOf('export class Haw70ReleasedAppClient'));
  const bare = body.match(/(?<!function )\bredactHaw70Text\(/g) ?? [];
  assert.equal(bare.length, 1, 'only #redact may call the module-level redaction');
  for (const field of ['stderrTail: this.#redact', 'const redacted = this.#redact']) {
    assert.ok(body.includes(field), `${field} must go through the instance redaction`);
  }
  // Bearer must be matched BEFORE the keyword rule, or the token survives.
  const bearer = code.client.search(/\[\/\\bBearer/);
  const keyword = code.client.search(/authorization\|bearer\|password/);
  assert.ok(bearer > 0 && bearer < keyword,
    'the keyword rule consumes the separator and leaves the token behind');
});

test('the parent bounds are unchanged, and the child bounds fit inside them', () => {
  // NO TIMEOUT INFLATION. A longer parent bound would hide the stall instead of
  // localising it, so the child was tightened and the parent was not touched.
  assert.match(code.lifecycle, /readyTimeoutMs: 120_000/);
  assert.match(code.lifecycle, /shutdownTimeoutMs: 60_000/);
  assert.match(code.lifecycle, /export const HAW70_DEFAULT_BOUNDS = Object\.freeze\(\{/);
  // The arithmetic is checked, not remembered, and it is checked AT LOAD.
  assert.match(code.lifecycle, /export function haw70ShutdownWorstCaseMs/);
  assert.match(code.lifecycle, /export function assertHaw70BoundsFitParent/);
  assert.match(code.driver, /assertHaw70BoundsFitParent\(HAW70_PARENT_BOUNDS\);/);
  const bounds = startupLifecycle.match(/startup: (\d+_?\d*),/);
  assert.ok(bounds, 'the startup bound must be declared');
  assert.ok(Number(bounds[1].replace(/_/g, '')) < 120_000,
    'the child must fail before the parent reports an anonymous timeout');
});

test('the command protocol stays concurrent, so a held transaction stays parked', () => {
  // DELIBERATELY NOT SERIALIZED. A parked transaction must remain parked while
  // the parent issues further commands; a protocol-wide mutex would deadlock
  // the overlap scenario this witness exists to observe.
  assert.match(driver, /Deliberately concurrent/);
  assert.match(code.driver,
    /Promise\.resolve\(\)\s*\n?\s*\.then\(\(\) => handler\(command\)\)/,
    'each command must be dispatched without waiting for the previous one');
  assert.equal(/await (?:queue|mutex|inFlight|previous)/.test(code.driver), false,
    'the dispatcher must not serialize the protocol');
  assert.match(startupLifecycle, /WHAT IS DELIBERATELY NOT SERIALIZED/);
  // The hold's own park-and-wait is untouched.
  assert.match(code.driver, /await hold\.promise;/);
  assert.match(code.driver, /hold\.announceParked\(\);/);
});

test('the timeout rejection carries the phase, liveness, write outcome and tails', () => {
  // THE OLD REJECTION WAS THE OP NAME AND THE BOUND, AND NOTHING ELSE.
  const timeout = code.client.indexOf('did not answer ${op} within ${timeoutMs} ms');
  assert.ok(timeout > 0);
  // The timeout settles through the one funnel, and the funnel renders the
  // same evidence as every other failure.
  assert.match(code.client, /setTimeout\(\(\) => this\.#rejectPending\(id,\s*`released application did not answer/,
    'the timeout must settle through the one funnel');
  assert.match(code.client, /waiter\.reject\(this\.#failure\(headline, waiter\.op, waiter\.sentAt\)\)/,
    'the funnel must render the same evidence as every other failure');
  for (const field of ['last phase marker:', 'child: pid', 'command writes:',
    'non-protocol stdout (redacted):', 'stderr (redacted tail):']) {
    assert.ok(code.client.includes(field), `the failure rendering omits ${field}`);
  }
  assert.match(code.client, /error\.evidence = evidence/, 'the evidence must be machine-readable too');
  // Non-protocol output is retained rather than dropped by a bare catch.
  assert.match(code.client, /this\.#counts\.unparsable \+= 1/);
  assert.match(code.client, /this\.#counts\.unmatched \+= 1/);
  assert.equal(/catch \{ return \}/.test(code.client), false,
    'a line the protocol did not expect is exactly what a stall looks like');
  // The command write's own outcome is a different fact from a silent child,
  // and backpressure is a different fact from a failed write.
  assert.match(code.client, /const flowing = this\.#child\.stdin\.write\(/);
  assert.match(code.client, /flowing === false \? 'backpressure' : 'buffered'/);
  // THE PROTOCOL BOUNDARY. The envelope is validated before any field is read,
  // a refusal leaves through redaction, and one funnel settles each command.
  const envelopeAt = code.client.indexOf('const envelope = readHaw70Envelope(message)');
  assert.ok(envelopeAt > 0 && envelopeAt < code.client.indexOf('this.#pending.get(envelope.id)'),
    'the envelope must be validated before the pending lookup');
  assert.equal(/message\.id/.test(code.client.slice(code.client.indexOf('#receive(line)'))), false,
    'no field of an unvalidated message may be read');
  assert.equal(/new Error\(String\(message\.error\)\)/.test(code.client), false,
    'raw child error text must not become a rejection');
  assert.match(code.client, /refused \$\{waiter\.op\}: \$\{this\.#redact\(envelope\.error, 240\)\}/);
  assert.match(code.client, /child\.stdin\.on\('error'/, 'an unlistened stream error crashes the parent');
  assert.equal((code.client.match(/waiter\.reject\(/g) ?? []).length, 1,
    'every rejection must go through the one funnel');
});

test('the executed startup controls are present and drive the real modules', () => {
  // A source contract cannot observe a race. These bind the existence of the
  // controls that do, and that they import the production modules rather than
  // a replica of them.
  assert.match(lifecycleControls, /from '\.\/haw70-startup-lifecycle\.mjs'/);
  assert.match(lifecycleControls, /from '\.\/haw70-released-app-client\.mjs'/);
  assert.equal(/class Haw70ReleasedAppClient/.test(lifecycleControls), false,
    'the controls must not re-implement the client they are meant to exercise');
  for (const control of [
    'a startup still running cannot be called drained, and the observer is retained',
    'a startup that settles inside the join bound is joined, then closed, then restored',
    'a phase that outruns its bound names itself, and no later phase may acquire',
    'the whole-startup bound names the phase that was running when it fired',
    'an acquisition after a completed shutdown is closed on the spot and refused',
    'two concurrent shutdowns run the sequence once; the repeat says so',
    'a close that fails is preserved and re-thrown on every later call',
    'a parked hold is released before the join, and still reported as a problem',
    'the ready timeout carries the phase, the liveness, the write and the tails',
    'unparsable and unmatched child output is counted and retained, never dropped',
    'the secret the client is given never reaches its evidence',
    'a null, primitive, array or malformed envelope is stray output and settles nothing',
    'a refusal is redacted and bounded, including the secrets the client was given',
    'a write that throws settles its command at once, exactly once',
    'an errored write callback settles its command once, whichever event wins the race',
    'backpressure is not a failure: the command stays queued and is answered',
    'the input stream error event is recorded, never thrown',
    'cleanup ownership: nothing failed, so every cleanup runs and nothing is thrown',
    'cleanup ownership: a primary failure alone is re-thrown as itself, after every cleanup ran',
    'cleanup ownership: a cleanup failure alone is reported, and the later cleanup still ran',
    'cleanup ownership: primary, child stop and fixture end all fail, and all three are reported',
    'cleanup ownership: a long primary keeps its headline AND its tail beside a cleanup failure',
    'stop cleanup: a refused drain still reports the close it observed, beside the primary',
    'stop cleanup: a clean drain reports the drain and then the close',
    'stop cleanup: no close observed is said so, and a child never started is skipped',
    'auth evidence names every released refusal, on status and exact message',
    'auth evidence never prints an accepted body, a token, a subject or a session id',
    'auth evidence redacts the WHOLE value before any cut, so no known value straddles a bound',
    'auth evidence describes a non-JSON body, and every field is bounded at both ends',
    'auth evidence is total: unreadable fields print as their kind, and nothing throws',
    "outbound evidence: totals, then each denied attempt, from the child\\'s own record",
    'outbound evidence: bounded by count and by length, and redacted',
    'outbound evidence never throws: timeout, refusal, close, malformed or unreadable reply, a throwing client',
    'finish: a malformed reply cannot replace the primary or skip either cleanup',
    'finish: a failing sink and an unreadable evidence record change nothing that is decided',
    'finish: with no primary, no outbound command is sent and a clean drain returns',
    'finish: primary, a refused drain and a failed fixture end are all reported, primary first',
    'stop cleanup: a failing sink can neither replace the stop failure nor fail a clean drain',
    'settle: any thrown value is described without being asked for its text',
    'child evidence: the witness lines, redacted by identity, and a fixed line when unreadable',
    'outbound evidence: the tally names at most HAW70_TALLY_KINDS transports, then counts the rest',
    'redaction: text longer than HAW70_REDACTABLE is refused whole, and no part of it is printed',
    'identifiers the client is STARTED with are scrubbed before its cuts: stray, stderr, failure, finish',
    'stderr retention never starts mid-line, so a flood cannot leave a fragment at the cut',
    'sessions: an id is recorded as owned BEFORE it is returned, and only as a UUID pair',
    'sessions: a proved release deletes and counts exactly the owned pairs, then clears them',
    'sessions: a failed delete, a failed count or remaining rows keep ownership, and every failure is returned',
    'sessions: a key that is not a UUID pair stops the release before anything is sent',
  ]) {
    assert.ok(lifecycleControls.includes(`test('${control}'`), `the control ${control} is missing`);
  }
  // And at least one negative control, so the assertions above are known to be
  // able to fail.
  assert.ok(lifecycleControls.includes("test('NEGATIVE CONTROL"),
    'a suite with no negative control cannot show that it discriminates');
});

// ===========================================================================
// THE AUTH EVIDENCE AND THE IDENTITY FIXTURE, bound to the witness source. The
// executed controls drive the client helpers; these bind that the witness
// actually uses them, and that its expected outcomes did not move.
// ===========================================================================

test('every auth check reports its refusal before it is asserted, and the expected statuses are unchanged', () => {
  const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const [label, route, status] of [
    ['no bearer', 'tenants', 401], ['wrong scheme', 'tenants', 401], ['unverifiable', 'tenants', 401],
    // THE ASSURANCE REFUSAL STAYS 403: a verified aal1 token must be refused
    // by the MFA rule, not accepted and not merely unverifiable.
    ['signed aal1', 'tenants', 403], ['signed aal2, no account', 'tenants', 403],
    ['scheduler, no token', 'scheduled', 401], ['scheduler, wrong token', 'scheduled', 401],
    ['scheduler, wrong scheme', 'scheduled', 401],
  ]) {
    assert.match(code.witness, new RegExp(`assert\\.equal\\(seen\\('${escape(label)}', await api\\.${route}\\([^)]*\\)`
      + `(?:,\\s*\\[[^\\]]*\\])?\\)\\.status, ${status},`), `${label} must still assert ${status}`);
  }
  assert.match(code.witness, /const servedBefore = seen\('signed aal2, member', await api\.tenants\(/);
  assert.match(code.witness, /assert\.equal\(servedBefore\.status, 200,/);
  assert.match(code.witness, /assert\.equal\(servedBefore\.body\.tenants\.length, 1\)/);
  assert.match(code.witness, /assert\.equal\(servedBefore\.body\.tenants\[0\]\.id, f\.tenantId\)/);
  assert.match(code.witness, /const admitted = seen\('scheduler, fixture token', await api\.scheduled\(/);
  assert.match(code.witness, /assert\.equal\(admitted\.status, 201,/);
  // The line is emitted BEFORE the response is returned to its assertion, and
  // is scrubbed of every identifier the fixture created.
  const seen = /const seen = [\s\S]*?\n {6}\}\n/.exec(code.witness)?.[0] ?? '';
  assert.ok(seen.indexOf('describeHaw70AuthResponse(label, response,') < seen.indexOf('return response'));
  assert.match(seen, /\[schedulerSecret, \.\.\.f\.identifiers\(\), \.\.\.secrets\]/);
  assert.match(code.client, /\[403, 'Complete HawkView account setup before accessing tenants\.', 'account-resolution'\]/,
    'the missing-account refusal the witness provokes is classified, not left generic');
});

test('no response body reaches an assertion message', () => {
  // An unexpected refusal can carry identity material; the redacted line above
  // each assertion already names its refusal.
  for (const [label, source] of [['witness', code.witness], ['sequel', code.sequel]]) {
    assert.equal(/JSON\.stringify\([^)]*\.body\)/.test(source), false, `${label}: no stringified body`);
    assert.equal(/\$\{[^}]*\.body/.test(source), false, `${label}: no interpolated body`);
    assert.equal(/\.text\.slice|\$\{[^}]*\.text\b/.test(source), false, `${label}: no raw response text`);
  }
});

test('every minted identity carries a session the fixture owned before the mint', () => {
  const mints = [];
  for (let at = code.witness.indexOf("send('mintIdentity', {"); at > 0;
    at = code.witness.indexOf("send('mintIdentity', {", at + 1)) {
    mints.push({ at, text: code.witness.slice(at, code.witness.indexOf('})', at)) });
  }
  assert.equal(mints.length, 3, 'aal1, the absent account and the member');
  for (const mint of mints) {
    const session = /sessionId: (\w+)\.sessionId/.exec(mint.text)?.[1];
    assert.ok(session !== undefined, `a mint without an owned session: ${mint.text}`);
    const ownedAt = code.witness.lastIndexOf(`const ${session} = f.ownConsoleSession(`, mint.at);
    assert.ok(ownedAt > 0, `${session} must be owned before its mint`);
    const ownedFor = /f\.ownConsoleSession\((.*)\)\n/.exec(code.witness.slice(ownedAt))?.[1];
    const subject = /subject: ([\w.]+),/.exec(mint.text)?.[1];
    assert.ok(subject === `${session}.subject` || subject === ownedFor,
      `the minted subject ${subject} must be the one ${session} was owned for (${ownedFor})`);
  }
  assert.equal(/subject: randomUUID\(\)/.test(code.witness), false, 'a subject minted inline is one nobody owns');
  // The fixture records the id before returning it, and the driver refuses a
  // mint that does not carry one.
  assert.match(code.witness, /ownConsoleSession: \(forSubject: string\) => \{\s*\n\s*const session = ownHaw70ConsoleSession\(owned\.consoleSessions, forSubject\)/);
  // THE DRIVER REFUSES BEFORE IT MINTS: only the released issuer mints, and
  // only for a session id. Both checks precede the one mint call.
  const mintAt = code.driver.indexOf('async mintIdentity({ subject, email, assuranceLevel, sessionId }) {');
  assert.ok(mintAt > 0, 'the driver still exports mintIdentity with the session parameter');
  const mintBody = code.driver.slice(mintAt, code.driver.indexOf('\n  },', mintAt));
  const issuerCheck = mintBody.indexOf("if (role !== 'released' || !state.identity)");
  const sessionCheck = mintBody.indexOf("if (typeof sessionId !== 'string'");
  const minting = mintBody.indexOf('state.identity.mint(');
  assert.ok(issuerCheck > 0 && sessionCheck > issuerCheck && minting > sessionCheck,
    'the issuer and session refusals both precede the mint');
  // THE SEQUEL mints through one helper and one fleet call, each from a
  // session object; every such object is one the fixture owned first.
  const sequelMints = [...code.sequel.matchAll(/send\('mintIdentity', \{([^}]*)\}/g)].map((match) => match[1]);
  assert.equal(sequelMints.length, 2, 'the bearer helper and the fleet issuer');
  for (const text of sequelMints) {
    assert.match(text, /subject: session\.subject, sessionId: session\.sessionId/, `an owned session pair: ${text}`);
  }
  assert.equal(/subject: randomUUID\(\)/.test(code.sequel), false, 'the sequel mints no inline subject');
  const bearerCalls = [...code.sequel.matchAll(/bearer\(apps\.\w+(?:!)?, (\w+)\)/g)];
  assert.ok(bearerCalls.length > 0, 'the rollout mints through the helper');
  for (const call of bearerCalls) {
    const ownedAt = code.sequel.lastIndexOf(`const ${call[1]} = f.ownConsoleSession(`, call.index);
    assert.ok(ownedAt > 0, `${call[1]} must be owned before its mint`);
  }
  assert.ok(code.sequel.lastIndexOf('const session = f.ownConsoleSession(', code.sequel.indexOf("apps.issuer.send('mintIdentity'"))
    > 0, 'the fleet session is owned before its mint');
  assert.match(code.client, /owned\.push\(entry\)\s*\n\s*return entry/);
});

test('every synthetic identifier is owned inside the guarded region and handed to the client at start', () => {
  // The client cuts stray stdout, the stderr tail and its failure text, and a
  // value it was not given cannot be scrubbed whole once cut. So every subject
  // and session id exists before the child does, and reaches its redaction.
  const starts = code.witness.split('Haw70ReleasedAppClient.start({').length - 1;
  assert.equal(starts, 1, 'one child, started once');
  const start = code.witness.indexOf('Haw70ReleasedAppClient.start({');
  const call = code.witness.slice(start, code.witness.indexOf('})', start));
  assert.match(call, /\n\s*secrets: f\.identifiers\(\),\n/, 'the client must be started with the identifiers');
  const guarded = code.witness.lastIndexOf('\n    try {\n', start);
  assert.ok(guarded > code.witness.indexOf('const f = await fixture(context)'), 'the try follows the fixture');
  const owns = [];
  for (let at = code.witness.indexOf('f.ownConsoleSession('); at > 0;
    at = code.witness.indexOf('f.ownConsoleSession(', at + 1)) owns.push(at);
  assert.equal(owns.length, 3, 'aal1, the absent account and the member');
  for (const at of owns) {
    assert.ok(at > guarded && at < start, 'owned inside the try, before the child starts');
  }
  // The client applies them before any bound: the cost cap first, then the
  // scrub by identity, then the patterns, then the cut.
  const redact = code.client.slice(code.client.indexOf('export function redactHaw70Text('));
  const order = ['if (value.length > HAW70_REDACTABLE) return', 'for (const secret of secrets)',
    'for (const [pattern, replacement] of REDACTIONS)', 'text.slice(-limit)'].map((part) => redact.indexOf(part));
  assert.ok(order.every((at, index) => at > 0 && (index === 0 || at > order[index - 1])), `order ${order}`);
  // Retained stderr never starts mid-line once its head was dropped.
  assert.match(code.client, /if \(!cut\) return text\s*\n\s*const newline = text\.indexOf\('\\n'\)\s*\n\s*return newline === -1 \? '' : text\.slice\(newline \+ 1\)/);
});

test('console sessions are released by the exact owned pairs, proved absent, and kept on failure', () => {
  assert.match(code.witness, /consoleSessions: \{ sessionId: string; subject: string \}\[\]/);
  assert.match(code.witness, /remove: \(keys\) => seeder\.consoleSession\.deleteMany\(\{ where: \{ OR: keys \} \}\),/);
  assert.match(code.witness, /remaining: \(keys\) => seeder\.consoleSession\.count\(\{ where: \{ OR: keys \} \}\),/);
  assert.equal((code.witness.match(/consoleSession\./g) ?? []).length, 2, 'no other statement touches the table');
  assert.equal(/console_sessions/i.test(code.witness), false, 'no raw SQL against the table');
  // Inside release(), so both end() and the partial-acquisition path reach it,
  // and every failure it returns is kept.
  const release = code.witness.indexOf('const release = async () => {');
  const releaseEnd = code.witness.indexOf('return failures', release);
  const sessions = code.witness.indexOf('releaseHaw70ConsoleSessions({', release);
  assert.ok(release > 0 && sessions > release && sessions < releaseEnd);
  assert.match(code.witness, /for \(const \{ step, error \} of sessions\.failures\) \{\s*\n\s*failures\.push\(error\)/);
  // A non-UUID key is refused before anything is sent; ownership ends only on proof.
  const validated = code.client.indexOf('if (!owned.every(isHaw70SessionKey))');
  assert.ok(validated > 0 && validated < code.client.indexOf('await remove(keys())'));
  assert.match(code.client, /const proved = removed && left === 0\s*\n\s*if \(proved\) \{/);
});

test('fixture diagnostics cannot interrupt a release, and scrub the identifiers it created', () => {
  const fixtureSource = code.witness.slice(code.witness.indexOf('async function fixture('),
    code.witness.indexOf('const EXPECTED_PASS_SUMMARY'));
  assert.equal((fixtureSource.match(/context\.diagnostic\(/g) ?? []).length, 1, 'only inside the wrapped sink');
  assert.match(fixtureSource, /const say = \(line: string\) => \{\s*\n\s*try \{ context\.diagnostic\(line\) \} catch/);
  assert.equal(/error instanceof Error \? error\.message : String\(error\)/.test(fixtureSource), false,
    'a raw error message is neither total nor redacted');
  assert.equal((fixtureSource.match(/describeHaw70Failure\(error, \[\.\.\.identifiers\]\)/g) ?? []).length, 3);
  assert.match(fixtureSource, /const subject = randomUUID\(\)\s*\n\s*identifiers\.add\(subject\)/);
});

test('the rollout and fleet witness keep the reviewed boundaries in their reviewed order', () => {
  const at = (source, needle, from = 0) => {
    const index = source.indexOf(needle, from);
    assert.ok(index >= 0, `missing: ${needle}`);
    return index;
  };
  // (1) ORDERING (a): the released transaction's own completion, then its
  // committed licence write and append seen from another session, while the
  // candidate is still parked -- and only then the candidate's release.
  const oldRelease = at(code.sequel, "apps.released.send('releaseHold', { outcome: 'commit', awaitSettledMs:");
  const barrier = at(code.sequel, "waitFor('the released licence write and its append", oldRelease);
  const stillParked = at(code.sequel, "'the candidate is STILL parked after the released commit'", barrier);
  const candidateRelease = at(code.sequel, "apps.candidate.send('releaseHold', { outcome: 'commit', awaitSettledMs:",
    stillParked);
  assert.ok(oldRelease < barrier && barrier < stillParked && stillParked < candidateRelease);
  // NO OTHER CANDIDATE RELEASE between its park after the fold and that one.
  const candidateParked = at(code.sequel, "const parkedFold = await apps.candidate.send('awaitHoldParked'");
  assert.ok(candidateParked < oldRelease);
  assert.equal(code.sequel.slice(candidateParked, candidateRelease).includes("apps.candidate.send('releaseHold'"), false,
    'the candidate stays parked until the barrier has been observed');
  assert.match(code.sequel.slice(oldRelease, candidateRelease), /settled\.outcome, oldReleased\.settled\.error\], \['committed', null\]/);
  // (2) THE DRIVER: a release can wait for the interactive transaction's own
  // settlement, and a window closes only on drained, accounted work.
  assert.match(code.driver, /outer\.then\(\(\) => tracker\.armed\?\.markSettled\(\{ outcome: 'committed'/);
  assert.match(code.driver, /const evidence = await Promise\.race\(\[armed\.settledSignal, expiry\]\)/);
  const end = at(code.driver, 'async captureEnd({ drainMs, quietMs } = {}) {');
  const closeAt = at(code.driver, 'capture = null;', end);
  assert.ok(code.driver.slice(end, closeAt).includes('const idle = closing.inFlight === 0 && closing.checkedOut === 0;'),
    'the window stays open until nothing is in flight or checked out');
  assert.match(code.driver, /accounted: shaped \+ closing\.statementsUnshaped === closing\.statementCount/);
  assert.match(code.driver, /sampledPeak: closing\.peak/);
  // (2) THE FLEET WINDOW settles every issued request before it closes.
  assert.match(code.sequel, /const outcomes = await Promise\.allSettled\(Array\.from\(\{ length: concurrent \}/);
  assert.equal(/responses = await Promise\.all\(/.test(code.sequel), false, 'no window closes on the first rejection');
  // (3) THE REPLAY is a phase after every measured window, behind a
  // server-enforced read-only transaction, and executes only analyze-mode shapes.
  const replayDefinition = at(code.sequel, 'async function replayPlans(');
  const replayBody = code.sequel.slice(replayDefinition, code.sequel.indexOf('\n}\n', replayDefinition));
  assert.match(replayBody, /await observer\.query\('BEGIN TRANSACTION READ ONLY'\)/);
  assert.equal(/observer\.query\('BEGIN'\)/.test(replayBody), false, 'no writable replay transaction');
  assert.match(replayBody, /SHOW transaction_read_only/);
  assert.match(replayBody, /summary\.mode === 'analyze' \? 'ANALYZE, BUFFERS, FORMAT JSON'/);
  assert.match(replayBody, /classifyHaw70ReplayShape\(text\)/);
  const lastWindow = at(code.sequel, "await poll('concurrent pair', 2, false)");
  const replayCall = at(code.sequel, 'await replayPlans(f.observer, mergeShapes(windows))');
  assert.ok(replayCall > lastWindow, 'the replay runs after the last measured window');
  assert.ok(code.sequel.indexOf('await replayPlans(') === replayCall, 'and nowhere else');
  const ledgerBefore = at(code.sequel, 'const beforeReplay = await replayLedger()');
  const ledgerAfter = at(code.sequel, 'const afterReplay = await replayLedger()', replayCall);
  assert.ok(ledgerBefore < replayCall && replayCall < ledgerAfter);
  // (5) DEPLOY CLEANUP is observed before the deploy's outcome is asserted,
  // and a refusal before the spawn is rethrown as itself.
  const cleanup = at(code.sequel, 'const deployCleanup = {');
  const refusal = at(code.sequel, 'if (deployRefusal !== null) throw deployRefusal', cleanup);
  const status = at(code.sequel, "assert.equal(deploy.status, 0, 'the released start step accepts the candidate history')",
    refusal);
  const cleanupAsserted = at(code.sequel, "assert.equal(deployCleanup.alive, false, 'the deploy process exited')", status);
  assert.ok(cleanup < refusal && refusal < status && status < cleanupAsserted);
  // NOTHING IS ASSERTED between the deploy call and its cleanup observations.
  const deployCall = at(code.sequel, 'deploy = runHaw70ReleasedMigrateDeploy(');
  assert.ok(deployCall < cleanup);
  assert.equal(/\bassert\./.test(code.sequel.slice(deployCall, refusal)), false,
    'no assertion may run before the cleanup is observed');
});

test('the fleet gates the endpoint in an uninstrumented arm, keeps the detailed arm\'s evidence, and says which is which', () => {
  const at = (source, needle, from = 0) => {
    const index = source.indexOf(needle, from);
    assert.ok(index >= 0, `missing: ${needle}`);
    return index;
  };
  // A brace-less control header: `if (...)`, `for (...)`, `while (...)` with nothing after its
  // condition, a bare `else`, or a condition still open at the end of the line.
  const controlHeader = (line) => {
    const head = line.match(/^\s*(?:(?:\}\s*)?else\s*$|(?:\}\s*)?(?:else\s+)?(?:if|for)\s*\(|while\s*\()/);
    if (head === null) return false;
    if (/else\s*$/.test(head[0])) return true;
    let depth = 0;
    for (let i = head[0].length - 1; i < line.length; i += 1) {
      if (line[i] === '(') depth += 1;
      else if (line[i] === ')' && (depth -= 1) === 0) return line.slice(i + 1).trim() === '';
    }
    return true;
  };
  // A statement on its own line: only indentation before it, so nothing on its line conditions it,
  // and the line before is not a brace-less control header that conditions it from there.
  const ownLine = (source, index) => {
    const start = source.lastIndexOf('\n', index - 1) + 1;
    const prefix = source.slice(start, index);
    assert.match(prefix, /^ *$/, `not on its own line: ${prefix}${source.slice(index, index + 60)}`);
    const previous = source.slice(0, Math.max(start - 1, 0)).split('\n').findLast((line) => line.trim() !== '') ?? '';
    assert.equal(controlHeader(previous), false, `conditioned by the line before: ${previous.trim()}`);
    return prefix;
  };
  // The header test itself, on the forms it must tell apart.
  for (const header of ['          if (gateCurrency)', '  } else if (capturing)', '    else', '    for (const x of y)',
    '    while (busy)', '    if (a &&']) assert.equal(controlHeader(header), true, header);
  for (const statement of ['    if (capturing) {', '    if (x) throw y', '    } else {', '    for (const x of y) run(x)',
    '    const kept = await settle(null, 0)', '    primary = { error }', '    } while (busy)']) {
    assert.equal(controlHeader(statement), false, statement);
  }
  assert.equal(controlHeader('    } else'), true, 'a bare else after a closing brace');
  // (1) THE DRIVER installs neither seam without instrumentation, refuses the
  // mode outside the candidate, and reports what it actually installed.
  assert.match(code.driver, /if \(instrumentationMode === 'none' && role !== 'candidate'\) \{/);
  assert.equal([...code.driver.matchAll(/await installInstrumentation\(\)/g)].length, 1, 'one capture installation');
  assert.match(code.driver,
    /if \(role === 'candidate' && instrumentationMode === 'capture'\) await installInstrumentation\(\);/);
  assert.equal([...code.driver.matchAll(/^\s+installHold\(prisma\);$/gm)].length, 1, 'one hold installation');
  assert.match(code.driver,
    /if \(instrumentationMode === 'capture'\) \{\s*\n\s*installHold\(prisma\);\s*\n\s*holdInstalled = true;\s*\n\s*\}/);
  assert.match(code.driver, /instrumentation: \{ mode: instrumentationMode, pgCapture: instrumentation\.installed, transactionHold: holdInstalled \},/);
  const armHold = at(code.driver, '  async armHold({ relation, organizationId, customerTenantId, at }) {');
  assert.equal(code.driver.indexOf("if (!holdInstalled) throw new Error('no transaction hold is installed in this process');",
    armHold), code.driver.indexOf('\n', armHold) + 5, 'a hold refuses first when no hold wraps the client');
  // The capture's own memory record keeps its peaks and adds the rss peak's sample.
  assert.match(code.driver, /sampleIntervalMs: 20, peakRssSample: closing\.peakRssSample \}/);
  // (2) THE CLIENT passes the flag only when it is named, so other launches are unchanged.
  assert.match(code.client, /\.\.\.\(instrumentation === undefined \? \[\] : \['--instrumentation', instrumentation\]\)\],/);
  // (3) THE ARMS: lightweight, then detailed, each launched as named and held to what it reports.
  const lightweight = at(code.sequel, "const lightweight = await measureArm('none')");
  const detailed = at(code.sequel, "await measureArm('capture')", lightweight);
  assert.equal(code.sequel.split('await measureArm(').length - 1, 2, 'exactly two arms');
  // ADJACENT: nothing between the arms, so no lightweight verdict is asserted before the detailed
  // arm has produced its evidence, and a memory verdict is read once, by the gate.
  assert.match(code.sequel, /const lightweight = await measureArm\('none'\)\s*\n\s*let detailedFailure: unknown = null\s*\n\s*try \{\s*\n\s*await measureArm\('capture'\)\s*\n\s*\} catch \(error\) \{\s*\n\s*detailedFailure = error\s*\n\s*\}/);
  assert.equal((code.sequel.match(/\.pass\b/g) ?? []).length, 1, 'a memory verdict is read once, by the gate');
  assert.match(code.sequel, /candidateClientDigest: candidateClient\.client\.digest,\s*\n\s*instrumentation: mode \}\)/);
  assert.match(code.sequel, /candidateSource: candidateSource\.digest, instrumentation: mode \}\)/);
  assert.match(code.sequel,
    /assert\.deepEqual\(ready\.instrumentation, \{ mode, pgCapture: mode === 'capture', transactionHold: mode === 'capture' \},/);
  // (4) ONE WINDOW, SETTLED ONCE: the test signal checked immediately before
  // the window opens and again immediately before its requests; the parent's
  // instrument in both arms and the capture only when capturing; the closed
  // /proc window retained and printed before any later read is awaited, each
  // later read classified on its own; nothing thrown or asserted before the
  // telemetry except a capture that could not open or a cancellation, each
  // after its window settled.
  const pollStart = at(code.sequel, 'const poll = async (label: string, concurrent: number, gateCurrency: boolean) => {');
  const pollBody = code.sequel.slice(pollStart, at(code.sequel, "const first = await poll('poll 1, publish', 1, true)", pollStart));
  const open = at(pollBody, 'const window = openHaw70ProcWindow(candidate.pid)');
  const windowCheck = at(pollBody, "stillRunning(`the ${arm} arm's ${label} window`)");
  assert.match(pollBody.slice(windowCheck, open), /^stillRunning\(`the \$\{arm\} arm's \$\{label\} window`\)\s*$/,
    'a window checks the test signal after its last preparatory read, immediately before it opens');
  assert.equal(ownLine(pollBody, windowCheck), ownLine(pollBody, open), 'the window check stands unconditioned beside the open');
  // NOTHING ELSE THROWS INSIDE AN OPEN WINDOW: the window check, before the open, is a window's
  // only stillRunning; the request check is its only cancellation; nothing returns early.
  assert.equal(pollBody.split('stillRunning(').length - 1, 1, 'no other cancellation check inside a window');
  const settleAt = at(pollBody, 'const settle = async (capture: any, issued: number) => {', open);
  const settleBody = pollBody.slice(settleAt, at(pollBody, '\n          }\n', settleAt));
  const once = at(settleBody, 'if (settled) throw');
  const closed = at(settleBody, 'const memory = closeHaw70ProcWindow(window, ceilings.rssGrowthMiB)', once);
  const retained = at(settleBody, 'result.windows.push({ label, memory, inChildGrowthMiB, issued })', closed);
  const printed = at(settleBody, 'diagnostic(`fleet ${arm} ${label} process (${standing}):', retained);
  assert.match(settleBody.slice(printed),
    /^[^\n]*pid=\$\{candidate\.pid\}`\s*\n\s*\+ ` requests=\$\{issued\}`\s*\n[^\n]*describeHaw70ProcMemory\(memory, ceilings\.rssGrowthMiB\)/);
  // SETTLED ONCE by construction: the guard, its mark and the close are one sequence, and the
  // retention and the print each stand on their own line, unconditioned.
  assert.match(settleBody, /if \(settled\) throw new Error\(`\$\{label\}: a window settles once`\)\s*\n\s*settled = true\s*\n\s*const memory = closeHaw70ProcWindow\(window, ceilings\.rssGrowthMiB\)/);
  // Both at the settle's own depth: the indentation of its once-mark, which the regex above
  // fixes as the settle's first statements, so no braced block can hold either.
  const settleDepth = ownLine(settleBody, at(settleBody, 'settled = true', once));
  assert.equal(ownLine(settleBody, retained), settleDepth, 'the verdict is retained in every window');
  assert.equal(ownLine(settleBody, printed), settleDepth, 'and its process line queued in every window');
  assert.equal(settleDepth, `${ownLine(code.sequel, code.sequel.indexOf('const settle = async (capture: any, issued: number) => {'))}  `,
    'the once-mark is a statement of the settle itself');
  // The capture is read without trusting its shape until the verdict is printed: every read
  // before that point is optional all the way down, and none precedes the close.
  const captureReads = settleBody.slice(0, printed).replace('const settle = async (capture: any, issued: number) => {', '')
    .match(/\bcapture\b[\w?.!\[\]]*/g) ?? [];
  assert.deepEqual(captureReads, ['capture?.memory?.sampledPeak?.rss', 'capture?.memory?.baseline?.rss'],
    'the capture is read without trusting its shape until the verdict is retained and printed');
  assert.ok(settleBody.indexOf('capture?.memory?.sampledPeak?.rss') > closed, 'and only after the window closed');
  assert.ok(settleBody.search(/\bawait\b/) > printed, 'nothing is awaited before the closed window is retained and printed');
  for (const read of ["await evidence(() => measured.send('metrics'))", 'await evidence(() => fleetHistory())',
    'await evidence(() => fleetAuthority())']) at(settleBody, read, printed);
  assert.equal(/\bawait (?!evidence\()/.test(settleBody), false, 'every later read is classified on its own');
  const begin = at(pollBody, "await measured.send('captureBegin', { label })", settleAt);
  assert.ok(pollBody.lastIndexOf('if (capturing) {', begin) > settleAt, 'a capture opens only when capturing');
  assert.equal(code.sequel.split("send('captureBegin'").length - 1, 1, 'and nowhere else');
  const openFailed = at(pollBody, 'const kept = await settle(null, 0)', begin);
  const rethrow = at(pollBody, 'throw error', openFailed);
  const openFailedLine = at(pollBody,
    'diagnostic(`fleet ${arm} ${label} capture: could not open, so no request was issued;`', openFailed);
  assert.ok(openFailedLine < rethrow, 'a capture that could not open is printed before it is rethrown');
  assert.equal(ownLine(pollBody, openFailedLine), ownLine(pollBody, openFailed), 'and printed unconditioned');
  const requests = at(pollBody, 'const outcomes = await Promise.allSettled(', rethrow);
  // NO REQUEST AFTER CANCELLATION: the last check sits immediately before the
  // requests, after every await that prepares them, and a cancelled window is
  // settled -- its verdict kept and printed -- before the cancellation is thrown.
  const requestCheck = at(pollBody, "const cancelled = cancellation(`the ${arm} arm's ${label} requests`)", rethrow);
  assert.match(pollBody.slice(requestCheck, requests),
    /^const cancelled = cancellation\(`the \$\{arm\} arm's \$\{label\} requests`\)\s*\n\s*if \(cancelled !== null\) \{\s*\n\s*const kept = await settle\(null, 0\)\s*\n\s*diagnostic\(`fleet \$\{arm\} \$\{label\} cancelled: no request was issued;`\s*\n\s*\+ ` instrumentation=\$\{mode\} \$\{kept\.evidenceLine\}`\)\s*\n\s*throw cancelled\s*\n\s*\}\s*$/,
    'the requests check the signal immediately before they are issued, and a cancelled window settles first');
  assert.equal(ownLine(pollBody, requestCheck), ownLine(pollBody, requests), 'the request check stands unconditioned');
  assert.equal(pollBody.split('cancellation(').length - 1, 1, 'the request check is the only cancellation inside a window');
  const quiet = at(pollBody, 'quiet = await catalogQuiet(f.observer)', requests);
  const settledAt = at(pollBody, 'const kept = await settle(capture, concurrent)', quiet);
  assert.equal(pollBody.split('await settle(').length - 1, 3, 'a window settles at one of three exclusive points');
  const settleEnd = settleAt + settleBody.length;
  assert.equal(/\breturn\b/.test(pollBody.slice(open, settleAt) + pollBody.slice(settleEnd, settledAt)), false,
    'nothing returns between the open and the settlement');
  // AN AWAIT THAT REJECTS IS A THROW: the open window awaits exactly its capture open, its two
  // early settlements, its requests, its capture close and its catalog read, and each that can
  // reject is caught and kept, so the window always reaches its settlement.
  const windowRegion = pollBody.slice(open, settleAt) + pollBody.slice(settleEnd, settledAt);
  assert.equal((windowRegion.match(/\bawait\b/g) ?? []).length, 6, 'no other await inside an open window');
  assert.match(windowRegion, /if \(capturing\) \{\s*\n\s*try \{\s*\n\s*await measured\.send\('captureBegin', \{ label \}\)\s*\n\s*\} catch \(error\) \{\s*\n\s*const kept = await settle\(null, 0\)/);
  assert.match(windowRegion, /const outcomes = await Promise\.allSettled\(/);
  assert.match(windowRegion, /if \(capturing\) \{\s*\n\s*try \{\s*\n\s*capture = await measured\.send\('captureEnd', \{ drainMs: 10_000, quietMs: 50 \}\)\s*\n\s*\} catch \(error\) \{\s*\n\s*closeFailure = error\s*\n\s*\}\s*\n\s*\}/);
  assert.match(windowRegion, /\n\s*try \{ quiet = await catalogQuiet\(f\.observer\) \} catch \(error\) \{ quietFailure = error \}\n/);
  // THE POLL'S OWN STATEMENTS stand at the poll's own depth, which its header fixes, so no braced
  // block holds the child's first edge read, the window's check, open or settlement, the
  // telemetry, the catalog proof or the row counts.
  const pollDepth = `${ownLine(code.sequel, pollStart)}  `;
  const childBeforeAt = at(pollBody, "const childBefore = await evidence(() => measured.send('metrics'))");
  assert.ok(childBeforeAt < windowCheck, "the child's first edge read precedes the window");
  for (const anchor of ["const childBefore = await evidence(() => measured.send('metrics'))",
    "stillRunning(`the ${arm} arm's ${label} window`)", 'const window = openHaw70ProcWindow(candidate.pid)',
    'const kept = await settle(capture, concurrent)', 'diagnostic(`fleet ${arm} ${label}: instrumentation=${mode} ${kept.evidenceLine};',
    'const responses = settledResponses', 'assert.equal(quiet!.quiet, true,', 'diagnostic(`fleet ${arm} ${label} rows: ']) {
    assert.equal(ownLine(pollBody, at(pollBody, anchor)), pollDepth, `at the poll's own depth: ${anchor}`);
  }
  // THE CHILD'S EDGE READS are printed in both arms: the gated arm's only heap, external and
  // ArrayBuffers figures. The detailed arm's database and pool ledger is printed too.
  assert.match(settleBody,
    /const evidenceLine = `\$\{describeChildMemory\(childBefore\.read \? childBefore\.value : undefined,\s*\n\s*childAfter\.read \? childAfter\.value : undefined\)\} stdoutLines=/);
  at(pollBody, 'diagnostic(`fleet ${arm} ${label} ledger: db dbSocketIn=${capture.database.socketBytesRead}B`');
  const telemetry = at(pollBody, 'diagnostic(`fleet ${arm} ${label}: instrumentation=${mode} ${kept.evidenceLine};', settledAt);
  assert.equal(ownLine(pollBody, telemetry), ownLine(pollBody, settledAt), 'the telemetry is printed in both arms');
  assert.equal(pollBody.slice(open, telemetry).match(/\bthrow\b/g).length, 3,
    'before the telemetry, only the settle-once guard, the rethrow of a capture that could not open, and a cancellation');
  assert.equal(/\bthrow\b/.test(pollBody.slice(0, open)), false);
  assert.equal(/\bassert\./.test(pollBody.slice(0, telemetry)), false, 'no assertion of the window precedes its telemetry');
  assert.match(pollBody.slice(settledAt, telemetry),
    /const captureText = \(\): string => \{\s*\n\s*try \{[\s\S]*\} catch \(error\) \{\s*\n\s*return `in-process capture: unreadable/,
    'a capture of an unexpected shape is reported, never thrown in place of the primary failure');
  // THE PRIMARY ORDER: the requests, the capture, the catalog, missing evidence, then the assertions.
  const httpThrow = at(pollBody, 'throw new AggregateError(', telemetry);
  const closeThrow = at(pollBody, 'if (closeFailure !== null) throw closeFailure', httpThrow);
  const quietThrow = at(pollBody, 'if (quietFailure !== null) throw quietFailure', closeThrow);
  const missingThrow = at(pollBody, "throw new Error(`${label}: the window's own evidence is incomplete", quietThrow);
  assert.ok(pollBody.search(/\bassert\./) > missingThrow, 'missing evidence is refused before any assertion reads it');
  assert.match(pollBody, /if \(kept\.unread\.length > 0\) \{\s*\n\s*throw new Error\(`\$\{label\}: the window's own evidence is incomplete/,
    'missing evidence is refused whenever any read is missing');
  // THE CATALOG PROOF IS ASSERTED IN BOTH ARMS: the lightweight arm's only completion proof
  // without an observer, after missing evidence and at the poll body's own indentation.
  const responsesAt = at(pollBody, 'const responses = settledResponses', missingThrow);
  const proof = at(pollBody, 'assert.equal(quiet!.quiet, true,', missingThrow);
  assert.equal(ownLine(pollBody, proof), ownLine(pollBody, responsesAt), 'the catalog proof is asserted in both arms');
  // THE ROW COUNTS ARE PRINTED IN BOTH ARMS, from the served rows, before the currency gate.
  const rowsLine = at(pollBody, 'diagnostic(`fleet ${arm} ${label} rows: ', at(pollBody, 'for (const response of responses) {', proof));
  assert.match(pollBody.slice(rowsLine),
    /^diagnostic\(`fleet \$\{arm\} \$\{label\} rows: notCurrent=\$\{notCurrent\} publicationUnavailable=\$\{unavailable\};`\s*\n\s*\+ ` audit \$\{\[\.\.\.auditStatuses\]\.map\(\(\[key, n\]\) => `\$\{key\}=\$\{n\}`\)\.join\(','\)\}`\)\s*\n\s*if \(gateCurrency\) \{/,
    'the row counts are printed whole, immediately before the currency gate');
  assert.equal(ownLine(pollBody, rowsLine), ownLine(pollBody, responsesAt), 'and printed in both arms');
  assert.equal(pollBody.split('notCurrent=${notCurrent}').length - 1, 1, 'once per window');
  // A lower-ranked failure is still described in the telemetry, redacted, when a higher one is thrown.
  const telemetryText = pollBody.slice(telemetry, httpThrow);
  assert.match(pollBody.slice(settledAt, httpThrow), /the close failed: \$\{closeFailure === null \? 'nothing returned'\s*\n\s*: describeHaw70Failure\(closeFailure, secrets\(\)\)\}/);
  assert.match(telemetryText, /describeHaw70Failure\(quietFailure, secrets\(\)\)/);
  // THE HTTP LEDGER keeps every field the predecessor printed, in both arms.
  for (const field of ['; http issued=${concurrent} settled=${outcomes.length} rejected=${rejected.length}',
    '${response.status} ${response.latencyMs.toFixed(0)}ms', 'body=${response.payloadBytes}B',
    'clientSocketIn=${response.socketRead}B', 'clientSocketOut=${response.socketWritten}B',
    "encoding=${response.contentEncoding ?? 'identity'}",
    "framing=${response.contentLength === null ? `chunked:${response.transferEncoding}` : 'length'}"]) {
    at(telemetryText, field);
  }
  // THE CAPTURE WINDOW'S OWN PAIRS, baseline to sampled peak, as the predecessor printed them, in the
  // detailed arm. The reading at the rss peak and the parent's /proc measure other points.
  const captureLedger = pollBody.slice(at(pollBody, '`in-process capture (observer-inclusive', settledAt), telemetry);
  for (const field of ['rss ${mib(capture.memory.baseline.rss)}->${mib(capture.memory.sampledPeak.rss)}',
    'heapUsed ${mib(capture.memory.baseline.heapUsed)}->${mib(capture.memory.sampledPeak.heapUsed)}MiB']) {
    at(captureLedger, field);
  }
  // EACH VERDICT SAYS WHAT IT IS: the gate, or a report that includes the observer.
  assert.match(code.sequel, /const standing = capturing \? 'observer-inclusive, reported, not gated' : 'no observer installed, gated'/);
  // THE CATALOG CHECK decides from the server's own state_change, not from the instants it read.
  const quietDefinition = at(code.sequel, 'async function catalogQuiet(');
  const quietBody = code.sequel.slice(quietDefinition, code.sequel.indexOf('\n}\n', quietDefinition));
  assert.match(quietBody, /^async function catalogQuiet\(observer: pg\.Client, boundMs = 10_000, quietMs = 150\)/,
    'a session is settled only after 150 ms of the server\'s own state_change, within a 10 s bound');
  assert.match(quietBody, /GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`, \[FIXTURE_APPLICATIONS, quietMs\]\)/,
    'the interval bound to $2 is the quiet interval itself, in milliseconds');
  assert.match(quietBody, /coalesce\(clock_timestamp\(\) - state_change >= make_interval\(secs => \$2::float8 \/ 1000\), false\) AS settled/);
  assert.match(quietBody, /if \(row\.state !== 'idle' \|\| row\.open !== false\) busy \+= Number\(row\.n\)\s*\n\s*else if \(row\.settled !== true\) recent \+= Number\(row\.n\)/);
  assert.match(quietBody, /if \(busy === 0 && recent === 0\) return \{ quiet: true,/);
  // (5) THE GATE: every lightweight window, asserted after the detailed arm
  // produced its evidence, with a detailed failure rethrown only after it.
  const gate = at(code.sequel, 'const notWithin = lightweight.windows.filter((window) => !window.memory.pass)', detailed);
  const asserted = at(code.sequel, 'assert.equal(notWithin.length, 0,', gate);
  at(code.sequel, 'if (detailedFailure !== null) throw detailedFailure', asserted);
  assert.match(code.sequel.slice(gate, asserted),
    /\n\s*if \(notWithin\.length > 0 && detailedFailure !== null\) \{\s*\n\s*diagnostic\(`fleet detailed arm also failed, after the lightweight verdict it does not replace: \$\{\s*\n\s*describeHaw70Failure\(detailedFailure, armSecrets\.flatMap\(\(read\) => read\(\)\)\)\}`\)\s*\n\s*\}\s*$/,
    'when both arms fail, the detailed failure is printed beside the gate it does not replace');
  assert.equal(/rssGrowthMiB,\s*\n?\s*`\$\{label\}: sampled RSS grew/.test(code.sequel), false,
    'the in-process figure is reported as observer-inclusive, not gated');
  // (6) CLEANUP BEFORE THE NEXT ARM: connections and processes gone after the stops, then the fixture.
  const gone = at(code.sequel, '{ label: `${arm} arm connections and processes gone`, run: async () => {');
  at(code.sequel, '`${arm} arm: every application backend closed after its processes stopped`', gone);
  assert.ok(gone < at(code.sequel, "{ label: 'fixture end', run: () => f.end() }", gone));
  // (7) THE REPLAY belongs to the capturing arm, which runs last.
  const replay = at(code.sequel, 'await replayPlans(f.observer, mergeShapes(windows))');
  const guard = code.sequel.lastIndexOf('if (capturing) {', replay);
  assert.ok(guard > at(code.sequel, "await poll('concurrent pair', 2, false)"), 'the replay is guarded by the capturing arm');
  // (8) ONE CANCELLATION RULE: after the test's own signal aborted nothing new
  // is issued -- no arm, seed, process, identity, window, request, subset
  // change or replay. Each check sits after the last await that prepares its
  // work, so no await separates the check from what it guards; work already
  // issued is not interrupted, and an arm already started runs its own finally.
  assert.match(code.sequel,
    /const cancellation = \(step: string\): Error \| null => \(context\.signal\.aborted\s*\n\s*\? new Error\(`the fleet test was cancelled or timed out; \$\{step\} was not started`\) : null\)\s*\n\s*const stillRunning = \(step: string\) => \{\s*\n\s*const cancelled = cancellation\(step\)\s*\n\s*if \(cancelled !== null\) throw cancelled\s*\n\s*\}/);
  const armAt = at(code.sequel, "const measureArm = async (mode: 'none' | 'capture') => {");
  const armCheck = at(code.sequel, 'stillRunning(`the ${arm} arm`)', armAt);
  const fixture = at(code.sequel, 'const f = await openFixture({ diagnostic })', armAt);
  assert.ok(armCheck < fixture && !/\bawait\b/.test(code.sequel.slice(armCheck, fixture)),
    'an arm checks the signal, with nothing awaited, before it opens a fixture');
  assert.equal(ownLine(code.sequel, armCheck), ownLine(code.sequel, fixture), 'the arm check stands unconditioned');
  for (const [step, issuance] of [
    ["the ${arm} arm's seed", "const organizationId = await f.organization('HAW70 fleet')"],
    ["the ${arm} arm's issuer", 'apps.issuer = await launch('],
    ["the ${arm} arm's candidate", 'apps.candidate = await launch('],
    ["the ${arm} arm's identity", "const minted = await apps.issuer.send('mintIdentity',"],
    ["the ${arm} arm's subset change", 'assert.equal((await f.observer.query('],
    ["the ${arm} arm's plan replay", 'const plans = await replayPlans(f.observer, mergeShapes(windows))'],
  ]) {
    const check = `stillRunning(\`${step}\`)`;
    const checkAt = at(code.sequel, check, armAt);
    const issuedAt = at(code.sequel, issuance, checkAt);
    assert.equal(code.sequel.slice(checkAt + check.length, issuedAt).trim(), '',
      `${step} is checked immediately before it is issued`);
    assert.equal(ownLine(code.sequel, checkAt), ownLine(code.sequel, issuedAt),
      `${step} is checked on its own line, unconditioned, beside what it guards`);
  }
  assert.match(code.sequel.slice(at(code.sequel, "stillRunning(`the ${arm} arm's subset change`)", armAt)),
    /^stillRunning\(`the \$\{arm\} arm's subset change`\)\s*\n\s*assert\.equal\(\(await f\.observer\.query\(\s*\n\s*`UPDATE customer_tenants SET display_name/,
    'the subset check guards the UPDATE itself');
  const replayCheck = at(code.sequel, "stillRunning(`the ${arm} arm's plan replay`)", guard);
  assert.ok(at(code.sequel, 'const beforeReplay = await replayLedger()', guard) < replayCheck && replayCheck < replay,
    'the replay checks the signal after its ledger is read and before it runs');
  // (9) EVIDENCE OUTLIVES A CANCELLATION: node:test has already reported a cancelled test and drops
  // any later context.diagnostic, so every fleet line, the fixture's included, goes through one sink
  // that also writes to stderr, which the runner relays, once the signal has aborted.
  const fleetBody = code.sequel.slice(at(code.sequel, "test('HAW-70 the authenticated tenant list at 1,001 authorized tenants"));
  assert.equal((fleetBody.match(/context\.diagnostic\(/g) ?? []).length, 1, 'only inside the fleet sink');
  assert.match(fleetBody,
    /const diagnostic = \(line: string\) => \{\s*\n\s*try \{ context\.diagnostic\(line\) \} catch \{\s*\}\s*\n\s*if \(context\.signal\.aborted\) \{\s*\n\s*try \{\s*\n\s*process\.stderr\.write\(`HAW70 fleet, after cancellation: \$\{line\.replace\(/);
  assert.equal(fleetBody.split('process.stderr.write(').length - 1, 1, 'one fallback, inside the sink');
  at(fleetBody, 'apps, primary, diagnostic, secrets: secrets(),');
  // THE COMPARISON prints its own limits and labels each arm's verdict with that arm's own window.
  for (const text of ['spread unmeasured, no difference attributed to the observer]',
    'lightweight (no observer, gated)=${describeHaw70WindowVerdict(window.memory)}`',
    'detailed (observer-inclusive, not gated)=${detailedText}`']) at(fleetBody, text);
  assert.match(fleetBody,
    /const detailedText = paired === undefined \? unpaired : `\$\{describeHaw70WindowVerdict\(paired\.memory\)\}\$\{\s*\n\s*paired\.issued === 0 \? ' \(no request issued, so not comparable\)' : ''\}`/,
    'a detailed window that issued no request is printed as not comparable');
  assert.match(fleetBody,
    /: `; the detailed arm failed \$\{paired === lastDetailed \? 'in or after' : 'after'\} this window`/,
    'the arm failed after every window but its last, and in or after its last');
  // THE COMPARISON READS THE DETAILED ARM AFTER IT RAN, and is printed before the gate.
  const detailedRead = at(fleetBody, 'const detailedWindows = measuredArms.detailed?.windows ?? []');
  const comparisonLoop = at(fleetBody, 'for (const window of lightweight.windows) {', detailedRead);
  assert.ok(at(fleetBody, 'detailedFailure = error') < detailedRead, 'read after the detailed arm');
  assert.ok(comparisonLoop < at(fleetBody, 'const notWithin = lightweight.windows.filter('), 'and printed before the gate');
  // EACH ARM'S RESULT IS KEPT FROM THE MOMENT IT EXISTS, so a detailed window the arm measured is
  // compared even when the arm failed later; the comparison reads the kept result, not a return.
  const resultAt = at(code.sequel, 'const result = { arm, mode, pids: [] as number[]', armAt);
  const keptAt = at(code.sequel, 'measuredArms[arm] = result', resultAt);
  assert.match(code.sequel.slice(resultAt, keptAt), /^const result = \{[^\n]*\n[^\n]*\}> \}\s*\n\s*$/,
    'the result is kept immediately after it is created');
  assert.equal(ownLine(code.sequel, keptAt), ownLine(code.sequel, resultAt), 'and kept unconditioned');
  const pairedAt = at(fleetBody, 'const paired = detailedWindows.find((entry) => entry.label === window.label)');
  assert.ok(at(fleetBody, 'const detailedWindows = measuredArms.detailed?.windows ?? []') < pairedAt);
  // A LATER FAILURE NAMES ITSELF beside the verdicts measured before it.
  const restated = at(fleetBody, 'diagnostic(`fleet ${arm} memory verdicts (${standing}) before this failure`');
  assert.match(fleetBody.slice(restated),
    /^diagnostic\(`fleet \$\{arm\} memory verdicts \(\$\{standing\}\) before this failure`\s*\n\s*\+ ` \[\$\{describeHaw70Failure\(error, secrets\(\)\)\}\]: \$\{result\.windows\.map\(/);
  // At the catch's own depth: the depth of `primary = { error }`, the catch's first statement.
  assert.match(fleetBody, /\} catch \(error\) \{\s*\n\s*primary = \{ error \}\s*\n\s*diagnostic\(`fleet \$\{arm\} memory verdicts/,
    'an arm that fails records its primary, then restates its verdicts');
  assert.equal(ownLine(fleetBody, restated), ownLine(fleetBody, at(fleetBody, 'primary = { error }')),
    'restated by every arm whose scenario fails');
  // AFTER A CANCELLATION, WHATEVER ENDS THE FLEET IS DESCRIBED: node:test has reported the test and
  // discards the body's later rejection, so both arms, the comparison and the gate run inside one
  // wrapper that describes the error through the sink, redacted, and rethrows it unchanged.
  assert.match(fleetBody, /\n {4}try \{\s*\n {6}const lightweight = await measureArm\('none'\)\n/);
  assert.match(fleetBody,
    /\n {6}if \(detailedFailure !== null\) throw detailedFailure\n {4}\} catch \(error\) \{\s*\n\s*if \(context\.signal\.aborted\) \{\s*\n\s*diagnostic\(`fleet failure after cancellation: \$\{describeHaw70Failure\(error, armSecrets\.flatMap\(\(read\) => read\(\)\)\)\}`\)\s*\n\s*\}\s*\n\s*throw error\s*\n {4}\}\s*\n {2}\}\)\s*$/,
    'the wrapper closes the fleet test, describes after a cancellation, and rethrows');
  // THE GATE IS NOT VACUOUS AND IS THE ONLY READER OF A VERDICT: every lightweight window was
  // measured before it is judged, no other code reads a window's verdict fields (so no verdict is
  // asserted before the detailed arm runs, and the detailed arm's is never gated), and the
  // detailed failure is thrown once, after the gate.
  const vacuity = fleetBody.search(/assert\.deepEqual\(lightweight\.windows\.map\(\(window\) => window\.label\),\s*\n\s*\['poll 1, publish', 'poll 2, unchanged', 'poll 3, subset changed', 'concurrent pair'\],/);
  assert.ok(vacuity > comparisonLoop && vacuity < at(fleetBody, 'const notWithin = lightweight.windows.filter('),
    'every lightweight window is measured, so the gate is not vacuous');
  assert.deepEqual([...fleetBody.matchAll(
    /\.(?:pass|verdict|growthMiB|upperGrowthMiB|observedGrowthMiB|shortfallBytes|instrument|upper|observed)\b|\{\s*(?:pass|verdict)\b|\[\s*['"`](?:pass|verdict)['"`]\s*\]/g)]
    .map((match) => match[0]), ['.pass'], 'only the gate reads a window verdict');
  assert.equal(fleetBody.split('throw detailedFailure').length - 1, 1, 'the detailed failure is thrown once, after the gate');
  // THE REVIEWED FLEET IS FROZEN. Text pins state what must hold but cannot enumerate every
  // regression, so the fleet test as reviewed, and the module helpers that build its evidence --
  // the HTTP measurement, the catalog check and the child's edge reads -- are pinned whole: their
  // code, comments removed and each line trimmed, must hash to the reviewed digest. An edit
  // re-derives the digest this message prints, and goes back to review with it.
  const frozen = (text) => createHash('sha256')
    .update(text.split('\n').map((line) => line.trim()).filter(Boolean).join('\n')).digest('hex');
  const moduleFunction = (head) => {
    const start = at(code.sequel, `\n${head}`) + 1;
    return code.sequel.slice(start, code.sequel.indexOf('\n}\n', start) + 2);
  };
  for (const [name, text, digest] of [
    ['the fleet test', fleetBody, '6ccbcd0cf76fb956f3c802b9f67baacb47d0f6f15b3647f79087463799b6c349'],
    ['measuredGet', moduleFunction('function measuredGet('), 'e7e0672c67ae17e54f695c82128d1cc2c8f369a0cfe2dc58c446960b6e9229e3'],
    ['catalogQuiet', moduleFunction('async function catalogQuiet('), '3b32ef6213f8907b4f73c2f56d232ac2bbb5ac58e98cf2ca57edfb1da64c9135'],
    ['describeChildMemory', moduleFunction('function describeChildMemory('), '8ddad04c1a879ba163bae067e21a4faf8d414399ef3653f84e8a964aa08151a7'],
  ]) assert.equal(frozen(text), digest, `${name} differs from the reviewed text: re-review it, then pin ${frozen(text)}`);
});

test('the witness step is bounded inside the unchanged job, and the new tests\' own bounds fit inside the step', () => {
  // WHAT HOLDS BY CONSTRUCTION, and only that. The step's bound sits inside the
  // job's inherited 25 minutes and is the bound that stops work. The two new
  // tests' own node:test bounds fit inside it, but they only REPORT a timeout
  // (the body and its finally keep running, and a synchronous spawn delays the
  // report), so the fleet test must refuse to start beside a running rollout
  // body. The bounds are not claimed to add up with the inherited witness's.
  const stepAt = yamlCode.indexOf('- name: HAW-70 mixed-version witness, old and candidate on one schema');
  assert.ok(stepAt > 0, 'the witness step must exist');
  const stepEnd = yamlCode.indexOf('\n      - name:', stepAt + 1);
  const step = yamlCode.slice(stepAt, stepEnd);
  const stepBound = Number(step.match(/^ {8}timeout-minutes: (\d+)$/m)?.[1]);
  const jobBound = Number([...yamlCode.slice(0, stepAt).matchAll(/^ {4}timeout-minutes: (\d+)$/gm)].at(-1)?.[1]);
  assert.equal(jobBound, 25, 'the job keeps its inherited bound');
  assert.ok(Number.isInteger(stepBound) && stepBound > 0 && stepBound < jobBound,
    `the witness step needs its own bound inside the job's; found ${stepBound}`);
  const bounds = (source) => [...strip(source).matchAll(/\{ skip: !RUN, timeout: ([0-9_]+) \}/g)]
    .map((match) => Number(match[1].replaceAll('_', '')));
  const sequelBounds = bounds(sequel);
  const sequelTests = (strip(sequel).match(/^\s*(?:test|it|describe)(?:\.\w+)?\(/gm) ?? []).length;
  assert.equal(sequelTests, sequelBounds.length, 'every test in the sequel carries a bound of its own');
  assert.deepEqual(sequelBounds, [540_000, 360_000], 'the rollout and fleet tests keep their 9- and 6-minute bounds');
  const total = sequelBounds.reduce((sum, value) => sum + value, 0);
  assert.ok(total < stepBound * 60_000,
    `the sequel's bounds (${total} ms) must fit inside the step's ${stepBound} minutes`);
  assert.deepEqual(bounds(witness), [900_000], 'the inherited witness keeps its own bound unchanged');
  // The refusal is the fleet test's first statement, and the rollout body
  // clears its flag only in the innermost finally, after its own cleanup, as
  // the last act of its body: nowhere else, and never before that cleanup.
  const fleetStart = sequel.indexOf("{ skip: !RUN, timeout: 360_000 }, async (context) => {\n");
  assert.ok(fleetStart > 0, 'the fleet test is found');
  assert.match(sequel.slice(fleetStart, fleetStart + 300), /async \(context\) => \{\n\s+assert\.equal\(rolloutBody\.running, false,/);
  const rolloutStart = sequel.indexOf("{ skip: !RUN, timeout: 540_000 }, async (context) => {\n");
  assert.ok(rolloutStart > 0 && rolloutStart < fleetStart, 'the rollout test is found before the fleet test');
  assert.match(sequel.slice(rolloutStart, fleetStart),
    /\n {2}\} finally \{\n {4}try \{\n {6}await finishRollout\(\{[\s\S]*?\n {6}\}\)\n {4}\} finally \{\n {6}rolloutBody\.running = false\n {4}\}\n {2}\}\n\}\)\n/,
    'the rollout test clears its flag only in the finally of its own finishRollout, as the last act of its body');
  assert.equal((sequel.match(/rolloutBody\.running = false/g) ?? []).length, 1, 'the flag is cleared in exactly one place');
  assert.equal((sequel.match(/rolloutBody\.running = true/g) ?? []).length, 1, 'the flag is set in exactly one place');
});
