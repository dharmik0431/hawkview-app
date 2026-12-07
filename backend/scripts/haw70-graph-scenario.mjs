/**
 * HAW-70 BOUNDED GRAPH SCENARIO: compile, match, serialize, account.
 *
 * Run 47011182141 failed with 22 requests the old prefix list did not
 * declare. The fix is not 22 more prefixes. It is one scenario, derived from
 * the released 8acedbf collectors, in which:
 *
 * - every route is explicit: method, exact path, an exact query or a bounded
 *   time-window shape, the collector labels it answers, and its Accept type;
 * - every response has a source-valid representation for the parser that
 *   reads it: a JSON collection, delta page or singleton, a CSV report, a
 *   $batch envelope, an error envelope, or a partial (206) response;
 * - every resource declares its outcome, complete or intentionally failed or
 *   deferred, and the representation has to agree with it;
 * - the scenario is a sequence of named phases, one per scheduled pass, and
 *   every route says exactly how many times each phase may call it;
 * - anything else is refused BY NAME and thrown, never answered by default.
 *
 * This module is pure. It imports nothing, so the driver, the witness and the
 * nonconnecting controls all run the same code. The transport at the bottom
 * takes the released error classes as arguments rather than importing them.
 */

export const HAW70_GRAPH_ORIGIN = 'https://graph.microsoft.com'
const VERSIONS = Object.freeze(['v1.0', 'beta'])

/**
 * EVERY REFUSAL HAS A NAME. Ordered from the outside in: the first that
 * applies is the one reported.
 */
export const HAW70_GRAPH_REFUSALS = Object.freeze([
  'not-graph',     // scheme, host, port, credentials or fragment
  'path',          // no declared route has this path under any version
  'version',       // a declared path, under a different API version
  'method',        // a declared path and version, another method
  'pagination',    // a continuation token no route declared
  'window',        // a declared time-window shape, outside its bounds
  'query',         // parameters that match no declared shape for the path
  'label',         // the shape matches; the collector label does not
  'accept',        // the shape and label match; the representation does not
  'batch',         // a $batch body that is absent, oversized or malformed
  'batch-member',  // a $batch member no declared member answers
  'phase',         // no phase is active, or this route is not scheduled in it
  'exhausted',     // over this route's count for the phase, or the total budget
])

export const HAW70_RESPONSE_KINDS = Object.freeze(['collection', 'singleton', 'delta', 'csv', 'batch', 'error', 'partial'])
/** Only statuses the released transport does NOT retry (it retries 429 and
 *  5xx), so replacing the transport cannot change how often a request is made. */
export const HAW70_INTENTIONAL_ERROR_STATUSES = Object.freeze([400, 403, 404])
export const HAW70_OUTCOMES = Object.freeze(['complete', 'intentional-failure', 'deferred'])
/** How an intentional failure happens. The first two are answered at Graph;
 *  a held rollback reads a valid source and has its write refused; the last
 *  two stop before any Graph request. */
export const HAW70_FAILURE_MECHANISMS = Object.freeze(['graph-error', 'graph-partial', 'held-rollback', 'credential-boundary', 'scope-boundary'])

const CONTINUATION_KEYS = new Set(['$skiptoken', '$deltatoken', '$skip'])
const JSON_TYPE = 'application/json;odata.metadata=minimal;odata.streaming=true;IEEE754Compatible=false;charset=utf-8'
const CSV_TYPE = 'application/octet-stream'
const MAX_ROUTES = 160
const MAX_PHASES = 8
const MAX_CALLS_PER_PHASE = 20
const MAX_BATCH_BODY = 64 * 1024
const MAX_BATCH_MEMBERS = 20
const NAME = /^[a-z0-9][a-z0-9.-]{0,79}$/
const FIXED_ERROR_DATE = '2026-11-01T00:00:00'

const fail = (message) => { throw new Error(`HAW70_GRAPH_SCENARIO_INVALID: ${message}`) }
const plain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && Object.getPrototypeOf(value) === Object.prototype

/**
 * THE QUERY, AS THE RELEASED CODE WROTE IT. Split on `&` and the first `=`,
 * percent-decoded strictly; `+` is NOT a space (the released builders encode
 * spaces as %20). A malformed escape throws, and the caller refuses it.
 */
export function parseHaw70Query(search) {
  if (search === '' || search === '?') return []
  const raw = search.startsWith('?') ? search.slice(1) : search
  return raw.split('&').map((pair) => {
    const at = pair.indexOf('=')
    const key = at < 0 ? pair : pair.slice(0, at)
    const value = at < 0 ? null : pair.slice(at + 1)
    return [decodeURIComponent(key), value === null ? null : decodeURIComponent(value)]
  })
}

const samePairs = (left, right) => left.length === right.length
  && left.every(([key, value], index) => right[index][0] === key && right[index][1] === value)
const keySignature = (pairs) => pairs.map(([key]) => key).join('&')
const windowShape = (query) => [['$filter', null], ['$top', query.top]]

/** A window filter, exactly: `<field> ge <iso> and <field> le <iso>`. */
function readWindow(query, pairs, now) {
  if (pairs.length !== 2 || pairs[0][0] !== '$filter' || pairs[1][0] !== '$top') return 'shape'
  if (pairs[1][1] !== query.top) return 'shape'
  const match = /^(\S+) ge (\S+) and (\S+) le (\S+)$/.exec(pairs[0][1] ?? '')
  if (!match || match[1] !== query.field || match[3] !== query.field) return 'shape'
  const canonical = (text) => {
    const at = Date.parse(text)
    return Number.isFinite(at) && new Date(at).toISOString() === text ? at : null
  }
  const startAt = canonical(match[2])
  const endAt = canonical(match[4])
  if (startAt === null || endAt === null) return 'bounds'
  if (!(startAt < endAt) || endAt - startAt > query.maxSpanMs) return 'bounds'
  if (!Number.isFinite(now) || Math.abs(endAt - now) > query.skewMs) return 'bounds'
  return 'ok'
}

function checkQuerySpec(name, query) {
  if (!plain(query)) fail(`${name}: query must be declared`)
  if (query.kind === 'exact') {
    if (!Array.isArray(query.params)) fail(`${name}: exact query needs params`)
    for (const pair of query.params) {
      if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || typeof pair[1] !== 'string') {
        fail(`${name}: every parameter is a [key, value] string pair`)
      }
    }
    if (new Set(query.params.map(([key]) => key)).size !== query.params.length) fail(`${name}: duplicate parameter`)
    return
  }
  if (query.kind === 'window') {
    if (typeof query.field !== 'string' || !/^[A-Za-z]+$/.test(query.field)) fail(`${name}: window field`)
    if (typeof query.top !== 'string' || !/^\d+$/.test(query.top)) fail(`${name}: window $top`)
    if (!Number.isInteger(query.maxSpanMs) || query.maxSpanMs <= 0 || query.maxSpanMs > 31 * 86_400_000) fail(`${name}: window span`)
    if (!Number.isInteger(query.skewMs) || query.skewMs <= 0 || query.skewMs > 3_600_000) fail(`${name}: window skew`)
    return
  }
  fail(`${name}: unknown query kind ${String(query.kind)}`)
}

