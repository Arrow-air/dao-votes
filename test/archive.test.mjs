// archive.mjs and verify.mjs end to end, against a stand-in for the app's API (PostgREST,
// which here answers two rows a page, so paging is exercised) and for GitHub's issues API.
// Wallet links are signed for real, with throwaway keys.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { keccak256, toHex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { main as archive } from '../scripts/archive.mjs';
import { hashRecord } from '../scripts/lib.mjs';
import { tally } from '../scripts/tally.mjs';
import { verifyFile } from '../scripts/verify.mjs';

const KEY = 'test-anon-key';
const U = (k) => `0000000${k}-0000-4000-8000-00000000000${k}`;
const [A, B, C, D] = [1, 2, 3, 4].map(U);
const iso = (ms) => new Date(ms).toISOString().replace('Z', '+00:00');
const NOW = Date.now();
const DAY = 86_400_000;

const accounts = ['a', 'b1', 'b2', 'c', 'd'].map((k) => privateKeyToAccount(keccak256(toHex(`arrow-dao-votes test ${k}`))));
const owner = [A, B, B, C, D];
const arrow = ['1500000', '7000000.25', '4999999.75', '1500000', '50000000'];
async function link(acct, user, k) {
  const message = `localhost wants you to sign in with your Ethereum account:\n${acct.address}\n\nLink this wallet's ARROW to the Arrow account of Tester ${k}. Code arrow-link-${'0'.repeat(23)}${k}\n\nURI: http://localhost/\nVersion: 1\nChain ID: 1\nNonce: 0123456789abcdef\nIssued At: 2026-11-20T00:00:00.000Z`;
  return { id: k + 1, address: acct.address.toLowerCase(), user_id: user, linked_at: '2026-11-20T00:00:05.123456+00:00', unlinked_at: null, message, signature: await acct.signMessage({ message }) };
}

function proposalRow(id, over) {
  return {
    id, title: `Test ${id}`, body: 'A test.', kind: 'governance', choices: ['For', 'Against', 'Abstain'], author_id: A, discussion: null,
    payees: [], payee_orgs: [], created_at: iso(NOW - 12 * DAY), starts_at: iso(NOW - 11 * DAY), ends_at: iso(NOW - 4 * DAY),
    l1_block: '24000000', op_block: '140000000', snapshot_at: iso(NOW - 12 * DAY), quorum: '2000000.000000000000000000',
    rules: { cap: 3, quorum: 2000000, propose_min: 15000 }, cancelled_at: null, cancelled_by: null, cancel_reason: null, client_key: null, ...over,
  };
}

// The database's count as it prints it: jsonb's key order, numbers with their trailing zeros.
function dbTally(db, id) {
  const p = db.proposals.find((x) => x.id === id);
  if (!p) return null;
  const { tally: t } = tally({ proposal: p, weights: db.weights.filter((w) => w.proposal_id === id), ballots: db.votes.filter((v) => v.proposal_id === id), affiliations: db.affiliations });
  const num = (x) => (x === null ? 'null' : x.includes('.') || db.shortNumbers ? x : `${x}.000000000000000000`);
  const capped = t.capped.map((c) => `{"weight": ${num(c.weight)}, "counted": ${num(c.counted)}, "user_id": "${c.user_id}"}`).join(', ');
  return `{"id": "${t.id}", "cap": ${t.cap ?? 'null'}, "total": ${num(t.total)}, "cap_at": ${num(t.cap_at)}, "capped": [${capped}], "quorum": ${t.quorum}, "scores": [${t.scores.map(num).join(', ')}], "voters": ${t.voters}, "winner": ${t.winner ?? 'null'}, "outcome": "${t.outcome}", "quorum_met": ${t.quorum_met}, "uncapped_total": ${num(t.uncapped_total)}}`;
}

