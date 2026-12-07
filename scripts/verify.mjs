#!/usr/bin/env node
// Checks archived records. Anyone can run it:
//   npm ci && node scripts/verify.mjs proposals/P-1.json [more files] [--chain]
// With no files, it checks every file in proposals/. For each file:
//   1. the record hashes to the file's sha256_record;
//   2. the count, worked out again from the record (scripts/tally.mjs, the app's rules), matches
//      the record's tally and who sat out, exactly;
//   3. the database's own count (db_tally_raw, sa_proposal_tally's answer) agrees, number for number;
//   4. every counted wallet's signed link: the signature recovers the wallet's address, and the
//      message names that address;
//   5. with --chain: Snapshot's scorer, with the arrowair.eth space's strategies at the proposal's
//      Ethereum block, gives each counted wallet the ARROW the record has (l1, op, vesting).
// Exit 0 when everything matches; 1 on a real mismatch or a file it can't read.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { recoverMessageAddress } from 'viem';
import { canonDec, canonicalJson, hashRecord, numbersAsText, parseDec, parseLossless, RawNumber, toUnits } from './lib.mjs';
import { closedAt, countedWallets } from './record.mjs';
import { tally } from './tally.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const SCORER = 'https://score.snapshot.org/';
/** The arrowair.eth space's strategies, as the app reads them (app/src/modules/wallet/wallet.ts). */
export const STRATEGIES = [
  { name: 'erc20-balance-of', network: '1', params: { symbol: 'ARROW', address: '0x736609D310B5F925531B5ad895925CB0586F6241', decimals: 18 } },
  { name: 'erc20-balance-of', network: '10', params: { symbol: 'ARROW', address: '0x78b3C724A2F663D11373C4a1978689271895256f', decimals: 18 } },
  { name: 'arrow-vesting', network: '10', params: { symbol: 'ARROW', address: '0x78b3C724A2F663D11373C4a1978689271895256f', decimals: 18, vestingFactory: '0xB93427b83573C8F27a08A909045c3e809610411a' } },
];
const PARTS = ['l1', 'op', 'vesting'];
const LABELS = { l1: 'Ethereum', op: 'Optimism', vesting: 'vesting' };
/** The scorer answers in floats: this close counts as its rounding, not a difference. */
const ROUNDING = 1e-9;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The tally's fields as comparable text: numbers as canonical decimals. */
function comparable(v) {
  if (v instanceof RawNumber) return canonDec(v.text);
  if (typeof v === 'number') return canonDec(String(v));
  if (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v)) return canonDec(v);
  if (Array.isArray(v)) return v.map(comparable);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, comparable(x)]));
  return v;
}

/** The wallet a Sign in with Ethereum message names: its second line (EIP-4361). */
export function namedAddress(message) {
  const lines = String(message ?? '').split('\n');
  return /wants you to sign in with your Ethereum account:$/.test(lines[0] ?? '') && /^0x[0-9a-fA-F]{40}$/.test(lines[1] ?? '') ? lines[1] : null;
}

/** One wallet's ARROW from Snapshot's scorer at a block: [l1, op, vesting] as exact text, or an error. */
export async function scorerParts(address, block, { fetch: f = globalThis.fetch, url = SCORER } = {}) {
  let wait = 2000;
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await f(url, {
        method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(60_000),
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'get_vp', params: { address, network: '1', strategies: STRATEGIES, snapshot: block, space: 'arrowair.eth', delegation: false } }),
      });
      const text = await res.text();
      if ((res.status === 429 || res.status >= 500) && attempt < 3) { await sleep(wait); wait *= 3; continue; }
      if (!res.ok) return { error: `the scorer answered ${res.status}` };
      const j = parseLossless(text);
      const parts = j?.result?.vp_by_strategy;
      if (!Array.isArray(parts) || parts.length !== 3) return { error: `the scorer answered ${text.slice(0, 120)}` };
      return { parts: parts.map((x) => canonDec(x instanceof RawNumber ? x.text : String(x))), state: j.result.vp_state ?? null };
    } catch (e) {
      if (attempt < 3) { await sleep(wait); wait *= 3; continue; }
      return { error: e.message };
    }
  }
}

