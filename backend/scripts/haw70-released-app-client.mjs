/**
 * THE PARENT SIDE OF THE LINE PROTOCOL, with its evidence.
 *
 * WHY THIS IS ITS OWN MODULE. In run 46969192306 the only thing the witness
 * could say about a two-minute silence was `released application did not answer
 * ready within 120000 ms`. Everything that could have localised it was thrown
 * away by the parent itself: the child's stderr was buffered and surfaced ONLY
 * on close, every non-protocol stdout line was dropped by a bare
 * `catch { return }`, and the timeout rejection carried neither the child's
 * liveness nor the outcome of the command write. The class lived inside a
 * `.test.ts` file, so none of it could be driven by a test either.
 *
 * So it lives here, the spawn is injectable, and the controls in
 * `haw70-startup-lifecycle.test.mjs` drive THIS code with a fake child over
 * real streams. Nothing is connected and no application is booted to do it.
 *
 * WHAT MAY LEAVE THIS PROCESS. Fixed marker vocabularies imported from the
 * lifecycle module, integers, and REDACTED bounded tails. `redactHaw70Text` is
 * applied to every byte of child output that reaches evidence, and it
 * over-redacts by design: losing a word from a diagnostic tail is recoverable,
 * printing a token into a public CI log is not.
 *
 * WHAT IS NOT CHANGED HERE. The parent's own bounds. `ready` still gets 120 s
 * and `shutdown` still gets 60 s: the child was given tighter bounds instead,
 * so it names its own phase first. Inflating a parent timeout would hide the
 * very thing being measured.
 */

import { spawn as realSpawn } from 'node:child_process'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import {
  HAW70_LIFECYCLE_EVENTS, HAW70_PARENT_BOUNDS, HAW70_RESOURCE_KINDS, HAW70_STARTUP_PHASES,
} from './haw70-startup-lifecycle.mjs'

/**
 * Re-exported from the lifecycle module, which is where both sides read it: the
 * child holds its own bounds against these, so there is one declaration rather
 * than two numbers that have to be remembered to agree.
 */
export { HAW70_PARENT_BOUNDS }

/** How much redacted child output is retained, per stream. */
export const HAW70_TAIL_LIMIT = 1_200
/** How many non-protocol stdout lines are retained. */
export const HAW70_STRAY_LINES = 12

const EVENTS = new Set(HAW70_LIFECYCLE_EVENTS)
const PHASES = new Set(HAW70_STARTUP_PHASES)
const KINDS = new Set(HAW70_RESOURCE_KINDS)

/**
 * ORDER MATTERS. A JWT is base64-ish and would otherwise be eaten piecemeal by
 * the opaque-run rule, losing the fact that it WAS a token; a connection string
 * carries its credentials in the authority, so it is replaced whole.
 */
