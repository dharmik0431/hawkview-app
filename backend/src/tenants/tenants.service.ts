import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common'
import { captureConnectionVerification, publishConnectionVerification, publishCapturedConnectionRefresh, type VerificationPublication } from './connection-verification-store.js'
import { captureCustomerConnectionVerification, publishCustomerConnectionVerification, CustomerConnectionVerificationSuperseded, type CustomerVerificationPublication } from './customer-connection-verification-store.js'
import { readDirectoryRoleControl, setDirectoryRoleControl, directoryControlExpectation, removeManagedDirectoryTenant } from './directory-role-receipt-store.js'
import { captureManagedAuthority } from '../microsoft/managed-connector-authority.js'
import type { AuthenticatedIdentity } from '../auth/auth.types.js'
import { pimUuid, type PimPlane } from './pim-schedule-contract.js'
import { readPimSchedulePlane, type PimReadAuthorization } from './pim-schedule-reader.js'
import { readDirectoryRoleResults } from './directory-role-reader.js'
import { toPimScheduleSummary } from './pim-schedule-summary.js'
import {
  MembershipRole,
  SyncResourceType,
} from '../generated/prisma/enums.js'
import type { Prisma } from '../generated/prisma/client.js'
import {
  UNAVAILABLE_PUBLICATION,
  captureSourceObservation,
  captureSourceObservations,
  publishTenantHealthObservation,
  sourceObservationKey,
  type HealthPublicationQuery,
  type HealthPublicationStore,
  type HealthPublicationTx,
  type PreviousHealthEvaluation,
  type PublicationOutcome,
  type SourceObservation,
} from './tenant-health-source-publication.js'
import { serveTenantHealth, type ServedTenantHealth } from './tenant-health-serving.js'
import {
  INACTIVE_RECONCILIATION_GATE,
  TenantHealthReconciliationGate,
  type ReconciliationReadiness,
} from './tenant-health-reconciliation-gate.js'
import { TenantFleetCollector, TenantFleetEmission, type TenantFleetSink, type TenantFleetSlot } from './tenant-fleet-response.js'
import { CapturedVerificationCredentialsUnavailable, CustomerVerificationCredentialsUnavailable, MicrosoftConsentService } from '../microsoft/microsoft-consent.service.js'
import { issueConsentOperation, claimConsentOperation, finishConsentOperation, type ConsentOperationKey, type ConsentTerminal, type PreparedConsentResult } from '../microsoft/consent-operation-store.js'
import { applyManagedConsentEffects } from '../microsoft/managed-consent-effects.js'
import { NotificationsService } from '../notifications/notifications.service.js'
import { PrismaService } from '../prisma/prisma.service.js'
import {
  deriveTenantHealth,
  unreadTenantAuditEvidence,
  type TenantAuditEvent,
  type TenantAuditEvidenceSummary,
} from './tenant-health.js'
import {
  AuditEvidenceRequestError,
  newAuditEvidenceReadMetrics,
  readTenantAuditEvidencePages,
  type AuditEvidenceForTenant,
  type AuditEvidenceScope,
  type AuditEvidenceStore,
} from './tenant-health-audit-evidence.js'
import { deriveCollectionReadiness, collectedLicenseServicePlans, effectiveMicrosoftConnectionStatus } from './collection-readiness.js'
export { effectiveMicrosoftConnectionStatus } from './collection-readiness.js'
import {
  deriveTenantSyncFreshness,
  type TenantSyncFreshness,
} from './service-sync-freshness.js'
import { getMicrosoftSecureScoreDetails } from './secure-score.util.js'
import { buildExchangeReadOnlyRbacSetup } from './exchange-rbac-setup.js'
import type { MicrosoftUsageSourceProjectionEvidence } from './sharepoint-data-contract.js'
import {
  createWorkspaceAuditOperation,
  workspaceAuditErrorCode,
  writeWorkspaceAudit,
  type WorkspaceAuditEvidence,
} from '../workspace/workspace-audit.js'

function reportVisibilityAuditResult(status: string) {
  switch (status) {
    case 'READY':
    case 'IDENTIFIERS_CONCEALED':
      return { outcome: 'SUCCEEDED' as const, errorCode: null, metadata: { status } }
    case 'CONNECTION_INCOMPLETE':
    case 'TOKEN_UNAVAILABLE':
    case 'MISSING_PERMISSION':
    case 'MICROSOFT_DENIED':
    case 'MICROSOFT_UNAVAILABLE':
    case 'INVALID_RESPONSE':
    case 'NETWORK_ERROR':
      return { outcome: 'FAILED' as const, errorCode: `REPORT_VISIBILITY_${status}`, metadata: { status } }
    default:
      return { outcome: 'FAILED' as const, errorCode: 'REPORT_VISIBILITY_INVALID_RESPONSE', metadata: { status: 'INVALID_RESPONSE' } }
  }
}

const TENANT_DELETION_ROLES = [
  MembershipRole.MSP_OWNER,
  MembershipRole.MSP_ADMIN,
] as const

const TENANT_ONBOARDING_ROLES = [
  MembershipRole.MSP_OWNER,
  MembershipRole.MSP_ADMIN,
  MembershipRole.MSP_TECHNICIAN,
] as const

const MICROSOFT_TENANT_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const preserveOptionalExchangeConsent = (
  graphPermissions: string[],
  previouslyRecorded: string[]
) => [
  ...new Set([
    ...graphPermissions,
    ...previouslyRecorded.filter(
      (permission) => permission === 'Exchange.ManageAsAppV2'
    ),
  ]),
]

/**
 * A mapped tenant whose health has passed the serving boundary, in BOTH
 * representations the response carries.
 *
 * `mapTenant` spreads the health projection into the top level AND names it
 * under `tenantHealth`. Replacing only the nested copy left the established
 * top-level `overallStatus`, `legacyHealthStatus` and `attention` at their raw
 * values, so a refused publication still served a reassuring HEALTHY result to
 * every caller reading the legacy fields. The served projection is therefore
 * applied once and spread over both, which is also why this type intersects it:
 * a future field added to the projection is covered without another edit here.
 */
type ServedHealthRow<Row> = Omit<Row, 'tenantHealth'> & ServedTenantHealth
  & { tenantHealth: ServedTenantHealth }

/** How long an unchanged evaluation suppresses a new history row. */
const HEALTH_HISTORY_DEDUPE_WINDOW_MS = 15 * 60 * 1000

/**
 * Per-service freshness identity.
 *
 * ORDER-INDEPENDENT, which is the whole correction here. The previous form
 * returned `Object.values(...)` in the evaluation's own key insertion order and
 * the signature was then `JSON.stringify`d. A saved snapshot's payload is a
 * `jsonb` column, and `jsonb` does not preserve object key order: it stores
 * keys sorted by length and then bytewise. The six service keys
 * (`office365, entraId, exchange, sharePointOneDrive, signInLogs, auditLogs`)
 * come back as `entraId, exchange, auditLogs, office365, signInLogs,
 * sharePointOneDrive`, so the signature recovered from a saved row could never
 * equal the signature of an identical fresh evaluation.
 *
 * The consequence was measured, not theorised: every poll's dedupe comparison
 * failed, so an unchanged tenant gained a history row and a new pointer on
 * every list poll, and the bounded untrusted-evidence path wrote one untagged
 * row per poll instead of one per change. No in-memory test could see it,
 * because only a real `jsonb` round trip reorders the keys.
 *
 * Both the entries and each service's partial-failure collectors are sorted, so
 * the identity depends on the SET of per-service states and not on the order
 * any producer or storage layer happened to use.
 */
function freshnessSignature(syncFreshness: TenantSyncFreshness) {
  return Object.values(syncFreshness.services)
    .map((service) => ({
      service: service.service,
      status: service.status,
      freshness: service.freshnessStatus,
      failures: [...service.partialFailures.map((failure) => failure.collector)].sort(),
    }))
    .sort((left, right) => (left.service < right.service ? -1
      : left.service > right.service ? 1 : 0))
}

/**
 * Audit-coverage identity. A row saved before this model carries no audit
 * metadata at all, and absence is NOT a complete read: it is given its own
 * marker so it differs from every present summary, and the first evaluation
 * under the new model is therefore always retained rather than suppressed.
 *
 * Counts are deliberately excluded. An extra quiet event changes a count
 * without changing what the window MEANS, and including it would approach one
 * row per poll on a busy tenant. A withheld payload already shows up as a
 * status and reason change.
 */
function auditEvidenceSignature(summary: TenantAuditEvidenceSummary | undefined) {
  if (!summary || typeof summary !== 'object') return 'LEGACY_ABSENT'
  return { status: summary.status, reason: summary.reason, complete: summary.windowComplete }
}

/**
 * Observed-finding identity: the stable key and the classification of each
 * finding, sorted, with no timestamp and no raw payload. This is what makes a
 * changed set of findings — or the same label at a different severity —
 * survive deduplication even when the overall status and freshness match.
 * Bounded: audit findings are capped at three and the remainder are one per
 * registry collector plus a fixed few.
 */
function findingSignature(attention: unknown) {
  if (!Array.isArray(attention)) return 'LEGACY_ABSENT'
  return attention
    .map((item) => {
      const finding = item as { key?: unknown; severity?: unknown }
      return `${String(finding?.key)}\u0000${String(finding?.severity)}`
    })
    .sort()
}

/**
 * The semantic identity of one evaluation, for history deduplication only.
 *
 * It EXCLUDES the assessment clock, so a poll that changed nothing writes no
 * row. It INCLUDES the health model version, audit-window completeness and
 * every observed finding's identity and classification, so a changed meaning
 * behind an unchanged status is not swallowed.
 */
export function healthHistorySignature(input: {
  healthModelVersion: number
  auditEvidence: TenantAuditEvidenceSummary | undefined
  attention: unknown
  syncFreshness: TenantSyncFreshness
}) {
  return JSON.stringify({
    version: input.healthModelVersion,
    audit: auditEvidenceSignature(input.auditEvidence),
    findings: findingSignature(input.attention),
    services: freshnessSignature(input.syncFreshness),
  })
}

/** The same identity, recovered from a previously saved snapshot row. Returns
 *  null when the saved payload cannot supply one, which never compares equal to
 *  a current signature and therefore never suppresses a write. */
export function savedHealthHistorySignature(previous: {
  payload: unknown
  healthModelVersion?: number | null
} | null): string | null {
  const payload = previous?.payload as {
    syncFreshness?: TenantSyncFreshness
    auditEvidence?: TenantAuditEvidenceSummary
    attention?: unknown
    healthModelVersion?: number
  } | null | undefined
  if (!payload?.syncFreshness) return null
  const version = previous?.healthModelVersion ?? payload.healthModelVersion
  if (typeof version !== 'number') return null
  return healthHistorySignature({
    healthModelVersion: version,
    auditEvidence: payload.auditEvidence,
    attention: payload.attention,
    syncFreshness: payload.syncFreshness,
  })
}

@Injectable()
export class TenantsService {
  private readonly logger = new Logger(TenantsService.name)
  constructor(
    @Inject(PrismaService)
    private readonly prisma: PrismaService,
    @Inject(MicrosoftConsentService)
    private readonly microsoftConsent: MicrosoftConsentService,
    @Inject(NotificationsService)
    private readonly notifications: NotificationsService,
    // HAW-70: no source observation is captured, so no evaluation can be
    // served as current, until the complete historical reconciliation is
    // verified. Optional so every existing construction keeps c65467f's
    // behaviour; the module wires it in `inactive` mode.
    @Optional() @Inject(TenantHealthReconciliationGate)
    private readonly reconciliationGate: ReconciliationReadiness = INACTIVE_RECONCILIATION_GATE,
  ) {}

  getMicrosoftAccessContract() {
    return this.microsoftConsent.getAccessContract()
  }

  private parseMicrosoftTenantId(body: unknown) {
    if (!body || typeof body !== 'object') {
      throw new BadRequestException('Microsoft tenant ID is required.')
    }

    const candidate = body as Record<string, unknown>
    const microsoftTenantId =
      typeof candidate.microsoftTenantId === 'string'
        ? candidate.microsoftTenantId.trim().toLowerCase()
        : ''

    if (!MICROSOFT_TENANT_ID_PATTERN.test(microsoftTenantId)) {
      throw new BadRequestException('Enter a valid Microsoft tenant ID.')
    }

    return microsoftTenantId
  }

  private parseCreateTenant(body: unknown) {
    const microsoftTenantId = this.parseMicrosoftTenantId(body)
    const candidate = body as Record<string, unknown>
    const connectionMode =
      candidate.connectionMode === 'CUSTOMER_MANAGED'
        ? 'CUSTOMER_MANAGED'
        : 'HAWKVIEW_MANAGED'
    const clientId =
      typeof candidate.clientId === 'string'
        ? candidate.clientId.trim().toLowerCase()
        : ''
    const clientSecret =
      typeof candidate.clientSecret === 'string'
        ? candidate.clientSecret.trim()
        : ''

    if (connectionMode === 'CUSTOMER_MANAGED') {
      if (!MICROSOFT_TENANT_ID_PATTERN.test(clientId)) {
        throw new BadRequestException(
          'Enter a valid customer-managed Microsoft application ID.'
        )
      }
      if (clientSecret.length < 16 || clientSecret.length > 2048) {
        throw new BadRequestException(
          'Enter a valid customer-managed Microsoft client secret.'
        )
      }
    }
    return { microsoftTenantId, connectionMode, clientId, clientSecret }
  }

