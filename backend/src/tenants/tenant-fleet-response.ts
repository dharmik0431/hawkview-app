import { constants as bufferConstants } from 'node:buffer'
import { createHash, type Hash } from 'node:crypto'
import { brotliCompressSync, brotliDecompressSync, constants as zlibConstants } from 'node:zlib'

/**
 * GET /api/tenants: SETTLE, SPOOL, THEN SEND.
 *
 * WHAT FAILED. The route held its whole answer three times at once: every
 * served row as live objects, `res.json`'s JSON string of all of them, and
 * `res.send`'s UTF-8 Buffer of that string, hashed once more for the ETag. At
 * 1,001 bare tenants each copy is ~88 MB, and the registered fleet witness
 * measured 169-317 MiB of RSS growth against its 192 MiB budget with
 * instrumentation off (run 47118007984).
 *
 * WHAT HAPPENS INSTEAD. The traversal hands each served row here exactly once,
 * in response order, as soon as the page it belongs to has settled --
 * publication included. The row is serialized at once (`JSON.stringify` of
 * that row, which is byte-identical to its slice of `JSON.stringify({ tenants
 * })`), encoded into one reusable scratch buffer, folded into the running
 * SHA-1 and byte count, and each full scratch is compressed into an in-memory
 * spool. The row object is then dropped. Headers are written only after the
 * traversal has finished -- every read and every publication it awaits, every
 * step that can fail -- and exactly as Express's `res.json` -> `res.send`
 * writes them:
 * Content-Type, Content-Length, the ETag over the same bytes, `req.fresh` ->
 * 304, and HEAD without a body. The spool is then inflated one chunk at a time
 * onto the socket, waiting for 'drain' (or a close) between chunks.
 *
 * BOUNDED BY CONSTRUCTION. Live served rows while the audit pages settle: one
 * page (16), not the fleet. Encoded bytes awaiting compression: the scratch,
 * `TENANT_FLEET_SPOOL_CHUNK_BYTES`. Each spooled chunk inflates to at most
 * that many bytes, whatever one row's size or content -- a row longer than the
 * scratch is encoded across chunks, never split inside a character -- so at
 * most one inflated chunk is in flight to the socket. No whole-body string or
 * Buffer is ever built.
 *
 * NOT BOUNDED, AND MEASURED INSTEAD. One row's own JSON string while it is
 * spooled. After an audit page REJECTS -- an unexpected throw while serving a
 * tenant that has evidence -- every row from that page to the end is held
 * until the traversal is over, exactly as `return { tenants: mapped }` held
 * them, so a straggler that settles meanwhile still wins as it did before;
 * that path builds no whole-body string or Buffer either, and the registered
 * fleet witness does not measure it. Such a page's `Promise.all` stragglers
 * can also still be publishing when the response is written, as before. The tenant read: one pre-clock `findMany`, retained for the
 * traversal exactly as before, with the per-scope observation map. The spool:
 * it grows with the body, compressed -- a small fraction of it for the
 * registered fleet, approaching the body itself for incompressible rows --
 * and it is released chunk by chunk as it is sent. Short-lived garbage
 * (per-row strings, per-chunk buffers), whose release depends on the collector.
 *
 * WHAT CANNOT BE PROVED IS NOT SPOOLED. Byte parity is claimed only where it
 * is proved before the traversal starts: Express's JSON defaults (no replacer,
 * spaces or escape); an ETag generator that IS the function Express compiles
 * for 'weak' or 'strong' -- identity, not agreement on sample bodies -- or no
 * generator; `res.set` producing the Content-Type that `res.send`'s charset
 * step leaves unchanged; and no Content-Type or ETag set before the handler.
 * Anything else is answered by collecting the rows and calling `res.json` on
 * them, exactly as the route did before.
 */

/** Receives the fleet's served rows: each exactly once, in response order. */
export interface TenantFleetSink<Row> {
  accept(row: Row): void
}

