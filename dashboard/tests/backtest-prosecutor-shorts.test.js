'use strict';
// The historical Prosecutor short backtest
// (dashboard/scripts/backtest-prosecutor-shorts.js, 2026-12-01): each saved
// HARD_PASS or WATCH_ONLY receipt in a local offsite package against the perp
// venue's reading. Read-only; Agent 1's grade and the Prosecutor's verdict
// stay side by side and are never averaged; a price, a mark or a return that
// cannot be read is Unknown, never 0; a ticker match is not identity. Offline:
// a FICTIONAL package built here and a FICTIONAL venue fixture, and a test
// that could reach a network fails.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const B = require('../scripts/backtest-prosecutor-shorts');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'backtest-prosecutor-shorts.js');
const HL = path.join(__dirname, 'fixtures', 'tier0', 'hyperliquid-meta.fixture.json');
const NOW = Date.parse('2026-11-20T12:00:00Z');
const sha = (s) => crypto.createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex');
const noNetwork = async () => { throw new Error('FICTIONAL: a test reached for the network'); };

// A FICTIONAL cr.package.v1: projects, their ticket receipts and the frozen
// packets the receipts pin. The fixture venue lists XALPHA, XGAMMA, XEPS
// (delisted) and XDELTA among others at a mark of $2.00.
function buildPackage({ mutate = null } = {}) {
  const files = [];
  const put = (rel, obj) => { const content = typeof obj === 'string' ? obj : `${JSON.stringify(obj, null, 2)}\n`; files.push({ path: rel, encoding: 'utf8', content, sha256: sha(content) }); return content; };
  const project = (id, symbol, cg, name) => put(`projects/${id}/project.json`, { schema_version: 'cr.project.v1', project_id: id, name: name || `${id} (FICTIONAL)`, symbol, status: 'active', identity: { status: 'verified', coingecko_id: cg, assets: [] } });
  let n = 0;
  const receipt = (pid, { type, kind = 'prosecutor', price = 4, grade = 30, verdict = 'fatal_flaw', score = 20, day = '2026-10-20', badPin = false, gradeObj = null }) => {
    n += 1;
    const rid = `tr_${day}T12000${n % 10}Z_fict${(n % 8) + 2}`;
    const gate = kind === 'desk_gate';
    const pkRel = gate ? `projects/${pid}/tickets/receipts/${rid}.packet.json` : `projects/${pid}/tickets/tk_${day}T110000Z_fict${(n % 8) + 2}/packet.json`;
    const pkText = put(pkRel, { schema_version: 'cr.ticket-packet.v1', captured_at: `${day}T11:00:00.000Z`, market: price === null ? { coingecko_id: null, price_usd: null, note: 'No stored price for this token.' } : { price_usd: price, as_of: `${day}T10:55:00.000Z` } });
    put(`projects/${pid}/tickets/receipts/${rid}.json`, {
      schema_version: 'cr.ticket-receipt.v1',
      ...(gate ? { kind: 'desk_gate' } : {}),
      receipt_id: rid,
      project_id: pid,
      saved_at: `${day}T12:00:00.000Z`,
      packet: { path: pkRel, sha256: badPin ? 'f'.repeat(64) : sha(pkText) },
      researcher: { report_id: `r-${pid}`, verdict: 'speculative_watch', grade: gradeObj || { status: 'firm', value: grade, display: String(grade) } },
      prosecution: gate ? null : { verdict, conviction_score: score },
      proposal: gate ? null : { proposal_type: type },
      desk: { proposal_type: type, suggested_risk_usd: type === 'ACCUMULATE' ? 500 : 0 },
    });
    return rid;
  };
  const ids = {};
  project('fict-alpha', 'XALPHA', 'example-alpha');
  ids.alpha = receipt('fict-alpha', { type: 'HARD_PASS', price: 4, grade: 26.3, score: 15 });
  ids.alphaWatch = receipt('fict-alpha', { type: 'WATCH_ONLY', price: 2.5, grade: 26.3, verdict: 'thesis_damaged', score: 38, day: '2026-11-01' });
  project('fict-gamma', 'XGAMMA', 'example-gamma');
  ids.gamma = receipt('fict-gamma', { type: 'HARD_PASS', kind: 'desk_gate', price: 1.6, grade: 31.4 });
  project('fict-none', 'XNOPERP', 'example-none');
  ids.none = receipt('fict-none', { type: 'HARD_PASS', kind: 'desk_gate', price: 0.5, grade: 22.8 });
  project('fict-eps', 'XEPS', 'example-eps');
  ids.eps = receipt('fict-eps', { type: 'WATCH_ONLY', price: 3, grade: 44 });
  project('fict-noprice', 'XDELTA', 'example-delta');
  ids.noprice = receipt('fict-noprice', { type: 'HARD_PASS', kind: 'desk_gate', price: null, grade: 20 });
  project('fict-badpin', 'XBETA', 'example-beta');
  ids.badpin = receipt('fict-badpin', { type: 'HARD_PASS', price: 9, badPin: true });
  project('fict-noticker', null, 'example-noticker');
  ids.noticker = receipt('fict-noticker', { type: 'WATCH_ONLY', price: 1, gradeObj: { status: 'withheld', value: null, display: 'withheld' }, score: null, verdict: 'thesis_damaged' });
  project('fict-long', 'XTHETA', 'example-theta');
  ids.long = receipt('fict-long', { type: 'ACCUMULATE', price: 1, grade: 62 });
  project('fict-trim', 'XIOTA', 'example-iota');
  ids.trim = receipt('fict-trim', { type: 'TRIM_EXIT', price: 1, grade: 50 });
  // The desk's stored prices when the package was made: XALPHA fresh and in
  // agreement with the perp's $2.00 oracle; XGAMMA weeks old.
  put('market-data/latest.json', { provider: 'coingecko', assets: { 'example-alpha': { id: 'example-alpha', price_usd: 2.02, source_last_updated_at: '2026-11-20T05:00:00.000Z' }, 'example-gamma': { id: 'example-gamma', price_usd: 1.2, source_last_updated_at: '2026-10-28T05:00:00.000Z' }, 'example-eps': { id: 'example-eps', price_usd: 2, source_last_updated_at: '2026-11-20T05:00:00.000Z' } } });
  // The desk's hourly market-context record: BTC at $80,000 five minutes
  // before the October tickets' prices and $75,000 near the November one's,
  // with an earlier reading, a line that is not JSON and one with no price.
  const ctx = (at, px) => JSON.stringify({ schema_version: 'cr.market-context.v1', captured_at: at, as_of: at, bitcoin: { price_usd: px } });
  put('market-data/context/2026-10.jsonl', `${[ctx('2026-10-20T04:00:00.000Z', 90000), ctx('2026-10-20T10:50:00.000Z', 80000), 'not json', ctx('2026-10-20T11:30:00.000Z', null)].join('\n')}\n`);
  put('market-data/context/2026-11.jsonl', `${ctx('2026-11-01T10:00:00.000Z', 75000)}\n`);
  const pkg = { schema_version: 'cr.package.v1', kind: 'complete_package', created_at: '2026-11-20T05:25:00.000Z', desk: { revision: { short: 'fict123' } }, inventory: { files: files.length }, files };
  if (mutate) mutate(pkg, ids);
  return { pkg, ids };
}

