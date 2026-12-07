// Reading the app's public tables through Supabase's REST API (PostgREST) with the public
// anon key. Only GET requests: the archive never writes to the database.
import { exactNumbers, parseLossless } from './lib.mjs';
import { PROPOSAL_COLUMNS, TEXT_COLUMNS } from './record.mjs';

const PAGE = 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const SELECT = {
  proposals: PROPOSAL_COLUMNS.map((c) => (TEXT_COLUMNS.has(c) ? `${c}::text` : c)).join(','),
  weights: 'proposal_id,address,user_id,l1::text,op::text,vesting::text',
  votes: 'proposal_id,user_id,choice,reason,voted_at',
  affiliations: 'user_id,org,added_at,removed_at',
  members: 'user_id,display_name,github',
  links: 'id,address,user_id,linked_at,unlinked_at,message,signature',
};

/** The app's publishable key, read from its live bundle (an anon JWT or sb_publishable_). Never printed. */
export async function keyFromApp(appUrl, f = globalThis.fetch) {
  const base = appUrl.replace(/\/+$/, '');
  const html = await (await f(`${base}/`, { signal: AbortSignal.timeout(30_000) })).text();
  const scripts = [...html.matchAll(/<script[^>]+src="([^"]+\.js)"/g)].map((m) => new URL(m[1], `${base}/`).href);
  for (const src of scripts) {
    const js = await (await f(src, { signal: AbortSignal.timeout(30_000) })).text();
    for (const [jwt] of js.matchAll(/eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g)) {
      try { if (JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8')).role === 'anon') return jwt; } catch { /* not a JWT */ }
    }
    const pub = /sb_publishable_[A-Za-z0-9_-]+/.exec(js);
    if (pub) return pub[0];
  }
  throw new Error(`No public key in ${base}'s bundle`);
}

export class Api {
  constructor({ url, key, fetch: f = globalThis.fetch, retries = 3 }) {
    if (!url) throw new Error('Set SUPABASE_URL');
    if (!key) throw new Error('Set SUPABASE_ANON_KEY (the public anon key), or APP_URL to read it from the app');
    this.url = url.replace(/\/+$/, '');
    this.key = key;
    this.fetch = f;
    this.retries = retries;
    /** The database server's clock, from the last answer's Date header (milliseconds). */
    this.serverNow = null;
  }

  headers(extra = {}) {
    const h = { apikey: this.key, accept: 'application/json', ...extra };
    if (this.key.startsWith('eyJ')) h.authorization = `Bearer ${this.key}`;
    return h;
  }

  async get(path, extra) {
    let wait = 1000;
    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await this.fetch(`${this.url}${path}`, { method: 'GET', headers: this.headers(extra), signal: AbortSignal.timeout(60_000) });
      } catch (e) {
        if (attempt >= this.retries) throw new Error(`GET ${path.split('?')[0]}: ${e.message}`);
        await sleep(wait); wait *= 3; continue;
      }
      const date = res.headers.get('date');
      if (date && Number.isFinite(Date.parse(date))) this.serverNow = Date.parse(date);
      const text = await res.text();
      if (res.ok) return { res, text };
      if ((res.status === 429 || res.status >= 500) && attempt < this.retries) { await sleep(wait); wait *= 3; continue; }
      throw new Error(`GET ${path.split('?')[0]} answered ${res.status}: ${text.slice(0, 300)}`);
    }
  }

  /** Every row of a table or view, page by page (the API caps a page), numbers kept exact. */
  async rows(table, query) {
    const out = [];
    for (;;) {
      const { res, text } = await this.get(`/rest/v1/${table}?${query}&limit=${PAGE}&offset=${out.length}`, { prefer: 'count=exact' });
      const page = exactNumbers(parseLossless(text), table);
      if (!Array.isArray(page)) throw new Error(`${table}: expected a list`);
      out.push(...page);
      const total = /\/(\d+)$/.exec(res.headers.get('content-range') ?? '');
      if (!total) { if (page.length < PAGE) return out; continue; }
      if (out.length >= Number(total[1])) return out;
      if (!page.length) throw new Error(`${table}: the API stopped at ${out.length} of ${total[1]} rows`);
    }
  }

  proposals() { return this.rows('sa_proposals', `select=${SELECT.proposals}&order=id.asc`); }
  /** Weights or ballots for some proposals, a few ids at a time. */
  async forProposals(table, ids, select, order) {
    const out = [];
    for (let k = 0; k < ids.length; k += 40) {
      const list = ids.slice(k, k + 40).map((id) => `"${id.replace(/["\\]/g, '\\$&')}"`).join(',');
      out.push(...await this.rows(table, `select=${select}&proposal_id=in.(${encodeURIComponent(list)})&order=proposal_id.asc,${order}`));
    }
    return out;
  }
  weights(ids) { return this.forProposals('sa_proposal_weights', ids, SELECT.weights, 'address.asc'); }
  votes(ids) { return this.forProposals('sa_proposal_votes', ids, SELECT.votes, 'user_id.asc'); }
  affiliations() { return this.rows('sa_affiliations', `select=${SELECT.affiliations}&order=user_id.asc,org.asc`); }
  members() { return this.rows('sa_members', `select=${SELECT.members}&order=user_id.asc`); }
  links() { return this.rows('sa_wallet_links_public', `select=${SELECT.links}&order=id.asc`); }

  /** sa_proposal_tally's answer, as the exact text the API sent (a GET: the function is stable). */
  async tallyRaw(id) {
    const { text } = await this.get(`/rest/v1/rpc/sa_proposal_tally?p_id=${encodeURIComponent(id)}`);
    return text;
  }

  sources(id, appUrl) {
    const api = `${this.url}/rest/v1`;
    const q = encodeURIComponent(id);
    return {
      app: appUrl ? `${appUrl.replace(/\/+$/, '')}/#/dao/proposals/${q}` : null,
      proposal: `${api}/sa_proposals?id=eq.${q}`,
      weights: `${api}/sa_proposal_weights?proposal_id=eq.${q}`,
      ballots: `${api}/sa_proposal_votes?proposal_id=eq.${q}`,
      tally: `${api}/rpc/sa_proposal_tally?p_id=${q}`,
      affiliations: `${api}/sa_affiliations`,
      wallet_links: `${api}/sa_wallet_links_public`,
      members: `${api}/sa_members`,
    };
  }
}