  private async getAccessibleOrganizationIds(identity: AuthenticatedIdentity) {
    const user = await this.prisma.user.findUnique({
      where: { authProviderUserId: identity.subject },
      select: {
        disabledAt: true,
        memberships: {
          where: {
            status: 'ACTIVE',
            organization: { status: 'ACTIVE' },
          },
          select: { organizationId: true },
        },
      },
    })

    if (!user) {
      throw new ForbiddenException(
        'Complete HawkView account setup before accessing tenants.'
      )
    }
    if (user.disabledAt) {
      throw new ForbiddenException('This HawkView account is disabled.')
    }

    return user.memberships.map((membership) => membership.organizationId)
  }

  private async getOrganizationIdsForRoles(
    identity: AuthenticatedIdentity,
    roles: readonly MembershipRole[],
    action: string,
    requireCompletedOrganizationOnboarding = false,
  ) {
    const user = await this.prisma.user.findUnique({
      where: { authProviderUserId: identity.subject },
      select: {
        disabledAt: true,
        memberships: {
          where: {
            status: 'ACTIVE',
            role: { in: [...roles] },
            organization: { status: 'ACTIVE' },
          },
          select: {
            organizationId: true,
            organization: { select: { onboardingCompletedAt: true } },
          },
        },
      },
    })

    if (!user) {
      throw new ForbiddenException(
        `Complete HawkView account setup before ${action}.`
      )
    }
    if (user.disabledAt) {
      throw new ForbiddenException('This HawkView account is disabled.')
    }

    const eligibleMemberships = requireCompletedOrganizationOnboarding
      ? user.memberships.filter(
          (membership) => membership.organization.onboardingCompletedAt !== null,
        )
      : user.memberships
    if (
      requireCompletedOrganizationOnboarding &&
      user.memberships.length > 0 &&
      eligibleMemberships.length === 0
    ) {
      throw new ForbiddenException(
        'Complete MSP organization setup before onboarding tenants.',
      )
    }
    return eligibleMemberships.map((membership) => membership.organizationId)
  }

  private getTenantDeletionOrganizationIds(identity: AuthenticatedIdentity) {
    return this.getOrganizationIdsForRoles(
      identity,
      TENANT_DELETION_ROLES,
      'removing tenants'
    )
  }

  private getTenantOnboardingOrganizationIds(identity: AuthenticatedIdentity) {
    return this.getOrganizationIdsForRoles(
      identity,
      TENANT_ONBOARDING_ROLES,
      'onboarding tenants',
      true,
    )
  }

  private async getTenantOnboardingActor(identity: AuthenticatedIdentity) {
    const user = await this.prisma.user.findUnique({
      where: { authProviderUserId: identity.subject },
      select: { id: true, disabledAt: true },
    })
    if (!user || user.disabledAt) {
      throw new ForbiddenException('This HawkView account cannot onboard tenants.')
    }
    return user.id
  }

  private async recordConsentAttempt(input: {
    identity: AuthenticatedIdentity
    organizationId: string
    customerTenantId?: string
    flow: 'DISCOVER_TENANT' | 'EXISTING_TENANT' | 'EXCHANGE_READ_ONLY'
    stateHash: string
    expiresAt: Date
  }) {
    const initiatedByUserId = await this.getTenantOnboardingActor(input.identity)
    await this.prisma.microsoftConsentAttempt.create({
      data: {
        organizationId: input.organizationId,
        customerTenantId: input.customerTenantId,
        initiatedByUserId,
        flow: input.flow,
        stateHash: input.stateHash,
        expiresAt: input.expiresAt,
      },
    })
  }

  private mapTenant(tenant: {
    id: string
    microsoftTenantId: string
    displayName: string | null
    primaryDomain: string | null
    status: string
    organization: { id: string; name: string; slug: string }
    connection: {
      connectionMode: string
      status: string
      consentedPermissions: string[]
      lastVerifiedAt: Date | null
      lastErrorCode: string | null
      onboardingCompletedAt?: Date | null
    } | null
    tenantLicenses: Array<{ enabledUnits: number; servicePlans?: unknown }>
    syncStates: Array<{
      resourceType: string
      status: string
      lastAttemptAt: Date | null
      lastSuccessfulAt: Date | null
      lastErrorCode: string | null
      lastErrorMessage: string | null
      consecutiveFailures: number
    }>
    entraSnapshots: Array<{
      resourceType: SyncResourceType
      payload: unknown
      observedAt: Date
    }>
    collectionFieldStates?: Array<{
      fieldKey: string
      state: string
      reasonCode: string | null
    }>
    m365ActivitySubscriptions: Array<{
      contentType: string
      status: string
      lastStartRequestedAt: Date | null
      lastVerifiedAt: Date | null
      lastSuccessfulPollAt: Date | null
      lastError: string | null
    }>
  },
  /**
   * The audit read backing this evaluation, or `null` when this path performed
   * no read. Required, not defaulted: every one of the seven call sites has to
   * say which it is, so a path that reads nothing cannot drift into looking
   * like a complete empty window.
   */
  auditEvidence: AuditEvidenceForTenant | null,
  /** The ONE captured assessment time for this request. */
  now: Date) {
    // Observations carry a `payloadWithheld` flag the finding derivation has no
    // field for; a withheld payload yields null `initiatedBy`/`targetResources`
    // there, and the summary below records that the window is not complete, so
    // what was seen still surfaces while the evaluation cannot read clean.
    const auditEvents: TenantAuditEvent[] = (auditEvidence?.observations ?? []).map((observation) => ({
      microsoftAuditId: observation.microsoftAuditId,
      eventDateTime: observation.eventDateTime,
      activityDisplayName: observation.activityDisplayName,
      category: observation.category,
      operationType: observation.operationType,
      result: observation.result,
      initiatedBy: observation.initiatedBy,
      targetResources: observation.targetResources,
    }))
    const auditEvidenceSummary: TenantAuditEvidenceSummary = auditEvidence
      ? {
          status: auditEvidence.status,
          reason: auditEvidence.reason,
          // Recomputed by `deriveTenantHealth` from the status, reason and
          // withheld count; supplied here only so the shape is complete.
          windowComplete: false,
          observedCount: auditEvidence.observations.length,
          withheldPayloads: auditEvidence.withheldPayloads,
          assessedAt: now.toISOString(),
        }
      : unreadTenantAuditEvidence(now)
    const secureScoreDetails = getMicrosoftSecureScoreDetails(
      tenant.entraSnapshots.find((snapshot) => snapshot.resourceType === SyncResourceType.SECURE_SCORES),
      tenant.syncStates.find((state) => state.resourceType === SyncResourceType.SECURE_SCORES)?.lastSuccessfulAt,
    )
    const requiredPermissions = this.microsoftConsent.getRequiredPermissions()
    const consentedPermissions = tenant.connection?.consentedPermissions ?? []
    const connectionStatus = tenant.connection?.status ?? null
    const missingPermissions = requiredPermissions
      .map((permission) => permission.name)
      .filter((permission) => !consentedPermissions.includes(permission))
    const accessContract = this.microsoftConsent.getAccessContract()
    const missingRequiredPermissions = accessContract.connectionRequiredPermissions
      .filter((permission) => !consentedPermissions.includes(permission))
    const missingNonConnectionPermissions = missingPermissions
      .filter((permission) => !missingRequiredPermissions.includes(permission))
    // Before the access contract, any missing one-click capability grant was
    // persisted as a connection-wide ERROR. Interpret only that legacy error
    // as active when the actual connection baseline is present; other ERROR
    // causes remain disconnected and the database is not mutated on a read.
    const effectiveConnectionStatus = effectiveMicrosoftConnectionStatus(
      connectionStatus,
      tenant.connection?.lastErrorCode ?? null,
      missingRequiredPermissions,
    )
    const legacyOptionalPermissionError =
      connectionStatus === 'ERROR' && effectiveConnectionStatus === 'ACTIVE'
    const effectiveStatus =
      effectiveConnectionStatus === 'ERROR' || effectiveConnectionStatus === 'REVOKED'
        ? 'disconnected'
        : effectiveConnectionStatus === 'PENDING_CONSENT'
          ? 'pending'
          : tenant.status.toLowerCase()
    const usageProjectionEvidence = (fieldKey: string): MicrosoftUsageSourceProjectionEvidence => {
      const field = tenant.collectionFieldStates?.find((candidate) => candidate.fieldKey === fieldKey)
      if (!field) {
        return { state: 'UNVERIFIED_LEGACY', reasonCode: 'USAGE_PROJECTION_NOT_DURABLY_VERIFIED' }
      }
      if (field.state === 'AVAILABLE' && field.reasonCode === null) {
        return { state: 'AUTHORITATIVE_COMPLETE', reasonCode: null }
      }
      if (field.reasonCode === 'USAGE_PROJECTION_NOT_DURABLY_VERIFIED') {
        return { state: 'UNVERIFIED_LEGACY', reasonCode: field.reasonCode }
      }
      if (field.reasonCode === 'USAGE_PROJECTION_EVIDENCE_INCOMPLETE') {
        return { state: 'PARTIAL', reasonCode: field.reasonCode }
      }
      return { state: 'REJECTED', reasonCode: 'USAGE_PROJECTION_EVIDENCE_INVALID' }
    }
    const collectionReadiness = deriveCollectionReadiness({
      // The same captured time the audit window, freshness and health use.
      now,
      connectionStatus: effectiveConnectionStatus,
      connectionVerifiedAt: tenant.connection?.lastVerifiedAt,
      consentedPermissions,
      syncStates: tenant.syncStates,
      subscriptions: tenant.m365ActivitySubscriptions,
      // Existing rows deliberately remain null until a successful authoritative
      // LICENSES collection writes service plans.  Do not turn that absence
      // into a deceptive authoritative empty inventory.
      licenseServicePlans: collectedLicenseServicePlans(tenant.tenantLicenses),
      sharePointUsageProjectionEvidence: usageProjectionEvidence('sharepoint.usage-projection'),
      oneDriveUsageProjectionEvidence: usageProjectionEvidence('onedrive.usage-projection'),
      evidenceSnapshots: tenant.entraSnapshots,
    })
    const readinessResourceTypes = (readinessState: 'NOT_LICENSED' | 'UNSUPPORTED') => collectionReadiness.workloads
      .flatMap((workload) => [
        ...(workload.state === readinessState ? (workload.components?.map((component) => component.key) ?? []) : []),
        ...(workload.datasets?.filter((dataset) => dataset.state === readinessState).flatMap((dataset) => dataset.resourceTypes) ?? []),
      ])
      .filter((key) => !['LICENSE_APPLICABILITY', 'PERMISSION_GRANT'].includes(key))
    const notApplicableResourceTypes = readinessResourceTypes('NOT_LICENSED')
    const unsupportedResourceTypes = readinessResourceTypes('UNSUPPORTED')
    const syncFreshness = deriveTenantSyncFreshness(
      tenant.syncStates, now,
      [...notApplicableResourceTypes, ...unsupportedResourceTypes],
      { notLicensed: notApplicableResourceTypes, unsupported: unsupportedResourceTypes },
    )
    const health = deriveTenantHealth({
      tenantId: tenant.id,
      effectiveStatus,
      connectionStatus: effectiveConnectionStatus,
      connectionLastVerifiedAt: tenant.connection?.lastVerifiedAt ?? null,
      missingPermissions: missingRequiredPermissions,
      syncStates: tenant.syncStates,
      authSnapshot: tenant.entraSnapshots.find((snapshot) => snapshot.resourceType === SyncResourceType.AUTH_REGISTRATIONS) ?? null,
      riskyIdentityCount: collectionReadiness.evidence.riskyIdentities.count,
      microsoftRiskSummary: collectionReadiness.evidence.riskyIdentities.microsoftRiskSummary,
      signInEvidence: collectionReadiness.evidence.signIns,
      auditEvents,
      auditEvidence: auditEvidenceSummary,
      notApplicableResourceTypes,
      unsupportedResourceTypes,
      now,
    })

    return {
      id: tenant.id,
      name:
        tenant.displayName ??
        `Microsoft tenant ${tenant.microsoftTenantId.slice(0, 8)}`,
      microsoftTenantId: tenant.microsoftTenantId,
      provider: 'microsoft' as const,
      domain: tenant.primaryDomain,
      status: effectiveStatus,
      connectionStatus:
        effectiveConnectionStatus?.toLowerCase().replaceAll('_', '-') ?? null,
      connectionMode:
        tenant.connection?.connectionMode === 'CUSTOMER_MANAGED'
          ? 'customer-managed'
          : 'hawkview-managed',
      onboarding: {
        complete: Boolean(tenant.connection?.onboardingCompletedAt),
        completedAt: tenant.connection?.onboardingCompletedAt?.toISOString() ?? null,
        resumeUrl: `/tenants/${tenant.id}/onboarding`,
      },
      lastSync:
        tenant.syncStates
          .map((state) => state.lastSuccessfulAt)
          .filter((date): date is Date => Boolean(date))
          .sort((a, b) => b.getTime() - a.getTime())[0]
          ?.toISOString() ?? null,
      requiredPermissions,
      consentedPermissions,
      // Compatibility: missingPermissions remains the complete set of scopes
      // offered by one-click consent. Connection/health gates use the two
      // explicit fields below and never infer global failure from this list.
      missingPermissions,
      missingRequiredPermissions,
      missingNonConnectionPermissions,
      connectionErrorCode: legacyOptionalPermissionError
        ? null
        : tenant.connection?.lastErrorCode ?? null,
      secureScore: secureScoreDetails.percentage,
      secureScoreDetails,
      ...health,
      // Service-level freshness is additive. The legacy lastSync remains for
      // callers that have not yet moved to the per-service contract.
      syncFreshness,
      // Readiness is deliberately derived from durable per-resource outcomes.
      // It is not an OAuth or scheduler-success proxy and makes no Microsoft
      // request while listing tenants.
      collectionReadiness,
      // The named object is the versioned API contract.  The spread above
      // intentionally preserves legacy healthScore/mfaCoverage/attention.
      tenantHealth: health,
      licenseCount:
        tenant.tenantLicenses.length > 0
          ? tenant.tenantLicenses.reduce(
              (total, license) => total + license.enabledUnits,
              0
            )
          : null,
      organization: tenant.organization,
    }
  }

