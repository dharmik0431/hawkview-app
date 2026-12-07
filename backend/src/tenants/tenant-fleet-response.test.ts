import assert from 'node:assert/strict'
import { constants as bufferConstants } from 'node:buffer'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import { createRequire } from 'node:module'
import { Duplex } from 'node:stream'
import test from 'node:test'
import { brotliDecompressSync } from 'node:zlib'
import { ForbiddenException, Logger } from '@nestjs/common'
import { BaseExceptionFilter } from '@nestjs/core'
import { ExecutionContextHost } from '@nestjs/core/helpers/execution-context-host.js'
import { ExpressAdapter } from '@nestjs/platform-express'
import { createHealthPublicationDouble, syntheticAuthority } from './tenant-health-publication-test-double.js'
import {
  EMITTED,
  TENANT_FLEET_SPOOL_CHUNK_BYTES,
  TenantFleetCollector,
  TenantFleetEmission,
  TenantFleetSpool,
  sendSpooledTenantFleet,
  tenantFleetDrained,
  tenantFleetEntityTag,
  tenantFleetFraming,
  tenantFleetReply,
  type TenantFleetHttpResponse,
  type TenantFleetSink,
} from './tenant-fleet-response.js'
import { TenantsController } from './tenants.controller.js'
import { TenantsService } from './tenants.service.js'

/**
 * GET /api/tenants, settled, spooled, then sent.
 *
 * Everything here is in-process: real Express and Nest's real Express adapter
 * drive real `http.ServerResponse` objects over an in-memory socket, so the
 * bytes compared are the bytes a client would read -- status line, header
 * order, framing and body -- without a listener, a database or a provider.
 *
 * What this does NOT establish: kernel RSS, allocator behaviour or GC timing
 * in the deployed runtime. Those belong to the registered fleet witness.
 */

Logger.overrideLogger(false)

const NOW = new Date('2026-11-25T09:00:00.000Z')
const identity = { subject: 'fleet-response-owner' } as never
const hex = (n: number) => n.toString(16).padStart(12, '0')
const ORG = `0a110000-0000-4000-8000-${hex(1)}`
const PAGE = 16
const CHUNK = TENANT_FLEET_SPOOL_CHUNK_BYTES

/** Deterministic, seeded. */
function random(seed: number) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** High-entropy text over every UTF-8 width, JSON escapes and a lone surrogate. */
const ALPHABET = [
  ...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/="\\\n\t',
  'é', 'ÿ', '—', '’', ' ', '漢', '￯', '😀', '\u{10ffff}', '\ud800', '\u0000',
]
function entropy(length: number, next: () => number) {
  let text = ''
  while (text.length < length) text += ALPHABET[Math.floor(next() * ALPHABET.length)]
  return text
}

function bareTenant(slot: number, displayName = `Fleet ${String(slot).padStart(4, '0')}`) {
  return {
    id: `0b220000-0000-4000-8000-${hex(slot)}`, microsoftTenantId: `0c330000-0000-4000-8000-${hex(slot)}`,
    displayName, primaryDomain: null, status: 'PENDING',
    organization: { id: ORG, name: 'Fleet', slug: 'fleet' }, connection: null,
    tenantLicenses: [], syncStates: [], entraSnapshots: [], collectionFieldStates: [], m365ActivitySubscriptions: [],
  }
}

type FleetOptions = {
  noisy?: number
  quiet?: number
  /** A display name per slot: high-entropy or oversized rows through the real mapping. */
  name?: (slot: number) => string | undefined
  /** Holds this tenant's FIRST publication write until `release()`. */
  delayFirstWriteOf?: (tenants: ReturnType<typeof bareTenant>[]) => string
  /** Releases that held write when this tenant's publication write begins. */
  releaseDelayedOnWriteOf?: (tenants: ReturnType<typeof bareTenant>[]) => string
}

/** The registered fleet's shape: bare tenants, noisy and quiet audit history, one authority each. */
function fleet(count: number, options: FleetOptions = {}) {
  const tenants = Array.from({ length: count }, (_, index) => bareTenant(index + 1, options.name?.(index + 1)))
    .sort((a, b) => a.displayName.localeCompare(b.displayName))
  const noisy = options.noisy ?? Math.min(32, count)
  const quiet = options.quiet ?? Math.min(64, Math.max(0, count - noisy))
  const events = new Map<string, any[]>()
  tenants.forEach((tenant, index) => {
    const n = index < noisy ? 501 : index < noisy + quiet ? 3 : 0
    if (n > 0) events.set(tenant.id, Array.from({ length: n }, (_, k) => ({
      organization_id: ORG, customer_tenant_id: tenant.id, microsoft_audit_id: `fleet-${tenant.id}-${k + 1}`,
      event_date_time: new Date(NOW.getTime() - (k + 1) * 60_000), activity_display_name: 'Fleet noise',
      category: null, operation_type: null, result: null,
    })))
  })
  const publication = createHealthPublicationDouble({
    scopesFor: (organizationId: string) => tenants.filter(t => t.organization.id === organizationId).map(t => t.id),
    authority: () => syntheticAuthority({}),
    firstObservation: 2n,
  } as never)
  const delayed = options.delayFirstWriteOf?.(tenants)
  const releaseOn = options.releaseDelayedOnWriteOf?.(tenants)
  let releaseDelayed: () => void = () => {}
  const delayedGate = new Promise<void>(resolve => { releaseDelayed = resolve })
  const state = { delayedHeld: false }
  const reads: number[] = []
  const writes: string[] = []
  const prisma: any = {
    user: { findUnique: async () => ({ disabledAt: null,
      memberships: [{ organizationId: ORG, organization: { onboardingCompletedAt: NOW } }] }) },
    customerTenant: {
      findMany: async ({ where }: any) => tenants.filter(t => where.organizationId.in.includes(t.organization.id)),
      findFirst: async () => null,
      findUnique: async () => null,
    },
    $queryRawUnsafe: async (sql: string, ...params: unknown[]) => {
      const answered = await publication.answer(sql, params)
      if (answered !== undefined) return answered
      if (!sql.includes('directory_audit_logs')) return []
      reads.push(reads.length)
      await new Promise(resolve => setImmediate(resolve))
      const [, floor, , sentinelRows] = params as [number, Date, Date, number]
      const rows: any[] = []
      for (let index = 5; index < params.length; index += 2) {
        const bucket = (events.get(String(params[index + 1])) ?? []).filter(e => e.event_date_time >= floor)
        bucket.slice(0, sentinelRows).forEach((e, offset) => rows.push({ ...e, row_position: String(offset + 1),
          field_oversize: false, over_payload_budget: false, initiated_by_withheld: false,
          target_resources_withheld: false, initiated_by_text: null, target_resources_text: null }))
      }
      return rows
    },
    tenantHealthSnapshot: {
      findFirst: async () => { await new Promise(resolve => setImmediate(resolve)); return null },
      create: async ({ data }: any) => {
        if (data.customerTenantId === releaseOn) releaseDelayed()
        if (data.customerTenantId === delayed && !state.delayedHeld) {
          state.delayedHeld = true
          await delayedGate
        }
        writes.push(data.customerTenantId)
        return { id: `snapshot-${writes.length}` }
      },
    },
  }
  prisma.$transaction = async (run: (tx: unknown) => Promise<unknown>) => run(prisma)
  const service = new TenantsService(prisma, {
    getRequiredPermissions: () => [],
    getAccessContract: () => ({ connectionRequiredPermissions: [], capabilities: [] }),
  } as never, {} as never)
  const warnings: string[] = []
  ;(service as any).logger = { debug() {}, log() {}, error() {}, warn(message: string) { warnings.push(message) } }
  return { service, tenants, reads, writes, warnings, state, delayed, releaseDelayed }
}

