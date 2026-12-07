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
test stated there. That is a new trust boundary, narrow but real: any role
allowed to DELETE an organization, `service_role` included, runs one
owner-rights DELETE on the private log. Base `4305677` had no definer function.
The HAW-70 design review of `f861851` (3 December 2026) kept it as a bounded
design: a trigger-only owner-rights cleanup of the fixed transition IDs of an
already authorized `organizations` DELETE, with same-creation revokes, static
qualified SQL, no direct caller target, no private data returned, and no
organization foreign key on the log. That resolves the design question. It is
not source approval, and not a dispatch or release decision. Measured offline
only: re-owned to a least-privilege role holding `DELETE` on the log, the
discard is refused for every caller, the owner included: at the log's row
level security without `BYPASSRLS`, whatever its grants, and, once it has
`BYPASSRLS`, at the log's privilege check without `SELECT` on its
`organization_id`, which the DELETE's condition reads. It runs only with both,
and `BYPASSRLS` is itself a boundary. Every other HAW-70 function runs with
its invoker's rights.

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
- is `IMMUTABLE` or `STABLE`, so its own statements cannot modify data. A
  non-volatile function can still call a volatile writer; what rules that out
  here is the exact body digest above;
- is not set-returning;
- is pinned to `search_path = pg_catalog`;
- is written in `sql` or `plpgsql`;
- is owned by the applying role itself, not merely by a role it can act as
  (a superuser applier can act as any role);
- carries no stored grant, to any role, with a grant option. PostgreSQL 16
  stores the owner's default ACL entry without explicit grant-option bits;
  the owner's implicit right to grant is separate from the stored bits this
  tests.

No later migration replaces, drops, alters or grants either helper; the runner
suite's static check reads that from the bytes, along with the guard's
digests against the committed bodies.

This allowlist is a widening from `4305677`, which restricted both helpers;
`f861851` introduced it. The HAW-70 design review of `f861851` kept it bounded
to their existing provider-default `EXECUTE`: their pinned invoker bodies use
fixed column metadata and caller input, with no customer or private protocol
read or write, and no delegated grant option. Restricting them again would
refuse every `service_role` organization deletion, not only zero-row
statements: three input tables cascade directly from `organizations`, and
their invalidator calls the column helper on every firing (measured offline).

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
  changed scopes from the transition tables; the input invalidators also use
  the two helpers, and the retrofits name neither. They return before naming
  the log or the authority. The input invalidators call the column helper in
  their declarations, on every firing and before that return. So a zero-row
  statement on those tables still needs `EXECUTE` on the helper:
  `service_role` keeps it through the allowlist, and a role with write access
  but without it is refused there. `anon` and `authenticated` hold no
  privilege on the source tables, so they are refused earlier, at the table.
- **It reaches private state only inside a loop over transition rows.** The
  first sync-state and input-snapshot invalidators (`20261114191500`,
  `20261116024500`). A statement that changed no row never enters the loop.
  Their bytes change only for the organization filter below, which gives their
  DELETE branch an emptiness check and adds the parent read to its loop query,
  and, for `20261114191500`, for the `row_security = off` header described
  there.

Row-level triggers, such as the one that creates a tenant's authority, never
fire on a statement that changed no row. None of the edited migrations is on
released main (`origin/main` 8acedbf, 2026-11-30, holds none of them), and each
is re-pinned.

**Consequences.** After the deployment, `service_role` keeps every harmless and
unrelated operation. That covers:

- writes to unregistered columns of `customer_tenants` and the four input
  tables;
- statements that change no row on any source table;
- writes to `customer_tenants` and the four input tables that leave every
  registered value unchanged. On `directory_audit_logs`, `sync_states` and the
  health-relevant `tenant_entra_snapshots` rows, any write that matches a row
  invalidates conservatively, whatever it changes, so `service_role` is
  refused it;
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
- its two statements are static: an emptiness check on the transition table,
  which cannot be schema-qualified, and one schema-qualified DELETE. Its path
  is `pg_catalog` with `pg_temp` searched last, it sets `row_security = off`,
  and it grants nothing;
