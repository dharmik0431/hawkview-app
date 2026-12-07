import assert from 'node:assert/strict'
import test from 'node:test'
import { readAttentionProvenance } from './attention-provenance.js'
import { TENANT_HEALTH_RESOURCE_REGISTRY, deriveTenantHealth } from './tenant-health.js'
import {
  SOURCE_AUTHORITY_LIMITATION_KEY, serveTenantHealth,
} from './tenant-health-serving.js'
import type { HealthCurrencyReason } from './tenant-health-source-publication.js'

/**
 * The serving boundary: what a response may say about an evaluation the source
 * authority did not confirm as current.
 *
 * The defect this closes is narrow and was real: the list mapper stored its
 * calculated row BEFORE persistence and returned it whatever the publication
 * decided, so a concurrent source mutation produced `SOURCE_SUPERSEDED` in
 * history admission while the HTTP response still returned the earlier
 * calculated HEALTHY result.
 */

const NOW = new Date('2026-11-30T21:30:00.000Z')
const TENANT = '0b220000-0000-4000-8000-0000000000aa'

const REASONS: HealthCurrencyReason[] = [
  'SOURCE_SUPERSEDED', 'INCARNATION_REPLACED', 'OBSERVATION_NOT_NEWEST',
  'SOURCE_UNAUTHORIZED', 'SOURCE_NOT_LIVE', 'PUBLICATION_UNAVAILABLE',
]

const complete = () => ({
  status: 'COMPLETE' as const, reason: 'OK' as const, observations: [],
  capReached: false, withheldPayloads: 0,
  // The derivation rebuilds `windowComplete` from its own gate, so the value
  // supplied here is only the required shape.
  windowComplete: true, observedCount: 0, assessedAt: NOW.toISOString(),
})

/** A healthy evaluation: every gate satisfied, so `overallStatus` is HEALTHY. */
function healthy() {
  return deriveTenantHealth({
    tenantId: TENANT,
    effectiveStatus: 'active',
    connectionStatus: 'ACTIVE',
    connectionLastVerifiedAt: NOW,
    missingPermissions: [],
    syncStates: TENANT_HEALTH_RESOURCE_REGISTRY.map(resource => ({
      resourceType: resource.resourceType, status: 'SUCCEEDED',
      lastAttemptAt: NOW, lastSuccessfulAt: NOW,
      lastErrorCode: null, lastErrorMessage: null, consecutiveFailures: 0,
    })),
    authSnapshot: { payload: [{ isMfaRegistered: true }], observedAt: NOW },
    riskyIdentityCount: 0,
    auditEvidence: complete(),
    now: NOW,
  })
}

/** A disconnected evaluation: already adverse, so staleness must not soften it. */
function disconnected() {
  return deriveTenantHealth({
    tenantId: TENANT,
    effectiveStatus: 'disconnected',
    connectionStatus: 'REVOKED',
    missingPermissions: [],
    syncStates: [],
    authSnapshot: null,
    riskyIdentityCount: null,
    auditEvidence: complete(),
    now: NOW,
  })
}

test('a confirmed-current evaluation is served unchanged, with its version stated', () => {
  const health = healthy()
  const served = serveTenantHealth(health, TENANT, {
    current: true, sourceRevision: 7n, observationSequence: 42n,
  })
  assert.deepEqual(served.sourceAuthority,
    { current: true, sourceRevision: '7', observationSequence: '42' })
  // Serialised as strings, because JSON cannot carry bigint and a silent
  // precision loss here would misidentify which evaluation is current.
  assert.equal(typeof served.sourceAuthority.sourceRevision, 'string')
  assert.equal(typeof served.sourceAuthority.observationSequence, 'string')
  const { sourceAuthority, ...rest } = served
  assert.deepEqual(rest, health, 'nothing else about a current evaluation changes')
  assert.equal(served.overallStatus, 'HEALTHY')
})

