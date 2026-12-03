# HAW-70 writer permission boundary

Design checkpoint, 14 November 2026. Reviewed source parent:
`416c81baaf2e7dbb6d66ff4c4586869b362f29d3`, based on protected main
`a15951997b6734b9fc612717cf965c9f9651176c`.
This document changes no permissions, migrations, reader gate or receipt generation.
The incomplete candidate remains inactive. No physical database was used for this review.

Follow-up local implementation: an unpublished forward migration now adds the
function-local error-on-RLS guard to all four authority-writing trigger functions.
Three additional registered physical cases specify audit/sync source denial,
committed unguarded negative controls, guarded INSERT/UPDATE/DELETE rollback,
missing-ACL rejection, owner invalidation and tenant lifecycle rejection. The
negative controls restore the guard before committing their fixture writes.
These cases have not executed in PostgreSQL. SET LOCAL ROLE probes effective DML
rights only; an administrator session cannot prove production login containment.
At that checkpoint, TRUNCATE guards, actual runtime role attestation, complete activation/preflight
and cross-scope restricted-writer coverage remain open. The earlier design below
states the full acceptance target; this slice does not complete it.

A further unpublished slice adds BEFORE STATEMENT TRUNCATE refusal guards on
audit logs, sync states, tenants, organizations, health snapshots and source
authorities. Only these six guards use ENABLE ALWAYS, so their refusal also
applies in replica mode; other triggers are unchanged. A registered physical
witness specifies a rollback-only unguarded audit truncation, direct and parent
CASCADE refusal, both source-table orders, a preceding temporary-table sentinel,
and effective roles with explicit TRUNCATE grants but no RLS-visible source rows.
Every truncation attempt is rolled back even if its expected refusal fails.
This witness has not executed. Owners can still disable or drop guards, runtime
role attestation is absent, and future health sources need their own coverage.
The partial receipt and inactive reader/preflight remain unchanged.

The next local test extension specifies three restricted-role parent/history
CASCADE attempts. It derives the dependent ordinary-table set from all foreign
keys, grants TRUNCATE on that set only inside the attempt, verifies each effective
privilege and absence of owner rights, then requires the initiating table's exact
refusal. The role has no RLS-visible parent rows. It rejects partitioned, inherited,
foreign or non-public relations rather than treating this graph as universal.
Every attempt rolls back its grants and sentinel update before observer checks.
The physical test count remains twenty-two; this extends the existing truncation
case, and none has run locally. No migration or runtime contract changes here.

A further registered test extension covers audit and sync-state moves within an
organization and across two fixture organizations. The source policy explicitly
permits both endpoints. Its negative control commits an actual move with both
old health pointers unchanged, restoring the matching function's guard before
commit. A guarded reverse move must reject at that authority function and leave
source, all three authorities and history unchanged. An owner reverse move must
invalidate both endpoints exactly once at commit while preserving the third scope.
These are four prepared subcases in two new top-level tests, bringing the physical
case count to twenty-four; none has executed. No production policy or migration
changes, actual login-containment proof or reader activation is implied.

## Observed source contract

- The [historical RLS migration](../prisma/migrations/20260909120000_lock_down_public_schema_grants_and_rls/migration.sql)
  describes a Prisma backend using the postgres owner/BYPASSRLS identity. It enables
  RLS without FORCE or policies on the source tables, including audit logs, sync
  states, tenants and organizations. This comment is historical intent, not an
  attestation of today's API, cron or maintenance identities.
- The [authority table](../prisma/migrations/20261109150300_tenant_health_source_authority_table/migration.sql)
  also enables RLS without FORCE or policies. Its public, anon and authenticated
  grants are revoked. Authority has an organization cascade FK but no tenant FK,
  permitting a deleted tenant's tombstone to survive.