/** The whole fleet in memory: `listForIdentity`'s `{ tenants }`, and the fallback reply. */
export class TenantFleetCollector<Row> implements TenantFleetSink<Row> {
  readonly rows: Row[] = []

  accept(row: Row) {
    this.rows.push(row)
  }
}

/** A slot whose row has been handed to the sink. Truthy, so the traversal's tail skips it. */
export const EMITTED: unique symbol = Symbol('tenant fleet row emitted')
export type TenantFleetSlot<Row> = Row | typeof EMITTED | undefined

/**
 * ORDERED, EXACTLY-ONCE EMISSION over the traversal's slots.
 *
 * A row is emitted when every row before it has been, and never while a page
 * is settling: `hold()` precedes a page's mapping and `release()` follows it,
 * so a page that rejects -- its `Promise.all` stragglers may still assign its
 * slots, and the tail serves whatever is unassigned -- stays held, and every
 * remaining slot is read once the traversal is over, as `return { tenants:
 * mapped }` used to read them. An emitted slot keeps the `EMITTED` marker, so
 * the row object is released and the tail still treats the tenant as served.
 * A straggler that settles even later writes into a slot that has already been
 * emitted: nothing reads it again, so it cannot change what was spooled.
 *
 * A SINK FAILURE IS DEFERRED, NOT SWALLOWED. Emission runs inside the audit
 * traversal's catch, which would otherwise turn a serialization failure into
 * "audit evidence unusable" and carry on. The first failure is kept, nothing
 * more is handed to the sink, and `finish()` throws it -- after every
 * publication the traversal awaited, before any byte, which is where
 * `res.json` used to throw.
 */
export class TenantFleetEmission<Row> {
  private next = 0
  private held = false
  private failure: { readonly error: unknown } | null = null

  constructor(
    private readonly slots: Array<TenantFleetSlot<Row>>,
    private readonly sink: TenantFleetSink<Row>,
  ) {}

  hold() {
    this.held = true
  }

  release() {
    this.held = false
    this.advance()
  }

  advance() {
    if (this.held) return
    while (this.next < this.slots.length) {
      const slot = this.slots[this.next]
      if (slot === undefined) return
      this.slots[this.next] = EMITTED
      this.next += 1
      if (this.failure !== null) continue
      try {
        this.sink.accept(slot as Row)
      } catch (error) {
        this.failure = { error }
      }
    }
  }

  finish() {
    this.held = false
    this.advance()
    if (this.failure !== null) throw this.failure.error
    // Unreachable while the tail serves every unassigned slot; a hole here is a
    // traversal defect, and it fails before any byte rather than serializing.
    if (this.next !== this.slots.length) {
      throw new Error(`A served fleet row is missing at position ${this.next}`)
    }
  }
}

const OPEN = '{"tenants":['
const CLOSE = ']}'
export const TENANT_FLEET_SPOOL_CHUNK_BYTES = 1 << 20
/** Room for any one character: a scalar value is at most 4 UTF-8 bytes. */
const SMALLEST_SCRATCH_BYTES = 4
const BROTLI_QUALITY = 4
const BROTLI_WINDOW_BITS = 22
const utf8 = new TextEncoder()

export type SpooledTenantFleet = {
  /** UTF-8 bytes of the whole body. */
  readonly bytes: number
  /** SHA-1 of the whole body, base64, as Express's ETag generator computes it. */
  readonly sha1: string
  /** The body, compressed one chunk at a time, in order. */
  readonly chunks: Buffer[]
}

/**
 * The body, serialized row by row into a compressed spool.
 *
 * ENCODING. `TextEncoder.encodeInto` fills the scratch with whole characters
 * only and reports how much of the string it consumed, so a string longer
 * than the room left is continued in the next chunk at a character boundary.
 * Its UTF-8 is the UTF-8 `Buffer.from(text, 'utf8')` produces, lone
 * surrogates included (both write U+FFFD), so the concatenated chunks are the
 * bytes `res.send` would have sent.
 *
 * THE SAME FAILURE AT THE SAME LIMIT. `JSON.stringify` of the whole body threw
 * `RangeError: Invalid string length` once it passed V8's maximum string
 * length; no single string here ever gets that long, so the spool counts the
 * code units the whole string would have had and throws the same error past
 * the same limit, rather than answering a body the route used to refuse.
 */
