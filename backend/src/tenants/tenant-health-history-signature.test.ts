import assert from 'node:assert/strict'
import test from 'node:test'
import { deriveTenantSyncFreshness } from './service-sync-freshness.js'
import { healthHistorySignature, savedHealthHistorySignature } from './tenants.service.js'

/**
 * The history dedupe signature has to survive the ONLY storage it is ever read
 * back from: a `jsonb` payload column.
 *
 * `jsonb` is documented as not preserving object key order -- it stores keys
 * ordered by length and then bytewise -- so a signature that depends on the
 * evaluation's own key insertion order cannot be recovered from a saved row.
 * The registered physical run measured exactly that: an unchanged tenant wrote
 * a history row on every poll, and the bounded untrusted-evidence path wrote
 * one untagged row per poll instead of one per change.
 *
 * `jsonbKeyOrder` models that storage, so this control fails on the defect
 * without a database. The physical suites then confirm it against real
 * PostgreSQL; this file is the cheap guard that keeps it from coming back.
 */
function jsonbKeyOrder<Value>(value: Value): Value {
  if (Array.isArray(value)) return value.map(entry => jsonbKeyOrder(entry)) as unknown as Value
  if (value === null || typeof value !== 'object') return value
  const entries = Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.length - right.length
      || (left < right ? -1 : left > right ? 1 : 0))
  return Object.fromEntries(entries.map(([key, entry]) => [key, jsonbKeyOrder(entry)])) as Value
}

const now = new Date('2026-10-11T12:00:00.000Z')

const freshness = () => deriveTenantSyncFreshness([
  { resourceType: 'USERS', status: 'SUCCEEDED', lastSuccessfulAt: new Date('2026-10-11T11:40:00.000Z'),
    lastAttemptAt: new Date('2026-10-11T11:40:00.000Z'), consecutiveFailures: 0,
    lastErrorCode: null } as never,
  { resourceType: 'AUDIT_LOGS', status: 'FAILED', lastSuccessfulAt: null,
    lastAttemptAt: new Date('2026-10-11T11:50:00.000Z'), consecutiveFailures: 2,
    lastErrorCode: 'SYNTHETIC' } as never,
], now)

const evaluation = (syncFreshness = freshness()) => ({
  healthModelVersion: 3,
  auditEvidence: { status: 'COMPLETE', reason: 'OK', windowComplete: true } as never,
  attention: [
    { key: 'evidence-audit-window', severity: 'medium' },
    { key: 'evidence-source-authority', severity: 'low' },
  ],
  syncFreshness,
})

test('the model of jsonb key order actually reorders the service keys', () => {
  const stored = jsonbKeyOrder(freshness())
  const live = Object.keys(freshness().services)
  const roundTripped = Object.keys(stored.services)
  assert.deepEqual([...roundTripped].sort(), [...live].sort(),
    'the same six services, so only their order can differ')
  assert.notDeepEqual(roundTripped, live,
    'if this ever stops reordering, every assertion below is vacuous')
  assert.deepEqual(roundTripped,
    ['entraId', 'exchange', 'auditLogs', 'office365', 'signInLogs', 'sharePointOneDrive'],
    'length-then-bytewise, which is what PostgreSQL stores')
})

test('a saved payload yields the same signature as the evaluation that wrote it', () => {
  const input = evaluation()
  const current = healthHistorySignature(input)
  // Exactly what `record()` writes: the evaluation spread with its freshness,
  // then stored as jsonb.
  const saved = jsonbKeyOrder({ ...input, syncFreshness: input.syncFreshness } as Record<string, unknown>)
  const recovered = savedHealthHistorySignature({ payload: saved, healthModelVersion: 3 })
  assert.notEqual(recovered, null, 'the saved payload must supply a signature at all')
  assert.equal(recovered, current,
    'an unchanged evaluation must compare equal through jsonb, or every poll writes a row')
})

test('the signature still discriminates a genuinely changed evaluation', () => {
  const base = evaluation()
  const current = healthHistorySignature(base)
  const changedStatus = freshness()
  const first = Object.values(changedStatus.services)[0]!
  const mutated = { ...changedStatus, services: { ...changedStatus.services,
    [Object.keys(changedStatus.services)[0]!]: { ...first, freshnessStatus: 'STALE' } } }
  assert.notEqual(healthHistorySignature(evaluation(mutated as never)), current,
    'a changed per-service freshness is a changed evaluation')
  assert.notEqual(healthHistorySignature({ ...base, healthModelVersion: 4 }), current)
  assert.notEqual(healthHistorySignature({ ...base,
    attention: [{ key: 'evidence-audit-window', severity: 'high' }] }), current)
  assert.notEqual(healthHistorySignature({ ...base,
    auditEvidence: { status: 'WITHHELD', reason: 'NO_GRANT', windowComplete: false } as never }), current)
  assert.equal(savedHealthHistorySignature({ payload: { } , healthModelVersion: 3 }), null,
    'a payload with no freshness supplies no signature and therefore never suppresses')
})

test('partial-failure collector order does not change the identity either', () => {
  const left = freshness()
  const withFailures = (collectors: readonly string[]) => {
    const key = Object.keys(left.services)[0]!
    const service = Object.values(left.services)[0]!
    return { ...left, services: { ...left.services,
      [key]: { ...service, partialFailures: collectors.map(collector => ({ collector })) } } }
  }
  assert.equal(
    healthHistorySignature(evaluation(withFailures(['beta', 'alpha']) as never)),
    healthHistorySignature(evaluation(withFailures(['alpha', 'beta']) as never)))
})