- The [audit invalidator](../prisma/migrations/20261113031300_tenant_health_audit_source_revision/migration.sql),
  [sync-state invalidator](../prisma/migrations/20261114191500_tenant_health_sync_state_source_revision/migration.sql),
  [tenant tombstone](../prisma/migrations/20261113021500_tenant_health_tenant_deletion_tombstone/migration.sql)
  and [tenant insertion](../prisma/migrations/20261113144000_tenant_health_authority_on_tenant_insert/migration.sql)
  functions use default invoker security, qualified authority references and
  `search_path = pg_catalog`. At the reviewed parent, none sets
  `row_security = off`. Invalidation permits
  zero authority updates intentionally: missing/dead authority stays untrusted.
- At the reviewed parent, source invalidation covers INSERT/UPDATE/DELETE without source TRUNCATE guards.
  The [receipt mutation guard](../prisma/migrations/20261113170000_tenant_health_reconciliation_marker/migration.sql)
  rejects TRUNCATE only on its receipt table. It does not guard source tables.
- [Registered database CI](../../.github/workflows/quality-gates.yml) uses a
  PostgreSQL 16 container bootstrap identity for migrations and database tests.
  That owner/admin fixture alone cannot prove a restricted runtime writer contract.

## Distinguish permission outcomes

PostgreSQL applies default-deny RLS when no policy applies; table owners normally
bypass RLS, as do superusers and BYPASSRLS roles. Bypass does not grant missing table
privileges. Whole-table TRUNCATE is outside RLS.
[PostgreSQL 16 RLS](https://www.postgresql.org/docs/16/ddl-rowsecurity.html)

The following are source-derived predictions, not executed database results:

| Effective writer access | Required distinction in the witness |
| --- | --- |
| Source grants but source RLS denies rows | UPDATE/DELETE changes zero source rows; INSERT is rejected. This is not a reproduced stale-authority write. |
| Source write allowed; authority ACL missing | Authority access fails with insufficient privilege and rolls back the source mutation. |
| Source write allowed; authority SELECT/UPDATE granted; live authority hidden by RLS | An invoker UPDATE can affect zero authority rows while the source mutation commits. A privileged reader can still see the previous current pointer. |
| Supported owner/bypass identity with required ACL | Ordinary trigger invalidation should update the exact live authority atomically; this still needs physical proof. |

The third row requires a real source-side exception, such as a scoped source policy
or source ownership, plus authority ACLs without authority row visibility. Mere
grants on today's default-deny source tables do not reproduce it. Missing/dead
authority and a hidden live row must be tested separately. This is a conditional
unsupported-role configuration gap, not evidence that production uses that role.

Function EXECUTE revocations do not establish the effective writer contract.
Test installed-trigger execution under each writer identity; do not infer the
result solely from the trigger function's ACL.

## Proposed bounded correction

For a follow-up migration, evaluate a function-local `SET row_security = off` on
each authority-writing trigger function. PostgreSQL then errors where row policies
would apply; it does not grant visibility or bypass RLS. Even an all-allow policy
does not make that role exempt from the error. This would reject unsupported
RLS-dependent writers instead of silently filtering the authority update, while
retaining the documented owner/bypass contract. The exact exception and full
transaction rollback must be established by registered CI.
[PostgreSQL 16 row_security](https://www.postgresql.org/docs/16/runtime-config-client.html#GUC-ROW-SECURITY)

Do not replace the legitimate zero-row missing/dead-authority behavior with an
unqualified row-count assertion. Do not broadly FORCE RLS or introduce grants as
part of this correction. SECURITY DEFINER is a separate design option requiring
explicit ownership, minimum privileges, safe name resolution and adversarial
temporary-object tests; it is not approved by this audit.
[Function security](https://www.postgresql.org/docs/16/sql-createfunction.html)

## Operations that bypass ordinary invalidation

TRUNCATE requires its own privilege and fires TRUNCATE triggers instead of DELETE
triggers; CASCADE may extend the affected table set. Before activation, either
install explicit refusal guards on all participating source/parent truncation
paths or prove that every supported runtime/maintenance identity is denied those
operations. A receipt-table guard is insufficient.
[PostgreSQL 16 TRUNCATE](https://www.postgresql.org/docs/16/sql-truncate.html)

An owner can disable ordinary source triggers. A superuser or appropriately
authorized parameter setter can select replica mode, suppressing default-mode
triggers and FK checks. BYPASSRLS alone does neither. The protocol cannot protect
itself against an administrator who can replace or disable its enforcement.
[ALTER TABLE](https://www.postgresql.org/docs/16/sql-altertable.html),
[replication role](https://www.postgresql.org/docs/16/runtime-config-client.html#GUC-SESSION-REPLICATION-ROLE)

Consequently, enumerate the trusted DDL/maintenance boundary. An eventual authorized
attestation must cover API, cron, older writers and maintenance identities, effective
role membership/SET ROLE, ownership, ACLs, RLS policies/FORCE, parameter privileges
and trigger enablement. No production identity has been inspected in this step.
A historical receipt is not a perpetual proof against later privilege/DDL drift.

## Registered disposable-PostgreSQL acceptance

1. Establish the intended owner/bypass positive control with real audit and sync
   source mutations, exact revision changes and a second client's committed read.
2. Build a restricted, source-allowed fixture with authority ACL but hidden live
   authority. Verify the role is neither superuser, BYPASSRLS nor authority owner,
   and cannot inherit those rights. In an isolated negative-control fixture using
   the unguarded function, require exactly one committed source change and the
   old pointer visible to a privileged observer. No zero-source-row success.
3. Under the guarded candidate, require an error and complete rollback of the
   same source change and authority state. Cover source INSERT/UPDATE/DELETE and
   both tenant lifecycle functions, including cross-scope source movement.
4. Separate controls must prove missing authority ACL produces a permission error,
   source-side RLS denial does not count as invalidation, and missing/dead authority
   retains the intended untrusted behavior for the supported role.
5. For every supported role, test direct source and parent CASCADE TRUNCATE refusal
   with unchanged source/authority state. Cover multi-table requests and unrelated
   tenant isolation; do not rely on DELETE triggers for this assertion.
6. Require denied trigger disabling/replica-mode changes for ordinary writer roles,
   or a separately reviewed maintenance protocol. Deliberately corrupted disposable
   fixtures must fail the future activation/preflight check; restoring them cannot
   create production proof. This document does not implement that check.
7. Verify installed function settings, role preconditions, trigger modes and the
   expected migration generation on the exact tested head. Skipped tests, zero
   mutations or owner-only tests do not satisfy the restricted-role cases.

Fixtures may create uniquely named NOLOGIN roles only in the registered disposable
CI database. Use explicit grants and scoped policies, independent writer/observer
connections, bounded waits and guaranteed RESET ROLE/transaction cleanup; remove
only test-created objects and roles. Never exercise this matrix on local/live DBs.

## Provider default grants on the private protocol objects

A hosted provider's default privileges can grant each table, view, sequence and
function the creating role makes in `public` to its `service_role`, which
bypasses row level security. The HAW-70 migrations revoke `PUBLIC`, `anon` and
`authenticated`, but on such a database `service_role` would still receive
direct DML, sequence and EXECUTE rights on the private protocol state.

**Scope.** Exactly the 24 HAW-70 private protocol objects: the authority, append
log and reconciliation-marker tables, the effective-state view, the observation
and append-id sequences, and the eighteen protocol functions. Nothing released
main ships is touched, so `service_role` keeps every grant it holds on main's
objects, `tenant_health_snapshots` included, and on anything outside `public`
such as the provider's authentication schema. No default privilege is altered.

**Placement: inside each creating transaction.** A single revoke at the end of
the candidate would leave each earlier committed state exposed, both while the
deployment runs and after a later migration fails. So each of the thirteen
migrations that creates a private object ends with one block, immediately before
its `COMMIT`, naming exactly the objects that transaction creates.
`20261130190300` drops and re-creates `tenant_health_begin_publication(uuid,
uuid)`, which gives it a fresh default, so its block restricts it again. The
block is the same code in every migration; only its target list differs. It:

- does nothing where `service_role` does not exist;
- refuses if `service_role` is a superuser, since no object grant contains one;
- resolves each target by exact name and kind and refuses if it is missing, of
  another kind, owned by `service_role`, or not owned by the applying role,
  because a non-owner `REVOKE` only warns and revokes nothing;
- revokes `ALL` from `service_role` by catalog-derived identity;
- then refuses if `service_role` still holds any grant entry from any grantor,
  any column grant, or any effective privilege by any route, which also covers
  rights inherited through a role membership.

A refusal aborts that migration's transaction, so its objects never commit and
the deployment stops before the application starts.

**Consequences.** After the restriction, `service_role` and anything that
inherits it or `SET ROLE`s to it cannot read or write the private state or call
the protocol functions. Every HAW-70 function is `SECURITY INVOKER`, so a
`service_role` write that reaches an HAW-70 invalidator on an input table is
refused with `42501` and rolls back as a whole. It is never accepted without its
invalidation. The repository's own service-key use goes to the provider's
authentication API, and supported data writes go through Prisma as the owning
role. Out-of-repository use of `service_role` for data writes is not attested
here.

**What the registered suites check, source and disposable CI only.** The
database suite replays each block from its migration's committed bytes, in
deployment order, in one rolled-back transaction with a provider-like role and
default. It checks:

- each block restricts exactly the objects it lists, against the real objects;
- objects listed later keep the default until their own block runs;
- nothing else moves, including main's objects and a modelled authentication
  schema owned by another role;
- intentional unrelated reads and writes and the authentication model survive;
- a `service_role` input write is refused atomically, with the tenant row,
  authority, append log and the non-transactional append-id sequence unchanged;
- the real capture and publisher still run as the owner-rights identity.

Eleven mutation controls, each confirmed applied, cover:

- an omitted target and a disabled revoke;
- inherited access to a table, a function and a sequence;
- a column grant from another grantor;
- a superuser provider and a non-owner applier;
- a target owned by the provider, a kind mismatch and a missing target.

Each refusal is asserted with the target it names. That each block lists
exactly what its own transaction creates is read from the bytes by the runner
suite's static check, not by this replay. The staged upgrade is specified to
observe the real committed boundaries of a Prisma deployment under the model
(see `haw70-upgrade-runner.md`).

**Residuals, not claimed contained.**

- A `pg_read_all_data` member still reads the private tables, the view and the
  sequences. No object grant removes that.
- An owner or member of the owning role keeps the owner's rights. Membership is
  an identity decision.
- PostgreSQL 17 `MAINTAIN` is handled in the block but not exercised on the
  PostgreSQL 16 CI.
- The provider's own role topology is modelled, not read.

**Deployment risk.** These checks fail closed. If the applying role does not own
the objects it creates, or `service_role` is a superuser or inherits access, the
first creating migration (`20261109150300`) raises and the deployment stops
before the application starts. What is left is not the previous schema:

- the three HAW-70 migrations before it (`20261109150000`, `150100`, `150200`)
  stay committed. On `tenant_health_snapshots` they add three nullable columns
  and `NOT VALID` checks, re-add its two foreign keys `NOT VALID`, and build a
  concurrent unique index with the unique constraint attached to it. No private
  object exists yet.
- Prisma records `20261109150300` as failed, so every later
  `prisma migrate deploy` refuses until an operator resolves that row. This
  document does not prescribe that recovery.

## Release state and fallback

This audit adds no database test execution. The parent still has eighteen skipped
top-level physical tests, including sixteen prepared cascade subcases. Its existing
repair generation is partial and unchanged; do not extend its receipt to cover
permission safety or the later sync-state migration. Keep the reader inactive until
the complete writer set, repair, reader aging and failure cases pass exact-head CI
and authorized independent source review. Follow the protected merge and configured
automatic release path, then verify actual health and authenticated freshness.
The operational fallback remains protected main; preserve this inactive branch and
archives without installing partial migrations or manually repairing production.
