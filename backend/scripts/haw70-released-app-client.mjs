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
import { randomUUID } from 'node:crypto'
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
/**
 * THE LONGEST TEXT THAT IS REDACTED AT ALL. Whole-value redaction is
 * superlinear on adversarial input (a run of repeated `eyJ` costs ~0.6 s at
 * 48 KB), and it is synchronous, so no timeout can interrupt it. Anything
 * longer is not redacted and NO PART of it is printed: a cut taken before the
 * scrub could leave a fragment of a secret the scrub would have matched whole.
 */
export const HAW70_REDACTABLE = 16_384
/** How many distinct transports the outbound tally names before it counts. */
export const HAW70_TALLY_KINDS = 8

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
  if (value.length > HAW70_REDACTABLE) return `[${value.length} characters, too long to redact; not shown]`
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
  const parts = []
  if (primary !== undefined) {
    parts.push({ role: 'primary', label: 'scenario', text: describeHaw70Failure(primary.error, secrets) })
  }
  for (const { label, error } of failures) {
    parts.push({ role: 'cleanup', label, text: describeHaw70Failure(error, secrets) })
  }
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
function boundHaw70Report(text, head = HAW70_REPORT_HEAD, tail = HAW70_REPORT_TAIL) {
  if (text.length <= head + tail) return text
  const omitted = text.length - head - tail
  return `${text.slice(0, head)}[${omitted} middle characters omitted]${tail > 0 ? text.slice(-tail) : ''}`
}

// ===========================================================================
// THE EVIDENCE BOUNDARY. Everything below formats values that arrived from the
// child, from an HTTP response or from a thrown value, for a public CI log. It
// is TOTAL: no input can make it throw, and none of it can decide a verdict.
// Three rules hold throughout, rather than a catch around one known field:
//  - only PRIMITIVES are printed. An object's own text is never asked for: a
//    JSON-origin `{ "toString": 1 }` makes `String(value)` throw, and a field
//    of that shape used to be able to throw out of the witness's `finally`,
//    replacing the primary and skipping both cleanups.
//  - every value is REDACTED WHOLE, then bounded. Cutting first can split a
//    known secret so its identity scrub no longer matches, and leave a prefix.
//  - each function has a FIXED fallback line for anything it cannot read.
// ===========================================================================

/** A primitive as its own text; anything else only as its kind. */
function printableHaw70Field(value) {
  const kind = typeof value
  if (value === null || (kind !== 'object' && kind !== 'function' && kind !== 'symbol')) return String(value)
  if (kind === 'symbol') return '<symbol>'
  return Array.isArray(value) ? '<array>' : `<${kind}>`
}

/** Only string secrets, from anything handed in. */
function haw70SecretList(secrets) {
  return Array.isArray(secrets) ? secrets.filter((secret) => typeof secret === 'string') : []
}

/** Redacted whole, then bounded at both ends. */
function cleanHaw70Field(value, secrets, head, tail) {
  return boundHaw70Report(
    redactHaw70Text(printableHaw70Field(value), Number.POSITIVE_INFINITY, secrets) ?? '', head, tail)
}

/** The name and text of any thrown value, without asking an object for its text. */
function readHaw70Thrown(error) {
  try {
    if (error instanceof Error) {
      return { name: typeof error.name === 'string' ? error.name : 'Error',
        text: typeof error.message === 'string' ? error.message : printableHaw70Field(error.message) }
    }
    const kind = typeof error
    if (error === null || (kind !== 'object' && kind !== 'function')) {
      return { name: error === null ? 'null' : kind, text: printableHaw70Field(error) }
    }
    return { name: kind, text: 'a non-Error value, whose own text is not printed' }
  } catch {
    return { name: 'unknown', text: 'an unreadable thrown value' }
  }
}

/**
 * One reported failure: its name, then its text redacted whole and bounded at
 * both ends, so the headline survives beside the tail and no cut can expose
 * part of a secret. Total.
 *
 * @param error    any thrown value.
 * @param secrets  values to scrub by identity.
 */
