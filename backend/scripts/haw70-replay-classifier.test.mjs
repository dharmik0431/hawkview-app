// Nonconnecting controls for the replay classifier: which captured statements
// a plan replay may execute. The real statements the tenant list sends are read
// from the source that sends them, so a change there is classified here.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { classifyHaw70ReplayShape } from './haw70-replay-classifier.mjs';

const mode = (sql) => classifyHaw70ReplayShape(sql).mode;
const publication = readFileSync(join(import.meta.dirname, '..', 'src', 'tenants', 'tenant-health-source-publication.ts'),
  'utf8');
const constant = (name) => {
  const found = new RegExp(`const ${name} = \`([\\s\\S]*?)\``).exec(publication);
  assert.ok(found, `${name} is declared in the publication source`);
  return found[1];
};

test('the list\'s own capture read allocates a sequence value, so it is never executed', () => {
  const capture = constant('CAPTURE_SCOPE_OBSERVATIONS');
  assert.match(capture, /nextval\(/, 'the measured source still allocates in its read');
  const classified = classifyHaw70ReplayShape(capture);
  assert.equal(classified.mode, 'estimate');
  assert.deepEqual(classified.unknownCalls, ['nextval']);
});

test('the protocol functions and every write are planned without executing', () => {
  const begin = classifyHaw70ReplayShape(constant('BEGIN_PUBLICATION'));
  assert.equal(begin.mode, 'estimate');
  // Named with its schema: a qualified call is never matched by its bare name.
  assert.deepEqual(begin.unknownCalls, ['public.tenant_health_begin_publication']);
  for (const sql of [
    'INSERT INTO "public"."tenant_health_snapshots" ("id") VALUES ($1)',
    'UPDATE "public"."customer_tenants" SET "display_name" = $1 WHERE "id" = $2',
    'DELETE FROM "public"."tenant_licenses" WHERE "id" = $1',
    'WITH moved AS (DELETE FROM t RETURNING id) SELECT count(*) FROM moved',
    'WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x',
    'SELECT id FROM t WHERE id = $1 FOR UPDATE',
    'SELECT id FROM t FOR NO KEY UPDATE',
    'SELECT id FROM t FOR SHARE',
    'SELECT * INTO new_table FROM t',
    'SELECT pg_advisory_xact_lock($1)',
    'SELECT pg_try_advisory_lock(1)',
    'SELECT set_config(\'x.y\', \'1\', true)',
    'SELECT random()',
    'SELECT public.tenant_health_publish_pointer($1, $2, $3, $4)',
    'SELECT "public"."some_function"($1)',
    'SELECT lastval()',
  ]) assert.equal(mode(sql), 'estimate', sql);
});

test('utility statements are not planned at all', () => {
  for (const sql of ['BEGIN', 'COMMIT', 'ROLLBACK', 'SET LOCAL statement_timeout = 1', 'SAVEPOINT a', 'SHOW x',
    'DEALLOCATE ALL', '']) {
    assert.equal(mode(sql), 'utility', sql || '<empty>');
  }
});

test('reads built only from known read-only vocabulary are executed', () => {
  for (const sql of [
    'SELECT "public"."customer_tenants"."id", "public"."customer_tenants"."display_name" FROM "public"."customer_tenants" WHERE ("public"."customer_tenants"."organization_id" IN ($1)) ORDER BY "public"."customer_tenants"."display_name" ASC OFFSET $2',
    'SELECT "t1"."id", COALESCE("t2"."data", \'[]\') FROM "public"."customer_tenants" AS "t1" LEFT JOIN LATERAL (SELECT COALESCE(JSONB_AGG(JSONB_BUILD_OBJECT(\'id\', "x"."id")), \'[]\') AS "data" FROM "public"."tenant_licenses" AS "x" WHERE "x"."customer_tenant_id" = "t1"."id") AS "t2" ON true',
    'SELECT count(*)::int AS n, max(event_date_time) FROM directory_audit_logs WHERE customer_tenant_id = ANY($1::uuid[])',
    'SELECT row_number() OVER (PARTITION BY a ORDER BY b) AS row_position, octet_length(raw::text) FROM t',
    'SELECT least(coalesce(a, 0), 5), date_trunc(\'day\', now()), CAST(a AS varchar(255)) FROM t WHERE EXISTS (SELECT 1 FROM u)',
    'WITH recent AS (SELECT id FROM t WHERE created_at > now() - make_interval(secs => 60)) SELECT count(*) FROM recent',
  ]) assert.equal(mode(sql), 'analyze', sql);
});

test('words inside comments, literals and quoted identifiers decide nothing', () => {
  assert.equal(mode('SELECT \'insert into x; nextval(1)\' AS label FROM t'), 'analyze');
  assert.equal(mode('SELECT "update", "delete" FROM t -- nextval(\nWHERE "set" = $1'), 'analyze');
  assert.equal(mode('/* FOR UPDATE */ SELECT 1'), 'analyze');
  assert.equal(mode('SELECT $tag$ DELETE FROM t $tag$ AS body'), 'analyze');
  // ...but a call hidden in a quoted identifier is not invisible.
  assert.equal(mode('SELECT "nextval"(\'s\')'), 'estimate');
  // and the parameter placeholders are not dollar quotes.
  assert.equal(mode('SELECT a FROM t WHERE b = $1 AND c = $2'), 'analyze');
});

test('a function outside the allowlist is uncertain and named', () => {
  const classified = classifyHaw70ReplayShape('SELECT my_reader($1), lower(x), gen_random_uuid() FROM t');
  assert.equal(classified.mode, 'estimate');
  assert.deepEqual(classified.unknownCalls, ['gen_random_uuid', 'my_reader']);
  assert.throws(() => classifyHaw70ReplayShape(undefined), TypeError);
});

test('one construct cannot hide a call inside another: the text is lexed in one pass', () => {
  // Each of these hid pg_advisory_lock from separate strip passes; a session
  // advisory lock survives ROLLBACK and READ ONLY allows it.
  for (const sql of [
    "SELECT '--' AS m, pg_advisory_lock(1) AS h",
    "SELECT '$$' AS a, pg_advisory_lock(1), '$$' AS b",
    'SELECT 1 AS "it\'s", pg_advisory_lock(1) AS "x\'y"',
    "SELECT E'\\'' AS a, pg_advisory_lock(1), E'\\'' AS b",
    'SELECT /* a /* nested */ still a comment */ pg_advisory_lock(1)',
    "SELECT $q$ $$ $q$, pg_advisory_lock(1)",
  ]) {
    const classified = classifyHaw70ReplayShape(sql);
    assert.equal(classified.mode, 'estimate', sql);
    assert.deepEqual(classified.unknownCalls, ['pg_advisory_lock'], sql);
  }
  // ...while the same constructs, closed properly and calling nothing, stay readable.
  for (const sql of [
    "SELECT '--' AS m, 'it''s' AS n FROM t",
    "SELECT E'\\'' AS a, U&'d\\0061t' AS b, B'101' AS c, X'1F' AS d FROM t",
    'SELECT 1 AS "it\'s", "a""b" FROM t /* a /* nested */ comment */',
    'SELECT $q$ $ nextval( $q$ AS body',
    // the server nests comments, so this whole tail is comment, nextval included
    'SELECT 1 /* outer /* inner */ nextval( */ AS n FROM t',
  ]) assert.equal(mode(sql), 'analyze', sql);
});

test('a qualified call is uncertain unless it is pg_catalog\'s own read-only built-in', () => {
  assert.deepEqual(classifyHaw70ReplayShape('SELECT x.lower(y) FROM t').unknownCalls, ['x.lower']);
  assert.deepEqual(classifyHaw70ReplayShape('SELECT public.count(*) FROM t').unknownCalls, ['public.count']);
  assert.deepEqual(classifyHaw70ReplayShape('SELECT pg_catalog.nextval($1)').unknownCalls, ['pg_catalog.nextval']);
  assert.equal(mode('SELECT "public"."lower"(y) FROM t'), 'estimate');
  assert.equal(mode('SELECT pg_catalog.lower(y), pg_catalog.count(*) FROM t'), 'analyze');
});

test('a construct the single pass cannot close is uncertain, not read', () => {
  for (const sql of ["SELECT 'open", 'SELECT "open', 'SELECT $a$ open', 'SELECT 1 /* open', "SELECT E'\\'"]) {
    const classified = classifyHaw70ReplayShape(sql);
    assert.equal(classified.mode, 'estimate', sql);
    assert.match(classified.reason, /unterminated/, sql);
  }
  assert.equal(mode("BEGIN; SELECT 'open"), 'utility', 'and an unplannable verb still stays out of EXPLAIN');
});