/** Rows as the sink sees them, passed on to `inner`. */
function tee<Row>(inner: TenantFleetSink<Row> | null, onRow?: (row: Row) => void) {
  const rows: Row[] = []
  return { rows, sink: { accept(row: Row) { rows.push(row); onRow?.(row); inner?.accept(row) } } }
}

const settle = async (rounds = 50) => { for (let i = 0; i < rounds; i += 1) await new Promise(r => setImmediate(r)) }

// ---------------------------------------------------------------------------
// In-process HTTP: real Express, real ServerResponse, an in-memory socket
// ---------------------------------------------------------------------------

type Exchange = { method?: string, headers?: Record<string, string> }
type Socket = { highWaterMark?: number, asyncDrain?: boolean, destroyAfterBytes?: number }

/** One request through the app; resolves with every byte written to the socket. */
async function exchange(app: any, path: string, { method = 'GET', headers = {} }: Exchange = {}, wire: Socket = {}) {
  const written: Buffer[] = []
  let total = 0
  const socket: Duplex = new Duplex({
    writableHighWaterMark: wire.highWaterMark ?? 1 << 30,
    read() {},
    write(chunk, _encoding, callback) {
      written.push(Buffer.from(chunk))
      total += chunk.length
      if (wire.destroyAfterBytes !== undefined && total >= wire.destroyAfterBytes) {
        // The peer resets: this write never completes.
        setImmediate(() => socket.destroy())
        return
      }
      if (wire.asyncDrain) setImmediate(callback)
      else callback()
    },
  })
  const request = new http.IncomingMessage(socket as never)
  Object.assign(request, { method, url: path, httpVersion: '1.1', httpVersionMajor: 1, httpVersionMinor: 1,
    headers: { host: 'fleet.invalid', ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])) } })
  request.push(null)
  const response = new http.ServerResponse(request)
  response.sendDate = false
  response.assignSocket(socket as never)
  // The server wires these; there is no server here.
  socket.on('drain', () => response.emit('drain'))
  socket.on('close', () => { if (!response.writableFinished) response.destroy() })
  const outcome = new Promise<'finish' | 'close'>((resolve, reject) => {
    response.once('finish', () => resolve('finish'))
    response.once('close', () => resolve('close'))
    app.handle(request, response, (error: unknown) => reject(error ?? new Error(`unrouted ${path}`)))
  })
  const how = await outcome
  return Object.assign(Buffer.concat(written), { how, writes: written.map(w => w.length), response })
}

/** The app as Nest sets it up: Express defaults, routes answered as Nest answers them. */
function nestExpress(configure?: (app: any) => void) {
  const adapter = new ExpressAdapter()
  const app = adapter.getInstance()
  configure?.(app)
  const filter = new BaseExceptionFilter(adapter as never)
  const handled: Array<Promise<void>> = []
  const nestRoute = (path: string, handle: (request: any, response: any) => Promise<void>) => {
    app.get(path, (request: any, response: any) => {
      // RouterExecutionContext sets the route's status before the handler, @Res() or not.
      response.status(200)
      handled.push(handle(request, response).catch((error) => filter.catch(error, new ExecutionContextHost([request, response]))))
    })
  }
  return { adapter, app, nestRoute, handled }
}

/** The previous route: the handler's value, answered by Nest's own Express adapter. */
function legacyRoute(nest: ReturnType<typeof nestExpress>, path: string, rows: () => Promise<unknown[]> | unknown[]) {
  nest.nestRoute(path, async (_request, response) => {
    const tenants = await rows()
    nest.adapter.reply(response, { tenants }, 200)
  })
}

/** The reply over the same rows. */
function spooledRoute(nest: ReturnType<typeof nestExpress>, path: string, rows: () => Promise<unknown[]> | unknown[],
  seen?: (reply: ReturnType<typeof tenantFleetReply>) => void) {
  nest.nestRoute(path, async (_request, response) => {
    const reply = tenantFleetReply<unknown>(response)
    seen?.(reply)
    for (const row of await rows()) reply.sink.accept(row)
    await reply.send()
  })
}

/**
 * The real route against the previous one, each over a FRESH fleet per request
 * so publication state cannot differ, at one pinned instant.
 */
function routes(nest: ReturnType<typeof nestExpress>, make: () => ReturnType<typeof fleet>) {
  nest.nestRoute('/legacy', async (_request, response) => {
    // The previous controller's shape, `listForIdentity(request.auth)` answered by
    // Nest, over rows from the same traversal: this pins the framing. The rows
    // themselves are pinned by the inherited list suites.
    nest.adapter.reply(response, await make().service.listForIdentity(identity), 200)
  })
  nest.nestRoute('/api/tenants', (request, response) =>
    new TenantsController(make().service, {} as never).list({ ...request, auth: identity } as never, response))
}

const headerBlock = (raw: Buffer) => raw.subarray(0, raw.indexOf('\r\n\r\n') + 4).toString('latin1')
const bodyOf = (raw: Buffer) => raw.subarray(raw.indexOf('\r\n\r\n') + 4)
const etagOf = (raw: Buffer) => /\r\nETag: ([^\r]+)\r\n/.exec(headerBlock(raw))?.[1]

function conditionalVariants(etag: string): Exchange[] {
  return [
    {},
    { method: 'HEAD' },
    { headers: { 'If-None-Match': etag } },
    { method: 'HEAD', headers: { 'If-None-Match': etag } },
    { headers: { 'If-None-Match': etag, 'Cache-Control': 'no-cache' } },
    { headers: { 'If-None-Match': 'W/"0-other"' } },
  ]
}

const EDGE_ROWS = [
  { id: 'edge-1', name: 'O’Brien — Ünïcode', emoji: '😀🏳️‍🌈',
    separators: 'a b c', lone: '\ud800 and \udfff', nul: 'x\u0000y', quote: '"\\/', latin1: 'éÿ',
    at: new Date(0), nested: { list: [1, -0, 1e21, null, true], empty: {} } },
  { id: 'edge-2', undefinedField: undefined, fn: () => 1, sym: Symbol('s'), deep: [[[['\u{10ffff}']]]] },
]

const highEntropyRows = (count: number, length: number, seed: number) => {
  const next = random(seed)
  return Array.from({ length: count }, (_, index) => ({ id: index, text: entropy(length, next) }))
}

// ---------------------------------------------------------------------------
// The real route, on the wire
// ---------------------------------------------------------------------------