function onDisk(t, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-test-backtest-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { pkg, ids } = buildPackage(opts);
  const file = path.join(dir, 'cryptoresearch-desk-2026-11-20T05-26-00-000Z.json');
  fs.writeFileSync(file, JSON.stringify(pkg));
  return { dir, file, ids, pkg };
}
const run = (file, extra = {}) => B.backtest({ packageFile: file, fixture: HL, fetchImpl: noNetwork, now: NOW, ...extra });
// The venue fixture with a BTC perp at a FICTIONAL $60,000 mark, written
// beside the package (the committed fixture lists no market named BTC).
function venueWithBtc(dir, over = {}) {
  const [meta, ctxs] = JSON.parse(fs.readFileSync(HL, 'utf8'));
  meta.universe.push({ szDecimals: 5, name: 'BTC', maxLeverage: 40 });
  ctxs.push({ funding: '0.0000125', openInterest: '30000.0', prevDayPx: '59000.0', dayNtlVlm: '5000000000.0', premium: '0.0', oraclePx: '60000.0', markPx: '60000.0', midPx: '60000.0', impactPxs: ['59999.0', '60001.0'], ...over });
  const file = path.join(dir, 'venue-with-btc.fixture.json');
  fs.writeFileSync(file, JSON.stringify([meta, ctxs]));
  return file;
}
const rowOf = (s, rid) => s.rows.find((r) => r.receipt_id === rid);

