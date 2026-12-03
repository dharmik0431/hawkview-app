import assert from 'node:assert/strict';
import test from 'node:test';
import { assertHaw70MixedVersionWitnessTarget, HAW70_MIXED_VERSION_TARGET_FAILURE,
  HAW70_REGISTERED_CONNECTION, requireHaw70WitnessAdmission } from './haw70-mixed-version-target.mjs';

const CANDIDATE = 'a'.repeat(40);
const RELEASED = 'b'.repeat(40);
const TREE = 'c'.repeat(40);
const REF = 'refs/heads/codex/haw70-serving-20261130';
const qualified = () => ({
  CI: 'true', GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted', RUNNER_OS: 'Linux',
  GITHUB_REPOSITORY: 'dharmik0431/hawkview-app', GITHUB_SERVER_URL: 'https://github.com',
  GITHUB_API_URL: 'https://api.github.com', GITHUB_WORKFLOW: 'Required quality gates',
  GITHUB_JOB: 'backend-quality', GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF_TYPE: 'branch',
  GITHUB_REF: REF, GITHUB_WORKFLOW_REF: `dharmik0431/hawkview-app/.github/workflows/quality-gates.yml@${REF}`,
  GITHUB_RUN_ID: '46745833088', GITHUB_RUN_ATTEMPT: '1',
  GITHUB_SHA: CANDIDATE, GITHUB_WORKFLOW_SHA: CANDIDATE,
  HAWKVIEW_CI_MIGRATION_PROFILE: 'fresh', HAWKVIEW_RUN_DATABASE_INTEGRATION_TESTS: '1',
  HAWKVIEW_CI_DISPOSABLE_POSTGRES: '1', HAWKVIEW_HAW70_MIXED_VERSION_WITNESS: '1',
  HAWKVIEW_HAW70_EGRESS_ENFORCED: '1',
  HAWKVIEW_HAW70_RELEASED_COMMIT: RELEASED, TZ: 'UTC',
  DATABASE_URL: HAW70_REGISTERED_CONNECTION,
});
const oldBuild = () => ({ releasedCommit: RELEASED, schemaSha256: 'd'.repeat(64),
  generatedClientFileCount: 72, generatedClientByteTotal: 7_307_240 });
const check = (environment, overrides = {}) => assertHaw70MixedVersionWitnessTarget({
  environment, expectedCandidateCommit: CANDIDATE, expectedReleasedCommit: RELEASED,
  actualCheckout: { head: CANDIDATE, tree: TREE }, materializedOldBuild: oldBuild(), ...overrides });
const refuses = (thunk, label) =>
  assert.throws(thunk, new RegExp(HAW70_MIXED_VERSION_TARGET_FAILURE), label);

test('the registered hosted disposable target qualifies, and reports what it bound', () => {
  const target = check(qualified());
  assert.equal(target.qualified, true);
  assert.equal(target.candidateCommit, CANDIDATE);
  assert.equal(target.releasedCommit, RELEASED);
  assert.equal(target.checkoutTree, TREE);
  assert.equal(target.oldSchemaSha256, 'd'.repeat(64));
  assert.equal(target.connection, HAW70_REGISTERED_CONNECTION);
  assert.equal(target.databaseHost, '127.0.0.1');
  assert.equal(target.databasePort, 5432);
  assert.equal(target.profile, 'fresh');
  assert.equal(Object.isFrozen(target), true);
});

test('a query parameter cannot redirect the effective database, because the fixture is exact', () => {
  // THE FINDING THIS REPLACES. `pg-connection-string` copies every query
  // parameter into the config before falling back to the URL authority, so a
  // loopback-looking URL with `?host=` resolves somewhere else entirely. A
  // hostname check accepts all of these; exact string equality accepts none.
  for (const url of [
    `${HAW70_REGISTERED_CONNECTION}?host=elsewhere.example.com`,
    `${HAW70_REGISTERED_CONNECTION}?host=elsewhere.example.com&port=1`,
    `${HAW70_REGISTERED_CONNECTION}?port=65000`,
    `${HAW70_REGISTERED_CONNECTION}?options=-c%20search_path%3Devil`,
    `${HAW70_REGISTERED_CONNECTION}#fragment`,
    `${HAW70_REGISTERED_CONNECTION}/`,
    'socket:/var/run/postgresql?db=hawkview_ci',
    'postgresql://hawkview_ci:hawkview_ci@%2Fvar%2Frun%2Fpostgresql:5432/hawkview_ci',
    'postgresql://hawkview_ci:hawkview_ci@127.0.0.1:5432/hawkview_ci_other',
    'postgresql://other:hawkview_ci@127.0.0.1:5432/hawkview_ci',
    'postgresql://hawkview_ci:other@127.0.0.1:5432/hawkview_ci',
    'postgresql://hawkview_ci:hawkview_ci@localhost:5432/hawkview_ci',
    'postgres://hawkview_ci:hawkview_ci@127.0.0.1:5432/hawkview_ci',
    'postgresql://hawkview_ci:hawkview_ci@127.0.0.1:55999/hawkview_ci',
  ]) {
    const environment = qualified(); environment.DATABASE_URL = url;
    refuses(() => check(environment), url);
  }
});