/** How a record's number and the scorer's compare: 'exact', 'rounding' or 'differs'. */
export function compareToScorer(recorded, scored) {
  if (canonDec(recorded) === canonDec(scored)) return 'exact';
  const S = Math.max(18, parseDec(recorded).s, parseDec(scored).s);
  const a = toUnits(recorded, S); const b = toUnits(scored, S);
  const d = a > b ? a - b : b - a;
  const m = a > b ? a : b;
  const scale = 10n ** BigInt(S);
  if (Number(d) <= ROUNDING * Number(m < 0n ? -m : m) || d * 1_000_000_000n <= scale) return 'rounding';
  return 'differs';
}

export async function verifyFile(file, { chain = false, log = console.log, scorer = scorerParts, pace = 500 } = {}) {
  let failed = 0;
  const say = (ok, what) => { log(`  ${ok === true ? 'ok  ' : ok === null ? 'note' : 'FAIL'} ${what}`); if (ok === false) failed++; };
  let f;
  try { f = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { log(`${file}: can't read it: ${e.message}`); return { failed: 1 }; }
  const r = f.record;
  const p = r?.proposal;
  if (!p || !r.tally) { log(`${file}: not an archived record`); return { failed: 1 }; }
  log(`${file}: ${p.id} "${p.title}" (${r.tally.outcome})`);

  // 1. The file's own hash.
  const h = hashRecord(r);
  say(h === f.sha256_record, h === f.sha256_record ? `the record hashes to its sha256_record (${h.slice(0, 16)}…)` : `the record hashes to ${h}, not the file's sha256_record ${f.sha256_record}`);

  // 2. The count, again, from the record.
  let again;
  try { again = tally({ proposal: p, weights: r.weights, ballots: r.ballots, affiliations: r.affiliations }, { now: closedAt(p) }); } catch (e) { say(false, `the count can't be worked out from the record: ${e.message}`); return { failed: failed + 1 }; }
  const same = canonicalJson(again.tally) === canonicalJson(r.tally);
  const t = again.tally;
  const scores = p.choices.map((c, k) => `${c} ${t.scores[k]}`).join(', ');
  const capWords = t.cap === null ? 'no cap (the old count)' : t.cap_at === null ? `nobody over 1/${t.cap}` : `${t.capped.length} capped at ${t.cap_at}`;
  say(same, same
    ? `the count, worked out again, matches the record exactly: ${scores}; ${t.total} counted of a ${t.quorum} quorum; ${capWords}; ${t.outcome}`
    : `the count worked out again differs from the record's tally: ${JSON.stringify(t)} vs ${JSON.stringify(r.tally)}`);
  const satSame = canonicalJson(again.satOut) === canonicalJson(r.sat_out ?? []);
  say(satSame, satSame
    ? `who sat out matches the record (${again.satOut.length ? again.satOut.map((s) => `${s.user_id.slice(0, 8)}…: ${s.why}${s.orgs ? ` ${s.orgs.join(', ')}` : ''}`).join('; ') : 'nobody'})`
    : `who sat out, worked out again, differs: ${JSON.stringify(again.satOut)} vs ${JSON.stringify(r.sat_out)}`);

  // 3. The database's own count, against the count worked out from the record.
  try {
    const db = numbersAsText(parseLossless(r.db_tally_raw));
    const off = Object.keys(t).filter((k) => !(k in db) || canonicalJson(comparable(db[k])) !== canonicalJson(comparable(t[k])));
    const extra = Object.keys(db).filter((k) => !(k in t));
    say(!off.length, off.length
      ? `the database's own count differs on ${off.map((k) => `${k} (database ${JSON.stringify(db[k])}, worked out ${JSON.stringify(t[k])})`).join(', ')}`
      : `the database's own count (sa_proposal_tally) agrees on all ${Object.keys(t).length} fields`);
    if (extra.length) say(null, `the database's count also has ${extra.join(', ')}, which the record doesn't compare`);
  } catch (e) { say(false, `db_tally_raw isn't readable: ${e.message}`); }

  // 4. The signed links behind the counted wallets.
  const wallets = countedWallets(r);
  const ev = f.evidence?.wallets ?? [];
  const bad = [];
  const domains = new Set();
  for (const w of wallets) {
    const e = ev.find((x) => x.address === w.address && x.user_id === w.user_id);
    if (!e?.message || !e?.signature) { bad.push(`${w.address}: no signed link in the evidence`); continue; }
    const named = namedAddress(e.message);
    if (!named || named.toLowerCase() !== w.address) { bad.push(`${w.address}: the message names ${named ?? 'no wallet'}`); continue; }
    domains.add(e.message.split(' ')[0]);
    try {
      const by = (await recoverMessageAddress({ message: e.message, signature: e.signature })).toLowerCase();
      if (by !== w.address) bad.push(`${w.address}: the signature was made by ${by}`);
    } catch (err) { bad.push(`${w.address}: the signature can't be read (${err.shortMessage ?? err.message})`); }
  }
  if (!wallets.length) say(true, 'no counted wallets, so no signed links to check');
  else say(!bad.length, bad.length
    ? `signed links: ${bad.length} of ${wallets.length} counted wallets don't check out: ${bad.join('; ')}`
    : `${wallets.length} counted ${wallets.length === 1 ? 'wallet' : 'wallets'}: each signature recovers its wallet's address, and each message names it (${[...domains].join(', ')})`);

  // 5. The chain, through Snapshot's scorer.
  if (chain && wallets.length) {
    const block = Number(p.l1_block);
    const tallyBy = { exact: 0, rounding: 0 };
    const differs = []; const unanswered = [];
    for (const [k, w] of wallets.entries()) {
      if (k) await sleep(pace);
      const s = await scorer(w.address, block);
      if (s.error) { unanswered.push(`${w.address}: ${s.error}`); continue; }
      const how = PARTS.map((part, i) => [part, compareToScorer(w[part], s.parts[i]), s.parts[i]]);
      const worst = how.some(([, c]) => c === 'differs') ? 'differs' : how.some(([, c]) => c === 'rounding') ? 'rounding' : 'exact';
      if (worst === 'differs') differs.push(`${w.address}: ${how.filter(([, c]) => c !== 'exact').map(([part, , sc]) => `${LABELS[part]} ${w[part]} in the record, ${sc} from the scorer`).join(', ')}`);
      else tallyBy[worst]++;
    }
    const answered = wallets.length - unanswered.length;
    if (answered) {
      say(!differs.length, differs.length
        ? `Snapshot's scorer at Ethereum block ${block} differs for ${differs.length} of ${answered} wallets: ${differs.join('; ')}`
        : `${answered} counted ${answered === 1 ? 'wallet matches' : 'wallets match'} Snapshot's scorer at Ethereum block ${block}: ${tallyBy.exact} exactly${tallyBy.rounding ? `, ${tallyBy.rounding} within its float rounding (under ${ROUNDING} relative)` : ''}`);
    }
    if (unanswered.length) say(null, `not checked against the chain: Snapshot's scorer didn't answer for ${unanswered.length} ${unanswered.length === 1 ? 'wallet' : 'wallets'} (${unanswered.join('; ')})`);
  } else if (chain) say(true, 'no counted wallets to check against the chain');
  return { failed };
}

export async function main({ argv = process.argv.slice(2), log = console.log, root = ROOT } = {}) {
  const chain = argv.includes('--chain');
  const unknown = argv.filter((a) => a.startsWith('-') && a !== '--chain');
  if (unknown.length) { log(`Unknown option ${unknown.join(' ')}. Usage: node scripts/verify.mjs [proposals/P-1.json …] [--chain]`); return 1; }
  let files = argv.filter((a) => !a.startsWith('-'));
  if (!files.length) {
    const dir = path.join(root, 'proposals');
    files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort().map((n) => path.join('proposals', n)) : [];
    if (!files.length) { log('No archived records to check.'); return 0; }
  }
  let failed = 0;
  for (const file of files) {
    const res = await verifyFile(file, { chain, log });
    failed += res.failed;
    log('');
  }
  log(failed ? `${failed} ${failed === 1 ? 'check' : 'checks'} failed.` : `All ${files.length} ${files.length === 1 ? 'record checks' : 'records check'} out${chain ? '' : ' (add --chain to check the weights against the chain too)'}.`);
  return failed ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => process.exit(code), (e) => { console.error(e); process.exit(1); });
}
