#!/usr/bin/env node
// Copies every closed or withdrawn Arrow DAO proposal from the app's database into
// proposals/<id>.json, once, and never rewrites it. On every run it rebuilds each archived
// record from the database and compares hashes: a mismatch is written to
// discrepancies/<id>-<UTC time>.json and opens a GitHub issue, once per new state.
//
//   SUPABASE_URL=https://supabase.arrowair.com SUPABASE_ANON_KEY=eyJ… node scripts/archive.mjs [--no-issues]
//
// SUPABASE_ANON_KEY is the app's public key; without it, the key is read from APP_URL's
// bundle. APP_URL (default https://app.arrowair.com) is also where the records link to.
// GITHUB_TOKEN and GITHUB_REPOSITORY (set in GitHub Actions) are needed to open issues.
// Exit codes: 0 ok, 1 errors, 2 a record no longer matches the database.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJson, canonTime, diff, hashRecord, numbersAsText, parseLossless, pretty } from './lib.mjs';
import { buildEvidence, buildFile, buildRecord, indexEntry, isFinished, SCHEMA, sortIndex } from './record.mjs';
import { Api, keyFromApp } from './supabase.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** A vote that closed less than this long ago waits for the next run: a ballot cast in its last second still lands. */
const SETTLE_MS = 2 * 60_000;
/** GitHub turns off a schedule after 60 days without a commit; status.json is touched after 30. */
const KEEPALIVE_DAYS = 30;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,40}$/;

const stamp = (iso) => iso.replace(/\.\d+Z$/, 'Z').replace(/[-:]/g, '');
const readJson = (file, fallback) => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : fallback);
const short = (h) => (h ? h.slice(0, 12) : 'none');