test('the real default route is byte-identical to Nest answering the collected list, with freshness, 304 and HEAD', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW.getTime() })
  const shapes: Array<[string, () => ReturnType<typeof fleet>, boolean]> = [
    ['40 fixture tenants', () => fleet(40), true],
    ['high-entropy, oversized rows', () => fleet(12, {
      name: slot => slot % 4 === 0 ? `Fleet ${slot} ${entropy(600_000 + slot, random(slot))}` : undefined }), true],
    ['1,001 fixture tenants', () => fleet(1001), false],
  ]
  for (const [label, make, everyVariant] of shapes) {
    const nest = nestExpress()
    routes(nest, make)
    const before = await exchange(nest.app, '/legacy')
    const after = await exchange(nest.app, '/api/tenants')
    assert.equal(after.length, before.length, `${label}: same length`)
    assert.ok(after.equals(before), `${label}: same bytes`)
    assert.match(headerBlock(after), /^HTTP\/1\.1 200 OK\r\n[\s\S]*Content-Type: application\/json; charset=utf-8\r\nContent-Length: \d+\r\nETag: W\/"[0-9a-f]+-[A-Za-z0-9+/]{27}"\r\n/)
    const etag = etagOf(before)!
    for (const variant of everyVariant ? conditionalVariants(etag) : conditionalVariants(etag).slice(1, 3)) {
      const legacy = await exchange(nest.app, '/legacy', variant)
      const routed = await exchange(nest.app, '/api/tenants', variant)
      assert.ok(routed.equals(legacy), `${label}, ${JSON.stringify(variant)}: same bytes`)
    }
    assert.match(headerBlock(await exchange(nest.app, '/api/tenants', { headers: { 'If-None-Match': etag } })),
      /^HTTP\/1\.1 304 Not Modified\r\n/, `${label}: a matching tag is a 304`)
  }
})

test('with a strong tag or none at all, the real route answers exactly as Nest answered the list', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW.getTime() })
  for (const [label, setting] of [['strong', 'strong'], ['disabled', false]] as const) {
    const nest = nestExpress(app => app.set('etag', setting))
    routes(nest, () => fleet(20))
    const tag = etagOf(await exchange(nest.app, '/legacy'))
    if (setting === false) assert.equal(tag, undefined, 'Express sends no tag at all')
    else assert.match(tag!, /^"[0-9a-f]+-[A-Za-z0-9+/]{27}"$/, 'a strong tag')
    for (const variant of [...conditionalVariants(tag ?? '"0-none"'), { headers: { 'If-None-Match': '*' } }]) {
      const legacy = await exchange(nest.app, '/legacy', variant)
      const routed = await exchange(nest.app, '/api/tenants', variant)
      assert.ok(routed.equals(legacy), `${label}, ${JSON.stringify(variant)}: same bytes`)
    }
  }
})

test('an unprovable generator or JSON setting answers the real route exactly as before, from collected rows', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW.getTime() })
  const lookalike = (body: Buffer) => tenantFleetEntityTag(body.length, createHash('sha1').update(body).digest('base64'), true)
  const cases: Array<[string, (app: any) => void]> = [
    ['a custom etag function', app => app.set('etag', () => '"custom"')],
    ['a generator that agrees with the weak tag but is not Express\'s', app => app.set('etag fn', lookalike)],
    ['json spaces', app => app.set('json spaces', 2)],
    ['a json replacer', app => app.set('json replacer', (key: string, value: unknown) => key === 'displayName' ? 'replaced' : value)],
    ['json escape', app => app.set('json escape', true)],
    ['an ETag set before the handler', app => app.use((_request: any, response: any, next: () => void) => {
      response.setHeader('ETag', '"preset"')
      next()
    })],
    ['a Content-Type set before the handler', app => app.use((_request: any, response: any, next: () => void) => {
      response.setHeader('Content-Type', 'application/vnd.fleet+json')
      next()
    })],
  ]
  for (const [label, configure] of cases) {
    const nest = nestExpress(configure)
    // One name with every character `json escape` rewrites.
    routes(nest, () => fleet(20, { name: slot => slot === 3 ? 'Fleet <0003> & co' : undefined }))
    for (const variant of [{}, { method: 'HEAD' }] as Exchange[]) {
      const legacy = await exchange(nest.app, '/legacy', variant)
      const routed = await exchange(nest.app, '/api/tenants', variant)
      assert.ok(routed.equals(legacy), `${label} ${JSON.stringify(variant)}: same bytes`)
    }
  }
})

test('the framing is proved from Express itself, never from sample bodies', () => {
  const app = (configure?: (app: any) => void, own: Record<string, unknown> = {}) => {
    const instance = new ExpressAdapter().getInstance()
    configure?.(instance)
    const response = Object.create(instance.response)
    // Own values over ServerResponse's getters.
    for (const [key, value] of Object.entries({ app: instance, req: { method: 'GET', fresh: false },
      headersSent: false, destroyed: false, closed: false, ...own })) Object.defineProperty(response, key, { value })
    const headers = new Map<string, unknown>()
    response.getHeader = (field: string) => headers.get(field.toLowerCase())
    response.setHeader = (field: string, value: unknown) => { headers.set(field.toLowerCase(), value) }
    return response
  }
  assert.deepEqual(tenantFleetFraming(app()), { etag: 'weak' }, 'Express defaults')
  assert.deepEqual(tenantFleetFraming(app(a => a.set('etag', true))), { etag: 'weak' })
  assert.deepEqual(tenantFleetFraming(app(a => a.set('etag', 'strong'))), { etag: 'strong' })
  assert.deepEqual(tenantFleetFraming(app(a => a.set('etag', false))), { etag: null })
  const lookalike = (body: Buffer) => tenantFleetEntityTag(body.length, createHash('sha1').update(body).digest('base64'), true)
  assert.equal(tenantFleetFraming(app(a => a.set('etag fn', lookalike))), null, 'agreement is not identity')
  assert.equal(tenantFleetFraming(app(a => a.set('etag', () => '"x"'))), null)
  const preset = app()
  preset.setHeader('Content-Type', 'text/plain')
  assert.equal(tenantFleetFraming(preset), null)
  const tagged = app()
  tagged.setHeader('ETag', '"preset"')
  assert.equal(tenantFleetFraming(tagged), null, 'res.send keeps an ETag that is already set')
  assert.equal(tenantFleetFraming(app(a => a.set('json replacer', (_key: string, value: unknown) => value))), null)
  assert.equal(tenantFleetFraming(app(a => a.set('json escape', true))), null)
  assert.equal(tenantFleetFraming(app(undefined, { headersSent: true })), null, 'nothing is proved once headers are out')
  // A `set` that is not Express's: what it stores is not what res.send would send.
  assert.equal(tenantFleetFraming(app(undefined, { set(this: any, field: string, value: string) {
    this.setHeader(field, value)
    return this
  } })), null)
  // The installed Express agrees: its compiled weak generator is the one proved,
  // and `res.send`'s charset step leaves the stored Content-Type unchanged.
  const fromHere = createRequire(import.meta.url)
  const express = createRequire(fromHere.resolve('@nestjs/platform-express')).resolve('express')
  const utils = createRequire(express)('./lib/utils.js')
  assert.equal(new ExpressAdapter().getInstance().get('etag fn'), utils.wetag)
  assert.equal(utils.setCharset('application/json; charset=utf-8', 'utf-8'), 'application/json; charset=utf-8')
  // And the tag formula is the generator's, over every UTF-8 width and lengths around 0.
  const generator = utils.wetag as (body: Buffer) => string
  const next = random(11)
  for (const length of [0, 1, 2, 3, 13, 255, 4096, 70_000]) {
    const body = Buffer.from(entropy(length, next), 'utf8')
    assert.equal(tenantFleetEntityTag(body.length, createHash('sha1').update(body).digest('base64'), true), generator(body))
  }
})

