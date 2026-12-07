# Arrow DAO votes

A public copy of every closed Arrow DAO vote.

Arrow votes in the app, at [app.arrowair.com](https://app.arrowair.com/#/dao/proposals). Until now the only record of a vote was the app's database, which admins can edit. So within about 15 minutes of a vote closing or being withdrawn, it's copied here in full. A copy is never rewritten, git history shows any edit to this repo, and every 15 minutes the archive checks each copy against the database.

## What's here

- `proposals/P-<n>.json`: one file per closed or withdrawn proposal.
  - `record`: the proposal as it was made, every wallet's ARROW at its blocks, every ballot, the companies that bear on who sat out, who sat out and why, the count, and the database's own count (`db_tally_raw`, the exact text it answered with). Numbers are text, so no digit is lost; times are UTC.
  - `sha256_record`: the SHA-256 of `record` as compact JSON with its keys sorted.
  - `evidence`: names, each counted wallet's signed link, when the copy was made and the URLs it came from. Kept, but never compared: names and links can change.
- `index.json`: every file, newest first.
- `discrepancies/`: changes found in the database after a vote was archived.
- `status.json`: when the archive last wrote anything. It changes only when something else does, or after 30 quiet days, so GitHub keeps the schedule running. Every run shows in the Actions tab.

## Check a result yourself

```
git clone https://github.com/Arrow-air/dao-votes && cd dao-votes
npm ci && node scripts/verify.mjs proposals/P-1.json --chain
```

It checks five things:

1. The record matches its hash.
2. The count, worked out again from the record, matches exactly, to the last of 18 decimals.
3. The database's own count agrees.
4. Each counted wallet's signature was made by that wallet, and its message names it.
5. With `--chain`: Snapshot's scorer, asked what each counted wallet held at the proposal's Ethereum block, gives the same ARROW. The scorer answers in floating point, so a difference under a billionth is reported as its rounding, not a mismatch.

It exits non-zero on a real mismatch. `npm test` runs the counting rules against the app's own test cases.

## How a vote is counted

These are the app's rules. Each proposal keeps its own copy in `rules`, and `scripts/tally.mjs` follows the app's database step by step.

- Your vote weighs the ARROW in the wallets your account had linked when the proposal was made: on Ethereum, on Optimism, and vested but unclaimed in the Optimism vesting escrows. They're read at one Ethereum block and the Optimism block at the same moment.
- Anyone the proposal pays sits out, and so does anyone whose company it pays. Taking a company off your list after the proposal was made doesn't change that.
- No account counts for more than a third of the ARROW counted. An account above that counts as exactly a third. With fewer than three accounts voting, nothing counts.
- The quorum is 2,000,000 ARROW, counted after the cap, Abstain included.
- For, Against, Abstain: it passes when For beats Against with quorum. Otherwise it's rejected.
- Named choices: the choice with the most ARROW wins. A tie is "tied".
- Below quorum it's "no quorum". Withdrawn is "withdrawn".
- A proposal whose rules have no cap uses the old count, without it.

## What a discrepancy issue means

On every run the archive rebuilds each record from the database and compares the hashes. If one differs, it writes `discrepancies/P-<n>-<time>.json` with both hashes, every changed field and the database's record as it is now. It also opens an issue titled "P-<n> changed in the database after it was archived", once for each new state. The archived copy stays as it was.

Once a vote has closed, nothing in the app changes its ballots, weights or proposal. So a discrepancy means someone edited the database: a ballot, a weight, the proposal itself, or a company added to someone's list that changes who sat out. The issue says whether the result changed. The archived file is what the vote said when it closed.

A member taking a company off their list after a vote closed isn't a change to that vote, so it isn't flagged.

## Where the data comes from

The app's public API, `https://supabase.arrowair.com`, read with the public key the app itself uses. Nothing secret is involved. It reads the tables `sa_proposals`, `sa_proposal_weights`, `sa_proposal_votes`, `sa_affiliations` and `sa_members`, the view `sa_wallet_links_public`, and the function `sa_proposal_tally`. Each file lists its exact URLs in `evidence.sources`.

The rules are in the app's source: [Arrow-air/arrow-superapp](https://github.com/Arrow-air/arrow-superapp), `app/supabase/migrations/20261203100000_sa_governance.sql`.

## License

[CC0 1.0](LICENSE), like Arrow's AIPs.