  private async directoryControlTenant(identity: AuthenticatedIdentity, customerTenantId: string) {
    const organizationIds = await this.getOrganizationIdsForRoles(identity, TENANT_DELETION_ROLES, 'controlling directory collection')
    const tenant = await this.prisma.customerTenant.findFirst({
      where: { id: customerTenantId, organizationId: { in: organizationIds } },
      select: { id: true, organizationId: true, microsoftTenantId: true },
    })
    if (!tenant) throw new NotFoundException('Customer tenant was not found.')
    return { customerTenantId: tenant.id, organizationId: tenant.organizationId, microsoftTenantId: tenant.microsoftTenantId }
  }

  async getDirectoryRoleControlForIdentity(identity: AuthenticatedIdentity, customerTenantId: string) {
    const who = await this.directoryControlTenant(identity, customerTenantId)
    const result = await readDirectoryRoleControl(this.prisma, who)
    if (result.status !== 'current') throw new ConflictException('Managed directory collection control is unavailable.')
    return { enabled: result.enabled, expected: result.expected }
  }

  async setDirectoryRoleControlForIdentity(identity: AuthenticatedIdentity, customerTenantId: string, body: unknown) {
    const who = await this.directoryControlTenant(identity, customerTenantId)
    if (!body || typeof body !== 'object' || typeof (body as { enabled?: unknown }).enabled !== 'boolean') {
      throw new BadRequestException('Supply enabled and the expected directory control context.')
    }
    const action = body as { enabled: boolean; expected?: unknown }
    let expected
    try { expected = directoryControlExpectation(action.expected) }
    catch { throw new BadRequestException('The expected directory control context is invalid.') }
    const result = await setDirectoryRoleControl(this.prisma, who, expected, action.enabled)
    if (result.status !== 'applied') throw new ConflictException({ code: result.reason, message: 'The directory collection context changed or is unavailable.' })
    return { enabled: result.enabled, expected: result.expected }
  }

  async verifyConnectionForIdentity(
    identity: AuthenticatedIdentity,
    customerTenantId: string
  ) {
    const organizationIds = await this.getTenantOnboardingOrganizationIds(identity)
    const tenant = await this.prisma.customerTenant.findFirst({
      where: {
        id: customerTenantId,
        organizationId: { in: organizationIds },
      },
      select: {
        id: true,
        organizationId: true,
        microsoftTenantId: true,
        connection: {
          select: {
            connectionMode: true,
            clientId: true,
            credentialReference: true,
            consentedPermissions: true,
          },
        },
      },
    })

    if (!tenant?.connection) {
      throw new NotFoundException('Customer tenant connection was not found.')
    }

    if (tenant.connection.connectionMode === 'CUSTOMER_MANAGED') {
      const captured = await captureCustomerConnectionVerification(this.prisma, {
        customerTenantId: tenant.id, organizationId: tenant.organizationId, microsoftTenantId: tenant.microsoftTenantId,
      })
      if (!captured) {
        throw new ServiceUnavailableException({ code: 'CUSTOMER_CONNECTION_VERIFICATION_UNAVAILABLE', message: 'This customer connection is unavailable for verification.' })
      }
      let result: CustomerVerificationPublication
      try {
        const verification = await this.microsoftConsent.verifyConnectedTenant({
          microsoftTenantId: captured.tenant.microsoftTenantId,
          connectionMode: 'CUSTOMER_MANAGED',
          clientId: captured.connection.clientId,
          credentialReference: captured.connection.credentialReference,
        })
        result = { outcome: 'verified', ...verification }
      } catch (error) {
        if (error instanceof CustomerVerificationCredentialsUnavailable) throw error
        result = { outcome: 'failed', message: error instanceof Error ? error.message : 'Microsoft tenant verification failed.' }
      }
      // Publication, commit, response-read and mapping failures never become a second provider verdict.
      let published: { connected: boolean }
      try {
        published = await publishCustomerConnectionVerification(this.prisma, captured, result)
      } catch (error) {
        if (error instanceof CustomerConnectionVerificationSuperseded) {
          throw new ConflictException({ code: 'CONNECTION_VERIFICATION_SUPERSEDED', message: 'The connection changed during verification.' })
        }
        throw error
      }
      if (result.outcome === 'failed') {
        throw new BadGatewayException(
          'HawkView could not access this Microsoft tenant. Reauthorize the connection or remove the tenant.'
        )
      }
      // VERIFICATION-1 of 7 mapper calls. No audit read happens on this path, so
      // the mapper is told so explicitly: the evaluation reports an UNREAD window
      // rather than inferring a complete one from an empty event list. No
      // provider, verification or reconnect semantics change.
      return { tenant: await this.captureThenServe(
        { organizationId: captured.tenant.organizationId, customerTenantId: captured.tenant.id },
        null, new Date()), connected: published.connected }
    }

    const capture = await captureConnectionVerification(this.prisma, {
      customerTenantId: tenant.id,
      organizationId: tenant.organizationId,
      microsoftTenantId: tenant.microsoftTenantId,
    })
    if (capture.status !== 'captured') {
      throw new ServiceUnavailableException({ code: capture.reason, message: 'This connection cannot be verified with captured authority.' })
    }
    let result: VerificationPublication
    try {
      const verification = await this.microsoftConsent.verifyCapturedConnectedTenant({
        microsoftTenantId: tenant.microsoftTenantId,
        authority: capture.context.authority,
      })
      result = { outcome: 'verified', ...verification }
    } catch (error) {
      if (error instanceof CapturedVerificationCredentialsUnavailable) throw error
      result = { outcome: 'failed', message: error instanceof Error ? error.message : 'Microsoft tenant verification failed.' }
    }
    // Publication/commit/read errors are not provider failures. Never compensate
    // an uncertain or successful transaction with another authority write.
    const published = await publishConnectionVerification(this.prisma, capture.context, result)
    if (published.status !== 'applied') {
      throw new ConflictException({ code: 'CONNECTION_VERIFICATION_SUPERSEDED', message: 'The connection changed during verification.' })
    }
    if (result.outcome === 'failed') {
      throw new BadGatewayException(
        'HawkView could not access this Microsoft tenant. Reauthorize the connection or remove the tenant.'
      )
    }
    // VERIFICATION-2 of 7 mapper calls. No audit read happens on this path, so
    // the mapper is told so explicitly: the evaluation reports an UNREAD window
    // rather than inferring a complete one from an empty event list. No
    // provider, verification or reconnect semantics change.
    return { tenant: await this.captureThenServe(
      { organizationId: tenant.organizationId, customerTenantId: tenant.id },
      null, new Date()), connected: published.connected }
  }

  private tenantSelect() {
    return {
      id: true,
      microsoftTenantId: true,
      displayName: true,
      primaryDomain: true,
      status: true,
      organization: { select: { id: true, name: true, slug: true } },
      tenantLicenses: { select: { enabledUnits: true, servicePlans: true } },
      syncStates: {
        select: {
          resourceType: true,
          status: true,
          lastAttemptAt: true,
          lastSuccessfulAt: true,
          lastErrorCode: true,
          lastErrorMessage: true,
          consecutiveFailures: true,
        },
      },
      entraSnapshots: {
        where: {
          resourceType: {
            in: [
              SyncResourceType.AUTH_REGISTRATIONS,
              SyncResourceType.SECURE_SCORES,
              SyncResourceType.RISKY_USERS,
              SyncResourceType.CONDITIONAL_ACCESS,
              SyncResourceType.SECURITY_DEFAULTS,
            ] as SyncResourceType[],
          },
        },
        orderBy: { observedAt: 'desc' as const },
        select: { resourceType: true, payload: true, observedAt: true },
      },
      collectionFieldStates: {
        where: {
          fieldKey: {
            in: ['sharepoint.usage-projection', 'onedrive.usage-projection'] as string[],
          },
        },
        select: { fieldKey: true, state: true, reasonCode: true },
      },
      connection: {
        select: {
          connectionMode: true,
          status: true,
          consentedPermissions: true,
          lastVerifiedAt: true,
          lastErrorCode: true,
          onboardingCompletedAt: true,
        },
      },
      m365ActivitySubscriptions: {
        select: {
          contentType: true,
          status: true,
          lastStartRequestedAt: true,
          lastVerifiedAt: true,
          lastSuccessfulPollAt: true,
          lastError: true,
        },
      },
    } as const satisfies Prisma.CustomerTenantSelect
  }

  /**
   * The storage boundary for the qualified audit-evidence reader: the installed
   * Prisma raw path, which is exactly what the registered physical witness
   * executes. The statement and its bound values come from the reader
   * unchanged — nothing is interpolated here, no extra limit or ordering is
   * added, and no tenant is looked up on this path.
   */
  private auditEvidenceStore(): AuditEvidenceStore {
    return {
      query: (sql, params) => this.prisma.$queryRawUnsafe<unknown[]>(sql, ...params),
    }
  }

  /**
   * The storage boundary for the saved-health publication protocol.
   *
   * The authority statements are the installed Prisma raw path, exactly as the
   * audit reader uses it, and come from `tenant-health-source-publication.ts`
   * unchanged: nothing is interpolated, added or reordered here. The history
   * row itself stays on the Prisma model API inside the same transaction, so
   * the existing synthetic witnesses that measure the history read and write --
   * and how many of each are in flight at once -- keep measuring them.
   *
   * `latestTagged` is the version-aware replacement for the previous
   * `orderBy: { evaluatedAt: 'desc' }`: tagged rows of the given incarnation
   * only, ordered by observation sequence. `candidate` is bound once per
   * evaluation so the recorded row cannot drift from the one that was judged.
   */
  private healthPublicationStore(
    scope: { organizationId: string; customerTenantId: string },
    candidate: {
      healthModelVersion: number
      overallStatus: string
      payload: Prisma.InputJsonValue
      evaluatedAt: Date
    },
  ): HealthPublicationStore {
    type RawClient = { $queryRawUnsafe<Row>(sql: string, ...values: unknown[]): Promise<Row> }
    type SnapshotClient = Pick<PrismaService, 'tenantHealthSnapshot'>
    const query = (client: RawClient): HealthPublicationQuery['query'] =>
      (sql, params) => client.$queryRawUnsafe<unknown[]>(sql, ...params) as Promise<never[]>
    const bind = (client: RawClient & SnapshotClient): HealthPublicationTx => ({
      query: query(client),
      // The snapshot the authority CURRENTLY points at, matched on EVERY
      // component of the exact pointer. Any mismatch returns null, which
      // publishes rather than suppresses.
      pointed: async (pointer) => client.tenantHealthSnapshot.findFirst({
        where: {
          id: pointer.snapshotId,
          organizationId: scope.organizationId,
          customerTenantId: scope.customerTenantId,
          sourceIncarnation: pointer.incarnation,
          sourceRevision: pointer.sourceRevision,
          observationSequence: pointer.observationSequence,
        },
        select: { overallStatus: true, evaluatedAt: true, payload: true, healthModelVersion: true },
      }),
      // The newest row of the same class, used ONLY to bound repeated identical
      // non-current evidence. Untagged rows carry no sequence, so they order by
      // their creation clock -- acceptable because this never establishes
      // currency, only whether the same untrusted observation was already
      // recorded.
      latestOfClass: async (tag) => client.tenantHealthSnapshot.findFirst({
        where: {
          organizationId: scope.organizationId,
          customerTenantId: scope.customerTenantId,
          ...(tag === null
            ? { sourceIncarnation: null }
            : { sourceIncarnation: tag.incarnation, sourceRevision: tag.sourceRevision }),
        },
        orderBy: tag === null ? { createdAt: 'desc' } : { observationSequence: 'desc' },
        select: { overallStatus: true, evaluatedAt: true, payload: true, healthModelVersion: true },
      }),
      record: async (tag) => (await client.tenantHealthSnapshot.create({
        data: {
          organizationId: scope.organizationId,
          customerTenantId: scope.customerTenantId,
          healthModelVersion: candidate.healthModelVersion,
          overallStatus: candidate.overallStatus,
          payload: candidate.payload,
          evaluatedAt: candidate.evaluatedAt,
          sourceIncarnation: tag?.incarnation ?? null,
          sourceRevision: tag === null ? null : tag.sourceRevision,
          observationSequence: tag === null ? null : tag.observationSequence,
        },
        select: { id: true },
      })).id,
    })
    return {
      query: query(this.prisma),
      transaction: (work) => this.prisma.$transaction(
        (transaction) => work(bind(transaction as unknown as RawClient & SnapshotClient))),
    }
  }

