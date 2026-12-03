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

One HAW-70 function later adopts it: the organization discard, under
*Organization deletion* below, with its ownership, path and temporary-object
test stated there. Every other HAW-70 function runs with its invoker's rights.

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

**Scope.** The 24 HAW-70 private protocol objects: the authority, append-log and
reconciliation-marker tables, the effective-state view, the observation and
append-id sequences, and the eighteen protocol functions. Twenty-two are
restricted. The two pure input helpers are allowlisted (see below) and keep
exactly the provider's default `EXECUTE`. Nothing released main ships is
touched, so `service_role` keeps every grant it holds on main's objects,
`tenant_health_snapshots` included, and on anything outside `public`, such as
the provider's authentication schema. No default privilege is altered, and
nothing is granted.

**Placement: inside each creating transaction.** A single revoke at the end of
the candidate would leave each earlier committed state exposed, both while the
deployment runs and after a later migration fails. So each of the thirteen
migrations that creates a private object ends with one block, immediately before
its `COMMIT`, naming exactly the restricted objects that transaction creates.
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
  any column grant, or any effective privilege that `has_*_privilege` reports:
  its own grants, `PUBLIC`'s, and those it inherits through a membership.

A refusal aborts that migration's transaction, so its objects never commit and
the deployment stops before the application starts.

**The pure-helper allowlist.** `tenant_health_input_columns(regclass)` and
`tenant_health_input_projection(jsonb, text[])` are not restricted. The input
invalidators call the first on every firing and the second for each updated
row, before they know whether a registered column changed. Restricting them
made `service_role` fail on harmless writes: an unregistered column, or a
statement that changed no row. Both helpers are pure. The first maps a source
table to its constant list of registered columns. The second projects a JSON
value onto given keys. Neither reads a table row, and neither can write.

`20261130190200` checks them before it commits, with or without a provider, in
a guard directly before its restriction block. The guard refuses (`42501`,
naming the helper) unless each helper:

- is the exact reviewed body, by SHA-256 of its source;
- is `SECURITY INVOKER`;
- is `IMMUTABLE` or `STABLE`, and so cannot run a data-modifying statement;
- is not set-returning;
- is pinned to `search_path = pg_catalog`;
- is written in `sql` or `plpgsql`;
- is owned by the applying role itself, not merely by a role it can act as
  (a superuser applier can act as any role);
- carries no grant, to any role, with a grant option.

No later migration replaces, drops, alters or grants either helper; the runner
suite's static check reads that from the bytes, along with the guard's
digests against the committed bodies.

**Early returns on an empty transition table.** A statement-level trigger fires
even on a statement that changed no row. Privileges are checked when a
statement is planned, and PL/pgSQL plans each statement the first time it runs
it. So a trigger body that reaches a private object on every firing refuses a
zero-row statement for a role without access, and one that reaches it only
inside a loop over the transition rows does not. Every trigger-function version
a deployment can leave installed, twelve in all, now takes one of three forms:

- **It returns first when its transition table is empty.** Five definitions
  did not, and now do:
  - the audit invalidator's first version (`20261113031300`), in each event's
    branch;
  - the tenant tombstone's three versions (`20261113021500`,
    `20261130190100`, `20261203120000`);
  - the organization discard (`20261130190000`).
- **It returns first when the scope it collects is empty.** The input
  invalidators of `20261130190200`, and the audit, sync-state and
  input-snapshot invalidators that `20261130190300` retrofits, derive their
  changed scopes from the transition tables and the two helpers. They return
  before naming the log or the authority.
- **It reaches private state only inside a loop over transition rows.** The
  first sync-state and input-snapshot invalidators (`20261114191500`,
  `20261116024500`). A statement that changed no row never enters the loop.
  Their bytes change only for the organization filter below, which gives their
  DELETE branch an emptiness check and adds the parent read to its loop query.

Row-level triggers, such as the one that creates a tenant's authority, never
fire on a statement that changed no row. None of the edited migrations is on
released main (`origin/main` 8acedbf, 2026-11-30, holds none of them), and each
is re-pinned.

**Consequences.** After the deployment, `service_role` keeps every harmless and
unrelated operation. That covers:

- writes to unregistered columns;
- statements that change no row on any source table;
- writes that leave every registered value unchanged;
- deleting an organization, whether it never had a tenant, its tenants were
  deleted earlier, or it still has live tenants, whose rows its cascade
  deletes;
- main's other tables and the authentication schema;
- calls to the two helpers.