test('every required identity value is load bearing, one at a time', () => {
  for (const key of Object.keys(qualified())) {
    const missing = qualified(); delete missing[key];
    refuses(() => check(missing), `missing ${key}`);
    const wrong = qualified(); wrong[key] = 'unexpected-value';
    refuses(() => check(wrong), `wrong ${key}`);
  }
});

test('the witness refuses to run without active kernel-level egress enforcement', () => {
  // Absence must refuse, not degrade. If the firewall step failed to install
  // its rules, this marker is missing and the witness does not run at all.
  const missing = qualified(); delete missing.HAWKVIEW_HAW70_EGRESS_ENFORCED;
  refuses(() => check(missing), 'missing enforcement marker');
  for (const value of ['0', 'true', 'yes', '']) {
    const wrong = qualified(); wrong.HAWKVIEW_HAW70_EGRESS_ENFORCED = value;
    refuses(() => check(wrong), `enforcement marker = ${JSON.stringify(value)}`);
  }
});

test('the branch is not hardcoded: any real branch works if the workflow ref agrees', () => {
  // Pinning one branch name would refuse every other dispatch, including on
  // main. Self-consistency is required instead.
  for (const ref of ['refs/heads/main', 'refs/heads/codex/haw70-serving-20261130',
    'refs/heads/feature/a-b_c.1']) {
    const environment = qualified();
    environment.GITHUB_REF = ref;
    environment.GITHUB_WORKFLOW_REF =
      `dharmik0431/hawkview-app/.github/workflows/quality-gates.yml@${ref}`;
    assert.equal(check(environment).qualified, true, ref);
  }
  // A tag ref, a bare name, and a workflow ref that disagrees are all refused.
  for (const ref of ['refs/tags/v1', 'main', '']) {
    const environment = qualified();
    environment.GITHUB_REF = ref;
    environment.GITHUB_WORKFLOW_REF =
      `dharmik0431/hawkview-app/.github/workflows/quality-gates.yml@${ref}`;
    refuses(() => check(environment), ref || '(empty)');
  }
});

test('job, ref, workflow-ref and run identity are all pinned', () => {
  for (const [key, value] of [
    ['GITHUB_JOB', 'frontend-quality'],
    ['GITHUB_REF', 'not-a-ref'],
    ['GITHUB_RUN_ID', '12'],
    ['GITHUB_RUN_ATTEMPT', '0'],
    ['GITHUB_WORKFLOW_REF', 'dharmik0431/hawkview-app/.github/workflows/other.yml@' + REF],
    ['RUNNER_ENVIRONMENT', 'self-hosted'],
    ['GITHUB_EVENT_NAME', 'pull_request'],
    ['HAWKVIEW_CI_MIGRATION_PROFILE', 'haw70-upgrade'],
  ]) {
    const environment = qualified(); environment[key] = value;
    refuses(() => check(environment), `${key}=${value}`);
  }
  // The workflow-ref must agree with the ref it claims, so a workflow file from
  // another branch cannot drive this one.
  const drifted = qualified();
  drifted.GITHUB_WORKFLOW_REF = 'dharmik0431/hawkview-app/.github/workflows/quality-gates.yml@refs/heads/main';
  refuses(() => check(drifted), 'workflow-ref must match GITHUB_REF');
});

test('the supplied environment is a claim: the actual checkout must agree', () => {
  refuses(() => check(qualified(), { actualCheckout: { head: 'e'.repeat(40), tree: TREE } }),
    'a different actual checkout cannot be qualified by a correct-looking environment');
  refuses(() => check(qualified(), { actualCheckout: { head: CANDIDATE, tree: 'not-a-tree' } }));
  refuses(() => check(qualified(), { actualCheckout: { head: CANDIDATE } }), 'both head and tree');
  refuses(() => check(qualified(), { actualCheckout: null }));
});

test('the materialized old build must be bound, and must be the released one', () => {
  refuses(() => check(qualified(), { materializedOldBuild: { ...oldBuild(), releasedCommit: CANDIDATE } }),
    'the old build must be the released commit, not the candidate');
  refuses(() => check(qualified(), { materializedOldBuild: { ...oldBuild(), schemaSha256: 'short' } }));
  refuses(() => check(qualified(), { materializedOldBuild: { ...oldBuild(), generatedClientFileCount: 0 } }),
    'an empty generated client is not an old client');
  refuses(() => check(qualified(), { materializedOldBuild: { ...oldBuild(), generatedClientByteTotal: 0 } }));
  const extra = { ...oldBuild(), unexpected: 1 };
  refuses(() => check(qualified(), { materializedOldBuild: extra }), 'exact keys');
});

