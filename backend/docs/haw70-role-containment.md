# HAW-70 API, cron and maintenance role containment

Reconciliation, 3 December 2026, for the successor of `e40c8262a50fa4954b5cb9cd39f4798f5f062f4c`.
Released main and fallback: `8acedbf42fffa9e9933d454280a7567589c33507`.

Sources, all read-only and already on record:

- the repository's deployment blueprint (`render.yaml`), `backend/Dockerfile` and `backend/package.json`;
- the migrations, and the registered CI workflow;
- the archived log of registered fresh-install diagnostic run 47032057861 (backend job 144003169387, actual checkout e40c826);
- one read-only Render service listing made earlier in this session, dated 10 September 2026. It is historical and was not re-read.

Nothing was queried for this document: no database, live or local, and no provider API. No permission, grant, role or migration changes here, and the candidate stays inactive.

There are three kinds of evidence below, and they are never merged:

1. results from disposable CI databases with synthetic roles;
2. configured deployment paths, read from repository configuration;
3. production attestations that are unavailable, recorded exactly.

A result from one class is never used as a result in another. Neither the configuration nor the source comments establish the current effective login, the ownership of any installed object, or the absence of outside operator access.

## 1. Disposable CI results

The archived job holds nine cited TAP entries, all passing.

- **Eight execute physical assertions** against the job's disposable `postgres:16-alpine` database. It was bootstrapped as `hawkview_ci`, the image's initdb superuser. Each restricted role was created inside its test, then dropped or rolled back.
- **ok 175 does not touch a database.** It reads the alert-support migration's SQL text. It shows what that file declares, not what is installed.

| TAP entry (job 144003169387) | Kind | What it shows |
| --- | --- | --- |
| ok 175, forward alert-table migration restores exactly three deny-all RLS boundaries | Source text | The migration file enables RLS on exactly three alert tables. It creates no policy, uses no FORCE and contains no GRANT. Its `anon`/`authenticated` revocations are guarded by role existence. |
| ok 176, alert-table owner CRUD remains available while a non-bypass role is denied by RLS | Physical | The installed owner bypasses RLS. A synthetic role without ownership or BYPASSRLS is denied. |
| ok 333–334, audit / sync-state authority RLS guard rejects real restricted writes and preserves owner invalidation | Physical | Function-local `row_security = off` turns an RLS-filtered authority update into an error that rolls back the source write. The owner path still invalidates. |
| ok 335–336, audit / sync-state restricted scope moves cannot retain old and new tenant health pointers | Physical | A restricted move cannot leave both endpoints trusted. |
| ok 337, tenant lifecycle authority writes reject an RLS-dependent source writer | Physical | Tenant insert and delete authority writes fail closed for such a writer. |
| ok 338, snapshot RLS and authority permissions fail closed while unrelated resources remain writable | Physical | Missing ACL or row visibility on the snapshot path refuses. Other tables are unaffected. |
| ok 339, truncation refuses source, parent cascade and multi-table operations | Physical | The TRUNCATE refusal triggers (`ENABLE ALWAYS`) fire on direct, CASCADE and multi-table truncation, for a role holding an explicit TRUNCATE grant. |

What these do **not** show:

- **The identity production uses.** In CI, migrations and both API processes in the HAW-70 witnesses run as the container superuser. Witness results there are protocol evidence, not containment evidence.
- **Which of these objects production has.** Released 8acedbf has 81 migration directories.
  - It includes `20260915140000_security_alert_support_rls`, the migration behind ok 175–176.
  - It lacks the HAW-70 authority migrations behind ok 333–339. e40c826 adds 19 of them, from `20261109150000_tenant_health_source_authority_foundation` to `20261130190400_tenant_health_fold_headroom_reserve`.
  - This successor's headroom floor, `20261203120000_tenant_health_fold_headroom_floor`, is the twentieth. It has not executed anywhere.
- **Containment against an identity holding owner or equivalent DDL power.** Such an identity can disable a trigger, replace a function or reset its `row_security` setting. The guards contain a restricted or misconfigured writer, not that identity.

