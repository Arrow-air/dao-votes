// Arrow DAO's count, exactly as the app's database counts it. The source of truth is
// Arrow-air/arrow-superapp, app/supabase/migrations/20261203100000_sa_governance.sql:
// public.sa_proposal_tally (the count), public.sa_cap_level (the one-account cap) and
// public.sa_proposal_pays (who sits out). This file follows them step by step.
//
// Every number is a decimal string in and out, and the maths is BigInt fixed point at
// 18 decimals (more if an input has more), so nothing is rounded except where the
// database rounds: the cap level, half up at 18 decimals.
import { decScale, fmtDec, micros, nowMicros, toUnits } from './lib.mjs';

export const BASIC = ['For', 'Against', 'Abstain'];
/** The choices are exactly For, Against, Abstain (the database compares the jsonb). */
export const isBasic = (choices) => Array.isArray(choices) && choices.length === 3 && choices.every((c, k) => c === BASIC[k]);

const cmp = (a, b) => (a > b ? -1 : a < b ? 1 : 0); // descending, for BigInts

/**
 * The cap level, as public.sa_cap_level: given the counted accounts' weights (BigInts at
 * scale S, any order) and the cap d (3 for a third), the level every account is capped at,
 * or null when nobody is over 1/d of the weight counted.
 *
 * Sort the weights W1 >= W2 >= ... >= Wn. For k = 0 .. d-1, with S = W(k+1) + ... + Wn
 * (0 when k >= n), k is valid when (k = 0 or Wk*(d-k) >= S) and (k >= n or W(k+1)*(d-k) <= S).
 * The first valid k wins. k = 0: nobody is capped. Otherwise c = S/(d-k), rounded half up
 * to 18 decimals. Comparisons multiply, never divide, so a tie is exact.
 */
export function capLevelUnits(weights, d, S = 18) {
  if (d === null || d === undefined || !Number.isInteger(d) || d < 1) return null;
  if (S < 18) throw new Error('The scale must be at least 18 decimals');
  const w = weights.filter((x) => x !== null && x !== undefined).sort(cmp);
  const n = w.length;
  let s = w.reduce((a, b) => a + b, 0n); // S for k = 0: everything
  for (let k = 0; k <= d - 1; k++) {
    if (k >= 1 && k <= n) s -= w[k - 1]; // S = W(k+1) + ... + Wn
    const m = BigInt(d - k);
    // In SQL, W(k) past the end is null, and a comparison with null is never true.
    const first = k === 0 || (k <= n && w[k - 1] * m >= s);
    const second = k >= n || w[k] * m <= s;
    if (first && second) {
      if (k === 0) return null;
      // q = div(S * 1e18, m), which truncates; then half up: (S*1e18 - q*m) * 2 >= m.
      const P = 10n ** BigInt(S);
      const E = 10n ** 18n;
      let q = (s * E) / (m * P);
      if ((s * E - q * m * P) * 2n >= m * P) q += 1n;
      return q * 10n ** BigInt(S - 18);
    }
  }
  return null; // not reached: k = d-1 is always valid
}

/** The cap level on decimal strings: capLevel(['10', '9', '8', '1'], 3) is '9'. */
export function capLevel(weights, d) {
  const S = Math.max(18, ...weights.map(decScale));
  const c = capLevelUnits(weights.map((x) => toUnits(x, S)), d, S);
  return c === null ? null : fmtDec(c, S);
}

/**
 * Whether the proposal pays this account, as public.sa_proposal_pays: the account is a payee,
 * or it's affiliated with a company the proposal pays, the affiliation still on its list or
 * taken off only after the proposal was made. Returns null, { why: 'paid' } or
 * { why: 'company', orgs: [...] }.
 */
export function paysWhom(p, userId, affiliations) {
  if ((p.payees ?? []).includes(userId)) return { why: 'paid' };
  const made = micros(p.created_at);
  const orgs = [...new Set((affiliations ?? [])
    .filter((a) => a.user_id === userId && (p.payee_orgs ?? []).includes(a.org) && (a.removed_at === null || a.removed_at === undefined || micros(a.removed_at) > made))
    .map((a) => a.org))].sort();
  return orgs.length ? { why: 'company', orgs } : null;
}

/** The cap in a proposal's rules ((rules->>'cap')::int), or null for the old, uncapped count. */
export function capOf(rules) {
  const v = rules?.cap;
  if (v === null || v === undefined) return null;
  const n = typeof v === 'number' ? v : /^[+-]?\d+$/.test(String(v).trim()) ? Number(v) : NaN;
  if (!Number.isInteger(n)) throw new Error(`rules.cap is ${JSON.stringify(v)}, not a whole number`);
  return n;
}

