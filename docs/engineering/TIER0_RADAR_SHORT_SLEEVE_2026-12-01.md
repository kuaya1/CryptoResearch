# Tier-0 radar and the Prosecutor short sleeve (2026-12-01)

**What behavior changes:** nothing, until Eric turns it on. The change adds three things that are off or standalone by default: a read-only backtest of the desk's own rejections against a perp venue, a radar over free public feeds that writes a trigger record when a perp passes fixed floors and a breakdown trigger fires, and a second Prosecutor prompt (`cr-ticket-prompt@2`) under which a ticket may propose `SHORT_CANDIDATE`, sized by a deterministic gate onto a paper-only shadow book.

**What must stay true:** every `cr-ticket-prompt@1` ticket is opened, saved, sized and read exactly as before, and the published `@1` prompt, its pin in `LOCK.json` and the `cr.ticket.v1` schema are byte for byte what they were. No short's risk ever reaches a field the PM Cohort book, the trader's Paper Book or the paper mandate reads. The nine protected files of `docs/CONSTITUTION.md` Invariant 3 do not change. A reading that is missing, null or stale is Unknown, never 0 and never a pass. No model sizes anything. Nothing holds a venue key, signs, or places an order.

**What evidence lets Eric accept it:** the three test files named in section 6, the full suite at the exact commit, the protected files and the `@1` pins compared against `origin/main`, the backtest's table over the latest offsite package, and one live read-only radar scan.

## 1. Problem and intended outcome

The desk spends its research on names it then rejects, and a `HARD_PASS` or `WATCH_ONLY` earns nothing. The question the backtest asks is whether those rejections would have paid as shorts. The radar replaces a fixed polling list with a screen that costs no Alchemy compute unit and calls no model. The sleeve lets the Prosecutor propose the short while deterministic code decides whether any paper risk is suggested.

## 2. Scope and non-goals

In scope:

- `dashboard/scripts/backtest-prosecutor-shorts.js`: read-only, one local offsite package, one free venue request. Each row is set beside a BTC short over the same window: BTC at the ticket from the desk's own hourly market-context record in the package, BTC now from the venue's same answer.
- `dashboard/scripts/tier0-radar.js`: Hyperliquid's `metaAndAssetCtxs` in one call, DefiLlama's free fee and revenue series and price endpoint, fixed rules, `cr.radar-trigger.v1` records.
- `templates/tickets/ticket-prompt.v2.md`, `templates/schemas/ticket.v2.schema.json`, and one added line in `templates/tickets/LOCK.json` that pins the `@2` prompt.
- `dashboard/core/short-gate.js` (the three gates), the `@2` path of `dashboard/core/tickets.js`, and `dashboard/core/short-ledger.js` (the shadow book).

Not in scope, and not built:

- Any live venue key, wallet, signer or order. The shadow book is paper.
- Any change to `paper.js`, `paper-trader.js`, `trade-risk.js`, `decimal.js`, their tests or the trade-intent schemas. A change to one is its own `[P]` pull request.
- A way to turn the sleeve on from the app, the CLI or the connector, and any button, route or tool that opens a shadow short. See section 8.
- A desk job that refreshes the perp reading on the online desk.
- The paid DefiLlama unlocks API, and any Alchemy call.

## 3. Current behavior and its evidence

Read at `3051148` (`origin/main`, the revision the online desk and the runner checkout are on).

- `dashboard/core/tickets.js` knows one prompt, `cr-ticket-prompt@1`, and five proposals. `gate()` sizes `ACCUMULATE` and `LIMIT_TRAP` only; a low grade suggests no risk.
- `decide()` turns an approve or halve on a receipt whose `desk.suggested_risk_usd` is above $0 into a PM Cohort position (`paper.js`) and a trader intent (`trader-desk.js`). Both books are long only. So a short's risk must never be written to `desk.suggested_risk_usd`.
- `dashboard/tests/template-lock.test.js` requires every `templates/tickets/*.vN.md` to be pinned, so an unpinned `@2` file fails the suite.
- The latest local offsite package when this was built, `cryptoresearch-desk-2026-12-01T05-26-52-341Z.json`, holds 52 projects and 25 ticket receipts: 11 Prosecutor tickets and 14 desk gates. 21 of the 25 are `HARD_PASS` or `WATCH_ONLY`.
- Hyperliquid's `funding` is an hourly rate: 129 of 235 markets answered exactly `0.0000125`, its stated baseline of 0.01% per eight hours. A delisted market answers `impactPxs`, `midPx` and `premium` as null.
- DefiLlama's `summary/fees/<slug>` answer names its own `slug` and `gecko_id`, which is what lets a binding be checked.
- UNKNOWN: whether the perp physics rules below are the right numbers. They are Eric's to set; the backtest is too small to tune them (eight rows with a return, over six projects).