test('the reply is byte-identical to Nest\'s for edge, oversized and high-entropy bodies', async () => {
  const oversize = [{ id: 'small-1' }, { id: 'oversize', blob: 'é😀x'.repeat(500_000) }, { id: 'small-2' }]
  const bodies: Array<[string, unknown[]]> = [
    ['empty', []], ['edge characters', EDGE_ROWS], ['an oversized row', oversize],
    ['high-entropy rows', highEntropyRows(40, 90_000, 3)],
    ['rows JSON cannot represent', [undefined, () => 1, Symbol('row'), { id: 'after' }]],
  ]
  for (const [label, rows] of bodies) {
    const nest = nestExpress()
    legacyRoute(nest, '/legacy', () => rows)
    let sink: unknown
    spooledRoute(nest, '/spooled', () => rows, (reply) => { sink = reply.sink })
    const before = await exchange(nest.app, '/legacy')
    const after = await exchange(nest.app, '/spooled')
    assert.ok(sink instanceof TenantFleetSpool, `${label}: answered from the spool`)
    assert.ok(after.equals(before), `${label}: same bytes`)
    for (const variant of conditionalVariants(etagOf(before)!)) {
      assert.ok((await exchange(nest.app, '/spooled', variant)).equals(await exchange(nest.app, '/legacy', variant)),
        `${label}, ${JSON.stringify(variant)}: same bytes`)
    }
    assert.ok(after.writes.every(size => size <= CHUNK + 1024), `${label}: no socket write beyond one chunk and its headers`)
  }
})

// ---------------------------------------------------------------------------
// Failures before and after the first byte
// ---------------------------------------------------------------------------

test('a failure before the first byte reaches Nest\'s exception filter exactly as before', async () => {
  const cases: Array<[string, () => Error, RegExp]> = [
    ['forbidden', () => new ForbiddenException('No access'), /^HTTP\/1\.1 403 Forbidden\r\n/],
    ['an unknown failure', () => new Error('mapper failed'), /^HTTP\/1\.1 500 Internal Server Error\r\n/],
  ]
  for (const [label, failure, status] of cases) {
    const nest = nestExpress()
    const serveFleetForIdentity = async () => { throw failure() }
    const listForIdentity = async () => { throw failure() }
    const controller = new TenantsController({ serveFleetForIdentity, listForIdentity } as never, {} as never)
    nest.nestRoute('/route', (request, response) => controller.list({ ...request, auth: identity } as never, response))
    legacyRoute(nest, '/legacy', () => listForIdentity())
    const legacy = await exchange(nest.app, '/legacy')
    const routed = await exchange(nest.app, '/route')
    assert.ok(routed.equals(legacy), `${label}: same bytes`)
    assert.match(headerBlock(routed), status)
  }
  // A value JSON cannot represent: the spool defers the failure to finish, which
  // throws where res.json threw -- after the traversal, before any byte.
  const nest = nestExpress()
  legacyRoute(nest, '/legacy', () => [{ id: 'ok' }, { id: 'bad', n: 1n }])
  nest.nestRoute('/spooled', async (_request, response) => {
    const reply = tenantFleetReply<unknown>(response)
    const emission = new TenantFleetEmission<unknown>([{ id: 'ok' }, { id: 'bad', n: 1n }], reply.sink)
    emission.finish()
    await reply.send()
  })
  const legacy = await exchange(nest.app, '/legacy')
  assert.match(headerBlock(legacy), /^HTTP\/1\.1 500 /)
  assert.ok((await exchange(nest.app, '/spooled')).equals(legacy))
})

test('a send that fails before any byte leaves no length or tag behind; after headers it resets the connection', async () => {
  const rows = highEntropyRows(30, 90_000, 5)
  const spoolOf = () => {
    const spool = new TenantFleetSpool<any>()
    for (const row of rows) spool.accept(row)
    return spool.finish()!
  }
  // Before the first byte: Nest's 500, byte for byte the previous route's.
  const nest = nestExpress()
  nest.nestRoute('/legacy', async () => { throw new Error('late failure') })
  nest.nestRoute('/spooled', async (_request, response) => {
    const framing = tenantFleetFraming(response)!
    const body = spoolOf()
    body.chunks[0] = Buffer.from('not brotli')
    await sendSpooledTenantFleet(response, body, framing)
  })
  const legacy = await exchange(nest.app, '/legacy')
  const spooled = await exchange(nest.app, '/spooled')
  assert.match(headerBlock(legacy), /^HTTP\/1\.1 500 /)
  assert.ok(spooled.equals(legacy), 'no body length or tag rides on the error')
  // After the first byte: the connection is reset, nothing is ended short.
  const late = nestExpress()
  let rejected: unknown
  late.nestRoute('/spooled', async (_request, response) => {
    const body = spoolOf()
    assert.ok(body.chunks.length > 2)
    body.chunks[2] = Buffer.from('not brotli')
    await sendSpooledTenantFleet(response, body, tenantFleetFraming(response)!).catch((error) => { rejected = error; throw error })
  })
  // A reading peer, so the first chunks are on the wire before the failure.
  const reset = await exchange(late.app, '/spooled', {}, { highWaterMark: 16 * 1024, asyncDrain: true })
  await Promise.all(late.handled)
  assert.match(headerBlock(reset), /^HTTP\/1\.1 200 OK\r\n/, 'the status was already on the wire')
  assert.ok(rejected instanceof Error)
  assert.equal(reset.how, 'close')
  assert.ok(reset.response.destroyed, 'reset, not ended short of its Content-Length')
  const promised = Number(/\r\nContent-Length: (\d+)\r\n/.exec(headerBlock(reset))![1])
  assert.ok(bodyOf(reset).length < promised)
})

// ---------------------------------------------------------------------------
// Ordering, release and deferral in the shared traversal
// ---------------------------------------------------------------------------

test('each served row is emitted once, in order, as soon as its page has settled', async () => {
  const served = fleet(1001)
  const readsAtRow: number[] = []
  const { rows, sink } = tee<any>(null, () => readsAtRow.push(served.reads.length))
  await served.service.serveFleetForIdentity(identity, sink)
  assert.deepEqual(rows.map(row => row.id), served.tenants.map(t => t.id), 'every tenant once, in query order')
  assert.equal(served.reads.length, 63)
  // Row i belongs to page floor(i / 16) and is emitted before the next page is
  // read: at most one page of served rows is ever held.
  readsAtRow.forEach((reads, index) => assert.equal(reads, Math.floor(index / PAGE) + 1, `row ${index}`))
  assert.equal(served.writes.length, 1001)
})

