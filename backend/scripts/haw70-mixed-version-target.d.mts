/** Types for the mixed-version witness target guard. */
export interface Haw70WitnessAdmission {
  readonly kind: 'haw70-mixed-version-witness-target-v1'
  readonly qualified: true
  readonly candidateCommit: string
  readonly releasedCommit: string
  readonly checkoutTree: string
  readonly oldSchemaSha256: string
  readonly connection: string
  readonly databaseHost: '127.0.0.1'
  readonly databasePort: 5432
  readonly profile: 'fresh'
}
export interface Haw70WitnessCheckout { readonly head: string; readonly tree: string }
export interface Haw70MaterializedOldBuild {
  readonly releasedCommit: string
  readonly schemaSha256: string
  readonly generatedClientFileCount: number
  readonly generatedClientByteTotal: number
}
/** Issues an admission (recorded, so only issued ones are accepted later) or
 *  throws one generic refusal. */
export function assertHaw70MixedVersionWitnessTarget(input: {
  environment: Record<string, string | undefined>
  expectedCandidateCommit: string
  expectedReleasedCommit: string
  actualCheckout: Haw70WitnessCheckout
  materializedOldBuild: Haw70MaterializedOldBuild
}): Haw70WitnessAdmission
export const HAW70_MIXED_VERSION_TARGET_FAILURE: string
export const HAW70_REGISTERED_CONNECTION: string
/** Accepts only an admission the guard issued in this process, after
 *  re-running the guard against the live environment (and the re-read
 *  checkout, when given). */
export function requireHaw70WitnessAdmission(
  admission: unknown, options?: { actualCheckout?: Haw70WitnessCheckout }): Haw70WitnessAdmission