const REDACTIONS = Object.freeze([
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[redacted-private-key]'],
  [/eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]+/g, '[redacted-jwt]'],
  [/\b(?:postgres|postgresql|mysql|mongodb\+srv|mongodb|redis|amqps?|https?):\/\/[^\s'"]*[:@][^\s'"]*/gi,
    '[redacted-url-with-authority]'],
  // BEARER BEFORE THE KEYWORD RULE. With the keyword rule first, `authorization:
  // Bearer <token>` had its separator and the word `Bearer` consumed as the
  // "value", and the token itself survived into the output. The control named
  // `redaction removes credentials` caught exactly that.
  [/\bBearer\s+[^\s'"]+/gi, '[redacted-credential]'],
  [/\b[A-Z][A-Z0-9_]*(?:URL|URI|SECRET|TOKEN|KEY|PASSWORD|PASSWD|DSN)\b\s*[:=]\s*[^\s'"]+/g,
    '[redacted-environment-value]'],
  [/\b(?:authorization|bearer|password|passwd|secret|token|api[-_]?key|private[-_]?key|cookie)\b\s*[:=]\s*(?:Bearer\s+)?[^\s'"]+/gi,
    '[redacted-credential]'],
  [/\b[A-Fa-f0-9]{32,}\b/g, '[redacted-opaque]'],
  [/\b[A-Za-z0-9+/]{40,}={0,2}\b/g, '[redacted-opaque]'],
])

/** A literal short enough to collide with ordinary text is not scrubbed. */
const SCRUBBABLE = 8

/**
 * Redact, then keep only the TAIL. Fails closed: anything that is not a string
 * becomes null rather than being coerced and printed.
 *
 * `secrets` carries the values this process was HANDED, and they are scrubbed
 * first. Pattern redaction alone cannot catch an opaque secret: the control
 * `the secret the client is given never reaches its evidence` failed on a
 * scheduler secret echoed back by the child, because no rule can recognise an
 * arbitrary string as sensitive. A value known to be secret is scrubbed by
 * identity rather than by shape.
 */
export function redactHaw70Text(value, limit = HAW70_TAIL_LIMIT, secrets = []) {
  if (typeof value !== 'string') return null
  let text = value
  for (const secret of secrets) {
    if (typeof secret !== 'string' || secret.length < SCRUBBABLE) continue
    text = text.split(secret).join('[redacted-known-secret]')
  }
  for (const [pattern, replacement] of REDACTIONS) text = text.replace(pattern, replacement)
  if (text.length <= limit) return text
  return `[${text.length - limit} earlier characters omitted]${text.slice(-limit)}`
}

/**
 * Accept a marker ONLY if every field is from the frozen vocabulary. A line
 * that merely looks like one is counted as stray and its bytes go through
 * redaction with everything else, so a rogue writer cannot push free text into
 * the evidence this harness prints.
 */
export function readHaw70Marker(message) {
  if (message === null || typeof message !== 'object') return null
  if (message.haw70 !== 'lifecycle') return null
  if (!EVENTS.has(message.event)) return null
  const marker = { event: message.event }
  if (message.phase !== undefined) {
    if (!PHASES.has(message.phase)) return null
    marker.phase = message.phase
  }
  if (message.kind !== undefined) {
    if (!KINDS.has(message.kind)) return null
    marker.kind = message.kind
  }
  for (const field of ['index', 'elapsedMs', 'problems', 'request']) {
    if (message[field] === undefined) continue
    if (!Number.isFinite(message[field])) return null
    marker[field] = message[field]
  }
  if (message.state !== undefined) {
    if (!['running', 'completed', 'exceeded', 'failed'].includes(message.state)) return null
    marker.state = message.state
  }
  return Object.freeze(marker)
}

/**
 * THE WITNESS'S FAILURE OWNERSHIP. Every cleanup runs, in order, whatever
 * failed before it, and no failure is lost:
 *
 *  - nothing failed: returns.
 *  - only the primary failed: the primary ITSELF is re-thrown, unchanged, so
 *    the verdict shows its own report -- an assertion's diff, or a protocol
 *    failure's evidence.
 *  - any cleanup failed: ONE `Haw70WitnessFailure` names the primary first,
 *    when there was one, then every cleanup failure in order, each redacted
 *    (including the secrets handed in) and bounded at both ends, so the
 *    headline of a long failure survives beside its tail.
 *
 * A cleanup failure thrown from a `finally` used to REPLACE the primary. Run
 * 46986892168's verdict read "refused shutdown" while the startup phase that
 * actually failed survived only in the markers, and a fixture-end failure was
 * dropped whenever the stop had already failed.
 *
 * @param input.primary   `{ error }` when the scenario failed, else undefined.
 * @param input.cleanups  `[{ label, run }]`, each run regardless of the others.
 * @param input.secrets   values to scrub by identity from every reported text.
 */
export async function settleHaw70Witness({ primary, cleanups, secrets = [] }) {
  if (!Array.isArray(cleanups) || cleanups.some((cleanup) =>
    typeof cleanup?.label !== 'string' || typeof cleanup?.run !== 'function')) {
    throw new TypeError('every cleanup needs a label and a run function')
  }
  const failures = []
  for (const { label, run } of cleanups) {
    try {
      await run()
    } catch (error) {
      failures.push({ label, error })
    }
  }
  if (failures.length === 0) {
    if (primary !== undefined) throw primary.error
    return
  }
  const describe = (error) => {
    const name = error instanceof Error ? error.name : typeof error
    const text = error instanceof Error ? error.message : String(error)
    // REDACTED WHOLE, THEN BOUNDED AT BOTH ENDS. A tail-only bound kept the
    // stderr end of a protocol failure and dropped its headline -- the command,
    // the last phase and the liveness -- which is the primary this exists to
    // keep. Redacting before cutting means no cut can expose part of a secret.
    return `${name}: ${boundHaw70Report(redactHaw70Text(text, Number.POSITIVE_INFINITY, secrets) ?? '')}`
  }
  const parts = []
  if (primary !== undefined) parts.push({ role: 'primary', label: 'scenario', text: describe(primary.error) })
  for (const { label, error } of failures) parts.push({ role: 'cleanup', label, text: describe(error) })
  const failure = new Error([
    `${parts.length} failure${parts.length === 1 ? '' : 's'}: the primary first, then every cleanup failure in order`,
    ...parts.map((part) => `${part.role === 'primary' ? 'primary' : `cleanup ${part.label}`}: ${part.text}`),
  ].join('\n  '))
  failure.name = 'Haw70WitnessFailure'
  failure.failures = parts
  throw failure
}

/** How much of one reported failure is kept from each end. */
const HAW70_REPORT_HEAD = 600
const HAW70_REPORT_TAIL = 600

/** Keep the head AND the tail of already-redacted text, never only one end. */
function boundHaw70Report(text) {
  if (text.length <= HAW70_REPORT_HEAD + HAW70_REPORT_TAIL) return text
  const omitted = text.length - HAW70_REPORT_HEAD - HAW70_REPORT_TAIL
  return `${text.slice(0, HAW70_REPORT_HEAD)}[${omitted} middle characters omitted]`
    + `${text.slice(-HAW70_REPORT_TAIL)}`
}

/**
 * The witness's stop cleanup, here rather than inline so a nonconnecting
 * control can drive it. THE CLOSE THAT WAS ACTUALLY OBSERVED is emitted
 * whether or not the drain was proved: a failed stop throws, and without the
 * `finally` the only close evidence would be lost with it. A child that was
 * never started is skipped.
 *
 * @param app         the started client, or undefined if startup never got one.
 * @param diagnostic  where each evidence line goes.
 */
export function haw70StopCleanup(app, diagnostic) {
  return {
    label: 'released application stop',
    run: async () => {
      if (app === undefined) return
      try {
        const drain = await app.stop()
        diagnostic(`child drained: exit ${drain.code}/${drain.signal}`)
      } finally {
        diagnostic(app.exit === undefined ? 'child close: not observed'
          : `child close observed: exit ${app.exit.code}/${app.exit.signal}`)
      }
    },
  }
}

/**
 * THE ENVELOPE IS VALIDATED BEFORE ANY FIELD IS READ. The child's stdout is
 * arbitrary JSON: `null`, a number, a string or an array all parse, and reading
 * `.id` off `null` threw inside the line handler and took the parent down with
 * no evidence printed. Anything that is not exactly a response envelope is
 * returned as null, counted, and kept as redacted stray output; it can never
 * settle a command.
 */
function readHaw70Envelope(message) {
  if (message === null || typeof message !== 'object' || Array.isArray(message)) return null
  if (!Number.isSafeInteger(message.id) || message.id < 1) return null
  if (typeof message.ok !== 'boolean') return null
  if (message.ok) return { id: message.id, ok: true, result: message.result }
  return { id: message.id, ok: false,
    error: typeof message.error === 'string' ? message.error : 'a non-string error' }
}

export class Haw70ReleasedAppClient {
  #child
  #now
  #secrets
  #spawnedAt
  #pending = new Map()
  #next = 1
  #stderr = []
  #stderrBytes = 0
  #stray = []
  #markers = []
  #counts = { markers: 0, unparsable: 0, unmatched: 0, responses: 0 }
  #writes = []
  #stdinError = null

  exit = undefined
  spawnError = undefined
  exitLatch = undefined

  constructor(child, now, secrets = []) {
    this.#child = child
    this.#now = now
    this.#secrets = secrets.filter((secret) => typeof secret === 'string' && secret.length > 0)
    this.#spawnedAt = now()
  }

  /** Every byte of child output leaves through here, scrubbed and bounded. */
  #redact(text, limit = HAW70_TAIL_LIMIT) {
    return redactHaw70Text(text, limit, this.#secrets)
  }

  /** How the released application ended, however it ended. */
  #exitRecord(code, signal, stderr) {
    return { code, signal, stderr: this.#redact(stderr) ?? '' }
  }

  /**
   * @param input.appRoot      materialized released app root; also the cwd.
   * @param input.receiptPath  the materialization receipt.
   * @param input.schedulerSecret  the only secret passed in, and it is never
   *                               read back out: nothing in evidence() can
   *                               reach the environment.
   * @param input.driverPath   defaults to this module's own sibling, so the
   *                           launch derivation resolves it from real bytes.
   * @param input.spawn        injected by the controls; the real one by default.
   */
  static async start(input) {
    const {
      appRoot, receiptPath, schedulerSecret,
      driverPath = join(import.meta.dirname, 'haw70-released-app-driver.mjs'),
      spawn = realSpawn,
      execPath = process.execPath,
      env = process.env,
      now = () => Date.now(),
      secrets = [],
    } = input
    const child = spawn(execPath,
      ['--import', 'tsx', driverPath, '--app-root', appRoot, '--receipt', receiptPath],
      { cwd: appRoot, stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...env, SCHEDULER_SHARED_SECRET: schedulerSecret } })
    const application = new Haw70ReleasedAppClient(child, now, [schedulerSecret, ...secrets])
    // ANY THROW AFTER THE SPAWN KILLS THE CHILD IT CREATED. Otherwise a failure
    // here leaves a confined process alive with no handle on it, and the
    // teardown would report it as a survivor with nothing able to stop it.
    try {
      application.#listen()
    } catch (error) {
      child.kill('SIGKILL')
      throw error
    }
    return application
  }

  #listen() {
    const child = this.#child
    createInterface({ input: child.stdout, crlfDelay: Infinity })
      .on('line', (line) => this.#receive(line))
    child.stderr.on('data', (chunk) => {
      const text = String(chunk)
      this.#stderrBytes += text.length
      this.#stderr.push(text)
      // Bounded in memory as well as in output: a child that floods stderr
      // must not be able to grow this buffer without limit.
      while (this.#stderr.length > 64) this.#stderr.shift()
    })
    // A WRITE TO A DEAD CHILD ALSO RAISES A STREAM ERROR. Unlistened, that event
    // throws in the parent and ends the harness before any evidence is printed.
    // The write that failed is settled by its own callback in send(); this only
    // records the stream's error, redacted and bounded.
    child.stdin.on('error', (error) => {
      this.#stdinError = this.#redact(String(error?.message ?? error), 160)
    })
    // THE EXIT IS LATCHED FROM SPAWN. Attaching a close listener inside stop()
    // misses a child that had already exited, and a child that closes DURING
    // the awaited shutdown.
    child.once('close', (code, signal) => {
      this.exit = this.#exitRecord(code, signal, this.#stderrText())
      this.exitLatch?.()
      for (const id of [...this.#pending.keys()]) {
        this.#rejectPending(id, `the released application closed ${code}/${signal}`)
      }
    })
    child.once('error', (error) => {
      this.spawnError = error
      this.exitLatch?.()
    })
  }

  #stderrText() { return this.#stderr.join('') }

  #receive(line) {
    const text = line.trim()
    if (text.length === 0) return
    let message
    try { message = JSON.parse(text) } catch {
      // NOT DISCARDED. An unparsable line is the child saying something the
      // protocol did not expect, which is exactly what a stall looks like.
      this.#counts.unparsable += 1
      this.#keepStray(text)
      return
    }
    const marker = readHaw70Marker(message)
    if (marker !== null) {
      this.#counts.markers += 1
      this.#markers.push(marker)
      while (this.#markers.length > 64) this.#markers.shift()
      return
    }
    const envelope = readHaw70Envelope(message)
    const waiter = envelope === null ? undefined : this.#pending.get(envelope.id)
    if (waiter === undefined) {
      this.#counts.unmatched += 1
      this.#keepStray(text)
      return
    }
    this.#counts.responses += 1
    if (envelope.ok) {
      this.#pending.delete(envelope.id)
      waiter.resolve(envelope.result)
      return
    }
    // THE CHILD'S ERROR TEXT IS CHILD OUTPUT, so it leaves through the same
    // redaction as stdout and stderr -- including the secrets this client was
    // handed -- and is bounded. Only the fixed headline and the op are ours.
    this.#rejectPending(envelope.id,
      `the released application refused ${waiter.op}: ${this.#redact(envelope.error, 240)}`)
  }

  /**
   * THE ONE PLACE A COMMAND IS REJECTED, so it happens at most once. Whichever
   * of response, write failure, close or timeout arrives first removes the
   * waiter; every later arrival finds nothing and settles nothing.
   */
  #rejectPending(id, headline) {
    const waiter = this.#pending.get(id)
    if (waiter === undefined) return false
    this.#pending.delete(id)
    waiter.reject(this.#failure(headline, waiter.op, waiter.sentAt))
    return true
  }

  #keepStray(text) {
    const redacted = this.#redact(text, 240)
    if (redacted === null) return
    this.#stray.push(redacted)
    while (this.#stray.length > HAW70_STRAY_LINES) this.#stray.shift()
  }

  /** Secret-free, bounded, redacted. Safe to print in a public CI log. */
  evidence() {
    const child = this.#child
    const alive = child.exitCode === null && child.signalCode === null && this.exit === undefined
    const lastPhase = [...this.#markers].reverse()
      .find((marker) => marker.phase !== undefined) ?? null
    return {
      sinceSpawnMs: this.#now() - this.#spawnedAt,
      child: {
        pid: typeof child.pid === 'number' ? child.pid : null,
        alive,
        exitCode: child.exitCode ?? null,
        signalCode: child.signalCode ?? null,
        closed: this.exit !== undefined,
      },
      lastPhase,
      markers: this.#markers.map((marker) => ({ ...marker })),
      counts: { ...this.#counts, strayRetained: this.#stray.length, stderrBytes: this.#stderrBytes },
      writes: this.#writes.map((write) => ({ ...write })),
      stderrTail: this.#redact(this.#stderrText()),
      strayStdout: [...this.#stray],
      stdinError: this.#stdinError,
      spawnError: this.spawnError === undefined ? null
        : this.#redact(String(this.spawnError.message ?? this.spawnError), 240),
    }
  }

  /** One rendering, used by every rejection so failures read the same way. */
  #failure(headline, op, sentAt) {
    const evidence = this.evidence()
    const phase = evidence.lastPhase === null ? 'none'
      : `${evidence.lastPhase.phase}/${evidence.lastPhase.event}`
    const parts = [
      `${headline} (op ${op}, ${this.#now() - sentAt} ms after the command, `
        + `${evidence.sinceSpawnMs} ms after spawn)`,
      `last phase marker: ${phase}; markers ${evidence.counts.markers}, `
        + `unparsable ${evidence.counts.unparsable}, unmatched ${evidence.counts.unmatched}`,
      `child: pid ${evidence.child.pid}, alive ${evidence.child.alive}, `
        + `exit ${evidence.child.exitCode}/${evidence.child.signalCode}`,
      `command writes: ${evidence.writes.map((write) =>
        `${write.op}=${write.outcome}${write.error === null ? '' : ` (${write.error})`}`).join(', ') || 'none'}`
        + `${evidence.stdinError === null ? '' : `; input stream error: ${evidence.stdinError}`}`,
    ]
    if (evidence.strayStdout.length > 0) {
      parts.push(`non-protocol stdout (redacted): ${evidence.strayStdout.join(' | ')}`)
    }
    if (evidence.stderrTail !== null && evidence.stderrTail.length > 0) {
      parts.push(`stderr (redacted tail): ${evidence.stderrTail}`)
    }
    const error = new Error(parts.join('\n  '))
    error.name = 'Haw70ProtocolFailure'
    error.evidence = evidence
    return error
  }

  /**
   * Bounded, and REFUSED OUTRIGHT once the child is gone. A command written to
   * a closed stdin would otherwise sit until its timeout and report a hang,
   * when the real cause -- the child already ended, with its own status and
   * stderr -- is already known.
   */
  send(op, payload = {}, timeoutMs = HAW70_PARENT_BOUNDS.defaultTimeoutMs) {
    const sentAt = this.#now()
    if (this.spawnError !== undefined) return Promise.reject(this.#failure(
      'the released application could not be spawned', op, sentAt))
    if (this.exit !== undefined) {
      return Promise.reject(this.#failure(
        `the released application has already closed ${this.exit.code}/${this.exit.signal}, `
        + `so ${op} cannot be answered`, op, sentAt))
    }
    if (this.#child.stdin.destroyed || this.#child.stdin.writableEnded) {
      return Promise.reject(this.#failure(
        `the released application's input is closed, so ${op} cannot be sent`, op, sentAt))
    }
    const id = this.#next++
    const promise = new Promise((resolveValue, reject) => {
      // THE TIMEOUT CARRIES WHAT IT KNOWS. This rejection used to be the op
      // name and the bound, and nothing else.
      const timer = setTimeout(() => this.#rejectPending(id,
        `released application did not answer ${op} within ${timeoutMs} ms`), timeoutMs)
      this.#pending.set(id, {
        op,
        sentAt,
        resolve: (value) => { clearTimeout(timer); resolveValue(value) },
        reject: (error) => { clearTimeout(timer); reject(error) },
      })
    })
    // THE WRITE'S OWN OUTCOME IS RECORDED, AND A FAILED WRITE SETTLES ITS
    // COMMAND NOW. A command that never reached the child cannot be answered, so
    // waiting out its whole bound only reported a write failure as a hang.
    // `false` from write() is BACKPRESSURE: the bytes are queued and will be
    // delivered, so it is recorded as such and the command keeps waiting.
    const record = { op, outcome: 'pending', error: null }
    this.#writes.push(record)
    while (this.#writes.length > 32) this.#writes.shift()
    const failed = (error) => {
      record.outcome = 'failed'
      record.error = this.#redact(String(error?.message ?? error), 160)
      this.#rejectPending(id, `the ${op} command could not be written to the released application`)
    }
    try {
      const flowing = this.#child.stdin.write(`${JSON.stringify({ id, op, ...payload })}\n`,
        (error) => { if (error) failed(error) })
      if (record.outcome === 'pending') record.outcome = flowing === false ? 'backpressure' : 'buffered'
    } catch (error) {
      failed(error)
    }
    return promise
  }

  /**
   * Bounded close that PROPAGATES failure. Suppressing the child's shutdown
   * error and resolving straight after SIGKILL turned an incomplete drain into
   * a pass, and a kill signal is not observed drain.
   */
  async stop() {
    if (this.spawnError !== undefined) throw this.spawnError
    let failure
    if (this.exit === undefined) {
      try {
        await this.send('shutdown', {}, HAW70_PARENT_BOUNDS.shutdownTimeoutMs)
      } catch (error) {
        failure = error instanceof Error ? error : new Error(String(error))
      }
    }
    const reap = HAW70_PARENT_BOUNDS.reap
    const ended = this.exit ?? await new Promise((resolveExit) => {
      if (this.exit !== undefined) { resolveExit(this.exit); return }
      this.#child.stdin.end()
      // BOUNDED REAP: terminate, then kill, then wait for the ACTUAL close
      // rather than resolving on having sent a signal.
      const term = setTimeout(() => this.#child.kill('SIGTERM'), reap.termMs)
      const kill = setTimeout(() => this.#child.kill('SIGKILL'), reap.killMs)
      const give = setTimeout(() => resolveExit(this.exit), reap.giveUpMs)
      this.exitLatch = () => {
        clearTimeout(term); clearTimeout(kill); clearTimeout(give)
        resolveExit(this.exit)
      }
    })
    if (this.spawnError !== undefined) throw this.spawnError
    if (failure !== undefined) throw failure
    if (ended === undefined) {
      throw this.#failure('the released application never closed within its bound', 'shutdown', this.#now())
    }
    if (ended.code !== 0) {
      const error = this.#failure(
        `the released application closed ${ended.code}/${ended.signal} rather than draining cleanly`,
        'shutdown', this.#now())
      throw error
    }
    return ended
  }
}
