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
/**
 * THE EXACT REGISTERED FIXTURE, by string equality, exactly as
 * `haw70-upgrade-target.ts` pins it.
 *
 * Parsing and then checking the hostname is NOT a guard: the installed
 * `pg-connection-string` copies every query parameter into the config first and
 * only falls back to the URL authority `if (!config.host)` / `if (!config.port)`,
 * so `…@127.0.0.1:5432/hawkview_ci?host=elsewhere&port=1` resolves to
 * `elsewhere:1` while looking like loopback. A `socket:` protocol and a
 * `%2f`-encoded host are further routes to the same place. One exact string
 * admits none of them.
 */
const REGISTERED_CONNECTION = 'postgresql://hawkview_ci:hawkview_ci@127.0.0.1:5432/hawkview_ci';
const requireMatch = (condition) => { if (!condition) throw new Error(FAILURE); };

/**
 * ADMISSIONS ARE ISSUED, NOT SHAPED. Every admission this guard returns is
 * recorded here with the inputs it was derived from -- the environment by
 * reference, so a later check reads it as it is THEN -- and a spawn site
 * accepts only a recorded one (requireHaw70WitnessAdmission below).
 */
const ISSUED = new WeakMap();

/** Ambient routing, preload and alternate datasource families, refused outright. */
const FORBIDDEN_PREFIX = /^(PG|PRISMA_|DOTENV_)/i;
const FORBIDDEN_EXACT = /^(NODE_OPTIONS|NODE_PATH|DIRECT_URL|SHADOW_DATABASE_URL|DATABASE_DIRECT_URL|npm_config_node_options|npm_config_script_shell|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|npm_config_proxy|npm_config_https_proxy)$/i;

export function assertHaw70MixedVersionWitnessTarget(input) {
  try {
    requireMatch(Boolean(input) && typeof input === 'object' && !Array.isArray(input));
    requireMatch(Object.keys(input).sort().join(',')
      === 'actualCheckout,environment,expectedCandidateCommit,expectedReleasedCommit,materializedOldBuild');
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
      GITHUB_JOB: 'backend-quality',
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      GITHUB_REF_TYPE: 'branch',
      GITHUB_SHA: expectedCandidateCommit,
      GITHUB_WORKFLOW_SHA: expectedCandidateCommit,
      HAWKVIEW_CI_MIGRATION_PROFILE: 'fresh',
      HAWKVIEW_RUN_DATABASE_INTEGRATION_TESTS: '1',
      HAWKVIEW_CI_DISPOSABLE_POSTGRES: '1',
      HAWKVIEW_HAW70_MIXED_VERSION_WITNESS: '1',
      // KERNEL-LEVEL EGRESS ENFORCEMENT MUST ALREADY BE ACTIVE.
      //
      // Process-level transport substitution provably cannot be the boundary:
      // an ESM named import of a builtin function is a snapshot binding, so
      // reassigning the module object never reaches it, and a grandchild
      // process is outside the process entirely. That is measured, not
      // supposed. So the universal claim is the egress restriction applied to
      // the whole witness process tree, and this guard refuses to run without
      // it -- otherwise a runner where the restriction failed to install would
      // silently degrade to no isolation at all.
      HAWKVIEW_HAW70_EGRESS_ENFORCED: '1',
      HAWKVIEW_HAW70_RELEASED_COMMIT: expectedReleasedCommit,
      TZ: 'UTC',
    };
    for (const [key, value] of Object.entries(required)) requireMatch(environment[key] === value);
    // Run identity must be present and well formed, so evidence can be bound to
    // one actual run rather than to a replayable environment.
    requireMatch(typeof environment.GITHUB_RUN_ID === 'string' && /^[0-9]{6,}$/.test(environment.GITHUB_RUN_ID));
    requireMatch(typeof environment.GITHUB_RUN_ATTEMPT === 'string' && /^[1-9][0-9]*$/.test(environment.GITHUB_RUN_ATTEMPT));
    // The BRANCH IS NOT HARDCODED -- pinning one branch name would make this
    // guard refuse every other dispatch, including on main once the workflow
    // lives there. What is required instead is self-consistency: a real branch
    // ref, and a workflow ref that names THIS workflow file at exactly that
    // ref. Combined with GITHUB_SHA and GITHUB_WORKFLOW_SHA both equalling the
    // candidate, a workflow file from one commit still cannot drive a checkout
    // of another.
    requireMatch(typeof environment.GITHUB_REF === 'string'
      && /^refs\/heads\/[A-Za-z0-9._\/-]+$/.test(environment.GITHUB_REF));
    requireMatch(typeof environment.GITHUB_WORKFLOW_REF === 'string'
      && environment.GITHUB_WORKFLOW_REF
        === `dharmik0431/hawkview-app/.github/workflows/quality-gates.yml@${environment.GITHUB_REF}`);

    // The one registered fixture, by exact equality. No query, no fragment, no
    // alternate routing, no widened physical target.
    requireMatch(environment.DATABASE_URL === REGISTERED_CONNECTION);

    // THE SUPPLIED STRINGS ARE CLAIMS. The caller must also bind the ACTUAL
    // checkout and the ACTUAL materialized old build, so an environment that
    // merely says the right thing cannot qualify a different checkout.
    const { actualCheckout, materializedOldBuild } = input;
    requireMatch(Boolean(actualCheckout) && typeof actualCheckout === 'object');
    requireMatch(Object.keys(actualCheckout).sort().join(',') === 'head,tree');
    requireMatch(actualCheckout.head === expectedCandidateCommit);
    requireMatch(typeof actualCheckout.tree === 'string' && HEX40.test(actualCheckout.tree));
    requireMatch(Boolean(materializedOldBuild) && typeof materializedOldBuild === 'object');
    requireMatch(Object.keys(materializedOldBuild).sort().join(',')
      === 'generatedClientByteTotal,generatedClientFileCount,releasedCommit,schemaSha256');
    requireMatch(materializedOldBuild.releasedCommit === expectedReleasedCommit);
    requireMatch(typeof materializedOldBuild.schemaSha256 === 'string'
      && /^[0-9a-f]{64}$/.test(materializedOldBuild.schemaSha256));
    requireMatch(Number.isInteger(materializedOldBuild.generatedClientFileCount)
      && materializedOldBuild.generatedClientFileCount > 0);
    requireMatch(Number.isInteger(materializedOldBuild.generatedClientByteTotal)
      && materializedOldBuild.generatedClientByteTotal > 0);

    const admission = Object.freeze({
      kind: 'haw70-mixed-version-witness-target-v1',
      qualified: true,
      candidateCommit: expectedCandidateCommit,
      releasedCommit: expectedReleasedCommit,
      checkoutTree: actualCheckout.tree,
      oldSchemaSha256: materializedOldBuild.schemaSha256,
      connection: REGISTERED_CONNECTION,
      databaseHost: '127.0.0.1',
      databasePort: 5432,
      profile: 'fresh',
    });
    ISSUED.set(admission, Object.freeze({
      environment,
      expectedCandidateCommit,
      expectedReleasedCommit,
      actualCheckout: Object.freeze({ head: actualCheckout.head, tree: actualCheckout.tree }),
      materializedOldBuild: Object.freeze({ ...materializedOldBuild }),
    }));
    return admission;
  } catch {
    // One generic refusal, so no supplied value escapes through a message.
    throw new Error(FAILURE);
  }
}

