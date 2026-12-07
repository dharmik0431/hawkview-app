/** Types for the HAW-70 declared Graph scenario, mirroring the existing
 *  `haw70-released-app-materializer.d.mts` precedent. The module is pure. */
export declare const HAW70_GRAPH_ORIGIN: string
export declare const HAW70_GRAPH_REFUSALS: readonly string[]
export declare const HAW70_RESPONSE_KINDS: readonly string[]
export declare const HAW70_INTENTIONAL_ERROR_STATUSES: readonly number[]
export declare const HAW70_OUTCOMES: readonly string[]
export declare const HAW70_FAILURE_MECHANISMS: readonly string[]
export declare const HAW70_WITNESS_PHASES: readonly string[]
export declare const HAW70_FULL_PASS_RESOURCES: readonly string[]
export declare const HAW70_WITNESS_LICENCE_PHASES: Readonly<Record<string, {
  readonly skuPartNumber: string
  readonly consumedUnits: number
  readonly enabledUnits: number
}>>
export declare const HAW70_ROLLBACK_ERROR: string
export declare const HAW70_ROLLBACK_REASON_CODE: string

export interface Haw70DeclaredState {
  readonly status: 'FAILED'
  readonly lastErrorCode: string
}
export interface Haw70DeclaredOutcome {
  readonly outcome: 'complete' | 'intentional-failure' | 'deferred'
  readonly mechanism?: string
  readonly attribution?: string
  readonly dependsOn?: string
  readonly state?: Haw70DeclaredState | null
}
export interface Haw70GraphScenario {
  readonly phases: readonly string[]
  readonly routes: readonly Record<string, unknown>[]
  readonly outcomes: Readonly<Record<string, unknown>>
  readonly maxRequests: number
}
export interface Haw70CompiledGraphScenario {
  readonly phases: readonly string[]
  readonly routes: readonly (Record<string, unknown> & { readonly name: string })[]
  readonly outcomes: Readonly<Record<string, Haw70DeclaredOutcome>>
  readonly maxRequests: number
}
export interface Haw70WitnessExpectations {
  readonly licences: typeof HAW70_WITNESS_LICENCE_PHASES
  readonly deltaLink: string
  readonly upn: string
  readonly domain: string
  readonly mailboxUsage: readonly Readonly<Record<string, string>>[]
  readonly perUserMfaState: string
  readonly transitiveGroupIds: readonly string[]
  readonly secureScore: Readonly<Record<string, unknown>>
}

export declare function parseHaw70Query(search: string): unknown
export declare function compileHaw70GraphScenario(scenario: Haw70GraphScenario): Haw70CompiledGraphScenario
export declare function matchHaw70GraphRequest(compiled: Haw70CompiledGraphScenario, request: unknown,
  context: { now: number; phase: string | null; requestIndex: number; callsInPhase?: Record<string, number> }): any
export declare function serializeHaw70GraphResponse(match: unknown): { status: number; headers: Record<string, string>; body: string }
export declare function createHaw70GraphLedger(compiled: Haw70CompiledGraphScenario): any
export declare function createHaw70GraphTransport(input: { ledger: unknown; token: string; released: unknown;
  clock?: () => number }): (url: string, accessToken: string, resourceLabel: string, options?: unknown) => Promise<Response>
export declare function haw70ExpectedOutcome(compiled: Haw70CompiledGraphScenario, resource: string,
  phase: string): Haw70DeclaredOutcome
export declare function buildHaw70WitnessScenario(ids: {
  microsoftTenantId: string; skuId: string; servicePlanId: string; userId: string; groupId: string
}): { scenario: Haw70GraphScenario; expected: Haw70WitnessExpectations }
export declare function haw70LicenceReadbackMismatches(rows: unknown, expected: { skuId: string; phase: string }): string[]
export declare function haw70LicenceSnapshotMismatches(payload: unknown, expected: { skuId: string; phase: string }): string[]
export declare function haw70AdmissionWorkMismatches(snapshots: Readonly<Record<string, unknown>>,
  expected: Haw70WitnessExpectations): string[]
export declare function haw70StateMismatches(compiled: Haw70CompiledGraphScenario, phase: string,
  states: ReadonlyMap<string, any>, baseline: ReadonlyMap<string, any>, resources?: readonly string[]): string[]
