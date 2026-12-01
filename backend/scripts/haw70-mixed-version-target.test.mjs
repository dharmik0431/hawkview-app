import assert from 'node:assert/strict';
import test from 'node:test';
import { assertHaw70MixedVersionWitnessTarget, HAW70_MIXED_VERSION_TARGET_FAILURE }
  from './haw70-mixed-version-target.mjs';

const CANDIDATE = 'a'.repeat(40);
const RELEASED = 'b'.repeat(40);
const qualified = () => ({
  CI: 'true', GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted', RUNNER_OS: 'Linux',
  GITHUB_REPOSITORY: 'dharmik0431/hawkview-app', GITHUB_SERVER_URL: 'https://github.com',
  GITHUB_API_URL: 'https://api.github.com', GITHUB_WORKFLOW: 'Required quality gates',
  GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF_TYPE: 'branch',
  GITHUB_SHA: CANDIDATE, GITHUB_WORKFLOW_SHA: CANDIDATE,
  HAWKVIEW_CI_MIGRATION_PROFILE: 'fresh', HAWKVIEW_RUN_DATABASE_INTEGRATION_TESTS: '1',
  HAWKVIEW_CI_DISPOSABLE_POSTGRES: '1', HAWKVIEW_HAW70_MIXED_VERSION_WITNESS: '1',
  HAWKVIEW_HAW70_RELEASED_COMMIT: RELEASED, TZ: 'UTC',
  DATABASE_URL: 'postgresql://witness:witness@127.0.0.1:5432/hawkview_ci',
});
const check = (environment, overrides = {}) => assertHaw70MixedVersionWitnessTarget({
  environment, expectedCandidateCommit: CANDIDATE, expectedReleasedCommit: RELEASED, ...overrides });

test('the registered hosted disposable target qualifies, and reports what it qualified', () => {
  const target = check(qualified());
  assert.equal(target.qualified, true);
  assert.equal(target.candidateCommit, CANDIDATE);
  assert.equal(target.releasedCommit, RELEASED);
  assert.equal(target.databaseHost, '127.0.0.1');
  assert.equal(target.databasePort, 5432);
  assert.equal(target.profile, 'fresh');
  assert.equal(Object.isFrozen(target), true);
});

test('every required identity value is load bearing, one at a time', () => {
  // Not a blanket "bad env refuses": each key is removed and then corrupted on
  // its own, so no single check can be missing and still let this pass.
  for (const key of Object.keys(qualified())) {
    const missing = qualified(); delete missing[key];
    assert.throws(() => check(missing), new RegExp(HAW70_MIXED_VERSION_TARGET_FAILURE), `missing ${key}`);
    const wrong = qualified(); wrong[key] = key === 'DATABASE_URL'
      ? 'postgresql://witness:witness@127.0.0.1:5432/production' : 'unexpected-value';
    assert.throws(() => check(wrong), new RegExp(HAW70_MIXED_VERSION_TARGET_FAILURE), `wrong ${key}`);
  }
});

test('a self-hosted or non-dispatch runner cannot qualify', () => {
  for (const [key, value] of [['RUNNER_ENVIRONMENT', 'self-hosted'], ['GITHUB_EVENT_NAME', 'pull_request'],
    ['RUNNER_OS', 'macOS'], ['HAWKVIEW_CI_DISPOSABLE_POSTGRES', '0'],
    ['HAWKVIEW_CI_MIGRATION_PROFILE', 'haw70-upgrade']]) {
    const environment = qualified(); environment[key] = value;
    assert.throws(() => check(environment), new RegExp(HAW70_MIXED_VERSION_TARGET_FAILURE), `${key}=${value}`);
  }
});

test('ambient routing, preload and proxy variables refuse the target', () => {
  for (const key of ['PGHOST', 'PGUSER', 'PGPASSWORD', 'PRISMA_QUERY_ENGINE_LIBRARY', 'DOTENV_CONFIG_PATH',
    'NODE_OPTIONS', 'NODE_PATH', 'DIRECT_URL', 'SHADOW_DATABASE_URL', 'DATABASE_DIRECT_URL',
    'HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY', 'npm_config_node_options',
    'npm_config_script_shell', 'npm_config_https_proxy']) {
    const environment = qualified(); environment[key] = 'anything';
    assert.throws(() => check(environment), new RegExp(HAW70_MIXED_VERSION_TARGET_FAILURE), key);
  }
  // Present-but-undefined is not "set", so a spawned closed environment that
  // merely enumerates the key is not refused.
  const tolerated = qualified(); tolerated.PGHOST = undefined;
  assert.equal(check(tolerated).qualified, true);
});

test('only a loopback disposable database is accepted', () => {
  for (const url of [
    'postgresql://witness:witness@db.example.com:5432/hawkview_ci',
    'postgresql://witness:witness@10.0.0.5:5432/hawkview_ci',
    'postgresql://witness:witness@127.0.0.1:5432/hawkview_production',
    'postgresql://witness:witness@127.0.0.1:5432/',
    'mysql://witness:witness@127.0.0.1:3306/hawkview_ci',
    'not-a-url',
  ]) {
    const environment = qualified(); environment.DATABASE_URL = url;
    assert.throws(() => check(environment), new RegExp(HAW70_MIXED_VERSION_TARGET_FAILURE), url);
  }
  const suffixed = qualified();
  suffixed.DATABASE_URL = 'postgres://witness:witness@localhost:55999/hawkview_ci_mixed';
  const target = check(suffixed);
  assert.equal(target.databasePort, 55999);
});

test('both source identities are pinned, and they must differ', () => {
  assert.throws(() => check(qualified(), { expectedReleasedCommit: CANDIDATE }),
    new RegExp(HAW70_MIXED_VERSION_TARGET_FAILURE), 'one pair, not the same commit twice');
  assert.throws(() => check(qualified(), { expectedCandidateCommit: 'HEAD' }),
    new RegExp(HAW70_MIXED_VERSION_TARGET_FAILURE));
  assert.throws(() => check(qualified(), { expectedReleasedCommit: RELEASED.toUpperCase() }),
    new RegExp(HAW70_MIXED_VERSION_TARGET_FAILURE), 'raw lowercase hex only');
  // A workflow file from another commit driving this checkout is refused.
  const drifted = qualified(); drifted.GITHUB_WORKFLOW_SHA = 'c'.repeat(40);
  assert.throws(() => check(drifted), new RegExp(HAW70_MIXED_VERSION_TARGET_FAILURE));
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
  assert.throws(() => assertHaw70MixedVersionWitnessTarget({ environment: qualified(),
    expectedCandidateCommit: CANDIDATE }), new RegExp(HAW70_MIXED_VERSION_TARGET_FAILURE));
  assert.throws(() => assertHaw70MixedVersionWitnessTarget({ environment: qualified(),
    expectedCandidateCommit: CANDIDATE, expectedReleasedCommit: RELEASED, extra: 1 }),
  new RegExp(HAW70_MIXED_VERSION_TARGET_FAILURE));
  assert.throws(() => assertHaw70MixedVersionWitnessTarget(null),
    new RegExp(HAW70_MIXED_VERSION_TARGET_FAILURE));
});
