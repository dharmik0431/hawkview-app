# HAW-70 rollout, revert and fleet witness

Successor to `e40c8262a50fa4954b5cb9cd39f4798f5f062f4c`, 3 December 2026.

- Suite: `backend/src/tenants/tenant-health-rollout-revert.database-integration.test.ts`. It runs in the same confined, registered CI step as the mixed-version witness and after it.
- Released fallback: `8acedbf42fffa9e9933d454280a7567589c33507`.
- Review incorporated: `INDEPENDENT-ROLLOUT-FLEET-WIP-REVIEW-b96c42c-20261203.md` (sha256 `5f7c5866…2b01aa`, reviewed witness `cbf9bd5f` on b96c42c).

**Status: authored, not executed.** Its nonconnecting contract, launch-boundary and typecheck controls pass. No registered dispatch has run it, so every observation below is a prepared assertion, not evidence. It is not freshness, cutover or production-revert evidence.

## G1. Rollout and revert as processes

Everything runs on one disposable migrated schema, with synthetic Graph inputs only.

- **Processes.** Two API processes run at once, each on its own declared loopback port and verifying one issuer:
  - the released application, from exact released Git blobs with its own generated client;
  - the candidate, from the actual checkout.
- **Cron.** The actual released `trigger-scheduled-sync.mjs` is spawned for each scheduled pass. It reaches the selected API only through a loopback TLS forwarder that uses an isolated CA and validates the hostname. Two refusal controls must each exit 1 with no byte relayed upstream: a requester without the CA, and a certificate issued for another address.
- **Commit orders.** Each order is pinned by a hold:
  - (a) the released licence write commits after the candidate's fold and before the candidate's commit;
  - (b) the released licence write is held and rolled back, and the released pass's outer sync state commits `FAILED` in its own transaction. That FAILED commit lands between the candidate's capture and its fold;
  - the candidate's own publication fails and rolls back.

  Every case checks history, the current pointer and the authenticated served state.
- **Revert.** Both APIs stop. The released start step runs against the candidate schema: `prisma migrate deploy` with the released migrations, which is what the image's `CMD` runs. The schema catalog fingerprint, `_prisma_migrations` and the process table must read back unchanged. A fresh released process must then serve authorized requests and accept scheduled writes.
- **Oracle.** The raw-SQL ordering test in `tenant-health-publication` stays the process-free oracle for the same protocol.

### Commit order is observed, not inferred (review item 1)

`releaseHold` resolves the parked promise before Prisma's `$transaction` commits. Two consecutive releases therefore do not prove commit order.

- The driver records each held transaction's own settlement (`committed`, or `rejected` with an error code), and `releaseHold({ awaitSettledMs })` returns it.
- In order (a) the old write's settlement must be `committed` inside Prisma's 5 s interactive deadline.
- From the observer's session, the released licence row and exactly one new `tenant_licenses` append must be visible while the candidate is still parked. That means the candidate session still reads `idle in transaction`, and its base row is unchanged.
- Only then is the candidate released, and its settlement is checked the same way.
- After both commits, every append the old write made must have survived the candidate's fold.
- Order (b) and every deadline are unchanged. A contract pin forbids any candidate release between the parked fold and this barrier.
- Order (b)'s barrier is the committed outer state. The candidate is parked before its fold runs. The held released licence transaction is rolled back. The outer sync state must be read as `FAILED` from the observer's session, within 3 s, before the candidate is released. The rolled-back licence values must then be absent, and the earlier committed ones must remain.

### Deploy cleanup is observed on every path (review item 5)

The released deploy's outcome and refusal are held aside. Before either is asserted, on success and failure alike, the suite records:

- whether a process was spawned, and whether it has exited;
- whether any schema engine process remains, or that the process table could not be read;
- whether any application database backend remains, or that the backend read failed;
- the schema catalog fingerprint and `_prisma_migrations`, each read without throwing, with any read error kept.

