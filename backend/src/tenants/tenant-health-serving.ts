import { sourceAuthorityLimitationProvenance } from './attention-provenance.js'
import type { TenantAttention, deriveTenantHealth } from './tenant-health.js'
import type { HealthCurrencyReason, TenantHealthCurrency } from './tenant-health-source-publication.js'

/**
 * The serving boundary for saved tenant health.
 *
 * WHAT WAS WRONG. The list mapper stored its calculated row before persistence
 * and returned it whatever the publication decided. A concurrent source
 * mutation produced `SOURCE_SUPERSEDED` in history admission while the HTTP
 * response still returned the earlier calculated HEALTHY result, and a capture
 * failure or an absent authority left calculated health ungated entirely. The
 * authority was written but never served, which is why the writer/reader
 * requirement could not be called closed.
 *
 * WHAT THIS DOES. One pure projection applied to an already-derived evaluation.
 * When the protocol did not confirm the evaluation as current, the response says
 * so in a dedicated `sourceAuthority` summary, and a reassuring `HEALTHY`
 * becomes `UNKNOWN`.
 *
 * WHY ONLY `HEALTHY` IS DEMOTED. The danger is a false reassurance presented as
 * current. `DISCONNECTED`, `CRITICAL`, `DEGRADED`, `ATTENTION` and `PENDING` are
 * adverse already, and rewriting them to `UNKNOWN` would REPLACE a worse signal
 * with a vaguer one. This mirrors the existing audit-coverage rule, where an
 * unknown window removes `HEALTHY` through `!auditWindowUnknown` and changes
 * nothing else.
 *
 * WHAT IS DELIBERATELY NOT TOUCHED. `healthScore`, the finding counts and the
 * recommendation total, for the same reason the audit-coverage limitation is
 * appended to the RETURNED list rather than to the array those are computed
 * from: a currency limitation is not a tenant finding and must not inflate a
 * customer's remediation list or move their score. The limitation carries no
 * `detectedAt`, because missing currency has no observation time, and its action
 * is read-only navigation rather than a reconnect or permission request.
 *
 * It is NOT a fence on unrelated response fields. Only the health projection is
 * gated; the neighbouring licence count, readiness and secure-score fields are
 * untouched.
 */

export const SOURCE_AUTHORITY_LIMITATION_KEY = 'evidence-source-authority'

export type ServedSourceAuthority =
  | { readonly current: true; readonly sourceRevision: string; readonly observationSequence: string }
  | { readonly current: false; readonly reason: HealthCurrencyReason }

export type DerivedTenantHealth = ReturnType<typeof deriveTenantHealth>

export type ServedTenantHealth = DerivedTenantHealth & {
  readonly sourceAuthority: ServedSourceAuthority
}

/** Why the evaluation is not confirmed current, in the customer's terms. */
const REASON_COPY: Record<HealthCurrencyReason, string> = {
  SOURCE_SUPERSEDED:
    'A monitored input for this tenant changed while this evaluation was being prepared, so it is not confirmed as the current result.',
  INCARNATION_REPLACED:
    'This tenant was removed and re-added while this evaluation was being prepared, so the result does not describe the current tenant.',
  OBSERVATION_NOT_NEWEST:
    'A newer evaluation of this tenant was recorded first, so this result is not the current one.',
  SOURCE_UNAUTHORIZED:
    'HawkView could not confirm which version of this tenant’s inputs this evaluation describes.',
  SOURCE_NOT_LIVE:
    'This tenant is being removed, so no new evaluation can be confirmed as current.',
  PUBLICATION_UNAVAILABLE:
    'HawkView could not record this evaluation, so it is not confirmed as the current result.',
}

export function sourceAuthorityLimitation(
  tenantId: string, reason: HealthCurrencyReason,
): TenantAttention {
  return {
    provenance: sourceAuthorityLimitationProvenance(),
    key: SOURCE_AUTHORITY_LIMITATION_KEY,
    label: 'This result is not confirmed as current',
    severity: 'low',
    why: REASON_COPY[reason],
    // Missing currency has no observation time. A clock here would also make
    // the item's identity change on every poll and defeat history dedupe.
    detectedAt: null,
    actionLabel: 'View evidence coverage',
    actionUrl: `/tenants/${encodeURIComponent(tenantId)}`,
  }
}

/**
 * Project one derived evaluation onto what may be served.
 *
 * Pure, and deliberately the only place the currency verdict reaches a
 * response, so every `mapTenant` caller is gated by construction rather than by
 * remembering to.
 */
export function serveTenantHealth(
  health: DerivedTenantHealth, tenantId: string, currency: TenantHealthCurrency,
): ServedTenantHealth {
  if (currency.current) {
    return {
      ...health,
      sourceAuthority: {
        current: true,
        sourceRevision: currency.sourceRevision.toString(),
        observationSequence: currency.observationSequence.toString(),
      },
    }
  }
  const demoted = health.overallStatus === 'HEALTHY' ? 'UNKNOWN' : health.overallStatus
  return {
    ...health,
    overallStatus: demoted,
    // The legacy field is derived from the status and must not disagree with it.
    // `healthy` is unreachable here by construction, which is the point: a
    // result that is not confirmed current can never be served as healthy
    // through either field.
    legacyHealthStatus: demoted === 'PENDING' ? 'pending'
      : demoted === 'DISCONNECTED' ? 'disconnected' : 'attention',
    attention: [...health.attention, sourceAuthorityLimitation(tenantId, currency.reason)],
    sourceAuthority: { current: false, reason: currency.reason },
  }
}
