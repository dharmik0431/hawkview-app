/** Types for the released-application protocol client, mirroring the existing
 *  `haw70-released-app-materializer.d.mts` precedent. The runtime module is
 *  `.mjs` because the released child is launched as a plain ES module; this
 *  declaration is what lets the mixed-version witness import it under
 *  `tsc --noEmit`, which `npm run build` runs over `src/**` before esbuild. */

/** Exactly what this module requires of a child process, so the controls can
 *  inject a fake and the declaration still describes the real contract. */
export interface Haw70ChildLike {
  readonly pid?: number
  readonly exitCode: number | null
  readonly signalCode: string | null
  readonly stdin: { write(chunk: string, callback?: (error?: Error | null) => void): boolean
    end(): void }
  readonly stdout: unknown
  readonly stderr: { on(event: 'data', listener: (chunk: unknown) => void): unknown }
  on(event: string, listener: (...args: any[]) => void): unknown
  kill(signal?: string): unknown
}

export interface Haw70ParentReapBounds {
  readonly termMs: number
  readonly killMs: number
  readonly giveUpMs: number
}
export interface Haw70ParentBounds {
  readonly readyTimeoutMs: number
  readonly defaultTimeoutMs: number
  readonly shutdownTimeoutMs: number
  readonly reap: Haw70ParentReapBounds
}
/** Re-exported from `haw70-startup-lifecycle.mjs`, unchanged by this work. */
export const HAW70_PARENT_BOUNDS: Haw70ParentBounds

export const HAW70_TAIL_LIMIT: number
export const HAW70_STRAY_LINES: number
/** Text longer than this is never redacted and no part of it is printed. */
export const HAW70_REDACTABLE: number
/** The outbound tally names at most this many distinct transports. */
export const HAW70_TALLY_KINDS: number

/** A marker is accepted only when EVERY field is from the frozen vocabulary,
 *  so these are the only shapes that can reach the printed evidence. */
export interface Haw70PhaseMarker {
  readonly event: string
  readonly phase?: string
  readonly kind?: string
  readonly index?: number
  readonly elapsedMs?: number
  readonly problems?: number
  readonly request?: number
  readonly state?: 'running' | 'completed' | 'exceeded' | 'failed'
}
export function readHaw70Marker(message: unknown): Readonly<Haw70PhaseMarker> | null

/** Returns null for a non-string, otherwise the scrubbed, bounded text. */
export function redactHaw70Text(
  value: unknown, limit?: number, secrets?: readonly string[]): string | null

export interface Haw70ExitRecord {
  readonly code: number | null
  readonly signal: string | null
  readonly stderr: string
}
export interface Haw70CommandWrite {
  readonly op: string
  /** `backpressure` is write() returning false: queued, not failed. Only a
   *  thrown write or an errored write callback is `failed`, and that settles
   *  the command at once. */
  readonly outcome: 'pending' | 'buffered' | 'backpressure' | 'failed'
  readonly error: string | null
}
export interface Haw70ChildLiveness {
  readonly pid: number | null
  readonly alive: boolean
  readonly exitCode: number | null
  readonly signalCode: string | null
  readonly closed: boolean
}
export interface Haw70ClientEvidence {
  readonly sinceSpawnMs: number
  readonly child: Haw70ChildLiveness
  readonly lastPhase: Readonly<Haw70PhaseMarker> | null
  readonly markers: readonly Haw70PhaseMarker[]
  readonly counts: {
    readonly markers: number
    readonly unparsable: number
    readonly unmatched: number
    readonly responses: number
    readonly strayRetained: number
    readonly stderrBytes: number
  }
  readonly writes: readonly Haw70CommandWrite[]
  readonly stderrTail: string | null
  readonly strayStdout: readonly string[]
  /** The input stream's own error event, redacted; recorded, never thrown. */
  readonly stdinError: string | null
  readonly spawnError: string | null
}

export interface Haw70ClientStartInput {
  appRoot: string
  receiptPath: string
  /** The only secret handed in, and never readable back out of evidence(). */
  schedulerSecret: string
  driverPath?: string
  spawn?: (execPath: string, args: readonly string[], options: unknown) => Haw70ChildLike
  execPath?: string
  env?: Record<string, string | undefined>
  now?: () => number
  secrets?: readonly string[]
  /** `released` (default) runs the materialized released app; `candidate` runs
   *  the actual checkout, which the driver binds to the commit before import. */
  role?: 'released' | 'candidate'
  /** Required for the candidate: the client digest derived from the commit. */
  candidateClientDigest?: string
  /** Candidate only. `none` launches it with neither the pg capture seam nor
   *  the transaction hold; omitted, the launch is unchanged (capture). */
  instrumentation?: 'capture' | 'none'
}

