import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canonDec, canonicalJson, canonTime, diff, exactNumbers, fmtDec, hashRecord, micros, numbersAsText, parseLossless, toUnits } from '../scripts/lib.mjs';
import { buildRecord, closedAt, isFinished, sortIndex } from '../scripts/record.mjs';

test('decimals: one canonical form, exact both ways', () => {
  assert.equal(canonDec('1270365.91000000'), '1270365.91');
  assert.equal(canonDec('2000000.000000000000000000'), '2000000');
  assert.equal(canonDec('-0'), '0');
  assert.equal(canonDec('-0.50'), '-0.5');
  assert.equal(canonDec('1e3'), '1000');
  assert.equal(canonDec('2.5E-7'), '0.00000025');
  assert.equal(canonDec('0.000000000000000001000000000000000000'), '0.000000000000000001');
  assert.equal(canonDec('123456789012345678901234567890.123456789012345678'), '123456789012345678901234567890.123456789012345678');
  for (const bad of ['', 'abc', 'NaN', 'Infinity', '1.2.3', '.', '1,5']) assert.throws(() => canonDec(bad), bad);
  assert.equal(toUnits('1.5', 18), 1_500_000_000_000_000_000n);
  assert.throws(() => toUnits('0.0000000000000000001', 18));
  assert.equal(fmtDec(-1_500_000_000_000_000_000n, 18), '-1.5');
});

test('timestamps: the same instant reads the same in any zone, to the microsecond', () => {
  assert.equal(canonTime('2026-12-07T15:11:48.06149+00:00'), '2026-12-07T15:11:48.06149Z');
  assert.equal(canonTime('2026-12-07 09:11:48.06149-06'), '2026-12-07T15:11:48.06149Z');
  assert.equal(canonTime('2026-12-07T15:11:48+00:00'), '2026-12-07T15:11:48Z');
  assert.equal(canonTime('2026-12-07T15:11:48.000000Z'), '2026-12-07T15:11:48Z');
  assert.equal(canonTime(null), null);
  assert.ok(micros('2026-12-07T15:11:48.000001Z') > micros('2026-12-07T15:11:48Z'));
  assert.throws(() => canonTime('yesterday'));
  assert.throws(() => canonTime('2026-12-07T15:11:48')); // no zone: ambiguous
});

test('JSON: numbers keep every digit; keys are sorted for the hash', () => {
  const v = parseLossless('{"total": 4500000.000000000000000000, "big": 123456789012345678901234567890, "s": "a\\"b\\u00e9", "__proto__": 1, "n": [1, -2.5e3, true, null]}');
  assert.deepEqual(numbersAsText(v), { total: '4500000', big: '123456789012345678901234567890', s: 'a"bé', ['__proto__']: '1', n: ['1', '-2500', true, null] });
  assert.equal(Object.getPrototypeOf(v), Object.prototype);
  assert.throws(() => exactNumbers(parseLossless('{"x": 12345678901234567890}')));
  assert.deepEqual(exactNumbers(parseLossless('{"cap": 3, "quorum": 2000000}')), { cap: 3, quorum: 2000000 });
  assert.throws(() => parseLossless('{"a": 1,}'));
  assert.throws(() => parseLossless('[1] 2'));
  assert.equal(canonicalJson({ b: 1, a: [{ d: null, c: 'x' }] }), '{"a":[{"c":"x","d":null}],"b":1}');
  assert.equal(hashRecord({ b: 1, a: 2 }), hashRecord({ a: 2, b: 1 }));
  assert.notEqual(hashRecord({ a: '2' }), hashRecord({ a: 2 }));
});

test('the diff names rows by who or which wallet, not by position', () => {
  const a = { ballots: [{ user_id: 'u1', choice: 1 }, { user_id: 'u2', choice: 2 }], tally: { scores: ['1', '2'] } };
  const b = { ballots: [{ user_id: 'u0', choice: 3 }, { user_id: 'u1', choice: 2 }, { user_id: 'u2', choice: 2 }], tally: { scores: ['1', '5'] } };
  assert.deepEqual(diff(a, b), [
    { path: 'ballots[user_id=u1].choice', change: 'changed', archived: 1, now: 2 },
    { path: 'ballots[user_id=u0]', change: 'added', archived: null, now: { user_id: 'u0', choice: 3 } },
    { path: 'tally.scores[1]', change: 'changed', archived: '2', now: '5' },
  ]);
  assert.deepEqual(diff({ x: 1 }, { x: 1 }), []);
  assert.deepEqual(diff({ x: 1, y: 2 }, { x: 1 }), [{ path: 'y', change: 'removed', archived: 2, now: null }]);
});