## 4. Required behavior and invariants

**The floors and the gates** (`dashboard/core/perp-physics.js`, `dashboard/core/short-gate.js`). Each is pass, fail or unknown, and unknown never passes.

| Rule | Value | Where |
|---|---|---|
| 24-hour notional volume | at least $5,000,000 | radar floor, gate 1 |
| Impact-price round trip | at most 1.0% of the midpoint | radar floor, gate 1 |
| Short funding carry, annualized from the hourly rate | strictly better than -15% APR | radar floor, gate 2 |
| Fee or revenue drop, last 7 completed days against the 30 | at least 40% | radar trigger, gate 3 |
| Perp oracle price against the desk's stored price | within 10%, both fresh | gate 1 (identity) |
| Perp reading age when a ticket is opened | at most 90 minutes | gate 1 |
| Radar trigger age | at most 24 hours | gate 3 |
| Perp rich to its oracle | at least 0.5% | radar trigger |
| Open interest down against about a day earlier, price down on the day | at least 20% | radar trigger |

**Identity is never a ticker match alone.** A ticket's perp reading is verified only when one live listing carries the ticker and its oracle price agrees with the desk's own fresh stored price for the verified token. The radar reads a fee trend only through an explicit binding (`dashboard/scripts/tier0-bindings.json`, or the desk's own verified DefiLlama binding with `--workspace`), and checks it on every scan: DefiLlama's answer must name the bound slug, and for the shipped list the bound CoinGecko ID, and its price for that ID must agree with the perp's oracle price. A 1000x contract (`kPEPE`) is never the match for its ticker.

**Gate 3** passes on any one of: the desk's fresh stored price at or under the support level the Prosecutor named; a fee or revenue drop of at least 40% in the desk's own complete DefiLlama series; a radar trigger for the verified coin from the last 24 hours. A supply or liquidity-pool event has no source the sleeve can read yet, so it is always unknown and never confirms.

**What a `SHORT_CANDIDATE` must state**, checked by code: an invalidation ceiling above the desk's fresh stored price, a breakdown catalyst, and at least one of the four tests named as failed that is a `fail` in the same block; and a verdict of `thesis_damaged` or `fatal_flaw`.

**The firewall.** For a `SHORT_CANDIDATE` the long gate is asked for `WATCH_ONLY`, so `desk.proposal_type` is `WATCH_ONLY` and `desk.suggested_risk_usd` is $0. The short gate's result is `desk.short`: its own suggested paper risk, each gate, and when it is capped the model's proposal beside the reason. `decide()` therefore refuses approve and halve on it ("suggests no risk"), and the mandate has nothing to grant.

**The shadow book** (`paper/shorts/ledger.jsonl`, append-only). It takes nothing that matters from its caller: the risk is read from the receipt's short gate, recomputed against the receipt's pinned packet; the entry, marks and exits are read from the desk's stored perp snapshot while it is fresh; the fee, slippage, minimum stop distance and notional cap are Eric's and have no default. Quantity is risk over loss per unit at the stop (Invariant 2), in exact decimals. A reading at or above the ceiling closes at the stop fill, and the stop is taken before the target. Funding is counted for at most 1.5 hours per reading; the rest are recorded as unknown hours and the P&L says so. A restored copy on hold opens, marks and closes nothing.

## 5. Relevant components and interfaces

| File | What it is |
|---|---|
| `dashboard/core/perp-physics.js` | Parses the venue answer; the liquidity and carry checks. Pure. |
| `dashboard/core/public-feeds.js` | Three fixed keyless origins, a time limit and a size limit. Required by the two scripts only. |
| `dashboard/core/short-gate.js` | The gate, the fee trend, the evidence a ticket freezes. Pure. |
| `dashboard/core/radar-store.js` | `market-data/radar/perp-latest.json` and `triggers.jsonl` in a workspace, under its lock. |
| `dashboard/core/short-ledger.js` | The shadow book. Requires `decimal.js`; calls neither long book. |
| `dashboard/core/tickets.js` | `shortSleeveOn`, the `@2` packet section `short_sleeve`, `normalizeBlock(b, { v2 })`, `desk.short`. |
| `dashboard/core/mandate-authority.js` | Reads a receipt's block in the format the ticket was opened under. |

Settings read: `tickets.short_sleeve.enabled` (the sleeve), `tickets.short_sleeve.book.{fee_bps, slippage_bps, stop_min_pct, max_notional_usd, pair_beta}` (the book).

## 6. Acceptance criteria and verification

| Criterion | Shown by | Fails if |
|---|---|---|
| `@1` artifacts unchanged, `@2` pinned beside them | `short-sleeve.test.js` "the published v1 artifacts are byte for byte what they were, and @2 is pinned beside them in the one lock"; `git diff origin/main` on `LOCK.json` is one added line | a `@1` hash differs, or the lock changed by more than the `@2` line |
| Backtest: the BTC benchmark | `backtest-prosecutor-shorts.test.js` "the BTC benchmark: ..." and "the BTC benchmark is Unknown, never 0, ..." | an excess is shown without a BTC reading within six hours or without a BTC mark |
| Sleeve off: every ticket is `@1` | "with the sleeve off every ticket is cr-ticket-prompt@1, and a v1 block cannot propose a short" | a v1 packet, prompt, receipt or view gains a short field |
| A v2 long ticket is the v1 gate | "a v2 ticket with a long proposal is sized by the same gate as v1, and the mandate still reads its block" | the gate result differs |
| Each gate caps to $0 | the three "gate 1", "gate 2", "gate 3" tests | any failing or unknown case suggests risk |
| No long field carries a short | "every gate passing: ... no long field carries it" | `desk.suggested_risk_usd` is above $0, or `decide` approves |
| The capped proposal is kept | "a capped short keeps the model's proposal as written" | the proposal or the reason is lost |
| Book arithmetic | the "sizing", "short P&L", "BTC pair" and "a reading" tests | the stop costs more or less than the risk |
| The book refuses its caller | "the book opens only what a saved gate allowed" and "halve is the starter tranche, and what the book refuses" | a forged receipt, a stale reading or unset rules open a position |
| Radar: Unknown never 0 | `tier0-radar.test.js` "a missing, null or unreadable venue field is Unknown (null), never 0" | a null becomes 0 |
| Radar: funding cap | "funding-cap rejections: a crowded short is never emitted, whatever its triggers" | a crowded short is written |
| Radar: ranking | "trigger ranking: ..." | the order differs from the stated rule |
| Radar: offline and dry | "--dry-run writes nothing" and "--fixture runs the whole script with no network" | a file is written, or a network is reached |
| Backtest: read-only, hashes checked | `backtest-prosecutor-shorts.test.js` "read-only: ..." and "every file used is checked against its hash" | the package changes, or a changed file is read |
| Protected files unchanged | `git diff origin/main` on the nine files | any diff |

## 7. Failure, recovery and rollback

- A feed that fails, times out or answers something that is not JSON is an Unknown with its reason. The radar stops only when the venue's one answer cannot be read; the backtest stops and prints no table.
- DefiLlama answering 429 stops that scan's remaining series requests; they read Unknown.
- A radar run interrupted while writing leaves `triggers.jsonl` as appended so far; `state.json` and `perp-latest.json` are written to a temporary file and renamed.
- A ledger line that does not parse stops the book: nothing is written until it reads.
- Rollback is reverting the merge. A workspace then keeps any `cr.ticket.v2` receipts and `paper/shorts/ledger.jsonl` it made; older code reads a v2 receipt as a `WATCH_ONLY` ticket with no risk, because that is what its long fields say.

## 8. Permissions and owner decisions

Eric decides:

1. **Turning the sleeve on.** Nothing in the app, the CLI or the connector sets `tickets.short_sleeve.enabled` or the book's rules yet, and the settings validator does not know the key. That path is a follow-up he approves; until then the sleeve is off on every desk.
2. **Every number in section 4.** They are constants in `perp-physics.js`, `short-gate.js` and `tier0-radar.js`, stated as his rules.
3. **Who opens a shadow short.** `short-ledger.js` is library code with tests, as `trade-risk.js` and `paper-trader.js` first landed. No route, command, connector tool or schedule calls it. The PM card's approve and halve do not reach it.
4. **The pre-gate.** A project whose grade closes the desk's pre-gate gets no Prosecutor, so no `SHORT_CANDIDATE`, unless `force_prosecution: true` as today. Those are the lowest grades, which is most of the short universe.
5. **The perp reading on the online desk.** Only `tier0-radar.js --workspace <dir> --store` writes it, on a PC. The online desk has none, so gate 1 reads unknown there.
6. **The lock (decided 2026-12-01).** `@2` is pinned in `templates/tickets/LOCK.json`, as that file's own note says the next version is. It was first built in a separate `LOCK.v2.json`, because the first instructions put `LOCK.json` off limits; Eric had the pin folded in before the pull request. The fold is one added line: the `@1` and challenge pins are as published, and `dashboard/core/template-lock.js` is unchanged from `origin/main`.
7. **The shipped bindings.** 31 rows, each checked against DefiLlama and price on 2026-12-01. Parent, product or chain is a judgment he can change.

No agent may: add a venue key, signer or order path; change a protected file outside a `[P]` pull request; merge; or raise a rule to make a gate pass.

## 9. Completion evidence and remaining limitations

Built on branch `feat/tier0-radar-prosecutor-shorts` from `origin/main` at `3051148`, in a checkout of its own, as one commit.

| Check | Command | Result on 2026-12-01 |
|---|---|---|
| Suite before, clean checkout at `3051148` | `node dashboard/cli.js test` | 2269 tests, 2267 pass, 0 fail, 2 skipped, exit 0 |
| Suite after, this tree | `node dashboard/cli.js test` | 2315 tests, 2313 pass, 0 fail, 2 skipped, exit 0 |
| Tests kept | every test name of the first run is in the second | 2269 of 2269; 46 new (9 backtest, 17 radar, 20 sleeve) |
| Protected files, the `@1` prompt, the `@1` schema, `template-lock.js` | `git diff origin/main --stat` | no difference |
| `templates/tickets/LOCK.json` | `git diff origin/main` | one added line, the `@2` pin |
| Runner checkout | `git -C ...\CryptoResearch-runner rev-parse HEAD`, `status --short` | `3051148`, clean, before and after |
| Backtest, real package | `backtest-prosecutor-shorts.js --verify-identity` at 21:28Z | 21 rejection receipts, 8 with a listed perp, 8 returns; BTC short over the same windows median +24.42%; excess median +8.63%, mean +11.45% |
| Radar, live | `tier0-radar.js --dry-run --candles` at 21:30Z | 235 markets, 19 passed both floors, 5 rejected by the funding cap, the 30-day low read for all 19, 0 triggers, nothing written |

Node 24.21.0 (the repository's pin), Windows. The two skipped tests are the same two in both runs: each runs only when its own environment variable is set.

One existing test was edited: `dashboard/tests/template-lock.test.js` wrote `ticket-prompt.v2.md` as its example of an unpinned next version. With `@2` published and pinned, the example is now `ticket-prompt.v3.md`. The assertion is unchanged.

Still not shown:

- The sleeve has never run on real records: it is off, and no real `cr.ticket.v2` ticket exists.
- The backtest has eight rows with a return over six projects, all on one day's marks, over weeks in which the whole market fell: a BTC short over the same windows returned a median 24%, so most of each raw return was the market. The excess over that BTC short was positive in all eight, median +8.6% and mean +11.5%, at a beta of 1. No beta is estimated, and a small token usually falls further than BTC in a falling market, so the excess is not yet evidence of an edge. It is a smoke test, not a result. Without `--verify-identity` two of the eight are matched by ticker only, because an archived project's stored price is weeks old; only three rows, all one project, pass today's liquidity floor. The table itself names the desk's own tickets, so it stays with the records and is not in this repository.
- The shadow book reads stops at the stored perp readings, so a move above the ceiling between two readings is not seen until the next one.
- Every live radar scan on 2026-12-01 found no trigger, including the one with `--candles` at 21:30Z in which the 30-day low was read for all 19 markets that passed the floors. No real trigger record has been written.
- `--candles` and `--verify-identity` make extra free requests; both are opt-in and off by default.
- The connector's `start_ticket` and `save_ticket` descriptions and the CLI help still name `cr-ticket-prompt@1` and `cr.ticket.v1`. The frozen prompt a ticket hands out states its own format, so a `@2` ticket is answered correctly; the wording is for the pull request that turns the sleeve on.
- No page shows `desk.short`. The ticket view carries it (`short`), and nothing in the browser app reads it yet.
