/** Types for the actual cron requester harness. */
import type { Haw70WitnessAdmission, Haw70WitnessCheckout } from './haw70-mixed-version-target.mjs'
export { requireHaw70WitnessAdmission } from './haw70-mixed-version-target.mjs'
export const HAW70_CRON_FILES: readonly string[]
export const HAW70_CRON_ENTRY: string
export const HAW70_CRON_RAW_LIMIT: number
export const HAW70_CRON_OUTPUT_LIMIT: number
export const HAW70_CRON_ROUTE: string
export const HAW70_CRON_TIMEOUT_MS: number
export interface Haw70CronGit {
  blobId(commit: string, path: string): string | null
  blob(id: string): Buffer
}
export function realHaw70Git(repositoryRoot: string): Haw70CronGit
export interface Haw70CronMaterialization {
  readonly root: string
  readonly entry: string
  readonly identity: {
    readonly releasedCommit: string
    readonly candidateCommit: string
    readonly identicalAtBoth: true
    readonly files: readonly { readonly name: string; readonly path: string; readonly blob: string
      readonly bytes: number; readonly sha256: string }[]
  }
}
export function materializeHaw70CronRequester(input: {
  releasedCommit: string; candidateCommit: string; scratchParent: string; git: Haw70CronGit
}): Haw70CronMaterialization
export interface Haw70CronSummary {
  readonly outcome: string
  readonly due: number
  readonly succeeded: number
  readonly partial: number
  readonly failed: number
  readonly skipped: number
}
export function readHaw70CronSummary(stdout: string): Haw70CronSummary | null
export function haw70CronTargetUrl(env?: Record<string, string | undefined>): string
export interface Haw70CronRun {
  readonly admission: { readonly kind: string; readonly checkoutTree: string; readonly candidateCommit: string | null }
  readonly target: { readonly url: string }
  readonly pid: number | null
  readonly execPath: string
  readonly nodeVersion: string | null
  readonly code: number | null
  readonly signal: string | null
  readonly timedOut: boolean
  readonly closed: boolean
  readonly spawnError: string | null
  readonly durationMs: number
  readonly stdout: string
  readonly stderr: string
  readonly output: {
    readonly rawLimit: number; readonly retainedLimit: number
    readonly stdoutBytes: number; readonly stderrBytes: number
    readonly stdoutCut: boolean; readonly stderrCut: boolean
    readonly stdoutDiscarded: boolean; readonly stderrDiscarded: boolean
  }
  readonly trustAnchor: string | null
  readonly summary: Haw70CronSummary | null
}
export function runHaw70CronRequester(input: {
  admission: Haw70WitnessAdmission
  actualCheckout?: Haw70WitnessCheckout
  entry: string
  sharedSecret: string
  trustAnchor: { path: string; fingerprint256: string } | null
  env?: Record<string, string | undefined>
  timeoutMs?: number
}): Promise<Haw70CronRun>