test('each saved HARD_PASS or WATCH_ONLY receipt is a row; a long or a trim is not', async (t) => {
  const { file, ids } = onDisk(t);
  const s = await run(file);
  assert.equal(s.schema_version, 'cr.prosecutor-short-backtest.v1');
  // Nine projects; eight carry a firm grade on a receipt (one is withheld).
  assert.deepEqual(s.counts, { projects: 9, projects_with_graded_receipt: 8, receipts_read: 10, rejection_receipts: 8 });
  assert.equal(s.rows.length, 8);
  assert.equal(rowOf(s, ids.long), undefined, 'an ACCUMULATE ticket is not a rejection');
  assert.equal(rowOf(s, ids.trim), undefined, 'nor is a TRIM_EXIT');
  assert.deepEqual(s.rows.map((r) => r.ticket_date.slice(0, 10)), [...s.rows.map((r) => r.ticket_date.slice(0, 10))].sort(), 'in the order they were saved');
  assert.deepEqual([s.package.file, s.package.created_at, s.package.desk_revision, s.venue.source, s.venue.markets], [path.basename(file), '2026-11-20T05:25:00.000Z', 'fict123', 'fixture', 14]);
});

test('the raw short return is the frozen ticket price against the perp mark, and both agents stay side by side', async (t) => {
  const { file, ids } = onDisk(t);
  const s = await run(file);
  const a = rowOf(s, ids.alpha);
  // $4.00 at the ticket, $2.00 now: a short gained 50%.
  assert.deepEqual([a.project, a.desk_type, a.kind, a.price_at_ticket_usd, a.current_mark_px, a.raw_short_return_pct], ['fict-alpha (FICTIONAL) (XALPHA)', 'HARD_PASS', 'prosecutor', 4, 2, 50]);
  assert.deepEqual([a.agent1_grade, a.agent1_grade_display, a.agent1_verdict, a.prosecutor_verdict, a.prosecutor_conviction], [26.3, '26.3', 'speculative_watch', 'fatal_flaw', 15]);
  for (const k of Object.keys(a)) assert.doesNotMatch(k, /average|blend|combined|consensus|mean/i, `no averaged field: ${k}`);
  assert.deepEqual([a.identity.status, a.identity.basis, a.identity.diff_pct, a.identity.reference_price_usd], ['agrees', 'ticker and the desk\'s stored price', 0.99, 2.02]);
  // The venue's baseline funding: a short earns 10.95% APR, so its cost is negative.
  assert.deepEqual([a.short_carry_apr_pct, a.short_funding_cost_apr_pct, a.day_ntl_vlm_usd, a.liquidity.status, a.carry.status], [10.95, -10.95, 25000000, 'pass', 'pass']);
  // $2.50 at the later ticket: 20%.
  assert.equal(rowOf(s, ids.alphaWatch).raw_short_return_pct, 20);
  // A short can lose: $1.60 at the ticket, $2.00 now.
  const g = rowOf(s, ids.gamma);
  assert.deepEqual([g.raw_short_return_pct, g.kind, g.prosecutor_verdict, g.prosecutor_conviction], [-25, 'desk_gate', null, null]);
  // A crowded short: funding -0.00003 an hour costs a short 26.28% APR.
  assert.deepEqual([g.short_carry_apr_pct, g.short_funding_cost_apr_pct, g.carry.status], [-26.28, 26.28, 'fail']);
});