export function describeHaw70Failure(error, secrets = []) {
  const { name, text } = readHaw70Thrown(error)
  const scrub = haw70SecretList(secrets)
  return `${cleanHaw70Field(name, scrub, 80, 20)}: ${cleanHaw70Field(text, scrub, HAW70_REPORT_HEAD, HAW70_REPORT_TAIL)}`
}

/**
 * Wrap a diagnostic sink so a failing sink can never throw out of the code
 * that reports evidence. `build` may be the line or a function producing it, so
 * an unreadable value fails here rather than in the caller's `finally`.
 */
function safeHaw70Emitter(diagnostic) {
  return (build) => {
    try {
      const line = typeof build === 'function' ? build() : build
      diagnostic(typeof line === 'string' ? line : printableHaw70Field(line))
    } catch {
      // Evidence never decides the outcome, and never replaces a failure.
    }
  }
}

/**
 * The witness's stop cleanup, here rather than inline so a nonconnecting
 * control can drive it. THE CLOSE THAT WAS ACTUALLY OBSERVED is emitted
 * whether or not the drain was proved: a failed stop throws, and without the
 * `finally` the only close evidence would be lost with it. A child that was
 * never started is skipped. The sink is wrapped, so a failing diagnostic can
 * neither replace the stop's own failure nor turn a clean drain into one.
 *
 * @param app         the started client, or undefined if startup never got one.
 * @param diagnostic  where each evidence line goes.
 */
export function haw70StopCleanup(app, diagnostic) {
  const emit = safeHaw70Emitter(diagnostic)
  return {
    label: 'released application stop',
    run: async () => {
      if (app === undefined) return
      try {
        const drain = await app.stop()
        emit(() => `child drained: exit ${printableHaw70Field(drain?.code)}/${printableHaw70Field(drain?.signal)}`)
      } finally {
        emit(() => (app.exit === undefined ? 'child close: not observed'
          : `child close observed: exit ${printableHaw70Field(app.exit.code)}/${printableHaw70Field(app.exit.signal)}`))
      }
    },
  }
}

/**
 * THE RELEASED APPLICATION'S OWN REFUSALS, keyed by status AND the exact
 * message thrown at 8acedbf: identity-auth.guard.ts,
 * identity-token-verifier.service.ts, console-session.service.ts,
 * scheduler-token-verifier.service.ts, auth.service.ts, and the account
 * resolution in tenants.service.ts (`getAccessibleOrganizationIds`), which is
 * what a verified aal2 identity with no HawkView account reaches.
 *
 * A MATCH NAMES THE REFUSAL, NOTHING MORE. It does not prove that an earlier
 * stage passed for the right reason, that the JWKS fetch completed, or that the
 * claims were what the witness meant: a 401 for `Invalid or expired identity
 * token.` covers every `jwtVerify` failure, including a JWKS fetch that never
 * completed, which is why the child's denied attempts are collected beside it.
 * Anything unmatched stays generic.
 */
const HAW70_AUTH_REFUSALS = Object.freeze([
  [401, 'A bearer token is required.', 'missing-bearer'],
  [401, 'Invalid or expired identity token.', 'token-verification'],
  [401, 'A confirmed, non-anonymous Supabase session is required.', 'identity-claims'],
  [403, 'Multi-factor authentication verification is required.', 'assurance'],
  [401, 'A fresh console sign-in is required.', 'console-session'],
  [401, 'Your console session expired after inactivity. Sign in again.', 'console-session'],
  [403, 'This HawkView account is disabled.', 'account-disabled'],
  [403, 'Complete HawkView account setup before accessing tenants.', 'account-resolution'],
  [401, 'A scheduler bearer token is required.', 'scheduler-missing-bearer'],
  [401, 'Invalid scheduler bearer token.', 'scheduler-token'],
  [401, 'Invalid scheduler identity token.', 'scheduler-token'],
])

/**
 * One bounded, redacted line naming the refusal that answered. Only the error
 * fields a Nest exception carries are printed -- `message`, `error`, `code`,
 * `statusCode` -- and never a successful body, so no tenant data, subject or
 * token is copied into a public log. The secrets handed in (tokens, subjects,
 * session ids, the scheduler secret) are scrubbed by identity first, from the
 * WHOLE value, before anything is cut. Total: an unreadable response gives a
 * fixed line.
 *
 * @param label     a constant naming the check.
 * @param response  `{ status, body, text? }` as the witness received it.
 * @param secrets   values to scrub by identity.
 */