  /**
   * Map one already-read audit page onto its exact tenants and persist each
   * resulting snapshot, then return so the generator may acquire the next page.
   *
   * History work is bounded by the page, never by the fleet: at most one
   * page-worth of snapshot read/write pairs is ever in flight, which replaces
   * the previous unbounded `Promise.all` over every authorized tenant. Results
   * are written into `mapped` by ABSOLUTE index, so the response keeps the
   * tenant query's order whatever order these settle in.
   */
  private async mapAuditEvidencePage(
    tenants: readonly Parameters<typeof this.mapTenant>[0][],
    mapped: Array<TenantFleetSlot<ServedHealthRow<ReturnType<typeof this.mapTenant>>>>,
    page: readonly AuditEvidenceForTenant[],
    offset: number,
    assessmentAt: Date,
    observations: ReadonlyMap<string, SourceObservation>,
  ) {
    await Promise.all(page.map(async (evidence, index) => {
      const position = offset + index
      const tenant = tenants[position]
      if (!tenant) return
      // The reader returns one entry per requested scope, in request order.
      // Check the pair anyway: a mismatch must make THIS tenant unread, and
      // must never hand it another tenant's evidence.
      const matched =
        evidence.scope.organizationId === tenant.organization.id &&
        evidence.scope.customerTenantId === tenant.id
      // Assigned AFTER publication, so the stored row is the SERVED projection.
      // Storing the calculated row first and persisting afterwards is exactly
      // how the response came to ignore the publication outcome.
      mapped[position] = await this.serveTenant(tenant, matched ? evidence : {
        scope: { organizationId: tenant.organization.id, customerTenantId: tenant.id },
        status: 'UNREAD', reason: 'SCOPE_MISMATCH',
        observations: [], capReached: false, withheldPayloads: 0,
      }, assessmentAt, observations.get(sourceObservationKey({
        organizationId: tenant.organization.id, customerTenantId: tenant.id,
      })) ?? null)
    }))
  }

  /**
   * The fleet as one array: the `{ tenants }` the route used to return, kept
   * as the in-process entrypoint and as the parity oracle for the HTTP reply.
   */
  async listForIdentity(identity: AuthenticatedIdentity, internals: { now?: () => Date } = {}) {
    const collector = new TenantFleetCollector<ServedHealthRow<ReturnType<typeof this.mapTenant>>>()
    await this.traverseFleet(identity, internals, collector)
    return { tenants: collector.rows }
  }

  /**
   * GET /api/tenants: the same traversal, each served row handed to `sink` as
   * soon as its page has settled, instead of the whole fleet being held until
   * the end. There is deliberately no `internals`: the route hands over the
   * authenticated identity and an output, never a clock or any other input.
   */
  async serveFleetForIdentity(
    identity: AuthenticatedIdentity,
    sink: TenantFleetSink<ServedHealthRow<ReturnType<typeof this.mapTenant>>>,
  ) {
    await this.traverseFleet(identity, {}, sink)
  }

  /**
   * ONE TRAVERSAL for both entrypoints. Rows reach `sink` exactly once, in the
   * tenant query's order; see `TenantFleetEmission` for when. Every read and
   * every publication it awaits completes before this returns, whatever the
   * sink does (a page that rejects can leave stragglers publishing, as before),
   * and a sink failure is thrown only then.
   */
  private async traverseFleet(
    identity: AuthenticatedIdentity,
    internals: { now?: () => Date },
    sink: TenantFleetSink<ServedHealthRow<ReturnType<typeof this.mapTenant>>>,
  ) {
    const organizationIds = await this.getAccessibleOrganizationIds(identity)
    if (organizationIds.length === 0) return

    // ONE statement, BEFORE the tenant read, allocating one observation per
    // authorized scope and capturing each effective source version. It has to
    // precede the read it describes: a version captured afterwards cannot
    // distinguish "the sources did not move" from "the sources moved while I
    // was reading them". Scoped by organization because the tenant ids are
    // exactly what the following read produces, and kept to one statement so a
    // fleet-sized request does not pay a per-tenant round trip.
    //
    // A capture failure must not make the tenant list unavailable. Every scope
    // then publishes as untagged untrusted history, which is the same outcome
    // as a scope with no authority row. Before the HAW-70 reconciliation is
    // verified nothing is captured at all, with the same outcome: decided
    // BEFORE capture, so no pre-reconciliation observation can become current.
    let observations: ReadonlyMap<string, SourceObservation> = new Map()
    try {
      if (await this.reconciliationGate.ready()) {
        observations = await captureSourceObservations({
          query: (sql, params) => this.prisma.$queryRawUnsafe<unknown[]>(sql, ...params) as Promise<never[]>,
        }, organizationIds)
      }
    } catch (error) {
      this.logger.warn(`Tenant health source observation capture was unusable: ${
        error instanceof Error ? error.message : 'unknown error'}`)
    }

    const tenants = await this.prisma.customerTenant.findMany({
      where: { organizationId: { in: organizationIds } },
      orderBy: [{ displayName: 'asc' }, { microsoftTenantId: 'asc' }],
      select: this.tenantSelect(),
    })

    // ONE trusted internal assessment time for the whole request. Event
    // recency, saved retention, collection readiness, sync freshness and health
    // evaluation are independent rules evaluated against this single value, and
    // HTTP callers never supply the clock.
    const assessmentAt = internals.now?.() ?? new Date()

    // Exact pairs, built only from the tenants the authorized query actually
    // returned and each paired with its OWN selected organization id. This is
    // deliberately not the cross-product of the accessible organizations and
    // the tenant ids, which is what the previous workspace-wide read used.
    const scopes: AuditEvidenceScope[] = tenants.map((tenant) => ({
      organizationId: tenant.organization.id,
      customerTenantId: tenant.id,
    }))

    const mapped: Array<TenantFleetSlot<ServedHealthRow<ReturnType<typeof this.mapTenant>>>> =
      new Array(tenants.length)
    const emission = new TenantFleetEmission(mapped, sink)
    // No authorized tenants means no audit query at all.
    if (scopes.length > 0) {
      const metrics = newAuditEvidenceReadMetrics()
      let offset = 0
      try {
        // One bounded page in flight at a time. Each page is consumed — mapped
        // and persisted — before the generator issues the next read, and no
        // reference to its raw observations is kept afterwards, so the fleet's
        // events are never accumulated.
        for await (const page of readTenantAuditEvidencePages(
          this.auditEvidenceStore(), scopes, assessmentAt, metrics,
        )) {
          // Held while the page settles. A page that rejects stays held: its
          // stragglers may still assign, so its rows are read only at the end.
          emission.hold()
          await this.mapAuditEvidencePage(tenants, mapped, page.tenants, offset, assessmentAt,
            observations)
          emission.release()
          offset += page.tenants.length
        }
      } catch (error) {
        // A rejected request (not a rejected query: the reader already turns a
        // storage failure into UNREAD per scope) must not make the tenant list
        // unavailable. Only the fixed code is logged; no source error text,
        // statement or payload is recorded or returned.
        this.logger.warn(`Tenant audit evidence read was unusable: ${
          error instanceof AuditEvidenceRequestError ? error.code : 'READ_UNAVAILABLE'}`)
      }
    }

    // Every authorized tenant is preserved in the response in query order. A
    // tenant the traversal did not cover is mapped with NO audit read rather
    // than dropped or left as a hole; coverage is never inferred.
    for (let index = 0; index < tenants.length; index += 1) {
      if (mapped[index]) continue
      const tenant = tenants[index]!
      mapped[index] = await this.serveTenant(tenant, null, assessmentAt,
        observations.get(sourceObservationKey({
          organizationId: tenant.organization.id, customerTenantId: tenant.id,
        })) ?? null)
      emission.advance()
    }

    emission.finish()
  }

  /** The raw read boundary the observation captures use. */
  private publicationQuery(): HealthPublicationQuery {
    return {
      query: (sql, params) =>
        this.prisma.$queryRawUnsafe<unknown[]>(sql, ...params) as Promise<never[]>,
    }
  }

  /**
   * Capture ONE scope's observation and effective source version.
   *
   * WHERE THIS MUST BE CALLED. After the last write whose effect the
   * evaluation's inputs reflect, and before the read that produces them. On a
   * path that writes and reads in the SAME statement there is no gap, so the
   * capture goes immediately after that statement -- capturing before it would
   * make every such response report itself superseded by its own write.
   *
   * A capture failure is not a reason to fail the request: it yields null, and
   * the evaluation is then served as unconfirmed rather than as health.
   */
  private async captureOneObservation(
    scope: { organizationId: string; customerTenantId: string },
  ): Promise<SourceObservation | null> {
    try {
      // Unverified HAW-70 reconciliation: served as unconfirmed, like a capture failure.
      if (!(await this.reconciliationGate.ready())) return null
      return await captureSourceObservation(this.publicationQuery(), scope)
    } catch (error) {
      this.logger.warn(`Tenant health source observation capture was unusable: ${
        error instanceof Error ? error.message : 'unknown error'}`)
      return null
    }
  }

  /**
   * Evaluate, publish and SERVE one tenant.
   *
   * Every `mapTenant` caller goes through this, which is what makes the
   * response gated by construction rather than by remembering to gate it. The
   * evaluation handed to persistence is the UNGATED one -- history records what
   * the sources said, tagged with the version it describes -- while the
   * response carries the currency verdict.
   */
  private async serveTenant(
    tenant: Parameters<typeof this.mapTenant>[0],
    audit: AuditEvidenceForTenant | null,
    now: Date,
    observation: SourceObservation | null,
  ): Promise<ServedHealthRow<ReturnType<typeof this.mapTenant>>> {
    const row = this.mapTenant(tenant, audit, now)
    const outcome = await this.persistTenantHealthSnapshot(
      tenant, row.tenantHealth, row.syncFreshness, observation)
    const served = serveTenantHealth(row.tenantHealth, tenant.id, outcome.currency)
    // BOTH REPRESENTATIONS, from ONE projection. `mapTenant` spreads the health
    // fields into the top level as well as naming them under `tenantHealth`, so
    // replacing only the nested copy left top-level `overallStatus` and
    // `legacyHealthStatus` reassuring while the nested copy said otherwise. The
    // spread order is what guarantees agreement: the row's raw health keys
    // first, then every key of the served projection over them.
    return { ...row, ...served, tenantHealth: served }
  }

  /**
   * CAPTURE, THEN READ, THEN SERVE: the single-tenant serving path.
   *
   * The ordering is the whole point and it is enforced here rather than at each
   * call site, because getting it wrong at a call site is invisible. The capture
   * must come AFTER this request's own writes -- otherwise the response reports
   * itself superseded by its own work -- and BEFORE the final read of the
   * inputs, otherwise inputs read earlier are labelled with a version that
   * already includes a later change and are served as CURRENT when they are
   * not.
   *
   * Three paths got that wrong by reading their input inside the same statement
   * that wrote it and capturing afterwards: two of them then marked the USERS
   * sync state between the read and the capture, so the version recorded
   * strictly post-dated the inputs with no concurrency at all, and the third
   * left a window in which another writer could commit between the select and
   * the capture. A write-and-select statement does NOT close that window: the
   * capture is a separate statement.
   *
   * The cost is one extra read on these paths, which are onboarding, reconnect
   * and verification rather than the tenant list.
   */
  private async captureThenServe(
    scope: { organizationId: string; customerTenantId: string },
    audit: AuditEvidenceForTenant | null,
    now: Date,
  ): Promise<ServedHealthRow<ReturnType<typeof this.mapTenant>>> {
    const observation = await this.captureOneObservation(scope)
    const tenant = await this.prisma.customerTenant.findUniqueOrThrow({
      where: { id: scope.customerTenantId },
      select: this.tenantSelect(),
    })
    return this.serveTenant(tenant, audit, now, observation)
  }