function checkResponse(route, response, where = route.name) {
  if (!plain(response) || !HAW70_RESPONSE_KINDS.includes(response.kind)) fail(`${where}: unknown response kind`)
  if (response.kind !== 'csv' && route.accept === 'text/csv') fail(`${where}: an Accept: text/csv request is answered with CSV`)
  switch (response.kind) {
    case 'collection':
      if (!Array.isArray(response.value)) fail(`${where}: a collection has a value list`)
      if (response.nextLink !== undefined && typeof response.nextLink !== 'string') fail(`${where}: nextLink`)
      if (typeof response.context !== 'string') fail(`${where}: a collection names its @odata.context`)
      break
    case 'delta':
      if (!Array.isArray(response.value)) fail(`${where}: a delta page has a value list`)
      if ((typeof response.deltaLink === 'string') === (typeof response.nextLink === 'string')) {
        fail(`${where}: a delta page carries exactly one of deltaLink and nextLink`)
      }
      if (typeof response.context !== 'string') fail(`${where}: a delta page names its @odata.context`)
      break
    case 'singleton':
    case 'partial':
      if (!plain(response.body)) fail(`${where}: a ${response.kind} body is one object`)
      if ('@odata.nextLink' in response.body) fail(`${where}: a singleton never paginates`)
      break
    case 'csv':
      if (route.accept !== 'text/csv') fail(`${where}: CSV answers only an Accept: text/csv request`)
      if (!Array.isArray(response.columns) || response.columns.length === 0) fail(`${where}: CSV columns`)
      if (!Array.isArray(response.rows) || response.rows.some((row) => !Array.isArray(row)
        || row.length !== response.columns.length || row.some((cell) => typeof cell !== 'string'))) {
        fail(`${where}: every CSV row has one string cell per column`)
      }
      break
    case 'batch':
      if (route.method !== 'POST' || !/^\/(v1\.0|beta)\/\$batch$/.test(route.path)) fail(`${where}: $batch is a POST to /<version>/$batch`)
      if (!Array.isArray(response.members) || response.members.length === 0) fail(`${where}: $batch declares its members`)
      for (const member of response.members) {
        if (!plain(member) || member.method !== 'GET' || typeof member.url !== 'string' || !member.url.startsWith('/')) {
          fail(`${where}: a batch member is a GET of a relative url`)
        }
        if (!['collection', 'singleton', 'error'].includes(member.response?.kind)) fail(`${where}: a batch member answers JSON`)
        checkResponse({ ...route, accept: 'application/json' }, member.response, `${where} member ${member.url}`)
      }
      if (new Set(response.members.map((member) => `${member.method} ${member.url}`)).size !== response.members.length) {
        fail(`${where}: a batch member is declared twice`)
      }
      break
    case 'error':
      if (!HAW70_INTENTIONAL_ERROR_STATUSES.includes(response.status)) fail(`${where}: status ${response.status} is not an intentional, non-retried failure`)
      if (typeof response.code !== 'string' || typeof response.message !== 'string') fail(`${where}: a failure names its Graph code and message`)
      break
  }
  if (response.kind === 'partial' && response.status !== 206) fail(`${where}: a partial response is a 206`)
}

const failing = (response) => response.kind === 'error' || response.kind === 'partial'
  || (response.kind === 'batch' && response.members.some((member) => member.response.kind === 'error'))

/**
 * COMPILE ONCE, AND REFUSE AN INCOHERENT SCENARIO BEFORE ANY REQUEST.
 * - every route is explicit, and scheduled per phase with an exact count;
 * - NO ALIASING: two routes on one method+path must have different shapes;
 * - every nextLink a response emits is a route scheduled in the same phase,
 *   and every deltaLink a route scheduled in a later phase -- so follow-ons
 *   are traced here, not discovered in CI;
 * - every route serves a resource whose outcome is declared, and the
 *   representations agree with it: a complete resource is never answered with
 *   a failure, and a Graph failure always has one.
 */
export function compileHaw70GraphScenario(scenario) {
  if (!plain(scenario) || !Array.isArray(scenario.routes) || !plain(scenario.outcomes) || !Array.isArray(scenario.phases)) {
    fail('a scenario has phases, routes and outcomes')
  }
  const phases = scenario.phases
  if (phases.length === 0 || phases.length > MAX_PHASES || phases.some((phase) => typeof phase !== 'string' || !NAME.test(phase))
    || new Set(phases).size !== phases.length) fail('phases are distinct names')
  if (scenario.routes.length === 0 || scenario.routes.length > MAX_ROUTES) fail(`route count ${scenario.routes.length}`)
  if (!Number.isInteger(scenario.maxRequests) || scenario.maxRequests <= 0 || scenario.maxRequests > 2_000) fail('maxRequests')
  const names = new Set()
  const routes = scenario.routes.map((route) => {
    if (!plain(route) || typeof route.name !== 'string' || !NAME.test(route.name)) fail('every route has a name')
    if (names.has(route.name)) fail(`${route.name}: declared twice`)
    names.add(route.name)
    if (route.method !== 'GET' && route.method !== 'POST') fail(`${route.name}: method`)
    if (typeof route.path !== 'string' || !/^\/(v1\.0|beta)\/\S+$/.test(route.path) || route.path.includes('?') || route.path.includes('#')) {
      fail(`${route.name}: an exact /<version>/ path`)
    }
    if (!Array.isArray(route.labels) || route.labels.length === 0 || route.labels.some((label) => typeof label !== 'string' || !label)) {
      fail(`${route.name}: the collector labels it answers`)
    }
    if (route.accept !== 'application/json' && route.accept !== 'text/csv') fail(`${route.name}: accept`)
    if (typeof route.resource !== 'string' || !/^[A-Z0-9_]+$/.test(route.resource)) fail(`${route.name}: resource`)
    checkQuerySpec(route.name, route.query)
    if (!plain(route.calls) || Object.keys(route.calls).length === 0) fail(`${route.name}: scheduled in at least one phase`)
    for (const [phase, count] of Object.entries(route.calls)) {
      if (!phases.includes(phase)) fail(`${route.name}: scheduled in an undeclared phase ${phase}`)
      if (!Number.isInteger(count) || count < 1 || count > MAX_CALLS_PER_PHASE) fail(`${route.name}: ${phase} count`)
    }
    const responses = {}
    for (const phase of Object.keys(route.calls)) {
      const response = route.responses?.[phase] ?? route.response
      checkResponse(route, response, `${route.name} in ${phase}`)
      responses[phase] = response
    }
    if (route.responses !== undefined) {
      if (!plain(route.responses)) fail(`${route.name}: per-phase responses`)
      for (const phase of Object.keys(route.responses)) {
        if (!(phase in route.calls)) fail(`${route.name}: a response for ${phase}, where it is not scheduled`)
      }
    }
    return Object.freeze({ ...route, labels: Object.freeze([...route.labels]), calls: Object.freeze({ ...route.calls }), responses: Object.freeze(responses) })
  })

  for (let i = 0; i < routes.length; i += 1) {
    for (let j = i + 1; j < routes.length; j += 1) {
      const [a, b] = [routes[i], routes[j]]
      if (a.method !== b.method || a.path !== b.path) continue
      const shapeA = a.query.kind === 'exact' ? a.query.params : windowShape(a.query)
      const shapeB = b.query.kind === 'exact' ? b.query.params : windowShape(b.query)
      const overlap = a.query.kind === 'window' || b.query.kind === 'window'
        ? keySignature(shapeA) === keySignature(shapeB)
        : samePairs(shapeA, shapeB)
      if (overlap) fail(`${a.name} and ${b.name} answer the same request shape`)
    }
  }

  const checkOutcome = (resource, declared, where) => {
    if (!plain(declared) || !HAW70_OUTCOMES.includes(declared.outcome)) fail(`${where}: outcome`)
    if (declared.outcome === 'complete') return
    if (typeof declared.attribution !== 'string' || declared.attribution.length < 20) fail(`${where}: an intentional outcome is attributed`)
    // FAILED only: every released terminal RUNNING write resets the failure
    // counter, so the state oracle's rule (failures = baseline + 1) is FAILED's.
    if (declared.state !== null && !(plain(declared.state) && declared.state.status === 'FAILED'
      && typeof declared.state.lastErrorCode === 'string' && declared.state.lastErrorCode.length > 0)) {
      fail(`${where}: an intentional outcome names the exact state it leaves, or null for no row`)
    }
    if (declared.outcome === 'intentional-failure' && !HAW70_FAILURE_MECHANISMS.includes(declared.mechanism)) {
      fail(`${where}: an intentional failure names its mechanism`)
    }
    if (declared.outcome === 'deferred' && (typeof declared.dependsOn !== 'string'
      || scenario.outcomes[declared.dependsOn]?.outcome !== 'intentional-failure' || declared.state !== null)) {
      fail(`${where}: a deferral names the failed resource it waits on, and leaves no row`)
    }
  }
  for (const [resource, declared] of Object.entries(scenario.outcomes)) {
    if (!/^[A-Z0-9_]+$/.test(resource)) fail(`${resource}: resource name`)
    checkOutcome(resource, declared, resource)
    if (declared.phases !== undefined) {
      if (!plain(declared.phases)) fail(`${resource}: per-phase outcomes`)
      for (const [phase, override] of Object.entries(declared.phases)) {
        if (!phases.includes(phase)) fail(`${resource}: an outcome for undeclared phase ${phase}`)
        if (override.phases !== undefined) fail(`${resource}: per-phase outcomes do not nest`)
        checkOutcome(resource, override, `${resource} in ${phase}`)
      }
    }
  }
  const outcomeIn = (resource, phase) => scenario.outcomes[resource]?.phases?.[phase] ?? scenario.outcomes[resource]
  for (const route of routes) {
    if (!scenario.outcomes[route.resource]) fail(`${route.name}: serves ${route.resource}, whose outcome is undeclared`)
    for (const [phase, response] of Object.entries(route.responses)) {
      const declared = outcomeIn(route.resource, phase)
      if (declared.outcome === 'deferred') fail(`${route.name}: ${route.resource} is deferred and never requested`)
      if (declared.outcome === 'complete' && failing(response)) fail(`${route.name}: a complete resource is answered with a failure in ${phase}`)
      if (declared.outcome !== 'intentional-failure') continue
      if (declared.mechanism === 'held-rollback') {
        if (failing(response)) fail(`${route.name}: a held rollback reads a valid source in ${phase}; only the write is refused`)
      } else if (['graph-error', 'graph-partial'].includes(declared.mechanism)) {
        if (!failing(response)) fail(`${route.name}: an intentional Graph failure is answered with a failure in ${phase}`)
      } else {
        fail(`${route.name}: ${route.resource} fails at a ${declared.mechanism} before any Graph request`)
      }
    }
  }
  for (const resource of Object.keys(scenario.outcomes)) {
    for (const phase of phases) {
      const declared = outcomeIn(resource, phase)
      const readsGraph = declared.outcome === 'complete' || declared.mechanism === 'held-rollback'
      if (readsGraph && !routes.some((route) => route.resource === resource && phase in route.calls)) {
        fail(`${resource}: declared to read Graph in ${phase}, but no route is scheduled for it there`)
      }
      if (declared.outcome !== 'intentional-failure' || !['graph-error', 'graph-partial'].includes(declared.mechanism)) continue
      const kind = declared.mechanism === 'graph-error' ? 'error' : 'partial'
      if (!routes.some((route) => route.resource === resource && route.responses[phase]?.kind === kind)) {
        fail(`${resource}: declared to fail by ${declared.mechanism} in ${phase}, but no route answers it that way`)
      }
    }
  }

  const compiled = Object.freeze({
    phases: Object.freeze([...phases]),
    routes: Object.freeze(routes),
    outcomes: Object.freeze({ ...scenario.outcomes }),
    maxRequests: scenario.maxRequests,
  })
  for (const route of routes) {
    for (const [phase, response] of Object.entries(route.responses)) {
      const links = [['next', response.nextLink], ['delta', response.deltaLink]].filter(([, link]) => typeof link === 'string')
      for (const [kind, link] of links) {
        const located = locateHaw70GraphRoute(compiled, { url: link, method: 'GET' }, { shapeOnly: true })
        if (!located.route) fail(`${route.name}: emits ${link}, which no route declares (${located.refusal})`)
        const at = phases.indexOf(phase)
        const scheduled = Object.keys(located.route.calls).map((name) => phases.indexOf(name))
        if (kind === 'next' && !scheduled.includes(at)) fail(`${route.name}: its nextLink is not scheduled in ${phase}`)
        if (kind === 'delta' && at < phases.length - 1 && !scheduled.includes(at + 1)) {
          fail(`${route.name}: its deltaLink is not scheduled in the phase after ${phase}`)
        }
      }
    }
  }
  return compiled
}