- the DELETE, its lock order and the log's lack of an organization foreign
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
cascades (`20261109150300`), and the discard removes the scope's pending log
entries. When the organization deletion is the statement itself, its cascade
has taken that authority before the path runs. Not always otherwise: in one
statement whose main DELETE removes tenants while a CTE deletes their
organization, the CTE's cascade is queued after the tenant path, so the dying
authority still exists when the tombstone runs. Measured offline: with the
predicate dropped from only the `20261203120000` charge, that statement draws
one more append id. So each DELETE path, in every version a deployment can
leave installed, now leaves those scopes out before it names any protocol
object, in every read, not only the first. It reads:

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
conflicts only with an `ACCESS EXCLUSIVE` lock on `organizations`. The row-lock
order, authority before pending rows, is unchanged, and so are the frozen
lock-order and deadlock witnesses. The relation-lock graph does gain an edge.
Before, a non-empty DELETE on a tenant or source table took no lock on
`organizations`. Now it does, while holding its own table's lock. So a
transaction that holds `ACCESS EXCLUSIVE` on `organizations` and then locks
that table, such as a migration altering both, can deadlock with it, where
before it only waited. Measured offline for the lock itself; the deadlock
follows from the lock conflict table and was not executed. One thing changes
for a role that row level security applies to: its DELETE on a source table is
now refused at `organizations` instead of at the authority. The
restricted-writer tests assert that refusal by message and originating
function. They keep the authority refusal for inserts and updates.

This design is validated offline only, in in-memory PGlite (PostgreSQL 17.5,
WASM). That is an aid, not PostgreSQL 16 and not qualification. Under a
provider-like default, inside a rolled-back transaction, it was first run at
released main and after each of the 20 HAW-70 migrations, by a scratch
harness. The upgrade-stop test below carries the deletion outcomes at every
stop, and the source footprint of the single populated deletion only. At its
final committed cascade it checks that organization's authorities and log
entries are gone, and compares every other organization's source, authority
and log rows whole, revisions included. It asserts no revision value, and
leaves the predicate replacement to its offline controls:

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
above. What holds at a commit depends on which DELETE paths are installed
there:

| Committed stop, in deployment order | DELETE paths installed | A surviving-parent DELETE is refused at |
| --- | --- | --- |
| released main, `20261109150000` to `20261109150500` | none | nothing: it applies, as on released main |
| `20261113021500` | tenant tombstone, first version | tombstone: `tenant_health_source_authorities` |
| `20261113031300`, `20261113144000`, `20261113170000` | adds the audit invalidator, first version | audit: the authorities |
| `20261114191500`, `20261114233000`, `20261115003500` | adds the sync-state invalidator, first version | sync state: the authorities |
| `20261116024500` | adds the input-snapshot invalidator, first version | input snapshot: the authorities |
| `20261130190000` | adds the organization discard; the log first exists | unchanged |
| `20261130190100` | tombstone, second version | unchanged |
| `20261130190200` | adds the tenant-input invalidator on `tenant_connections`, `tenant_licenses`, `tenant_collection_field_states` and `m365_activity_subscriptions` | those four: `tenant_health_source_invalidations` |
| `20261130190300`, `20261130190400` | audit, sync-state and input-snapshot invalidators, second versions | those three: `tenant_health_source_invalidations` |
| `20261203120000` | tombstone, third version | unchanged |

So at every commit `service_role` keeps the statements that change no row and
every organization deletion, with or without a live tenant: each installed
DELETE-path version leaves out the deleted organizations' scopes, and from
`20261130190000` on, where the log first exists, the discard clears their
entries. Before a family's path is installed, a direct DELETE of its rows
applies, as on released main. From that stop on it is refused whole, and so
is the same DELETE beside an organization deletion. The discard has one
version, and each tombstone version returns on an empty set. Each restriction
block and the guard commit with what they check, so no commit leaves a private
object or the discard reachable. These refusals never grant access.