**Section 1 covers e40c826 only.** This successor's floor migration changes objects on the paths of the physical entries ok 333–338:

- **The append guard.** It replaces `tenant_health_assert_fold_headroom`, the statement-level `AFTER INSERT` trigger function on `tenant_health_source_invalidations`. Every invalidating append fires it, and the tests behind ok 333–336 and 338 reset it as one of their path guards. Its new body adds a per-row check against the scope's `headroom_id_floor`, and raises 22003 when that check fails.
- **The lifecycle functions.** It replaces the two functions behind ok 337, `tenant_health_authorize_on_tenant_insert` and `tenant_health_tombstone_on_tenant_delete`.
- **The floor itself.** It adds two floor columns to `tenant_health_source_authorities`, and a new `BEFORE INSERT` trigger, `tenant_health_anchor_headroom_floor`, that fills them. A tenant insert reaches it.

It does not touch the TRUNCATE refusal triggers behind ok 339, or the alert-table objects behind ok 175–176. None of the changed objects has executed in any registered run, so ok 333–338 say nothing about them yet. They await one.

The rollout, revert and fleet witness added in this successor is authored but has not executed. It runs as the same CI superuser, and it adds no role evidence.

## 2. Configured deployment paths (repository configuration)

There is one configured database-login path. The API and its startup step share the configured `DATABASE_URL`. The cron requester reaches the API over HTTPS.

| Path | What the repository configures | Where |
| --- | --- | --- |
| **API server** (`hawkview-api-dev`, Docker web service) | It serves with the configured `DATABASE_URL`. The variable is `sync: false`, so its value, and the role it names, is not in the repository. It deploys automatically on commits to `main`. | `render.yaml` |
| **API startup step** (migrations, DDL, triggers, functions) | The same container and environment as the server. The Dockerfile `CMD` runs `npm run db:migrate:deploy` (`prisma migrate deploy`) and then `exec node dist/main.js`, so both use the same configured `DATABASE_URL`. The historical 10 September listing showed the API's `dockerCommand` empty, so this `CMD` was what ran then. | `backend/Dockerfile:52`, `backend/package.json` |
| **Cron requester** (`hawkview-sync-dev`, every 5 minutes) | `dockerCommand: node scripts/trigger-scheduled-sync.mjs` replaces the Dockerfile `CMD`, so the startup migration step does not run in it. Its declared environment is only `SCHEDULER_SHARED_SECRET`. The requester's source imports only `scheduled-sync-trigger.mjs` and POSTs over HTTPS to `SCHEDULER_TARGET_URL` (default `https://api.hawkviewapp.com/api/internal/sync/due-tenants`). It opens no database connection. Any write it causes runs inside the API process, under the API's configured login. | `render.yaml`, `backend/scripts/trigger-scheduled-sync.mjs` |
| **Repository maintenance callers** | The historical reconciliation runner has no non-test caller. No service, cron or script in the repository imports it. This says nothing about access from outside the repository, such as the database provider's console. That access is not established either way. | source search, 3 December |
| **Intent recorded in source** | The 9 September lockdown migration's comment says the backend connects as `postgres`, which owned the 42 tables of that time and holds BYPASSRLS. It says Supabase `anon` and `authenticated` grants were revoked, and RLS was enabled without `FORCE`. This is a statement in a migration file, not an attestation of today's login or ownership. | `20260909120000_lock_down_public_schema_grants_and_rls` |

**What follows, and what does not.**