/** The shape match alone, shared by compile-time link tracing and requests. */
function locateHaw70GraphRoute(compiled, request, { now = NaN, shapeOnly = false } = {}) {
  let url
  try { url = new URL(request.url) } catch { return { refusal: 'not-graph' } }
  if (url.origin !== HAW70_GRAPH_ORIGIN || url.username || url.password || url.hash || url.port) {
    return { refusal: 'not-graph' }
  }
  const segments = url.pathname.split('/')
  const version = segments[1]
  const rest = segments.slice(2).join('/')
  const samePath = compiled.routes.filter((route) => route.path === url.pathname)
  if (samePath.length === 0) {
    const otherVersion = VERSIONS.includes(version)
      && compiled.routes.some((route) => route.path.split('/').slice(2).join('/') === rest)
    return { refusal: otherVersion ? 'version' : 'path' }
  }
  const sameMethod = samePath.filter((route) => route.method === request.method)
  if (sameMethod.length === 0) return { refusal: 'method' }
  let pairs
  try { pairs = parseHaw70Query(url.search) } catch { return { refusal: 'query' } }
  const matched = []
  let windowBounds = false
  for (const route of sameMethod) {
    if (route.query.kind === 'exact') {
      if (samePairs(route.query.params, pairs)) matched.push(route)
      continue
    }
    const verdict = readWindow(route.query, pairs, now)
    if (verdict === 'ok' || (shapeOnly && verdict === 'bounds')) matched.push(route)
    else if (verdict === 'bounds') windowBounds = true
  }
  if (matched.length > 1) return { refusal: 'query' }
  if (matched.length === 0) {
    if (pairs.some(([key]) => CONTINUATION_KEYS.has(key))) return { refusal: 'pagination' }
    return { refusal: windowBounds ? 'window' : 'query' }
  }
  return { route: matched[0] }
}

/**
 * MATCH ONE REQUEST, exactly, in one phase. `request` is what the released
 * collector actually passed: url, method, label, Accept and body. Pure: the
 * counts are the caller's. Returns the route and its phase response, or a
 * named refusal.
 */
export function matchHaw70GraphRequest(compiled, request, { now, phase, requestIndex, callsInPhase = {} }) {
  if (!Number.isInteger(requestIndex) || requestIndex >= compiled.maxRequests) return { refusal: 'exhausted' }
  const located = locateHaw70GraphRoute(compiled, request, { now })
  if (!located.route) return located
  const route = located.route
  if (!route.labels.includes(request.label)) return { refusal: 'label', nearest: route.name }
  if (request.accept !== route.accept) return { refusal: 'accept', nearest: route.name }
  if (typeof phase !== 'string' || !(phase in route.calls)) return { refusal: 'phase', nearest: route.name }
  if ((callsInPhase[route.name] ?? 0) >= route.calls[phase]) return { refusal: 'exhausted', nearest: route.name }
  const response = route.responses[phase]
  if (response.kind !== 'batch') {
    if (request.body !== undefined && request.body !== null) return { refusal: 'batch', nearest: route.name }
    return { route, response }
  }
  if (typeof request.body !== 'string' || request.body.length > MAX_BATCH_BODY) return { refusal: 'batch', nearest: route.name }
  let body
  try { body = JSON.parse(request.body) } catch { return { refusal: 'batch', nearest: route.name } }
  if (!plain(body) || !Array.isArray(body.requests) || body.requests.length === 0
    || body.requests.length > MAX_BATCH_MEMBERS || Object.keys(body).length !== 1) return { refusal: 'batch', nearest: route.name }
  const ids = new Set()
  const members = []
  for (const member of body.requests) {
    if (!plain(member) || typeof member.id !== 'string' || ids.has(member.id)
      || typeof member.method !== 'string' || typeof member.url !== 'string') return { refusal: 'batch', nearest: route.name }
    ids.add(member.id)
    const declared = response.members.find((candidate) => candidate.method === member.method && candidate.url === member.url)
    if (!declared) return { refusal: 'batch-member', nearest: route.name, member: `${member.method} ${member.url}` }
    // Each declared member answers once: a repeat must not stand in for a
    // member that was never requested.
    if (members.some((answered) => answered.declared === declared)) {
      return { refusal: 'batch-member', nearest: route.name, member: `a repeat of ${member.method} ${member.url}` }
    }
    members.push({ id: member.id, declared })
  }
  if (members.length !== response.members.length) return { refusal: 'batch-member', nearest: route.name, member: 'a declared member was not requested' }
  return { route, response, members }
}

