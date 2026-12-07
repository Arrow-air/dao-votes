// The count, against the app's own cases (test/cap-cases.json is a copy of
// Arrow-air/arrow-superapp app/e2e/cap-cases.json) and the outcomes its database gives.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { canonDec } from '../scripts/lib.mjs';
import { capLevel, capOf, isBasic, paysWhom, tally } from '../scripts/tally.mjs';

const { cases } = JSON.parse(fs.readFileSync(new URL('./cap-cases.json', import.meta.url), 'utf8'));
const min = (w, c) => (c === null || cmpDec(w, c) < 0 ? canonDec(w) : canonDec(c));
function cmpDec(a, b) {
  const [ai, af = ''] = canonDec(a).split('.'); const [bi, bf = ''] = canonDec(b).split('.');
  const n = Math.max(af.length, bf.length);
  const x = BigInt(ai + af.padEnd(n, '0')); const y = BigInt(bi + bf.padEnd(n, '0'));
  return x < y ? -1 : x > y ? 1 : 0;
}

test('every shared cap case, exactly', () => {
  assert.ok(cases.length >= 28);
  for (const c of cases) {
    const at = capLevel(c.weights, c.d);
    assert.equal(at, c.capAt === null ? null : canonDec(c.capAt), c.name);
    assert.deepEqual(c.weights.map((w) => min(w, at)), c.counted.map(canonDec), c.name);
  }
});

// A proposal like the database's rows: created Dec 1, open Dec 2 to Dec 9.
const P = (over = {}) => ({
  id: 'P-1', choices: ['For', 'Against', 'Abstain'], payees: [], payee_orgs: [],
  created_at: '2026-12-01T00:00:00Z', starts_at: '2026-12-02T00:00:00Z', ends_at: '2026-12-09T00:00:00Z',
  cancelled_at: null, quorum: '2000000', rules: { cap: 3 }, ...over,
});
const AFTER = '2026-12-10T00:00:00Z';
let n = 0;
const W = (user, l1, op = '0', vesting = '0') => ({ address: `0x${(++n).toString(16).padStart(40, '0')}`, user_id: user, l1, op, vesting });
const B = (user, choice) => ({ user_id: user, choice });
const count = (p, weights, ballots, affiliations = [], now = AFTER) => tally({ proposal: p, weights, ballots, affiliations }, { now });

test('the cap decides it: a 12M account counts as 1.5M and two 1.5M accounts outvote it', () => {
  // As e2e/governance-local.cjs P-7: D (50M) sits out, its company is paid, and the cap is worked out without it.
  const p = P({ kind: 'funding', payee_orgs: ['CapCo'] });
  const r = count(p, [W('a', '1500000'), W('b', '12000000'), W('c', '1500000'), W('d', '50000000')],
    [B('b', 2), B('a', 1), B('c', 1), B('d', 1)], [{ user_id: 'd', org: 'CapCo', added_at: '2026-12-05T00:00:00Z', removed_at: null }]);
  assert.deepEqual(r.tally, {
    id: 'P-1', scores: ['3000000', '1500000', '0'], total: '4500000', quorum: '2000000', quorum_met: true, winner: 1, outcome: 'passed',
    voters: 3, cap: 3, cap_at: '1500000', capped: [{ user_id: 'b', weight: '12000000', counted: '1500000' }], uncapped_total: '15000000',
  });
  assert.deepEqual(r.satOut, [{ user_id: 'd', why: 'company', orgs: ['CapCo'] }]);
});

test('quorum is on the capped total, to the last unit', () => {
  const run = (x) => count(P(), [W('b', '12000000'), W('a', x), W('c', x)], [B('b', 1), B('a', 2), B('c', 3)]).tally;
  const small = run('100');
  assert.equal(small.total, '300');
  assert.equal(small.uncapped_total, '12000200');
  assert.equal(small.outcome, 'no quorum');
  assert.equal(run('666666').total, '1999998');
  const met = run('666667');
  assert.equal(met.total, '2000001');
  assert.equal(met.quorum_met, true);
  assert.equal(met.outcome, 'rejected'); // For and Against both 666,667: no winner, so rejected
  assert.equal(met.winner, null);
  // Exactly the quorum is enough; a wei short is not.
  const exact = count(P({ quorum: '3' }), [W('a', '1'), W('b', '1'), W('c', '1')], [B('a', 1), B('b', 1), B('c', 2)]).tally;
  assert.equal(exact.total, '3');
  assert.equal(exact.outcome, 'passed');
  // A wei less on one account puts the other two a wei over a third: all three count 0.999…9.
  const short = count(P({ quorum: '3' }), [W('a', '1'), W('b', '1'), W('c', '0.999999999999999999')], [B('a', 1), B('b', 1), B('c', 2)]).tally;
  assert.equal(short.cap_at, '0.999999999999999999');
  assert.equal(short.total, '2.999999999999999997');
  assert.equal(short.outcome, 'no quorum');
});