test('the in-process list and the route serve the same rows at the same instant', async (t) => {
  const a = fleet(40)
  const b = fleet(40)
  const listed = await a.service.listForIdentity(identity, { now: () => NOW })
  t.mock.timers.enable({ apis: ['Date'], now: NOW.getTime() })
  const { rows, sink } = tee<any>(null)
  await b.service.serveFleetForIdentity(identity, sink)
  assert.equal(JSON.stringify({ tenants: rows }), JSON.stringify(listed))
  assert.deepEqual(a.writes, b.writes)
})

test('a page that rejects stays held: its rows are read once the traversal is over, as before', async () => {
  const served = fleet(40)
  const victim = served.tenants[20]!.id
  const service = served.service as any
  const mapTenant = service.mapTenant
  // Throws for the page call only: the tail serves it again with no audit.
  service.mapTenant = function (tenant: any, audit: unknown, now: Date) {
    if (tenant.id === victim && audit !== null) throw new Error('mapper failed')
    return mapTenant.call(this, tenant, audit, now)
  }
  const readsAtRow: number[] = []
  const warningsAtRow: number[] = []
  const { rows, sink } = tee<any>(null, () => { readsAtRow.push(served.reads.length); warningsAtRow.push(served.warnings.length) })
  await served.service.serveFleetForIdentity(identity, sink)
  assert.deepEqual(rows.map(row => row.id), served.tenants.map(t => t.id))
  assert.deepEqual(served.warnings, ['Tenant audit evidence read was unusable: READ_UNAVAILABLE'])
  assert.deepEqual(readsAtRow.slice(0, PAGE), Array(PAGE).fill(1), 'page 0 was emitted before page 1 was read')
  assert.ok(warningsAtRow.slice(0, PAGE).every(count => count === 0))
  assert.ok(warningsAtRow.slice(PAGE).every(count => count === 1), 'from the failed page on, nothing before the end')
  assert.equal(rows[20].tenantHealth.auditEvidence.status, 'UNREAD', 'the victim was served by the tail, unread')
})

test('a straggler that settles during the tail still wins its row, as before, because a rejected page stays held', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW.getTime() })
  for (const entry of ['route', 'list'] as const) {
    // Page 1 rejects at once (its victim's mapper throws). Tenant 22 of the SAME
    // page is still publishing; the tail serves 22 again, and the straggler
    // settles only once the tail is publishing tenant 32 -- after the tail
    // served 22, before the traversal ends. The previous route read every slot
    // at the end, so it answered with the straggler's row; so must this.
    const served = fleet(40, { delayFirstWriteOf: tenants => tenants[22]!.id,
      releaseDelayedOnWriteOf: tenants => tenants[32]!.id })
    const victim = served.tenants[20]!.id
    const service = served.service as any
    const mapTenant = service.mapTenant
    service.mapTenant = function (tenant: any, audit: unknown, now: Date) {
      if (tenant.id === victim && audit !== null) throw new Error('mapper failed')
      return mapTenant.call(this, tenant, audit, now)
    }
    const writesAtRow: number[] = []
    let rows: any[]
    if (entry === 'route') {
      const nest = nestExpress()
      nest.nestRoute('/api/tenants', (request, response) => {
        const counting = Object.create(served.service)
        counting.serveFleetForIdentity = (who: never, sink: TenantFleetSink<any>) => served.service.serveFleetForIdentity(who,
          { accept(row: any) { writesAtRow.push(served.writes.length); sink.accept(row) } })
        return new TenantsController(counting, {} as never).list({ ...request, auth: identity } as never, response)
      })
      rows = JSON.parse(bodyOf(await exchange(nest.app, '/api/tenants')).toString('utf8')).tenants
    } else {
      rows = (await served.service.listForIdentity(identity)).tenants
    }
    assert.ok(served.state.delayedHeld)
    assert.equal(served.writes.filter(id => id === served.delayed).length, 2, 'the tail and the straggler both published, as before')
    assert.deepEqual(rows.map((row: any) => row.id), served.tenants.map(t => t.id))
    // 22 is a noisy tenant: its page evidence is CAPPED; the tail's would be UNREAD.
    assert.equal(rows[22].tenantHealth.auditEvidence.status, 'CAPPED', `${entry}: the straggler's row, not the tail's`)
    assert.equal(rows[20].tenantHealth.auditEvidence.status, 'UNREAD', `${entry}: the victim was served by the tail`)
    if (entry === 'route') {
      assert.ok(writesAtRow.slice(PAGE).every(count => count === served.writes.length),
        'nothing from the rejected page on was emitted before the last publication')
    }
  }
})

test('a delayed writer from a rejected page cannot change a row that has already been spooled and sent', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW.getTime() })
  for (const entry of ['route', 'list'] as const) {
    // Page 1 rejects at once (its victim's mapper throws) while another tenant of
    // the SAME page is still publishing: a pending straggler the tail serves again.
    const served = fleet(40, { delayFirstWriteOf: tenants => tenants[22]!.id })
    const victim = served.tenants[20]!.id
    const service = served.service as any
    const mapTenant = service.mapTenant
    service.mapTenant = function (tenant: any, audit: unknown, now: Date) {
      if (tenant.id === victim && audit !== null) throw new Error('mapper failed')
      return mapTenant.call(this, tenant, audit, now)
    }
    let accepted = 0
    if (entry === 'route') {
      const nest = nestExpress()
      nest.nestRoute('/api/tenants', (request, response) => {
        const controller = new TenantsController(served.service, {} as never)
        const counting = Object.create(served.service)
        counting.serveFleetForIdentity = (who: never, sink: TenantFleetSink<any>) =>
          served.service.serveFleetForIdentity(who, { accept(row: any) { accepted += 1; sink.accept(row) } })
        ;(controller as any).tenantsService = counting
        return controller.list({ ...request, auth: identity } as never, response)
      })
      const raw = await exchange(nest.app, '/api/tenants')
      // The tail has served and published it again, as before; the page's own
      // write for it is still held.
      assert.ok(served.state.delayedHeld, 'the straggler is pending')
      assert.equal(served.writes.filter(id => id === served.delayed).length, 1, 'sent while the straggler is pending')
      const body = Buffer.from(bodyOf(raw))
      const sent = JSON.parse(body.toString('utf8')).tenants
      assert.deepEqual(sent.map((row: any) => row.id), served.tenants.map(t => t.id), 'every tenant once, in order')
      served.releaseDelayed()
      await settle()
      assert.equal(served.writes.filter(id => id === served.delayed).length, 2, 'the straggler did settle, as before')
      assert.equal(accepted, 40, 'and nothing was emitted again')
      assert.equal(sent[22].tenantHealth.auditEvidence.status, 'UNREAD',
        'what was sent is the tail\'s row: the straggler settled only after the response, as before')
    } else {
      const result = await served.service.listForIdentity(identity)
      const snapshot = JSON.stringify(result)
      assert.ok(served.state.delayedHeld)
      assert.equal(served.writes.filter(id => id === served.delayed).length, 1)
      served.releaseDelayed()
      await settle()
      assert.equal(served.writes.filter(id => id === served.delayed).length, 2)
      assert.equal(JSON.stringify(result), snapshot, 'a late straggler no longer rewrites the returned list')
    }
  }
})