test('what cannot be read is Unknown (null), never 0', async (t) => {
  const { file, ids } = onDisk(t);
  const s = await run(file);
  const blank = (r) => [r.current_mark_px, r.raw_short_return_pct, r.short_carry_apr_pct, r.short_funding_cost_apr_pct, r.day_ntl_vlm_usd];
  // No perp for the ticker.
  const none = rowOf(s, ids.none);
  assert.deepEqual([none.perp.listed, ...blank(none)], [false, null, null, null, null, null]);
  assert.match(none.return_basis, /no perp listed for this ticker/);
  // No ticker at all.
  const nt = rowOf(s, ids.noticker);
  assert.deepEqual([nt.perp.listed, nt.perp.reason, nt.raw_short_return_pct, nt.agent1_grade, nt.agent1_grade_display, nt.prosecutor_conviction], [false, 'no ticker', null, null, 'withheld', null]);
  // A delisted perp has no live mark, funding or volume.
  const eps = rowOf(s, ids.eps);
  assert.deepEqual([eps.perp.listed, eps.perp.delisted, ...blank(eps)], [true, true, null, null, null, null, null]);
  assert.match(eps.return_basis, /delisted/);
  // The packet carried no price.
  const np = rowOf(s, ids.noprice);
  assert.deepEqual([np.price_at_ticket_usd, np.raw_short_return_pct, np.current_mark_px], [null, null, 2]);
  assert.match(np.return_basis, /unknown: the packet carried no stored price/);
  // The packet does not match the receipt's pin: its price is not used.
  const bp = rowOf(s, ids.badpin);
  assert.deepEqual([bp.price_at_ticket_usd, bp.raw_short_return_pct, bp.price_at_ticket_problem], [null, null, 'its packet does not match the receipt\'s pin']);
  // The summary counts only rows with a return.
  assert.deepEqual([s.aggregate.rows, s.aggregate.perp_listed, s.aggregate.perp_not_listed, s.aggregate.with_return.rows, s.aggregate.with_return.distinct_projects], [8, 6, 2, 3, 2]);
  assert.deepEqual([s.aggregate.with_return.short_gained, s.aggregate.with_return.short_lost, s.aggregate.with_return.median_raw_short_return_pct, s.aggregate.with_return.mean_raw_short_return_pct], [2, 1, 20, 15]);
  assert.equal(s.aggregate.with_return_passing_liquidity_and_carry_today.rows, 2, 'the crowded short is not among them');
  assert.deepEqual(B.summarize([]).with_return, { rows: 0, distinct_projects: 0, short_gained: 0, short_lost: 0, flat: 0, median_raw_short_return_pct: null, mean_raw_short_return_pct: null }, 'no rows: no median, not 0');
});

