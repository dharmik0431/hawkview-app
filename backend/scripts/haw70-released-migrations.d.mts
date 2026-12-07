/** Types for the revert's released migration startup step. */
import type { Haw70WitnessAdmission, Haw70WitnessCheckout } from './haw70-mixed-version-target.mjs'
export const HAW70_DEPLOY_RAW_LIMIT: number
export const HAW70_DEPLOY_OUTPUT_LIMIT: number
export interface Haw70MigrationTreeEntry { readonly mode: string; readonly type: string; readonly id: string; readonly path: string }
export interface Haw70MigrationTree {
  checkout(): Haw70WitnessCheckout
  list(commit: string, paths?: readonly string[]): Haw70MigrationTreeEntry[]
  blob(id: string): Buffer
}
export function realHaw70MigrationTree(repositoryRoot: string): Haw70MigrationTree
/** Issued by the materializer; only an issued receipt is accepted by the deploy. */
export interface Haw70ReleasedMigrations {
  readonly releasedCommit: string
  readonly appRoot: string
  readonly count: number
  readonly names: readonly string[]
  readonly treeDigest: string
}
export function materializeHaw70ReleasedMigrations(input: {
  releasedCommit: string; appRoot: string; tree: Haw70MigrationTree
}): Haw70ReleasedMigrations
export const HAW70_RELEASED_DEPLOY_CONFIG: readonly { readonly source: string; readonly staged: string }[]
export interface Haw70StagedDeployInputs {
  readonly releasedCommit: string
  readonly config: readonly { readonly source: string; readonly staged: string; readonly blob: string }[]
  readonly migrations: { readonly count: number; readonly treeDigest: string }
  readonly files: number
}
export function verifyHaw70ReleasedDeployInputs(input: {
  releasedCommit: string; appRoot: string; tree: Haw70MigrationTree
}): Haw70StagedDeployInputs
export interface Haw70ReleasedDeployRun {
  readonly admission: { readonly kind: string; readonly checkoutTree: string; readonly releasedCommit: string }
  readonly migrations: { readonly releasedCommit: string; readonly count: number; readonly treeDigest: string }
  readonly staged: Pick<Haw70StagedDeployInputs, 'config' | 'migrations' | 'files'>
  readonly command: string
  /** null when no child process was ever started. */
  readonly pid: number | null
  readonly spawned: boolean
  readonly status: number | null
  readonly signal: string | null
  readonly error: string | null
  readonly timedOut: boolean
  readonly durationMs: number
  readonly stdout: string
  readonly stderr: string
  readonly output: { readonly stdoutCut: boolean; readonly stderrCut: boolean
    readonly stdoutDiscarded: boolean; readonly stderrDiscarded: boolean }
}
export function runHaw70ReleasedMigrateDeploy(input: {
  admission: Haw70WitnessAdmission
  migrations: Haw70ReleasedMigrations
  repositoryRoot: string
  appRoot: string
  databaseUrl: string
  home: string
  tree?: Haw70MigrationTree
}): Haw70ReleasedDeployRun
