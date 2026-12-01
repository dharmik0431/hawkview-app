/**
 * Fail closed BEFORE the mixed-version child imports an application or opens a
 * database.
 *
 * A receipt field saying `executionAllowed: false`, or an assertion the parent
 * made, is not authorization: the child is the process that will connect, so
 * the child is where the check has to live, and it has to run before the
 * application is imported rather than after. This mirrors the discipline of
 * `inspectHaw70UpgradeTarget` -- a closed environment plus an exact hosted
 * registered-disposable identity -- but pins this witness's own profile and
 * marker, and additionally pins BOTH source identities, because a mixed-version
 * witness is only meaningful for one exact old/new pair.
 *
 * Every refusal is the same generic error. A validator message must never carry
 * an environment value out of this boundary.
 */

const HEX40 = /^[0-9a-f]{40}$/;
const FAILURE = 'HAW-70 mixed-version witness target is not qualified';
const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);
const requireMatch = (condition) => { if (!condition) throw new Error(FAILURE); };

/** Ambient routing, preload and alternate datasource families, refused outright. */
const FORBIDDEN_PREFIX = /^(PG|PRISMA_|DOTENV_)/i;
const FORBIDDEN_EXACT = /^(NODE_OPTIONS|NODE_PATH|DIRECT_URL|SHADOW_DATABASE_URL|DATABASE_DIRECT_URL|npm_config_node_options|npm_config_script_shell|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|npm_config_proxy|npm_config_https_proxy)$/i;

export function assertHaw70MixedVersionWitnessTarget(input) {
  try {
    requireMatch(Boolean(input) && typeof input === 'object' && !Array.isArray(input));
    requireMatch(Object.keys(input).sort().join(',')
      === 'environment,expectedCandidateCommit,expectedReleasedCommit');
    const { environment, expectedCandidateCommit, expectedReleasedCommit } = input;
    requireMatch(Boolean(environment) && typeof environment === 'object' && !Array.isArray(environment));
    requireMatch(typeof expectedCandidateCommit === 'string' && HEX40.test(expectedCandidateCommit));
    requireMatch(typeof expectedReleasedCommit === 'string' && HEX40.test(expectedReleasedCommit));
    requireMatch(expectedCandidateCommit !== expectedReleasedCommit);

    for (const key of Object.keys(environment)) {
      if (FORBIDDEN_PREFIX.test(key) || FORBIDDEN_EXACT.test(key)
        || (/DATABASE_URL$/i.test(key) && key !== 'DATABASE_URL')) {
        requireMatch(environment[key] === undefined);
      }
    }

    // The registered hosted disposable identity, exactly. `GITHUB_SHA` and
    // `GITHUB_WORKFLOW_SHA` must both equal the candidate, so a workflow file
    // from one commit cannot drive a checkout of another.
    const required = {
      CI: 'true',
      GITHUB_ACTIONS: 'true',
      RUNNER_ENVIRONMENT: 'github-hosted',
      RUNNER_OS: 'Linux',
      GITHUB_REPOSITORY: 'dharmik0431/hawkview-app',
      GITHUB_SERVER_URL: 'https://github.com',
      GITHUB_API_URL: 'https://api.github.com',
      GITHUB_WORKFLOW: 'Required quality gates',
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      GITHUB_REF_TYPE: 'branch',
      GITHUB_SHA: expectedCandidateCommit,
      GITHUB_WORKFLOW_SHA: expectedCandidateCommit,
      HAWKVIEW_CI_MIGRATION_PROFILE: 'fresh',
      HAWKVIEW_RUN_DATABASE_INTEGRATION_TESTS: '1',
      HAWKVIEW_CI_DISPOSABLE_POSTGRES: '1',
      HAWKVIEW_HAW70_MIXED_VERSION_WITNESS: '1',
      HAWKVIEW_HAW70_RELEASED_COMMIT: expectedReleasedCommit,
      TZ: 'UTC',
    };
    for (const [key, value] of Object.entries(required)) requireMatch(environment[key] === value);

    // The disposable target, on loopback, with a database name that cannot be
    // mistaken for anything long-lived.
    const raw = environment.DATABASE_URL;
    requireMatch(typeof raw === 'string' && raw.length > 0);
    let url;
    try { url = new URL(raw); } catch { requireMatch(false); }
    requireMatch(url.protocol === 'postgresql:' || url.protocol === 'postgres:');
    requireMatch(LOOPBACK.has(url.hostname));
    requireMatch(/^\/hawkview_ci(_[a-z0-9_]+)?$/.test(url.pathname));

    return Object.freeze({
      kind: 'haw70-mixed-version-witness-target-v1',
      qualified: true,
      candidateCommit: expectedCandidateCommit,
      releasedCommit: expectedReleasedCommit,
      databaseHost: url.hostname,
      databasePort: Number(url.port || 5432),
      profile: 'fresh',
    });
  } catch {
    // One generic refusal, so no supplied value escapes through a message.
    throw new Error(FAILURE);
  }
}

export const HAW70_MIXED_VERSION_TARGET_FAILURE = FAILURE;
