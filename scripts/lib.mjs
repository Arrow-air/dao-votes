// Shared pieces: exact decimals, timestamps, JSON that keeps every digit, the
// canonical form a record is hashed in, and a field-level diff.
import { createHash } from 'node:crypto';

// Decimals ------------------------------------------------------------------------------------
// A decimal is { n, s }: the value n / 10^s, n a BigInt, s >= 0 and as small as it can be.
const DEC = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/;

/** Parses a decimal string ("1270365.91000000", "-0.5", "1e3") exactly. Throws on anything else. */
export function parseDec(text) {
  const str = String(text).trim();
  const m = DEC.exec(str);
  if (!m || (m[2] === '' && (m[3] ?? '') === '')) throw new Error(`Not a decimal number: ${JSON.stringify(text)}`);
  let digits = (m[2] || '0') + (m[3] ?? '');
  let s = (m[3] ?? '').length - Number(m[4] ?? 0);
  if (s < 0) { digits += '0'.repeat(-s); s = 0; }
  let n = BigInt(digits);
  while (s > 0 && n % 10n === 0n) { n /= 10n; s--; }
  if (n === 0n) s = 0;
  return { n: m[1] === '-' ? -n : n, s };
}

/** A decimal at scale S (S >= its own scale), as a BigInt. */
export function toUnits(text, S) {
  const d = typeof text === 'object' && text !== null && 'n' in text ? text : parseDec(text);
  if (d.s > S) throw new Error(`${fmtDec(d.n, d.s)} has more than ${S} decimals`);
  return d.n * 10n ** BigInt(S - d.s);
}

/** A BigInt at scale S as the shortest exact decimal string: no exponent, no trailing zeros, "0" for zero. */
export function fmtDec(units, S) {
  const neg = units < 0n;
  const a = neg ? -units : units;
  const p = 10n ** BigInt(S);
  const int = (a / p).toString();
  const frac = S > 0 ? (a % p).toString().padStart(S, '0').replace(/0+$/, '') : '';
  const out = frac ? `${int}.${frac}` : int;
  return neg && out !== '0' ? `-${out}` : out;
}

/** The canonical form of a decimal string ("2000000.000" and "2e6" are both "2000000"). */
export const canonDec = (text) => { const d = parseDec(text); return fmtDec(d.n, d.s); };
export const decScale = (text) => parseDec(text).s;

// Timestamps ----------------------------------------------------------------------------------
// Postgres keeps microseconds and prints a timestamptz in the session's time zone; a record keeps
// the instant in UTC ("2026-12-07T15:11:48.06149Z"), so a change of time zone isn't a change.
const TS = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}(?::?\d{2}(?::?\d{2})?)?)$/;

/** Microseconds since 1970 (a BigInt) of an ISO 8601 or Postgres timestamp with a zone. */
export function micros(text) {
  const m = TS.exec(String(text).trim());
  if (!m) throw new Error(`Not a timestamp with a time zone: ${JSON.stringify(text)}`);
  const [, y, mo, d, h, mi, se, frac = '', zone] = m;
  let off = 0;
  if (zone !== 'Z') {
    const z = /^([+-])(\d{2}):?(\d{2})?:?(\d{2})?$/.exec(zone);
    off = (Number(z[2]) * 3600 + Number(z[3] ?? 0) * 60 + Number(z[4] ?? 0)) * (z[1] === '-' ? -1 : 1);
  }
  const secs = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(se)) / 1000 - off;
  return BigInt(secs) * 1_000_000n + BigInt(frac.padEnd(6, '0'));
}

/** A timestamp in UTC with as many fraction digits as it needs, or null for null. */
export function canonTime(text) {
  if (text === null || text === undefined) return null;
  const us = micros(text);
  const secs = us / 1_000_000n - (us % 1_000_000n < 0n ? 1n : 0n);
  const rest = us - secs * 1_000_000n;
  const base = new Date(Number(secs) * 1000).toISOString().slice(0, 19);
  const frac = rest ? `.${rest.toString().padStart(6, '0').replace(/0+$/, '')}` : '';
  return `${base}${frac}Z`;
}

/** Now, in microseconds. */
export const nowMicros = () => BigInt(Date.now()) * 1000n;

// JSON ----------------------------------------------------------------------------------------
/** A JSON number kept as the text it was written with. */
export class RawNumber {
  constructor(text) { this.text = text; }
  toString() { return this.text; }
}