**Which evidence layer showed each statement.** Four layers, and only the
first has executed DML at a committed stop on this revision:

1. *Offline, ran.* The upgrade-stop test's own body, run in in-memory PGlite
   (PostgreSQL 17.5, WASM, in process, no listener). It executed this
   revision's exact bytes in deployment order, each file as one SQL script
   with a modelled history row: released main's 81 migrations (`8acedbf`),
   then the 20 HAW-70 migrations. At released main and at each of the 20
   stops, every check below matched. That is an aid, not PostgreSQL 16 and
   not qualification. All of its sessions shared one in-memory connection:
   the provider was `SET LOCAL ROLE service_role` per transaction with
   `postgres` as the session user, so the separate sessions and the
   authenticator identity did not run there. Nor did the guarded
   scratch-database wrapper or the two-client waits; the two-client cases'
   exact expected outcomes were replayed without the hold. The wrapper's
   cleanup and failure paths, and the two-client driver's, were driven
   separately, offline, against fake clients that model the cluster's roles
   and databases and the owner's lock.
2. *Registered PostgreSQL 16 CI, prepared, not run.* The same test, in the
   authority database suite, on a guarded scratch database it creates and
   drops on the registered disposable service. It skips in the reserved local
   profile. No run exists on this revision.
3. *The staged upgrade's committed-boundary observer, specified, not run.* It
   records ACLs and Prisma history at every committed boundary and executes no
   DML (see `haw70-upgrade-runner.md`). It is the only layer that runs Prisma
   itself; the history rows of layers 1 and 2 are modelled.
4. *Final-schema DML, offline only on this revision.* The database suite's
   provider section re-installs each trigger-function version's body on the
   final schema. That tests each body, not the state at its stop.

Of the statements in this section about a commit before the last, layer 1
executed the DELETE outcomes at each stop: zero-row DELETEs, organization
deletions and surviving-row refusals. A zero-row UPDATE or INSERT at an
intermediate commit rests on the static early-return rule and layer 4. The
discard's clearing of pending entries is asserted only at the final stop, for
its single version: the per-stop owner witness records those deletes once
pending entries exist, but asserts only non-deletion writes. Which paths are
installed rests on the migration bytes. The table's install stops and versions
are read from `pg_trigger` and `pg_proc` at each stop by the same test, not
taken from this document.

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
- With its early returns stripped from every version that has them, four
  versions (the audit invalidator's first version and the tombstone's three)
  refuse the same zero-row statement with `42501`. Revoking the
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

**The upgrade-stop test** (layer 2 above, prepared; layer 1, ran). On the
registered disposable PostgreSQL 16 service, and only there, it asserts the
exact registered connection. It skips in the reserved local profile, which
the shared boundary also admits. It creates a scratch database from
`template0` and an authenticator role, each with a fresh random suffix, and
the provider's `anon`, `authenticated` and `service_role` under their own
names. All four roles are `NOLOGIN`, and the authenticator is a member of
the other three. It refuses if any of those names already exists, and never
adopts or drops anything it did not create. In the scratch database it
installs the provider's default privileges. It reads released main's and the
candidate's migrations from the source manifest and checks each file's
SHA-256. It then executes each file's exact bytes as one SQL script and
commits it, in deployment order, through two deployment sessions, writing a
modelled `_prisma_migrations` row around each. That is not the Prisma CLI;
only the staged upgrade (layer 3) runs Prisma through the upgrade stops. A
separate provider session, on its own connection as the CI service user,
takes the authenticator's identity by `SET SESSION AUTHORIZATION` and then runs
`SET ROLE service_role`. The authenticator is `NOLOGIN`, so this simulates the
provider's login; none of the four modelled roles logs in. After released main
and after each HAW-70 migration, it checks:

- which DELETE paths and which versions are installed, against the table
  above;
- as the provider, each statement in its own rolled-back transaction, with
  the digest of every source and protocol table and sequence unchanged after:
  - a zero-row DELETE on `organizations` and on each of the eight tables
    applies, and the session then holds no lock on any `tenant_health_`
    relation;
  - deleting the populated organization applies, and inside the transaction
    its rows are gone from all eight tables and no other organization's row
    counts moved. Deleting two organizations at once, a never-tenanted
    organization, one whose tenant was deleted on released main, one whose
    tenant the owner retired through the tombstone (from the stop after
    `20261113021500`; a live tenant before), and a tenant beside its own
    organization also applies; for these the outcome is checked, not the
    footprint;
  - a direct DELETE of the surviving organization's row, in each of the eight
    tables, applies until its path is installed. From then on it is refused
    with `42501`, naming the private object in the table above, and raised by
    that family's own DELETE path, never by another family's guard reached
    through a cascade. Three more shapes get the same result: the same DELETE
    beside the populated organization's deletion; one DELETE taking the
    populated and the surviving organization's rows while its CTE deletes the
    populated organization; and the surviving row deleted in a CTE while the
    main statement deletes the populated organization. In the last two, one
    firing can hold a scope whose organization is gone and one whose
    organization survives;
- a role subject to row level security, whose policy shows it the surviving
  row, is refused that row's DELETE at `organizations`, by the family's own
  path, once that path is installed;
- a role exempt from row level security, with `SELECT` and `DELETE` on the
  eight tables and `EXECUTE` on the two allowlisted helpers, but no right on
  `organizations`, runs each zero-row DELETE;
- as the owner, one statement per table deletes the populated organization in
  a CTE and both organizations' rows in its main DELETE. A test-local witness
  trigger, created and rolled back in that transaction, records every row
  written to the authorities and the log. No write but a deletion may name
  the dying organization, and an installed path must still write for the
  surviving one. For tenants, the append-id sequence moves by nothing before
  the log exists, by zero until `20261203120000`, and by one from then on: the
  surviving scope's charge.

At the final stop the provider deletes the populated organization and commits.
Its rows in all eight families are gone: tenant, audit, sync state, input
snapshot, connection, license, field state and subscription. So are its
authority and its pending appends. Every other row of every source and
protocol table is unchanged, and neither sequence is drawn. At each stop that
installs a tombstone version, two clients hold rows against each other under
a 30-second lock timeout. The provider's organization deletion waits on the
owner's lock on the populated authority, then applies. Its direct deletion of
the surviving tenant waits on the row lock of the owner's uncommitted
deletion of that organization, then is refused when the owner rolls back.
Both waits are the foreign keys' row locks, not a tombstone behaviour; the
refusal after the rollback is the tombstone's, raised by its own function.
Each control rolls back only a transaction whose `BEGIN` succeeded, releases
the owner's lock before draining the provider's statement, and keeps every
failure, including, after a failed control, a drained statement's outcome
that is not the expected one. Whatever happens, the test closes every
session it opened and drops the scratch database and exactly the roles it
created, attempting each step even when an earlier one fails. Then, on
failure as on success, it checks that the scratch database is gone, that the
cluster's role set is exactly as found, and that the registered database's
own migration history is unchanged. It reports the original failure first,
if there is one, then every cleanup or postcondition failure, then each
session's connection errors together, which every client records instead of
raising them as an uncaught exception. Each comes with its cause, a database
error's fields and, for the innermost failure of each chain, up to three
`location:` lines naming the test file's frames on its stack. A location is
labelled text, not a frame, and any other line of the message (as TAP splits
lines, at `\n` or `\r\n`) that begins with four spaces and "at " gets one
more space, so the stack block of CI's TAP log shows only the stack of the
error the case throws. A lone assertion with nothing behind it and no such
line in its message is thrown as itself: TAP prints its message (with its
actual and expected, when it has them), and its own stack locates it. Every
step of the stop driver runs inside one boundary: the preflight (the
restricted role's generated name, then the migration manifest and the exact
bytes), released main, each stop, the cross-stop validation of guard
versions, and the final committed cascade. A failure there that does not
begin with its boundary is wrapped with it. A cleanup, postcondition or
connection failure is labelled with its step or session; any other failure
of the case (its setup, the provider session's identity or a check after the
driver returns) is reported as raised, with no label. Everything a report
carries is in the message that CI's TAP log prints. A node:test timeout
reports only the timeout: cleanup and postconditions still run after it, but
what they find is not reported. A setup failure, before anything is created,
still closes its connection.