export function describeHaw70AuthResponse(label, response, secrets = []) {
  const scrub = haw70SecretList(secrets)
  const name = cleanHaw70Field(label, scrub, 60, 20)
  try {
    const status = Number.isInteger(response?.status) ? response.status : null
    const raw = response?.body
    const body = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : null
    const message = Array.isArray(body?.message)
      ? body.message.filter((part) => typeof part === 'string').join('; ') : body?.message
    let classification
    let known
    if (status !== null && status >= 200 && status < 300) classification = 'accepted'
    else {
      known = HAW70_AUTH_REFUSALS.find(([code, text]) => code === status && text === message)
      classification = known !== undefined ? `refusal ${known[2]} (exact message)`
        : status === 401 || status === 403 ? `unrecognized ${status}` : 'unrecognized status'
    }
    const parts = [`auth ${name}: status ${status ?? 'none'}, ${classification}`]
    if (classification === 'accepted') {
      parts.push(`body ${raw === undefined ? 'empty' : raw === null || typeof raw === 'object' ? 'object' : typeof raw}`)
    } else if (body !== null) {
      for (const field of ['message', 'error', 'code', 'statusCode']) {
        const value = field === 'message' ? message : body[field]
        // A message EQUAL to a released constant is printed as that constant:
        // the shape rules would otherwise turn "A bearer token is required."
        // into a redaction marker. Every other value is redacted.
        if (field === 'message' && known !== undefined) parts.push(`message "${known[1]}"`)
        else if (value !== null && value !== undefined) parts.push(`${field} "${cleanHaw70Field(value, scrub, 160, 80)}"`)
      }
      if (parts.length === 1) parts.push('no error fields')
    } else if (typeof response?.text === 'string' && response.text.length > 0) {
      parts.push(`non-JSON body ${response.text.length} chars "${cleanHaw70Field(response.text, scrub, 200, 100)}"`)
    } else {
      parts.push('no body')
    }
    return parts.join('; ')
  } catch {
    return `auth ${name}: evidence unavailable (an unreadable response)`
  }
}

/** Reject once `ms` passes, whatever `promise` does; the timer never outlives it. */
function withinHaw70Bound(promise, ms) {
  let timer
  const expiry = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms)
  })
  return Promise.race([promise, expiry]).finally(() => clearTimeout(timer))
}

/**
 * The child's outbound attempts, summarized for a failed witness: totals by
 * transport, then each DENIED attempt -- transport, target and the stated
 * reason -- up to `limit`. Bounded and redacted. NEVER THROWS, and never waits
 * longer than its own bound: a refusal, a timeout, a closed child, a malformed
 * or unreadable reply each give one fixed line, so collecting evidence can
 * never replace the failure it is collected for.
 *
 * @param app      a started client.
 * @param options  `timeoutMs` for the one command, `secrets`, and `limit`.
 * @returns the diagnostic lines, never empty.
 */
