/** Types for the released-application materializer, mirroring the existing
 *  `haw70-upgrade-materializer.d.mts` precedent. */
export interface Haw70ReleasedFile {
  readonly path: string
  readonly sourcePath: string
  readonly bytes: number
  readonly sha256: string
}
export interface Haw70GeneratedFile {
  readonly path: string
  readonly bytes: number
  readonly sha256: string
}
export interface Haw70ReleasedAppReceipt {
  readonly kind: 'haw70-released-app-materialization-v1'
  readonly executionAllowed: false
  readonly releasedCommit: string
  readonly candidateCommit: string
  readonly entryPoints: readonly string[]
  readonly outputRoot: string
  readonly appRoot: string
  readonly fileCount: number
  readonly byteTotal: number
  readonly files: readonly Haw70ReleasedFile[]
  readonly buildConfiguration: { readonly path: string; readonly sourcePath: string
    readonly bytes: number; readonly sha256: string }
  readonly dependencyIdentity: {
    readonly verifiedIdenticalAtBothCommits: readonly string[]
    readonly sha256: Readonly<Record<string, string>>
    readonly note: string
  }
  readonly generatedClient: {
    readonly generator: string
    readonly tool: { readonly package: string; readonly version: string; readonly entry: string }
    readonly schema: { readonly path: string; readonly sourcePath: string
      readonly bytes: number; readonly sha256: string }
    readonly config: { readonly path: string; readonly sourcePath: string
      readonly bytes: number; readonly sha256: string }
    readonly outputPath: string
    readonly fileCount: number
    readonly byteTotal: number
    readonly files: readonly Haw70GeneratedFile[]
    readonly absentCandidateNames: readonly string[]
    readonly generation: { readonly command: string; readonly status: number | null
      readonly signal: string | null; readonly stdout: string; readonly stderr: string }
    readonly connectionNotPartOfGeneration: true
  }
  readonly externalPackages: readonly string[]
  readonly nodeModules: string
}
export interface Haw70ReleasedAppMaterialization {
  readonly outputRoot: string
  readonly appRoot: string
  readonly receipt: Haw70ReleasedAppReceipt
}
export function materializeHaw70ReleasedApp(input: {
  repositoryRoot: string
  releasedCommit: string
  candidateCommit: string
  entryPoints: readonly string[]
  scratchParent: string
}): Haw70ReleasedAppMaterialization
export function releasedModule(
  materialization: Haw70ReleasedAppMaterialization, sourcePath: string): string
export function importSpecifiers(source: string): string[]
export function resolveRelative(fromPath: string, specifier: string): string