Two diagnostics print that record: the sections and history that changed, and the process cleanup. Then the primary failure is rethrown unchanged. Only after that do the cleanup assertions run, followed by the assertion that both readbacks succeeded and their unchanged equality. A contract pin forbids any assertion between the deploy call and the rethrow.

### Where the launch-boundary proof lives (PM104)

**The helpers** own what must hold before a spawn:

- `haw70-mixed-version-target.mjs` re-runs the target guard at invocation, against the live environment and the re-read checkout.
- `haw70-released-migrations.mjs` issues a receipt for the released commit and app root. It re-lists the staged config and migrations from the released Git tree and re-hashes them from disk.

Changed staged input refuses before the spawn.

**This suite**, as their trusted integrated caller, owns what can only be observed around the spawn:

- the schema fingerprint and ledger;
- backends, engines and the deploy process.

**The candidate's bytes** are bound before import. `haw70-candidate-identity.mjs` refuses a changed, missing, untracked or linked source or configuration file. It also requires the loaded client to equal one generated from the commit's own schema.

## G2. The authenticated tenant list at 1,001 tenants

One organization holds 1,001 authorized tenants:

- 32 noisy tenants have 501 audit events in the last day, one past the reader's 500-per-tenant cap;
- 64 quiet tenants have 3 events each;
- the rest have none.

A foreign organization holds 5 tenants. The candidate process serves four windows:

1. publish, which must write exactly one tagged history row per scope;
2. unchanged, which must write none;
3. subset changed, which must write exactly the renamed scopes;
4. a concurrent pair.

Afterwards the foreign scopes and their history must be untouched.

**Ceilings** are read at run time from the files that set them, never copied:

| Ceiling | Source | Applied to |
| --- | --- | --- |
| Console request timeout | `lib/api/client.ts` | Latency |
| Application pool maximum | `prisma.service.ts`; the live pool must report the same value | Peak checkouts, recorded. Not a pressure gate: pg-pool never hands out more than its maximum, so this bound cannot fail. Contention is recorded as the queue ahead of each checkout and the longest checkout wait, and is not gated. |
| Collection memory probe's `rssGrowthMiB` | `tenant-sync-bounds.test.ts` | Sampled RSS growth |
| Publication suite's plan-memory ceiling (64 MiB today) | `tenant-health-publication.database-integration.test.ts` | Reported memory of an analyzed plan |

No byte or heap ceiling exists in the repository, so those values are recorded and not gated. A plan that does not report memory is recorded as unknown, never as 0.

### A window closes only on drained work (review item 2)

- Every issued request settles (`Promise.allSettled`) before the window closes. Rejected requests are the primary error, reported together.
- `captureEnd` waits until no captured statement is in flight and no pool checkout is out, holds that for a quiet period, and is bounded at 10 s. It reports `drained`, the waiting time, the statements and checkouts still out at the close, and the statements issued and recorded.
- The suite fails unless the window drained with zero statements in flight and zero checkouts out, and every statement issued through the wrapped client was recorded as completed.
- **What makes the window complete.** Completeness rests on three checks together: the drain, issued equal to recorded, and no statement having bypassed the observer (`uninstrumented` is 0).
- **What `accounted` checks.** It is a consistency check on the shape table: every completed statement is either in a shape or counted as unshaped. It does not by itself show that nothing was missed.

Four ledgers are printed separately and never summed into one another:

- HTTP: body bytes, client socket bytes, encoding and framing;
- the candidate's own database traffic;
- the pool;
- sampled memory, which is a peak taken every 20 ms and is labelled as sampled.

### Plan replay is a separate phase behind a server-enforced boundary (review item 3)

The captured SELECT calls `nextval`, and ROLLBACK does not undo a sequence allocation. The replay therefore runs after every measured window, never inside one:

- **Server-side boundary.** It runs inside `BEGIN TRANSACTION READ ONLY` with a 30 s statement timeout. The transaction's read-only state is verified before anything runs, and the replay always rolls back.
- **Shape classification.** `haw70-replay-classifier.mjs` executes `EXPLAIN (ANALYZE, BUFFERS)` only for a positively read-only shape: a SELECT or WITH with no modifying or locking clause, and with calls limited to an explicit allowlist of read-only built-ins.
  - Every other plannable shape gets a nonexecuting `EXPLAIN`. That covers `nextval`, a publication function, an unknown or schema-qualified call, a quoted-identifier call, and text the classifier cannot close. Its memory is recorded as unknown.
  - That `EXPLAIN` binds the shape's first captured values when they were retained. It uses `GENERIC_PLAN` only when they were not, for example when they exceeded the capture's size limit. A positively read-only shape whose values were not retained is estimated too, not analyzed.
  - Utility statements are not planned.
- **Measured versus estimated.** Each kind of figure is labelled with where it came from:
  - Count, total and maximum time, rows, and database bytes per shape are MEASURED from the live capture.
  - Plan rows, buffers and memory are reported by the replay. An `analyze` plan is one isolated execution. An `estimate` plan is the planner's estimate and never executed, so its memory is unknown.
  - The two kinds are never added together.
- **Per-shape limitation.** The replay plans each distinct statement text once. It uses the values from that shape's first captured execution, or generic placeholders when none were kept. It runs after the windows, on a quiet database. So a plan describes that one instance, not every execution's parameters, the windows' concurrency, or their cache state.
- **Its own ledger.** The replay is accounted separately. Every public sequence, the fleet's history, and the organization's authority and append state are read before and after, and must be equal.
- **Execution assertions.**
  - At least one shape must have been analyzed.
  - Every analyzed shape must execute, with no spill.
  - Every read the list sent must plan.
  - The list makes no provider request and reaches no denied destination.

## CI invocation and time bounds (review item 4)

- **One invocation.** The confined step runs both suites in one `node --test --test-concurrency=1` invocation: the inherited witness first, then this one. They run as the registered `haw70witness` uid, under the existing egress chain.
- **Ports.** Two loopback ports are declared and admitted for that uid only: 38082 for the candidate API and 38083 for the TLS endpoint.
- **Launch boundary.** It is measured for both suites, in run order, before the step runs.
- **The bound that stops work.** The step is bounded at 16 minutes, inside the job's unchanged 25. When it is reached the step is killed, and the `always()` release step ends the uid's processes and lifts confinement.
- **Per-test bounds only report.** This suite's two tests carry 9- and 6-minute `node:test` bounds, which fit inside the step. They are not wall-clock bounds:
  - a timed-out test is failed, and the next one starts, while its body and its `finally` keep running;
  - a synchronous spawn inside it (materialization, client generation, the released deploy) blocks timers, which delays even the timeout report.
- **No overlap after a timeout.** The rollout test marks its body as running until its own cleanup has finished. The fleet test refuses to start while that mark is set, so it never shares the declared ports or the fixture database with a timed-out rollout.
- **Pinned relations.** A contract test pins the step and job bounds, the two tests' bounds, the inherited witness's own unchanged 15-minute bound, and the fleet test's refusal. The bounds are not claimed to add up with the inherited witness's.
- **Durations.** Actual durations are unmeasured. The prior roughly seven-minute job does not measure these additions. An inventory entry, a skipped load or a typecheck is not physical evidence.

## Residual risks before a registered run

These have not been measured, or hold only under the stated assumption:

- The whole suite has never executed.
- Durations and headroom inside the runner have not been measured.
- The loopback certificate lives one hour.
- Order (a)'s barrier must complete inside the candidate's 5 s transaction deadline.
- The classifier may send Prisma-generated reads to the estimate path. They are listed with their unknown calls, and at least one analyzed shape is required.
- `GENERIC_PLAN`, used only when a shape's values were not retained, must infer parameter types for that shape.
- `node:test` bounds are not wall-clock bounds. Only the step's 16 minutes stops a run.
- The RSS growth envelope is applied under the tsx loader.
- The sequence ledger assumes no background sequence writer. The candidate's only interval is an in-memory diagnostic.
