/**
 * WHICH CAPTURED STATEMENTS A PLAN REPLAY MAY EXECUTE.
 *
 * The 1,001-tenant witness explains what the candidate actually sent. EXPLAIN
 * ANALYZE executes its statement, and a rolled-back transaction does not undo
 * everything: the list's own capture read calls `nextval`, whose allocation
 * survives a ROLLBACK, and other captured statements write history, fold
 * appends or take the protocol's locks. So execution is reserved for shapes
 * POSITIVELY identified as read-only, and everything else is planned without
 * executing. This is the positive half of a two-part boundary; the other half
 * is the server's own: the witness runs every replay inside a READ ONLY
 * transaction, which refuses `nextval`, every write and EXPLAIN ANALYZE of a
 * write. A shape this module wrongly called read-only is therefore refused by
 * the server rather than executed, and the witness fails on that refusal.
 *
 * Positive means all of:
 *  - the text lexes completely in ONE left-to-right pass, the way the server
 *    reads it: `--` and nested `/* *\/` comments, '...' with '' doubling,
 *    E'...' with backslash escapes, B/X/N/U& prefixed strings, "..." with ""
 *    doubling, $tag$...$tag$ bodies and $n parameters. A construct the pass
 *    cannot close (an unterminated string, identifier, body or comment) is
 *    uncertain. Separate strip passes would let one construct hide another --
 *    a '--' inside a string, a '$' pair across two strings, an apostrophe in
 *    a quoted identifier, an escaped quote in E'' -- and hide a call with it;
 *  - the statement is a SELECT or a WITH;
 *  - no bare word is a data-modifying, locking or session-changing keyword
 *    (INTO included: SELECT INTO creates a table);
 *  - no function is called through a quoted identifier, whose name this
 *    module would otherwise not see;
 *  - every call `name(` is SQL syntax or a member of an explicit allowlist of
 *    read-only built-ins, and a qualified call is allowed only through
 *    `pg_catalog.`. Anything else -- `nextval`, the protocol's
 *    `tenant_health_*` functions, advisory locks, `random`, any unknown or
 *    otherwise schema-qualified function (`myschema.lower` is not `lower`) --
 *    is uncertain, and uncertain is planned without executing.
 *
 * Built only on the language, so the decisions are exercised by
 * nonconnecting controls.
 */

export const HAW70_REPLAY_READ_ONLY_CALLS = Object.freeze(new Set([
  // aggregates and window functions
  'count', 'sum', 'min', 'max', 'avg', 'array_agg', 'string_agg', 'bool_and', 'bool_or', 'every', 'jsonb_agg',
  'json_agg', 'jsonb_object_agg', 'json_object_agg', 'row_number', 'rank', 'dense_rank', 'lag', 'lead',
  'first_value', 'last_value',
  // json construction and inspection
  'jsonb_build_object', 'json_build_object', 'jsonb_build_array', 'json_build_array', 'to_jsonb', 'to_json',
  'row_to_json', 'array_to_json', 'jsonb_array_length', 'json_array_length', 'jsonb_typeof', 'json_typeof',
  'jsonb_extract_path', 'jsonb_extract_path_text', 'jsonb_array_elements', 'jsonb_array_elements_text',
  'jsonb_each', 'jsonb_each_text', 'jsonb_object_keys', 'jsonb_strip_nulls',
  // arrays, text, numbers, time
  'unnest', 'cardinality', 'array_length', 'array_position', 'array_cat', 'array_append', 'array_prepend',
  'lower', 'upper', 'length', 'char_length', 'octet_length', 'btrim', 'ltrim', 'rtrim', 'trim', 'substring',
  'substr', 'position', 'split_part', 'replace', 'concat', 'concat_ws', 'lpad', 'rpad', 'left', 'right', 'md5',
  'encode', 'decode', 'abs', 'ceil', 'ceiling', 'floor', 'round', 'trunc', 'greatest', 'least', 'coalesce',
  'nullif', 'date_trunc', 'date_part', 'extract', 'make_interval', 'now', 'statement_timestamp',
  'transaction_timestamp', 'to_char', 'to_timestamp', 'age', 'num_nonnulls', 'num_nulls', 'generate_series',
  'generate_subscripts', 'isfinite',
  // type modifiers written as calls, e.g. ::varchar(255)
  'varchar', 'character', 'char', 'numeric', 'decimal', 'timestamptz', 'timestamp', 'time', 'timetz', 'bit',
  'varbit', 'interval', 'float',
]));