It is refused (`42501`) every read or write of private state and every write
that must invalidate or retire it. That covers a registered-column change and
the tenant lifecycle: creating a tenant, and deleting a tenant, or any source
row, whose organization survives the statement. Every HAW-70 function except
the organization discard is `SECURITY INVOKER`, so the refusal comes from the
statement that names the private object. The whole source statement rolls
back with it, and it is never accepted without its invalidation. The
repository's own service-key use goes to the provider's authentication API.
Supported data writes go through Prisma as the owning role. Out-of-repository
use of `service_role` for data writes is not attested here.

**Organization deletion.** Released main installs no HAW-70 trigger, so a role
allowed to delete an organization deletes it and its foreign keys cascade.
HAW-70 adds state such a deletion must retire: the organization's authorities,
which their organization foreign key cascades, and its pending log entries.
The log has no foreign key to `organizations`. An earlier design with one
formed a lock cycle, which the frozen physical witness demonstrated, and it is
not reintroduced. The discard trigger retires the entries instead.

Run as the invoker, the discard made every non-empty organization deletion
need a right on the log, which `service_role` no longer has. So it refused
deletions that released main allows, a never-tenanted organization's included.
Only the log can say whether an organization has entries to retire. Having no
tenant today does not say so: a tenant's deletion drains its pending entries,
but an append that commits after that drain stays in the log.

The discard now runs with its owner's rights. What that lets a caller do is
what a foreign key cascade does. PostgreSQL runs a cascade's own query as the
referencing table's owner, so a cascade never needs the deleting role to hold a
right on the referencing table. The owner holds full rights on the log; what
bounds the function is its body and how it can be reached:

- it is a trigger function, which PostgreSQL refuses to call directly
  (`0A000`). EXECUTE on it is revoked from `PUBLIC`, `anon`, `authenticated`
  and `service_role` in the transaction that creates it. So it is no callable
  predicate, count or oracle, and it returns nothing;
- it reads only the statement's transition table: the organizations the
  caller's own authorized DELETE has just removed. An unqualified name in a
  trigger body resolves to the transition table before any schema is
  searched, so a table a caller plants under that name is not read;
- its one statement is static and schema-qualified. Its path is `pg_catalog`
  with `pg_temp` searched last, it sets `row_security = off`, and it grants
  nothing;
- the statement, its lock order and the log's lack of an organization foreign
  key are unchanged.

So `service_role` deletes a never-tenanted organization, and one whose tenants
were all deleted earlier. The dead authority goes by its foreign key, and an
append that committed after the drain goes by the discard. Every source row
carries a non-null tenant key with a cascade, so such an organization has no
source rows left whose deletion would need invalidating.

**Organizations with a live tenant: their cascade leaves out deleted
organizations' scopes.** Deleting such an organization cascades to
`customer_tenants` and to every source table. PostgreSQL 16 runs each cascade's
own query as the referencing table's owner, with triggers not fired from within
it. The statement triggers those queries queue are AFTER triggers. They run at
the end of the outer statement, after the original identity is restored:
`ri_PerformCheck` in `src/backend/utils/adt/ri_triggers.c` and
`SPI_execute_snapshot` in `src/backend/executor/spi.c`, both REL_16_STABLE. So
every DELETE path the cascade reaches runs as the deleting role. An earlier
draft refused `service_role` the deletion there, at the tenant tombstone.
Released main does not refuse it.

Such a path has nothing left to do for a scope whose organization the
statement deleted. The authority's organization foreign key is validated and
cascades (`20261109150300`), so that authority is already gone when the
trigger runs, and the discard removes the scope's pending log entries. So each
DELETE path, in every version a deployment can leave installed, now leaves
those scopes out before it names any protocol object. It reads:

```sql
EXISTS (SELECT 1 FROM public.organizations AS parent WHERE parent.id = deleted.organization_id)
```

That covers ten definitions: the tenant tombstone's three versions, both
versions of the audit, sync-state and input-snapshot invalidators, and the
input invalidator of `20261130190200`. A statement whose deleted rows all
belong to deleted organizations returns before planning protocol access. Every
other row keeps its path. Within a DELETE path, every read of the transition
table is either its one emptiness check, which runs first, or is filtered by
that predicate.

This adds no trust boundary:

- the read is inline in the invoker's own trigger body. There is no
  `SECURITY DEFINER`, new function, grant, session marker or trigger-depth
  test, and no callable predicate or count. It is schema-qualified and reads
  only `organizations`, which `service_role` may already read;