export async function collectHaw70OutboundSummary(app, options) {
  let scrub = []
  let bound = 5_000
  let shown = 12
  try {
    scrub = haw70SecretList(options?.secrets)
    if (Number.isInteger(options?.timeoutMs) && options.timeoutMs > 0) bound = options.timeoutMs
    if (Number.isInteger(options?.limit) && options.limit >= 0) shown = options.limit
  } catch {
    // The defaults stand.
  }
  const unavailable = (why) => [`outbound attempts: unavailable (${why})`]
  let reply
  try {
    reply = await withinHaw70Bound(Promise.resolve().then(() => app.send('outboundAttempts', {}, bound)),
      bound + 1_000)
  } catch (error) {
    const { name, text } = readHaw70Thrown(error)
    const headline = (redactHaw70Text(text, Number.POSITIVE_INFINITY, scrub) ?? '').split('\n')[0]
    return unavailable(`${cleanHaw70Field(name, scrub, 60, 20)}: ${boundHaw70Report(headline, 300, 100)}`)
  }
  try {
    const attempts = Array.isArray(reply?.attempts) ? reply.attempts : null
    const denied = Array.isArray(reply?.denied) ? reply.denied : null
    if (attempts === null || denied === null) return unavailable('malformed reply')
    const field = (entry, key) => cleanHaw70Field(
      entry !== null && typeof entry === 'object' && !Array.isArray(entry) ? entry[key] : undefined, scrub, 120, 40)
    // BOUNDED BY KIND AS WELL AS BY LENGTH: a reply naming many distinct
    // transports names only the first HAW70_TALLY_KINDS, then counts the rest.
    const tally = (list) => {
      const counts = new Map()
      for (const entry of list) counts.set(field(entry, 'transport'), (counts.get(field(entry, 'transport')) ?? 0) + 1)
      const kinds = [...counts]
      const named = kinds.slice(0, HAW70_TALLY_KINDS).map(([transport, count]) => `${transport} ${count}`)
      if (kinds.length > HAW70_TALLY_KINDS) named.push(`${kinds.length - HAW70_TALLY_KINDS} more kinds`)
      return named.join(', ') || 'none'
    }
    const lines = [`outbound attempts: ${attempts.length} recorded; allowed ${
      tally(attempts.filter((entry) => entry?.allowed === true))}; denied ${tally(denied)}`]
    for (const entry of denied.slice(0, shown)) {
      lines.push(`outbound denied: ${field(entry, 'transport')} ${field(entry, 'target')} (${field(entry, 'reason')})`)
    }
    if (denied.length > shown) lines.push(`outbound denied: ${denied.length - shown} more not shown`)
    return lines
  } catch {
    return unavailable('unreadable reply')
  }
}

/**
 * The client's own evidence as the witness reports it: liveness, the last
 * phase, every marker, the stray stdout and the stderr tail. The client has
 * already redacted it with the secrets it was given; it is redacted again here
 * with the ones handed in (the fixture's subjects and session ids). Total.
 *
 * @param app      a started client.
 * @param secrets  values to scrub by identity.
 */
export function describeHaw70ChildEvidence(app, secrets = []) {
  const scrub = haw70SecretList(secrets)
  try {
    const evidence = app.evidence()
    const p = printableHaw70Field
    const child = evidence?.child ?? {}
    const counts = evidence?.counts ?? {}
    const markers = Array.isArray(evidence?.markers) ? evidence.markers : []
    const lines = [
      `child: pid ${p(child.pid)} alive ${p(child.alive)} exit ${p(child.exitCode)}/${p(child.signalCode)}`
        + ` ${p(evidence?.sinceSpawnMs)} ms after spawn`,
      `last phase marker: ${evidence?.lastPhase === null || evidence?.lastPhase === undefined ? 'none'
        : `${p(evidence.lastPhase.phase)}/${p(evidence.lastPhase.event)}`}`
        + `; markers ${p(counts.markers)}, unparsable ${p(counts.unparsable)}`
        + `, unmatched ${p(counts.unmatched)}, stderr bytes ${p(counts.stderrBytes)}`,
      `phase markers: ${markers.map((marker) => `${p(marker?.phase ?? marker?.kind ?? '')}:${p(marker?.event)}`
        + `${marker?.elapsedMs === undefined ? '' : `=${p(marker.elapsedMs)}ms`}`).join(' ') || 'none'}`,
    ]
    for (const line of Array.isArray(evidence?.strayStdout) ? evidence.strayStdout : []) {
      lines.push(`child stdout: ${p(line)}`)
    }
    if (typeof evidence?.stderrTail === 'string' && evidence.stderrTail.length > 0) {
      for (const line of evidence.stderrTail.split('\n').slice(-12)) {
        if (line.trim().length > 0) lines.push(`child stderr: ${line}`)
      }
    }
    return lines.map((line) => boundHaw70Report(redactHaw70Text(line, Number.POSITIVE_INFINITY, scrub) ?? '', 2_000, 1_000))
  } catch {
    return ['child evidence: unavailable (an unreadable evidence record)']
  }
}

