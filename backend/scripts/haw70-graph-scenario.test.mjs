/**
 * NONCONNECTING CONTROLS FOR THE HAW-70 GRAPH SCENARIO.
 *
 * No socket, no DNS, no database. Three kinds of control:
 *
 * 1. The engine alone: compile refusals, one named refusal per way a request
 *    can miss, phase order and per-phase consumption, and the serializer.
 * 2. The RELEASED collectors, read as Git objects from 8acedbf and imported
 *    from a private copy, run against the scenario through the same transport
 *    the driver installs, with persistence stubbed in memory. Every request
 *    they make must be declared, every declared route must be requested
 *    exactly as scheduled, and every resource the dry run exercises must
 *    reach its declared state through the witness's own state oracle -- so the
 *    scenario is checked against the real call graph and parsers, not against
 *    a hand-written URL list. The four resources whose sync_states outcome
 *    the dry run does not exercise are named (NOT_EXERCISED_OFFLINE); the
 *    witness alone asserts those outcomes, in CI.
 * 3. Mutations: the original two-prefix declaration reproduces the 22
 *    refusals run 47011182141 recorded, and each deliberate defect -- a
 *    dropped follow-on, a wrong CSV header, a wrong organization, a mutated
 *    licence value -- is caught by the check the witness relies on.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, normalize, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test, { after } from 'node:test'
import { register } from 'tsx/esm/api'
import {
  HAW70_GRAPH_REFUSALS, HAW70_INTENTIONAL_ERROR_STATUSES, HAW70_ROLLBACK_ERROR, HAW70_ROLLBACK_REASON_CODE,
  HAW70_FULL_PASS_RESOURCES, HAW70_WITNESS_PHASES, HAW70_WITNESS_LICENCE_PHASES,
  buildHaw70WitnessScenario, compileHaw70GraphScenario, createHaw70GraphLedger, createHaw70GraphTransport,
  haw70AdmissionWorkMismatches, haw70LicenceReadbackMismatches,
  haw70LicenceSnapshotMismatches, haw70StateMismatches, matchHaw70GraphRequest, parseHaw70Query,
  serializeHaw70GraphResponse,
} from './haw70-graph-scenario.mjs'

const backendRoot = join(import.meta.dirname, '..')
const TOKEN = 'synthetic-witness-access-token'
const IDS = Object.freeze({
  microsoftTenantId: '9b3e6f1a-4c2d-4e8b-a7f5-1d0c3b9e2a64',
  skuId: 'c6f1d2a8-3b4e-4f9a-8d07-5e2b1c9a7f30',
  servicePlanId: 'e2a7b9c4-1f6d-4a3e-9b58-0c7d4f2e6a19',
  userId: '4f8c2e1b-9a3d-4b7e-a6f0-2d5c8e1b9a47',
  groupId: '7a1e5c9d-2b4f-4e8a-b3c6-9f0d2a7e5b18',
})
const TENANT = Object.freeze({ id: '1c9e4a7b-5d2f-4b8e-a0c3-6f9d1e4b7a25', organizationId: '3e7b1d5a-9c4f-4a2e-b8d6-0f3c7a1e9b52',
  microsoftTenantId: IDS.microsoftTenantId, displayName: 'HAW70 dry run', status: 'ACTIVE' })

/**
 * THE DRY RUN EXECUTES RELEASED BYTES, READ FROM GIT -- NOT THIS CHECKOUT.
 * tenant-sync.service.ts and every source module it imports, transitively
 * (135 files), are read as Git objects from the released commit, each checked
 * against its own blob id, and written to a private temporary tree from which
 * the collectors are imported. So a later change to any of these files in the
 * working tree neither breaks this suite nor changes what it executes. The
 * digest is over the sorted `path blob` lines.
 *
 * Not from 8acedbf, and named: `node_modules` (the installed dependencies) and
 * `src/generated` (the Prisma client, generated rather than committed) are
 * linked from this checkout.
 *
 * A checkout without the released commit (a shallow clone) cannot run these
 * controls. Outside GitHub Actions they are skipped with that reason; in
 * Actions the backend job checks out full history, so there they fail instead.
 * If Git cannot inspect the checkout at all, they fail everywhere.
 */
const HAW70_RELEASED_COMMIT = '8acedbf42fffa9e9933d454280a7567589c33507'
const RELEASED_CLOSURE = Object.freeze({ files: 135, digest: 'cca228a2c62f31bfdd651420de13b5b7c78c275e555bda58b5be9deaa0003dfc' })
const RELEASED_ENTRY_POINTS = Object.freeze(['src/tenants/tenant-sync.service.ts', 'src/microsoft/microsoft-request.ts',
  'src/tenants/tenant-visit-lifecycle.ts'])
const RELEASED_SUPPORT = Object.freeze(['package.json', 'tsconfig.json'])
const GIT_ENVIRONMENT = Object.freeze({ PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1',
  GIT_NO_LAZY_FETCH: '1' })