/** JSON.parse, except numbers come back as RawNumber, so no digit is lost. */
export function parseLossless(text) {
  let i = 0;
  const s = String(text);
  const ws = () => { while (i < s.length && ' \t\n\r'.includes(s[i])) i++; };
  const fail = (what) => { throw new SyntaxError(`${what} at position ${i} of the JSON`); };
  function value() {
    ws();
    const c = s[i];
    if (c === '{') {
      i++; const o = {}; ws();
      if (s[i] === '}') { i++; return o; }
      for (;;) {
        ws(); if (s[i] !== '"') fail('Expected a key');
        const k = str(); ws(); if (s[i++] !== ':') fail('Expected ":"');
        Object.defineProperty(o, k, { value: value(), enumerable: true, writable: true, configurable: true });
        ws(); if (s[i] === ',') { i++; continue; } if (s[i] === '}') { i++; return o; } fail('Expected "," or "}"');
      }
    }
    if (c === '[') {
      i++; const a = []; ws();
      if (s[i] === ']') { i++; return a; }
      for (;;) { a.push(value()); ws(); if (s[i] === ',') { i++; continue; } if (s[i] === ']') { i++; return a; } fail('Expected "," or "]"'); }
    }
    if (c === '"') return str();
    if (s.startsWith('true', i)) { i += 4; return true; }
    if (s.startsWith('false', i)) { i += 5; return false; }
    if (s.startsWith('null', i)) { i += 4; return null; }
    const m = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(s.slice(i, i + 400));
    if (!m) fail('Unexpected character');
    i += m[0].length;
    return new RawNumber(m[0]);
  }
  function str() {
    i++; let out = '';
    for (;;) {
      const c = s[i++];
      if (c === undefined) fail('Unterminated string');
      if (c === '"') return out;
      if (c === '\\') {
        const e = s[i++];
        if (e === 'u') { const h = s.slice(i, i + 4); if (!/^[0-9a-fA-F]{4}$/.test(h)) fail('Bad \\u escape'); out += String.fromCharCode(parseInt(h, 16)); i += 4; }
        else if ('"\\/bfnrt'.includes(e)) out += { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' }[e];
        else fail('Bad escape');
      } else if (c < ' ') fail('Control character in a string');
      else out += c;
    }
  }
  const v = value();
  ws();
  if (i !== s.length) fail('Unexpected text after the JSON');
  return v;
}

/** RawNumbers to JS numbers, refusing any that a JS number can't hold exactly. */
export function exactNumbers(v, where = 'value') {
  if (v instanceof RawNumber) {
    const n = Number(v.text);
    if (!Number.isFinite(n) || canonDec(String(n)) !== canonDec(v.text)) throw new Error(`${where}: ${v.text} can't be held exactly as a JSON number here`);
    return n;
  }
  if (Array.isArray(v)) return v.map((x, k) => exactNumbers(x, `${where}[${k}]`));
  if (v && typeof v === 'object') {
    const o = {};
    for (const [k, x] of Object.entries(v)) Object.defineProperty(o, k, { value: exactNumbers(x, `${where}.${k}`), enumerable: true, writable: true, configurable: true });
    return o;
  }
  return v;
}

/** RawNumbers to canonical decimal strings, everything else as it is. */
export function numbersAsText(v) {
  if (v instanceof RawNumber) return canonDec(v.text);
  if (Array.isArray(v)) return v.map(numbersAsText);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, numbersAsText(x)]));
  return v;
}

// The canonical form a record is hashed in: compact JSON, every object's keys sorted, numbers as
// JSON.stringify writes them. sha256_record is its SHA-256, in hex.
export function canonicalJson(v) {
  if (v === null || typeof v === 'boolean' || typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new Error('A record holds only finite numbers');
    return JSON.stringify(v);
  }
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (typeof v === 'object') {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
  }
  throw new Error(`A record can't hold a ${typeof v}`);
}
export const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
export const hashRecord = (record) => sha256(canonicalJson(record));

/** How a file is written: 2-space indent, keys in the order they were built, a trailing newline. */
export const pretty = (v) => `${JSON.stringify(v, null, 2)}\n`;

// Diff ----------------------------------------------------------------------------------------
// Rows are matched by what identifies them, so one changed ballot reads as one change and not
// as every ballot after it moving up a place.
function identity(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  if (typeof row.address === 'string') return `address=${row.address}`;
  if (typeof row.user_id === 'string' && typeof row.org === 'string') return `user_id=${row.user_id},org=${row.org}`;
  if (typeof row.user_id === 'string') return `user_id=${row.user_id}`;
  return null;
}

/** The fields that differ between two values: [{ path, change, archived, now }]. */
export function diff(a, b, path = '') {
  if (canonicalJson(a ?? null) === canonicalJson(b ?? null)) return [];
  const isObj = (x) => x && typeof x === 'object' && !Array.isArray(x);
  if (Array.isArray(a) && Array.isArray(b)) {
    const ka = a.map(identity); const kb = b.map(identity);
    const keyed = ka.every((k) => k) && kb.every((k) => k) && new Set(ka).size === ka.length && new Set(kb).size === kb.length;
    if (keyed) {
      const out = [];
      const mb = new Map(b.map((x, k) => [kb[k], x]));
      const ma = new Map(a.map((x, k) => [ka[k], x]));
      for (const [k, x] of ma) {
        if (mb.has(k)) out.push(...diff(x, mb.get(k), `${path}[${k}]`));
        else out.push({ path: `${path}[${k}]`, change: 'removed', archived: x, now: null });
      }
      for (const [k, x] of mb) if (!ma.has(k)) out.push({ path: `${path}[${k}]`, change: 'added', archived: null, now: x });
      return out;
    }
    if (a.length === b.length) return a.flatMap((x, k) => diff(x, b[k], `${path}[${k}]`));
  } else if (isObj(a) && isObj(b)) {
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])];
    return keys.flatMap((k) => {
      const p = path ? `${path}.${k}` : k;
      if (!(k in b)) return [{ path: p, change: 'removed', archived: a[k], now: null }];
      if (!(k in a)) return [{ path: p, change: 'added', archived: null, now: b[k] }];
      return diff(a[k], b[k], p);
    });
  }
  return [{ path: path || '(the whole record)', change: 'changed', archived: a ?? null, now: b ?? null }];
}