Its offline controls (layer 1 only), each mutant confirmed applied:

- the parent read replaced by `true` in every version, and the bytes of
  `4305677`: both diverge at `20261113021500`;
- each of the 17 parent reads and 11 emptiness checks in the ten DELETE-path
  versions and the discard, removed one at a time: 26 of 28
  diverge at their own stop. The two that do not are the reads in the lock
  step before the drain (`20261130190100` and `20261203120000`). They lock the
  dying scope's authority row, which the same statement's cascade then locks
  and deletes, so no state, write, draw or relation lock differs;
- an all-or-nothing filter, returning when any deleted row's organization is
  gone, added after the emptiness check of each of the ten DELETE-path
  versions: 10 of 10 diverge at their own stop.

That each block lists exactly what its own transaction creates, less the
allowlist, is read from the bytes by the runner suite's static check, not by
this replay. So is the early-return rule: in every trigger-function version,
each private name follows an empty-transition or empty-scope return on its
branch, or lies in a loop over transition rows and `organizations` only. So is
the parent-read rule, in each of the ten DELETE-path versions:

- the exact predicate occurs as often as the version reads the transition
  table under the alias `deleted`, the bare emptiness check comes before the
  first predicate, and the first predicate comes before the first protocol
  name;
- the version sets `row_security = off`.

That rule checks counts and first occurrences, not each read on its own. A
spelling the rule does not parse can pass it: a transition read through a
join, a quoted private name, or a predicate followed by `OR true`, which
defeats the filter. Per-read filtering is checked by behaviour instead, by
the upgrade-stop test's owner witness and its offline mutation controls
above: offline so far, and except the two lock-step reads, which no
single-session behaviour distinguishes.

The staged upgrade is specified to observe the real committed boundaries of a
Prisma deployment under the model (see `haw70-upgrade-runner.md`). Neither it
nor the registered database suite has run on this revision.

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
  `session_replication_role = replica`, bypasses every HAW-70 DELETE, INSERT
  and UPDATE trigger, the parent read included. The `ENABLE ALWAYS` truncate
  guards still fire in replica mode. Neither is a `service_role` capability.
- Under `SERIALIZABLE`, the parent read adds predicate locks on
  `organizations` to DELETE statements, which can add serialization failures.
- The parent read asks whether a row with the deleted id exists when the
  path runs, not whether this statement deleted it. Two shapes follow,
  measured offline only:
  - a statement that deletes an organization and re-inserts the same id keeps
    its cascaded tenants' scopes, and `service_role` is refused it, which
    released main applies. It fails closed;
  - a statement that changes an organization's id and deletes one of its
    tenants skips that tenant's scope, and `service_role`'s statement applies.
    The authority's organization foreign key is `ON UPDATE RESTRICT`, so the
    id change is refused (`23503`) while the tenant has an authority. Only an
    authority-less tenant is reachable that way, and every append needs a live
    authority, so it holds no private state. That foreign key is load-bearing
    here. Changing an organization's id is otherwise out of scope.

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
