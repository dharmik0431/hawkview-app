/**
 * INERT `pg` REPLACEMENT, used only by the import observer.
 *
 * It records the real adapter's actual client wiring -- the options it
 * constructs a Client with, and every `connect`, `query` and `end` call -- and
 * never opens a socket, resolves a name or speaks the PostgreSQL protocol.
 *
 * It answers just enough for the driver to reach its first deployment attempt,
 * so the recorded log can show the real `spawnSync` request as well. Beyond
 * that it returns nothing and the driver refuses, which is the expected end of
 * an inert run.
 *
 * The provider-like model runs before that first deployment, so its two reads
 * are answered too, as a PostgreSQL 16 server answers them: `service_role` is
 * absent until the fixture's own CREATE ROLE has been sent, and afterwards the
 * default-privilege inventory holds exactly the three entries those fixture
 * statements make for the connecting role. The values are written out here,
 * not imported from the witness, so the stub cannot simply echo the oracle.
 */
const observer = globalThis.__HAW70_OBSERVER__
const record = (kind, detail) => { observer?.record(kind, detail) }

/** Set once the provider fixture's CREATE ROLE has been sent, as a server would. */
let providerRoleCreated = false

/** The three entries `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON
 * TABLES | SEQUENCES | FUNCTIONS TO service_role` leaves on PostgreSQL 16,
 * exploded one row per privilege, for and granted by the connecting role. */
const PROVIDER_DEFAULTS = [
  ['f', ['EXECUTE']],
  ['r', ['DELETE', 'INSERT', 'REFERENCES', 'SELECT', 'TRIGGER', 'TRUNCATE', 'UPDATE']],
  ['S', ['SELECT', 'UPDATE', 'USAGE']],
].flatMap(([objectType, privileges]) => privileges.map(privilege => ({
  object_type: objectType, schema_name: 'public', for_role: 'hawkview_ci',
  grantee: 'service_role', grantor: 'hawkview_ci', privilege_type: privilege,
  is_grantable: false })))

/** Canned answers keyed by a distinctive fragment of the driver's own SQL. */
function answer(sql) {
  if (sql.includes('current_database()')) {
    return [{ database: 'hawkview_ci', user: 'hawkview_ci', port: 5432,
      version_num: '160004', time_zone: 'UTC' }]
  }
  if (sql.includes('to_regclass')) return [{ public_objects: '0', history_present: false }]
  if (sql.includes('CREATE ROLE "service_role"')) {
    providerRoleCreated = true
    return []
  }
  if (sql.includes('applier_superuser')) {
    return [{ present: providerRoleCreated, superuser: false, can_login: false,
      bypass_rls: providerRoleCreated, memberships: 0, applier_superuser: true }]
  }
  if (sql.includes('pg_default_acl')) return providerRoleCreated ? PROVIDER_DEFAULTS : []
  return []
}

export class Client {
  constructor(options) {
    // The ACTUAL options the adapter built, recorded field by field. The
    // password is recorded only as a length, never as a value.
    const { password, ...rest } = options ?? {}
    record('pg:construct', JSON.stringify({
      ...rest, passwordLength: typeof password === 'string' ? password.length : null }))
    this.ended = 0
    if (process.env.HAW70_OBSERVER_PG_CONNECT_REJECTS === '1') this.failConnect = true
  }

  async connect() {
    record('pg:connect', this.failConnect === true ? 'rejecting' : 'accepted')
    if (this.failConnect === true) throw new Error('INERT STUB: connect refused')
  }

  async query(sql, parameters) {
    record('pg:query', JSON.stringify({
      sql: String(sql).replace(/\s+/g, ' ').trim().slice(0, 120),
      parameterCount: Array.isArray(parameters) ? parameters.length : 0 }))
    return { rows: answer(String(sql)) }
  }

  async end() {
    this.ended += 1
    record('pg:end', String(this.ended))
  }
}

export default { Client }
