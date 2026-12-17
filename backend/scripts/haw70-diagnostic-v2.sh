HAW70_PASTE="${HAW70_PASTE:-}x"; export HAW70_PASTE; sh <<'HAW70_EOF'
[ "${HAW70_PASTE:-}" = x ] || { echo "HAW70_ABORT repeated-paste-in-this-shell"; exit 1; }
[ -z "${HAW70_RAN:-}" ] || { echo "HAW70_ABORT nested-copy-in-one-paste"; exit 1; }
HAW70_RAN=1; export HAW70_RAN
cd /app || { echo "HAW70_ABORT cd-app-failed"; exit 1; }
[ -f ./node_modules/prisma/build/index.js ] || { echo "HAW70_ABORT prisma-cli-missing"; exit 1; }
if node <<'JS'
'use strict';
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const APP = '/app';
const NM = APP + '/node_modules/';
const PROC = '/proc';
const CGROUP = '/sys/fs/cgroup';
const NODE_PATH = '/usr/local/bin/node';
const MiB = 1048576;
const MIN_HEADROOM_MIB = 512;
const MEMORY_MARGIN_ESTABLISHED = false;
const PLAN_LIMIT_MIB = 2048;
const EXPECT = {
  release: '8acedbf42fffa9e9933d454280a7567589c33507',
  service_id_sha256: 'a277876e5f58e26a0fb7f9378e4b3e30a2be52a2ec80ce6f4a8514cc2bb0fd62',
  project_ref_sha256: '10ac379218eb10854788d60be1780031da4fb171d350874d993ca76f03997aa1',
  login_role: 'postgres',
  database: 'postgres',
  pooler_host_suffix: '.pooler.supabase.com',
  session_port: '5432',
  url_params: ['connection_limit', 'schema'],
  files: {
    'prisma.config.ts': '38a6a3afd47755eaed1e542667e19821f0f19ce4d84327b9536d2e3fe8ed7743',
    'package.json': '29f6a1ecbd50458ba7c5cc0b409796f19208cbce7e16e342341095493f575be2',
    'package-lock.json': 'e8a9a85ff4fa876f7c61693e938492026769b4b9115209a348c0110547e635dc',
    'prisma/schema.prisma': 'a5ff05f52bcdb8d65c97333861ae95f5e6479457943116fddca7f6ca2c7d7e75',
  },
  migrations_sha256: 'eb575ef3cad16e0ba3e330ab8c79a199f5c683862d7e987b1df51fae9482397f',
  migrations_files: 82,
  runtime: {
    'prisma/build/index.js': '763611d694b08952ced7c5abb3b9d61906fed0a8997d9214ac918a43928e0fc8',
    'prisma/build/cli.js': '5fc5393f390df177658f0a074e7e111a457fabc2109bb4f88ef05a386d1675cf',
    'prisma/config.js': 'c1bf15f0ca63cc6059e4725fc3dd7a207ae3c0269a3b71d7a8049d6a296d2e71',
    '@prisma/config/dist/index.js': 'ead13741d8e62af6e8daef3a1e034193cb196c6ef9a0c4284f87ceb8c603b32c',
    '@prisma/engines/dist/index.js': 'd182f6810a123ac2b40bf70944b814f3669155d91a60ebb5164866a8682bbd00',
    'c12/dist/index.mjs': 'aa96ae4e2cf6d0c09fceec3d4f3385a373cfff0c8ae3c19469bc88e6b594a02a',
    'jiti/lib/jiti.mjs': '48a7909df16a2a93e814d2c7a6f105eea7b291ae6bcb968fb2ca21a37cb61b1e',
    'jiti/dist/jiti.cjs': 'a0b3b8d5e06a0519c66b62179e29200533057920f6f11370546e979dacd24c49',
    'jiti/dist/babel.cjs': 'b3bc89a8dc40860fb6a7a78512bdfe5976c6253e6ded74b7d96ece803cac8701',
    'exsolve/dist/index.mjs': '75158fe005fd59f9d23056d7f04df5d3c0bcc366cd88c038b77a3895967204d5',
    'dotenv/config.js': 'cd401a4aeb31f30ee55c295b0b65fccb6f1a0e3b7dfd2def4f69dd2a13a8fef2',
    'dotenv/lib/main.js': '46c50c6399a53bde79a1f85e720a80a073cb959b21072fad44a98b1bde72c3c2',
    'dotenv/lib/env-options.js': '3f8b820081078d1c49737eb257d033881c6d16ee82322c33f229cd38fbb22108',
    'dotenv/lib/cli-options.js': '927537ee249dd941a5115b58ccadcc90c52bcbf9ae51cd5853251020686096e3',
  },
  prisma: '7.9.1',
  engines: '7.9.1',
  engines_commit: 'e922089b7d7502aff4249d5da3420f6fa55fc6ad',
  engine_file: 'schema-engine-debian-openssl-3.0.x',
  engine_target: 'debian-openssl-3.0.x',
};
const KEEP_NODE = ['NODE_ENV', 'NODE_VERSION'];
const OVERRIDE_NAMES = ['DEBUG', 'BINARY_DOWNLOAD_VERSION', 'XDG_CACHE_HOME', 'AWS_LAMBDA_FUNCTION_VERSION',
  'AWS_LAMBDA_JS_RUNTIME', 'GRACEFUL_FS_PLATFORM', 'TEST_GRACEFUL_FS_GLOBAL_PATCH', 'PREFIX', 'DESTDIR',
  '__IS_WSL_TEST__', '_ISEXE_TEST_PLATFORM_'];