/** SQL syntax that can precede a parenthesis without being a function call. */
const SQL_SYNTAX = new Set(['in', 'any', 'all', 'some', 'exists', 'values', 'as', 'on', 'using', 'over', 'filter',
  'within', 'lateral', 'from', 'join', 'select', 'where', 'and', 'or', 'not', 'cast', 'row', 'case', 'when',
  'then', 'else', 'by', 'with', 'group', 'order', 'having', 'limit', 'offset', 'union', 'intersect', 'except',
  'distinct', 'array', 'is', 'between', 'like', 'ilike', 'escape', 'recursive', 'materialized', 'zone']);
const MODIFYING_OR_LOCKING = new Set(['insert', 'update', 'delete', 'merge', 'truncate', 'share', 'lock', 'call',
  'copy', 'notify', 'listen', 'unlisten', 'into', 'create', 'alter', 'drop', 'grant', 'revoke', 'set', 'reset',
  'execute', 'prepare', 'refresh', 'vacuum', 'analyze', 'cluster', 'reindex', 'discard', 'savepoint', 'release',
  'nowait']);
const PLANNABLE = new Set(['SELECT', 'WITH', 'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'VALUES', 'TABLE']);

const WORD_START = /[A-Za-z_\u0080-\uffff]/;
const WORD_PART = /[A-Za-z0-9_$\u0080-\uffff]/;
class Unclosed extends Error {}

/**
 * One left-to-right pass over the text. Returns the tokens that decide
 * anything -- bare words, quoted identifiers, and single-character
 * punctuation -- with literals, bodies, parameters and comments consumed
 * whole. Throws Unclosed for any construct it cannot close.
 */
function lex(text) {
  const tokens = [];
  const length = text.length;
  let at = 0;
  const closeQuoted = (quote, backslashEscapes) => {
    // at is on the opening quote
    at += 1;
    for (;;) {
      if (at >= length) throw new Unclosed(`an unterminated ${quote === '"' ? 'quoted identifier' : 'string'}`);
      const char = text[at];
      if (backslashEscapes && char === '\\') { at += 2; continue; }
      if (char === quote) {
        if (text[at + 1] === quote) { at += 2; continue; }
        at += 1;
        return;
      }
      at += 1;
    }
  };
  while (at < length) {
    const char = text[at];
    if (/\s/.test(char)) { at += 1; continue; }
    if (char === '-' && text[at + 1] === '-') {
      const end = text.indexOf('\n', at);
      at = end < 0 ? length : end + 1;
      continue;
    }
    if (char === '/' && text[at + 1] === '*') {
      let depth = 1;
      at += 2;
      while (depth > 0) {
        if (at >= length) throw new Unclosed('an unterminated comment');
        if (text[at] === '/' && text[at + 1] === '*') { depth += 1; at += 2; } else if (text[at] === '*' && text[at + 1] === '/') {
          depth -= 1;
          at += 2;
        } else at += 1;
      }
      continue;
    }
    if (char === "'") { closeQuoted("'", false); tokens.push({ type: 'literal' }); continue; }
    if (char === '"') {
      const begin = at;
      closeQuoted('"', false);
      tokens.push({ type: 'quoted', value: text.slice(begin + 1, at - 1).replaceAll('""', '"') });
      continue;
    }
    if (char === '$') {
      const parameter = /^\$[0-9]+/.exec(text.slice(at));
      if (parameter) { at += parameter[0].length; tokens.push({ type: 'literal' }); continue; }
      const tag = /^\$(?:[A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)?\$/.exec(text.slice(at));
      if (!tag) { tokens.push({ type: 'punct', value: '$' }); at += 1; continue; }
      const end = text.indexOf(tag[0], at + tag[0].length);
      if (end < 0) throw new Unclosed('an unterminated dollar-quoted body');
      at = end + tag[0].length;
      tokens.push({ type: 'literal' });
      continue;
    }
    if (WORD_START.test(char)) {
      const begin = at;
      while (at < length && WORD_PART.test(text[at])) at += 1;
      const word = text.slice(begin, at);
      const lower = word.toLowerCase();
      // A prefixed string or identifier: E'..', B'..', X'..', N'..', U&'..', U&"..".
      if (text[at] === "'" && ['e', 'b', 'x', 'n'].includes(lower)) {
        closeQuoted("'", lower === 'e');
        tokens.push({ type: 'literal' });
        continue;
      }
      if (lower === 'u' && text[at] === '&' && (text[at + 1] === "'" || text[at + 1] === '"')) {
        at += 1;
        if (text[at] === "'") { closeQuoted("'", false); tokens.push({ type: 'literal' }); continue; }
        const quotedBegin = at;
        closeQuoted('"', false);
        tokens.push({ type: 'quoted', value: text.slice(quotedBegin + 1, at - 1) });
        continue;
      }
      tokens.push({ type: 'word', value: word });
      continue;
    }
    if (/[0-9]/.test(char)) {
      while (at < length && /[0-9.eE_]/.test(text[at])) at += 1;
      tokens.push({ type: 'literal' });
      continue;
    }
    tokens.push({ type: 'punct', value: char });
    at += 1;
  }
  return tokens;
}

/**
 * @returns {{ verb: string, mode: 'analyze' | 'estimate' | 'utility', reason: string, unknownCalls: string[] }}
 */
export function classifyHaw70ReplayShape(text) {
  if (typeof text !== 'string') throw new TypeError('a replay shape is SQL text');
  let tokens;
  try {
    tokens = lex(text);
  } catch (error) {
    if (!(error instanceof Unclosed)) throw error;
    // The verb is read from the raw text only to keep utilities out of EXPLAIN.
    const verb = (/^[\s(]*([A-Za-z]+)/.exec(text)?.[1] ?? '').toUpperCase();
    if (!PLANNABLE.has(verb)) return { verb, mode: 'utility', reason: 'not a plannable statement', unknownCalls: [] };
    return { verb, mode: 'estimate', reason: `${error.message}, so the text cannot be read positively`,
      unknownCalls: [] };
  }
  const first = tokens.find((token) => !(token.type === 'punct' && token.value === '('));
  const verb = first?.type === 'word' ? first.value.toUpperCase() : '';
  if (!PLANNABLE.has(verb)) return { verb, mode: 'utility', reason: 'not a plannable statement', unknownCalls: [] };
  if (verb !== 'SELECT' && verb !== 'WITH') {
    return { verb, mode: 'estimate', reason: 'a data-modifying statement', unknownCalls: [] };
  }
  const keyword = tokens.find((token) => token.type === 'word' && MODIFYING_OR_LOCKING.has(token.value.toLowerCase()));
  if (keyword) return { verb, mode: 'estimate', reason: `contains ${keyword.value.toUpperCase()}`, unknownCalls: [] };
  const unknown = new Set();
  for (let index = 0; index < tokens.length - 1; index += 1) {
    const token = tokens[index];
    const next = tokens[index + 1];
    if (!(next.type === 'punct' && next.value === '(')) continue;
    if (token.type === 'quoted') {
      return { verb, mode: 'estimate', reason: 'calls a quoted-identifier function', unknownCalls: [] };
    }
    if (token.type !== 'word') continue;
    const name = token.value.toLowerCase();
    const dot = tokens[index - 1];
    if (dot?.type === 'punct' && dot.value === '.') {
      const qualifier = tokens[index - 2];
      if (qualifier?.type === 'quoted') {
        return { verb, mode: 'estimate', reason: 'calls a quoted-identifier function', unknownCalls: [] };
      }
      const schema = qualifier?.type === 'word' ? qualifier.value.toLowerCase() : '?';
      if (schema !== 'pg_catalog' || !HAW70_REPLAY_READ_ONLY_CALLS.has(name)) unknown.add(`${schema}.${name}`);
      continue;
    }
    if (!HAW70_REPLAY_READ_ONLY_CALLS.has(name) && !SQL_SYNTAX.has(name)) unknown.add(name);
  }
  const unknownCalls = [...unknown].sort();
  if (unknownCalls.length > 0) {
    return { verb, mode: 'estimate', reason: 'calls a function not known to be read-only', unknownCalls };
  }
  return { verb, mode: 'analyze', reason: 'positively read-only', unknownCalls: [] };
}