test('the BTC benchmark: a BTC short over each row\'s own window, and the excess is the token short less it', async (t) => {
  const { dir, file, ids } = onDisk(t);
  const s = await run(file, { fixture: venueWithBtc(dir) });
  assert.deepEqual([s.benchmark.coin, s.benchmark.beta, s.benchmark.readings, s.benchmark.tolerance_hours, s.benchmark.mark_px_now, s.benchmark.first, s.benchmark.last], ['BTC', 1, 3, 6, 60000, '2026-10-20T04:00:00.000Z', '2026-11-01T10:00:00.000Z'], 'the line that is not JSON and the reading with no price are not readings');
  // The ticket's price is of 10:55; the nearest BTC reading is $80,000 at 10:50, not $90,000 at 04:00.
  const a = rowOf(s, ids.alpha);
  assert.deepEqual([a.benchmark.price_at_ticket_usd, a.benchmark.price_at_ticket_as_of, a.benchmark.gap_minutes, a.benchmark.mark_px], [80000, '2026-10-20T10:50:00.000Z', 5, 60000]);
  // BTC $80,000 to $60,000: a BTC short gained 25%. The token short gained 50%.
  assert.deepEqual([a.raw_short_return_pct, a.btc_short_return_pct, a.beta_neutral_excess_return_pct], [50, 25, 25]);
  // November: BTC $75,000 to $60,000 is 20%, and so is the token: no excess.
  const w = rowOf(s, ids.alphaWatch);
  assert.deepEqual([w.raw_short_return_pct, w.btc_short_return_pct, w.beta_neutral_excess_return_pct, w.benchmark.gap_minutes], [20, 20, 0, 55]);
  // The token rose while BTC fell: the short lost 25% and lagged a BTC short by 50.
  const g = rowOf(s, ids.gamma);
  assert.deepEqual([g.raw_short_return_pct, g.btc_short_return_pct, g.beta_neutral_excess_return_pct], [-25, 25, -50]);
  // No token return, no excess; the BTC short over the window is still read.
  for (const id of [ids.none, ids.eps, ids.noprice, ids.badpin, ids.noticker]) assert.deepEqual([rowOf(s, id).btc_short_return_pct, rowOf(s, id).beta_neutral_excess_return_pct], [25, null], id);
  assert.equal(rowOf(s, ids.noprice).benchmark.gap_minutes, 70, 'with no price time, the ticket\'s own time is the window\'s start');
  const e = s.aggregate.beta_neutral_excess;
  assert.deepEqual(e, { rows: 3, distinct_projects: 2, beat_btc_short: 1, lagged_btc_short: 1, level: 1, median_excess_return_pct: 0, mean_excess_return_pct: -8.33, median_btc_short_return_pct: 25, mean_btc_short_return_pct: 23.33 });
  assert.deepEqual([s.aggregate.beta_neutral_excess_passing_liquidity_and_carry_today.rows, s.aggregate.beta_neutral_excess_passing_liquidity_and_carry_today.mean_excess_return_pct], [2, 12.5], 'the crowded short is not among them');
  assert.ok(s.limits.some((l) => /Beta-neutral here means a beta of 1/.test(l) && /No beta is estimated/.test(l)));
});

test('the BTC benchmark is Unknown, never 0, without a reading near the ticket or a BTC mark now', async (t) => {
  const { dir, file, ids } = onDisk(t);
  // The committed venue fixture lists no market named BTC.
  const none = await run(file);
  assert.equal(none.benchmark.mark_px_now, null);
  const a = rowOf(none, ids.alpha);
  assert.deepEqual([a.raw_short_return_pct, a.btc_short_return_pct, a.beta_neutral_excess_return_pct, a.benchmark.basis], [50, null, null, 'unknown: the venue sent no BTC mark']);
  assert.deepEqual(none.aggregate.beta_neutral_excess, { rows: 0, distinct_projects: 0, beat_btc_short: 0, lagged_btc_short: 0, level: 0, median_excess_return_pct: null, mean_excess_return_pct: null, median_btc_short_return_pct: null, mean_btc_short_return_pct: null });
  // A delisted BTC market, or one with no mark, is no mark.
  for (const over of [{ markPx: null }, { markPx: '0.0' }]) assert.equal((await run(file, { fixture: venueWithBtc(dir, over) })).benchmark.mark_px_now, null, JSON.stringify(over));
  // The nearest reading counts only within six hours; a price is never carried across a gap.
  const h = [{ t: Date.parse('2026-10-20T04:00:00Z'), price_usd: 90000 }, { t: Date.parse('2026-10-20T10:50:00Z'), price_usd: 80000 }];
  assert.deepEqual(B.btcAt(h, '2026-10-20T10:55:00.000Z'), { price_usd: 80000, as_of: '2026-10-20T10:50:00.000Z', gap_minutes: 5 });
  assert.equal(B.btcAt(h, '2026-10-20T16:50:00.000Z').gap_minutes, 360, 'exactly six hours is within');
  assert.equal(B.btcAt(h, '2026-10-20T16:51:00.000Z'), null);
  assert.equal(B.btcAt(h, '2026-10-19T21:00:00.000Z'), null, 'seven hours before the first reading');
  for (const bad of [null, undefined, '', 'not a time']) assert.equal(B.btcAt(h, bad), null);
  assert.equal(B.btcAt([], '2026-10-20T10:55:00.000Z'), null);
  const far = B.benchmarkOf({ ticket_price: { as_of: '2026-09-01T00:00:00.000Z' }, saved_at: '2026-09-01T00:10:00.000Z' }, { history: h, now: { mark_px: 60000 } });
  assert.deepEqual([far.short_return_pct, far.price_at_ticket_usd, far.basis], [null, null, 'unknown: the package holds no BTC reading within 6 hours of the ticket\'s price']);
  // A context file whose bytes changed is said and not read: its tickets have no BTC reading.
  const bad = onDisk(t, { mutate: (pkg) => { const f = pkg.files.find((x) => x.path === 'market-data/context/2026-10.jsonl'); f.content = f.content.replace('80000', '10000'); } });
  const s = await run(bad.file, { fixture: venueWithBtc(bad.dir) });
  assert.ok(s.problems.some((p) => p === 'market-data/context/2026-10.jsonl does not match its hash in the package'));
  assert.equal(s.benchmark.readings, 1);
  assert.deepEqual([rowOf(s, bad.ids.alpha).btc_short_return_pct, rowOf(s, bad.ids.alpha).beta_neutral_excess_return_pct], [null, null]);
  assert.equal(rowOf(s, bad.ids.alphaWatch).beta_neutral_excess_return_pct, 0, 'November\'s file is intact');
});