export class TenantFleetSpool<Row> implements TenantFleetSink<Row> {
  private scratch: Buffer | null
  private used = 0
  private rows = 0
  private units = 0
  private bytes = 0
  private readonly digest: Hash = createHash('sha1')
  private chunks: Buffer[] = []
  private discarded = false

  constructor(
    /** True once nothing written could reach the client. */
    private readonly abandoned: () => boolean = () => false,
    readonly maxStringLength: number = bufferConstants.MAX_STRING_LENGTH,
    scratchBytes: number = TENANT_FLEET_SPOOL_CHUNK_BYTES,
  ) {
    if (!Number.isInteger(scratchBytes) || scratchBytes < SMALLEST_SCRATCH_BYTES) {
      throw new RangeError(`The spool scratch needs at least ${SMALLEST_SCRATCH_BYTES} bytes`)
    }
    this.scratch = Buffer.allocUnsafe(scratchBytes)
    this.append(OPEN)
  }

  accept(row: Row) {
    if (this.discarded) return
    // The client is gone: publication goes on, serialization for nobody stops.
    if (this.abandoned()) {
      this.discard()
      return
    }
    // Array-element semantics: a value JSON cannot represent is `null`.
    const json = JSON.stringify(row) ?? 'null'
    if (this.rows > 0) this.append(',')
    this.append(json)
    this.rows += 1
  }

  /** Close the body; null once it was discarded. */
  finish(): SpooledTenantFleet | null {
    if (this.discarded) return null
    this.append(CLOSE)
    this.flush()
    const chunks = this.chunks
    this.chunks = []
    this.scratch = null
    return { bytes: this.bytes, sha1: this.digest.digest('base64'), chunks }
  }

  /** Memory the spool holds: its chunks' backing stores, for the working-set evidence. */
  spooledBytes() {
    return this.chunks.reduce((total, chunk) => total + chunk.buffer.byteLength, 0)
  }

  private discard() {
    this.discarded = true
    this.scratch = null
    this.chunks = []
  }

  private append(text: string) {
    this.units += text.length
    if (this.units > this.maxStringLength) {
      this.discard()
      throw new RangeError('Invalid string length')
    }
    let rest = text
    for (;;) {
      const { read, written } = utf8.encodeInto(rest, this.scratch!.subarray(this.used))
      this.used += written
      if (read === rest.length) return
      // Full: what did not fit starts the next chunk. The scratch holds any one
      // character, so an emptied scratch always makes progress.
      rest = rest.slice(read)
      this.flush()
    }
  }

