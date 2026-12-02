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