test('a ticker match is not identity: a stale price is not used, and a perp that disagrees shows no return', async (t) => {
  const { file, ids } = onDisk(t);
  const s = await run(file);
  // XGAMMA's stored price is weeks old (an archived project stops being refreshed).
  const g = rowOf(s, ids.gamma);
  assert.deepEqual([g.identity.status, g.identity.basis], ['unchecked', 'ticker only']);
  assert.match(g.identity.reason, /23 days old, too old to compare/);
  assert.match(g.return_basis, /identity not checked: ticker only/);
  assert.equal(g.raw_short_return_pct, -25, 'the return is shown, marked as unchecked');
  // A fresh stored price twice the perp's oracle: another token under the ticker.
  const other = onDisk(t, { mutate: (pkg) => { const f = pkg.files.find((x) => x.path === 'market-data/latest.json'); const doc = JSON.parse(f.content); doc.assets['example-alpha'].price_usd = 4.4; f.content = JSON.stringify(doc); f.sha256 = sha(f.content); } });
  const s2 = await run(other.file);
  const a = rowOf(s2, other.ids.alpha);
  assert.deepEqual([a.identity.status, a.raw_short_return_pct, a.current_mark_px], ['disagrees', null, 2]);
  assert.match(a.return_basis, /it may be another token/);
  assert.equal(s2.aggregate.identity_disagrees, 2);
  // --verify-identity: DefiLlama's price for the verified CoinGecko ID, one request.
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push(`${opts.method} ${url}`);
    const body = url.includes('hyperliquid') ? JSON.parse(fs.readFileSync(HL, 'utf8')) : { coins: { 'coingecko:example-alpha': { price: 2.01, timestamp: NOW / 1000 }, 'coingecko:example-gamma': { price: 3.1, timestamp: NOW / 1000 } } };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const s3 = await B.backtest({ packageFile: file, verifyIdentity: true, fetchImpl, now: NOW });
  assert.equal(calls.length, 2, 'the venue, and one price request');
  assert.equal(calls[0], 'POST https://api.hyperliquid.xyz/info');
  assert.match(calls[1], /^GET https:\/\/coins\.llama\.fi\/prices\/current\/coingecko:/);
  assert.doesNotMatch(calls[1], /example-none|example-noticker/, 'only tokens with a listed perp are asked about');
  assert.deepEqual([rowOf(s3, ids.alpha).identity.status, rowOf(s3, ids.alpha).identity.tolerance_pct], ['agrees', 10]);
  assert.deepEqual([rowOf(s3, ids.gamma).identity.status, rowOf(s3, ids.gamma).raw_short_return_pct], ['disagrees', null], 'DefiLlama prices the token at $3.10, the perp at $2.00');
  assert.equal(rowOf(s3, ids.noprice).identity.status, 'unchecked', 'no price came back for it');
  await assert.rejects(B.backtest({ packageFile: file, fixture: HL, verifyIdentity: true, fetchImpl: noNetwork, now: NOW }), /cannot be combined with --fixture/);
});