const IMPORT_SPECIFIER = /(?:from|import)\s*\(?\s*["'](\.[^"']+)["']/g

function git(args, input) {
  const result = spawnSync('/usr/bin/git', ['--no-pager', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null',
    '-C', backendRoot, ...args], { env: GIT_ENVIRONMENT, shell: false, input, timeout: 60_000, maxBuffer: 64 * 1024 * 1024 })
  // Neither Git's stderr nor any source bytes go into a diagnostic.
  if (result.error || result.signal) throw new Error(`HAW70 released source: git ${args[0]} could not run`)
  return result
}
const gitBlob = (bytes) => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')

/**
 * WHETHER THE RELEASED COMMIT IS HERE: present, absent, or unknown. Absent
 * needs a positive signal -- Git ran, inspected this repository, and named
 * the object as not valid. Anything else (Git could not run, could not read
 * the repository, or failed in another way) is unknown: a failed inspection
 * is not evidence of absence.
 */
function releasedCommitPresence() {
  try {
    if (git(['rev-parse', '--git-dir']).status !== 0) return { state: 'unknown', reason: 'git could not inspect this checkout' }
    const probe = git(['cat-file', '-e', `${HAW70_RELEASED_COMMIT}^{commit}`])
    if (probe.status === 0) return { state: 'present', reason: null }
    if (probe.status === 128 && /^fatal: Not a valid object name /m.test(probe.stderr.toString('utf8'))) {
      return { state: 'absent', reason: `the released commit ${HAW70_RELEASED_COMMIT} is not in this repository (a shallow or partial clone)` }
    }
    return { state: 'unknown', reason: 'git could not inspect the released commit' }
  } catch {
    return { state: 'unknown', reason: 'git could not be run' }
  }
}
const RELEASED = releasedCommitPresence()
const RELEASED_ABSENT = RELEASED.reason
/** A control that needs the released bytes. Skipped, by name, only when the
 *  commit is positively absent and the run is not the required CI job; an
 *  unknown inspection fails it everywhere. */
const releasedTest = (name, fn) => test(name,
  { skip: RELEASED.state === 'absent' && process.env.GITHUB_ACTIONS !== 'true' ? RELEASED.reason : false }, fn)

/** The released backend tree: path relative to backend/ -> { mode, type, oid }. */
function releasedListing() {
  const listed = git(['ls-tree', '-r', '-z', '--full-tree', HAW70_RELEASED_COMMIT, '--', 'backend'])
  if (listed.status !== 0) throw new Error('HAW70 released source: the released tree could not be listed')
  const entries = new Map()
  for (const record of listed.stdout.toString('utf8').split('\0')) {
    if (record === '') continue
    const match = /^(\d{6}) (blob|tree|commit) ([0-9a-f]{40})\tbackend\/(.+)$/.exec(record)
    if (!match) throw new Error('HAW70 released source: a malformed tree entry')
    entries.set(match[4], { mode: match[1], type: match[2], oid: match[3] })
  }
  return entries
}

/** Blob bytes by id, in one batch read, each checked against its own id. */
function readBlobs(oids) {
  const wanted = [...new Set(oids)]
  const read = git(['cat-file', '--batch'], `${wanted.join('\n')}\n`)
  if (read.status !== 0) throw new Error('HAW70 released source: the released blobs could not be read')
  const out = read.stdout
  const blobs = new Map()
  let at = 0
  for (const oid of wanted) {
    const newline = out.indexOf(0x0a, at)
    const header = newline < 0 ? null : /^([0-9a-f]{40}) blob (\d+)$/.exec(out.subarray(at, newline).toString('latin1'))
    if (!header || header[1] !== oid) throw new Error(`HAW70 released source: no blob ${oid}`)
    const start = newline + 1
    const size = Number(header[2])
    const bytes = out.subarray(start, start + size)
    if (bytes.length !== size || out[start + size] !== 0x0a || gitBlob(bytes) !== oid) {
      throw new Error(`HAW70 released source: blob ${oid} does not hash to its id`)
    }
    blobs.set(oid, Buffer.from(bytes))
    at = start + size + 1
  }
  if (at !== out.length) throw new Error('HAW70 released source: unexpected trailing output')
  return blobs
}

/** tenant-sync.service.ts and every relative import, transitively, each
 *  resolved against the RELEASED tree rather than this checkout. */
function releasedClosure(entries) {
  const file = (path) => {
    const entry = entries.get(path)
    if (!entry || entry.type !== 'blob' || entry.mode !== '100644') {
      throw new Error(`HAW70 released source: ${path} is not a regular released file`)
    }
    return entry
  }
  const closure = new Map()
  let frontier = [RELEASED_ENTRY_POINTS[0]]
  while (frontier.length > 0) {
    const fresh = [...new Set(frontier)].filter((path) => !closure.has(path))
    frontier = []
    const blobs = fresh.length > 0 ? readBlobs(fresh.map((path) => file(path).oid)) : new Map()
    for (const path of fresh) {
      const { oid } = file(path)
      const bytes = blobs.get(oid)
      closure.set(path, { oid, bytes })
      for (const match of bytes.toString('utf8').matchAll(IMPORT_SPECIFIER)) {
        let target = normalize(join(dirname(path), match[1])).replace(/\.js$/, '.ts')
        if (!entries.has(target)) {
          if (entries.has(`${target}.ts`)) target = `${target}.ts`
          else if (entries.has(join(target, 'index.ts'))) target = join(target, 'index.ts')
          else continue
        }
        if (target.includes('/generated/')) continue
        frontier.push(target)
      }
    }
  }
  return { closure, file }
}

let releasedSource = null
let releasedApi = null
/** The released closure, materialized once into a private temporary tree. */
function materializeReleasedSource() {
  if (releasedSource) return releasedSource
  if (RELEASED_ABSENT) throw new Error(`HAW70 released source: ${RELEASED_ABSENT}`)
  const entries = releasedListing()
  const { closure, file } = releasedClosure(entries)
  const support = readBlobs(RELEASED_SUPPORT.map((path) => file(path).oid))
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'haw70-released-')))
  const backend = join(root, 'backend')
  releasedSource = { root, backend, closure, links: [] }
  const write = (path, bytes) => {
    mkdirSync(dirname(join(backend, path)), { recursive: true })
    writeFileSync(join(backend, path), bytes, { flag: 'wx' })
  }
  for (const [path, { bytes }] of closure) write(path, bytes)
  for (const path of RELEASED_SUPPORT) write(path, support.get(file(path).oid))
  for (const path of ['node_modules', join('src', 'generated')]) {
    symlinkSync(join(backendRoot, path), join(backend, path), 'dir')
    releasedSource.links.push(join(backend, path))
  }
  return releasedSource
}
after(async () => {
  await releasedApi?.unregister()
  if (!releasedSource) return
  for (const link of releasedSource.links) unlinkSync(link)
  if (!releasedSource.root.startsWith(`${realpathSync(tmpdir())}/`) || !basename(releasedSource.root).startsWith('haw70-released-')) {
    throw new Error('HAW70 released source: refusing to remove an unexpected directory')
  }
  rmSync(releasedSource.root, { recursive: true, force: true })
})

const D4A_UNDECLARED = Object.freeze([
  ["organization configuration", "https://graph.microsoft.com/v1.0/organization?$select=id,displayName"],
  ["domain", "https://graph.microsoft.com/v1.0/organization?$select=id,displayName,verifiedDomains"],
  ["groups", "https://graph.microsoft.com/v1.0/groups?$select=id,displayName,description,mail,mailNickname,mailEnabled,securityEnabled,groupTypes,visibility,onPremisesSyncEnabled&$top=999"],
  ["SharePoint root site", "https://graph.microsoft.com/v1.0/sites/root?$select=id,name,displayName,webUrl,createdDateTime,lastModifiedDateTime,root,siteCollection"],
  ["SharePoint settings", "https://graph.microsoft.com/v1.0/admin/sharepoint/settings"],
  ["SharePoint usage", "https://graph.microsoft.com/v1.0/reports/getSharePointSiteUsageDetail(period='D180')"],
  ["mailbox directory", "https://graph.microsoft.com/v1.0/users?$select=id,displayName,userPrincipalName,mail,proxyAddresses,accountEnabled,assignedLicenses&$top=999"],
  ["accepted-domain", "https://graph.microsoft.com/v1.0/organization?$select=id,verifiedDomains"],
  ["mailbox usage", "https://graph.microsoft.com/v1.0/reports/getMailboxUsageDetail(period='D30')"],
  ["auth_registrations", "https://graph.microsoft.com/v1.0/reports/authenticationMethods/userRegistrationDetails"],
  ["authentication-method policy", "https://graph.microsoft.com/v1.0/policies/authenticationMethodsPolicy"],
  ["conditional_access", "https://graph.microsoft.com/v1.0/identity/conditionalAccess/policies"],
  ["authentication_strengths", "https://graph.microsoft.com/v1.0/policies/authenticationStrengthPolicies"],
  ["named_locations", "https://graph.microsoft.com/v1.0/identity/conditionalAccess/namedLocations"],
  ["sign-in logs", "https://graph.microsoft.com/v1.0/auditLogs/signIns?$filter=createdDateTime%20ge%202026-11-03T01%3A45%3A53.152Z%20and%20createdDateTime%20le%202026-12-03T01%3A45%3A53.152Z&$top=1000"],
  ["directory audit logs", "https://graph.microsoft.com/v1.0/auditLogs/directoryAudits?$filter=activityDateTime%20ge%202026-11-03T01%3A45%3A53.172Z%20and%20activityDateTime%20le%202026-12-03T01%3A45%3A53.172Z&$top=1000"],
  ["devices", "https://graph.microsoft.com/v1.0/devices?$select=id,deviceId,displayName,operatingSystem,operatingSystemVersion,trustType,isCompliant,isManaged,accountEnabled,approximateLastSignInDateTime&$expand=registeredOwners($select=id)"],
  ["risky_users", "https://graph.microsoft.com/v1.0/identityProtection/riskyUsers?$select=id,userPrincipalName,riskLevel,riskState,riskDetail,riskLastUpdatedDateTime"],
  ["service_principals", "https://graph.microsoft.com/v1.0/servicePrincipals?$select=id,appId,displayName,description,servicePrincipalType,accountEnabled,appRoleAssignmentRequired,createdDateTime,homepage,loginUrl,publisherName,verifiedPublisher,tags,preferredSingleSignOnMode,notificationEmailAddresses,appRoles,oauth2PermissionScopes&$expand=appRoleAssignedTo($select=id,principalId,principalType,principalDisplayName,appRoleId)"],
  ["applications", "https://graph.microsoft.com/v1.0/applications?$select=id,appId,displayName,description,createdDateTime,signInAudience,publisherDomain,identifierUris,web,passwordCredentials,keyCredentials,requiredResourceAccess&$expand=owners($select=id,displayName,userPrincipalName)"],
  ["secure scores", "https://graph.microsoft.com/v1.0/security/secureScores?$top=1"],
  ["security defaults", "https://graph.microsoft.com/v1.0/policies/identitySecurityDefaultsEnforcementPolicy"],
])

const build = () => buildHaw70WitnessScenario(IDS)
const compiled = () => compileHaw70GraphScenario(build().scenario)
const req = (url, label, extra = {}) => ({ method: 'GET', accept: 'application/json', url, label, ...extra })
const clone = (value) => structuredClone(value)