/**
 * THE WITNESS'S WHOLE `finally`, so a nonconnecting control drives the wiring
 * the witness actually runs. In order:
 *  1. the child's evidence, BEFORE anything is closed;
 *  2. on a primary failure only, the child's outbound attempts;
 *  3. the stop cleanup and then every other cleanup, each run whatever the
 *     others did, settled with the primary first.
 * Steps 1 and 2 are total and their sink is wrapped, so neither an unreadable
 * reply, an unreadable evidence record nor a failing diagnostic sink can skip
 * step 3 or replace the primary.
 *
 * @param input.app                the started client, or undefined.
 * @param input.primary            `{ error }` when the scenario failed.
 * @param input.diagnostic         the evidence sink.
 * @param input.secrets            values to scrub by identity everywhere.
 * @param input.cleanups           the cleanups after the stop, e.g. fixture end.
 * @param input.outboundTimeoutMs  the bound on the one outbound command.
 */
export async function finishHaw70Witness({ app, primary, diagnostic, secrets = [], cleanups = [],
  outboundTimeoutMs = 5_000 }) {
  const emit = safeHaw70Emitter(diagnostic)
  const scrub = haw70SecretList(secrets)
  try {
    if (app !== undefined) {
      for (const line of describeHaw70ChildEvidence(app, scrub)) emit(line)
      if (primary !== undefined) {
        for (const line of await collectHaw70OutboundSummary(app, { timeoutMs: outboundTimeoutMs, secrets: scrub })) {
          emit(line)
        }
      }
    }
  } catch {
    emit('witness evidence: unavailable (collection failed)')
  }
  return settleHaw70Witness({ primary, secrets: scrub, cleanups: [haw70StopCleanup(app, emit), ...cleanups] })
}

// ===========================================================================
// FIXTURE-OWNED CONSOLE SESSIONS. At 8acedbf the guard's `sessions.check()`
// INSERTS a console_sessions row on the first verified aal2 request, BEFORE
// tenant or account resolution, and the table deliberately has no cascade from
// users. So every identity the witness mints is given a session id the fixture
// allocated and recorded FIRST, and only those exact (session_id, subject)
// pairs are ever deleted, then proved absent.
// ===========================================================================

const HAW70_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

const isHaw70SessionKey = (entry) => entry !== null && typeof entry === 'object'
  && typeof entry.sessionId === 'string' && HAW70_UUID.test(entry.sessionId)
  && typeof entry.subject === 'string' && HAW70_UUID.test(entry.subject)

/**
 * Allocate a session id and RECORD it as owned before returning it, so no
 * identity can be minted with a session the fixture does not know about.
 * Lower-case UUIDs only, as the released service stores them.
 *
 * @param owned    the fixture's session list; appended to.
 * @param subject  the identity subject.
 * @param newId    the id source; `randomUUID` outside the controls.
 */
export function ownHaw70ConsoleSession(owned, subject, newId = randomUUID) {
  if (!Array.isArray(owned)) throw new TypeError("owned must be the fixture's session list")
  const entry = Object.freeze({ sessionId: newId(), subject })
  if (!isHaw70SessionKey(entry)) {
    throw new TypeError('a console session is owned only as a lower-case UUID session id and subject')
  }
  owned.push(entry)
  return entry
}

/**
 * Release ONLY the owned rows, then PROVE them absent. Ownership is cleared
 * only when the delete returned AND the count of the same pairs is zero;
 * otherwise every key stays owned for a later attempt, and each failure is
 * returned rather than thrown. A key that is not a UUID pair stops the release
 * before anything is sent: Prisma reads an undefined field as "no condition",
 * so `{ OR: [{ sessionId: undefined }] }` would match every row.
 *
 * @param input.owned      the fixture's session list; pruned only on proof.
 * @param input.remove     deletes exactly the given pairs.
 * @param input.remaining  counts exactly the given pairs.
 * @returns `{ proved, remaining, failures: [{ step, error }] }`.
 */