const csvCell = (text) => (/[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text)

function jsonBody(response, route) {
  const version = route.path.split('/')[1]
  switch (response.kind) {
    case 'collection': return {
      '@odata.context': `${HAW70_GRAPH_ORIGIN}/${version}/$metadata#${response.context}`,
      value: response.value,
      ...(response.nextLink ? { '@odata.nextLink': response.nextLink } : {}),
    }
    case 'delta': return {
      '@odata.context': `${HAW70_GRAPH_ORIGIN}/${version}/$metadata#${response.context}`,
      value: response.value,
      ...(response.nextLink ? { '@odata.nextLink': response.nextLink } : { '@odata.deltaLink': response.deltaLink }),
    }
    case 'singleton':
    case 'partial': return response.body
    case 'error': return { error: { code: response.code, message: response.message,
      innerError: { 'request-id': `haw70-${route.name}`, date: FIXED_ERROR_DATE } } }
    default: throw new Error(`HAW70_GRAPH_SERIALIZER: ${response.kind} is not a JSON body`)
  }
}

/**
 * ONE SOURCE-VALID REPRESENTATION PER KIND: a JSON collection, delta page or
 * singleton with Graph's content type; a CSV report with the UTF-8 byte-order
 * mark Microsoft's report downloads begin with (the released parser strips
 * it); a $batch envelope answering each member under the id it was sent with;
 * a Graph error envelope with a non-retried status; a 206 partial page.
 * Returns plain data, so a control can inspect it before a Response exists.
 */
export function serializeHaw70GraphResponse(match) {
  const { route, response } = match
  const headers = { 'content-type': JSON_TYPE, 'request-id': `haw70-${route.name}` }
  if (response.kind === 'csv') {
    const lines = [response.columns, ...response.rows].map((row) => row.map(csvCell).join(','))
    return { status: 200, headers: { ...headers, 'content-type': CSV_TYPE }, body: `﻿${lines.join('\r\n')}\r\n` }
  }
  if (response.kind === 'batch') {
    return { status: 200, headers, body: JSON.stringify({ responses: match.members.map(({ id, declared }) => ({
      id,
      status: declared.response.kind === 'error' ? declared.response.status : 200,
      headers: { 'content-type': 'application/json' },
      body: jsonBody(declared.response, route),
    })) }) }
  }
  const status = response.kind === 'error' || response.kind === 'partial' ? response.status : 200
  return { status, headers, body: JSON.stringify(jsonBody(response, route)) }
}

/**
 * THE LEDGER: phases in their declared order, exact per-route counts within
 * each, and every refusal kept. Entering a phase out of order is refused and
 * thrown; a request with no active phase is refused. A phase report names
 * every route that was called fewer times than scheduled, so a collector that
 * silently stopped early fails as surely as one that asked for too much.
 */
export function createHaw70GraphLedger(compiled) {
  let phaseIndex = -1
  let requestIndex = 0
  const counts = compiled.phases.map(() => ({}))
  const calls = []
  const refusals = []
  const transitions = []
  const ledger = {
    get phase() { return phaseIndex < 0 ? null : compiled.phases[phaseIndex] },
    enter(phase) {
      const expected = compiled.phases[phaseIndex + 1]
      if (phase !== expected) {
        const refused = { refusal: 'phase-transition', from: ledger.phase, to: String(phase), expected: expected ?? null }
        transitions.push(refused)
        throw new Error(`HAW70_GRAPH_PHASE_TRANSITION: ${refused.from} -> ${refused.to}; expected ${refused.expected}`)
      }
      phaseIndex += 1
      transitions.push({ from: compiled.phases[phaseIndex - 1] ?? null, to: phase })
      return phase
    },
    request(request, now) {
      const phase = ledger.phase
      const index = requestIndex
      requestIndex += 1
      const match = matchHaw70GraphRequest(compiled, request, {
        now, phase, requestIndex: index, callsInPhase: phaseIndex < 0 ? {} : counts[phaseIndex],
      })
      const entry = { index, phase, method: request.method, label: request.label, url: request.url, accept: request.accept,
        tokenMatched: request.tokenMatched === true }
      if (match.refusal) {
        const refused = { ...entry, refusal: match.refusal, ...(match.nearest ? { nearest: match.nearest } : {}),
          ...(match.member ? { member: match.member } : {}) }
        refusals.push(refused)
        calls.push(refused)
        return refused
      }
      counts[phaseIndex][match.route.name] = (counts[phaseIndex][match.route.name] ?? 0) + 1
      calls.push({ ...entry, route: match.route.name, resource: match.route.resource, kind: match.response.kind })
      return { ...entry, route: match.route.name, response: serializeHaw70GraphResponse(match) }
    },
    report(phase = ledger.phase) {
      const at = compiled.phases.indexOf(phase)
      if (at < 0) throw new Error(`HAW70_GRAPH_PHASE_UNKNOWN: ${String(phase)}`)
      const seen = counts[at]
      const scheduled = compiled.routes.filter((route) => phase in route.calls)
      return {
        phase,
        calls: { ...seen },
        missing: scheduled.filter((route) => (seen[route.name] ?? 0) < route.calls[phase])
          .map((route) => ({ route: route.name, expected: route.calls[phase], actual: seen[route.name] ?? 0 })),
        refusals: refusals.filter((refused) => refused.phase === phase),
      }
    },
    activity() {
      return {
        phase: ledger.phase,
        requests: requestIndex,
        calls: calls.map((call) => ({ ...call })),
        refusals: refusals.map((refused) => ({ ...refused })),
        transitions: transitions.map((transition) => ({ ...transition })),
        tokenMismatches: calls.filter((call) => call.tokenMatched !== true).length,
      }
    },
  }
  return ledger
}

/**
 * THE TRANSPORT, A STAND-IN FOR fetchMicrosoftWithRetry ONLY.
 *
 * The released `fetchGraphPage` (8acedbf tenant-sync.service.ts:4713-4752)
 * checks the visit lifecycle, sets Authorization and Accept unless the caller
 * did, fetches, checks the lifecycle again, returns a response that is ok or
 * whose status the caller accepts, and otherwise throws
 * MicrosoftGraphCollectionError built from readGraphOperationalError. This
 * re-states those steps with the released classes and functions passed in, so
 * a declared 403 fails exactly as production does rather than being handed to
 * the collector as data. The 4th argument -- the method, body, headers and
 * accepted statuses -- is honoured, not dropped. What fetchMicrosoftWithRetry
 * itself adds is NOT reproduced: the per-attempt timeout, the deadline check,
 * retry and backoff. Every declared failure status is one the released retry
 * predicate does not retry, so call counts are unaffected.
 */
export function createHaw70GraphTransport({ ledger, token, released, clock = () => Date.now() }) {
  const { MicrosoftGraphCollectionError, readGraphOperationalError, assertTenantVisitLifecycleActive } = released ?? {}
  if (typeof MicrosoftGraphCollectionError !== 'function' || typeof readGraphOperationalError !== 'function'
    || typeof assertTenantVisitLifecycleActive !== 'function') {
    throw new Error('HAW70_GRAPH_TRANSPORT: the released error path must be supplied')
  }
  return async function fetchGraphPage(url, accessToken, resourceLabel, options = {}) {
    assertTenantVisitLifecycleActive()
    const headers = new Headers(options.init?.headers)
    if (!headers.has('Authorization')) headers.set('Authorization', `Bearer ${accessToken}`)
    if (!headers.has('Accept')) headers.set('Accept', 'application/json')
    const body = options.init?.body
    const served = ledger.request({
      url: String(url),
      method: String(options.init?.method ?? 'GET').toUpperCase(),
      label: resourceLabel,
      accept: headers.get('Accept'),
      body: body === undefined || body === null ? undefined : typeof body === 'string' ? body : '[unreadable body]',
      tokenMatched: accessToken === token && headers.get('Authorization') === `Bearer ${token}`,
    }, clock())
    if (served.refusal) throw new Error(`HAW70_GRAPH_RESPONSE_NOT_DECLARED:${served.refusal}:${resourceLabel}:${url}`)
    const response = new Response(served.response.body, { status: served.response.status, headers: served.response.headers })
    assertTenantVisitLifecycleActive()
    if (response.ok || options.acceptedStatuses?.includes(response.status)) return response
    const requestId = response.headers.get('request-id')
    const graphError = await readGraphOperationalError(response)
    throw new MicrosoftGraphCollectionError(
      `Microsoft ${resourceLabel} synchronization returned ${response.status}${
        requestId ? ` (request ${requestId})` : ''
      }${graphError.suffix}.`,
      response.status,
      graphError.code,
      requestId,
    )
  }
}

/** The outcome a resource is declared to reach in one phase. */
export function haw70ExpectedOutcome(compiled, resource, phase) {
  const declared = compiled.outcomes[resource]
  if (!declared) throw new Error(`HAW70_GRAPH_OUTCOME_UNDECLARED: ${resource}`)
  if (!compiled.phases.includes(phase)) throw new Error(`HAW70_GRAPH_PHASE_UNKNOWN: ${String(phase)}`)
  return declared.phases?.[phase] ?? declared
}

// ---------------------------------------------------------------------------
// THE WITNESS SCENARIO: one bounded tenant, four scheduled passes.
// ---------------------------------------------------------------------------

/** One phase per scheduled pass the witness makes, in order. */
export const HAW70_WITNESS_PHASES = Object.freeze(['admission', 'held-commit', 'held-rollback', 'after-revert'])

/**
 * EVERY RESOURCE A RELEASED FULL PASS SETTLES, in the order 8acedbf runs them
 * (tenant-sync.service.ts:2393-2777, every collector heavy and sequential).
 * The witness asserts a declared outcome for each one after every pass.
 */
export const HAW70_FULL_PASS_RESOURCES = Object.freeze([
  'USERS', 'LICENSES', 'ORGANIZATION_CONFIGURATION', 'DOMAINS', 'GROUPS',
  'SHAREPOINT_SITES', 'SHAREPOINT_SETTINGS', 'SHAREPOINT_USAGE',
  'EXCHANGE_MAILBOXES', 'EXCHANGE_MAILBOX_SETTINGS', 'EXCHANGE_ACCEPTED_DOMAINS',
  'EXCHANGE_MAILBOX_USAGE', 'EXCHANGE_MAILBOX_RULES', 'DOMAIN_DNS_HEALTH',
  'AUTH_REGISTRATIONS', 'AUTH_METHOD_POLICIES', 'CONDITIONAL_ACCESS', 'AUTHENTICATION_STRENGTHS',
  'NAMED_LOCATIONS', 'SIGN_INS', 'AUDIT_LOGS', 'M365_AUDIT', 'DEVICES', 'DIRECTORY_ROLES',
  'RISKY_USERS', 'SERVICE_PRINCIPALS', 'APPLICATIONS', 'SECURE_SCORES', 'SECURITY_DEFAULTS',
])

/**
 * THE LICENCE VALUE EACH PASS WRITES. One SKU throughout, so the upsert key is
 * the same and the row count is always one: only the VALUES can say whether a
 * pass's write committed, was rolled back, or was later replaced.
 */
export const HAW70_WITNESS_LICENCE_PHASES = Object.freeze({
  admission: Object.freeze({ skuPartNumber: 'HAW70_ADMISSION', consumedUnits: 1, enabledUnits: 2 }),
  'held-commit': Object.freeze({ skuPartNumber: 'HAW70_HELD_COMMIT', consumedUnits: 2, enabledUnits: 3 }),
  'held-rollback': Object.freeze({ skuPartNumber: 'HAW70_HELD_ROLLBACK', consumedUnits: 3, enabledUnits: 4 }),
  'after-revert': Object.freeze({ skuPartNumber: 'HAW70_AFTER_REVERT', consumedUnits: 4, enabledUnits: 5 }),
})

/** The error the driver's rollback raises inside the held transaction, and
 *  the reason code the released classifier gives it (a control proves this). */
export const HAW70_ROLLBACK_ERROR = 'HAW70_RELEASED_OLD_WORK_ROLLBACK'
export const HAW70_ROLLBACK_REASON_CODE = 'HAWKVIEW_INTERNAL_FAILURE'

const ALL = Object.freeze(Object.fromEntries(HAW70_WITNESS_PHASES.map((phase) => [phase, 1])))
const DAY = 86_400_000
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const REPORT_DATE = '2026-11-01'
const FIXED_TIME = '2026-11-01T00:00:00Z'
const DOMAIN = 'haw70.example'
const SITE_ID = 'haw70.sharepoint.com,7d3a1c52-0f4e-4b8a-9c61-2e5f8a7b3d10,4c9e2b71-8a35-4f06-b2d4-6e1f9a8c0b53'
const DEVICE_ID = 'b1f04c2e-6d38-4a95-8e17-3c2a9f5b7d60'
const DEVICE_OBJECT_ID = '0e6a9d47-2b51-4c8f-a3e0-9f71c5d2b846'
const SERVICE_PRINCIPAL_ID = '5c2e8b19-7f43-4d6a-9b05-1e8d3a6f2c70'
const APPLICATION_ID = '8f17d3a2-4c6e-4b90-a5d1-7e2b9c4f6a83'
const APP_ID = '3a9c5e71-2d84-4f1b-86c3-0b7e4d9a2f15'
const POLICY_ID = '6d4b2f80-9e15-4c73-b8a6-2f0c7e9d1a54'
const LOCATION_ID = 'a2e7c4d9-3b61-4f58-9d20-8c5e1f7b6a43'
const SECURITY_DEFAULTS_ID = '00000000-0000-0000-0000-000000000000'
const STRENGTH_ID = '00000000-0000-0000-0000-000000000002'
const GRAPH = (path) => `${HAW70_GRAPH_ORIGIN}${path}`
const exact = (...params) => ({ kind: 'exact', params })
const sel = (value) => ['$select', value]

/**
 * BUILD THE ONE SCENARIO from the fixture's identities. Every route below is
 * a recipe a released 8acedbf collector issues in a full pass, with the label
 * it passes, the Accept it sends and a body its parser accepts; the follow-ons
 * (group owners and members, the SharePoint search, the OneDrive report, the
 * per-user mailbox settings and inbox rules, both enrichment $batch calls and
 * the delta checkpoint) are present because the data makes them reachable.
 *
 * Deliberately failing or absent, each with its exact state:
 * - DOMAINS answers 206, so the released baseline guard refuses a partial
 *   source (MICROSOFT_PARTIAL_RESPONSE). A successful DOMAINS would make
 *   DOMAIN_DNS_HEALTH resolve real names, which the network boundary denies.
 * - DOMAIN_DNS_HEALTH is therefore deferred and writes no row -- and because
 *   it is a daily resource with no row, every later pass is a full one.
 * - M365_AUDIT stops at the synthetic sealed credential, before any request.
 * - DIRECTORY_ROLES has no activated role scope, so it never requests.
 * - LICENSES reads a valid source every pass; in the held-rollback pass the
 *   driver refuses its write inside the held transaction.
 */
export function buildHaw70WitnessScenario({ microsoftTenantId, skuId, servicePlanId, userId, groupId }) {
  for (const [name, value] of Object.entries({ microsoftTenantId, skuId, servicePlanId, userId, groupId })) {
    if (typeof value !== 'string' || !UUID.test(value)) throw new Error(`HAW70_GRAPH_SCENARIO_INVALID: ${name} must be a lowercase UUID`)
  }
  const upn = `haw70.user@${DOMAIN}`
  const deltaLink = GRAPH('/v1.0/users/delta?$deltatoken=haw70-witness')
  const userRow = { id: userId, displayName: 'HAW70 User', userPrincipalName: upn, mail: upn,
    accountEnabled: true, userType: 'Member', assignedLicenses: [{ skuId, disabledPlans: [] }] }
  const licence = (phase) => ({ value: [{
    skuId, skuPartNumber: HAW70_WITNESS_LICENCE_PHASES[phase].skuPartNumber,
    consumedUnits: HAW70_WITNESS_LICENCE_PHASES[phase].consumedUnits, capabilityStatus: 'Enabled', appliesTo: 'User',
    prepaidUnits: { enabled: HAW70_WITNESS_LICENCE_PHASES[phase].enabledUnits, warning: 0, suspended: 0, lockedOut: 0 },
    servicePlans: [{ servicePlanId, servicePlanName: 'HAW70_PLAN', provisioningStatus: 'Success', appliesTo: 'User' }],
  }] })
  const site = { id: SITE_ID, name: 'haw70', displayName: 'HAW70 root', webUrl: 'https://haw70.sharepoint.com',
    createdDateTime: FIXED_TIME, lastModifiedDateTime: FIXED_TIME, root: {}, siteCollection: { hostname: 'haw70.sharepoint.com' } }
  const siteSelect = 'id,name,displayName,webUrl,createdDateTime,lastModifiedDateTime,root,siteCollection'
  const route = (name, resource, labels, path, query, response, extra = {}) => ({
    name, resource, labels: Array.isArray(labels) ? labels : [labels], method: 'GET', path, query,
    accept: 'application/json', calls: ALL, response, ...extra,
  })
  const collection = (context, value) => ({ kind: 'collection', context, value })
  const singleton = (body) => ({ kind: 'singleton', body })

  const routes = [
    // USERS: the full $select enumeration once, then the stored checkpoint.
    route('users-delta-initial', 'USERS', 'users', '/v1.0/users/delta',
      exact(sel('id,displayName,userPrincipalName,mail,accountEnabled,userType,assignedLicenses')),
      { kind: 'delta', context: 'users(id,displayName,userPrincipalName,mail,accountEnabled,userType,assignedLicenses)', value: [userRow], deltaLink },
      { calls: { admission: 1 } }),
    route('users-delta-checkpoint', 'USERS', 'users', '/v1.0/users/delta', exact(['$deltatoken', 'haw70-witness']),
      { kind: 'delta', context: 'users', value: [], deltaLink },
      { calls: { 'held-commit': 1, 'held-rollback': 1, 'after-revert': 1 } }),
    // LICENSES: one SKU, a different value in every pass.
    route('subscribed-skus', 'LICENSES', 'license', '/v1.0/subscribedSkus', exact(), singleton(licence('admission')), {
      responses: Object.fromEntries(HAW70_WITNESS_PHASES.map((phase) => [phase, singleton(licence(phase))])),
    }),
    // THREE ORGANIZATION PROJECTIONS, each its own exact $select.
    route('organization-configuration', 'ORGANIZATION_CONFIGURATION', 'organization configuration', '/v1.0/organization',
      exact(sel('id,displayName')), singleton({ value: [{ id: microsoftTenantId, displayName: 'HAW70 Organization' }] })),
    route('organization-domains', 'DOMAINS', 'domain', '/v1.0/organization', exact(sel('id,displayName,verifiedDomains')),
      { kind: 'partial', status: 206, body: { value: [{ id: microsoftTenantId, displayName: 'HAW70 Organization',
        verifiedDomains: [{ name: DOMAIN, type: 'Managed', capabilities: 'Email', isDefault: true, isInitial: false }] }] } }),
    route('organization-accepted-domains', 'EXCHANGE_ACCEPTED_DOMAINS', 'accepted-domain', '/v1.0/organization',
      exact(sel('id,verifiedDomains')), singleton({ value: [{ id: microsoftTenantId,
        verifiedDomains: [{ name: DOMAIN, type: 'Managed', capabilities: 'Email', isDefault: true, isInitial: false }] }] })),
    // GROUPS: one group, and its owners and members as follow-ons.
    route('groups', 'GROUPS', 'groups', '/v1.0/groups',
      exact(sel('id,displayName,description,mail,mailNickname,mailEnabled,securityEnabled,groupTypes,visibility,onPremisesSyncEnabled'), ['$top', '999']),
      collection('groups', [{ id: groupId, displayName: 'HAW70 Group', description: 'HAW70 synthetic group', mail: null,
        mailNickname: 'haw70group', mailEnabled: false, securityEnabled: true, groupTypes: [], visibility: 'Private', onPremisesSyncEnabled: null }])),
    route('group-owners', 'GROUPS', 'groups', `/v1.0/groups/${groupId}/owners`,
      exact(sel('id,displayName,userPrincipalName'), ['$top', '999']),
      collection('directoryObjects', [{ '@odata.type': '#microsoft.graph.user', id: userId, displayName: 'HAW70 User', userPrincipalName: upn }])),
    route('group-members', 'GROUPS', 'groups', `/v1.0/groups/${groupId}/members`, exact(sel('id'), ['$top', '999']),
      collection('directoryObjects', [{ '@odata.type': '#microsoft.graph.user', id: userId }])),
    // SHAREPOINT: root, then the search follow-on; settings; two CSV reports.
    route('sharepoint-root', 'SHAREPOINT_SITES', 'SharePoint root site', '/v1.0/sites/root', exact(sel(siteSelect)), singleton(site)),
    route('sharepoint-search', 'SHAREPOINT_SITES', 'SharePoint sites', '/v1.0/sites', exact(['search', '*'], sel(siteSelect)),
      collection('sites', [site])),
    route('sharepoint-settings', 'SHAREPOINT_SETTINGS', 'SharePoint settings', '/v1.0/admin/sharepoint/settings', exact(),
      singleton({ sharingCapability: 'externalUserSharingOnly', isLoopEnabled: true })),
    route('sharepoint-usage', 'SHAREPOINT_USAGE', 'SharePoint usage', "/v1.0/reports/getSharePointSiteUsageDetail(period='D180')", exact(), {
      kind: 'csv',
      columns: ['Report Refresh Date', 'Site Id', 'Site URL', 'Last Activity Date', 'Storage Used (Byte)', 'Storage Allocated (Byte)', 'Report Period'],
      rows: [[REPORT_DATE, '7d3a1c52-0f4e-4b8a-9c61-2e5f8a7b3d10', 'https://haw70.sharepoint.com', '2026-10-30', '1024', '2048', '180']],
    }, { accept: 'text/csv' }),
    route('onedrive-usage', 'SHAREPOINT_USAGE', 'OneDrive usage', "/v1.0/reports/getOneDriveUsageAccountDetail(period='D30')", exact(), {
      kind: 'csv',
      columns: ['Report Refresh Date', 'Owner Principal Name', 'Site URL', 'Last Activity Date', 'Storage Used (Byte)', 'Storage Allocated (Byte)', 'Report Period'],
      rows: [[REPORT_DATE, upn, 'https://haw70-my.sharepoint.com/personal/haw70_user_haw70_example', '', '512', '1024', '30']],
    }, { accept: 'text/csv' }),
    // EXCHANGE: the directory, the per-user follow-ons, domains and usage.
    route('mailbox-directory', 'EXCHANGE_MAILBOXES', 'mailbox directory', '/v1.0/users',
      exact(sel('id,displayName,userPrincipalName,mail,proxyAddresses,accountEnabled,assignedLicenses'), ['$top', '999']),
      collection('users', [{ id: userId, displayName: 'HAW70 User', userPrincipalName: upn, mail: upn,
        proxyAddresses: [`SMTP:${upn}`], accountEnabled: true, assignedLicenses: [{ skuId, disabledPlans: [] }] }])),
    route('mailbox-settings', 'EXCHANGE_MAILBOX_SETTINGS', 'mailbox settings', `/v1.0/users/${userId}/mailboxSettings`,
      exact(sel('userPurpose,timeZone')), singleton({ userPurpose: 'user', timeZone: 'UTC' })),
    route('mailbox-usage', 'EXCHANGE_MAILBOX_USAGE', 'mailbox usage', "/v1.0/reports/getMailboxUsageDetail(period='D30')", exact(), {
      kind: 'csv',
      columns: ['Report Refresh Date', 'User Principal Name', 'Storage Used (Byte)', 'Item Count', 'Report Period'],
      rows: [[REPORT_DATE, upn, '4096', '12', '30']],
    }, { accept: 'text/csv' }),
    route('inbox-rules', 'EXCHANGE_MAILBOX_RULES', 'inbox rules', `/v1.0/users/${userId}/mailFolders/inbox/messageRules`,
      exact(['$top', '100']), collection('messageRules', [])),
    // AUTHENTICATION: one registration, so both enrichment batches run.
    route('auth-registrations', 'AUTH_REGISTRATIONS', 'auth_registrations', '/v1.0/reports/authenticationMethods/userRegistrationDetails', exact(),
      collection('userRegistrationDetails', [{ id: userId, userPrincipalName: upn, userDisplayName: 'HAW70 User', userType: 'member',
        isAdmin: false, isMfaRegistered: true, isMfaCapable: true, isSsprRegistered: false, isSsprEnabled: false, isSsprCapable: false,
        isPasswordlessCapable: false, methodsRegistered: ['microsoftAuthenticatorPush'], defaultMfaMethod: 'microsoftAuthenticatorPush',
        lastUpdatedDateTime: FIXED_TIME, haw70Unprojected: 'must-not-persist' }])),
    { name: 'mfa-state-batch', resource: 'AUTH_REGISTRATIONS', labels: ['per-user MFA-state'], method: 'POST', path: '/beta/$batch',
      query: exact(), accept: 'application/json', calls: ALL, response: { kind: 'batch', members: [
        { method: 'GET', url: `/users/${userId}/authentication/requirements`, response: singleton({ perUserMfaState: 'enforced' }) },
      ] } },
    { name: 'ca-membership-batch', resource: 'AUTH_REGISTRATIONS', labels: ['transitive Conditional Access group membership'], method: 'POST',
      path: '/v1.0/$batch', query: exact(), accept: 'application/json', calls: ALL, response: { kind: 'batch', members: [
        { method: 'GET', url: `/users/${userId}/transitiveMemberOf/microsoft.graph.group?$select=id&$top=999`,
          response: collection('groups(id)', [{ id: groupId }]) },
      ] } },
    route('auth-method-policy', 'AUTH_METHOD_POLICIES', 'authentication-method policy', '/v1.0/policies/authenticationMethodsPolicy', exact(),
      singleton({ id: 'authenticationMethodsPolicy', authenticationMethodConfigurations: [{ id: 'MicrosoftAuthenticator', state: 'enabled',
        includeTargets: [{ id: 'all_users', targetType: 'group', isRegistrationRequired: false, authenticationMode: 'any' }], excludeTargets: [] }] })),
    route('conditional-access', 'CONDITIONAL_ACCESS', 'conditional_access', '/v1.0/identity/conditionalAccess/policies', exact(),
      collection('identity/conditionalAccess/policies', [{ id: POLICY_ID, displayName: 'HAW70 require MFA', state: 'enabled',
        createdDateTime: FIXED_TIME, modifiedDateTime: FIXED_TIME,
        conditions: { users: { includeGroups: [groupId] }, applications: { includeApplications: ['All'] }, clientAppTypes: ['all'] },
        grantControls: { operator: 'OR', builtInControls: ['mfa'] }, sessionControls: null }])),
    route('authentication-strengths', 'AUTHENTICATION_STRENGTHS', 'authentication_strengths', '/v1.0/policies/authenticationStrengthPolicies', exact(),
      collection('policies/authenticationStrengthPolicies', [{ id: STRENGTH_ID, displayName: 'Multifactor authentication',
        description: 'HAW70 synthetic', policyType: 'builtIn', requirementsSatisfied: 'mfa',
        allowedCombinations: ['password,microsoftAuthenticatorPush'], createdDateTime: FIXED_TIME, modifiedDateTime: FIXED_TIME }])),
    route('named-locations', 'NAMED_LOCATIONS', 'named_locations', '/v1.0/identity/conditionalAccess/namedLocations', exact(),
      collection('identity/conditionalAccess/namedLocations', [{ '@odata.type': '#microsoft.graph.ipNamedLocation', id: LOCATION_ID,
        displayName: 'HAW70 office', isTrusted: true, createdDateTime: FIXED_TIME, modifiedDateTime: FIXED_TIME,
        ipRanges: [{ '@odata.type': '#microsoft.graph.iPv4CidrRange', cidrAddress: '192.0.2.0/24' }] }])),
    // LOGS: the time window is a bounded SHAPE, recomputed every pass.
    route('sign-ins', 'SIGN_INS', 'sign-in logs', '/v1.0/auditLogs/signIns',
      { kind: 'window', field: 'createdDateTime', top: '1000', maxSpanMs: 31 * DAY, skewMs: 10 * 60_000 }, collection('auditLogs/signIns', [])),
    route('directory-audits', 'AUDIT_LOGS', 'directory audit logs', '/v1.0/auditLogs/directoryAudits',
      { kind: 'window', field: 'activityDateTime', top: '1000', maxSpanMs: 31 * DAY, skewMs: 10 * 60_000 }, collection('auditLogs/directoryAudits', [])),
    // ENTRA INVENTORIES, each with one row carrying a field the closed
    // projection must drop.
    route('devices', 'DEVICES', 'devices', '/v1.0/devices',
      exact(sel('id,deviceId,displayName,operatingSystem,operatingSystemVersion,trustType,isCompliant,isManaged,accountEnabled,approximateLastSignInDateTime'),
        ['$expand', 'registeredOwners($select=id)']),
      collection('devices', [{ id: DEVICE_OBJECT_ID, deviceId: DEVICE_ID, displayName: 'HAW70-DEVICE-1', operatingSystem: 'Windows',
        operatingSystemVersion: '10.0.22631', trustType: 'AzureAd', isCompliant: true, isManaged: true, accountEnabled: true,
        approximateLastSignInDateTime: FIXED_TIME, registeredOwners: [{ id: userId }], haw70Unlisted: 'must-not-persist' }])),
    route('risky-users', 'RISKY_USERS', 'risky_users', '/v1.0/identityProtection/riskyUsers',
      exact(sel('id,userPrincipalName,riskLevel,riskState,riskDetail,riskLastUpdatedDateTime')), collection('identityProtection/riskyUsers', [])),
    route('service-principals', 'SERVICE_PRINCIPALS', 'service_principals', '/v1.0/servicePrincipals',
      exact(sel('id,appId,displayName,description,servicePrincipalType,accountEnabled,appRoleAssignmentRequired,createdDateTime,homepage,loginUrl,publisherName,verifiedPublisher,tags,preferredSingleSignOnMode,notificationEmailAddresses,appRoles,oauth2PermissionScopes'),
        ['$expand', 'appRoleAssignedTo($select=id,principalId,principalType,principalDisplayName,appRoleId)']),
      collection('servicePrincipals', [{ id: SERVICE_PRINCIPAL_ID, appId: APP_ID, displayName: 'HAW70 Service Principal',
        servicePrincipalType: 'Application', accountEnabled: true, appRoleAssignmentRequired: false, tags: [],
        appRoles: [], oauth2PermissionScopes: [], appRoleAssignedTo: [] }])),
    route('applications', 'APPLICATIONS', 'applications', '/v1.0/applications',
      exact(sel('id,appId,displayName,description,createdDateTime,signInAudience,publisherDomain,identifierUris,web,passwordCredentials,keyCredentials,requiredResourceAccess'),
        ['$expand', 'owners($select=id,displayName,userPrincipalName)']),
      collection('applications', [{ id: APPLICATION_ID, appId: APP_ID, displayName: 'HAW70 Application', signInAudience: 'AzureADMyOrg',
        createdDateTime: FIXED_TIME, identifierUris: [], passwordCredentials: [], keyCredentials: [], requiredResourceAccess: [], owners: [] }])),
    route('secure-scores', 'SECURE_SCORES', 'secure scores', '/v1.0/security/secureScores', exact(['$top', '1']),
      collection('security/secureScores', [{ id: 'haw70-score-1', createdDateTime: FIXED_TIME, currentScore: 42, maxScore: 100,
        controlScores: [{ controlName: 'must-not-persist' }] }])),
    route('security-defaults', 'SECURITY_DEFAULTS', 'security defaults', '/v1.0/policies/identitySecurityDefaultsEnforcementPolicy', exact(),
      singleton({ id: SECURITY_DEFAULTS_ID, displayName: 'Security Defaults', description: 'HAW70 synthetic', isEnabled: false })),
  ]

  const complete = { outcome: 'complete' }
  const outcomes = Object.fromEntries(HAW70_FULL_PASS_RESOURCES.map((resource) => [resource, complete]))
  outcomes.LICENSES = { outcome: 'complete', phases: { 'held-rollback': {
    outcome: 'intentional-failure', mechanism: 'held-rollback',
    attribution: 'the driver rejects the held LICENSES transaction after its upsert, so the write must not survive',
    state: { status: 'FAILED', lastErrorCode: HAW70_ROLLBACK_REASON_CODE },
  } } }
  outcomes.DOMAINS = { outcome: 'intentional-failure', mechanism: 'graph-partial',
    attribution: 'a 206 organization page is refused by the released baseline guard; a success would resolve real DNS names',
    state: { status: 'FAILED', lastErrorCode: 'MICROSOFT_PARTIAL_RESPONSE' } }
  outcomes.DOMAIN_DNS_HEALTH = { outcome: 'deferred', dependsOn: 'DOMAINS',
    attribution: 'released collection defers DNS health while DOMAINS is rejected, and writes no state row', state: null }
  outcomes.M365_AUDIT = { outcome: 'intentional-failure', mechanism: 'credential-boundary',
    attribution: 'the synthetic sealed managed credential cannot be opened, so ingestion stops before any request',
    state: { status: 'FAILED', lastErrorCode: 'm365-audit-sync-failed' } }
  outcomes.DIRECTORY_ROLES = { outcome: 'intentional-failure', mechanism: 'scope-boundary',
    attribution: 'no directory-role scope is activated for this tenant, so the receipt collector claims no attempt', state: null }

  const scenario = { phases: [...HAW70_WITNESS_PHASES], routes, outcomes, maxRequests: 200 }
  return {
    scenario,
    expected: {
      licences: HAW70_WITNESS_LICENCE_PHASES,
      deltaLink,
      upn,
      domain: DOMAIN,
      mailboxUsage: [{ 'User Principal Name': upn, 'Storage Used (Byte)': '4096', 'Item Count': '12' }],
      perUserMfaState: 'enforced',
      transitiveGroupIds: [groupId],
      secureScore: { id: 'haw70-score-1', createdDateTime: FIXED_TIME, currentScore: 42, maxScore: 100 },
    },
  }
}

/**
 * THE LICENCE READBACK, compared value by value. `rows` are tenant_licenses
 * rows for the fixture scope (snake_case, as the observer reads them). One
 * row, for the one SKU, carrying exactly the phase's declared values -- a
 * count cannot say which pass's write survived; these can.
 */
export function haw70LicenceReadbackMismatches(rows, { skuId, phase }) {
  const expected = HAW70_WITNESS_LICENCE_PHASES[phase]
  if (!expected) return [`no licence values are declared for phase ${String(phase)}`]
  if (!Array.isArray(rows) || rows.length !== 1) return [`expected exactly one licence row, found ${Array.isArray(rows) ? rows.length : 'none'}`]
  const [row] = rows
  const mismatches = []
  if (String(row.microsoft_sku_id).toLowerCase() !== skuId) mismatches.push('microsoft_sku_id is not the declared SKU')
  if (row.sku_part_number !== expected.skuPartNumber) mismatches.push(`sku_part_number ${row.sku_part_number} is not ${expected.skuPartNumber}`)
  if (Number(row.consumed_units) !== expected.consumedUnits) mismatches.push(`consumed_units ${row.consumed_units} is not ${expected.consumedUnits}`)
  if (Number(row.enabled_units) !== expected.enabledUnits) mismatches.push(`enabled_units ${row.enabled_units} is not ${expected.enabledUnits}`)
  return mismatches
}

/** Canonical JSON, keys sorted at every depth: jsonb does not keep key order. */
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
  }
  return value === undefined ? 'undefined' : JSON.stringify(value)
}