// ---------------------------------------------------------------------------
// 1. THE ENGINE
// ---------------------------------------------------------------------------

test('the witness scenario compiles, and every route belongs to a declared resource and phase', () => {
  const scenario = compiled()
  assert.deepEqual([...scenario.phases], [...HAW70_WITNESS_PHASES])
  assert.deepEqual(Object.keys(scenario.outcomes).sort(), [...HAW70_FULL_PASS_RESOURCES].sort())
  for (const route of scenario.routes) {
    assert.ok(HAW70_FULL_PASS_RESOURCES.includes(route.resource), route.name)
    assert.ok(Object.keys(route.calls).length > 0, route.name)
  }
  // The three organization projections are three routes, not one prefix.
  const organization = scenario.routes.filter((route) => route.path === '/v1.0/organization')
  assert.deepEqual(organization.map((route) => route.query.params[0][1]).sort(),
    ['id,displayName', 'id,displayName,verifiedDomains', 'id,verifiedDomains'])
})

test('compile refuses an incoherent scenario before any request', () => {
  const refuses = (mutate, pattern) => {
    const { scenario } = build()
    mutate(scenario)
    assert.throws(() => compileHaw70GraphScenario(scenario), pattern)
  }
  const routeNamed = (scenario, name) => scenario.routes.find((route) => route.name === name)
  refuses((s) => s.routes.push({ ...routeNamed(s, 'groups'), name: 'groups-alias' }), /answer the same request shape/)
  refuses((s) => { delete s.outcomes.GROUPS }, /whose outcome is undeclared/)
  refuses((s) => { s.routes = s.routes.filter((route) => route.resource !== 'SECURE_SCORES') },
    /SECURE_SCORES: declared to read Graph in admission, but no route is scheduled/)
  refuses((s) => { routeNamed(s, 'security-defaults').response = { kind: 'error', status: 403, code: 'Forbidden', message: 'denied' } },
    /a complete resource is answered with a failure/)
  refuses((s) => { routeNamed(s, 'organization-domains').response = { kind: 'singleton', body: { value: [] } } },
    /an intentional Graph failure is answered with a failure/)
  refuses((s) => { routeNamed(s, 'secure-scores').response = { kind: 'error', status: 429, code: 'TooMany', message: 'retry' } },
    /not an intentional, non-retried failure/)
  refuses((s) => { routeNamed(s, 'mailbox-usage').response = { kind: 'singleton', body: { value: [] } } },
    /answered with CSV/)
  refuses((s) => { routeNamed(s, 'groups').response.nextLink = 'https://graph.microsoft.com/v1.0/groups?$skiptoken=x' },
    /no route declares \(pagination\)/)
  refuses((s) => {
    s.routes.push({ ...routeNamed(s, 'users-delta-checkpoint'), name: 'users-delta-late', query: { kind: 'exact', params: [['$deltatoken', 'late']] },
      calls: { 'after-revert': 1 } })
    routeNamed(s, 'users-delta-initial').response.deltaLink = 'https://graph.microsoft.com/v1.0/users/delta?$deltatoken=late'
  }, /deltaLink is not scheduled in the phase after admission/)
  refuses((s) => { routeNamed(s, 'subscribed-skus').responses.unknown = routeNamed(s, 'subscribed-skus').response },
    /where it is not scheduled/)
  refuses((s) => { s.outcomes.DOMAIN_DNS_HEALTH = { ...s.outcomes.DOMAIN_DNS_HEALTH, dependsOn: 'GROUPS' } },
    /a deferral names the failed resource/)
  refuses((s) => { s.outcomes.M365_AUDIT = { ...s.outcomes.M365_AUDIT, attribution: 'short' } }, /attributed/)
  // A declared RUNNING state is refused: every released terminal RUNNING
  // write resets the failure counter, so the state oracle's FAILED rule
  // (failures = baseline + 1) could never hold for it.
  refuses((s) => { s.outcomes.DOMAINS = { ...s.outcomes.DOMAINS, state: { status: 'RUNNING', lastErrorCode: 'MICROSOFT_PARTIAL_RESPONSE' } } },
    /names the exact state it leaves/)
  refuses((s) => s.routes.push({ ...routeNamed(s, 'groups'), name: 'roles', resource: 'DIRECTORY_ROLES', path: '/v1.0/roleManagement/directory/roleAssignments' }),
    /fails at a scope-boundary before any Graph request/)
})

/** One request for every refusal the engine can name, each a near-miss of a
 *  released request shape rather than an arbitrary string. */
test('every way a request can miss is refused by name, and nothing is answered by default', () => {
  const scenario = compiled()
  const ledger = createHaw70GraphLedger(scenario)
  const signIn = D4A_UNDECLARED.find(([label]) => label === 'sign-in logs')[1]
  const windowEnd = Date.parse(/le%20([^&]+)/.exec(signIn)[1].replace(/%3A/g, ':'))
  const before = ledger.request(req('https://graph.microsoft.com/v1.0/subscribedSkus', 'license', { tokenMatched: true }), windowEnd)
  assert.equal(before.refusal, 'phase', 'no request is answered before a phase is entered')
  ledger.enter('admission')
  const cases = [
    ['not-graph', req('https://manage.office.com/api/v1.0/x/activity/feed/subscriptions/list', '365 activity subscription verification')],
    ['not-graph', req('https://graph.microsoft.com:444/v1.0/subscribedSkus', 'license')],
    ['not-graph', req('http://graph.microsoft.com/v1.0/subscribedSkus', 'license')],
    ['path', req('https://graph.microsoft.com/v1.0/subscribedSkusX', 'license')],
    ['version', req('https://graph.microsoft.com/beta/subscribedSkus', 'license')],
    ['method', req('https://graph.microsoft.com/v1.0/subscribedSkus', 'license', { method: 'POST' })],
    ['pagination', req('https://graph.microsoft.com/v1.0/identity/conditionalAccess/policies?$skiptoken=next', 'conditional_access')],
    ['query', req('https://graph.microsoft.com/v1.0/organization?$select=id,displayName,verifiedDomainsX', 'domain')],
    ['query', req('https://graph.microsoft.com/v1.0/organization?$select=id', 'organization configuration')],
    ['query', req('https://graph.microsoft.com/v1.0/security/secureScores', 'secure scores')],
    ['query', req('https://graph.microsoft.com/v1.0/organization?$select=id%ZZ', 'domain')],
    ['window', req(signIn, 'sign-in logs'), windowEnd + 3_600_000],
    ['window', req(signIn.replace(/ge%20\d{4}-\d\d/, 'ge%201999-01'), 'sign-in logs')],
    ['label', req('https://graph.microsoft.com/v1.0/subscribedSkus', 'licenses')],
    ['accept', req("https://graph.microsoft.com/v1.0/reports/getMailboxUsageDetail(period='D30')", 'mailbox usage')],
    ['batch', req('https://graph.microsoft.com/beta/$batch', 'per-user MFA-state', { method: 'POST' })],
    ['batch', req('https://graph.microsoft.com/beta/$batch', 'per-user MFA-state', { method: 'POST', body: '{"requests":' })],
    ['batch-member', req('https://graph.microsoft.com/v1.0/$batch', 'transitive Conditional Access group membership', { method: 'POST',
      body: JSON.stringify({ requests: [{ id: '1', method: 'GET', url: `/users/${IDS.userId}/authentication/methods` }] }) })],
    ['phase', req('https://graph.microsoft.com/v1.0/users/delta?$deltatoken=haw70-witness', 'users')],
  ]
  for (const [refusal, request, now = windowEnd] of cases) {
    assert.equal(ledger.request(request, now).refusal, refusal, `${refusal}: ${request.url}`)
  }
  // The same shapes, correctly formed, ARE answered: the refusals above are
  // near-misses, not a matcher that refuses everything.
  for (const [label, url] of D4A_UNDECLARED) {
    const answered = ledger.request(req(url, label, { accept: url.includes('/reports/get') ? 'text/csv' : 'application/json' }), windowEnd)
    assert.equal(answered.refusal, undefined, `${label} must be answered once in admission`)
  }
  assert.equal(ledger.request(req('https://graph.microsoft.com/v1.0/policies/authenticationMethodsPolicy', 'authentication-method policy'), windowEnd).refusal,
    'exhausted', 'a route scheduled once per phase is consumed')
  const covered = new Set([...cases.map(([refusal]) => refusal), 'exhausted'])
  assert.deepEqual([...covered].sort(), [...HAW70_GRAPH_REFUSALS].sort(), 'this control names every refusal')
  const budget = compileHaw70GraphScenario({ ...build().scenario, maxRequests: 1 })
  assert.equal(matchHaw70GraphRequest(budget, req('https://graph.microsoft.com/v1.0/subscribedSkus', 'license'),
    { now: windowEnd, phase: 'admission', requestIndex: 1 }).refusal, 'exhausted', 'the total budget is bounded too')
})