test('fewer than three accounts count 0; the old count (no cap) counts raw weight', () => {
  const ws = [W('a', '1200000'), W('b', '900000')];
  const capped = count(P({ quorum: '1000000' }), ws, [B('a', 1), B('b', 2)]).tally;
  assert.equal(capped.cap_at, '0');
  assert.equal(capped.total, '0');
  assert.equal(capped.outcome, 'no quorum');
  assert.deepEqual(capped.capped.map((c) => [c.user_id, c.counted]), [['a', '0'], ['b', '0']]);
  const old = count(P({ quorum: '1000000', rules: { cap: null } }), ws, [B('a', 1), B('b', 2)]).tally;
  assert.equal(old.cap, null);
  assert.equal(old.cap_at, null);
  assert.deepEqual(old.capped, []);
  assert.equal(old.total, '2100000');
  assert.equal(old.outcome, 'passed');
  // An account whose wallets held nothing still counts as an account: (10, 5, 0) all count 0.
  assert.equal(count(P(), [W('a', '10'), W('b', '5'), W('c', '0')], [B('a', 1), B('b', 1), B('c', 2)]).tally.cap_at, '0');
});

test('named choices: the most weight wins; a tie is tied', () => {
  const p = P({ choices: ['Red', 'Blue', 'Green'], quorum: '1' });
  const won = count(p, [W('b', '10'), W('a', '9'), W('c', '8')], [B('b', 2), B('a', 2), B('c', 1)]).tally;
  assert.deepEqual([won.scores, won.cap_at, won.winner, won.outcome], [['8', '16', '0'], '8', 2, 'decided']);
  const tied = count(p, [W('a', '5'), W('b', '5'), W('c', '5')], [B('a', 1), B('b', 2), B('c', 3)]).tally;
  assert.deepEqual([tied.winner, tied.outcome], [null, 'tied']);
  const twoTop = count(p, [W('a', '5'), W('b', '5'), W('c', '1'), W('d', '1')], [B('a', 1), B('b', 2), B('c', 3), B('d', 3)]).tally;
  assert.deepEqual([twoTop.winner, twoTop.outcome], [null, 'tied']);
  // For and Against level is no winner, so rejected.
  const level = count(P({ quorum: '1' }), [W('a', '5'), W('b', '5'), W('c', '5')], [B('a', 1), B('b', 2), B('c', 3)]).tally;
  assert.deepEqual([level.winner, level.outcome], [null, 'rejected']);
  assert.equal(isBasic(['For', 'Against', 'Abstain']), true);
  assert.equal(isBasic(['For', 'Against']), false);
  assert.equal(isBasic(['for', 'Against', 'Abstain']), false);
});

test('withdrawn, opening soon and voting now', () => {
  const ws = [W('a', '1000000'), W('b', '1000000'), W('c', '1000000')];
  const bs = [B('a', 1), B('b', 1), B('c', 1)];
  assert.equal(count(P({ cancelled_at: '2026-12-03T00:00:00Z' }), ws, bs).tally.outcome, 'withdrawn');
  assert.equal(count(P(), ws, bs, [], '2026-12-01T12:00:00Z').tally.outcome, 'pending');
  assert.equal(count(P(), ws, bs, [], '2026-12-08T23:59:59.999999Z').tally.outcome, 'active');
  assert.equal(count(P(), ws, bs, [], '2026-12-09T00:00:00Z').tally.outcome, 'passed');
});