test('every file used is checked against its hash in the package, and a file that fails is said and not read', async (t) => {
  const tampered = onDisk(t, { mutate: (pkg, ids) => { const f = pkg.files.find((x) => x.path.endsWith(`${ids.alpha}.json`)); f.content = f.content.replace('"HARD_PASS"', '"WATCH_ONLY"'); } });
  const s = await run(tampered.file);
  assert.equal(rowOf(s, tampered.ids.alpha), undefined, 'a receipt whose bytes changed is not a row');
  assert.ok(s.problems.some((p) => p.includes(tampered.ids.alpha) && /does not match its hash in the package/.test(p)));
  assert.equal(s.counts.receipts_read, 9);
  // A packet whose bytes changed leaves its price Unknown.
  const pk = onDisk(t, { mutate: (pkg) => { const f = pkg.files.find((x) => /fict-gamma\/tickets\/receipts\/.*\.packet\.json$/.test(x.path)); f.content = f.content.replace('1.6', '9.9'); } });
  const s2 = await run(pk.file);
  const g = rowOf(s2, pk.ids.gamma);
  assert.deepEqual([g.price_at_ticket_usd, g.raw_short_return_pct, g.price_at_ticket_problem], [null, null, 'its packet does not match its hash in the package']);
  // Not a package at all.
  const dir = path.dirname(tampered.file);
  fs.writeFileSync(path.join(dir, 'notes.json'), '{"schema_version":"something"}');
  await assert.rejects(run(path.join(dir, 'notes.json')), (e) => e instanceof B.BacktestError && /is not a CryptoResearch complete package/.test(e.message));
  fs.writeFileSync(path.join(dir, 'broken.json'), '{');
  await assert.rejects(run(path.join(dir, 'broken.json')), (e) => e instanceof B.BacktestError);
  // A venue answer that cannot be read stops the run; no table is made from it.
  fs.writeFileSync(path.join(dir, 'hl-bad.json'), '{"not":"an answer"}');
  await assert.rejects(B.backtest({ packageFile: tampered.file, fixture: path.join(dir, 'hl-bad.json'), fetchImpl: noNetwork, now: NOW }), /venue's answer could not be read/);
});

test('read-only: the package is not changed, nothing is written unless --out names a file, and the newest package is found', async (t) => {
  const { dir, file } = onDisk(t);
  // An older copy and unrelated files beside it.
  fs.copyFileSync(file, path.join(dir, 'cryptoresearch-desk-2026-11-19T05-26-00-000Z.json'));
  fs.writeFileSync(path.join(dir, 'OFFSITE-INDEX.json'), '{}');
  assert.equal(B.newestPackage(dir), file);
  assert.equal(B.newestPackage(path.join(dir, 'nope')), null);
  const venue = venueWithBtc(dir);
  const before = fs.readdirSync(dir).map((n) => [n, sha(fs.readFileSync(path.join(dir, n), 'utf8'))]);
  const out = [];
  const summary = await B.main(['--offsite', dir, '--fixture', venue], { env: {}, fetchImpl: noNetwork, stdout: { write: (x) => out.push(x) }, now: NOW });
  assert.deepEqual(fs.readdirSync(dir).map((n) => [n, sha(fs.readFileSync(path.join(dir, n), 'utf8'))]), before, 'nothing in the offsite folder changed');
  assert.equal(summary.package.file, path.basename(file));
  const text = out.join('');
  for (const head of ['Project', 'Agent 1 Grade', 'Prosecutor Verdict & Conviction', 'Ticket Date', 'Price at Ticket', 'Current Mark Price', 'Raw Short Return %', 'BTC Short Return %', 'Beta-Neutral Excess Return %', 'Annualized Funding Cost %', 'Hyperliquid 24h Volume']) assert.ok(text.includes(head), head);
  // The token short, the BTC short over the same window, and the difference.
  assert.match(text, /HARD_PASS · fatal_flaw \/ 15 +\| 2026-10-20 +\| \$4\.0000 +\| \$2\.0000 +\| \+50\.00% +\| \+25\.00% +\| \+25\.00% +\| -10\.95% \(earns\) +\| \$25\.00M/);
  assert.match(text, /desk gate, no Prosecutor ran +\| 2026-10-20 +\| \$0\.5 +\| not listed +\| not listed +\| \+25\.00% +\| not listed/, 'no perp: the BTC short is still shown, the excess is not');
  assert.match(text, /Beta-neutral excess \(the token short less a BTC short, beta 1\): 3 rows; the token short beat the BTC short in 1, lagged it in 1; median excess 0\.00%, mean excess -8\.33%\. The BTC short alone: median \+25\.00%, mean \+23\.33%\./);
  assert.match(text, /BTC now is the perp mark, \$60000\.00\./);
  assert.match(text, /HARD_PASS · desk gate, no Prosecutor ran/);
  assert.match(text, /\+26\.28% \(pays\)/);
  assert.match(text, /not listed/);
  assert.match(text, /They are not a win rate to expect and not a probability\./);
  assert.match(text, /"schema_version": "cr\.prosecutor-short-backtest\.v1"/, 'the JSON summary follows the table');
  // --json prints the whole summary; --out writes only the file it names.
  const json = [];
  const target = path.join(dir, 'out', 'summary.json');
  fs.mkdirSync(path.dirname(target));
  await B.main(['--package', file, '--fixture', HL, '--json', '--out', target], { env: {}, fetchImpl: noNetwork, stdout: { write: (x) => json.push(x) } });
  assert.equal(JSON.parse(json.join('')).rows.length, 8);
  assert.deepEqual(fs.readdirSync(path.dirname(target)), ['summary.json']);
  assert.equal(JSON.parse(fs.readFileSync(target, 'utf8')).rows.length, 8);
  // The workspace's offsite folder is read from its settings file only.
  const ws = path.join(dir, 'ws');
  fs.mkdirSync(path.join(ws, 'config'), { recursive: true });
  assert.equal(B.offsiteFolderOf(ws), path.resolve(ws, 'backups', 'offsite'));
  fs.writeFileSync(path.join(ws, 'config', 'settings.json'), JSON.stringify({ offsite: { folder: dir } }));
  assert.equal(B.offsiteFolderOf(ws), path.resolve(dir));
  assert.deepEqual(fs.readdirSync(ws), ['config'], 'the workspace was not opened');
  await assert.rejects(B.main(['--offsite', path.join(dir, 'empty')], { env: {}, fetchImpl: noNetwork, stdout: { write: () => {} } }), /No offsite package/);
  for (const bad of [['--nope'], ['--package'], ['stray']]) await assert.rejects(B.main(bad, { env: {}, fetchImpl: noNetwork, stdout: { write: () => {} } }), (e) => e instanceof B.BacktestError, bad.join(' '));
});

test('the standalone command runs offline from a fixture, and the script holds no key and writes to no desk', (t) => {
  const { file } = onDisk(t);
  const r = spawnSync(process.execPath, [SCRIPT, '--package', file, '--fixture', HL, '--json'], { encoding: 'utf8', timeout: 60000, env: { ...process.env, HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9' } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).rows.length, 8);
  const missing = spawnSync(process.execPath, [SCRIPT, '--package', path.join(path.dirname(file), 'none.json')], { encoding: 'utf8', timeout: 60000 });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Backtest stopped: .*does not exist/);
  const src = fs.readFileSync(SCRIPT, 'utf8');
  assert.doesNotMatch(src, /child_process|api[_-]?key|alchemy\.com|onrender|CR_BACKUP_KEY|openWorkspace|runOp|appendFileSync|unlinkSync|renameSync/i, 'it contacts no desk, reads no key and changes no record');
  assert.equal((src.match(/writeFileSync/g) || []).length, 1, 'its one write is the --out file');
  const required = [...src.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]);
  for (const r0 of required) assert.ok(['fs', 'path', 'crypto'].includes(r0) || r0.startsWith('../core/'), `requires ${r0}`);
});
