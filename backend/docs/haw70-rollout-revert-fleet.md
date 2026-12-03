# HAW-70 rollout, revert and fleet witness

Fleet-memory correction to `1a890b4f4b546aa032837842419315ce137a4c56`, 3 December 2026. That head was the successor to `e40c8262a50fa4954b5cb9cd39f4798f5f062f4c`.

- Suite: `backend/src/tenants/tenant-health-rollout-revert.database-integration.test.ts`. It runs in the same confined, registered CI step as the mixed-version witness and after it.
- Released fallback: `8acedbf42fffa9e9933d454280a7567589c33507`.
- Review incorporated: `INDEPENDENT-ROLLOUT-FLEET-WIP-REVIEW-b96c42c-20261203.md` (sha256 `5f7c5866…2b01aa`, reviewed witness `cbf9bd5f` on b96c42c). This correction then incorporates the source reviews of its window settlement, its kernel-reported verdict and its cancellation rule.

**Status.** At `1a890b4`, registered run 47067358216 executed this suite. The rollout and revert case passed. The fleet case failed at its first publication: the instrumented candidate's in-process sampled RSS grew 275.1 MiB against the 192 MiB envelope. That figure includes the observer, so it does not establish the endpoint's own cost. This correction gates an arm with no observer installed, and reports an observer-inclusive arm beside it. The difference between the two arms is not an estimate of the observer's cost.

**The correction is authored, not executed.** Its nonconnecting contract, launch-boundary and typecheck controls pass. No registered dispatch has run it, so every observation below, the rollout case's included, is a prepared assertion at this head, not evidence. The rollout pass above is evidence for `1a890b4` only. It is not freshness, cutover or production-revert evidence.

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

A foreign organization holds 5 tenants. Each arm's candidate process serves four windows:

1. publish, which must write exactly one tagged history row per scope;
2. unchanged, which must write none;
3. subset changed, which must write exactly the renamed scopes;
4. a concurrent pair.

Afterwards the foreign scopes and their history must be untouched.

### Two matched arms, in a fixed order

The fleet runs twice, as two arms with one protocol. Each arm has its own fresh fixture and seed, its own issuer and candidate processes on the same declared ports, and the same four windows on the same authenticated endpoint.

- **Lightweight arm, gated.** The candidate is launched with instrumentation `none`. Neither the pg capture seam nor the transaction hold is installed, and the driver's ready report must say so. Nothing in the measured process retains per-query evidence. The memory gate applies to this arm. Only a memory verdict waits: a window that does not pass is recorded when it settles and asserted only after the detailed arm has run. Any other lightweight failure is the primary and ends the test before the detailed arm starts, so no comparison is printed. That covers a rejected request, latency above the console timeout, a catalog that is not quiet, unread evidence, a currency or history assertion, and a failed teardown. If the lightweight gate fails and the detailed arm also fails, the gate is the primary failure and the detailed arm's failure is printed beside it.
- **Detailed arm, reported.** The candidate is launched as every earlier run was, with the capture and the hold installed, and each window opens an in-process capture. The statement, shape, pool, drain and in-process memory ledgers and the plan replay all come from this arm. Its memory is labelled observer-inclusive and is not gated.
- **The same otherwise.** Both arms keep the application's own logging, the same parent-side `/proc` instrument and the same completion proof from the database.
- **Cleanup before the next arm.** An arm stops both processes and requires every application database backend to be gone. It then releases its fixture, whether or not that check held. A failed cleanup fails the arm, so the next arm starts only after a clean teardown. When that cleanup holds, the teardown prints the arm's elapsed time and the application backends before and after the stops.
- **What the order does not control.** The order is fixed: lightweight, then detailed. Each arm is one process and one sample, not repeated. The detailed arm meets a database that has already served and deleted the lightweight arm's fixture, and whatever database and file caches that arm warmed. The printed comparison states these limits and labels each verdict as gated or observer-inclusive. A detailed window the arm measured is compared even when that arm failed later, and the line says so: the arm failed after each window but its last, and in or after its last. A detailed window that issued no request, because its capture could not open or it was cancelled, is printed as not comparable. The spread between comparable processes is not measured, so no difference between the arms is attributed to the observer.

**Ceilings** are read at run time from the files that set them, never copied:

| Ceiling | Source | Applied to |
| --- | --- | --- |
| Console request timeout | `lib/api/client.ts` | Latency |
| Application pool maximum | `prisma.service.ts`; the live pool must report the same value | Detailed arm only: the lightweight arm has no pool counter. Peak checkouts, recorded. Not a pressure gate: pg-pool never hands out more than its maximum, so this bound cannot fail. Contention is recorded as the queue ahead of each checkout and the longest checkout wait, and is not gated. |
| Collection memory probe's `rssGrowthMiB` | `tenant-sync-bounds.test.ts` | Growth of the lightweight candidate's kernel-reported resident memory, in every window. The detailed arm's figures are reported against it, not gated. |
| Publication suite's plan-memory ceiling (64 MiB today) | `tenant-health-publication.database-integration.test.ts` | Reported memory of an analyzed plan |