/**
 * THE LICENCE SNAPSHOT READBACK. The LICENSES baseline in
 * tenant_entra_snapshots is written by the same transaction as the licence
 * rows, so it must move -- or not move -- with them: one row, for the one SKU,
 * carrying the phase's declared values.
 */
export function haw70LicenceSnapshotMismatches(payload, { skuId, phase }) {
  const expected = HAW70_WITNESS_LICENCE_PHASES[phase]
  if (!expected) return [`no licence values are declared for phase ${String(phase)}`]
  if (!Array.isArray(payload) || payload.length !== 1) {
    return [`expected a one-row LICENSES snapshot, found ${Array.isArray(payload) ? payload.length : 'none'}`]
  }
  const [row] = payload
  const mismatches = []
  if (String(row?.skuId).toLowerCase() !== skuId) mismatches.push('snapshot skuId is not the declared SKU')
  if (row?.skuPartNumber !== expected.skuPartNumber) mismatches.push(`snapshot skuPartNumber ${row?.skuPartNumber} is not ${expected.skuPartNumber}`)
  if (row?.consumedUnits !== expected.consumedUnits) mismatches.push(`snapshot consumedUnits ${row?.consumedUnits} is not ${expected.consumedUnits}`)
  if (row?.prepaidUnits?.enabled !== expected.enabledUnits) mismatches.push(`snapshot enabled units ${row?.prepaidUnits?.enabled} is not ${expected.enabledUnits}`)
  return mismatches
}