function lastCommitAgeDays(root) {
  try {
    const t = Number(execFileSync('git', ['-C', root, 'log', '-1', '--format=%ct'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim());
    return Number.isFinite(t) && t > 0 ? (Date.now() / 1000 - t) / 86400 : Infinity;
  } catch { return Infinity; }
}

/** What a vote came to, for a summary line. */
const resultOf = (record) => (record ? {
  outcome: record.tally.outcome, winner: record.tally.winner, scores: record.tally.scores, total: record.tally.total,
} : null);
const resultWords = (r, choices) => (r ? `${r.outcome} (${choices.map((c, k) => `${c} ${r.scores[k]}`).join(', ')})` : 'no record');

/** Whether only the database's count text changed, every field the record keeps still the same number. */
function tallyTextOnly(archived, now, changes) {
  if (!now || !changes.length || !changes.every((c) => c.path === 'db_tally_raw')) return false;
  try {
    const x = numbersAsText(parseLossless(archived.db_tally_raw)); const y = numbersAsText(parseLossless(now.db_tally_raw));
    return Object.keys(archived.tally).every((k) => canonicalJson(x[k] ?? null) === canonicalJson(y[k] ?? null));
  } catch { return false; }
}

/** The GitHub issue for a new state of an archived proposal, unless one is open or closed for it already. */
async function ensureIssue({ env, id, hashNow, body, log }) {
  const repo = env.GITHUB_REPOSITORY;
  const token = env.GITHUB_TOKEN;
  if (!repo || !token) throw new Error('Opening an issue needs GITHUB_TOKEN and GITHUB_REPOSITORY (or run with --no-issues)');
  const api = (env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, '');
  const headers = { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'arrow-dao-votes' };
  const marker = `<!-- dao-votes ${id} ${hashNow ?? 'deleted'} -->`;
  for (let page = 1; page < 50; page++) {
    const res = await fetch(`${api}/repos/${repo}/issues?state=all&per_page=100&page=${page}`, { headers, signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`Listing issues answered ${res.status}`);
    const list = await res.json();
    if (list.some((i) => !i.pull_request && (i.body ?? '').includes(marker))) return null;
    if (list.length < 100) break;
  }
  const res = await fetch(`${api}/repos/${repo}/issues`, {
    method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, signal: AbortSignal.timeout(30_000),
    body: JSON.stringify({ title: `${id} changed in the database after it was archived`, body: `${body}\n\n${marker}\n` }),
  });
  if (!res.ok) throw new Error(`Opening the issue answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const issue = await res.json();
  log(`  opened issue #${issue.number} for ${id}`);
  return issue;
}

export async function main({ argv = process.argv.slice(2), env = process.env, root = ROOT, log = console.log, warn = console.error } = {}) {
  const flags = new Set(argv);
  if (flags.has('--help') || flags.has('-h')) {
    log('node scripts/archive.mjs [--no-issues]   (env SUPABASE_URL, SUPABASE_ANON_KEY or APP_URL; GITHUB_TOKEN and GITHUB_REPOSITORY for issues)');
    return 0;
  }
  const unknown = [...flags].filter((f) => f !== '--no-issues');
  if (unknown.length) { warn(`Unknown option ${unknown.join(' ')}`); return 1; }
  const issues = !flags.has('--no-issues');
  const appUrl = env.APP_URL || 'https://app.arrowair.com';
  const dirs = { proposals: path.join(root, 'proposals'), discrepancies: path.join(root, 'discrepancies') };
  const indexFile = path.join(root, 'index.json');
  const statusFile = path.join(root, 'status.json');
  const errors = [];
  const written = [];
  const mismatched = [];
  const newFiles = [];

  let api;
  try {
    const key = env.SUPABASE_ANON_KEY || (await keyFromApp(appUrl));
    api = new Api({ url: env.SUPABASE_URL, key });
  } catch (e) { warn(`Error: ${e.message}`); return 1; }

  const index = readJson(indexFile, []);
  if (!Array.isArray(index)) { warn('Error: index.json is not a list'); return 1; }
  const indexed = new Map(index.map((e) => [e.id, e]));

  let rows;
  try { rows = await api.proposals(); } catch (e) { warn(`Error: ${e.message}`); return 1; }
  const serverNow = Math.min(Date.now(), api.serverNow ?? Date.now());
  const cut = BigInt(serverNow - SETTLE_MS) * 1000n;
  const byId = new Map(rows.map((r) => [r.id, r]));

  // A file written by a run that stopped before updating the index: index it as it is.
  fs.mkdirSync(dirs.proposals, { recursive: true });
  for (const name of fs.readdirSync(dirs.proposals).filter((n) => n.endsWith('.json'))) {
    const id = name.slice(0, -5);
    if (indexed.has(id)) continue;
    try {
      const file = JSON.parse(fs.readFileSync(path.join(dirs.proposals, name), 'utf8'));
      if (file.record?.proposal?.id !== id) throw new Error(`proposals/${name} holds ${file.record?.proposal?.id}`);
      indexed.set(id, indexEntry(file, `proposals/${name}`));
      written.push(`index ${id}`);
      log(`${id}: found proposals/${name} outside the index; indexed it as it is`);
    } catch (e) { errors.push(`${name}: ${e.message}`); }
  }

  const toArchive = rows.filter((r) => isFinished(r, cut) && !indexed.has(r.id));
  const toCheck = [...indexed.keys()];
  const needed = [...new Set([...toArchive.map((r) => r.id), ...toCheck.filter((id) => byId.has(id))])];
  let weights = []; let votes = []; let affiliations = []; let members = null; let links = null;
  try {
    if (needed.length) {
      [weights, votes, affiliations] = await Promise.all([api.weights(needed), api.votes(needed), api.affiliations()]);
    }
  } catch (e) { warn(`Error: ${e.message}`); return 1; }
  const dataFor = (id) => ({ weights: weights.filter((w) => w.proposal_id === id), ballots: votes.filter((v) => v.proposal_id === id), affiliations });

  // New: closed or withdrawn, not archived yet.
  for (const row of toArchive) {
    const id = row.id;
    try {
      if (!SAFE_ID.test(id)) throw new Error(`a proposal id the archive can't use as a file name: ${JSON.stringify(id)}`);
      const dbTallyRaw = await api.tallyRaw(id);
      const record = buildRecord({ proposal: row, ...dataFor(id), dbTallyRaw });
      members ??= await api.members();
      links ??= await api.links();
      const evidence = buildEvidence(record, { members, links, archivedAt: new Date().toISOString(), sources: api.sources(id, appUrl) });
      const file = buildFile(record, evidence);
      const rel = `proposals/${id}.json`;
      fs.writeFileSync(path.join(root, rel), pretty(file), { flag: 'wx' }); // never over an existing file
      indexed.set(id, indexEntry(file, rel));
      written.push(rel);
      newFiles.push(rel);
      log(`${id}: archived (${record.tally.outcome}), sha256 ${short(file.sha256_record)}`);
    } catch (e) { errors.push(`${id}: ${e.message}`); }
  }

  // Archived: does the database still say the same?
  fs.mkdirSync(dirs.discrepancies, { recursive: true });
  const known = fs.readdirSync(dirs.discrepancies).filter((n) => n.endsWith('.json')).map((n) => {
    try { return JSON.parse(fs.readFileSync(path.join(dirs.discrepancies, n), 'utf8')); } catch { return null; }
  }).filter(Boolean);
  for (const id of toCheck) {
    const entry = indexed.get(id);
    try {
      const rel = entry.file ?? `proposals/${id}.json`;
      const file = JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));
      if (file.record?.schema !== SCHEMA) throw new Error(`${rel} is schema ${file.record?.schema}; this script compares schema ${SCHEMA}`);
      if (hashRecord(file.record) !== file.sha256_record) errors.push(`${rel}: its record no longer hashes to its sha256_record (the file was edited; git history has the original)`);
      const row = byId.get(id);
      let now = null;
      if (row) now = buildRecord({ proposal: row, ...dataFor(id), dbTallyRaw: await api.tallyRaw(id) });
      const hashNow = now ? hashRecord(now) : null;
      if (hashNow === file.sha256_record) continue;
      mismatched.push(id);
      const seen = known.find((k) => k.id === id && (k.sha256_now ?? null) === hashNow);
      const changes = now ? diff(file.record, now) : [];
      const before = resultOf(file.record); const after = resultOf(now);
      const same = JSON.stringify(before) === JSON.stringify(after);
      const paths = changes.map((c) => c.path);
      const summary = tallyTextOnly(file.record, now, changes)
        ? "Only the text of the database's own count changed. Every number in it is the same, so the vote didn't change: the database now writes its count differently."
        : now
        ? `${changes.length} ${changes.length === 1 ? 'field' : 'fields'} changed: ${paths.slice(0, 6).join(', ')}${paths.length > 6 ? ` and ${paths.length - 6} more` : ''}. `
          + (same ? `The result is the same: ${resultWords(after, now.proposal.choices)}.`
            : `The result changed: ${resultWords(before, file.record.proposal.choices)} when archived, ${resultWords(after, now.proposal.choices)} now.`)
        : `${id} is no longer in the database.`;
      let discFile = seen?.file;
      if (!seen) {
        const foundAt = new Date().toISOString();
        discFile = `discrepancies/${id}-${stamp(foundAt)}.json`;
        for (let k = 2; fs.existsSync(path.join(root, discFile)); k++) discFile = `discrepancies/${id}-${stamp(foundAt)}-${k}.json`;
        const record = {
          id,
          found_at: foundAt,
          archived_file: rel,
          sha256_archived: file.sha256_record,
          sha256_now: hashNow,
          summary,
          result: { archived: before, now: after },
          changes,
          record_now: now,
          file: discFile,
        };
        fs.writeFileSync(path.join(root, discFile), pretty(record), { flag: 'wx' });
        known.push(record);
        written.push(discFile);
        log(`${id}: CHANGED in the database since it was archived. ${summary} Wrote ${discFile}`);
      } else log(`${id}: still differs from its archived record (${discFile}, sha256 ${short(hashNow)})`);
      if (issues) {
        const lines = changes.slice(0, 25).map((c) => `- \`${c.path}\`: ${JSON.stringify(c.archived)} → ${JSON.stringify(c.now)}`.slice(0, 400));
        const body = [
          `The database's copy of ${id} no longer matches the record archived in \`${rel}\`.`,
          '',
          `- Archived: sha256 \`${file.sha256_record}\` (${file.evidence?.archived_at ?? 'unknown time'})`,
          `- Now: ${hashNow ? `sha256 \`${hashNow}\`` : 'the proposal is gone'}`,
          `- ${summary}`,
          '',
          ...(lines.length ? ['What changed:', ...lines, ...(changes.length > lines.length ? [`- and ${changes.length - lines.length} more`] : []), ''] : []),
          `The archived record stays as it was. \`${discFile}\` has every change and the database's record as it is now.`,
          `Check the archived record yourself: \`npm ci && node scripts/verify.mjs ${rel}\`.`,
        ].join('\n');
        try { await ensureIssue({ env, id, hashNow, body, log }); } catch (e) { errors.push(`${id}: ${e.message}`); }
      }
    } catch (e) { errors.push(`${id}: ${e.message}`); }
  }

  const nextIndex = sortIndex([...indexed.values()]);
  if (pretty(nextIndex) !== (fs.existsSync(indexFile) ? fs.readFileSync(indexFile, 'utf8') : '')) {
    fs.writeFileSync(indexFile, pretty(nextIndex));
    if (!written.includes('index.json')) written.push('index.json');
  }
  const age = lastCommitAgeDays(root);
  if (written.length || age > KEEPALIVE_DAYS) {
    const status = {
      last_checked: canonTime(new Date().toISOString()),
      proposals: nextIndex.length,
      latest: nextIndex[0]?.id ?? null,
      differing_now: mismatched,
      note: 'Changes only when something else does, or after 30 quiet days, so GitHub keeps the schedule on. Every run is in the Actions tab.',
    };
    fs.writeFileSync(statusFile, pretty(status));
  }

  if (env.GITHUB_OUTPUT) {
    fs.appendFileSync(env.GITHUB_OUTPUT, `new=${newFiles.join(' ')}\nchanged=${mismatched.join(' ')}\n`);
  }
  for (const e of errors) warn(`Error: ${e}`);
  log(`Checked ${toCheck.length} archived, archived ${newFiles.length} new, ${mismatched.length} differing from the database, ${errors.length} ${errors.length === 1 ? 'error' : 'errors'}.`);
  return errors.length ? 1 : mismatched.length ? 2 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => process.exit(code), (e) => { console.error(e); process.exit(1); });
}