test('an unconfirmed evaluation can never be served as healthy, by either field', () => {
  const health = healthy()
  assert.equal(health.overallStatus, 'HEALTHY', 'the fixture must start HEALTHY or this proves nothing')
  assert.equal(health.legacyHealthStatus, 'healthy')
  for (const reason of REASONS) {
    const served = serveTenantHealth(health, TENANT, { current: false, reason })
    assert.equal(served.overallStatus, 'UNKNOWN', reason)
    assert.equal(served.legacyHealthStatus, 'attention', reason)
    assert.deepEqual(served.sourceAuthority, { current: false, reason })
  }
})

test('an already adverse evaluation keeps its worse status rather than being softened', () => {
  const health = disconnected()
  assert.equal(health.overallStatus, 'DISCONNECTED')
  for (const reason of REASONS) {
    const served = serveTenantHealth(health, TENANT, { current: false, reason })
    assert.equal(served.overallStatus, 'DISCONNECTED',
      `${reason}: rewriting an adverse status to UNKNOWN would REPLACE a worse signal`)
    assert.equal(served.legacyHealthStatus, 'disconnected', reason)
  }
})

test('the limitation is one bounded item that cannot inflate the score or the findings', () => {
  const health = healthy()
  const served = serveTenantHealth(health, TENANT, { current: false, reason: 'SOURCE_SUPERSEDED' })
  assert.equal(served.attention.length, health.attention.length + 1)
  const added = served.attention.at(-1)!
  assert.equal(added.key, SOURCE_AUTHORITY_LIMITATION_KEY)
  assert.equal(added.severity, 'low')
  // No observation time: missing currency has none, and a clock here would also
  // change the item's identity on every poll and defeat history dedupe.
  assert.equal(added.detectedAt, null)
  // Read-only navigation. Nothing here is for the customer to remediate, so it
  // must not offer a reconnect, refresh or permission action.
  assert.equal(added.actionUrl, `/tenants/${TENANT}`)
  assert.doesNotMatch(added.actionLabel, /reconnect|permission|refresh/i)
  // The score and the neighbouring evidence are untouched, exactly as the
  // audit-coverage limitation leaves them.
  assert.equal(served.healthScore, health.healthScore)
  assert.deepEqual(served.data, health.data)
  assert.deepEqual(served.security, health.security)
  assert.deepEqual(served.operations, health.operations)
  assert.deepEqual(served.auditEvidence, health.auditEvidence)
  assert.deepEqual(served.resourceHealth, health.resourceHealth)
  assert.equal(served.mfaCoverage, health.mfaCoverage)
})

test('the limitation provenance round-trips to its own constructor', () => {
  const served = serveTenantHealth(healthy(), TENANT, { current: false, reason: 'SOURCE_NOT_LIVE' })
  const added = served.attention.at(-1)!
  // A persisted item must classify back to THIS limitation and not collapse
  // onto whichever evidence limitation happens to be listed first.
  assert.deepEqual(readAttentionProvenance(added.provenance), added.provenance)
  assert.equal(added.provenance.origin, 'EVIDENCE_LIMITATION')
  assert.equal(added.provenance.kind, 'UNCONFIRMED_SOURCE_AUTHORITY')
  assert.equal(added.provenance.remediationOwner, 'UNDETERMINED')
  assert.notDeepEqual(readAttentionProvenance(added.provenance),
    readAttentionProvenance({ version: 1, origin: 'EVIDENCE_LIMITATION',
      kind: 'INCOMPLETE_AUDIT_EVIDENCE', remediationOwner: 'UNDETERMINED' }))
})

test('every currency reason has distinct copy and none of it blames the customer', () => {
  const copies = REASONS.map(reason => {
    const served = serveTenantHealth(healthy(), TENANT, { current: false, reason })
    return served.attention.at(-1)!.why
  })
  assert.equal(new Set(copies).size, REASONS.length, 'each reason explains itself')
  for (const why of copies) {
    assert.ok(why.length > 0)
    // A currency limitation is not a permission problem or a tenant finding.
    assert.doesNotMatch(why, /grant|consent|permission|reconnect/i)
  }
})