No byte or heap ceiling exists in the repository, so those values are recorded and not gated. A plan that does not report memory is recorded as unknown, never as 0.

### When a window is complete (review item 2)

- Every issued request settles (`Promise.allSettled`), each only after its whole body has arrived, before the window closes. Rejected requests are the primary error, reported together.
- **In both arms**, completion is shown from outside the process. Each authenticated request must return 200 with exactly 1,001 rows. The committed history and authority are read back from the database. A bounded catalog check, at most 10 s, must find every application session idle, outside a transaction, for at least 150 ms by the server's own `state_change` timestamps. At teardown every application connection must be gone after the processes stop.
- **In the detailed arm**, `captureEnd` also waits until no captured statement is in flight and no pool checkout is out, holds that for a quiet period, and is bounded at 10 s. It reports `drained`, the waiting time, the statements and checkouts still out at the close, and the statements issued and recorded.
- The detailed arm fails unless the window drained with zero statements in flight and zero checkouts out, and every statement issued through the wrapped client was recorded as completed.
- **What makes a detailed capture complete.** Completeness rests on three checks together: the drain, issued equal to recorded, and no statement having bypassed the observer (`uninstrumented` is 0).
- **What `accounted` checks.** It is a consistency check on the shape table: every completed statement is either in a shape or counted as unshaped. It does not by itself show that nothing was missed.

The ledgers are printed separately and never summed into one another:

- in both arms, HTTP: each response's status, latency, body bytes, client socket bytes, encoding and framing, and the issued, settled and rejected counts;
- in both arms, the served rows: how many were not current, how many of those for an unavailable publication, and the audit statuses, printed before the currency gate;
- in both arms, the parent's `/proc` reading of the candidate, below;
- in both arms, the child's own `process.memoryUsage()`, read over the metrics IPC just before the window opens and just after it closes: rss, heapUsed, heapTotal, external, ArrayBuffers, the native remainder and the stdout queue. In the lightweight arm these are the only heap, external and ArrayBuffers figures. The read is witness code running inside the measured process, just outside each window;
- in the detailed arm, the candidate's own database traffic;
- in the detailed arm, the pool;
- in the detailed arm, in-process sampled memory: a peak taken every 20 ms inside the measured process, labelled as sampled and observer-inclusive. It keeps the capture window's rss and heapUsed pairs from baseline to sampled peak, as before, beside every field read at the rss peak.

### The memory verdict is kernel-reported (both arms)

The parent reads the candidate's memory from outside it, from `/proc/<pid>/status` and `smaps_rollup`, and keeps nothing inside the measured process. Before each window it writes `5` to `/proc/<pid>/clear_refs` to reset the peak resident mark (VmHWM), and reads the reset back rather than assuming it. It reads `/proc` on a 20 ms timer during the window, and once more at the close.

These are the kernel's counters as it reports them, not exact physical RSS. The kernel documents its RSS accounting as asynchronous and possibly imprecise ([proc documentation](https://docs.kernel.org/filesystems/proc.html)). Growth is measured from VmRSS at the window's start, against the existing envelope.

- **Observed** is the largest VmRSS actually read: at the start, by the timer, or at the close. It is a lower bound on the window's peak.
- **Upper** is VmHWM at the close, raised to cover every mark and read the window saw. Its documented meaning, the peak resident set size since the reset, makes it an upper bound.

A window is decided in this order:

1. **Fail** when the observed growth exceeds the envelope.
2. **Unproved** when the close mark falls more than 4 MiB short of a mark or read the window already saw. The mark was lowered or reset, so it bounds nothing. A shortfall within 4 MiB is treated as the kernel's own imprecise accounting, and only raises the bound.
3. **Pass** when the upper bound's growth is within the envelope.
4. **Fail** when the mark rose inside the window and its growth exceeds the envelope.
5. **Unproved** otherwise: an older, unchanged mark above the envelope bounds nothing about this window, and an overage between two samples below it would be invisible.

A window whose start or close read is missing is **unavailable** (printed `UNMEASURED`), which never passes. Only a pass satisfies the gate. Samples alone never pass a window: sample counts and the longest gap between reads are printed as diagnostics only.

Each window settles once. Its verdict is retained and handed to the fleet's one diagnostic sink as soon as the window closes, before any later read. That holds when the capture could not open, when the child failed and when the test was cancelled. An arm whose scenario fails restates every verdict it measured beside that failure, named and redacted. A failure only in the arm's teardown is not restated; its verdicts stay in each window's own line.

**When a line reaches the log.** The sink queues each line as a node:test diagnostic. node:test emits the queue only when it reports the test: when the test ends, or when it is cancelled or times out. After that report node:test drops any later diagnostic and discards the body's later rejection. So once the test's signal has aborted, every fleet line, the fixture's included, is also written to stderr, which the runner relays. Whatever then ends the fleet is also described there, redacted: an arm's primary, its cleanup failures, the gate or the detailed arm's failure. The error itself is still thrown. A process that dies, or a step that is killed, before node:test reports loses the queued lines.