test('a sink failure is deferred past every publication and is never mistaken for an audit failure', async () => {
  const served = fleet(40)
  let accepted = 0
  const failure = new Error('sink failed')
  await assert.rejects(served.service.serveFleetForIdentity(identity, {
    accept() { accepted += 1; if (accepted === 3) throw failure },
  }), (error) => error === failure)
  assert.equal(accepted, 3, 'nothing more is handed to a failed sink')
  assert.equal(served.writes.length, 40, 'every tenant still published')
  assert.deepEqual(served.warnings, [], 'not reported as unusable audit evidence')
})

test('the emission marks every emitted slot, holds while settling and rethrows the first failure at finish', () => {
  const slots: any[] = [{ n: 0 }, undefined, { n: 2 }]
  const collector = new TenantFleetCollector<any>()
  const emission = new TenantFleetEmission(slots, collector)
  emission.advance()
  assert.deepEqual(collector.rows, [{ n: 0 }])
  assert.equal(slots[0], EMITTED, 'the row object is released')
  emission.hold()
  slots[1] = { n: 1 }
  emission.advance()
  assert.equal(collector.rows.length, 1, 'nothing while held')
  emission.release()
  assert.deepEqual(collector.rows, [{ n: 0 }, { n: 1 }, { n: 2 }])
  assert.deepEqual(slots, [EMITTED, EMITTED, EMITTED])
  ;(slots as any[])[1] = { late: true }
  emission.finish()
  assert.equal(collector.rows.length, 3, 'never twice, and a late write to an emitted slot is not read')

  const holes = new TenantFleetEmission<any>([{ n: 0 }, undefined], new TenantFleetCollector())
  assert.throws(() => holes.finish(), /missing at position 1/)
  const first = new Error('first')
  let calls = 0
  const failingSlots: any[] = [{}, {}, {}]
  const failing = new TenantFleetEmission<any>(failingSlots, { accept() { calls += 1; throw calls === 1 ? first : new Error('later') } })
  failing.advance()
  assert.equal(calls, 1)
  assert.deepEqual(failingSlots, [EMITTED, EMITTED, EMITTED], 'rows after a failure are released, not held')
  assert.throws(() => failing.finish(), (error) => error === first)
})

// ---------------------------------------------------------------------------
// Chunks, backpressure and disconnects
// ---------------------------------------------------------------------------

/** Spools `rows` through a `scratch`-byte scratch and checks every chunk invariant. */
function assertChunked(rows: readonly unknown[], scratch: number, label: string) {
  const expected = Buffer.from(JSON.stringify({ tenants: rows }), 'utf8')
  const spool = new TenantFleetSpool<any>(() => false, undefined, scratch)
  for (const row of rows) spool.accept(row)
  const body = spool.finish()!
  const inflated = body.chunks.map(chunk => brotliDecompressSync(chunk))
  assert.ok(inflated.every(chunk => chunk.length <= scratch), `${label}, scratch ${scratch}: chunk bound`)
  assert.ok(Buffer.concat(inflated).equals(expected), `${label}, scratch ${scratch}: same bytes`)
  assert.equal(body.bytes, expected.length, `${label}, scratch ${scratch}: byte count`)
  assert.equal(body.sha1, createHash('sha1').update(expected).digest('base64'), `${label}, scratch ${scratch}: digest`)
}

test('at the smallest scratches every character meets every chunk edge and is never split', () => {
  // EXHAUSTIVE AT THE BOUNDARY. Every UTF-8 width (1 to 4 bytes), both lone
  // surrogates (3 bytes each, as U+FFFD) and the JSON escapes, each started at
  // every offset of a 4- to 7-byte scratch and of a 31-byte one: each
  // character lands across each possible chunk edge, inside a row, across the
  // row separator and against the closing bracket.
  const characters = ['a', 'é', '—', '漢', '😀', '\u{10ffff}', '\ud800', '\udfff', '"', '\\', '\n', '\u0000']
  for (const scratch of [4, 5, 6, 7, 31]) {
    for (let offset = 0; offset < scratch; offset += 1) {
      for (const character of characters) {
        const pad = 'x'.repeat(offset)
        assertChunked([{ text: `${pad}${character.repeat(9)}` }, { text: `${character}${pad}${character}` }, character],
          scratch, `${JSON.stringify(character)} at offset ${offset}`)
      }
    }
    // Mixed widths back to back, astral pairs at odd offsets and a short
    // high-entropy mixture, at the same tiny scratch.
    const next = random(scratch)
    assertChunked([{ text: `\ud800${'é—\udfff😀'.repeat(40)}\ud83d` }, { text: `a${'😀'.repeat(40)}` }, { text: entropy(2_000, next) }],
      scratch, 'mixed widths')
  }
  assert.throws(() => new TenantFleetSpool(() => false, undefined, 3), /at least 4 bytes/)
})

test('an oversized high-entropy row spans realistic chunks with the same bytes, never one chunk per row', () => {
  const next = random(17)
  const samples = [
    ['an oversized high-entropy row', [{ text: entropy(1_500_000, next) }]],
    ['astral pairs across every offset', [{ text: '😀'.repeat(5000) }, { text: `a${'😀'.repeat(5000)}` }]],
    ['lone surrogates and 2/3-byte characters', [{ text: `\ud800${'é—\udfff'.repeat(4000)}\ud83d` }]],
  ] as const
  for (const [label, rows] of samples) {
    for (const scratch of [4096, 65_536, CHUNK]) assertChunked(rows, scratch, label)
  }
  // The oversized row alone is longer than the route's own scratch: it is
  // encoded across more than one chunk rather than inflating as one block.
  const oversized = new TenantFleetSpool<any>()
  oversized.accept(samples[0][1][0])
  const spanned = oversized.finish()!
  assert.ok(spanned.bytes > CHUNK)
  assert.ok(spanned.chunks.length > 1)
  assert.ok(spanned.chunks.every(chunk => brotliDecompressSync(chunk).length <= CHUNK))
})

/** A response whose socket drains only when told to, with Express's own `set`. */
class SlowResponse extends EventEmitter implements TenantFleetHttpResponse {
  readonly app: any
  readonly set: (field: string, value: string) => unknown
  req = { method: 'GET', fresh: false }
  headersSent = false
  destroyed = false
  closed = false
  statusCode = 200
  ended = false
  pending = 0
  mostPending = 0
  writes: Buffer[] = []
  headers = new Map<string, unknown>()
  onWrite: (() => void) | null = null
  constructor(private readonly highWaterMark = 64 * 1024) {
    super()
    this.app = new ExpressAdapter().getInstance()
    this.set = this.app.response.set
  }
  getHeader(field: string) { return this.headers.get(field.toLowerCase()) }
  setHeader(field: string, value: unknown) { this.headers.set(field.toLowerCase(), value) }
  get(field: string) { return this.getHeader(field) as string | undefined }
  status(code: number) { this.statusCode = code }
  removeHeader(name: string) { this.headers.delete(name.toLowerCase()) }
  json(): never { throw new Error('the spool path never calls json') }
  write(chunk: Uint8Array) {
    this.headersSent = true
    this.writes.push(Buffer.from(chunk))
    this.pending += chunk.length
    this.mostPending = Math.max(this.mostPending, this.pending)
    this.onWrite?.()
    return this.pending < this.highWaterMark
  }
  drain() { this.pending = 0; this.emit('drain') }
  end() { this.headersSent = true; this.ended = true }
  destroy() { this.destroyed = true; this.closed = true; this.emit('close') }
  waiting() { return this.listenerCount('drain') + this.listenerCount('close') }
}