test('who sits out: a payee, a paid company, a company taken off the list after the proposal was made', () => {
  const p = P({ kind: 'funding', payees: ['a'], payee_orgs: ['JPL'] });
  const aff = [
    { user_id: 'b', org: 'JPL', added_at: '2026-11-01T00:00:00Z', removed_at: null },
    { user_id: 'c', org: 'JPL', added_at: '2026-11-01T00:00:00Z', removed_at: '2026-12-01T00:00:00.000001Z' }, // after the proposal: still sits out
    { user_id: 'd', org: 'JPL', added_at: '2026-11-01T00:00:00Z', removed_at: '2026-12-01T00:00:00Z' }, // at the moment it was made: counts
    { user_id: 'e', org: 'Other Co', added_at: '2026-11-01T00:00:00Z', removed_at: null }, // a company it doesn't pay: counts
  ];
  assert.deepEqual(paysWhom(p, 'a', aff), { why: 'paid' });
  assert.deepEqual(paysWhom(p, 'b', aff), { why: 'company', orgs: ['JPL'] });
  assert.deepEqual(paysWhom(p, 'c', aff), { why: 'company', orgs: ['JPL'] });
  assert.equal(paysWhom(p, 'd', aff), null);
  assert.equal(paysWhom(p, 'e', aff), null);
  const r = count(p, ['a', 'b', 'c', 'd', 'e', 'f'].map((u) => W(u, '100')), ['a', 'b', 'c', 'd', 'e', 'f'].map((u) => B(u, 1)), aff);
  assert.equal(r.tally.voters, 3);
  assert.equal(r.tally.uncapped_total, '300');
  assert.deepEqual(r.satOut.map((s) => [s.user_id, s.why]), [['a', 'paid'], ['b', 'company'], ['c', 'company']]);
});

test('ballots the database counts as voters but not as weight', () => {
  const r = count(P({ quorum: '1' }), [W('a', '5'), W('b', '5'), W('c', '5')], [B('a', 1), B('b', 1), B('c', 2), B('x', 1), B('y', 4)]);
  assert.equal(r.tally.voters, 5); // as sa_proposal_tally: every ballot that doesn't sit out
  assert.equal(r.tally.uncapped_total, '15');
  assert.deepEqual(r.satOut, [{ user_id: 'x', why: 'no wallets' }, { user_id: 'y', why: 'not a choice' }]);
});

test('an account is every wallet it had linked; capped accounts are listed heaviest first, then by id', () => {
  const r = count(P({ quorum: '1' }), [W('z', '6'), W('z', '4'), W('m', '10'), W('a', '1'), W('b', '1')], [B('z', 1), B('m', 2), B('a', 3), B('b', 3)]);
  assert.equal(r.tally.cap_at, '2');
  assert.deepEqual(r.tally.capped, [{ user_id: 'm', weight: '10', counted: '2' }, { user_id: 'z', weight: '10', counted: '2' }]);
  assert.deepEqual(r.counted.find((c) => c.user_id === 'z'), { user_id: 'z', choice: 1, weight: '10', counts_as: '2' });
});

test('18 decimals stay exact; the level rounds half up at the 18th; more decimals are kept', () => {
  const r = count(P({ quorum: '0' }), [W('a', '12000000.123456789012345678'), W('b', '1500000.5'), W('c', '1499999.5')], [B('a', 1), B('b', 2), B('c', 3)]);
  assert.equal(r.tally.uncapped_total, '15000000.123456789012345678');
  assert.equal(r.tally.cap_at, '1499999.5');
  const third = count(P({ quorum: '0', rules: { cap: 4 } }), [W('a', '10'), W('b', '0.5'), W('c', '0.5'), W('d', '0.5'), W('e', '0.5')], ['a', 'b', 'c', 'd', 'e'].map((u) => B(u, 1)));
  assert.equal(third.tally.cap_at, '0.666666666666666667');
  assert.equal(third.tally.total, '2.666666666666666667');
  // An input with a 19th decimal: the sums keep it, the level is still rounded at 18.
  const fine = count(P({ quorum: '0' }), [W('a', '1'), W('b', '0.0000000000000000005'), W('c', '0.0000000000000000005'), W('d', '0.000000000000000001')], ['a', 'b', 'c', 'd'].map((u) => B(u, 1)));
  assert.equal(fine.tally.uncapped_total, '1.000000000000000002');
  assert.equal(fine.tally.cap_at, '0.000000000000000001');
  assert.deepEqual(fine.tally.scores, ['0.000000000000000003', '0', '0']);
});

test('the cap in the rules', () => {
  assert.equal(capOf({ cap: 3 }), 3);
  assert.equal(capOf({ cap: '3' }), 3);
  assert.equal(capOf({ cap: null }), null);
  assert.equal(capOf({}), null);
  assert.equal(capOf(null), null);
  assert.throws(() => capOf({ cap: 3.5 }));
});
