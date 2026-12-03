export type Haw70ProcRead =
  | { state: 'present'; values: Record<string, number> }
  | { state: 'absent' | 'unknown'; reason: string }
export type Haw70ProcSampled = {
  /** Reads the parent's timer took and parsed; diagnostics only, never a qualification. */
  timerSamples: number
  /** The one read stop() takes after the timer is cleared: `present`, `<state>:<reason>` or `not taken`. */
  closingSample: string
  maxRss: number
  /** The largest VmHWM any read reported; a close mark below it contradicts the bound. */
  maxHwm: number
  maxGapMs: number
  unreadable: number
  firstFailure: string | null
}
export type Haw70ProcInstrument = 'hwm-reset' | 'hwm-rose' | 'hwm-lifetime' | 'hwm-lowered' | 'unavailable'
export type Haw70WindowVerdict = 'pass' | 'fail' | 'unproved' | 'unavailable'
export type Haw70WindowPeak = {
  verdict: Haw70WindowVerdict
  instrument: Haw70ProcInstrument
  reason: string | null
  baseline: number | null
  /** The largest of VmHWM at the close and every mark and read before it; a bound unless the shortfall exceeds the allowance. */
  upper: number | null
  /** The largest VmRSS read inside the window: start, timer and close. */
  observed: number | null
  end: number | null
  /** How far the close mark fell short of an earlier mark or read; within the allowance it only raises the bound. */
  shortfallBytes: number | null
  upperGrowthMiB: number | null
  observedGrowthMiB: number | null
  /** The figure that decided: upper for a pass or a risen mark, observed for an observed overage; null otherwise. */
  growthMiB: number | null
  pass: boolean
}
export type Haw70ProcMemory = Haw70WindowPeak & {
  reset: string
  begin: Haw70ProcRead
  endRead: Haw70ProcRead
  rollupBegin: Haw70ProcRead
  rollupEnd: Haw70ProcRead
  sampled: Haw70ProcSampled
}
export type Haw70ProcFs = {
  readFileSync(path: string, encoding: 'utf8'): string
  writeFileSync(path: string, data: string): void
}
export type Haw70ProcWindow = {
  readonly pid: number
  readonly reset: string
  readonly begin: Haw70ProcRead
  readonly rollupBegin: Haw70ProcRead
  stop(): Haw70ProcSampled
}
export declare const HAW70_MIB: number
export declare const HAW70_PROC_STATUS_FIELDS: Readonly<Record<string, string>>
export declare const HAW70_PROC_ROLLUP_FIELDS: Readonly<Record<string, string>>
export declare const HAW70_HWM_BASELINE_SLACK: number
export declare const HAW70_PROC_SAMPLE_MS: number
export declare function parseHaw70ProcFields(text: string, names: Readonly<Record<string, string>>): Haw70ProcRead
export declare function readHaw70ProcFields(path: string, names: Readonly<Record<string, string>>,
  fs?: Haw70ProcFs): Haw70ProcRead
export declare function readHaw70TransparentHugePages(fs?: Haw70ProcFs): string
export declare function resetHaw70PeakResident(pid: number, fs?: Haw70ProcFs): string
export declare function decideHaw70WindowPeak(input: {
  begin: Haw70ProcRead; end: Haw70ProcRead; sampled: { maxRss: number; maxHwm?: number }; ceilingMiB: number
  slackBytes?: number
}): Haw70WindowPeak
export declare function openHaw70ProcWindow(pid: number, seams?: {
  fs?: Haw70ProcFs
  now?: () => number
  setInterval?: (tick: () => void, ms: number) => unknown
  clearInterval?: (timer: unknown) => void
}): Haw70ProcWindow
export declare function closeHaw70ProcWindow(window: Haw70ProcWindow, ceilingMiB: number): Haw70ProcMemory
export declare function describeHaw70WindowVerdict(memory: Haw70WindowPeak): string
export declare function describeHaw70ProcMemory(memory: Haw70ProcMemory, ceilingMiB: number): string