  /**
   * Write one evaluation under the source-authority protocol.
   *
   * `observation` is the source version this evaluation was computed from,
   * captured BEFORE the tenant read. A null observation means the scope has no
   * authority row, which is written as the untagged untrusted form rather than
   * silently tagged with whatever the sources look like now.
   *
   * Dedupe is unchanged in substance -- same signature, same window -- but it
   * now compares against the latest TAGGED evaluation of the current
   * incarnation, read inside the locked publication transaction. The previous
   * `orderBy: { evaluatedAt: 'desc' }` compared against whichever row carried
   * the largest derived assessment time, which is not a fact about the sources
   * and cannot order two concurrent evaluations of one tenant.
   */
  private async persistTenantHealthSnapshot(
    tenant: { id: string; microsoftTenantId: string; organization: { id: string } },
    health: ReturnType<typeof deriveTenantHealth>,
    syncFreshness: TenantSyncFreshness,
    observation: SourceObservation | null,
  ): Promise<PublicationOutcome> {
    try {
      const evaluatedAt = new Date(health.evaluatedAt)
      const currentSignature = healthHistorySignature({
        healthModelVersion: health.healthModelVersion,
        auditEvidence: health.auditEvidence,
        attention: health.attention,
        syncFreshness,
      })
      // Keep evidence history without producing a row on every tenant-list
      // poll. A changed model version, a changed audit-window completeness or
      // a changed observed finding is a changed evaluation even when the
      // overall status and the per-service freshness are identical.
      //
      // No tagged predecessor means WRITE, not suppress: an absent comparison
      // is not evidence that the evaluation is unchanged.
      const supersedes = (previous: PreviousHealthEvaluation) => {
        if (previous === null) return true
        const previousSignature = savedHealthHistorySignature(previous)
        return !(previous.overallStatus === health.overallStatus &&
          previousSignature !== null && previousSignature === currentSignature &&
          evaluatedAt.getTime() - previous.evaluatedAt.getTime() < HEALTH_HISTORY_DEDUPE_WINDOW_MS)
      }
      const scope = { organizationId: tenant.organization.id, customerTenantId: tenant.id }
      const outcome = await publishTenantHealthObservation(
        this.healthPublicationStore(scope, {
          healthModelVersion: health.healthModelVersion,
          overallStatus: health.overallStatus,
          // Preserve the existing health fields for snapshot consumers;
          // freshness is additive rather than wrapping the prior payload shape.
          payload: { ...health, syncFreshness } as unknown as Prisma.InputJsonValue,
          evaluatedAt,
        }),
        scope,
        observation,
        supersedes,
      )
      if (outcome.action === 'deduplicated' || outcome.action === 'refused') return outcome
      this.logger.debug({
        event: 'tenant_health_evaluated',
        workspaceId: tenant.organization.id,
        customerTenantId: tenant.id,
        microsoftTenantId: tenant.microsoftTenantId,
        healthModelVersion: health.healthModelVersion,
        newStatus: health.overallStatus,
        // What the protocol actually did with this evaluation. A recorded
        // outcome is history that can never become the current pointer, and
        // its reason says why.
        publication: outcome.action,
        publicationCurrent: outcome.currency.current,
        publicationReason: outcome.currency.current ? null : outcome.currency.reason,
        foldedAppends: outcome.foldedAppends.toString(),
        sourceRevision: outcome.currency.current ? outcome.currency.sourceRevision.toString() : null,
        observationSequence: outcome.currency.current
          ? outcome.currency.observationSequence.toString()
          : null,
        triggeringEvidence: {
          connection: health.connection.status,
          data: health.data.status,
          security: health.security.status,
          operations: health.operations.status,
          auditWindow: health.auditEvidence.status,
          auditReason: health.auditEvidence.reason,
        },
        serviceSyncTransitions: Object.values(syncFreshness.services).map((service) => ({
          service: service.service,
          status: service.status,
          freshnessStatus: service.freshnessStatus,
          failedCollectors: service.failedCollectors + service.permissionRequiredCollectors,
        })),
        evaluatedAt: health.evaluatedAt,
      })
      return outcome
    } catch (error) {
      // FAIL CLOSED. A publication this process could not perform is not
      // evidence that the calculated evaluation is current, so the caller
      // serves it as unconfirmed rather than as the tenant's health.
      this.logger.warn(`Tenant health snapshot persistence failed for tenant ${tenant.id}: ${error instanceof Error ? error.message : 'unknown error'}`)
      return UNAVAILABLE_PUBLICATION
    }
  }

  async createForIdentity(identity: AuthenticatedIdentity, body: unknown) {
    const input = this.parseCreateTenant(body)
    const { microsoftTenantId } = input
    const organizationIds = await this.getTenantOnboardingOrganizationIds(identity)

    if (organizationIds.length === 0) {
      throw new ForbiddenException(
        'Only an MSP Owner, Admin, or Technician can onboard a tenant.'
      )
    }
    if (organizationIds.length > 1) {
      throw new BadRequestException(
        'Choose an MSP workspace before onboarding a tenant.'
      )
    }

    const existing = await this.prisma.customerTenant.findUnique({
      where: { microsoftTenantId },
      select: {
        id: true,
        organizationId: true,
        status: true,
        connection: {
          select: {
            status: true,
            connectionMode: true,
          },
        },
      },
    })
    if (existing) {
      if (existing.organizationId !== organizationIds[0]) {
        throw new ConflictException(
          'This Microsoft tenant is already connected to HawkView.'
        )
      }
      if (
        existing.status === 'ACTIVE' ||
        existing.connection?.status === 'CONNECTED'
      ) {
        throw new ConflictException(
          'This Microsoft tenant is already connected to HawkView.'
        )
      }

      if (input.connectionMode === 'CUSTOMER_MANAGED') {
        if (existing.connection?.connectionMode !== 'CUSTOMER_MANAGED') {
          throw new ConflictException('A managed tenant cannot be replaced through customer-managed onboarding.')
        }
        const prepared =
          await this.microsoftConsent.prepareCustomerManagedConnection({
            microsoftTenantId,
            clientId: input.clientId,
            clientSecret: input.clientSecret,
            secretId: `tenant-${microsoftTenantId}-microsoft-client-secret`,
            organizationId: organizationIds[0],
            customerTenantId: existing.id,
          })
        const now = new Date()
        const tenant = await this.prisma.$transaction(async transaction => {
          await captureManagedAuthority({ $transaction: work => work(transaction) })
          const current = await transaction.$queryRawUnsafe<{ status: string }[]>(`SELECT status FROM customer_tenants
            WHERE id=$1::uuid AND organization_id=$2::uuid AND microsoft_tenant_id=$3::uuid FOR NO KEY UPDATE`,existing.id,organizationIds[0],microsoftTenantId)
          const connections = await transaction.$queryRawUnsafe<{ mode: string; status: string }[]>(`SELECT connection_mode AS mode,status FROM tenant_connections
            WHERE customer_tenant_id=$1::uuid AND organization_id=$2::uuid FOR NO KEY UPDATE`,existing.id,organizationIds[0])
          const scopes = await transaction.$queryRawUnsafe<{ scope: string | null }[]>(`SELECT role_scope_incarnation::text AS scope FROM sync_states
            WHERE customer_tenant_id=$1::uuid AND organization_id=$2::uuid AND resource_type='DIRECTORY_ROLES' FOR UPDATE`,existing.id,organizationIds[0])
          if (current.length !== 1 || current[0].status === 'ACTIVE' || connections.length !== 1
            || connections[0].mode !== 'CUSTOMER_MANAGED' || connections[0].status === 'CONNECTED' || scopes.some(row => row.scope !== null)) {
            throw new ConflictException('The tenant connection changed during onboarding.')
          }
          return transaction.customerTenant.update({
          where: { id: existing.id },
          data: {
            displayName: prepared.displayName,
            primaryDomain: prepared.primaryDomain,
            status: 'ACTIVE',
            connection: {
              update: {
                connectionMode: 'CUSTOMER_MANAGED',
                clientId: input.clientId,
                credentialReference: prepared.credentialReference,
                status: 'CONNECTED',
                consentedPermissions: prepared.grantedPermissions,
                consentedAt: now,
                lastVerifiedAt: now,
                consentStateHash: null,
                consentStateExpiresAt: null,
                lastErrorCode: null,
                lastErrorMessage: null,
              },
            },
          },
          select: this.tenantSelect(),
          })
        })
        await this.markInitialSyncDue(tenant.id, organizationIds[0])
        // RECONNECT-1 of 7 mapper calls. No audit read happens on this path, so the
        // mapper is told so explicitly: the evaluation reports an UNREAD window
        // rather than inferring a complete one from an empty event list. No
        // provider, verification or reconnect semantics change.
        //
        // The tenant selected INSIDE the update above is deliberately not the
        // object served: `markInitialSyncDue` wrote the USERS sync state after
        // that select, so capturing afterwards would label pre-marking inputs
        // with the post-marking version and serve them as current. The helper
        // captures after this request's writes and re-reads the inputs.
        return { tenant: await this.captureThenServe(
          { organizationId: organizationIds[0], customerTenantId: tenant.id },
          null, new Date()), requiresConsent: false }
      }

      // RECONNECT-2 of 7 mapper calls. No audit read happens on this path, so the
      // mapper is told so explicitly: the evaluation reports an UNREAD window
      // rather than inferring a complete one from an empty event list. No
      // provider, verification or reconnect semantics change.
      return { tenant: await this.captureThenServe(
        { organizationId: organizationIds[0], customerTenantId: existing.id },
        null, new Date()), requiresConsent: true }
    }

    if (input.connectionMode === 'CUSTOMER_MANAGED') {
      const prepared =
        await this.microsoftConsent.prepareCustomerManagedConnection({
          microsoftTenantId,
          clientId: input.clientId,
          clientSecret: input.clientSecret,
          secretId: `tenant-${microsoftTenantId}-microsoft-client-secret`,
          organizationId: organizationIds[0],
          // No tenant row exists yet on this path: the credential is stored before
          // the tenant is created. See secret-owner.ts.
          customerTenantId: null,
        })
      const now = new Date()
      const tenant = await this.prisma.customerTenant.create({
        data: {
          organizationId: organizationIds[0],
          microsoftTenantId,
          displayName: prepared.displayName,
          primaryDomain: prepared.primaryDomain,
          status: 'ACTIVE',
          connection: {
            create: {
              connectionMode: 'CUSTOMER_MANAGED',
              clientId: input.clientId,
              credentialReference: prepared.credentialReference,
              status: 'CONNECTED',
              consentedPermissions: prepared.grantedPermissions,
              consentedAt: now,
              lastVerifiedAt: now,
            },
          },
        },
        select: this.tenantSelect(),
      })
      await this.markInitialSyncDue(tenant.id, organizationIds[0])
      // RECONNECT-3 of 7 mapper calls. No audit read happens on this path, so the
      // mapper is told so explicitly: the evaluation reports an UNREAD window
      // rather than inferring a complete one from an empty event list. No
      // provider, verification or reconnect semantics change.
      //
      // Same ordering defect as RECONNECT-1: the tenant selected inside the
      // create above predates `markInitialSyncDue`, so it is not the object
      // served.
      return { tenant: await this.captureThenServe(
        { organizationId: organizationIds[0], customerTenantId: tenant.id },
        null, new Date()), requiresConsent: false }
    }

    const tenant = await this.prisma.customerTenant.create({
      data: {
        organizationId: organizationIds[0],
        microsoftTenantId,
        displayName: null,
        connection: {
          create: { connectionMode: 'HAWKVIEW_MANAGED' },
        },
      },
      select: this.tenantSelect(),
    })

    // RECONNECT-4 of 7 mapper calls. No audit read happens on this path, so the
    // mapper is told so explicitly: the evaluation reports an UNREAD window
    // rather than inferring a complete one from an empty event list. No
    // provider, verification or reconnect semantics change.
    //
    // The previous comment here claimed that because the tenant is created by
    // the statement above, nothing could have mutated it before the capture.
    // That was WRONG: the create and the capture are two statements, so another
    // writer can commit in between and the selected object would then be served
    // as current at a version that already includes their change.
    return { tenant: await this.captureThenServe(
      { organizationId: organizationIds[0], customerTenantId: tenant.id },
      null, new Date()), requiresConsent: true }
  }

  async removeTenantForIdentity(
    identity: AuthenticatedIdentity,
    customerTenantId: string,
    body: unknown
  ) {
    const organizationIds = await this.getTenantDeletionOrganizationIds(identity)
    const tenant = await this.prisma.customerTenant.findFirst({
      where: {
        id: customerTenantId,
        organizationId: { in: organizationIds },
      },
      select: {
        id: true,
        organizationId: true,
        microsoftTenantId: true,
        status: true,
        connection: {
          select: {
            status: true,
            connectionMode: true,
            credentialReference: true,
          },
        },
      },
    })

    if (!tenant) {
      throw new NotFoundException('Customer tenant was not found.')
    }
    const isConnected =
      tenant.status === 'ACTIVE' || tenant.connection?.status === 'CONNECTED'

    // Managed removal may race reconnection after this read; require the explicit
    // tenant confirmation even when its initial presentation was disconnected.
    if (isConnected || tenant.connection?.connectionMode !== 'CUSTOMER_MANAGED') {
      const candidate =
        body && typeof body === 'object'
          ? (body as Record<string, unknown>)
          : {}
      const confirmation =
        typeof candidate.confirmMicrosoftTenantId === 'string'
          ? candidate.confirmMicrosoftTenantId.trim().toLowerCase()
          : ''
      if (confirmation !== tenant.microsoftTenantId.toLowerCase()) {
        throw new BadRequestException(
          'Type the Microsoft tenant ID to confirm deletion.'
        )
      }

      if (tenant.connection?.connectionMode === 'CUSTOMER_MANAGED') await this.prisma.$transaction([
        this.prisma.customerTenant.update({
          where: { id: tenant.id },
          data: { status: 'DISCONNECTED' },
        }),
        this.prisma.tenantConnection.update({
          where: {
            customerTenantId_organizationId: {
              customerTenantId: tenant.id,
              organizationId: tenant.organizationId,
            },
          },
          data: { status: 'REVOKED' },
        }),
      ])
    }

    if (tenant.connection?.connectionMode !== 'CUSTOMER_MANAGED') {
      const who = { customerTenantId: tenant.id, organizationId: tenant.organizationId, microsoftTenantId: tenant.microsoftTenantId }
      const control = await readDirectoryRoleControl(this.prisma, who)
      if (control.status !== 'current') throw new ConflictException('The tenant connection changed during removal.')
      const removed = await removeManagedDirectoryTenant(this.prisma, who, control.expected)
      if (removed.status !== 'removed') throw new ConflictException('The tenant connection changed during removal.')
      return { removed: true, tenantId: tenant.id, credentialRemoved: false }
    }

    if (tenant.connection?.credentialReference) {
      await this.microsoftConsent.deleteStoredCredential(
        tenant.connection.credentialReference
      )
    }

    await this.prisma.customerTenant.delete({
      where: { id: tenant.id },
    })

    return {
      removed: true,
      tenantId: tenant.id,
      credentialRemoved: Boolean(tenant.connection?.credentialReference),
    }
  }