export interface Haw70WitnessCleanup {
  readonly label: string
  run(): unknown
}
export interface Haw70WitnessFailurePart {
  readonly role: 'primary' | 'cleanup'
  readonly label: string
  /** Redacted and bounded; never the raw error. */
  readonly text: string
}
/** Runs every cleanup, then re-throws the primary alone, or ONE
 *  `Haw70WitnessFailure` naming the primary first and every cleanup failure,
 *  each redacted and bounded at both ends. */
export function settleHaw70Witness(input: {
  primary?: { error: unknown }
  cleanups: readonly Haw70WitnessCleanup[]
  secrets?: readonly string[]
}): Promise<void>

/** What the stop cleanup needs of a started client. */
export interface Haw70StoppableApp {
  readonly exit: Haw70ExitRecord | undefined
  stop(): Promise<Haw70ExitRecord>
}
/** The witness's stop cleanup: emits the observed close whether or not the
 *  drain was proved, and skips a child that was never started. */
export function haw70StopCleanup(
  app: Haw70StoppableApp | undefined,
  diagnostic: (line: string) => void,
): Haw70WitnessCleanup

/** One reported failure, its text redacted whole and bounded at both ends.
 *  Total: never throws, whatever was thrown. */
export function describeHaw70Failure(error: unknown, secrets?: readonly string[]): string

/** What the witness received from one HTTP call. */
export interface Haw70HttpResponse {
  readonly status: number
  readonly body?: unknown
  readonly text?: string
}
/** One bounded, redacted line naming the released refusal that answered, by
 *  exact status and message. Total. A match names the refusal only; it does
 *  not prove an earlier stage passed. */
export function describeHaw70AuthResponse(
  label: string,
  response: Haw70HttpResponse,
  secrets?: readonly string[],
): string
/** The child's outbound attempts, summarized; never throws, never empty. */
export function collectHaw70OutboundSummary(
  app: Pick<Haw70ReleasedAppClient, 'send'>,
  options?: { timeoutMs?: number; secrets?: readonly string[]; limit?: number },
): Promise<string[]>
/** The client's evidence as diagnostic lines; total. */
export function describeHaw70ChildEvidence(
  app: Pick<Haw70ReleasedAppClient, 'evidence'>,
  secrets?: readonly string[],
): string[]
/** The witness's whole `finally`: evidence, outbound attempts on a primary,
 *  then the stop cleanup and every other cleanup, settled primary first. */
export function finishHaw70Witness(input: {
  app: (Haw70StoppableApp & Pick<Haw70ReleasedAppClient, 'send' | 'evidence'>) | undefined
  primary?: { error: unknown }
  diagnostic: (line: string) => void
  secrets?: readonly string[]
  cleanups?: readonly Haw70WitnessCleanup[]
  outboundTimeoutMs?: number
}): Promise<void>

/** One fixture-owned console session: lower-case UUIDs, as stored. */
export interface Haw70ConsoleSessionKey {
  readonly sessionId: string
  readonly subject: string
}
/** Allocates a session id and records it as owned BEFORE returning it. */
export function ownHaw70ConsoleSession(
  owned: Haw70ConsoleSessionKey[],
  subject: string,
  newId?: () => string,
): Haw70ConsoleSessionKey
/** Deletes only the owned pairs, proves them absent, and clears ownership only
 *  on that proof. Failures are returned, never thrown. */
export function releaseHaw70ConsoleSessions(input: {
  owned: Haw70ConsoleSessionKey[]
  remove: (keys: { sessionId: string; subject: string }[]) => Promise<unknown>
  remaining: (keys: { sessionId: string; subject: string }[]) => Promise<number>
}): Promise<{
  proved: boolean
  remaining: number | null
  failures: { step: 'keys' | 'delete' | 'verify'; error: unknown }[]
}>

export class Haw70ReleasedAppClient {
  constructor(child: Haw70ChildLike, now: () => number, secrets?: readonly string[])
  static start(input: Haw70ClientStartInput): Promise<Haw70ReleasedAppClient>
  /** Set once the child closes; undefined while it is still running. */
  exit: Haw70ExitRecord | undefined
  spawnError: Error | undefined
  exitLatch: (() => void) | undefined
  /** Secret-free, bounded, redacted. Safe to print in a public CI log. */
  evidence(): Haw70ClientEvidence
  /** Protocol replies are command-specific JSON, so this is deliberately
   *  unstructured; every rejection carries `.evidence`. */
  send(op: string, payload?: Record<string, unknown>, timeoutMs?: number): Promise<any>
  /** Throws rather than resolving when the drain could not be proved. */
  stop(): Promise<Haw70ExitRecord>
}