test('a $batch member answers once: a repeat cannot stand in for a member never requested', () => {
  const { scenario: source } = build()
  const batch = source.routes.find((route) => route.name === 'mfa-state-batch')
  const [first] = batch.response.members
  const second = { method: 'GET', url: '/users/7c2d9e4a-3b1f-4a6c-8e5d-1f0a9b7c3e26/authentication/requirements',
    response: first.response }
  batch.response.members.push(second)
  const scenario = compileHaw70GraphScenario(source)
  const send = (members) => matchHaw70GraphRequest(scenario, req('https://graph.microsoft.com/beta/$batch', 'per-user MFA-state', {
    method: 'POST', body: JSON.stringify({ requests: members.map((member, index) => ({ id: String(index + 1), method: member.method,
      url: member.url })) }) }), { now: Date.now(), phase: 'admission', requestIndex: 0 })
  assert.equal(send([first, second]).refusal, undefined, 'both declared members, once each, are answered')
  const repeated = send([first, first])
  assert.equal(repeated.refusal, 'batch-member', 'two members, but one of them twice and the other never')
  assert.match(repeated.member, /^a repeat of GET /)
})

test('query parsing is strict: no plus-as-space and no lenient escapes', () => {
  assert.deepEqual(parseHaw70Query('?$select=id,displayName&$top=999'), [['$select', 'id,displayName'], ['$top', '999']])
  assert.deepEqual(parseHaw70Query('?search=*'), [['search', '*']])
  assert.deepEqual(parseHaw70Query('?a=b+c'), [['a', 'b+c']])
  assert.throws(() => parseHaw70Query('?a=%ZZ'))
})

test('phases advance only in order, and a phase replaces the response it declares', () => {
  const scenario = compiled()
  const ledger = createHaw70GraphLedger(scenario)
  assert.throws(() => ledger.enter('held-commit'), /HAW70_GRAPH_PHASE_TRANSITION: null -> held-commit; expected admission/)
  const skus = (phase) => {
    ledger.enter(phase)
    const served = ledger.request(req('https://graph.microsoft.com/v1.0/subscribedSkus', 'license', { tokenMatched: true }), Date.now())
    assert.equal(served.refusal, undefined, phase)
    return JSON.parse(served.response.body).value[0].skuPartNumber
  }
  assert.equal(skus('admission'), HAW70_WITNESS_LICENCE_PHASES.admission.skuPartNumber)
  assert.throws(() => ledger.enter('admission'), /admission -> admission; expected held-commit/)
  assert.throws(() => ledger.enter('held-rollback'), /expected held-commit/)
  assert.equal(skus('held-commit'), HAW70_WITNESS_LICENCE_PHASES['held-commit'].skuPartNumber)
  const report = ledger.report('held-commit')
  assert.ok(report.missing.some((entry) => entry.route === 'users-delta-checkpoint'), 'a route not yet called is reported missing')
  assert.ok(!report.missing.some((entry) => entry.route === 'users-delta-initial'), 'a route not scheduled in this phase is not expected')
  assert.equal(skus('held-rollback'), HAW70_WITNESS_LICENCE_PHASES['held-rollback'].skuPartNumber)
  assert.equal(skus('after-revert'), HAW70_WITNESS_LICENCE_PHASES['after-revert'].skuPartNumber)
  assert.throws(() => ledger.enter('after-revert'), /expected null/)
  assert.equal(ledger.activity().transitions.filter((entry) => entry.refusal).length, 4)
})

test('the serializer emits each representation its released parser expects', () => {
  const scenario = compiled()
  const ledger = createHaw70GraphLedger(scenario)
  ledger.enter('admission')
  const serve = (url, label, extra) => ledger.request(req(url, label, extra), Date.now()).response
  const csv = serve("https://graph.microsoft.com/v1.0/reports/getSharePointSiteUsageDetail(period='D180')", 'SharePoint usage', { accept: 'text/csv' })
  assert.equal(csv.status, 200)
  assert.ok(csv.body.startsWith('﻿Report Refresh Date,Site Id,Site URL,'), 'a BOM, then the header row')
  assert.ok(csv.body.endsWith('\r\n') && !csv.body.includes('{'), 'CRLF rows, no JSON')
  const partial = serve('https://graph.microsoft.com/v1.0/organization?$select=id,displayName,verifiedDomains', 'domain')
  assert.equal(partial.status, 206)
  const batch = serve('https://graph.microsoft.com/beta/$batch', 'per-user MFA-state', { method: 'POST',
    body: JSON.stringify({ requests: [{ id: '1', method: 'GET', url: `/users/${IDS.userId}/authentication/requirements` }] }) })
  assert.deepEqual(JSON.parse(batch.body).responses.map((item) => [item.id, item.status, item.body.perUserMfaState]), [['1', 200, 'enforced']])
  const delta = serve(`https://graph.microsoft.com/v1.0/users/delta?$select=${encodeURIComponent('id,displayName,userPrincipalName,mail,accountEnabled,userType,assignedLicenses')}`, 'users')
  assert.equal(JSON.parse(delta.body)['@odata.deltaLink'], build().expected.deltaLink)
  const errorRoute = { name: 'x', path: '/v1.0/x' }
  const error = serializeHaw70GraphResponse({ route: errorRoute, response: { kind: 'error', status: 403, code: 'Authorization_RequestDenied', message: 'denied' } })
  assert.equal(error.status, 403)
  assert.equal(JSON.parse(error.body).error.code, 'Authorization_RequestDenied')
})

// ---------------------------------------------------------------------------
// 2. THE RELEASED COLLECTORS, DRY
// ---------------------------------------------------------------------------

const released = {}
const releasedImports = []
async function loadReleased() {
  if (released.Service) return released
  const { backend } = materializeReleasedSource()
  // One namespace, so the three modules share one released module graph, as
  // they do in the released application.
  releasedApi = register({ namespace: 'haw70-released-8acedbf', tsconfig: join(backend, 'tsconfig.json'),
    onImport: (url) => releasedImports.push(url) })
  const load = (path) => releasedApi.import(pathToFileURL(join(backend, path)).href, import.meta.url)
  const sync = await load(RELEASED_ENTRY_POINTS[0])
  const request = await load(RELEASED_ENTRY_POINTS[1])
  const lifecycle = await load(RELEASED_ENTRY_POINTS[2])
  Object.assign(released, {
    Service: sync.TenantSyncService,
    MicrosoftGraphCollectionError: sync.MicrosoftGraphCollectionError,
    readGraphOperationalError: sync.readGraphOperationalError,
    assertTenantVisitLifecycleActive: lifecycle.assertTenantVisitLifecycleActive,
    classifyMicrosoftFailure: request.classifyMicrosoftFailure,
    isRetryableMicrosoftStatus: request.isRetryableMicrosoftStatus,
  })
  return released
}

/** An in-memory stand-in for Prisma: every call recorded, reads answered
 *  from the seed or empty, writes accepted. Nothing leaves the process. */