function spooled(rows: unknown[]) {
  const spool = new TenantFleetSpool<unknown>()
  for (const row of rows) spool.accept(row)
  return spool.finish()!
}

test('the send stays one chunk ahead of the reader, releases chunks as it goes and leaves no listener', async () => {
  const rows = highEntropyRows(60, 90_000, 23)
  const body = spooled(rows)
  const total = body.chunks.length
  const expected = Buffer.from(JSON.stringify({ tenants: rows }), 'utf8')
  assert.ok(total > 2)
  const response = new SlowResponse()
  const released: number[] = []
  const reader = setInterval(() => {
    released.push(body.chunks.filter(chunk => chunk.length === 0).length)
    response.drain()
  }, 1)
  try {
    await sendSpooledTenantFleet(response, body, { etag: 'weak' })
  } finally {
    clearInterval(reader)
  }
  assert.ok(Buffer.concat(response.writes).equals(expected))
  assert.ok(response.ended)
  assert.ok(response.writes.every(write => write.length <= CHUNK))
  assert.ok(response.mostPending <= CHUNK, 'one inflated chunk in flight at most')
  assert.ok(released.some(count => count > 0 && count < total), 'chunks are released while the rest are still spooled')
  assert.equal(body.chunks.length, 0, 'nothing is retained once sent')
  assert.equal(response.waiting(), 0, 'no drain or close listener is left behind')
})

test('a close during a drain wait, or before the wait registers, settles the send with no hang and no listener', async () => {
  const rows = highEntropyRows(20, 90_000, 29)
  // Mid-send: waiting for the reader, then the client goes away.
  const waiting = new SlowResponse()
  const body = spooled(rows)
  const sending = sendSpooledTenantFleet(waiting, body, { etag: 'weak' })
  await settle(2)
  assert.equal(waiting.writes.length, 1)
  assert.equal(waiting.waiting(), 2, 'waiting on drain and close')
  waiting.destroy()
  await sending
  assert.equal(waiting.writes.length, 1)
  assert.equal(waiting.ended, false)
  assert.equal(waiting.waiting(), 0)
  assert.equal(body.chunks.length, 0, 'the spool is released')
  // The close is emitted inside the write itself: before any listener exists.
  const early = new SlowResponse()
  early.onWrite = () => { early.onWrite = null; early.destroy() }
  await sendSpooledTenantFleet(early, spooled(rows), { etag: 'weak' })
  assert.equal(early.writes.length, 1)
  assert.equal(early.ended, false)
  assert.equal(early.waiting(), 0)
  // Closed while `destroyed` is still false, with its event already gone.
  const flagged = new SlowResponse()
  flagged.onWrite = () => { flagged.onWrite = null; flagged.closed = true }
  await sendSpooledTenantFleet(flagged, spooled(rows), { etag: 'weak' })
  assert.equal(flagged.writes.length, 1)
  assert.equal(flagged.waiting(), 0)
  // Gone before the send: nothing is written at all.
  const before = new SlowResponse()
  before.destroy()
  await sendSpooledTenantFleet(before, spooled(rows), { etag: 'weak' })
  assert.equal(before.writes.length, 0)
  assert.equal(before.headersSent, false)
  assert.equal(before.headers.size, 0, 'not even a header is set for a client that is gone')
  const goneHead = new SlowResponse()
  goneHead.req = { method: 'HEAD', fresh: false }
  goneHead.destroy()
  await sendSpooledTenantFleet(goneHead, spooled(rows), { etag: 'weak' })
  assert.equal(goneHead.ended, false)
  assert.equal(goneHead.headers.size, 0)
  // The wait itself: a response that is gone before it registers settles at once.
  const closedFirst = new SlowResponse()
  closedFirst.destroy()
  await tenantFleetDrained(closedFirst)
  assert.equal(closedFirst.waiting(), 0)
  for (const event of ['drain', 'close'] as const) {
    const open = new SlowResponse()
    const wait = tenantFleetDrained(open)
    assert.equal(open.waiting(), 2)
    open.emit(event)
    await wait
    assert.equal(open.waiting(), 0, `settled by ${event}, every listener removed`)
  }
})

test('a HEAD or a fresh request ends with the headers alone and never inflates a chunk', async () => {
  const rows = highEntropyRows(20, 90_000, 41)
  const expected = Buffer.from(JSON.stringify({ tenants: rows }), 'utf8')
  for (const [label, req, status] of [['HEAD', { method: 'HEAD', fresh: false }, 200], ['fresh', { method: 'GET', fresh: true }, 304]] as const) {
    const response = new SlowResponse()
    response.req = req
    const body = spooled(rows)
    await sendSpooledTenantFleet(response, body, { etag: 'weak' })
    assert.equal(response.writes.length, 0, `${label}: no chunk is inflated or written`)
    assert.ok(response.ended)
    assert.equal(response.statusCode, status)
    assert.equal(body.chunks.length, 0, `${label}: the spool is released`)
    if (status === 200) assert.equal(response.get('Content-Length'), String(expected.length))
    else assert.equal(response.get('Content-Length'), undefined)
  }
})

test('a 204 or 205 set before the reply is answered exactly as res.json answers it', async () => {
  const rows = highEntropyRows(8, 9_000, 43)
  for (const code of [204, 205]) {
    const nest = nestExpress()
    nest.nestRoute('/legacy', async (_request, response) => {
      response.status(code)
      nest.adapter.reply(response, { tenants: rows })
    })
    nest.nestRoute('/spooled', async (_request, response) => {
      response.status(code)
      const reply = tenantFleetReply<unknown>(response)
      assert.ok(reply.sink instanceof TenantFleetSpool)
      for (const row of rows) reply.sink.accept(row)
      await reply.send()
    })
    for (const variant of [{}, { method: 'HEAD' }] as Exchange[]) {
      const legacy = await exchange(nest.app, '/legacy', variant)
      assert.match(headerBlock(legacy), new RegExp(`^HTTP/1\\.1 ${code} `))
      assert.ok((await exchange(nest.app, '/spooled', variant)).equals(legacy), `${code} ${JSON.stringify(variant)}: same bytes`)
    }
  }
})