export async function releaseHaw70ConsoleSessions({ owned, remove, remaining }) {
  if (!Array.isArray(owned) || typeof remove !== 'function' || typeof remaining !== 'function') {
    throw new TypeError('a console session release needs the owned list, remove and remaining')
  }
  if (owned.length === 0) return { proved: true, remaining: 0, failures: [] }
  if (!owned.every(isHaw70SessionKey)) {
    return { proved: false, remaining: null, failures: [{ step: 'keys', error: new Error(
      'HAW70_SESSION_KEYS_INVALID: an owned console session is not a UUID pair; nothing was deleted') }] }
  }
  const keys = () => owned.map(({ sessionId, subject }) => ({ sessionId, subject }))
  const snapshot = new Set(owned.map((entry) => entry.sessionId))
  const failures = []
  let removed = false
  try {
    await remove(keys())
    removed = true
  } catch (error) {
    failures.push({ step: 'delete', error })
  }
  let left = null
  try {
    const counted = await remaining(keys())
    if (Number.isInteger(counted) && counted >= 0) left = counted
    else failures.push({ step: 'verify', error: new Error('HAW70_SESSION_COUNT_UNREADABLE: the absence check returned no count') })
  } catch (error) {
    failures.push({ step: 'verify', error })
  }
  if (left !== null && left > 0) {
    failures.push({ step: 'verify', error: new Error(
      `HAW70_SESSION_ROWS_REMAIN: ${left} owned console session row(s) remain after the release`) })
  }
  const proved = removed && left === 0
  if (proved) {
    for (let index = owned.length - 1; index >= 0; index -= 1) {
      if (snapshot.has(owned[index].sessionId)) owned.splice(index, 1)
    }
  }
  return { proved, remaining: left, failures }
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
  #stderr = ''
  #stderrCut = false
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
   * @param input.instrumentation  candidate only: 'capture' or 'none', passed as
   *                           --instrumentation when given and omitted otherwise,
   *                           so every launch that does not name it is unchanged.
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
      role = 'released',
      candidateClientDigest,
      instrumentation,
    } = input
    // THE ROLE IS CLOSED. The released role is the original witness's and is
    // passed exactly as before (no flag); the candidate role is named, and
    // carries the client digest the parent derived from the committed schema,
    // which the driver checks against what it would load before importing it.
    if (role !== 'released' && role !== 'candidate') throw new Error('role must be released or candidate')
    if (role === 'candidate' && !/^[0-9a-f]{64}$/.test(candidateClientDigest ?? '')) {
      throw new Error('the candidate role needs the derived client digest')
    }
    if (instrumentation !== undefined
      && (role !== 'candidate' || (instrumentation !== 'capture' && instrumentation !== 'none'))) {
      throw new Error('instrumentation is named only for the candidate, as capture or none')
    }
    const child = spawn(execPath,
      ['--import', 'tsx', driverPath, '--app-root', appRoot, '--receipt', receiptPath,
        ...(role === 'candidate' ? ['--role', 'candidate', '--candidate-client', candidateClientDigest] : []),
        ...(instrumentation === undefined ? [] : ['--instrumentation', instrumentation])],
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
      this.#stderr += text
      // Bounded in memory as well as in output: a child that floods stderr
      // must not be able to grow this buffer without limit. Trimmed lazily, so
      // a flood costs one slice per HAW70_REDACTABLE characters, not per chunk.
      if (this.#stderr.length > 2 * HAW70_REDACTABLE) {
        this.#stderr = this.#stderr.slice(-HAW70_REDACTABLE)
        this.#stderrCut = true
      }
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

  /**
   * THE RETAINED STDERR, NEVER STARTING MID-LINE. Once the head was dropped,
   * the first retained line may begin inside a subject, a session id or a
   * token, and a fragment cannot be scrubbed by identity or matched by shape.
   * So a cut-off first line is dropped whole; a window with no line break at
   * all yields nothing (the byte count still reports that output arrived).
   */
  #stderrText() {
    let text = this.#stderr
    let cut = this.#stderrCut
    if (text.length > HAW70_REDACTABLE) {
      text = text.slice(-HAW70_REDACTABLE)
      cut = true
    }
    if (!cut) return text
    const newline = text.indexOf('\n')
    return newline === -1 ? '' : text.slice(newline + 1)
  }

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