function memoryDatabase(seed) {
  const calls = []
  const model = (name) => new Proxy({}, { get(_, op) {
    if (typeof op !== 'string' || op === 'then') return undefined
    return async (args) => {
      calls.push({ model: name, op, args })
      const seeded = seed[name]?.[op]
      if (typeof seeded === 'function') return seeded(args)
      if (seeded !== undefined) return clone(seeded)
      if (op === 'findMany' || op === 'groupBy') return []
      if (op === 'count') return 0
      if (op.startsWith('find')) return null
      if (['createMany', 'updateMany', 'deleteMany'].includes(op)) return { count: 0 }
      return {}
    }
  } })
  const root = new Proxy({}, { get(_, key) {
    if (typeof key !== 'string' || key === 'then') return undefined
    if (key === '$transaction') return async (work) => (typeof work === 'function' ? work(root) : Promise.all(work))
    if (key.startsWith('$')) {
      return async (...args) => {
        calls.push({ raw: key })
        const sql = Array.isArray(args[0]) ? args[0].join('?') : String(args[0])
        // The released UTC guard sets and reads back the session time zone.
        return /current_setting\('TimeZone'\)/.test(sql) ? [{ timezone: 'UTC' }] : []
      }
    }
    return model(key)
  } })
  return { root, calls }
}

const quiet = Object.freeze({ log() {}, warn() {}, error() {}, debug() {}, verbose() {} })
const inert = () => new Proxy(function inertDependency() {}, {
  get: (_, key) => (key === 'then' ? undefined : inert()),
  apply: async () => undefined,
})

/**
 * ONE DRY PASS: the released synchronizeUsers, from the checkpoint the
 * previous pass returned, then the 25 released snapshot collectors that read
 * Graph, in the released module order. NOT run here: syncConnectedTenant
 * itself (which writes the USERS state row and decides the DNS deferral),
 * syncDomainDnsHealth, syncM365AuditActivity and syncDirectoryRoles -- none of
 * which makes a Graph request in this scenario. Persistence is in memory;
 * LICENSES in the held-rollback phase has its write refused after the upsert,
 * as the driver's hold does. As in the release, a USERS failure ends the pass
 * before any snapshot collector runs.
 */
async function dryPass({ ledger, phase, database, checkpoint, rollbackLicences = false }) {
  const { Service } = await loadReleased()
  const payloads = {}
  const service = Object.create(Service.prototype)
  const dependencies = { prisma: database.root, logger: quiet }
  const instance = new Proxy(service, { get(target, key, receiver) {
    if (key in dependencies) return dependencies[key]
    const value = Reflect.get(target, key, receiver)
    return value === undefined && typeof key === 'string' && !key.startsWith('__') ? inert() : value
  } })
  service.fetchGraphPage = createHaw70GraphTransport({ ledger, token: TOKEN, released })
  service.saveSnapshot = async (_tenant, resource, result, persistWithSnapshot) => {
    if (persistWithSnapshot) await persistWithSnapshot(database.root)
    if (rollbackLicences && resource === 'LICENSES') throw new Error(HAW70_ROLLBACK_ERROR)
    payloads[resource] = clone(result)
  }
  const call = (name, ...args) => Service.prototype[name].apply(instance, args)
  ledger.enter(phase)
  let users
  try {
    users = { resolved: true, deltaLink: (await call('synchronizeUsers', TENANT, TOKEN, checkpoint)).deltaLink }
  } catch (error) {
    users = { resolved: false, reasonCode: released.classifyMicrosoftFailure(error).reasonCode, message: String(error?.message) }
  }
  // The released syncConnectedTenant records a USERS failure and then throws
  // a BadGateway, so no snapshot collector runs in that pass.
  if (!users.resolved) return { users, payloads, report: ledger.report(phase) }
  const entra = (resource, url) => call('syncEntraCollection', TENANT, TOKEN, resource, url)
  const steps = [
    () => call('syncLicenses', TENANT, TOKEN),
    () => call('syncOrganizationConfiguration', TENANT, TOKEN),
    () => call('syncDomains', TENANT, TOKEN),
    () => call('syncGroups', TENANT, TOKEN),
    () => call('syncSharePointSites', TENANT, TOKEN),
    () => call('syncSharePointSettings', TENANT, TOKEN),
    () => call('syncSharePointUsage', TENANT, TOKEN),
    () => call('syncExchangeMailboxDirectory', TENANT, TOKEN),
    () => call('syncExchangeMailboxSettings', TENANT, TOKEN),
    () => call('syncExchangeAcceptedDomains', TENANT, TOKEN),
    () => call('syncExchangeMailboxUsage', TENANT, TOKEN),
    () => call('syncExchangeMailboxRules', TENANT, TOKEN),
    () => call('syncAuthenticationRegistrations', TENANT, TOKEN),
    () => call('syncAuthenticationMethodPolicy', TENANT, TOKEN),
    () => entra('CONDITIONAL_ACCESS', 'https://graph.microsoft.com/v1.0/identity/conditionalAccess/policies'),
    () => entra('AUTHENTICATION_STRENGTHS', 'https://graph.microsoft.com/v1.0/policies/authenticationStrengthPolicies'),
    () => entra('NAMED_LOCATIONS', 'https://graph.microsoft.com/v1.0/identity/conditionalAccess/namedLocations'),
    () => call('syncSignInLogs', TENANT, TOKEN),
    () => call('syncDirectoryAuditLogs', TENANT, TOKEN, false),
    () => entra('DEVICES', D4A_UNDECLARED.find(([label]) => label === 'devices')[1]),
    () => entra('RISKY_USERS', D4A_UNDECLARED.find(([label]) => label === 'risky_users')[1]),
    () => entra('SERVICE_PRINCIPALS', D4A_UNDECLARED.find(([label]) => label === 'service_principals')[1]),
    () => entra('APPLICATIONS', D4A_UNDECLARED.find(([label]) => label === 'applications')[1]),
    () => call('syncCurrentSecureScore', TENANT, TOKEN),
    () => call('syncSecurityDefaults', TENANT, TOKEN),
  ]
  for (const step of steps) {
    // The released runSnapshotSync records a failure in sync_states, then
    // throws a BadGateway; the state is read back below, not the throw.
    try { await step() } catch { /* recorded */ }
  }
  return { users, payloads, report: ledger.report(phase) }
}

/** The directory rows the in-memory database holds for the tenant. */
const DIRECTORY = Object.freeze({ userId: '0d6f2b8e-4a1c-4e7d-9b35-8c2a6e0f4d71', groupId: '5b9d3f7a-1e2c-4a6b-8d40-7f1e3c9a5b26' })
const seedFor = () => ({
  customerTenant: { findFirst: { id: TENANT.id, organizationId: TENANT.organizationId, microsoftTenantId: IDS.microsoftTenantId,
    status: 'ACTIVE' }, findUnique: { id: TENANT.id, organizationId: TENANT.organizationId, microsoftTenantId: IDS.microsoftTenantId,
    status: 'ACTIVE' } },
  directoryUser: { findMany: [{ id: DIRECTORY.userId, microsoftUserId: IDS.userId,
    userPrincipalName: 'haw70.user@haw70.example', displayName: 'HAW70 User', mail: 'haw70.user@haw70.example',
    accountEnabled: true, deletedAt: null }] },
  directoryGroup: { findMany: [{ id: DIRECTORY.groupId, microsoftGroupId: IDS.groupId }] },
})

/**
 * FOUR PASSES, as the witness makes them. `boundaries[i]` is the number of
 * recorded database calls before pass i (and after pass i-1), so the state the
 * released writes leave at any boundary can be replayed -- the dry-run
 * counterpart of the witness's per-phase baseline read.
 */