### Plan replay is a separate phase behind a server-enforced boundary (review item 3)

The captured SELECT calls `nextval`, and ROLLBACK does not undo a sequence allocation. The replay therefore belongs to the detailed arm and runs after that arm's last window, so after every window of both arms, never inside one:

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
- **Per-test bounds only report.** This suite's two tests carry 9- and 6-minute `node:test` bounds, whose stated values fit inside the step; the fleet test's 6 minutes now cover two arms. They are not wall-clock bounds:
  - a timed-out test is failed, and the next one starts, while its body and its `finally` keep running;
  - a synchronous spawn inside it (materialization, client generation, the released deploy) blocks timers, which delays even the timeout report.
- **No overlap after a timeout.** The rollout test marks its body as running until its own cleanup has finished. The fleet test refuses to start while that mark is set, so it never shares the declared ports or the fixture database with a timed-out rollout.
- **One cancellation rule.** A timed-out test keeps running, so the fleet test checks its own signal after the last await that prepares new work and immediately before it issues that work:
  - an arm before its fixture, then before its seed, its issuer, its candidate and its identity;
  - a window before it opens, and again before its requests;
  - the subset change before its UPDATE;
  - the replay after its ledger and before it runs plans.

  Work already issued is not interrupted. A window already open is settled before the cancellation is thrown: its verdict is retained and handed to the sink, which by then also writes to stderr. Every started arm stops its own processes and releases its fixture in its `finally`. A failed stop or backend check is thrown, not printed, so after a cancellation it reaches the log only through the fleet's own description of the error that ends it. A failed fixture release or close is also printed through the sink. A contract pin holds each check immediately before what it guards.
- **Frozen review text.** The contract pins name the properties above, but text pins cannot enumerate every regression: three review rounds each found a regression that passed them. So the fleet test as reviewed, and the module helpers that build its evidence (the HTTP measurement, the catalog check and the child's edge reads), are also pinned whole, by a digest of their code with comments removed and each line trimmed. Any edit fails the contract until its digest is re-derived, and goes back to review with it.
- **Pinned relations.** A contract test pins the step and job bounds, the two tests' bounds, the inherited witness's own unchanged 15-minute bound, and the fleet test's refusal. The bounds are not claimed to add up with the inherited witness's.
- **Durations.** Registered run 47067358216 (backend job 144122580117) measured the confined step at `1a890b4`. Its test invocation, the inherited witness file and then this one, took 30.2 s. The inherited case, in the other file, took 5.4 s. This file's rollout and revert case took 12.6 s, and its fleet case 11.4 s, its teardown included, after it failed at its first publication. The fleet case now runs two complete arms inside its unchanged 6-minute bound: two 1,001-tenant seeds, four process launches, eight windows and the replay, where that bound covered one arm before. Its duration at this head is unmeasured. An inventory entry, a skipped load or a typecheck is not physical evidence.

## Residual risks before a registered run

These have not been measured, or hold only under the stated assumption:

- The corrected fleet case has never executed. At `1a890b4` the rollout and revert case passed and the fleet case failed, as the status records.
- The lightweight arm may still exceed the envelope. No backend change is made before that is measured.
- The rollout case at this head runs code its `1a890b4` pass did not: `readyApp`'s instrumentation assertion, the driver's conditional hold, and `armHold`'s refusal when no hold is installed. The inherited mixed-version witness, first in the same invocation, launches the same changed driver (its instrumentation parsing, conditional hold and `armHold`'s guard), which its `1a890b4` pass does not cover either.
- The stderr fallback after a cancellation was checked with a scratch timeout test on the local pinned Node 22.23.2 (darwin-arm64), not in a registered run. The registered step runs setup-node's floating `22` (22.23.5 on linux-x64 in run 47067358216), so its node:test may differ.
- Fleet lines are queued until node:test reports the test. A process that dies, or a step killed by its 16-minute bound before that report, loses them; after a cancellation a thrown failure reaches the log only through the fleet's description of it on stderr.
- The fleet case's duration with two arms, and the runner's headroom for it, have not been measured. At `1a890b4` the fleet case took 11.4 s, its teardown included, after it failed at its first publication.
- The loopback certificate lives one hour.
- Order (a)'s barrier must complete inside the candidate's 5 s transaction deadline.
- The classifier may send Prisma-generated reads to the estimate path. They are listed with their unknown calls, and at least one analyzed shape is required.
- `GENERIC_PLAN`, used only when a shape's values were not retained, must infer parameter types for that shape.
- `node:test` bounds are not wall-clock bounds. Only the step's 16 minutes stops a run.
- The RSS growth envelope is applied under the tsx loader.
- The 4 MiB allowance assumes the skew between the kernel's peak mark and its current RSS stays within it on the hosted runner. That skew is not measured.
- If the kernel refuses the peak reset, a window's mark is the process's lifetime peak. That window passes only if the lifetime bound is already within the envelope.
- The arm order is fixed and each arm is one sample, so order, cache and run-to-run effects are not measured.
- The sequence ledger assumes no background sequence writer. The candidate's only interval is an in-memory diagnostic.