export const HAW70_MIXED_VERSION_TARGET_FAILURE = FAILURE;
export const HAW70_REGISTERED_CONNECTION = REGISTERED_CONNECTION;

/**
 * RE-CHECKED WHERE A PROCESS IS ABOUT TO START, AT INVOCATION, NOT BY SHAPE.
 *
 * The witness admits itself through the guard above; every helper that spawns
 * something on its behalf -- the cron requester, the released migrate deploy --
 * presents that value here immediately before its spawn. It is accepted only
 * if:
 *
 *  - THIS GUARD ISSUED IT, in this process. An object carrying the same fields
 *    was never recorded and is refused.
 *  - THE WHOLE GUARD PASSES AGAIN, NOW: against the environment it was issued
 *    for, read as it is at this moment (a variable added or changed since the
 *    admission refuses), against `actualCheckout` when the caller re-reads it
 *    from Git (otherwise the checkout bound at issue), and against the same
 *    commits and old build -- and the re-derived admission equals this one.
 *
 * Every refusal is the same generic error.
 */
export function requireHaw70WitnessAdmission(admission, { actualCheckout } = {}) {
  const issued = admission !== null && typeof admission === 'object' ? ISSUED.get(admission) : undefined;
  if (issued === undefined) throw new Error('HAW70_WITNESS_NOT_ADMITTED');
  let again;
  try {
    again = assertHaw70MixedVersionWitnessTarget({
      environment: issued.environment,
      expectedCandidateCommit: issued.expectedCandidateCommit,
      expectedReleasedCommit: issued.expectedReleasedCommit,
      actualCheckout: actualCheckout === undefined ? { ...issued.actualCheckout } : actualCheckout,
      materializedOldBuild: { ...issued.materializedOldBuild },
    });
  } catch {
    throw new Error('HAW70_WITNESS_NOT_ADMITTED');
  }
  const keys = Object.keys(admission);
  if (keys.length !== Object.keys(again).length || keys.some((key) => again[key] !== admission[key])) {
    throw new Error('HAW70_WITNESS_NOT_ADMITTED');
  }
  return admission;
}
