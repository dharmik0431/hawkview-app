/** Types for the loopback TLS endpoint the cron requester reaches. */
export const HAW70_TLS_HOST: '127.0.0.1'
export const HAW70_TLS_LIFETIME_MS: number
export const HAW70_WITNESS_PORT_NAMES: {
  readonly tls: string; readonly released: string; readonly candidate: string; readonly jwks: string
}
export interface Haw70WitnessTlsTopology {
  readonly tls: number; readonly released: number; readonly candidate: number; readonly jwks: number
}
export function haw70WitnessTlsTopology(env?: Record<string, string | undefined>): Haw70WitnessTlsTopology
export interface Haw70LoopbackCertificate {
  readonly address: string
  readonly certPem: string
  readonly keyPem: string
  readonly fingerprint256: string
  readonly validFrom: string
  readonly validTo: string
}
export function createHaw70LoopbackCertificate(input?: {
  now?: Date; lifetimeMs?: number; address?: string
}): Haw70LoopbackCertificate
export function haw70LoopbackCertificateMismatches(
  certificate: { certPem: string; keyPem: string }, options?: { now?: Date; address?: string }): string[]
export type Haw70ApiRole = 'released' | 'candidate'
export interface Haw70ForwardedConnection {
  readonly index: number
  readonly role: Haw70ApiRole | null
  readonly upstream: number | null
  readonly served: string
  readonly acceptedAt: number
  /** Null when the client never sent an application byte: no upstream was opened. */
  readonly upstreamOpenedAt: number | null
  readonly fromClient: number
  readonly toClient: number
  readonly closedAt: number | null
  readonly error: string | null
}
export interface Haw70TlsForwarder {
  readonly port: number
  readonly upstreams: { readonly released: number; readonly candidate: number }
  select(role: Haw70ApiRole): number
  present(certificate: Haw70LoopbackCertificate): string
  connections(): Haw70ForwardedConnection[]
  handshakeFailures(): { readonly code: string; readonly served: string }[]
  close(): Promise<void>
}
export function startHaw70TlsForwarder(input: {
  env?: Record<string, string | undefined>
  certificate: Haw70LoopbackCertificate
  now?: () => Date
}): Promise<Haw70TlsForwarder>