const OVERRIDE = n => /^(PRISMA_|DOTENV_|JITI_|RUST_|LD_|FORCE_PANIC_|OPENSSL_)/.test(n) ||
  /^npm_config_/i.test(n) || (/^NODE_/.test(n) && KEEP_NODE.includes(n) === false) ||
  OVERRIDE_NAMES.includes(n);
const COMPARED = ['DATABASE_URL', 'DIRECT_URL', 'SHADOW_DATABASE_URL', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'PATH',
  'HOME', 'TMPDIR', 'TMP', 'TEMP', 'NODE_ENV', 'NODE_VERSION'];
const RELEVANT = n => OVERRIDE(n) || /^PG[A-Z0-9_]*$/.test(n) || /^(http|https|no)_proxy$/i.test(n) ||
  COMPARED.includes(n);
const out = { probe: 'HAW70_CONFIGURATION' };
const reasons = [];
const block = r => { reasons.push(r); };
const isNull = v => v === null || v === undefined;
const gone = s => (s === 'absent' ? 'missing' : 'unreadable');
function sha(data) { return crypto.createHash('sha256').update(data).digest('hex'); }
function errState(e) { return e && (e.code === 'ENOENT' || e.code === 'ENOTDIR') ? 'absent' : 'unreadable'; }
function readStr(p) {
  try { return { state: 'ok', text: fs.readFileSync(p, 'utf8') }; }
  catch (e) { return { state: errState(e) }; }
}
function presence(p) { try { fs.lstatSync(p); return 'present'; } catch (e) { return errState(e); } }
function listDir(p) {
  try { return { state: 'ok', names: fs.readdirSync(p) }; } catch (e) { return { state: errState(e) }; }
}
function summarise(states) {
  return states.includes('unreadable') ? 'unreadable' : (states.includes('present') ? 'present' : 'absent');
}
function presenceBlock(label, st) {
  if (st === 'present') block(label + '-present');
  if (st === 'unreadable') block(label + '-presence-unreadable');
}
function scanFile(p, needle) {
  let fd = null;
  try {
    fd = fs.openSync(p, 'r');
    const h = crypto.createHash('sha256');
    const buf = Buffer.alloc(MiB);
    let tail = Buffer.alloc(0);
    let found = false;
    for (;;) {
      const n = fs.readSync(fd, buf, 0, MiB, null);
      if (n === 0) break;
      h.update(buf.subarray(0, n));
      if (needle && found === false) {
        const win = Buffer.concat([tail, buf.subarray(0, n)]);
        found = win.includes(needle);
        tail = win.subarray(Math.max(0, win.length - needle.length + 1));
      }
    }
    return { state: 'ok', sha: h.digest('hex'), found };
  } catch (e) {
    return { state: errState(e) };
  } finally {
    if (isNull(fd) === false) { try { fs.closeSync(fd); } catch { fd = null; } }
  }
}
function safeName(n) { return /^[A-Za-z0-9_]{1,64}$/.test(n) ? n : 'unprintable-name'; }
function parseEnv(buf) {
  const m = new Map();
  for (const kv of buf.toString('utf8').split('\0')) {
    const i = kv.indexOf('=');
    if (i > 0) m.set(kv.slice(0, i), kv.slice(i + 1));
  }
  return m;
}
function checkPinned(path, want, label) {
  const r = scanFile(path, null);
  if (r.state === 'ok') {
    if (r.sha === want) return 'match';
    block(label + '-differs');
    return 'differs';
  }
  block(label + '-' + gone(r.state));
  return r.state;
}
function migrationsDigest(root) {
  const acc = [];
  let unreadable = false;
  const walk = (dir, rel) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const r = rel === '' ? e.name : rel + '/' + e.name;
      if (e.isDirectory()) walk(dir + '/' + e.name, r);
      else if (e.isFile()) {
        const s = scanFile(dir + '/' + e.name, null);
        if ((s.state === 'ok') === false) unreadable = true;
        acc.push([r, s.state === 'ok' ? s.sha : s.state]);
      } else acc.push([r, 'not-a-regular-file']);
    }
  };
  try { walk(root, ''); } catch (e) { return { state: errState(e), count: -1, digest: null }; }
  acc.sort((a, b) => (a[0] < b[0] ? -1 : (a[0] > b[0] ? 1 : 0)));
  const h = crypto.createHash('sha256');
  for (const [r, d] of acc) h.update(r + '\0' + d + '\n');
  return { state: unreadable ? 'unreadable' : 'ok', count: acc.length, digest: h.digest('hex') };
}
function checkRuntime(shellEnv) {
  const r = {};
  const semver = /^v[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}$/;
  r.node_version = semver.test(process.version) ? process.version : 'unexpected';
  r.exec_path_expected = process.execPath === NODE_PATH;
  r.node_major_expected = process.version.startsWith('v22.');
  r.node_version_env_matches = 'v' + shellEnv.get('NODE_VERSION') === process.version;
  r.home_absolute = os.homedir().startsWith('/');
  out.runtime = r;
  if (r.exec_path_expected === false) block('node-runtime-path-unexpected');
  if ((r.node_major_expected && r.node_version_env_matches) === false) {
    block('node-runtime-version-unexpected');
  }
  if (r.home_absolute === false) block('home-not-absolute');
}
function checkRelease() {
  const files = {};
  for (const [rel, want] of Object.entries(EXPECT.files)) {
    files[rel] = checkPinned(APP + '/' + rel, want, 'release-file');
  }
  out.release_files = files;
  const mig = migrationsDigest(APP + '/prisma/migrations');
  out.migrations_file_count = mig.count;
  out.migrations = mig.state;
  if (mig.state === 'ok') {
    out.migrations = mig.count === EXPECT.migrations_files && mig.digest === EXPECT.migrations_sha256 ?
      'match' : 'differs';
    if (out.migrations === 'differs') block('release-migrations-differ');
  } else block('release-migrations-' + gone(mig.state));
  const rt = {};
  for (const [rel, want] of Object.entries(EXPECT.runtime)) {
    const s = checkPinned(NM + rel, want, 'runtime-file');
    rt[s] = (rt[s] || 0) + 1;
  }
  out.runtime_files = rt;
  let bin = null;
  try { bin = { state: 'ok', path: fs.realpathSync(NM + '.bin/prisma') }; }
  catch (e) { bin = { state: errState(e) }; }
  out.prisma_bin = bin.state;
  if (bin.state === 'ok') {
    out.prisma_bin = bin.path === NM + 'prisma/build/index.js' ? 'match' : 'differs';
    if (out.prisma_bin === 'differs') block('prisma-bin-target');
  } else block('prisma-bin-' + gone(bin.state));
  const vs = ['prisma/package.json', '@prisma/engines/package.json', '@prisma/engines-version/package.json']
    .map(rel => readStr(NM + rel));
  const bad = vs.find(v => (v.state === 'ok') === false);
  if (bad) block('prisma-version-file-' + gone(bad.state));
  else {
    let j = null;
    try { j = vs.map(v => JSON.parse(v.text)); } catch { j = null; }
    out.prisma_versions_match = Boolean(j && j[0].version === EXPECT.prisma &&
      j[1].version === EXPECT.engines && j[2].prisma && j[2].prisma.enginesVersion === EXPECT.engines_commit);
    if (out.prisma_versions_match === false) {
      block(isNull(j) ? 'prisma-version-file-invalid' : 'prisma-version');
    }
  }
}
function checkEngine() {
  const e = {};
  out.engine = e;
  const needle = Buffer.from(EXPECT.engines_commit, 'utf8');
  const eng = scanFile(NM + '@prisma/engines/' + EXPECT.engine_file, needle);
  e.file = eng.state;
  if (eng.state === 'ok') {
    e.contains_engines_commit = eng.found;
    if (eng.found === false) block('engine-commit-not-found');
  } else block('engine-file-' + gone(eng.state));
  const dir = listDir(NM + '@prisma/engines');
  if (dir.state === 'ok') {
    const names = dir.names.filter(n => n.startsWith('schema-engine'));
    e.sole_in_package = names.length === 1 && names[0] === EXPECT.engine_file;
    if (e.sole_in_package === false) block('engine-file-unexpected');
  } else block('engine-dir-' + gone(dir.state));
  let copies = 0;
  for (const d of [NM + 'prisma', APP + '/node_modules', NM + 'prisma/runtime']) {
    const l = listDir(d);
    if (l.state === 'ok') copies += l.names.filter(n => n.startsWith('schema-engine')).length;
    if (l.state === 'unreadable') block('engine-fallback-dir-unreadable');
  }
  e.fallback_copies = copies;
  if (copies > 0) block('engine-fallback-copy-present');
  const cdir = os.homedir() + '/.cache/prisma/master/' + EXPECT.engines_commit + '/' + EXPECT.engine_target;
  const c = scanFile(cdir + '/schema-engine', null);
  e.cache = c.state;
  if (c.state === 'ok') {
    const side = readStr(cdir + '/schema-engine.sha256');
    const same = side.state === 'ok' && side.text === c.sha && eng.state === 'ok' && c.sha === eng.sha;
    e.cache = same ? 'matches' : 'differs';
    if (same === false) block('engine-cache-differs');
  }
  if (c.state === 'unreadable') block('engine-cache-unreadable');
}
function checkConfigs() {
  const ext = ['', '.js', '.mjs', '.cjs', '.mts', '.cts', '.json', '.jsonc', '.json5', '.yaml', '.yml',
    '.toml'];
  out.alternate_config = summarise(ext.map(x => presence(APP + '/prisma.config' + x))
    .concat([presence(APP + '/.config')]));
  presenceBlock('alternate-config', out.alternate_config);
  out.dotenv_file = presence(APP + '/.env');
  presenceBlock('dotenv-file', out.dotenv_file);
}
function identity(env, label) {
  const r = {};
  r.release_matches = env.get('RENDER_GIT_COMMIT') === EXPECT.release;
  const sid = env.get('RENDER_SERVICE_ID');
  r.service_matches = typeof sid === 'string' && sha(Buffer.from(sid, 'utf8')) === EXPECT.service_id_sha256;
  r.advisory_lock_override_absent = env.has('PRISMA_SCHEMA_DISABLE_ADVISORY_LOCK') === false;
  r.override_names = [...env.keys()].filter(OVERRIDE).map(safeName).sort().slice(0, 20);
  if (r.release_matches === false) block(label + '-release-not-8acedbf');
  if (r.service_matches === false) block(label + '-service-not-approved');
  if (r.advisory_lock_override_absent === false) block(label + '-advisory-lock-override-present');
  if (r.override_names.length > 0) block(label + '-engine-or-loader-override-present');
  return r;
}
function checkUrl(u) {
  const r = { parsed: false };
  let url = null;
  if (typeof u === 'string' && u.length > 0) { try { url = new URL(u); } catch { url = null; } }
  let user = null;
  let db = null;
  if (isNull(url) === false) {
    try {
      user = decodeURIComponent(url.username);
      db = decodeURIComponent(url.pathname);
    } catch { url = null; }
  }
  if (isNull(url) === false) {
    r.parsed = true;
    r.raw_chars_ok = /[\s"'<>\\]/.test(u) === false;
    r.scheme_ok = url.protocol === 'postgresql:' || url.protocol === 'postgres:';
    const host = url.hostname.toLowerCase();
    r.session_pooler_host = host.length > EXPECT.pooler_host_suffix.length &&
      host.endsWith(EXPECT.pooler_host_suffix);
    r.session_port = url.port === EXPECT.session_port ? 'explicit' : (url.port === '' ? 'default' : 'other');
    const dot = user.indexOf('.');
    r.login_role_expected = dot > 0 && user.slice(0, dot) === EXPECT.login_role;
    r.project_matches = dot > 0 && sha(Buffer.from(user.slice(dot + 1), 'utf8')) === EXPECT.project_ref_sha256;
    r.database_expected = db === '/' + EXPECT.database;
    const names = [...url.searchParams.keys()];
    r.param_names = [...new Set(names.filter(n => EXPECT.url_params.includes(n)))].sort();
    r.other_param_count = names.filter(n => EXPECT.url_params.includes(n) === false).length;
    r.repeated_param = new Set(names).size < names.length;
    r.options_present = names.some(n => n.toLowerCase() === 'options');
    r.target_param_present = names.some(n => ['host', 'hostaddr', 'port', 'user', 'dbname', 'password']
      .includes(n.toLowerCase()));
  }
  if (r.parsed === false) { block('database-url-missing-or-unparseable'); return r; }
  if (r.raw_chars_ok === false) block('database-url-raw-char');
  if (r.scheme_ok === false) block('database-url-scheme');
  if (r.session_pooler_host === false) block('endpoint-not-session-pooler-host');
  if (r.session_port === 'other') block('endpoint-not-session-port');
  if (r.login_role_expected === false) block('login-role-not-expected');
  if (r.project_matches === false) block('project-not-verified');
  if (r.database_expected === false) block('database-not-expected');
  if (r.other_param_count > 0) block('database-url-param-not-evidenced');
  if (r.repeated_param) block('database-url-param-repeated');
  if (r.options_present) block('database-url-options-param');
  if (r.target_param_present) block('database-url-target-param');
  return r;
}
function checkApi(shellEnv) {
  const procs = listDir(PROC);
  if ((procs.state === 'ok') === false) block('proc-' + gone(procs.state));
  const pids = procs.state === 'ok' ? procs.names.filter(n => /^[0-9]+$/.test(n)) : [];
  const apis = [];
  for (const pid of pids) {
    const c = readStr(PROC + '/' + pid + '/cmdline');
    const argv = c.state === 'ok' ? c.text.split('\0') : [];
    if (argv.some(a => a === 'dist/main.js' || a.endsWith('/dist/main.js'))) apis.push(pid);
  }
  out.api_process_count = apis.length;
  if (apis.length === 0) block('api-process-not-found');
  if (apis.length > 1) block('api-process-count-not-one');
  const selfCg = readStr(PROC + '/self/cgroup');
  const envs = [];
  out.api = apis.slice(0, 4).map(pid => {
    const r = { cwd_is_app: false, environ_readable: false };
    try { r.cwd_is_app = fs.readlinkSync(PROC + '/' + pid + '/cwd') === APP; } catch { r.cwd_is_app = false; }
    if (r.cwd_is_app === false) block('api-cwd');
    const cg = readStr(PROC + '/' + pid + '/cgroup');
    r.same_cgroup_as_shell = selfCg.state === 'ok' && cg.state === 'ok' && cg.text === selfCg.text;
    if (r.same_cgroup_as_shell === false) block('api-cgroup-differs');
    let exe = null;
    try { exe = fs.readlinkSync(PROC + '/' + pid + '/exe'); } catch { exe = null; }
    r.node_runtime_same = exe === process.execPath;
    if (r.node_runtime_same === false) block('api-node-runtime-differs');
    let env = null;
    try { env = parseEnv(fs.readFileSync(PROC + '/' + pid + '/environ')); } catch { env = null; }
    if (isNull(env)) { block('api-environ-unreadable'); return r; }
    r.environ_readable = true;
    envs.push(env);
    Object.assign(r, identity(env, 'api'));
    const names = [...new Set([...shellEnv.keys(), ...env.keys()].filter(RELEVANT))];
    r.compared_name_count = names.length;
    r.differing_names = names.filter(n => (shellEnv.get(n) === env.get(n)) === false).map(safeName).sort()
      .slice(0, 20);
    r.database_url_equal = typeof shellEnv.get('DATABASE_URL') === 'string' &&
      env.get('DATABASE_URL') === shellEnv.get('DATABASE_URL');
    if (r.database_url_equal === false) block('database-url-differs');
    if (r.differing_names.length > 0) block('compared-env-differs');
    return r;
  });
  return envs;
}
function checkNpmrc(envs) {
  const paths = [APP + '/.npmrc', '/root/.npmrc', '/usr/local/etc/npmrc',
    '/usr/local/lib/node_modules/npm/npmrc'];
  for (const e of envs) {
    const h = e.get('HOME');
    if (typeof h === 'string' && h.startsWith('/')) paths.push(h.replace(/\/+$/, '') + '/.npmrc');
  }
  out.npmrc = summarise(paths.map(presence));
  presenceBlock('npmrc', out.npmrc);
}
function memoryLevels(m, text) {
  const num = t => (typeof t === 'string' && /^[0-9]{1,20}$/.test(t)) ? Number(t) : null;
  const lines = text.trim().split('\n');
  const v2 = lines.find(l => l.startsWith('0::'));
  if (lines.some(l => /^[0-9]+:([^:]*,)?memory(,[^:]*)?:/.test(l))) {
    m.container = 'v1-unsupported';
    block('memory-cgroup-v1-unsupported');
    return;
  }
  if (isNull(v2)) { m.container = 'missing'; block('memory-container-missing'); return; }
  const cgPath = v2.slice(3);
  if (cgPath.startsWith('/') === false || cgPath.split('/').includes('..')) {
    m.container = 'path-invalid';
    block('memory-cgroup-path-invalid');
    return;
  }
  const segs = cgPath.split('/').filter(s => s.length > 0);
  const dirs = [];
  for (let i = segs.length; i >= 0; i -= 1) {
    dirs.push(CGROUP + (i === 0 ? '' : '/' + segs.slice(0, i).join('/')));
  }
  const rd = f => { const r = readStr(f); return r.state === 'ok' ? { state: 'ok', v: r.text.trim() } : r; };
  const lv = dirs.map(d => ({ max: rd(d + '/memory.max'), high: rd(d + '/memory.high'),
    cur: rd(d + '/memory.current') }));
  if (lv[0].cur.state === 'absent') { m.container = 'missing'; block('memory-container-missing'); return; }
  let best = null;
  let unreadable = false;
  let invalid = false;
  let checked = 0;
  let bounded = 0;
  lv.forEach((l, i) => {
    if ([l.max, l.high, l.cur].some(x => x.state === 'unreadable')) { unreadable = true; return; }
    if (l.max.state === 'absent' && i > 0) return;
    checked += 1;
    const mx = l.max.state === 'absent' || l.max.v === 'max' ? Infinity : num(l.max.v);
    const hi = l.high.state === 'absent' || l.high.v === 'max' ? Infinity : num(l.high.v);
    const cu = l.cur.state === 'ok' ? num(l.cur.v) : null;
    if (isNull(mx) || isNull(hi) || isNull(cu) || cu === 0 || mx === 0 || hi === 0) { invalid = true; return; }
    const lim = Math.min(mx, hi);
    if (lim >= 2 ** 50) return;
    bounded += 1;
    if (isNull(best) || lim - cu < best.lim - best.cu) best = { lim, cu, mx, own: i === 0 };
  });
  m.levels_checked = checked;
  m.levels_bounded = bounded;
  if (unreadable) { m.container = 'unreadable'; block('memory-limit-unreadable'); }
  else if (invalid) { m.container = 'invalid'; block('memory-container-invalid'); }
  else if (isNull(best)) { m.container = 'unbounded'; block('memory-container-unbounded'); }
  else {
    m.container = 'v2';
    m.binding_level = best.own ? 'own' : 'ancestor';
    m.limit_mib = Math.floor(best.lim / MiB);
    m.current_mib = Math.floor(best.cu / MiB);
    m.headroom_mib = Math.floor((best.lim - best.cu) / MiB);
    if (best.mx > PLAN_LIMIT_MIB * MiB) block('memory-max-above-recorded-plan');
    if (best.lim - best.cu < MIN_HEADROOM_MIB * MiB) block('memory-container-headroom-low');
  }
}
function checkMemory() {
  const m = { margin_established: MEMORY_MARGIN_ESTABLISHED, container: 'missing' };
  out.memory = m;
  if (MEMORY_MARGIN_ESTABLISHED === false) block('memory-margin-not-established');
  const sc = readStr(PROC + '/self/cgroup');
  if (sc.state === 'ok') memoryLevels(m, sc.text);
  else { m.container = 'cgroup-file-' + sc.state; block('memory-cgroup-file-' + gone(sc.state)); }
  const mi = readStr(PROC + '/meminfo');
  const mm = mi.state === 'ok' ? mi.text.match(/^MemAvailable:\s+([0-9]{1,15}) kB$/m) : null;
  if (isNull(mm)) {
    m.host = mi.state === 'ok' ? 'invalid' : mi.state;
    block('memory-host-' + (mi.state === 'ok' ? 'invalid' : gone(mi.state)));
  } else {
    m.host = 'ok';
    m.host_available_mib = Math.floor(Number(mm[1]) / 1024);
    if (m.host_available_mib < MIN_HEADROOM_MIB) block('memory-host-available-low');
  }
}
function main() {
  const shellEnv = new Map(Object.entries(process.env));
  checkRuntime(shellEnv);
  checkRelease();
  checkEngine();
  checkConfigs();
  out.shell = identity(shellEnv, 'shell');
  out.endpoint = checkUrl(shellEnv.get('DATABASE_URL'));
  const apiEnvs = checkApi(shellEnv);
  checkNpmrc([shellEnv].concat(apiEnvs));
  checkMemory();
}
try { main(); } catch { block('internal-error'); }
out.gate = reasons.length === 0 ? 'pass' : 'blocked';
out.gate_reasons = [...new Set(reasons)];
console.log('HAW70_CONFIGURATION ' + JSON.stringify(out));
process.exitCode = reasons.length === 0 ? 0 : 3;
JS
then
SQL_TEXT=$(cat <<'SQL'
SET TRANSACTION READ ONLY;
DO $haw70$
DECLARE
  k text;
  i integer;
  n integer;
  v text;
  cur text;
  src text;
  rst text;
  bt text;
  lvl text;
  msg text;
  readable boolean := pg_catalog.has_table_privilege('pg_catalog.pg_db_role_setting', 'SELECT');
  dbid oid := (SELECT d.oid FROM pg_catalog.pg_database AS d
               WHERE d.datname = pg_catalog.current_database());
  sid oid := (SELECT a.oid FROM pg_catalog.pg_roles AS a WHERE a.rolname = session_user);
  lvl_name text[] := ARRAY['db_role', 'role', 'db', 'all'];
  lvl_db oid[];
  lvl_role oid[];
BEGIN
  lvl_db := ARRAY[dbid, 0::oid, dbid, 0::oid];
  lvl_role := ARRAY[sid, sid, 0::oid, 0::oid];
  msg := 'HAW70_SESSION|v=2'
    || '|login_role=' || CASE WHEN session_user = 'postgres' THEN 'expected' ELSE 'unexpected' END
    || '|effective_role=' || CASE WHEN current_user = 'postgres' THEN 'expected' ELSE 'unexpected' END
    || '|role_switched=' || CASE WHEN current_user = session_user
         AND pg_catalog.current_setting('role') = 'none' THEN 'no' ELSE 'yes' END
    || '|database=' || CASE WHEN pg_catalog.current_database() = 'postgres'
         THEN 'expected' ELSE 'unexpected' END;
  msg := msg || '|backend_age_seconds=' || coalesce((
    SELECT floor(extract(epoch FROM pg_catalog.statement_timestamp() - a.backend_start))::bigint::text
      FROM pg_catalog.pg_stat_activity AS a WHERE a.pid = pg_catalog.pg_backend_pid()), 'hidden');
  FOREACH k IN ARRAY ARRAY['statement_timeout', 'lock_timeout'] LOOP
    cur := NULL;
    src := NULL;
    rst := NULL;
    bt := NULL;
    SELECT s.setting, s.source, s.reset_val, s.boot_val INTO cur, src, rst, bt
      FROM pg_catalog.pg_settings AS s WHERE s.name = k;
    msg := msg
      || '|' || k || '_ms=' || CASE WHEN cur ~ '^[0-9]{1,10}$' THEN cur ELSE 'invalid' END
      || '|' || k || '_source=' || CASE WHEN src IN ('default', 'configuration file', 'database', 'user',
           'database user', 'global', 'client', 'session', 'command line', 'environment variable',
           'override') THEN pg_catalog.replace(src, ' ', '_') ELSE 'other' END
      || '|' || k || '_reset_ms=' || CASE WHEN rst ~ '^[0-9]{1,10}$' THEN rst ELSE 'invalid' END
      || '|' || k || '_boot_ms=' || CASE WHEN bt ~ '^[0-9]{1,10}$' THEN bt ELSE 'invalid' END;
    FOR i IN 1..4 LOOP
      IF readable THEN
        SELECT count(*)::integer, min(pg_catalog.substr(c, pg_catalog.length(k) + 2)) INTO n, v
          FROM pg_catalog.pg_db_role_setting AS x, LATERAL pg_catalog.unnest(x.setconfig) AS c
         WHERE x.setdatabase = lvl_db[i] AND x.setrole = lvl_role[i]
           AND pg_catalog.split_part(c, '=', 1) = k;
        lvl := CASE WHEN n = 0 THEN 'none' WHEN n > 1 THEN 'multiple'
                    WHEN v ~ '^[0-9]{1,10}(us|ms|s|min|h|d)?$' THEN v ELSE 'unparsed' END;
      ELSE
        lvl := 'unreadable';
      END IF;
      msg := msg || '|' || k || '_' || lvl_name[i] || '=' || lvl;
    END LOOP;
  END LOOP;
  msg := msg || '|transaction_read_only='
    || CASE WHEN pg_catalog.current_setting('transaction_read_only') = 'on' THEN 'on' ELSE 'off' END
    || '|END';
  RAISE EXCEPTION USING MESSAGE = msg;
END
$haw70$;
SQL
)
RUNNER_JS=$(cat <<'RUNNER'
'use strict';
const cp = require('child_process');
const APP = '/app';
const NODE_PATH = '/usr/local/bin/node';
const CLI = APP + '/node_modules/prisma/build/index.js';
const LIMIT_MS = 60000;
const KILL_GRACE_MS = 5000;
const STATUS_GRACE_MS = 10000;
const CAP_BYTES = 65536;
const EXPECTED_EXIT = 1;
const MARKER = 'HAW70_SESSION|';
const ECHO_MARK = '$haw70$';
const KEYS = ['statement_timeout', 'lock_timeout'];
const LEVELS = ['db_role', 'role', 'db', 'all'];
const SOURCE_OF = { db_role: 'database_user', role: 'user', db: 'database', all: 'global' };
const SERVER = ['default', 'configuration_file', 'command_line', 'environment_variable'];
const NONINHERITED = ['client', 'session', 'override', 'other'];
const NUM = /^([0-9]{1,10}|invalid)$/;
const SRC = new RegExp('^(default|configuration_file|database|user|database_user|global|client|session|' +
  'command_line|environment_variable|override|other)$');
const LVL = /^(none|unreadable|multiple|unparsed|[0-9]{1,10}(us|ms|s|min|h|d)?)$/;
const UNIT = { us: 0.001, ms: 1, s: 1000, min: 60000, h: 3600000, d: 86400000 };
const isNull = v => v === null || v === undefined;
const yn = b => (b ? 'yes' : 'no');
function toMs(v) {
  const m = v.match(/^([0-9]{1,10})(us|ms|s|min|h|d)?$/);
  return Math.round(Number(m[1]) * (m[2] ? UNIT[m[2]] : 1));
}
function grammar() {
  const g = [['v', /^2$/], ['login_role', /^(expected|unexpected)$/],
    ['effective_role', /^(expected|unexpected)$/],
    ['role_switched', /^(yes|no)$/], ['database', /^(expected|unexpected)$/],
    ['backend_age_seconds', /^([0-9]{1,10}|hidden)$/]];
  for (const k of KEYS) {
    g.push([k + '_ms', NUM], [k + '_source', SRC], [k + '_reset_ms', NUM], [k + '_boot_ms', NUM]);
    for (const l of LEVELS) g.push([k + '_' + l, LVL]);
  }
  g.push(['transaction_read_only', /^(on|off)$/]);
  return g;
}
function parse(body) {
  const g = grammar();
  const parts = body.split('|');
  if ((parts.length === g.length) === false) return { at: 'field-count' };
  const f = {};
  for (let i = 0; i < g.length; i += 1) {
    const eq = parts[i].indexOf('=');
    const key = eq > 0 ? parts[i].slice(0, eq) : '';
    const val = eq > 0 ? parts[i].slice(eq + 1) : '';
    if ((key === g[i][0] && g[i][1].test(val)) === false) return { at: g[i][0] };
    f[key] = val;
  }
  return { f };
}
function classify(f) {
  const obs = ['login_role', 'effective_role', 'role_switched', 'database', 'backend_age_seconds',
    'transaction_read_only'].map(k => k + '=' + f[k]);
  for (const k of KEYS) {
    obs.push(k + '_ms=' + f[k + '_ms'], k + '_source=' + f[k + '_source'],
      k + '_reset_ms=' + f[k + '_reset_ms']);
  }
  console.log('HAW70_OBSERVED ' + obs.join(' '));
  const un = [];
  if (f.login_role === 'unexpected') un.push('login-role-unexpected');
  if (f.effective_role === 'unexpected') un.push('effective-role-unexpected');
  if (f.role_switched === 'yes') un.push('role-switched');
  if (f.database === 'unexpected') un.push('database-unexpected');
  if (f.transaction_read_only === 'off') un.push('transaction-not-read-only');
  if (f.backend_age_seconds === 'hidden') un.push('backend-age-hidden');
  const defaults = [];
  for (const k of KEYS) {
    const lv = LEVELS.map(l => f[k + '_' + l]);
    const cur = f[k + '_ms'];
    const rst = f[k + '_reset_ms'];
    const src = f[k + '_source'];
    const first = lv.findIndex(v => (v === 'none') === false);
    const parsed = lv.every(v => LVL.test(v) && ['unreadable', 'multiple', 'unparsed'].includes(v) === false);
    let cat = 'none';
    if (first >= 0) cat = parsed ? String(toMs(lv[first])) : 'undetermined';
    defaults.push(k + ': ' + LEVELS.map((l, i) => l + '=' + lv[i]).join(' ') +
      ' boot_ms=' + f[k + '_boot_ms'] + ' catalog_default_ms=' + cat);
    if (cur === 'invalid' || rst === 'invalid') un.push(k + '-value-invalid');
    else if ((cur === rst) === false) un.push(k + '-observed-differs-from-reset');
    if (NONINHERITED.includes(src)) un.push(k + '-source-' + src);
    if (lv.includes('unreadable')) un.push(k + '-catalog-unreadable');
    else if (parsed === false) un.push(k + '-catalog-unparsed');
    else if (first < 0) {
      if ((SERVER.includes(src) || NONINHERITED.includes(src)) === false) {
        un.push(k + '-source-not-in-catalog');
      }
    } else {
      if ((cat === rst) === false) un.push(k + '-reset-differs-from-catalog');
      if ((src === SOURCE_OF[LEVELS[first]] || NONINHERITED.includes(src)) === false) {
        un.push(k + '-source-differs-from-catalog');
      }
    }
  }
  console.log('HAW70_DEFAULTS ' + defaults.join(' ; '));
  console.log('HAW70_UNRESOLVED ' + ['future-pooled-checkout-may-differ', 'backend-freshness-unproven']
    .concat(un).join(','));
  return un;
}
function missingSummary(input) {
  const text = input.replace(/[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s\x22\x27<>]*/g, 'url-removed');
  const codes = [...new Set([...text.matchAll(/(?:^|\n)Error: (P[0-9]{4})\b/g)].map(x => x[1]))].slice(0, 5);
  const KNOWN = [['permission denied', 'permission-denied'], ['statement timeout', 'statement-timeout'],
    ['lock timeout', 'lock-timeout'], ['read-only transaction', 'read-only-violation'],
    ['syntax error', 'syntax-error'], ['does not exist', 'object-missing'],
    ['prepared statement', 'prepared-statement'], ['not found', 'not-found'], ['too many', 'too-many']];
  const cats = KNOWN.filter(k => text.includes(k[0])).map(k => k[1]);
  console.log('HAW70_SESSION_MISSING prisma_error_codes=' + (codes.join(',') || 'none') +
    ' db_error=' + yn(/\bERROR: /.test(text)) + ' categories=' + (cats.join(',') || 'none'));
}
const st = { status: 'not-started', code: null, signal: null, timedOut: false, closed: false, bytes: 0,
  capped: false, stdinError: false };
const kept = [];
const timers = [];
let keptBytes = 0;
let child = null;
let finished = false;
function killGroup(sig) {
  if (isNull(child) || isNull(child.pid)) return;
  try { process.kill(-child.pid, sig); } catch { return; }
}
function onData(d) {
  st.bytes += d.length;
  if (st.capped || keptBytes + d.length > CAP_BYTES) { st.capped = true; return; }
  kept.push(d);
  keptBytes += d.length;
}
function decide() {
  const text = Buffer.concat(kept).toString('utf8').replace(/\u001b\[[0-9;]*[A-Za-z]/g, '');
  const markers = text.split(MARKER).length - 1;
  const named = /^SIG[A-Z0-9]{1,10}$/.test(String(st.signal));
  const sig = isNull(st.signal) ? 'none' : (named ? st.signal : 'other');
  const code = Number.isInteger(st.code) ? st.code : 'none';
  console.log('HAW70_EXECUTION status=' + st.status + ' exit_code=' + code +
    ' signal=' + sig + ' timed_out=' + yn(st.timedOut) + ' stdin_error=' + yn(st.stdinError) +
    ' output_bytes=' + st.bytes + ' output_capped=' + yn(st.capped) + ' output_complete=' + yn(st.closed) +
    ' record_markers=' + markers);
  const fail = [];
  if (st.status === 'exited') {
    if ((st.code === EXPECTED_EXIT) === false) fail.push(st.code === 0 ? 'exit-zero' : 'exit-unexpected');
  } else fail.push('execution-' + st.status);
  if (st.timedOut) fail.push('execution-timed-out');
  if (st.stdinError) fail.push('stdin-write-failed');
  if (st.capped) fail.push('output-capped');
  if (st.closed === false) fail.push('output-incomplete');
  if (text.includes(ECHO_MARK)) fail.push('output-echoes-script');
  let rec = null;
  if (markers === 0) fail.push('record-missing');
  else if (markers > 1) fail.push('record-not-unique');
  else {
    const m = text.match(/HAW70_SESSION\|([^\r\n]*?)\|END/);
    const p = isNull(m) ? { at: 'terminator' } : parse(m[1]);
    if (p.f) rec = p.f;
    else fail.push('record-malformed-at-' + p.at);
  }
  const why = [...new Set(fail)];
  if (why.length > 0) {
    console.log('HAW70_INTEGRITY fail reasons=' + why.join(','));
    if (markers === 0 && st.capped === false) missingSummary(text);
    console.log('HAW70_RESULT inconclusive');
    return;
  }
  console.log('HAW70_INTEGRITY pass');
  const un = classify(rec);
  console.log('HAW70_RESULT ' + (un.length === 0 ? 'consistent' : 'inconclusive'));
}
function finish() {
  if (finished) return;
  finished = true;
  timers.forEach(t => clearTimeout(t));
  try { decide(); } catch {
    console.log('HAW70_RUNNER_ERROR');
    console.log('HAW70_RESULT inconclusive');
  }
}
function stop(status) {
  if (st.status === 'running') st.status = status;
  killGroup('SIGKILL');
  finish();
  process.exit(0);
}
function settle(code, signal) {
  st.code = code;
  st.signal = signal;
  if (st.status === 'running') st.status = isNull(signal) ? 'exited' : 'signalled';
}
function start() {
  const sql = process.env.HAW70_SQL;
  if ((process.execPath === NODE_PATH && typeof sql === 'string' && sql.length > 0) === false) {
    finish();
    return;
  }
  const env = Object.assign({}, process.env);
  delete env.HAW70_SQL;
  env.CHECKPOINT_DISABLE = '1';
  env.JITI_FS_CACHE = 'false';
  st.status = 'running';
  child = cp.spawn(process.execPath, [CLI, 'db', 'execute', '--stdin'],
    { cwd: APP, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
  child.on('error', () => { if (isNull(child.pid)) { st.status = 'spawn-failed'; finish(); } });
  child.on('exit', (code, signal) => settle(code, signal));
  child.on('close', (code, signal) => {
    if (st.status === 'running') settle(code, signal);
    st.closed = true;
    finish();
  });
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  child.stdin.on('error', () => { st.stdinError = true; });
  child.stdin.end(sql + '\n');
  timers.push(setTimeout(() => {
    st.timedOut = true;
    killGroup('SIGTERM');
    timers.push(setTimeout(() => killGroup('SIGKILL'), KILL_GRACE_MS));
  }, LIMIT_MS));
  timers.push(setTimeout(() => stop('status-missing'), LIMIT_MS + KILL_GRACE_MS + STATUS_GRACE_MS));
}
for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => stop('interrupted'));
try { start(); } catch {
  if (st.status === 'running') st.status = 'spawn-failed';
  killGroup('SIGKILL');
  finish();
}
RUNNER
)
if HAW70_SQL="$SQL_TEXT" HAW70_RUNNER="$RUNNER_JS" node -e '
const h = s => require("crypto").createHash("sha256").update(s || "", "utf8").digest("hex");
const ok = h(process.env.HAW70_SQL) === "a7b5c200afbfed539392ca8d724039fbea9f340d882ac483257fc36054ba9099" &&
  h(process.env.HAW70_RUNNER) === "80efcdfeaeb2921a37bf8e219e68bf84914addf636d95abb681e2edc54bd4cc5";
console.log("HAW70_TEXT_SHA256 " + (ok ? "match" : "mismatch"));
process.exitCode = ok ? 0 : 4;'
then
HAW70_SQL="$SQL_TEXT" node -e "$RUNNER_JS"
else
  echo "HAW70_TEXT_INTEGRITY_BLOCKED no database connection was made"
fi
else
  echo "HAW70_GATE_BLOCKED no database connection was made"
fi
echo "HAW70_DONE"
HAW70_EOF