test('ambient routing, preload and proxy variables refuse the target', () => {
  for (const key of ['PGHOST', 'PGUSER', 'PGPASSWORD', 'PGOPTIONS', 'PRISMA_QUERY_ENGINE_LIBRARY',
    'DOTENV_CONFIG_PATH', 'NODE_OPTIONS', 'NODE_PATH', 'DIRECT_URL', 'SHADOW_DATABASE_URL',
    'DATABASE_DIRECT_URL', 'HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY',
    'npm_config_node_options', 'npm_config_script_shell', 'npm_config_https_proxy']) {
    const environment = qualified(); environment[key] = 'anything';
    refuses(() => check(environment), key);
  }
  const tolerated = qualified(); tolerated.PGHOST = undefined;
  assert.equal(check(tolerated).qualified, true);
});

test('both source identities are pinned, and they must differ', () => {
  refuses(() => check(qualified(), { expectedReleasedCommit: CANDIDATE }));
  refuses(() => check(qualified(), { expectedCandidateCommit: 'HEAD' }));
  refuses(() => check(qualified(), { expectedReleasedCommit: RELEASED.toUpperCase() }));
  const drifted = qualified(); drifted.GITHUB_WORKFLOW_SHA = 'f'.repeat(40);
  refuses(() => check(drifted));
});

test('a refusal never carries a supplied value out of the boundary', () => {
  const leaky = qualified();
  leaky.DATABASE_URL = 'postgresql://leaked-user:leaked-secret@db.example.com:5432/hawkview_ci';
  try {
    check(leaky);
    assert.fail('must refuse');
  } catch (error) {
    assert.equal(error.message, HAW70_MIXED_VERSION_TARGET_FAILURE);
    for (const secret of ['leaked-user', 'leaked-secret', 'db.example.com']) {
      assert.equal(`${error.message}${error.stack ?? ''}`.includes(secret), false, secret);
    }
  }
});

test('exact input keys only', () => {
  refuses(() => assertHaw70MixedVersionWitnessTarget({ environment: qualified(),
    expectedCandidateCommit: CANDIDATE }));
  refuses(() => assertHaw70MixedVersionWitnessTarget({ environment: qualified(),
    expectedCandidateCommit: CANDIDATE, expectedReleasedCommit: RELEASED,
    actualCheckout: { head: CANDIDATE, tree: TREE }, materializedOldBuild: oldBuild(), extra: 1 }));
  refuses(() => assertHaw70MixedVersionWitnessTarget(null));
});

test('a spawn site accepts only an admission this guard issued, re-derived at invocation', () => {
  const environment = qualified();
  const admission = check(environment);
  assert.equal(requireHaw70WitnessAdmission(admission), admission);
  assert.equal(requireHaw70WitnessAdmission(admission, { actualCheckout: { head: CANDIDATE, tree: TREE } }), admission);
  const refused = (value, options, label) =>
    assert.throws(() => requireHaw70WitnessAdmission(value, options), /^Error: HAW70_WITNESS_NOT_ADMITTED$/, label);
  // NOT ISSUED: identical fields are not an admission.
  refused({ ...admission }, undefined, 'a copy');
  refused(JSON.parse(JSON.stringify(admission)), undefined, 'a serialized copy');
  refused(Object.freeze({ ...admission }), undefined, 'a frozen copy');
  refused(undefined, undefined, 'nothing');
  refused(null, undefined, 'null');
  // A RE-READ CHECKOUT must be the admitted one, exactly.
  refused(admission, { actualCheckout: { head: CANDIDATE, tree: 'e'.repeat(40) } }, 'another tree');
  refused(admission, { actualCheckout: { head: RELEASED, tree: TREE } }, 'another head');
  refused(admission, { actualCheckout: { head: CANDIDATE, tree: TREE, extra: 1 } }, 'extra keys');
  // THE ENVIRONMENT IS READ AGAIN, as it is now: each change made after the
  // admission refuses the same admission object.
  for (const [label, change] of [
    ['a preload', (env) => { env.NODE_OPTIONS = '--require /tmp/x.cjs'; }],
    ['a redirected database', (env) => { env.DATABASE_URL = `${HAW70_REGISTERED_CONNECTION}?host=elsewhere`; }],
    ['an ambient PG variable', (env) => { env.PGHOST = 'elsewhere'; }],
    ['egress enforcement withdrawn', (env) => { delete env.HAWKVIEW_HAW70_EGRESS_ENFORCED; }],
    ['another profile', (env) => { env.HAWKVIEW_CI_MIGRATION_PROFILE = 'haw70-upgrade'; }],
    ['another candidate sha', (env) => { env.GITHUB_SHA = 'f'.repeat(40); }],
  ]) {
    const live = qualified();
    const issued = check(live);
    assert.equal(requireHaw70WitnessAdmission(issued), issued, `${label}: admitted before the change`);
    change(live);
    refused(issued, undefined, label);
  }
});
