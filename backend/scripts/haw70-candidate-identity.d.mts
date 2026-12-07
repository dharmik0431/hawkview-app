/** Types for the candidate byte-identity binding. */
export const HAW70_CANDIDATE_SOURCE_ROOT: string
export const HAW70_CANDIDATE_GENERATED_ROOT: string
export const HAW70_CANDIDATE_CONFIG: readonly string[]
export interface Haw70CandidateGitEntry { readonly mode: string; readonly type: string; readonly id: string; readonly path: string }
export interface Haw70CandidateGit {
  list(commit: string, paths: readonly string[]): Haw70CandidateGitEntry[]
  blob(id: string): Buffer
}
export function realHaw70CandidateGit(repositoryRoot: string): Haw70CandidateGit
export interface Haw70CandidateBinding {
  readonly commit: string
  readonly trackedFiles: number
  readonly sourceFiles: number
  readonly digest: string
}
export function verifyHaw70CandidateWorktree(input: {
  repositoryRoot: string; commit: string; git: Haw70CandidateGit
}): Haw70CandidateBinding
export interface Haw70ClientDigest { readonly fileCount: number; readonly byteTotal: number; readonly digest: string }
export function digestHaw70GeneratedClient(directory: string): Haw70ClientDigest
export interface Haw70DerivedCandidateClient {
  readonly commit: string
  readonly inputs: readonly { readonly path: string; readonly blob: string }[]
  readonly tool: { readonly package: 'prisma'; readonly version: string }
  readonly generation: { readonly status: number; readonly stdout: string }
  readonly client: Haw70ClientDigest
}
export function deriveHaw70CandidateClient(input: {
  repositoryRoot: string; commit: string; scratchParent: string; git: Haw70CandidateGit
}): Haw70DerivedCandidateClient