  async createConsentUrlForIdentity(
    identity: AuthenticatedIdentity,
    customerTenantId: string
  ) {
    const organizationIds = await this.getTenantOnboardingOrganizationIds(identity)
    const tenant = await this.prisma.customerTenant.findFirst({
      where: {
        id: customerTenantId,
        organizationId: { in: organizationIds },
      },
      select: {
        id: true,
        organizationId: true,
        microsoftTenantId: true,
        connection: { select: { connectionMode: true, collectionIncarnation: true } },
      },
    })

    if (!tenant) {
      throw new NotFoundException('Customer tenant was not found.')
    }
    if (tenant.connection?.connectionMode !== 'HAWKVIEW_MANAGED') {
      throw new BadRequestException(
        'Customer-managed connections do not use HawkView admin consent.'
      )
    }

    const prepared = await this.microsoftConsent.prepareExistingConsent()
    const initiatedByUserId = await this.getTenantOnboardingActor(identity)
    const issued = await issueConsentOperation(this.prisma, {
      organizationId: tenant.organizationId, customerTenantId: tenant.id, flow: 'EXISTING_TENANT',
      microsoftTenantId: tenant.microsoftTenantId, configurationRevision: prepared.authority.configurationRevision,
      expectedConnectionIncarnation: tenant.connection.collectionIncarnation, stateHash: prepared.stateHash, initiatedByUserId,
    })
    if (issued.status !== 'issued') throw new ConflictException('The connection changed or consent is unavailable. Please try again.')
    const consentUrl = await this.microsoftConsent.createIssuedConsentUrl(prepared, issued, tenant.microsoftTenantId)
    return { consentUrl, requiredPermissions: this.microsoftConsent.getRequiredPermissions() }
  }

  async createExchangeReadOnlyConsentUrlForIdentity(
    identity: AuthenticatedIdentity,
    customerTenantId: string,
  ) {
    const organizationIds = await this.getTenantOnboardingOrganizationIds(identity)
    const tenant = await this.prisma.customerTenant.findFirst({
      where: { id: customerTenantId, organizationId: { in: organizationIds } },
      select: {
        id: true,
        organizationId: true,
        microsoftTenantId: true,
        connection: { select: { connectionMode: true } },
      },
    })
    if (!tenant?.connection) throw new NotFoundException('Customer tenant was not found.')
    if (tenant.connection.connectionMode !== 'HAWKVIEW_MANAGED') {
      throw new BadRequestException(
        'Customer-managed connectors must add Exchange.ManageAsAppV2 to their own app registration before configuring the read-only Exchange role.',
      )
    }
    const consent = await this.microsoftConsent.createExchangeReadOnlyConsentUrl(
      tenant.microsoftTenantId,
      { customerTenantId: tenant.id, organizationId: tenant.organizationId },
    )
    await this.prisma.tenantConnection.update({
      where: {
        customerTenantId_organizationId: {
          customerTenantId: tenant.id,
          organizationId: tenant.organizationId,
        },
      },
      data: {
        exchangeReadOnlySkippedAt: null,
      },
    })
    await this.recordConsentAttempt({
      identity,
      organizationId: tenant.organizationId,
      customerTenantId: tenant.id,
      flow: 'EXCHANGE_READ_ONLY',
      stateHash: consent.stateHash,
      expiresAt: consent.expiresAt,
    })
    return {
      consentUrl: consent.consentUrl,
      permission: 'Exchange.ManageAsAppV2',
      optional: true,
    }
  }

  async getExchangeReadOnlySetupForIdentity(
    identity: AuthenticatedIdentity,
    customerTenantId: string,
  ) {
    const organizationIds = await this.getTenantOnboardingOrganizationIds(identity)
    const tenant = await this.prisma.customerTenant.findFirst({
      where: { id: customerTenantId, organizationId: { in: organizationIds } },
      select: {
        connection: {
          select: {
            connectionMode: true,
            clientId: true,
            consentedPermissions: true,
            exchangeReadOnlyEnabledAt: true,
          },
        },
      },
    })
    if (!tenant?.connection) throw new NotFoundException('Customer tenant was not found.')
    const applicationId = tenant.connection.connectionMode === 'CUSTOMER_MANAGED'
      ? tenant.connection.clientId
      : await this.microsoftConsent.getManagedConnectorApplicationId()
    if (!applicationId) {
      throw new BadRequestException('The Microsoft application ID required for Exchange setup is unavailable.')
    }
    return {
      ...buildExchangeReadOnlyRbacSetup(applicationId),
      consentGranted: tenant.connection.consentedPermissions.includes('Exchange.ManageAsAppV2'),
      enabledAt: tenant.connection.exchangeReadOnlyEnabledAt?.toISOString() ?? null,
    }
  }

  async getTenantOnboardingForIdentity(
    identity: AuthenticatedIdentity,
    customerTenantId: string,
  ) {
    const organizationIds = await this.getTenantOnboardingOrganizationIds(identity)
    const tenant = await this.prisma.customerTenant.findFirst({
      where: { id: customerTenantId, organizationId: { in: organizationIds } },
      select: {
        id: true,
        displayName: true,
        primaryDomain: true,
        microsoftTenantId: true,
        connection: {
          select: {
            connectionMode: true,
            status: true,
            clientId: true,
            credentialReference: true,
            consentedPermissions: true,
            exchangeReadOnlyEnabledAt: true,
            exchangeReadOnlySkippedAt: true,
            reportSettingsLastCheckedAt: true,
            reportIdentifiersVisible: true,
            reportVisibilityDeferredAt: true,
            onboardingCompletedAt: true,
            lastErrorCode: true,
            lastErrorMessage: true,
          },
        },
      },
    })
    if (!tenant?.connection) throw new NotFoundException('Customer tenant was not found.')

    const coreComplete = tenant.connection.status === 'CONNECTED'
    const exchangeStatus = tenant.connection.exchangeReadOnlyEnabledAt
      ? 'VERIFIED'
      : tenant.connection.exchangeReadOnlySkippedAt
        ? 'DEFERRED'
        : tenant.connection.consentedPermissions.includes('Exchange.ManageAsAppV2')
          ? 'RBAC_REQUIRED'
          : 'CONSENT_REQUIRED'
    const reportStatus = tenant.connection.reportIdentifiersVisible === true
      ? 'VERIFIED'
      : tenant.connection.reportVisibilityDeferredAt
          ? 'DEFERRED'
          : tenant.connection.reportIdentifiersVisible === false
            ? 'ACTION_REQUIRED'
            : tenant.connection.consentedPermissions.includes('ReportSettings.Read.All')
              ? 'CHECK_REQUIRED'
              : 'PERMISSION_REQUIRED'

    return {
      version: 1 as const,
      tenant: {
        id: tenant.id,
        name: tenant.displayName ?? tenant.primaryDomain ?? 'Microsoft 365 tenant',
        primaryDomain: tenant.primaryDomain,
        microsoftTenantId: tenant.microsoftTenantId,
      },
      completedAt: tenant.connection.onboardingCompletedAt?.toISOString() ?? null,
      canFinish: coreComplete &&
        (exchangeStatus === 'VERIFIED' || exchangeStatus === 'DEFERRED') &&
        (reportStatus === 'VERIFIED' || reportStatus === 'DEFERRED'),
      steps: {
        microsoftAccess: {
          required: true,
          status: coreComplete ? 'VERIFIED' as const : tenant.connection.status === 'PENDING_CONSENT' ? 'CONSENT_REQUIRED' as const : 'ERROR' as const,
          errorCode: coreComplete ? null : tenant.connection.lastErrorCode,
          errorMessage: coreComplete ? null : tenant.connection.lastErrorMessage,
        },
        exchangeReadOnly: {
          required: false,
          status: exchangeStatus,
          enabledAt: tenant.connection.exchangeReadOnlyEnabledAt?.toISOString() ?? null,
          deferredAt: tenant.connection.exchangeReadOnlySkippedAt?.toISOString() ?? null,
          permission: 'Exchange.ManageAsAppV2' as const,
          capability: 'Get-Mailbox only' as const,
          disclaimer: 'Exchange.ManageAsAppV2 permits authentication to the Exchange Admin API. HawkView activates this option only after verifying a custom Exchange RBAC assignment that exposes Get-Mailbox and no broader Microsoft Entra directory role. HawkView does not run Set-, New-, or Remove- cmdlets.',
        },
        reportVisibility: {
          required: false,
          status: reportStatus,
          identifiersVisible: tenant.connection.reportIdentifiersVisible,
          lastCheckedAt: tenant.connection.reportSettingsLastCheckedAt?.toISOString() ?? null,
          deferredAt: tenant.connection.reportVisibilityDeferredAt?.toISOString() ?? null,
          permission: 'ReportSettings.Read.All' as const,
          adminCenterUrl: 'https://admin.microsoft.com/#/Settings/Services',
          settingPath: ['Settings', 'Org settings', 'Services', 'Reports'],
          settingLabel: 'Conceal user, group, and site names in all reports',
          disclaimer: 'HawkView can read this privacy setting but cannot change it. A Microsoft 365 administrator must update it in the Microsoft 365 admin center.',
        },
      },
    }
  }

  private async persistOnboardingAudit(
    actor: { organizationId: string; userId: string },
    evidence: WorkspaceAuditEvidence,
    change: (transaction: Prisma.TransactionClient) => Promise<boolean>,
  ) {
    try {
      await this.prisma.$transaction(async (transaction) => {
        if (await change(transaction)) {
          await writeWorkspaceAudit(transaction, actor, evidence)
        }
      })
    } catch (error) {
      // The state and success evidence have rolled back. Record only a failure
      // outside that transaction if the audit store is still available.
      try {
        await writeWorkspaceAudit(this.prisma, actor, {
          ...evidence,
          outcome: 'FAILED',
          stage: 'LOCAL_PERSISTENCE',
          errorCode: workspaceAuditErrorCode(error),
          metadata: { status: 'NOT_PERSISTED' },
        })
      } catch {
        throw new BadGatewayException('Onboarding audit evidence could not be saved. Please retry.')
      }
      throw new BadGatewayException('Onboarding changes could not be saved. Please retry.')
    }
  }

  async skipExchangeReadOnlyForIdentity(identity: AuthenticatedIdentity, customerTenantId: string) {
    const organizationIds = await this.getTenantOnboardingOrganizationIds(identity)
    const tenant = await this.prisma.customerTenant.findFirst({
      where: { id: customerTenantId, organizationId: { in: organizationIds } },
      select: { id: true, organizationId: true, connection: { select: { exchangeReadOnlySkippedAt: true } } },
    })
    if (!tenant?.connection) throw new NotFoundException('Customer tenant was not found.')
    const userId = await this.getTenantOnboardingActor(identity)
    await this.persistOnboardingAudit({ organizationId: tenant.organizationId, userId }, {
      ...createWorkspaceAuditOperation(),
      action: 'TENANT_EXCHANGE_SETUP_DEFERRED',
      outcome: 'SUCCEEDED',
      stage: 'EXCHANGE_SETUP',
      targetType: 'CUSTOMER_TENANT',
      targetOpaqueId: tenant.id,
      metadata: { status: 'DEFERRED' },
    }, async (transaction) => {
      const changed = await transaction.tenantConnection.updateMany({
        where: { customerTenantId: tenant.id, organizationId: tenant.organizationId, exchangeReadOnlySkippedAt: null },
        data: { exchangeReadOnlySkippedAt: new Date() },
      })
      return changed.count > 0
    })
    return this.getTenantOnboardingForIdentity(identity, customerTenantId)
  }

  async deferReportVisibilityForIdentity(identity: AuthenticatedIdentity, customerTenantId: string) {
    const organizationIds = await this.getTenantOnboardingOrganizationIds(identity)
    const tenant = await this.prisma.customerTenant.findFirst({
      where: { id: customerTenantId, organizationId: { in: organizationIds } },
      select: { id: true, organizationId: true, connection: { select: { reportVisibilityDeferredAt: true } } },
    })
    if (!tenant?.connection) throw new NotFoundException('Customer tenant was not found.')
    const userId = await this.getTenantOnboardingActor(identity)
    await this.persistOnboardingAudit({ organizationId: tenant.organizationId, userId }, {
      ...createWorkspaceAuditOperation(),
      action: 'TENANT_REPORT_VISIBILITY_DEFERRED',
      outcome: 'SUCCEEDED',
      stage: 'REPORT_VISIBILITY',
      targetType: 'CUSTOMER_TENANT',
      targetOpaqueId: tenant.id,
      metadata: { status: 'DEFERRED' },
    }, async (transaction) => {
      const changed = await transaction.tenantConnection.updateMany({
        where: { customerTenantId: tenant.id, organizationId: tenant.organizationId, reportVisibilityDeferredAt: null },
        data: { reportVisibilityDeferredAt: new Date() },
      })
      return changed.count > 0
    })
    return this.getTenantOnboardingForIdentity(identity, customerTenantId)
  }