async function dryRun(scenarioSource = build(), seed = seedFor()) {
  const scenario = compileHaw70GraphScenario(scenarioSource.scenario)
  const ledger = createHaw70GraphLedger(scenario)
  const database = memoryDatabase(seed)
  const passes = {}
  const boundaries = [database.calls.length]
  let checkpoint = null
  for (const phase of scenario.phases) {
    passes[phase] = await dryPass({ ledger, phase, database, checkpoint, rollbackLicences: phase === 'held-rollback' })
    // A failed USERS pass leaves the stored checkpoint as it was.
    checkpoint = passes[phase].users.deltaLink ?? checkpoint
    boundaries.push(database.calls.length)
    // Distinct clock readings either side of a boundary, so "newer than the
    // baseline" is a property of the pass, not of a shared millisecond.
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
  return { scenario, ledger, database, passes, boundaries }
}

/**
 * sync_states AS THE RELEASED WRITES LEAVE THEM: every recorded syncState
 * upsert and update applied in order, with Prisma's semantics -- an upsert
 * creates when absent and updates otherwise, `{ increment }` adds, and an
 * update of an absent row is an error (P2025) rather than a silent create.
 * snake_case, as the witness's observer reads the table. Any other syncState
 * write is refused rather than ignored.
 */
function syncStatesFrom(calls) {
  const columns = { status: 'status', lastErrorCode: 'last_error_code', consecutiveFailures: 'consecutive_failures',
    lastAttemptAt: 'last_attempt_at', lastSuccessfulAt: 'last_successful_at', deltaLink: 'delta_link' }
  const rows = new Map()
  for (const { model, op, args } of calls) {
    if (model !== 'syncState') continue
    if (!['upsert', 'update'].includes(op)) {
      if (/^(create|update|upsert|delete)/.test(op)) throw new Error(`an unmodelled syncState write: ${op}`)
      continue
    }
    const resource = args?.where?.customerTenantId_resourceType?.resourceType ?? args?.where?.resourceType ?? args?.create?.resourceType
    if (typeof resource !== 'string') throw new Error(`a syncState ${op} without a resource`)
    const existing = rows.get(resource)
    if (op === 'update' && !existing) throw new Error(`P2025: update of an absent ${resource} state`)
    const data = op === 'upsert' ? (existing ? args.update : args.create) : args.data
    const row = { ...(existing ?? { status: null, last_error_code: null, consecutive_failures: 0,
      last_attempt_at: null, last_successful_at: null, delta_link: null }) }
    for (const [key, value] of Object.entries(data)) {
      const column = columns[key]
      if (!column) continue
      row[column] = value !== null && typeof value === 'object' && !(value instanceof Date) && 'increment' in value
        ? row[column] + value.increment : value
    }
    rows.set(resource, row)
  }
  return rows
}

/** RESOURCES WHOSE sync_states OUTCOME THE DRY RUN DOES NOT EXERCISE, so the
 *  witness alone asserts those outcomes, in CI: USERS (collected and checked
 *  here -- its requests and checkpoint -- but its state row is written by
 *  syncConnectedTenant), M365_AUDIT (its own ingestion service),
 *  DIRECTORY_ROLES (the receipt collector's scope boundary) and
 *  DOMAIN_DNS_HEALTH (deferred by syncConnectedTenant). */
const NOT_EXERCISED_OFFLINE = Object.freeze(['USERS', 'M365_AUDIT', 'DIRECTORY_ROLES', 'DOMAIN_DNS_HEALTH'])
const OFFLINE_RESOURCES = Object.freeze(HAW70_FULL_PASS_RESOURCES.filter((resource) => !NOT_EXERCISED_OFFLINE.includes(resource)))
const statesAt = (run, boundary) => syncStatesFrom(run.database.calls.slice(0, run.boundaries[boundary]))
/** The witness's own state oracle, applied to one dry pass's released writes
 *  against the state before that pass. */
const offlineStateMismatches = (run, phase) => {
  const index = run.scenario.phases.indexOf(phase)
  return haw70StateMismatches(run.scenario, phase, statesAt(run, index + 1), statesAt(run, index), OFFLINE_RESOURCES)
}

/** Snapshot payload rows by resource, the shape the witness reads back. */
const snapshotRows = (payloads) => Object.fromEntries(Object.entries(payloads).map(([resource, result]) => [resource, result.rows]))

const licenceRowsWritten = (database, phaseIndex) => database.calls
  .filter((call) => call.model === 'tenantLicense' && call.op === 'upsert')
  .slice(phaseIndex, phaseIndex + 1)
  .map(({ args }) => ({ microsoft_sku_id: args.create.microsoftSkuId, sku_part_number: args.update.skuPartNumber,
    consumed_units: args.update.consumedUnits, enabled_units: args.update.enabledUnits }))

releasedTest('the dry run executes the released closure, read from 8acedbf rather than this checkout', async () => {
  const { closure, backend } = materializeReleasedSource()
  const lines = [...closure.keys()].sort().map((path) => `${path} ${closure.get(path).oid}`)
  assert.equal(lines.length, RELEASED_CLOSURE.files)
  assert.equal(createHash('sha256').update(`${lines.join('\n')}\n`).digest('hex'), RELEASED_CLOSURE.digest)
  for (const path of RELEASED_ENTRY_POINTS) assert.ok(closure.has(path), `${path} is in the released closure`)
  await loadReleased()
  // Every source module the dry run loaded is a released copy; none is this
  // checkout's src, which a later change may edit. Only the generated client
  // and the installed dependencies are linked in.
  const loaded = releasedImports.filter((url) => url.startsWith('file:')).map((url) => fileURLToPath(url.replace(/\?.*$/, '')))
  const checkout = `${realpathSync(join(backendRoot, 'src'))}/`
  const generated = `${realpathSync(join(backendRoot, 'src', 'generated'))}/`
  assert.deepEqual(loaded.filter((path) => path.startsWith(checkout) && !path.startsWith(generated)), [],
    "no module was loaded from this checkout's source")
  const fromRelease = [...new Set(loaded.filter((path) => path.startsWith(`${backend}/src/`)).map((path) => relative(backend, path)))]
  assert.ok(fromRelease.every((path) => closure.has(path)), 'every released module loaded is a closure member')
  assert.ok(RELEASED_ENTRY_POINTS.every((path) => fromRelease.includes(path)), 'the three entry points loaded from the release')
  assert.ok(fromRelease.length > RELEASED_ENTRY_POINTS.length, 'their imports loaded from the release too')
})

releasedTest('four released dry passes request exactly the scenario and reach every declared state they exercise', async () => {
  const run = await dryRun()
  const { scenario, ledger, database, passes } = run
  const activity = ledger.activity()
  assert.deepEqual(activity.refusals, [], 'every request the released collectors made is declared')
  assert.equal(activity.tokenMismatches, 0)
  const { expected } = build()
  for (const phase of scenario.phases) {
    assert.deepEqual(passes[phase].report.missing, [], `${phase}: every scheduled route was requested`)
    assert.deepEqual(passes[phase].report.refusals, [], `${phase}: no refusal`)
    // THE WITNESS'S OWN STATE ORACLE, on the released writes of this pass.
    assert.deepEqual(offlineStateMismatches(run, phase), [], `${phase}: declared resource outcomes`)
    // USERS resolves in every pass, and each pass after admission starts from
    // the checkpoint the previous one returned.
    assert.equal(passes[phase].users.resolved, true, `${phase}: USERS ${passes[phase].users.message}`)
    assert.equal(passes[phase].users.deltaLink, expected.deltaLink, `${phase}: USERS returned the declared checkpoint`)
  }
  // EXACT LICENCE VALUES PER PASS, the rollback's included: the upsert ran
  // with the rolled-back values, which is why the witness must read values.
  scenario.phases.forEach((phase, index) => {
    assert.deepEqual(haw70LicenceReadbackMismatches(licenceRowsWritten(database, index), { skuId: IDS.skuId, phase }), [], phase)
  })
  // THE SAME SNAPSHOT ORACLE THE WITNESS READS BACK: each committed pass's
  // LICENSES baseline carries that pass's values.
  for (const phase of scenario.phases) {
    const written = passes[phase].payloads.LICENSES
    if (phase === 'held-rollback') {
      assert.equal(written, undefined, 'a property of this stub, not of the release: saveSnapshot records nothing when'
        + ' the held write is refused (the witness reads the real rollback, in CI)')
      continue
    }
    assert.deepEqual(haw70LicenceSnapshotMismatches(written.rows, { skuId: IDS.skuId, phase }), [], phase)
  }
  // Intended work, through the same oracle the witness applies to the
  // persisted snapshots.
  assert.deepEqual(haw70AdmissionWorkMismatches(snapshotRows(passes.admission.payloads), expected), [])
  // The group follow-ons reach membership persistence with exactly the one
  // declared membership, in every pass: a deleteMany alone is not that.
  const created = database.calls.filter((call) => call.model === 'directoryGroupMembership' && call.op === 'createMany')
  assert.equal(created.length, scenario.phases.length, 'one membership write per pass')
  for (const { args } of created) {
    assert.ok(args.data.every((row) => row.lastSeenAt instanceof Date), 'each membership carries its observation time')
    assert.deepEqual(args.data.map(({ lastSeenAt: _seen, ...row }) => row), [{ organizationId: TENANT.organizationId,
      customerTenantId: TENANT.id, directoryGroupId: DIRECTORY.groupId, directoryUserId: DIRECTORY.userId }])
  }
})

releasedTest('the witness state oracle accepts the released transitions of four passes, and only those', async () => {
  const run = await dryRun()
  const { scenario } = run
  scenario.phases.forEach((phase, index) => {
    const after = statesAt(run, index + 1)
    // A read that did not move is not this pass's outcome.
    assert.notDeepEqual(haw70StateMismatches(scenario, phase, after, after, OFFLINE_RESOURCES), [], `${phase}: a stale read`)
  })
  // The released counters, as the witness asserts them.
  const final = statesAt(run, scenario.phases.length)
  assert.equal(final.get('DOMAINS').consecutive_failures, scenario.phases.length, 'DOMAINS fails every pass')
  assert.equal(final.get('DOMAINS').last_error_code, 'MICROSOFT_PARTIAL_RESPONSE')
  assert.equal(statesAt(run, 3).get('LICENSES').consecutive_failures, 1, 'the rollback is one failure')
  assert.equal(statesAt(run, 3).get('LICENSES').last_error_code, HAW70_ROLLBACK_REASON_CODE)
  assert.equal(statesAt(run, 3).get('LICENSES').last_successful_at.getTime(), statesAt(run, 2).get('LICENSES').last_successful_at.getTime(),
    'the failed pass retains the prior success')
  assert.equal(final.get('LICENSES').consecutive_failures, 0, 'the later success resets it')
  assert.ok(final.get('LICENSES').last_successful_at > statesAt(run, 3).get('LICENSES').last_successful_at, 'and is newer')

  // MUTATIONS of the rolled-back pass's read, each caught.
  const before = statesAt(run, 2)
  const rolled = statesAt(run, 3)
  assert.deepEqual(haw70StateMismatches(scenario, 'held-rollback', rolled, before, OFFLINE_RESOURCES), [])
  // Each mutation must be caught AT the resource it changed, not merely
  // produce some mismatch. DNS health is not exercised offline, so its case
  // adds it to the checked set, as the witness's full-list call has it.
  const withDns = [...OFFLINE_RESOURCES, 'DOMAIN_DNS_HEALTH']
  const variant = (change, resources) => {
    const copy = new Map([...rolled].map(([resource, row]) => [resource, { ...row }]))
    change(copy)
    return haw70StateMismatches(scenario, 'held-rollback', copy, before, resources)
  }
  assert.deepEqual(variant(() => {}, withDns), [], 'the unmutated read passes with DNS health checked too')
  for (const [name, resource, change, resources = OFFLINE_RESOURCES] of [
    ['the rollback reported as success', 'LICENSES', (s) => { Object.assign(s.get('LICENSES'), { status: 'SUCCEEDED', last_error_code: null }) }],
    ['a different failure code', 'LICENSES', (s) => { s.get('LICENSES').last_error_code = 'MICROSOFT_NETWORK_TIMEOUT' }],
    ['a failure counted twice', 'LICENSES', (s) => { s.get('LICENSES').consecutive_failures = 2 }],
    ['the failure not attempted this pass', 'LICENSES', (s) => { s.get('LICENSES').last_attempt_at = before.get('LICENSES').last_attempt_at }],
    ['DOMAINS counter not advanced', 'DOMAINS', (s) => { s.get('DOMAINS').consecutive_failures = before.get('DOMAINS').consecutive_failures }],
    ['a complete resource failed', 'GROUPS', (s) => { Object.assign(s.get('GROUPS'), { status: 'FAILED', last_error_code: 'X', consecutive_failures: 1 }) }],
    ['a complete resource stale', 'SECURE_SCORES', (s) => { s.get('SECURE_SCORES').last_successful_at = before.get('SECURE_SCORES').last_successful_at }],
    ['a complete resource missing', 'SIGN_INS', (s) => { s.delete('SIGN_INS') }],
    ['DNS health written', 'DOMAIN_DNS_HEALTH', (s) => { s.set('DOMAIN_DNS_HEALTH', { ...s.get('GROUPS') }) }, withDns],
    ['an undeclared resource written', 'EXCHANGE_MAILBOX_CONFIGURATION', (s) => { s.set('EXCHANGE_MAILBOX_CONFIGURATION', { ...s.get('GROUPS') }) }],
  ]) {
    const caught = variant(change, resources)
    assert.ok(caught.some((line) => line.startsWith(`${resource}:`)), `the state oracle must catch: ${name} (${caught.join('; ')})`)
  }
  // And the right read under the wrong phase.
  assert.notDeepEqual(haw70StateMismatches(scenario, 'held-commit', rolled, before, OFFLINE_RESOURCES), [],
    'a rollback pass does not satisfy the commit phase')
})

releasedTest('the driver transport reproduces the released status gate', async () => {
  const lib = await loadReleased()
  for (const status of [...HAW70_INTENTIONAL_ERROR_STATUSES, 206]) {
    assert.equal(lib.isRetryableMicrosoftStatus(status), false, `${status} is not retried, so the stand-in cannot change call counts`)
  }
  const { scenario: source } = build()
  source.outcomes.SECURITY_DEFAULTS = { outcome: 'intentional-failure', mechanism: 'graph-error',
    attribution: 'control only: a permission failure through the stand-in transport', state: { status: 'FAILED', lastErrorCode: 'MICROSOFT_PERMISSION_REQUIRED' } }
  source.routes.find((route) => route.name === 'security-defaults').response = { kind: 'error', status: 403,
    code: 'Authorization_RequestDenied', message: 'Insufficient privileges to complete the operation.' }
  const ledger = createHaw70GraphLedger(compileHaw70GraphScenario(source))
  ledger.enter('admission')
  const transport = createHaw70GraphTransport({ ledger, token: TOKEN, released: lib })
  const failure = await transport('https://graph.microsoft.com/v1.0/policies/identitySecurityDefaultsEnforcementPolicy', TOKEN, 'security defaults')
    .then(() => null, (error) => error)
  assert.ok(failure instanceof lib.MicrosoftGraphCollectionError, 'a declared 403 is thrown as production throws it')
  assert.equal(failure.status, 403)
  assert.equal(failure.graphErrorCode, 'Authorization_RequestDenied')
  assert.equal(lib.classifyMicrosoftFailure(failure).reasonCode, 'MICROSOFT_PERMISSION_REQUIRED')
  // A refusal is thrown and named; it is never a Response the collector parses.
  await assert.rejects(transport('https://graph.microsoft.com/v1.0/unknown', TOKEN, 'license'),
    /HAW70_GRAPH_RESPONSE_NOT_DECLARED:path:license:/)
  assert.equal(ledger.activity().refusals.length, 1)
})

releasedTest('the rollback and a hold expiry classify differently, so the commit oracle can tell them apart', async () => {
  const lib = await loadReleased()
  assert.equal(lib.classifyMicrosoftFailure(new Error(HAW70_ROLLBACK_ERROR)).reasonCode, HAW70_ROLLBACK_REASON_CODE)
  const expiry = new Error('Transaction API error: A commit cannot be executed on an expired transaction. '
    + 'The timeout for this transaction was 5000 ms, however 5120 ms passed since the start of the transaction.')
  assert.notEqual(lib.classifyMicrosoftFailure(expiry).reasonCode, HAW70_ROLLBACK_REASON_CODE)
})

// ---------------------------------------------------------------------------
// 3. MUTATIONS: the original scenario and deliberate defects are caught
// ---------------------------------------------------------------------------

releasedTest('the original two-prefix scenario reproduces exactly the 22 refusals run 47011182141 recorded', async () => {
  const source = build()
  const keep = new Set(['users-delta-initial', 'users-delta-checkpoint', 'subscribed-skus'])
  source.scenario.routes = source.scenario.routes.filter((route) => keep.has(route.name))
  // As compiled today, that declaration is refused outright: twenty-odd
  // resources would read Graph with no route.
  assert.throws(() => compileHaw70GraphScenario(source.scenario), /declared to read Graph in admission, but no route/)
  // To replay it, every other resource is declared as having no Graph route
  // at all -- which is what the original declaration said -- and the released
  // collectors are run regardless.
  for (const resource of Object.keys(source.scenario.outcomes)) {
    if (resource === 'USERS' || resource === 'LICENSES') continue
    source.scenario.outcomes[resource] = { outcome: 'intentional-failure', mechanism: 'scope-boundary',
      attribution: 'replay of the original declaration, which had no route for this resource', state: null }
  }
  // The original users page was empty, so no per-user follow-on was reached.
  source.scenario.routes.find((route) => route.name === 'users-delta-initial').response.value = []
  const { directoryUser: _users, directoryGroup: _groups, ...emptyDirectory } = seedFor()
  const { ledger } = await dryRun(source, emptyDirectory)
  const admission = ledger.activity().refusals.filter((refused) => refused.phase === 'admission')
  const shape = (label, url) => `${label} ${url.replace(/\$filter=[^&]*/, '$filter=<window>')}`
  assert.deepEqual(admission.map((refused) => shape(refused.label, refused.url)).sort(),
    D4A_UNDECLARED.map(([label, url]) => shape(label, url)).sort())
})

releasedTest('each deliberate defect is caught by the check the witness relies on', async () => {
  const mutate = (change) => { const source = build(); change(source); return source }
  const routeNamed = (source, name) => source.scenario.routes.find((route) => route.name === name)

  const droppedFollowOn = await dryRun(mutate((source) => {
    source.scenario.routes = source.scenario.routes.filter((route) => route.name !== 'sharepoint-search')
  }))
  assert.ok(droppedFollowOn.ledger.activity().refusals.some((refused) => refused.label === 'SharePoint sites'), 'the unseen follow-on is refused')
  assert.ok(offlineStateMismatches(droppedFollowOn, 'admission').some((line) => line.includes('SHAREPOINT_SITES')))

  const wrongHeader = await dryRun(mutate((source) => { routeNamed(source, 'sharepoint-usage').response.columns[0] = 'Refresh Date' }))
  assert.ok(offlineStateMismatches(wrongHeader, 'admission').some((line) => line.includes('SHAREPOINT_USAGE')),
    'the released header validation refuses a CSV the scenario got wrong')

  const wrongOrganization = await dryRun(mutate((source) => {
    routeNamed(source, 'organization-configuration').response.body.value[0].id = '00000000-0000-4000-8000-000000000001'
  }))
  assert.ok(offlineStateMismatches(wrongOrganization, 'admission').some((line) => line.includes('ORGANIZATION_CONFIGURATION')))

  const mutatedLicence = await dryRun(mutate((source) => {
    routeNamed(source, 'subscribed-skus').responses['held-commit'] = routeNamed(source, 'subscribed-skus').responses.admission
  }))
  assert.notDeepEqual(haw70LicenceReadbackMismatches(licenceRowsWritten(mutatedLicence.database, 1), { skuId: IDS.skuId, phase: 'held-commit' }), [],
    'a pass that rewrites the previous value is not mistaken for the declared commit')
  // The defect the supplement named: a count cannot see it.
  assert.equal(licenceRowsWritten(mutatedLicence.database, 1).length, 1)

  // A pass that is not scheduled for a resource the collectors still read is
  // refused before it can run: the rollback pass must request LICENSES.
  assert.throws(() => compileHaw70GraphScenario(mutate((source) => {
    const skus = routeNamed(source, 'subscribed-skus')
    skus.calls = { admission: 1, 'held-commit': 1, 'after-revert': 1 }
    delete skus.responses['held-rollback']
  }).scenario), /LICENSES: declared to read Graph in held-rollback, but no route is scheduled/)
})

releasedTest('the readback oracles reject the wrong pass and the wrong work', async () => {
  const { scenario, passes } = await dryRun()
  const committed = passes['held-commit'].payloads.LICENSES.rows
  // A count of one cannot tell the passes apart; the values can.
  assert.deepEqual(haw70LicenceSnapshotMismatches(committed, { skuId: IDS.skuId, phase: 'held-commit' }), [])
  assert.notDeepEqual(haw70LicenceSnapshotMismatches(committed, { skuId: IDS.skuId, phase: 'held-rollback' }), [],
    'the commit baseline must not satisfy the rollback phase')
  assert.notDeepEqual(haw70LicenceSnapshotMismatches(committed, { skuId: IDS.skuId, phase: 'after-revert' }), [])
  assert.notDeepEqual(haw70LicenceSnapshotMismatches(committed, { skuId: '00000000-0000-4000-8000-000000000000', phase: 'held-commit' }), [])
  assert.notDeepEqual(haw70LicenceSnapshotMismatches([], { skuId: IDS.skuId, phase: 'held-commit' }), [])
  assert.notDeepEqual(haw70LicenceSnapshotMismatches([...committed, ...committed], { skuId: IDS.skuId, phase: 'held-commit' }), [])
  for (const phase of scenario.phases) {
    const declared = HAW70_WITNESS_LICENCE_PHASES[phase]
    const others = scenario.phases.filter((other) => other !== phase)
    for (const other of others) {
      const row = [{ microsoft_sku_id: IDS.skuId, sku_part_number: declared.skuPartNumber,
        consumed_units: declared.consumedUnits, enabled_units: declared.enabledUnits }]
      assert.notDeepEqual(haw70LicenceReadbackMismatches(row, { skuId: IDS.skuId, phase: other }), [],
        `${phase} values must not satisfy ${other}`)
    }
  }

  const { expected } = build()
  const good = snapshotRows(passes.admission.payloads)
  assert.deepEqual(haw70AdmissionWorkMismatches(good, expected), [])
  // jsonb reorders keys; the oracle must not depend on key order.
  const reordered = JSON.parse(JSON.stringify(good), (key, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).reverse()) : value)
  assert.deepEqual(haw70AdmissionWorkMismatches(reordered, expected), [])
  const mutate = (change) => { const copy = JSON.parse(JSON.stringify(good)); change(copy); return haw70AdmissionWorkMismatches(copy, expected) }
  for (const [name, change] of [
    ['MFA state', (s) => { s.AUTH_REGISTRATIONS[0].perUserMfaState = 'disabled' }],
    ['CA membership incomplete', (s) => { s.AUTH_REGISTRATIONS[0].conditionalAccessContext.membershipComplete = false }],
    ['CA membership group', (s) => { s.AUTH_REGISTRATIONS[0].conditionalAccessContext.transitiveGroupIds = [] }],
    ['unprojected field', (s) => { s.AUTH_REGISTRATIONS[0].haw70Unprojected = true }],
    ['registration count', (s) => { s.AUTH_REGISTRATIONS = [] }],
    ['mailbox usage', (s) => { s.EXCHANGE_MAILBOX_USAGE[0]['Item Count'] = '13' }],
    ['mailbox usage absent', (s) => { delete s.EXCHANGE_MAILBOX_USAGE }],
    ['secure score', (s) => { s.SECURE_SCORES[0].currentScore = 41 }],
    ['device projection', (s) => { s.DEVICES[0].haw70Unlisted = 'x' }],
    ['domains baseline', (s) => { s.DOMAINS = [] }],
  ]) {
    assert.notDeepEqual(mutate(change), [], `the admission oracle must catch: ${name}`)
  }
})

test('the scenario crosses the line protocol unchanged', async () => {
  // The witness sends the scenario as one JSON line; anything JSON cannot
  // carry (a function, a RegExp, an undefined) would arrive different.
  const { scenario } = build()
  const wire = JSON.parse(JSON.stringify(scenario))
  assert.deepEqual(wire, scenario)
  const compiled = compileHaw70GraphScenario(wire)
  assert.equal(compiled.routes.length, compileHaw70GraphScenario(scenario).routes.length)
  assert.ok(Buffer.byteLength(JSON.stringify({ op: 'declareGraphScenario', scenario })) < 256 * 1024,
    'one bounded protocol line')
})
