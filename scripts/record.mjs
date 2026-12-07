// A proposal's archived record: what's compared later (record) and what isn't (evidence).
//
// record: only what can't legitimately change once a vote has closed. The proposal row,
// every weight, every ballot, the affiliations that bear on who sat out, who sat out and
// why, the count worked out here (scripts/tally.mjs), and the database's own count as the
// exact text it answered with. sha256_record is the SHA-256 of record in canonical form
// (lib.mjs, canonicalJson).
//
// evidence: names, the signed wallet links behind every counted wallet, when it was
// archived and where it came from. Kept with the record, never compared.
import { canonDec, canonTime, hashRecord, micros } from './lib.mjs';
import { tally } from './tally.mjs';

export const SCHEMA = 1;

/** The proposal columns a record keeps, in the database's order. */
export const PROPOSAL_COLUMNS = [
  'id', 'title', 'body', 'kind', 'choices', 'author_id', 'discussion', 'payees', 'payee_orgs',
  'created_at', 'starts_at', 'ends_at', 'l1_block', 'op_block', 'snapshot_at', 'quorum', 'rules',
  'cancelled_at', 'cancelled_by', 'cancel_reason', 'client_key',
];
const TIMES = new Set(['created_at', 'starts_at', 'ends_at', 'snapshot_at', 'cancelled_at']);
/** Numbers the API is asked for as text, so no digit is lost. */
export const TEXT_COLUMNS = new Set(['l1_block', 'op_block', 'quorum']);

/** When a vote ended: when it was withdrawn, or when its window closed. */
export const closedAt = (p) => (p.cancelled_at && micros(p.cancelled_at) < micros(p.ends_at) ? p.cancelled_at : p.ends_at);
/** Closed or withdrawn by `cut` (microseconds): what the archive copies. */
export const isFinished = (p, cut) => (p.cancelled_at !== null && micros(p.cancelled_at) <= cut) || micros(p.ends_at) <= cut;

/** A proposal row as a record keeps it: timestamps in UTC, numbers as text. */
export function proposalRow(row) {
  const out = {};
  for (const k of PROPOSAL_COLUMNS) {
    if (!(k in row)) throw new Error(`The proposal row has no ${k}`);
    let v = row[k];
    if (TIMES.has(k)) v = canonTime(v);
    else if (TEXT_COLUMNS.has(k)) v = v === null ? null : k === 'quorum' ? canonDec(v) : String(v);
    out[k] = v;
  }
  return out;
}

const byKey = (...keys) => (a, b) => {
  for (const k of keys) { if (a[k] < b[k]) return -1; if (a[k] > b[k]) return 1; }
  return 0;
};

/**
 * The record, from the API's rows for one proposal. The affiliations are every row for a
 * voter or payee with a company the proposal pays. A removal after the vote closed shows as
 * none: it changes nothing about who sat out (that counts removals after the proposal was
 * made), and a member taking a company off their list later isn't a change to the vote.
 */
export function buildRecord({ proposal, weights, ballots, affiliations, dbTallyRaw, now }) {
  const p = proposalRow(proposal);
  const end = micros(closedAt(p));
  const w = weights.map((r) => ({ address: r.address, user_id: r.user_id ?? null, l1: canonDec(r.l1), op: canonDec(r.op), vesting: canonDec(r.vesting) }))
    .sort(byKey('address'));
  const b = ballots.map((r) => ({
    user_id: r.user_id,
    choice: r.choice,
    choice_label: Number.isInteger(r.choice) && r.choice >= 1 && r.choice <= p.choices.length ? p.choices[r.choice - 1] : null,
    reason: r.reason ?? null,
    voted_at: canonTime(r.voted_at),
  })).sort(byKey('voted_at', 'user_id'));
  const people = new Set([...b.map((x) => x.user_id), ...(p.payees ?? [])]);
  const orgs = new Set(p.payee_orgs ?? []);
  const a = affiliations.filter((r) => people.has(r.user_id) && orgs.has(r.org)).map((r) => {
    const removed = canonTime(r.removed_at ?? null);
    return { user_id: r.user_id, org: r.org, added_at: canonTime(r.added_at), removed_at: removed !== null && micros(removed) > end ? null : removed };
  }).sort(byKey('user_id', 'org'));
  const { tally: t, satOut } = tally({ proposal: p, weights: w, ballots: b, affiliations: a }, { now });
  return {
    schema: SCHEMA,
    proposal: p,
    weights: w,
    ballots: b,
    affiliations: a,
    sat_out: satOut,
    tally: t,
    db_tally_raw: dbTallyRaw,
  };
}

/** The wallets a record counts: every wallet of every account whose ballot counted. */
export function countedWallets(record, { now } = {}) {
  const { counted } = tally({ proposal: record.proposal, weights: record.weights, ballots: record.ballots, affiliations: record.affiliations }, { now: now ?? closedAt(record.proposal) });
  const who = new Set(counted.map((c) => c.user_id));
  return record.weights.filter((w) => w.user_id !== null && who.has(w.user_id));
}

/**
 * The link behind a wallet on a proposal: the one open when the proposal was made, else the
 * latest made before it, else the latest for that wallet and account.
 */
export function linkFor(links, address, userId, createdAt) {
  const made = micros(createdAt);
  const mine = links.filter((l) => l.address === address && l.user_id === userId)
    .sort((x, y) => (micros(y.linked_at) > micros(x.linked_at) ? 1 : -1));
  return mine.find((l) => micros(l.linked_at) <= made && (l.unlinked_at === null || micros(l.unlinked_at) > made))
    ?? mine.find((l) => micros(l.linked_at) <= made) ?? mine[0] ?? null;
}

/** The evidence part: names, the counted wallets' signed links, when and where from. */
export function buildEvidence(record, { members, links, archivedAt, sources }) {
  const p = record.proposal;
  const ids = new Set([p.author_id, p.cancelled_by, ...(p.payees ?? []), ...record.ballots.map((b) => b.user_id)].filter(Boolean));
  const names = {};
  for (const id of [...ids].sort()) {
    const m = members.find((x) => x.user_id === id);
    names[id] = { display_name: m?.display_name ?? null, github: m?.github ?? null };
  }
  const wallets = countedWallets(record).map((w) => {
    const l = linkFor(links, w.address, w.user_id, p.created_at);
    return l
      ? { address: w.address, user_id: w.user_id, linked_at: canonTime(l.linked_at), unlinked_at: canonTime(l.unlinked_at ?? null), message: l.message ?? null, signature: l.signature ?? null }
      : { address: w.address, user_id: w.user_id, linked_at: null, unlinked_at: null, message: null, signature: null };
  });
  return { archived_at: archivedAt, sources, names, wallets };
}

/** The whole file: its hash first, then the record, then the evidence. */
export function buildFile(record, evidence) {
  return { sha256_record: hashRecord(record), record, evidence };
}

/** The line index.json keeps for a file. */
export function indexEntry(file, path) {
  const p = file.record.proposal;
  return {
    id: p.id,
    title: p.title,
    outcome: file.record.tally.outcome,
    closed_at: closedAt(p),
    sha256_record: file.sha256_record,
    archived_at: file.evidence.archived_at,
    file: path,
  };
}

/** Newest first: by when the vote closed, then by number. */
export function sortIndex(entries) {
  const num = (id) => Number(String(id).replace(/^\D+/, '')) || 0;
  return [...entries].sort((a, b) => {
    const ta = micros(a.closed_at); const tb = micros(b.closed_at);
    if (ta !== tb) return ta > tb ? -1 : 1;
    return num(b.id) - num(a.id) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
  });
}