  private flush() {
    if (this.used === 0) return
    const bytes = this.scratch!.subarray(0, this.used)
    this.digest.update(bytes)
    this.bytes += bytes.length
    const compressed = brotliCompressSync(bytes, {
      params: {
        [zlibConstants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY,
        [zlibConstants.BROTLI_PARAM_LGWIN]: BROTLI_WINDOW_BITS,
        [zlibConstants.BROTLI_PARAM_SIZE_HINT]: bytes.length,
      },
    })
    // Output that fit zlib's one output buffer comes back as a view of that
    // whole 16 KiB buffer; keep exactly the compressed bytes instead.
    this.chunks.push(compressed.byteLength === compressed.buffer.byteLength ? compressed : ownCopy(compressed))
    this.used = 0
  }
}

/** The part of Express's application the reply reads. */
export interface TenantFleetHttpApplication {
  get(setting: string): unknown
  set(setting: string, value: unknown): unknown
}

/** The part of Express's response the reply uses. */
export interface TenantFleetHttpResponse {
  readonly app: TenantFleetHttpApplication
  readonly req: { readonly method: string; readonly fresh: boolean }
  readonly headersSent: boolean
  readonly destroyed: boolean
  readonly closed?: boolean
  readonly statusCode: number
  get(field: string): string | undefined
  set(field: string, value: string): unknown
  status(code: number): unknown
  removeHeader(name: string): void
  json(body: unknown): unknown
  write(chunk: Uint8Array): boolean
  end(): unknown
  destroy(): unknown
  once(event: 'drain' | 'close', listener: () => void): unknown
  removeListener(event: 'drain' | 'close', listener: () => void): unknown
}

export interface TenantFleetReply<Row> {
  readonly sink: TenantFleetSink<Row>
  /** Called once the traversal has finished: every byte the client receives is written here. */
  send(): Promise<void>
}

/** How the spooled reply frames the body, proved before the traversal starts. */
export type TenantFleetFraming = { readonly etag: 'weak' | 'strong' | null }

/** Express's ETag for a body: the `etag` package's tag over its bytes. */
export function tenantFleetEntityTag(bytes: number, sha1: string, weak: boolean) {
  const tag = `"${bytes.toString(16)}-${sha1.substring(0, 27)}"`
  return weak ? `W/${tag}` : tag
}

/** The value `res.json` gives Content-Type, and the one `res.send`'s `setCharset(type, 'utf-8')` returns unchanged. */
const JSON_CONTENT_TYPE = 'application/json; charset=utf-8'

/**
 * The function Express itself installs as 'etag fn' for an 'etag' setting.
 *
 * `app.set('etag', value)` stores the setting and compiles it into
 * 'etag fn'. Running that same `set` on a throwaway settings holder yields the
 * very function -- the same module's -- that the setting would install, without
 * touching the application. Undefined if it cannot be derived.
 */
function compiledEntityTagGenerator(app: TenantFleetHttpApplication, setting: 'weak' | 'strong') {
  const holder = { settings: {} as Record<string, unknown>, set: app.set }
  try {
    holder.set('etag', setting)
  } catch {
    return undefined
  }
  return holder.settings['etag fn']
}

/** What `res.set('Content-Type', 'application/json')` stores, derived without touching the response. */
function contentTypeSetBy(response: TenantFleetHttpResponse) {
  let stored: unknown
  const holder = { set: response.set, setHeader: (_field: string, value: unknown) => { stored = value } }
  try {
    holder.set('Content-Type', 'application/json')
  } catch {
    return undefined
  }
  return stored
}

/**
 * Whether the spooled reply provably sends what `res.json({ tenants })`
 * would, judged from the application and response before the traversal.
 * Null means "not provable here": the reply then calls `res.json` itself.
 */
export function tenantFleetFraming(response: TenantFleetHttpResponse): TenantFleetFraming | null {
  if (response.headersSent) return null
  const app = response.app
  if (app.get('json replacer') || app.get('json spaces') || app.get('json escape')) return null
  if (response.get('Content-Type') !== undefined || response.get('ETag') !== undefined) return null
  if (contentTypeSetBy(response) !== JSON_CONTENT_TYPE) return null
  const generator = app.get('etag fn')
  // `res.send` generates a tag only from a function.
  if (typeof generator !== 'function') return { etag: null }
  if (generator === compiledEntityTagGenerator(app, 'weak')) return { etag: 'weak' }
  if (generator === compiledEntityTagGenerator(app, 'strong')) return { etag: 'strong' }
  return null
}

/**
 * The reply for one request: a sink for the traversal, then `send()`.
 *
 * Nothing is written before `send()`, so a traversal that throws -- account
 * resolution, the tenant read, mapping, a deferred serialization failure --
 * still reaches Nest's exception filter with no header sent, and the client
 * gets exactly the 401/403/500 it got before.
 */
export function tenantFleetReply<Row>(response: TenantFleetHttpResponse): TenantFleetReply<Row> {
  const framing = tenantFleetFraming(response)
  if (framing === null) {
    const collector = new TenantFleetCollector<Row>()
    return {
      sink: collector,
      send: async () => {
        response.json({ tenants: collector.rows })
      },
    }
  }
  const spool = new TenantFleetSpool<Row>(() => gone(response))
  return {
    sink: spool,
    send: async () => {
      await sendSpooledTenantFleet(response, spool.finish(), framing)
    },
  }
}

/** Nothing written now can reach the client. */
function gone(response: TenantFleetHttpResponse) {
  return response.destroyed || response.closed === true
}

/**
 * Resolves on 'drain' or a close, whichever comes first, and leaves no
 * listener behind. A close that happened before the listeners existed was
 * already emitted, so the state is read again once they are registered.
 */
export function tenantFleetDrained(response: TenantFleetHttpResponse) {
  return new Promise<void>((resolve) => {
    const settle = () => {
      response.removeListener('drain', settle)
      response.removeListener('close', settle)
      resolve()
    }
    response.once('drain', settle)
    response.once('close', settle)
    if (gone(response)) settle()
  })
}

/**
 * Express's `res.json` -> `res.send`, header for header, over a spooled body.
 *
 * The order of `set` calls is Express's (Content-Type, Content-Length, ETag),
 * which is also the order the headers are written in. Content-Type goes
 * through Express's own `set`; `tenantFleetFraming` has already proved that
 * this stores the value `res.send`'s charset step leaves unchanged.
 */
export async function sendSpooledTenantFleet(
  response: TenantFleetHttpResponse,
  body: SpooledTenantFleet | null,
  framing: TenantFleetFraming,
) {
  // Nothing can reach a client that is gone; there is nothing to send.
  if (body === null || gone(response)) {
    if (body !== null) body.chunks.length = 0
    return
  }
  response.set('Content-Type', 'application/json')
  response.set('Content-Length', String(body.bytes))
  if (framing.etag !== null) {
    response.set('ETag', tenantFleetEntityTag(body.bytes, body.sha1, framing.etag === 'weak'))
  }
  if (response.req.fresh) response.status(304)
  let bodyless = response.req.method === 'HEAD'
  if (response.statusCode === 204 || response.statusCode === 304) {
    response.removeHeader('Content-Type')
    response.removeHeader('Content-Length')
    response.removeHeader('Transfer-Encoding')
    bodyless = true
  }
  if (response.statusCode === 205) {
    response.set('Content-Length', '0')
    response.removeHeader('Transfer-Encoding')
    bodyless = true
  }
  const chunks = body.chunks
  if (bodyless) {
    chunks.length = 0
    response.end()
    return
  }
  try {
    for (let index = 0; index < chunks.length; index += 1) {
      if (gone(response)) break
      const bytes = brotliDecompressSync(chunks[index]!)
      // Released as it is sent, so the spool shrinks while the socket drains.
      chunks[index] = EMPTY
      if (!response.write(bytes) && !gone(response)) await tenantFleetDrained(response)
    }
    if (!gone(response)) response.end()
  } catch (error) {
    if (response.headersSent) {
      // AFTER HEADERS a failure cannot become a status. Content-Length is
      // already promised, so the connection is reset rather than ended short --
      // a short end would leave the client waiting for bytes that never come --
      // and the error goes on to Nest, which logs it and ends the destroyed
      // response.
      response.destroy()
    } else {
      // Before the first byte, Nest's exception filter answers it. This body's
      // length and tag must not ride on that answer: Express keeps an ETag that
      // is already set rather than computing one for the error body.
      response.removeHeader('Content-Length')
      response.removeHeader('ETag')
    }
    throw error
  } finally {
    chunks.length = 0
  }
}

const EMPTY = Buffer.alloc(0)

/** `bytes` in a backing store of exactly its own length. */
function ownCopy(bytes: Buffer) {
  const copy = Buffer.allocUnsafeSlow(bytes.length)
  bytes.copy(copy)
  return copy
}