const row = (over = {}) => ({
  id: 'P-1', title: 'T', body: '', kind: 'governance', choices: ['For', 'Against', 'Abstain'], author_id: 'u1', discussion: null,
  payees: [], payee_orgs: ['JPL'], created_at: '2026-12-01T00:00:00+00:00', starts_at: '2026-12-02T00:00:00+00:00', ends_at: '2026-12-09T00:00:00+00:00',
  l1_block: '24000000', op_block: '140000000', snapshot_at: '2026-12-01T00:00:00+00:00', quorum: '2000000', rules: { cap: 3 },
  cancelled_at: null, cancelled_by: null, cancel_reason: null, client_key: null, ...over,
});

test('a record: the row in UTC with numbers as text, the affiliations as they stood when the vote closed', () => {
  const aff = (removed) => [{ user_id: 'u2', org: 'JPL', added_at: '2026-11-01T00:00:00+00:00', removed_at: removed }, { user_id: 'u2', org: 'Elsewhere', added_at: '2026-11-01T00:00:00+00:00', removed_at: null }];
  const mk = (removed) => buildRecord({
    proposal: row({ created_at: '2026-11-30T18:00:00-06:00' }), weights: [{ address: '0xb', user_id: 'u2', l1: '5.000', op: '0', vesting: '0' }, { address: '0xa', user_id: 'u1', l1: '1', op: '2', vesting: '3' }],
    ballots: [{ user_id: 'u2', choice: 2, reason: null, voted_at: '2026-12-03T00:00:00+00:00' }, { user_id: 'u1', choice: 1, reason: 'yes', voted_at: '2026-12-02T00:00:00+00:00' }],
    affiliations: aff(removed), dbTallyRaw: '{}',
  });
  const r = mk(null);
  assert.equal(r.proposal.created_at, '2026-12-01T00:00:00Z');
  assert.deepEqual(r.weights.map((w) => [w.address, w.l1]), [['0xa', '1'], ['0xb', '5']]);
  assert.deepEqual(r.ballots.map((b) => [b.user_id, b.choice_label]), [['u1', 'For'], ['u2', 'Against']]);
  assert.deepEqual(r.affiliations, [{ user_id: 'u2', org: 'JPL', added_at: '2026-11-01T00:00:00Z', removed_at: null }]);
  assert.deepEqual(r.sat_out, [{ user_id: 'u2', why: 'company', orgs: ['JPL'] }]);
  // Taken off the list after the vote closed: the same record. Before it closed: a different one.
  assert.equal(hashRecord(mk('2027-01-05T00:00:00+00:00')), hashRecord(r));
  assert.notEqual(hashRecord(mk('2026-12-04T00:00:00+00:00')), hashRecord(r));
});

test('what the archive takes, and in what order', () => {
  const cut = micros('2026-12-09T00:02:00Z');
  assert.equal(isFinished(row(), cut), true);
  assert.equal(isFinished(row({ ends_at: '2026-12-09T00:02:00.000001Z' }), cut), false);
  assert.equal(isFinished(row({ ends_at: '2026-12-20T00:00:00Z', cancelled_at: '2026-12-03T00:00:00Z' }), cut), true);
  assert.equal(closedAt(row({ ends_at: '2026-12-20T00:00:00Z', cancelled_at: '2026-12-03T00:00:00Z' })), '2026-12-03T00:00:00Z');
  const idx = sortIndex([{ id: 'P-2', closed_at: '2026-12-03T00:00:00Z' }, { id: 'P-10', closed_at: '2026-12-09T00:00:00Z' }, { id: 'P-9', closed_at: '2026-12-09T00:00:00Z' }]);
  assert.deepEqual(idx.map((e) => e.id), ['P-10', 'P-9', 'P-2']);
});