- it runs with `row_security = off`. A role that row level security applies
  to is refused at that read (`42501`, "query would be affected by row-level
  security policy"), whatever its grants or policies, rather than seeing no
  organization and skipping its scope. A role exempt from row level security
  but without `SELECT` on `organizations` is refused by the table ACL. Three
  early versions lacked `row_security = off` in their own definitions
  (`20261113021500`, `20261113031300`, `20261114191500`) and gained it only at
  `20261114233000`. They now carry it themselves;
- a direct deletion of a tenant, or of any source row, whose organization
  survives the statement keeps the invoker path, and `service_role` is refused
  it. The filter is per scope. A statement that deletes an organization and
  also directly deletes a tenant of a surviving organization keeps that
  tenant's scope, and the whole statement is refused. A tenant deleted
  directly beside its own organization is part of the same deletion, and
  applies;
- the emptiness check keeps a zero-row DELETE from reading `organizations` at
  all, so a role that cannot read it still runs those statements.

The read takes an `AccessShareLock` on `organizations` and no row lock, after
the emptiness check, in DELETE paths only. It never waits on a row lock, and
conflicts only with an `ACCESS EXCLUSIVE` lock on `organizations`. The lock
order, authority before pending rows, is unchanged, and so are the frozen
lock-order and deadlock witnesses. One thing changes for a role that row level
security applies to: its DELETE on a source table is now refused at
`organizations` instead of at the authority. The restricted-writer tests assert
that refusal by message and originating function. They keep the authority
refusal for inserts and updates.

This design is validated offline only, in in-memory PGlite (PostgreSQL 17.5,
WASM). That is an aid, not PostgreSQL 16 and not qualification. Under a
provider-like default, inside a rolled-back transaction, it was run at
released main and after each of the 20 HAW-70 migrations:

- as `service_role`, deleting one populated organization, or two, applies.
  It retires the organization's tenants, its rows in all seven source
  tables, its authorities and its log entries. Other organizations'
  revisions and log entries do not move;
- zero-row deletions apply;
- a direct tenant or audit deletion is refused from the commit that installs
  its path, and so is the mixed statement;
- with the predicate replaced by `true`, the populated deletion is refused
  from `20261113021500` on.

The provider section of the database suite passes there with the checks
listed below. Neither the registered database suite nor the staged upgrade has
run on this revision.

**During a deployment.** Every version a deployment can leave installed,
including one stopped before its final migration, has one of the three forms
above. So at every commit `service_role` keeps the statements that change no
row and every organization deletion, with or without a live tenant: each
DELETE-path version leaves out the deleted organizations' scopes, and from
`20261130190000` on, where the log first exists, the discard clears their
entries. The discard has
one version, and each tombstone version returns on an empty set. What it is
refused at an intermediate commit is what it is refused afterwards: a semantic
write and a tenant lifecycle change, each refused whole. Each restriction block
and the guard commit with what they check, so no commit leaves a private object
or the discard reachable. These refusals never grant access.

**What the registered suites check, source and disposable CI only.** The
database suite replays each block and the guard from their migrations'
committed bytes, in deployment order, in one rolled-back transaction with a
provider-like role and default. It checks:

- each block restricts exactly the objects it lists, against the real objects;
- objects listed later keep the default until their own block runs;
- the two helpers hold exactly the default at every step;
- nothing else moves, including main's objects and a modelled authentication
  schema owned by another role;
- of the 24 private objects, `service_role` reaches exactly the two helpers;
- their catalog properties match what the guard checks;
- a role with no privilege on any relation runs both helpers deterministically
  but cannot read a customer or protocol row;
- a statement that changes no row succeeds for `service_role`, an inheritor
  and a `SET ROLE` chain, on every source table and event whose
  statement-level HAW-70 trigger fires: seven trigger functions over nine
  tables;
- on one tenant row, as `service_role`, a write to an unregistered column
  applies and appends nothing, while a registered-column write is refused.
  The tenant row, authority, log and both sequences stay unchanged;
- every trigger-function version a deployment can leave installed, twelve, read
  from the migration bytes, accepts each no-op as `service_role` on its own
  tables and events. With its early returns stripped, four of them refuse the
  same no-op at the authority, and those four refuse a semantic change;
- in each of the ten versions with a DELETE path:
  - the populated organization's cascade applies as `service_role`;
  - a deletion whose organization survives is refused on a private object;
  - a zero-row DELETE applies for a role exempt from row level security that
    may not read `organizations`;
- tenant creation, tenant deletion, and a tenant deletion beside another
  organization's deletion in one statement are each refused on a private
  object, with nothing changed;
- as `service_role`, these each apply and leave exactly the state the owner's
  identical statement leaves:
  - deleting the populated organization;
  - deleting two organizations in one statement;
  - deleting the tenant directly beside its own organization.

  That organization's tenant, connection, authority and log entries are
  retired, the other fixtures do not move, and neither sequence is drawn;
- the populated organization deleted beside a surviving organization's tenant
  is refused whole. The owner-rights identity applies the same statement in
  the probe matrix;
- as `service_role`, deleting a never-tenanted organization and deleting one
  with only historical state each apply. Exactly the dead authority and the
  post-drain append are retired, and the live fixture does not move;
- a table planted under the transition table's name, in `service_role`'s
  temporary schema, readable by every role and naming an organization with a
  pending append, is not read by the discard. The precondition is checked: on
  the discard's own path, as its owner, that name reaches the plant;
- the discard is `SECURITY DEFINER` with exactly `row_security=off` and
  `search_path=pg_catalog, pg_temp`. EXECUTE is held only by its owner,
  without a grant option. `service_role` calling it is refused EXECUTE, and
  its owner calling it gets `0A000`;
- the real capture and publisher still run as the owner-rights identity.

Its controls, each confirmed applied:

- (a) An omitted target completes. Exactly that target stays exposed.
- (b)–(l) Refusals, each asserted with SQLSTATE `42501` and the target it
  names. (d), the superuser refusal, names no target. They cover:
  - a disabled revoke;
  - inherited access to a table, a function and a sequence;
  - inherited column access;
  - a column grant from another grantor;
  - a superuser provider and a non-owner applier;
  - a target owned by the provider, a kind mismatch and a missing target.
- (l′) With the column arm of the effective check removed, the inherited
  column access commits unseen. So that arm is load-bearing.
- The guard refuses each of the following, naming the helper:
  - a volatile helper;
  - a `SECURITY DEFINER` helper;
  - a widened `search_path`;
  - a changed body;
  - a grant option to the provider, and one to another role;
  - a helper owned by a role other than the applying one;
  - a mutating trigger function added to the allowlist with its exact digest.
- In the four versions whose early return the suite strips (the audit
  invalidator's first version and the tombstone's three), the stripped
  version refuses the same zero-row statement with `42501`. Revoking the
  column helper from `service_role` does the same to a zero-row update and a
  harmless tenant write. So the early returns and the allowlist are what keep
  those statements working.
- With the discard switched to its invoker's rights, both preserved deletions
  are refused at the log with `42501`, and nothing changes. So its owner's
  rights are what keep them.
- In each of the ten DELETE-path versions:
  - with the parent read replaced by `true`, the populated organization's
    deletion is refused on a private object;
  - with its emptiness checks removed, the zero-row DELETE above is refused at
    `organizations`.

  So the read and the checks are what keep those statements.

That each block lists exactly what its own transaction creates, less the
allowlist, is read from the bytes by the runner suite's static check, not by
this replay. So is the early-return rule: in every trigger-function version,
each private name follows an empty-transition or empty-scope return on its
branch, or lies in a loop over transition rows and `organizations` only. So is
the parent-read rule, in each of the ten DELETE-path versions:

- each read of the transition table is its one emptiness check, which comes
  first, or is filtered by the exact predicate before any protocol name;
- the version sets `row_security = off`. The staged upgrade is specified to observe the real committed
boundaries of a Prisma deployment under the model (see
`haw70-upgrade-runner.md`). Neither has run on this revision.

**Residuals, not claimed contained.**

- A `pg_read_all_data` member still reads the private tables, the view and the
  sequences. No object grant removes that.
- An owner or member of the owning role keeps the owner's rights. Membership is
  an identity decision.
- A membership that lets `service_role` `SET ROLE` to a role holding access,
  without inheriting it, is not what `has_*_privilege` reports. The block
  does not refuse it. The modelled provider grants `service_role` no
  membership.
- PostgreSQL 17 `MAINTAIN` is handled in the block but not exercised on the
  PostgreSQL 16 CI.
- The provider's own role topology is modelled, not read.
- An administrator who disables triggers, or sets
  `session_replication_role = replica`, bypasses every HAW-70 trigger, the
  parent read included. Neither is a `service_role` capability.
- Under `SERIALIZABLE`, the parent read adds predicate locks on
  `organizations` to DELETE statements, which can add serialization failures.
- Changing an organization's id is out of scope. The authority's organization
  foreign key is `ON UPDATE RESTRICT`, so the change is refused while an
  authority exists.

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

A helper that fails the allowlist guard stops `20261130190200` the same way:
the transaction aborts, nothing it creates commits, and Prisma records it as
failed.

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