/**
 * The count, as public.sa_proposal_tally, from a proposal row, its weights (every wallet:
 * address, user_id, l1, op, vesting), its ballots (user_id, choice) and the affiliations.
 * `now` (microseconds, or a timestamp) only matters for a vote that hasn't closed.
 *
 * Returns { tally, satOut, counted }:
 *  - tally: the database's fields, in its order, numbers as decimal strings.
 *  - satOut: every ballot that didn't count, and why ('paid', 'company' with the orgs, and,
 *    only possible by editing the database, 'not a choice' and 'no wallets').
 *  - counted: the counted accounts: user_id, choice, weight, counts_as.
 */
export function tally({ proposal: p, weights, ballots, affiliations }, { now } = {}) {
  if (!Array.isArray(p.choices) || p.choices.some((c) => typeof c !== 'string')) throw new Error(`${p.id}: choices aren't a list of words`);
  const at = now === undefined ? nowMicros() : typeof now === 'bigint' ? now : micros(now);
  const n = p.choices.length;
  const d = capOf(p.rules);
  const decimals = [p.quorum, ...weights.flatMap((w) => [w.l1, w.op, w.vesting])];
  const S = Math.max(18, ...decimals.map(decScale));
  const u = (x) => toUnits(x, S);
  const f = (x) => fmtDec(x, S);

  // Each counted ballot: its account's weight on this proposal (every wallet row), its choice.
  const byUser = new Map();
  for (const w of weights) {
    if (w.user_id === null || w.user_id === undefined) continue;
    byUser.set(w.user_id, (byUser.get(w.user_id) ?? 0n) + u(w.l1) + u(w.op) + u(w.vesting));
  }
  const satOut = [];
  const counting = [];
  let voters = 0;
  for (const b of [...ballots].sort((x, y) => (x.user_id < y.user_id ? -1 : x.user_id > y.user_id ? 1 : 0))) {
    const pays = paysWhom(p, b.user_id, affiliations);
    if (pays) { satOut.push({ user_id: b.user_id, ...pays }); continue; }
    voters++; // the database counts every ballot that doesn't sit out
    if (!(Number.isInteger(b.choice) && b.choice >= 1 && b.choice <= n)) { satOut.push({ user_id: b.user_id, why: 'not a choice' }); continue; }
    if (!byUser.has(b.user_id)) { satOut.push({ user_id: b.user_id, why: 'no wallets' }); continue; }
    counting.push({ user_id: b.user_id, choice: b.choice, w: byUser.get(b.user_id) });
  }

  const c = d === null ? null : capLevelUnits(counting.map((x) => x.w), d, S);
  const countsAs = (w) => (c === null ? w : w < c ? w : c);
  const scores = p.choices.map(() => 0n);
  for (const x of counting) scores[x.choice - 1] += countsAs(x.w);
  const total = scores.reduce((a, b) => a + b, 0n);
  const raw = counting.reduce((a, x) => a + x.w, 0n);
  const capped = c === null ? [] : counting.filter((x) => x.w > c)
    .sort((x, y) => cmp(x.w, y.w) || (x.user_id < y.user_id ? -1 : x.user_id > y.user_id ? 1 : 0))
    .map((x) => ({ user_id: x.user_id, weight: f(x.w), counted: f(c) }));

  const basic = isBasic(p.choices);
  let winner = null;
  if (basic) winner = scores[0] > scores[1] ? 1 : scores[1] > scores[0] ? 2 : null;
  else {
    let best = -1;
    for (let k = 0; k < n; k++) if (scores[k] > 0n && (best < 0 || scores[k] > scores[best])) best = k;
    if (best >= 0 && scores.filter((x) => x === scores[best]).length === 1) winner = best + 1;
  }
  const quorum = u(p.quorum);
  const quorumMet = total >= quorum;
  let outcome;
  if (p.cancelled_at !== null && p.cancelled_at !== undefined) outcome = 'withdrawn';
  else if (at < micros(p.starts_at)) outcome = 'pending';
  else if (at < micros(p.ends_at)) outcome = 'active';
  else if (!quorumMet) outcome = 'no quorum';
  else if (basic) outcome = winner === 1 ? 'passed' : 'rejected';
  else outcome = winner === null ? 'tied' : 'decided';

  return {
    tally: {
      id: p.id,
      scores: scores.map(f),
      total: f(total),
      quorum: f(quorum),
      quorum_met: quorumMet,
      winner,
      outcome,
      voters,
      cap: d,
      cap_at: c === null ? null : f(c),
      capped,
      uncapped_total: f(raw),
    },
    satOut,
    counted: counting.map((x) => ({ user_id: x.user_id, choice: x.choice, weight: f(x.w), counts_as: f(countsAs(x.w)) })),
  };
}