/**
 * THE ADMISSION PASS'S INTENDED WORK, read from what the released collectors
 * persisted, keyed by resource (each value a snapshot payload, or undefined
 * when none exists). These are the follow-ons a prefix list never reached: the
 * MFA-state and CA-membership $batch replies, the mailbox-usage CSV, the
 * secure score, and the closed DEVICES projection; and a refused DOMAINS must
 * leave no baseline.
 */
export function haw70AdmissionWorkMismatches(snapshots, expected) {
  const mismatches = []
  const registrations = snapshots.AUTH_REGISTRATIONS
  const registration = Array.isArray(registrations) && registrations.length === 1 ? registrations[0] : null
  if (!registration) {
    mismatches.push(`AUTH_REGISTRATIONS must persist exactly one row, found ${Array.isArray(registrations) ? registrations.length : 'none'}`)
  } else {
    if (registration.perUserMfaState !== expected.perUserMfaState) {
      mismatches.push(`per-user MFA state ${registration.perUserMfaState} is not ${expected.perUserMfaState}`)
    }
    const context = registration.conditionalAccessContext
    if (context?.membershipComplete !== true) mismatches.push('the CA-membership $batch did not complete')
    if (canonicalJson(context?.transitiveGroupIds) !== canonicalJson(expected.transitiveGroupIds)) {
      mismatches.push('transitive group ids differ from the declared membership')
    }
    if ('haw70Unprojected' in registration) mismatches.push('an undeclared registration field survived the projection')
  }
  if (canonicalJson(snapshots.EXCHANGE_MAILBOX_USAGE) !== canonicalJson(expected.mailboxUsage)) {
    mismatches.push('mailbox usage rows differ from the declared CSV')
  }
  if (canonicalJson(snapshots.SECURE_SCORES) !== canonicalJson([expected.secureScore])) {
    mismatches.push('secure score rows differ from the declared score')
  }
  const devices = snapshots.DEVICES
  if (!Array.isArray(devices) || devices.length !== 1) {
    mismatches.push(`DEVICES must persist exactly one row, found ${Array.isArray(devices) ? devices.length : 'none'}`)
  } else if ('haw70Unlisted' in devices[0]) {
    mismatches.push('an unselected device field survived the projection')
  }
  if (snapshots.DOMAINS !== undefined) mismatches.push('a refused DOMAINS persisted a snapshot')
  return mismatches
}