test('when the audit request itself is refused, the tail emits each row as soon as it is served', async () => {
  const served = fleet(40)
  // Not a UUID: the reader refuses the whole request before any read, so every
  // tenant is served by the tail, unread -- and nothing is held for the end.
  served.tenants[5]!.id = 'not-a-uuid'
  const writesAtRow: number[] = []
  const { rows, sink } = tee<any>(null, () => writesAtRow.push(served.writes.length))
  await served.service.serveFleetForIdentity(identity, sink)
  assert.deepEqual(served.warnings, ['Tenant audit evidence read was unusable: INVALID_SCOPE'])
  assert.equal(served.reads.length, 0)
  assert.deepEqual(rows.map(row => row.id), served.tenants.map(t => t.id))
  assert.ok(rows.every(row => row.tenantHealth.auditEvidence.status === 'UNREAD'))
  assert.deepEqual(writesAtRow, rows.map((_, index) => index + 1), 'row i is emitted right after the i-th publication')
})

test('a real socket that closes mid-send ends the route without a hang', async () => {
  const nest = nestExpress()
  const rows = highEntropyRows(40, 90_000, 31)
  spooledRoute(nest, '/spooled', () => rows)
  const raw = await exchange(nest.app, '/spooled', {}, { highWaterMark: 16 * 1024, asyncDrain: true, destroyAfterBytes: 2 * CHUNK })
  await Promise.all(nest.handled)
  assert.equal(raw.how, 'close')
  assert.ok(raw.length < Number(/\r\nContent-Length: (\d+)\r\n/.exec(headerBlock(raw))![1]))
  assert.equal(raw.response.listenerCount('drain'), 0)
})

test('a client gone during the traversal: every tenant still publishes, and nothing is serialized for it', async () => {
  const served = fleet(100)
  const response = new SlowResponse()
  const reply = tenantFleetReply<any>(response)
  assert.ok(reply.sink instanceof TenantFleetSpool)
  let rows = 0
  const sink = { accept(row: any) { rows += 1; if (rows === 20) response.destroy(); reply.sink.accept(row) } }
  await served.service.serveFleetForIdentity(identity, sink)
  assert.equal(served.writes.length, 100, 'publication is not tied to the client')
  assert.equal((reply.sink as TenantFleetSpool<any>).spooledBytes(), 0, 'the spool was discarded')
  await reply.send()
  assert.equal(response.writes.length, 0)
  assert.equal(response.ended, false)
})

test('the spool counts the whole string the route used to build, and refuses it past the same limit', () => {
  let v8: unknown
  try { 'x'.repeat(2 ** 30) } catch (error) { v8 = error }
  assert.ok(v8 instanceof RangeError)
  const spool = new TenantFleetSpool<any>(() => false, 200)
  spool.accept({ id: 'a'.repeat(150) })
  assert.throws(() => spool.accept({ id: 'b'.repeat(150) }),
    (error) => error instanceof RangeError && error.message === (v8 as RangeError).message)
  assert.equal(spool.finish(), null, 'a refused body is discarded')
  const row = { k: 'z'.repeat(100) }
  const exact = 12 + JSON.stringify(row).length + 2
  const fits = new TenantFleetSpool<any>(() => false, exact)
  fits.accept(row)
  assert.equal(fits.finish()!.bytes, exact, 'exactly at the limit is still a body')
  const over = new TenantFleetSpool<any>(() => false, exact - 1)
  over.accept(row)
  assert.throws(() => over.finish(), (error) => error instanceof RangeError && error.message === 'Invalid string length',
    'one code unit past the limit is refused')
  // The route's own spool counts against V8's limit itself, not a stand-in.
  const routeSpool = tenantFleetReply<any>(new SlowResponse()).sink
  assert.ok(routeSpool instanceof TenantFleetSpool)
  assert.equal((routeSpool as TenantFleetSpool<any>).maxStringLength, bufferConstants.MAX_STRING_LENGTH)
})

test('overlapping callers on the real route each get their own complete body under backpressure', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW.getTime() })
  // One fleet, both callers: the fixture's noise plus high-entropy oversized rows.
  const served = fleet(120, { name: slot => slot % 30 === 0 ? `Fleet ${slot} ${entropy(1_200_000, random(slot))}` : undefined })
  const order: string[] = []
  const seen = new Map<string, any[]>()
  const nest = nestExpress()
  nest.nestRoute('/api/tenants', (request, response) => {
    const label = String(request.headers['x-caller'])
    const rows: any[] = []
    seen.set(label, rows)
    const counting = Object.create(served.service)
    counting.serveFleetForIdentity = (who: never, sink: TenantFleetSink<any>) =>
      served.service.serveFleetForIdentity(who, { accept(row: any) { order.push(label); rows.push(row); sink.accept(row) } })
    return new TenantsController(counting, {} as never).list({ ...request, auth: identity } as never, response)
  })
  const wire = { highWaterMark: 64 * 1024, asyncDrain: true }
  const [a, b] = await Promise.all([
    exchange(nest.app, '/api/tenants', { headers: { 'x-caller': 'A' } }, wire),
    exchange(nest.app, '/api/tenants', { headers: { 'x-caller': 'B' } }, wire),
  ])
  const generator = nest.app.get('etag fn') as (body: Buffer) => string
  for (const [label, raw] of [['A', a], ['B', b]] as const) {
    const body = bodyOf(raw)
    const expected = Buffer.from(JSON.stringify({ tenants: seen.get(label) }), 'utf8')
    assert.equal(seen.get(label)!.length, 120)
    assert.ok(body.equals(expected), `${label}: its own complete body`)
    assert.equal(etagOf(raw), generator(expected), `${label}: Express's tag for exactly those bytes`)
    assert.equal(Number(/\r\nContent-Length: (\d+)\r\n/.exec(headerBlock(raw))![1]), expected.length)
    assert.ok(raw.writes.every(size => size <= CHUNK + 1024), `${label}: no write beyond one chunk and its headers`)
  }
  assert.ok(order.indexOf('B') < order.lastIndexOf('A') && order.indexOf('A') < order.lastIndexOf('B'),
    'the two traversals interleave row emission')
})

test('what the spool retains is measured, not bounded: small for the fleet fixture, near the body when rows resist compression', async (t) => {
  const served = fleet(1001)
  const fixture = new TenantFleetSpool<any>()
  await served.service.serveFleetForIdentity(identity, fixture)
  const fixtureHeld = fixture.spooledBytes()
  const fixtureBody = fixture.finish()!
  // What is counted is what is held: no chunk is a view of a larger zlib buffer.
  assert.ok(fixtureBody.chunks.every(chunk => chunk.buffer.byteLength === chunk.length))
  const noisy = new TenantFleetSpool<any>()
  for (const row of highEntropyRows(200, 90_000, 37)) noisy.accept(row)
  const noisyHeld = noisy.spooledBytes()
  const noisyBody = noisy.finish()!
  const ratio = (held: number, body: { bytes: number }) => (held / body.bytes).toFixed(3)
  t.diagnostic(`spool/body: fleet fixture ${ratio(fixtureHeld, fixtureBody)} of ${fixtureBody.bytes} B; `
    + `high-entropy ${ratio(noisyHeld, noisyBody)} of ${noisyBody.bytes} B`)
  assert.ok(fixtureHeld < fixtureBody.bytes / 20)
  assert.ok(noisyHeld > noisyBody.bytes / 2, 'high-entropy rows keep most of their size')
  assert.ok(noisyHeld < noisyBody.bytes * 1.01 + 4096, 'and never meaningfully more than the body')
})