  async verifyReportVisibilityForIdentity(identity: AuthenticatedIdentity, customerTenantId: string) {
    const organizationIds = await this.getTenantOnboardingOrganizationIds(identity)
    const tenant = await this.prisma.customerTenant.findFirst({
      where: { id: customerTenantId, organizationId: { in: organizationIds } },
      select: {
        id: true,
        organizationId: true,
        microsoftTenantId: true,
        connection: { select: { connectionMode: true, clientId: true, credentialReference: true } },
      },
    })
    if (!tenant?.connection) throw new NotFoundException('Customer tenant was not found.')
    const actor = { organizationId: tenant.organizationId, userId: await this.getTenantOnboardingActor(identity) }
    const evidence = {
      ...createWorkspaceAuditOperation(),
      action: 'TENANT_REPORT_VISIBILITY_CHECKED',
      stage: 'REPORT_VISIBILITY_VERIFICATION',
      targetType: 'CUSTOMER_TENANT' as const,
      targetOpaqueId: tenant.id,
    }
    let result: Awaited<ReturnType<MicrosoftConsentService['readTenantReportPrivacySetting']>>
    try {
      result = await this.microsoftConsent.readTenantReportPrivacySetting({
        microsoftTenantId: tenant.microsoftTenantId,
        connectionMode: tenant.connection.connectionMode === 'CUSTOMER_MANAGED' ? 'CUSTOMER_MANAGED' : 'HAWKVIEW_MANAGED',
        clientId: tenant.connection.clientId,
        credentialReference: tenant.connection.credentialReference,
      })
    } catch (error) {
      await this.persistOnboardingAudit(actor, {
        ...evidence,
        outcome: 'FAILED',
        errorCode: workspaceAuditErrorCode(error),
        metadata: { status: 'CHECK_FAILED' },
      }, async () => true)
      throw new BadGatewayException('Report visibility could not be verified. Please retry.')
    }
    const checkedAt = new Date()
    await this.persistOnboardingAudit(actor, {
      ...evidence,
      ...reportVisibilityAuditResult(result.status),
    }, async (transaction) => {
      await transaction.tenantConnection.update({
        where: { customerTenantId_organizationId: { customerTenantId: tenant.id, organizationId: tenant.organizationId } },
        data: {
          reportSettingsLastCheckedAt: checkedAt,
          reportIdentifiersVisible: result.identifiersVisible,
          reportVisibilityDeferredAt: result.identifiersVisible ? null : undefined,
        },
      })
      return true
    })
    return {
      verification: { ...result, checkedAt: checkedAt.toISOString() },
      onboarding: await this.getTenantOnboardingForIdentity(identity, customerTenantId),
    }
  }

  async completeTenantOnboardingForIdentity(identity: AuthenticatedIdentity, customerTenantId: string) {
    const state = await this.getTenantOnboardingForIdentity(identity, customerTenantId)
    if (state.completedAt) return state
    if (!state.canFinish) {
      throw new ConflictException('Resolve or explicitly defer each optional setup step before finishing onboarding.')
    }
    const organizationIds = await this.getTenantOnboardingOrganizationIds(identity)
    const tenant = await this.prisma.customerTenant.findFirst({
      where: { id: customerTenantId, organizationId: { in: organizationIds } },
      select: { id: true, organizationId: true },
    })
    if (!tenant) throw new NotFoundException('Customer tenant was not found.')
    const userId = await this.getTenantOnboardingActor(identity)
    await this.persistOnboardingAudit({ organizationId: tenant.organizationId, userId }, {
      ...createWorkspaceAuditOperation(),
      action: 'TENANT_ONBOARDING_COMPLETED',
      outcome: 'SUCCEEDED',
      stage: 'ONBOARDING_COMPLETION',
      targetType: 'CUSTOMER_TENANT',
      targetOpaqueId: tenant.id,
      metadata: { status: 'COMPLETED' },
    }, async (transaction) => {
      const changed = await transaction.tenantConnection.updateMany({
        where: {
          customerTenantId: tenant.id,
          organizationId: tenant.organizationId,
          onboardingCompletedAt: null,
          status: 'CONNECTED',
          AND: [
            { OR: [{ exchangeReadOnlyEnabledAt: { not: null } }, { exchangeReadOnlySkippedAt: { not: null } }] },
            { OR: [{ reportIdentifiersVisible: true }, { reportVisibilityDeferredAt: { not: null } }] },
          ],
        },
        data: { onboardingCompletedAt: new Date() },
      })
      return changed.count > 0
    })
    const completed = await this.getTenantOnboardingForIdentity(identity, customerTenantId)
    if (!completed.completedAt) {
      throw new ConflictException('Resolve or explicitly defer each optional setup step before finishing onboarding.')
    }
    return completed
  }

  async assertCanConfigureExchangeReadOnly(
    identity: AuthenticatedIdentity,
    customerTenantId: string,
  ) {
    const organizationIds = await this.getTenantOnboardingOrganizationIds(identity)
    const tenant = await this.prisma.customerTenant.findFirst({
      where: { id: customerTenantId, organizationId: { in: organizationIds } },
      select: { id: true },
    })
    if (!tenant) throw new NotFoundException('Customer tenant was not found.')
  }

  async createManagedOnboardingUrlForIdentity(identity: AuthenticatedIdentity) {
    const organizationIds = await this.getTenantOnboardingOrganizationIds(identity)
    if (organizationIds.length === 0) {
      throw new ForbiddenException(
        'Only an MSP Owner, Admin, or Technician can onboard a tenant.'
      )
    }
    if (organizationIds.length > 1) {
      throw new BadRequestException(
        'Choose an MSP workspace before onboarding a tenant.'
      )
    }

    const consent = await this.microsoftConsent.createTenantDiscoveryConsentUrl(
      organizationIds[0]
    )
    await this.recordConsentAttempt({
      identity,
      organizationId: organizationIds[0],
      flow: 'DISCOVER_TENANT',
      stateHash: consent.stateHash,
      expiresAt: consent.expiresAt,
    })
    return {
      consentUrl: consent.consentUrl,
      requiredPermissions: this.microsoftConsent.getRequiredPermissions(),
    }
  }

  private async consumeConsentAttempt(state: {
    customerTenantId?: string
    organizationId: string
    nonce: string
    flow: 'existing-tenant' | 'discover-tenant' | 'exchange-readonly'
  }) {
    const stateHash = this.microsoftConsent.hashConsentNonce(state.nonce)
    const expectedFlow = state.flow === 'discover-tenant'
      ? 'DISCOVER_TENANT'
      : state.flow === 'exchange-readonly'
        ? 'EXCHANGE_READ_ONLY'
        : 'EXISTING_TENANT'
    const attempt = await this.prisma.microsoftConsentAttempt.findUnique({
      where: { stateHash },
      select: {
        id: true,
        organizationId: true,
        customerTenantId: true,
        flow: true,
        expiresAt: true,
        consumedAt: true,
      },
    })
    if (
      !attempt ||
      attempt.organizationId !== state.organizationId ||
      attempt.flow !== expectedFlow ||
      attempt.customerTenantId !== (state.customerTenantId ?? null) ||
      attempt.expiresAt.getTime() < Date.now() ||
      attempt.consumedAt
    ) {
      return null
    }
    const consumed = await this.prisma.microsoftConsentAttempt.updateMany({
      where: { id: attempt.id, consumedAt: null, expiresAt: { gt: new Date() } },
      data: { consumedAt: new Date(), resultCode: 'CALLBACK_RECEIVED' },
    })
    return consumed.count === 1 ? attempt.id : null
  }

  async completeMicrosoftConsent(query: Record<string, unknown>) {
    const stateToken = typeof query.state === 'string' ? query.state : ''
    if (!stateToken) {
      return this.buildFrontendConsentRedirect('error', 'missing-state')
    }

    let state: {
      customerTenantId?: string
      organizationId: string
      nonce: string
      flow: 'existing-tenant' | 'discover-tenant' | 'exchange-readonly'
      operationId?: string
      operationVersion?: 1
    }
    try {
      state = await this.microsoftConsent.verifyConsentState(stateToken)
    } catch {
      return this.buildFrontendConsentRedirect('error', 'invalid-state')
    }


    if (state.flow === 'existing-tenant') {
      if (state.operationVersion !== 1 || !state.operationId || !state.customerTenantId) {
        return this.buildFrontendConsentRedirect('error', 'expired-or-used-state', state.customerTenantId, Boolean(state.customerTenantId))
      }
      return this.completeIssuedManagedConsent(query, {
        operationId: state.operationId, organizationId: state.organizationId, customerTenantId: state.customerTenantId,
        flow: 'EXISTING_TENANT', stateHash: this.microsoftConsent.hashConsentNonce(state.nonce),
      })
    }

    const consentAttemptId = await this.consumeConsentAttempt(state)
    if (!consentAttemptId) {
      return this.buildFrontendConsentRedirect(
        'error',
        'expired-or-used-state',
        state.customerTenantId,
        Boolean(state.customerTenantId),
      )
    }

    if (state.flow === 'discover-tenant') {
      return this.completeDiscoveredMicrosoftConsent(query, state, consentAttemptId)
    }

    const tenant = await this.prisma.customerTenant.findFirst({
      where: {
        id: state.customerTenantId!,
        organizationId: state.organizationId,
      },
      select: {
        id: true,
        organizationId: true,
        microsoftTenantId: true,
        connection: {
          select: {
            connectionMode: true,
            clientId: true,
            credentialReference: true,
            consentedPermissions: true,
          },
        },
      },
    })
    if (!tenant) {
      return this.buildFrontendConsentRedirect('error', 'tenant-not-found')
    }
    if (!tenant.connection) {
      return this.buildFrontendConsentRedirect('error', 'connection-missing', tenant.id, true)
    }

    if (state.flow === 'exchange-readonly') {
      return this.completeExchangeReadOnlyConsent(query, tenant)
    }

    return this.buildFrontendConsentRedirect('error', 'invalid-state')
  }

  private consentTerminalRedirect(key: ConsentOperationKey, terminal: ConsentTerminal) {
    const code = terminal.resultCode.toLowerCase().replaceAll('_', '-')
    const success = terminal.state === 'SUCCEEDED'
    return this.buildFrontendConsentRedirect(success ? 'success' : terminal.resultCode === 'MISSING_PERMISSIONS' ? 'missing-permissions' : 'error',
      success ? null : code, key.customerTenantId, true)
  }

  private async completeIssuedManagedConsent(query: Record<string, unknown>, key: ConsentOperationKey) {
    const claim = await claimConsentOperation(this.prisma, key)
    if (claim.status === 'rejected') return this.buildFrontendConsentRedirect('error',
      claim.reason === 'BUSY' ? 'consent-in-progress' : 'expired-or-used-state', key.customerTenantId, true)
    if (claim.status === 'terminal') {
      await applyManagedConsentEffects(this.prisma, key)
      return this.consentTerminalRedirect(key, claim.result)
    }
    const context = claim.context
    let result: PreparedConsentResult
    const returnedTenant = typeof query.tenant === 'string' ? query.tenant.toLowerCase() : ''
    if (query.error || !['True','true'].includes(String(query.admin_consent))) {
      result = { outcome: 'FAILED', code: 'CONSENT_DENIED' }
    } else if (returnedTenant !== context.microsoftTenantId.toLowerCase()) {
      result = { outcome: 'FAILED', code: 'TENANT_MISMATCH' }
    } else {
      try {
        const verification = await this.microsoftConsent.verifyClaimedTenantAfterConsent(context)
        result = verification.missingRequiredPermissions.length > 0
          ? { outcome: 'FAILED', code: 'MISSING_PERMISSIONS' }
          : { outcome: 'SUCCEEDED', displayName: verification.displayName, primaryDomain: verification.primaryDomain,
            grantedPermissions: verification.grantedPermissions }
      } catch {
        result = { outcome: 'FAILED', code: 'VERIFICATION_FAILED' }
      }
    }
    // Provider errors end above. Neither terminal commit nor post-commit effects
    // enter an unconditional connection-error catch.
    const finished = await finishConsentOperation(this.prisma, context, result)
    if (finished.status === 'rejected') return this.buildFrontendConsentRedirect('error', 'consent-unavailable', key.customerTenantId, true)
    await applyManagedConsentEffects(this.prisma, key)
    return this.consentTerminalRedirect(key, finished.result)
  }