/**
 * THE DECLARED RESOURCE OUTCOMES, against sync_states -- the one oracle the
 * witness applies after every pass and the offline controls apply to the
 * released writes. `states` and `baseline` map a resource to its row as the
 * observer reads it (status, last_error_code, consecutive_failures,
 * last_attempt_at, last_successful_at; timestamps as Dates). `baseline` is
 * the read taken in this phase before the pass, so "this pass" is an advance
 * over it, not a clock:
 *   complete         SUCCEEDED, no error, no failures, and a success newer than the baseline's
 *   state null       no row at all (a deferral, or a boundary that claims no attempt)
 *   declared state   FAILED with exactly that code, attempted in this pass, failures = baseline + 1
 * And no resource outside the declared full pass may write state. `resources`
 * narrows only the per-resource check, for a caller that cannot exercise some
 * of them; the undeclared-writer check always covers every row.
 */
export function haw70StateMismatches(compiled, phase, states, baseline, resources = HAW70_FULL_PASS_RESOURCES) {
  const time = (value) => (value instanceof Date && Number.isFinite(value.getTime()) ? value.getTime() : null)
  const later = (after, before) => time(after) !== null && (time(before) === null || time(after) > time(before))
  const mismatches = []
  for (const resource of states.keys()) {
    if (!HAW70_FULL_PASS_RESOURCES.includes(resource)) mismatches.push(`${resource}: an undeclared resource wrote state`)
  }
  for (const resource of resources) {
    const outcome = haw70ExpectedOutcome(compiled, resource, phase)
    const row = states.get(resource)
    const before = baseline.get(resource)
    if (outcome.outcome === 'complete') {
      if (!row) { mismatches.push(`${resource}: no state row`); continue }
      if (row.status !== 'SUCCEEDED' || row.last_error_code !== null || row.consecutive_failures !== 0) {
        mismatches.push(`${resource}: expected SUCCEEDED, found ${row.status} ${row.last_error_code} x${row.consecutive_failures}`)
      }
      if (!later(row.last_successful_at, before?.last_successful_at)) mismatches.push(`${resource}: did not succeed in this pass`)
      continue
    }
    const declared = outcome.state
    if (declared === undefined) { mismatches.push(`${resource}: the outcome names no state`); continue }
    if (declared === null) {
      if (row) mismatches.push(`${resource}: declared to write no state, found ${row.status}`)
      continue
    }
    if (!row) { mismatches.push(`${resource}: no state row`); continue }
    if (row.status !== declared.status || row.last_error_code !== declared.lastErrorCode) {
      mismatches.push(`${resource}: expected ${declared.status} ${declared.lastErrorCode}, found ${row.status} ${row.last_error_code}`)
    }
    if (!later(row.last_attempt_at, before?.last_attempt_at)) mismatches.push(`${resource}: not attempted in this pass`)
    const failures = (before?.consecutive_failures ?? 0) + 1
    if (row.consecutive_failures !== failures) {
      mismatches.push(`${resource}: consecutive failures ${row.consecutive_failures}, expected ${failures}`)
    }
  }
  return mismatches
}