- **An owner or BYPASSRLS writer.** It is not subject to RLS, so it avoids the RLS-dependent refusal the guards add. Ordinary invalidation still runs for it, and the TRUNCATE refusal still applies to it: `ENABLE ALWAYS` triggers fire for owners too.
- **A restricted, RLS-dependent writer.** It is refused instead of leaving stale authority, as section 1's synthetic roles show.
- **Who can step outside the protocol.** An identity with owner or equivalent DDL power over these objects can disable or replace the guards. An identity with write access to `tenant_health_source_invalidations` or the authority table, or with ownership of `tenant_health_source_invalidations_id_seq`, can do the rest: supply an explicit log id, reset the sequence, or write floors and `source_revision` outside the protocol functions. Each of those breaks the protocol's invariants, as the floor migration's trust-boundary comment states. Whether the configured login holds these powers in production is unattested (section 3).
- **The cron requester** holds no database credential, by its declared configuration and source.
- **Revocations.** The migrations revoke the sequence and the protocol functions from `PUBLIC`, `anon` and `authenticated`. The `anon` and `authenticated` revocations are skipped where those roles do not exist, as in the CI image. They are source statements, not physically shown.
- **Replica mode.** Only the twelve TRUNCATE refusal triggers are `ENABLE ALWAYS`. Every invalidation trigger is an ordinary trigger, so a session with `session_replication_role = replica` would skip invalidation and leave stale authority. Whether any production login can set that parameter is unattested.

**Caveat.** A blueprint lists only the variables it declares. A variable set only in the provider's dashboard would not appear. Neither the cron's live environment nor the API's actual role was read for this document.

## 3. Unavailable production attestations

Every row below has the status **unavailable — not attested**. No attestation exists in the repository or in the delivery record. Obtaining one needs a read of the production database catalog or of the provider's role settings, and this scope does not authorize that. The rows are listed so a later, separately authorized read can answer each one exactly.

| Axis | Attestation required | Not accepted as a substitute |
| --- | --- | --- |
| Login identity | The role behind the API's `DATABASE_URL`: `rolsuper`, `rolbypassrls`, `rolcreaterole`, `rolreplication`, `rolinherit`. | The migration comment in section 2; the CI superuser; the September listing. |
| Installed ownership | `relowner` of every tenant-health source, authority, log and receipt table, and of every function and sequence. Which logins can `ALTER` or `DROP` them. | Section 1 results; the startup step sharing the server's `DATABASE_URL`. |
| Grants and RLS | `relrowsecurity` and `relforcerowsecurity`, `pg_policy`, and table, function and sequence ACLs and default ACLs for every login and for `anon` and `authenticated`. | The lockdown migration's intent; ok 175's source-text check. |
| Inheritance and `SET ROLE` | `pg_auth_members` (with admin, inherit and set options) for the API login. Whether it can become an owner or a bypass role. | Absence of `SET ROLE` in source code. |
| DDL and trigger authority | Who can disable or replace the invalidation and refusal triggers, or reset a function's `row_security`. Any installed event triggers. | The fact that a guard exists in a migration. |
| Protocol sequence and floor authority | Which logins can call `setval`, supply explicit ids to `tenant_health_source_invalidations`, or update floors and `source_revision` outside the protocol functions. These are the ACLs and ownership of the log, its sequence and the authority table. | The migrations' REVOKE statements; the floor migration's trust-boundary comment. |
| Replication authority | Whether any production login can set `session_replication_role` (superuser, or `SET` privilege on the parameter), and whether any logical replication or apply worker writes these tables. | ENABLE ALWAYS on the TRUNCATE guards alone. |
| Outside operator access | Which people or tools hold a database login outside the API, such as the provider console, and with what role. | The absence of a repository caller. |
| Cron environment | Whether the cron's live environment carries any database credential. | The blueprint's declared variables. |
| Deployed revision and schema | The revision production actually serves, and its `_prisma_migrations`. Production is expected to be at 8acedbf, without the HAW-70 authority migrations, but that was not read. | autoDeploy settings. |

**Promotion consequence.** The candidate's role-dependent claims are stated only for section 1's synthetic roles:

- An owner or BYPASSRLS writer gets no RLS-dependent refusal, and ordinary invalidation and the TRUNCATE refusal still apply to it.
- A restricted writer fails closed.

Applying either to production requires the attestations above. Until they exist, this document makes no statement that production containment holds or fails. Trusted DDL and sequence powers in particular remain unattested.
