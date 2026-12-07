export type Haw70ReplayClass = {
  verb: string
  mode: 'analyze' | 'estimate' | 'utility'
  reason: string
  unknownCalls: string[]
}
export declare const HAW70_REPLAY_READ_ONLY_CALLS: ReadonlySet<string>
export declare function classifyHaw70ReplayShape(text: string): Haw70ReplayClass