let db; let supa; let gh; let issues; let tmp; let links;
const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${server.address().port}`)));
const send = (res, status, body, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(body); };

before(async () => {
  links = await Promise.all(accounts.map((a, k) => link(a, owner[k], k)));
  db = {
    proposals: [
      proposalRow('P-1', { kind: 'funding', payee_orgs: ['CapCo'] }),
      proposalRow('P-2', { ends_at: iso(NOW + 3 * DAY), cancelled_at: iso(NOW - 10 * DAY), cancelled_by: B, cancel_reason: 'Duplicate' }),
      proposalRow('P-3', { ends_at: iso(NOW + 3 * DAY) }),
      proposalRow('P-4', { ends_at: iso(NOW - 30_000) }),
    ],
    weights: [], votes: [],
    affiliations: [{ user_id: D, org: 'CapCo', added_at: iso(NOW - 6 * DAY), removed_at: null }, { user_id: A, org: 'Other', added_at: iso(NOW - 30 * DAY), removed_at: null }],
    members: [A, B, C, D].map((u, k) => ({ user_id: u, display_name: `Tester ${k}`, github: k === 1 ? null : `tester${k}` })),
  };
  for (const id of ['P-1', 'P-2', 'P-3', 'P-4']) {
    links.forEach((l, k) => db.weights.push({ proposal_id: id, address: l.address, user_id: l.user_id, l1: arrow[k], op: '0', vesting: '0' }));
  }
  const vote = (id, user, choice, reason = null, ago = 6) => db.votes.push({ proposal_id: id, user_id: user, choice, reason, voted_at: iso(NOW - ago * DAY) });
  vote('P-1', B, 2); vote('P-1', A, 1, 'Ship it'); vote('P-1', C, 1); vote('P-1', D, 1, null, 7);
  vote('P-4', A, 1, null, 2); vote('P-4', B, 1, null, 2); vote('P-4', C, 2, null, 2);

  supa = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (req.method !== 'GET') return send(res, 405, '{"message":"read only"}');
    if (req.headers.apikey !== KEY) return send(res, 401, '{"message":"no key"}');
    if (u.pathname === '/rest/v1/rpc/sa_proposal_tally') {
      const t = dbTally(db, u.searchParams.get('p_id'));
      return t ? send(res, 200, t) : send(res, 400, '{"message":"No such proposal"}');
    }
    const table = { sa_proposals: db.proposals, sa_proposal_weights: db.weights, sa_proposal_votes: db.votes, sa_affiliations: db.affiliations, sa_members: db.members, sa_wallet_links_public: links }[u.pathname.replace('/rest/v1/', '')];
    if (!table) return send(res, 404, '{"message":"no such table"}');
    let rows = table;
    const inList = /^in\.\((.*)\)$/.exec(u.searchParams.get('proposal_id') ?? '');
    if (inList) { const ids = inList[1].split(',').map((s) => s.replace(/^"|"$/g, '')); rows = rows.filter((r) => ids.includes(r.proposal_id)); }
    const cols = u.searchParams.get('select').split(',').map((c) => c.replace('::text', ''));
    const offset = Number(u.searchParams.get('offset') ?? 0);
    const page = rows.slice(offset, offset + Math.min(2, Number(u.searchParams.get('limit') ?? 1000)));
    const range = page.length ? `${offset}-${offset + page.length - 1}/${rows.length}` : `*/${rows.length}`;
    send(res, 200, JSON.stringify(page.map((r) => Object.fromEntries(cols.map((c) => [c, r[c]])))), { 'content-range': range });
  });
  issues = [];
  gh = http.createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer test-token') return send(res, 401, '{}');
    if (req.method === 'GET' && req.url.startsWith('/repos/Arrow-air/dao-votes/issues?')) return send(res, 200, JSON.stringify(issues));
    if (req.method === 'POST' && req.url === '/repos/Arrow-air/dao-votes/issues') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => { const i = { number: issues.length + 1, ...JSON.parse(body) }; issues.push(i); send(res, 201, JSON.stringify(i)); });
      return undefined;
    }
    return send(res, 404, '{}');
  });
  const [supaUrl, ghUrl] = await Promise.all([listen(supa), listen(gh)]);
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dao-votes-test-'));
  process.env.TEST_SUPA = supaUrl; process.env.TEST_GH = ghUrl;
});
after(() => { supa.close(); gh.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

const out = [];
const run = (flags = ['--no-issues'], extra = {}) => archive({
  argv: flags, root: tmp, log: (s) => out.push(s), warn: (s) => out.push(s),
  env: { SUPABASE_URL: process.env.TEST_SUPA, SUPABASE_ANON_KEY: KEY, APP_URL: 'http://localhost:4318', GITHUB_API_URL: process.env.TEST_GH, GITHUB_TOKEN: 'test-token', GITHUB_REPOSITORY: 'Arrow-air/dao-votes', ...extra },
});
const read = (rel) => fs.readFileSync(path.join(tmp, rel), 'utf8');
const ls = (dir) => (fs.existsSync(path.join(tmp, dir)) ? fs.readdirSync(path.join(tmp, dir)).sort() : []);
const quiet = () => ({ log: () => {} });

test('archives closed and withdrawn proposals, once, and leaves open ones', async () => {
  const outputs = path.join(tmp, 'gh-output');
  assert.equal(await run(['--no-issues'], { GITHUB_OUTPUT: outputs }), 0, out.join('\n'));
  assert.deepEqual(ls('proposals'), ['P-1.json', 'P-2.json']); // P-3 is open; P-4 closed 30 s ago and waits
  assert.match(read('gh-output'), /^new=proposals\/P-1\.json proposals\/P-2\.json$/m);
  const index = JSON.parse(read('index.json'));
  assert.deepEqual(index.map((e) => [e.id, e.outcome, e.file]), [['P-1', 'passed', 'proposals/P-1.json'], ['P-2', 'withdrawn', 'proposals/P-2.json']]);
  assert.ok(JSON.parse(read('status.json')).last_checked);
  const text = read('proposals/P-1.json');
  assert.ok(text.endsWith('}\n') && text.includes('\n  "record": {\n'));
  const f = JSON.parse(text);
  assert.deepEqual(Object.keys(f), ['sha256_record', 'record', 'evidence']);
  assert.deepEqual(Object.keys(f.record), ['schema', 'proposal', 'weights', 'ballots', 'affiliations', 'sat_out', 'tally', 'db_tally_raw']);
  assert.equal(f.sha256_record, hashRecord(f.record));
  assert.equal(index[0].sha256_record, f.sha256_record);
  const t = f.record.tally;
  assert.deepEqual([t.scores, t.total, t.cap_at, t.outcome, t.voters], [['3000000', '1500000', '0'], '4500000', '1500000', 'passed', 3]);
  assert.deepEqual(t.capped, [{ user_id: B, weight: '12000000', counted: '1500000' }]);
  assert.deepEqual(f.record.sat_out, [{ user_id: D, why: 'company', orgs: ['CapCo'] }]);
  assert.deepEqual(f.record.affiliations.map((a) => [a.user_id, a.org]), [[D, 'CapCo']]); // only companies the proposal pays
  assert.equal(f.record.proposal.quorum, '2000000');
  assert.equal(f.record.ballots[0].choice_label, 'For');
  assert.equal(f.evidence.wallets.length, 4); // A, both of B's, C; D sat out
  assert.equal(f.evidence.names[B].display_name, 'Tester 1');
  assert.equal(f.evidence.sources.app, 'http://localhost:4318/#/dao/proposals/P-1');
  assert.ok(!text.includes(KEY), 'the key is never written');
});

test('verify.mjs: the count, the database, the signatures, the chain', async () => {
  for (const id of ['P-1', 'P-2']) assert.equal((await verifyFile(path.join(tmp, `proposals/${id}.json`), quiet())).failed, 0, id);
  // The scorer agrees: exactly, or within its float rounding.
  const scorer = async (address) => {
    const k = links.findIndex((l) => l.address === address);
    return { parts: [k === 1 ? '7000000.250000001' : arrow[k], '0', '0'] };
  };
  const lines = [];
  assert.equal((await verifyFile(path.join(tmp, 'proposals/P-1.json'), { chain: true, scorer, pace: 0, log: (s) => lines.push(s) })).failed, 0, lines.join('\n'));
  assert.ok(lines.some((l) => /4 counted wallets match Snapshot's scorer at Ethereum block 24000000: 3 exactly, 1 within its float rounding/.test(l)), lines.join('\n'));
  const off = async (address) => ({ parts: [address === links[0].address ? '1400000' : arrow[links.findIndex((l) => l.address === address)], '0', '0'] });
  assert.equal((await verifyFile(path.join(tmp, 'proposals/P-1.json'), { chain: true, scorer: off, pace: 0, log: () => {} })).failed, 1);
  const down = async () => ({ error: 'the scorer answered 503' });
  assert.equal((await verifyFile(path.join(tmp, 'proposals/P-1.json'), { chain: true, scorer: down, pace: 0, log: () => {} })).failed, 0, "a scorer that doesn't answer isn't a mismatch");
});

test('verify.mjs catches an edited record, a wrong count and a borrowed signature', async () => {
  const good = JSON.parse(read('proposals/P-1.json'));
  const check = async (mutate) => {
    const f = structuredClone(good); mutate(f);
    const file = path.join(tmp, 'edited.json');
    fs.writeFileSync(file, JSON.stringify(f));
    return (await verifyFile(file, quiet())).failed;
  };
  assert.equal(await check((f) => { f.record.ballots.find((b) => b.user_id === A).choice = 2; }), 3); // hash, the count, and the database's count
  assert.equal(await check((f) => { f.record.ballots.find((b) => b.user_id === D).choice = 2; }), 1); // D sat out: only the hash
  assert.equal(await check((f) => { f.record.tally.total = '4500001'; f.sha256_record = hashRecord(f.record); }), 1); // the recount disagrees with the stored tally
  assert.equal(await check((f) => { f.evidence.wallets[0].signature = f.evidence.wallets[1].signature; }), 1);
  assert.equal(await check((f) => { f.evidence.wallets[0].message = f.evidence.wallets[0].message.replace(/0x[0-9a-fA-F]{40}/, links[3].address); }), 1);
  fs.rmSync(path.join(tmp, 'edited.json'));
});

test('a second run changes nothing; a vote that has settled is archived next', async () => {
  const before = ['proposals/P-1.json', 'proposals/P-2.json', 'index.json'].map(read);
  assert.equal(await run(), 0, out.join('\n'));
  assert.deepEqual(['proposals/P-1.json', 'proposals/P-2.json', 'index.json'].map(read), before);
  assert.deepEqual(ls('discrepancies'), []);
  db.proposals.find((p) => p.id === 'P-4').ends_at = iso(NOW - 10 * 60_000);
  assert.equal(await run(), 0);
  assert.deepEqual(ls('proposals'), ['P-1.json', 'P-2.json', 'P-4.json']);
  assert.deepEqual(JSON.parse(read('index.json')).map((e) => e.id), ['P-4', 'P-1', 'P-2']);
  assert.equal(JSON.parse(read('proposals/P-4.json')).record.tally.outcome, 'passed');
});

test('a ballot changed in the database: a discrepancy file and one issue per new state; the record stays', async () => {
  const original = read('proposals/P-1.json');
  const a = db.votes.find((v) => v.proposal_id === 'P-1' && v.user_id === A);
  a.choice = 2;
  out.length = 0;
  assert.equal(await run([]), 2, out.join('\n'));
  assert.equal(read('proposals/P-1.json'), original);
  const files = ls('discrepancies');
  assert.equal(files.length, 1);
  assert.match(files[0], /^P-1-\d{8}T\d{6}Z\.json$/);
  const d = JSON.parse(read(`discrepancies/${files[0]}`));
  assert.equal(d.sha256_archived, JSON.parse(original).sha256_record);
  assert.notEqual(d.sha256_now, d.sha256_archived);
  assert.ok(d.changes.some((c) => c.path === `ballots[user_id=${A}].choice` && c.archived === 1 && c.now === 2));
  assert.ok(d.changes.some((c) => c.path === 'db_tally_raw'));
  assert.match(d.summary, /The result changed: passed \(For 3000000, Against 1500000, Abstain 0\) when archived, rejected \(For 1500000, Against 3000000, Abstain 0\) now\./);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].title, 'P-1 changed in the database after it was archived');
  assert.ok(issues[0].body.includes(d.sha256_now) && issues[0].body.includes(files[0]));
  // The same state again: no new file, no new issue.
  assert.equal(await run([]), 2);
  assert.equal(ls('discrepancies').length, 1);
  assert.equal(issues.length, 1);
  // Another change: another file and issue.
  a.reason = 'Changed my mind';
  assert.equal(await run([]), 2);
  assert.equal(ls('discrepancies').length, 2);
  assert.equal(issues.length, 2);
  // Put back: it matches again.
  a.choice = 1; a.reason = 'Ship it';
  assert.equal(await run([]), 0);
  assert.equal(read('proposals/P-1.json'), original);
});

test('a proposal gone from the database; an affiliation added after the vote', async () => {
  const p2 = db.proposals.findIndex((p) => p.id === 'P-2');
  const [gone] = db.proposals.splice(p2, 1);
  assert.equal(await run(), 2);
  const d = ls('discrepancies').map((n) => JSON.parse(read(`discrepancies/${n}`))).find((x) => x.id === 'P-2');
  assert.equal(d.sha256_now, null);
  assert.equal(d.summary, 'P-2 is no longer in the database.');
  db.proposals.splice(p2, 0, gone);
  // C declares CapCo after P-1 closed: the database drops C's ballot from the count; the archive says so.
  db.affiliations.push({ user_id: C, org: 'CapCo', added_at: iso(NOW), removed_at: null });
  assert.equal(await run(), 2);
  const e = ls('discrepancies').map((n) => JSON.parse(read(`discrepancies/${n}`))).find((x) => x.id === 'P-1' && x.changes.some((c) => c.path.startsWith('affiliations')));
  assert.ok(e && /The result changed/.test(e.summary), JSON.stringify(e?.summary));
  db.affiliations.pop();
  // The database writes its count differently, same numbers: flagged, and the summary says the vote didn't change.
  db.shortNumbers = true;
  assert.equal(await run(), 2);
  const f = ls('discrepancies').map((n) => JSON.parse(read(`discrepancies/${n}`))).filter((x) => /Only the text of the database's own count changed/.test(x.summary));
  assert.deepEqual(f.map((x) => x.id).sort(), ['P-1', 'P-2', 'P-4']);
  db.shortNumbers = false;
  // D takes CapCo off the list after the vote: nothing about the vote changed, so nothing is flagged.
  db.affiliations[0].removed_at = iso(NOW);
  assert.equal(await run(), 0, out.slice(-5).join('\n'));
  db.affiliations[0].removed_at = null;
});

test('a file the index missed is indexed as it is; an edited file is an error', async () => {
  const index = JSON.parse(read('index.json'));
  const p4 = read('proposals/P-4.json');
  fs.writeFileSync(path.join(tmp, 'index.json'), `${JSON.stringify(index.filter((e) => e.id !== 'P-4'), null, 2)}\n`);
  assert.equal(await run(), 0);
  assert.equal(read('proposals/P-4.json'), p4);
  assert.deepEqual(JSON.parse(read('index.json')).map((e) => e.id), ['P-4', 'P-1', 'P-2']);
  const f = JSON.parse(read('proposals/P-1.json'));
  f.record.title = 'Edited';
  fs.writeFileSync(path.join(tmp, 'proposals/P-1.json'), `${JSON.stringify(f, null, 2)}\n`);
  out.length = 0;
  assert.equal(await run(), 1);
  assert.ok(out.some((l) => /no longer hashes to its sha256_record/.test(l)), out.join('\n'));
});

test('status.json: written when something changes, or after 30 quiet days', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'dao-votes-git-'));
  try {
    const git = (args, env = {}) => execFileSync('git', ['-C', repo, '-c', 'commit.gpgsign=false', '-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], { env: { ...process.env, ...env }, stdio: 'ignore' });
    const runIn = () => archive({ argv: ['--no-issues'], root: repo, log: () => {}, warn: () => {}, env: { SUPABASE_URL: process.env.TEST_SUPA, SUPABASE_ANON_KEY: KEY } });
    git(['init', '-q']);
    assert.equal(await runIn(), 0);
    git(['add', '-A']); git(['commit', '-q', '-m', 'first']);
    const status = fs.readFileSync(path.join(repo, 'status.json'), 'utf8');
    assert.equal(await runIn(), 0);
    assert.equal(fs.readFileSync(path.join(repo, 'status.json'), 'utf8'), status, 'a quiet run with a recent commit leaves it');
    const old = new Date(Date.now() - 40 * DAY).toISOString();
    git(['commit', '-q', '--allow-empty', '-m', 'old'], { GIT_COMMITTER_DATE: old, GIT_AUTHOR_DATE: old });
    await new Promise((r) => setTimeout(r, 1100));
    assert.equal(await runIn(), 0);
    assert.notEqual(fs.readFileSync(path.join(repo, 'status.json'), 'utf8'), status, 'after 30 quiet days it is touched');
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});