  private async completeExchangeReadOnlyConsent(
    query: Record<string, unknown>,
    tenant: {
      id: string
      organizationId: string
      microsoftTenantId: string
      connection: {
        connectionMode: string
        clientId: string | null
        credentialReference: string | null
        consentedPermissions: string[]
      } | null
    },
  ) {
    const returnedTenantId = typeof query.tenant === 'string' ? query.tenant.toLowerCase() : ''
    const granted = query.admin_consent === 'True' || query.admin_consent === 'true'
    const microsoftError = typeof query.error === 'string' ? query.error : null
    if (microsoftError || !granted || returnedTenantId !== tenant.microsoftTenantId.toLowerCase()) {
      return this.buildFrontendConsentRedirect(
        'exchange-readonly-error',
        microsoftError ?? (granted ? 'tenant-mismatch' : 'consent-denied'),
        tenant.id,
        true,
      )
    }
    if (!tenant.connection) {
      return this.buildFrontendConsentRedirect('exchange-readonly-error', 'connection-missing', tenant.id, true)
    }
    if (tenant.connection.connectionMode === 'HAWKVIEW_MANAGED') {
      const capture = await captureConnectionVerification(this.prisma, {
        customerTenantId: tenant.id, organizationId: tenant.organizationId, microsoftTenantId: tenant.microsoftTenantId,
      }, true)
      if (capture.status !== 'captured') return this.buildFrontendConsentRedirect('exchange-readonly-error', 'connection-unavailable', tenant.id, true)
      try {
        await this.microsoftConsent.getCapturedManagedAccessToken(capture.context.authority, tenant.microsoftTenantId, true)
      } catch {
        return this.buildFrontendConsentRedirect('exchange-readonly-error', 'exchange-consent-verification-failed', tenant.id, true)
      }
      const published = await publishCapturedConnectionRefresh(this.prisma, capture.context, 'exchange-consent')
      return this.buildFrontendConsentRedirect(published.status === 'applied' ? 'exchange-readonly-consented' : 'exchange-readonly-error',
        published.status === 'applied' ? null : 'connection-superseded', tenant.id, true)
    }
    try {
      const verification = await this.microsoftConsent.verifyTenantExchangeConsent({
        microsoftTenantId: tenant.microsoftTenantId,
        connectionMode: tenant.connection.connectionMode === 'CUSTOMER_MANAGED'
          ? 'CUSTOMER_MANAGED'
          : 'HAWKVIEW_MANAGED',
        clientId: tenant.connection.clientId,
        credentialReference: tenant.connection.credentialReference,
      })
      const now = new Date()
      await this.prisma.tenantConnection.update({
        where: {
          customerTenantId_organizationId: {
            customerTenantId: tenant.id,
            organizationId: tenant.organizationId,
          },
        },
        data: {
          consentedPermissions: [
            ...new Set([...tenant.connection.consentedPermissions, verification.permission]),
          ].sort(),
          consentedAt: now,
          lastVerifiedAt: now,
        },
      })
      return this.buildFrontendConsentRedirect('exchange-readonly-consented', null, tenant.id, true)
    } catch {
      return this.buildFrontendConsentRedirect(
        'exchange-readonly-error',
        'exchange-consent-verification-failed',
        tenant.id,
        true,
      )
    }
  }

  private async completeDiscoveredMicrosoftConsent(
    query: Record<string, unknown>,
    state: { organizationId: string; nonce: string },
    consentAttemptId: string,
  ) {
    const returnedTenantId =
      typeof query.tenant === 'string' ? query.tenant.toLowerCase() : ''
    const granted =
      query.admin_consent === 'True' || query.admin_consent === 'true'
    const microsoftError = typeof query.error === 'string' ? query.error : null

    if (
      microsoftError ||
      !granted ||
      !MICROSOFT_TENANT_ID_PATTERN.test(returnedTenantId)
    ) {
      return this.buildFrontendConsentRedirect(
        'error',
        microsoftError ?? (granted ? 'invalid-tenant' : 'consent-denied')
      )
    }

    const existing = await this.prisma.customerTenant.findUnique({
      where: { microsoftTenantId: returnedTenantId },
      select: {
        id: true,
        organizationId: true,
        connection: {
          select: {
            connectionMode: true,
            consentedPermissions: true,
          },
        },
      },
    })
    if (existing && existing.organizationId !== state.organizationId) {
      return this.buildFrontendConsentRedirect(
        'error',
        'tenant-already-connected'
      )
    }
    if (existing?.connection?.connectionMode === 'CUSTOMER_MANAGED') {
      return this.buildFrontendConsentRedirect(
        'error',
        'customer-managed-tenant'
      )
    }

    const tenant = existing
      ? existing
      : await this.prisma.customerTenant.create({
          data: {
            organizationId: state.organizationId,
            microsoftTenantId: returnedTenantId,
            connection: {
              create: { connectionMode: 'HAWKVIEW_MANAGED' },
            },
          },
          select: {
            id: true,
            organizationId: true,
            connection: {
              select: { consentedPermissions: true },
            },
          },
        })

    await this.prisma.microsoftConsentAttempt.update({
      where: { id: consentAttemptId },
      data: { customerTenantId: tenant.id },
    })

    const capture = await captureConnectionVerification(this.prisma, {
      customerTenantId: tenant.id, organizationId: tenant.organizationId, microsoftTenantId: returnedTenantId,
    }, true)
    if (capture.status !== 'captured') return this.buildFrontendConsentRedirect('error', 'consent-unavailable', tenant.id, true)
    let result: VerificationPublication
    try {
      const verification = await this.microsoftConsent.verifyCapturedConnectedTenant({
        microsoftTenantId: returnedTenantId, authority: capture.context.authority,
      })
      result = { outcome: 'verified', ...verification, consented: true }
    } catch (error) {
      if (error instanceof CapturedVerificationCredentialsUnavailable) {
        return this.buildFrontendConsentRedirect('error', 'consent-unavailable', tenant.id, true)
      }
      result = { outcome: 'failed', message: error instanceof Error ? error.message : 'Microsoft tenant verification failed.' }
    }
    // No unconditional connection-error compensation or notification effects.
    const published = await publishConnectionVerification(this.prisma, capture.context, result)
    if (published.status !== 'applied') return this.buildFrontendConsentRedirect('error', 'consent-superseded', tenant.id, true)
    const code = result.outcome === 'failed' ? 'verification-failed' : published.connected ? null : 'missing-permissions'
    return this.buildFrontendConsentRedirect(published.connected ? 'success' : code === 'missing-permissions' ? 'missing-permissions' : 'error', code, tenant.id, true)
  }

  private async recordConnectionError(
    tenant: { id: string; organizationId: string },
    code: string,
    message: string
  ) {
    await this.prisma.tenantConnection.update({
      where: {
        customerTenantId_organizationId: {
          customerTenantId: tenant.id,
          organizationId: tenant.organizationId,
        },
      },
      data: {
        status: 'ERROR',
        lastVerifiedAt: new Date(),
        lastErrorCode: code.slice(0, 100),
        lastErrorMessage: message.slice(0, 2000),
      },
    })
    await this.notifications.publishIncident({
      organizationId: tenant.organizationId,
      customerTenantId: tenant.id,
      eventType: 'tenant.connection_failed',
      category: 'error',
      severity: 'high',
      title: 'Microsoft 365 authorization failed',
      description: message,
      dedupeKey: `tenant:${tenant.id}:connection`,
      source: 'microsoft-consent',
      actionUrl: `/tenants/${tenant.id}/settings`,
      actionLabel: 'Review connection',
      metadata: { errorCode: code },
    })
  }

  private async notifyConnectionAuthorized(
    customerTenantId: string,
    organizationId: string
  ) {
    await this.notifications.resolveIncident(
      organizationId,
      `tenant:${customerTenantId}:connection`
    )
    await this.notifications.publishIncident({
      organizationId,
      customerTenantId,
      eventType: 'tenant.connection_authorized',
      category: 'success',
      severity: 'info',
      title: 'Microsoft 365 connection authorized',
      description:
        'HawkView verified the tenant connection and queued the initial synchronization.',
      dedupeKey: `tenant:${customerTenantId}:onboarding-authorized`,
      source: 'microsoft-consent',
      actionUrl: `/tenants/${customerTenantId}`,
      actionLabel: 'View tenant',
    })
  }

  private async notifyMissingPermissions(
    customerTenantId: string,
    organizationId: string,
    missingPermissions: string[]
  ) {
    await this.notifications.publishIncident({
      organizationId,
      customerTenantId,
      eventType: 'tenant.connection_permissions_missing',
      category: 'warning',
      severity: 'high',
      title: 'Microsoft 365 permissions need attention',
      description: `${missingPermissions.length} required permission${missingPermissions.length === 1 ? '' : 's'} must be approved before synchronization can begin.`,
      dedupeKey: `tenant:${customerTenantId}:connection`,
      source: 'microsoft-consent',
      actionUrl: `/tenants/${customerTenantId}/settings`,
      actionLabel: 'Review permissions',
      metadata: { missingPermissions },
    })
  }

  private async markInitialSyncDue(
    customerTenantId: string,
    organizationId: string
  ) {
    await this.prisma.syncState.upsert({
      where: {
        customerTenantId_resourceType: {
          customerTenantId,
          resourceType: 'USERS',
        },
      },
      create: {
        organizationId,
        customerTenantId,
        resourceType: 'USERS',
        status: 'IDLE',
      },
      update: {},
    })
  }

  private buildFrontendConsentRedirect(
    result: string,
    error: string | null,
    customerTenantId?: string,
    tenantOnboarding = false,
  ) {
    const frontendUrl = process.env.FRONTEND_APP_URL?.trim()
    if (!frontendUrl) throw new Error('FRONTEND_APP_URL is not configured.')

    const url = new URL(
      tenantOnboarding && customerTenantId
        ? `/tenants/${encodeURIComponent(customerTenantId)}/onboarding`
        : '/tenants',
      frontendUrl,
    )
    url.searchParams.set('microsoftConsent', result)
    if (error) url.searchParams.set('error', error)
    if (customerTenantId) url.searchParams.set('tenantId', customerTenantId)
    return url.toString()
  }

  /** Delegates to the canonical PIM identifier contract so this HTTP boundary cannot be narrower
   * than the reader it feeds, and maps its refusal to the intended 400. */
  private requireTenantUuid(value: string): string {
    try {
      return pimUuid(value)
    } catch {
      throw new BadRequestException('Enter a valid customer tenant identifier.')
    }
  }

  private requirePimPlane(value: string): PimPlane {
    if (value !== 'ACTIVE' && value !== 'ELIGIBLE') {
      throw new BadRequestException('Enter a valid PIM schedule plane.')
    }
    return value
  }

  /** Authenticated, tenant-scoped summary of the persisted PIM schedule observation.
   *
   * Read-only: it consumes the existing reader and triggers no collection or provider work.
   * The trusted PimReadAuthorization is built ONLY from the verified identity subject and the
   * organization/tenant resolved from the database — never from caller-supplied organization ids
   * or membership sets. */
  async getPimScheduleSummaryForIdentity(
    identity: AuthenticatedIdentity,
    customerTenantId: string,
    plane: string
  ) {
    const tenantId = this.requireTenantUuid(customerTenantId)
    const requestedPlane = this.requirePimPlane(plane)

    // Resolves the verified subject to a non-disabled user holding ACTIVE memberships in ACTIVE
    // organizations, and throws Forbidden for unknown or disabled accounts before any tenant read.
    const organizationIds = await this.getAccessibleOrganizationIds(identity)
    if (organizationIds.length === 0) {
      throw new NotFoundException('Customer tenant was not found.')
    }

    // Nondisclosing: a tenant outside the caller's accessible organizations is indistinguishable
    // from one that does not exist.
    const tenant = await this.prisma.customerTenant.findFirst({
      where: { id: tenantId, organizationId: { in: organizationIds } },
      select: { id: true, organizationId: true },
    })
    if (!tenant) {
      throw new NotFoundException('Customer tenant was not found.')
    }

    const authorization: PimReadAuthorization = {
      subjectId: identity.subject,
      organizationId: tenant.organizationId,
      tenantMemberships: new Set([tenant.id]),
    }

    const result = await readPimSchedulePlane(this.prisma, authorization, {
      customerTenantId: tenant.id,
      plane: requestedPlane,
    })
    return toPimScheduleSummary(requestedPlane, result)
  }

  /** Stored DIRECTORY_ROLES results for one tenant.
   *
   * Authorization runs to completion BEFORE any payload is read: the same accessible-organization
   * resolution the PIM summary uses, then a nondisclosing tenant lookup. The reader is handed ids
   * that are already established and performs no membership check of its own. */
  async getDirectoryRoleResultsForIdentity(
    identity: AuthenticatedIdentity,
    customerTenantId: string
  ) {
    const tenantId = this.requireTenantUuid(customerTenantId)

    const organizationIds = await this.getAccessibleOrganizationIds(identity)
    if (organizationIds.length === 0) {
      throw new NotFoundException('Customer tenant was not found.')
    }

    // Nondisclosing, as above: outside the caller's organizations is indistinguishable from absent.
    // Only identity is selected here; every value the result depends on — tenant and connection
    // status, mode, scope, receipt, snapshot and the read clock — is read coherently inside the
    // reader's single statement, so none of it can drift between this check and that read.
    const tenant = await this.prisma.customerTenant.findFirst({
      where: { id: tenantId, organizationId: { in: organizationIds } },
      select: { id: true, organizationId: true },
    })
    if (!tenant) {
      throw new NotFoundException('Customer tenant was not found.')
    }

    return readDirectoryRoleResults(this.prisma, {
      organizationId: tenant.organizationId,
      customerTenantId: tenant.id,
    })
  }
}
