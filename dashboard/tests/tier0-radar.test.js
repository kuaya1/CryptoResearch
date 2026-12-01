'use strict';
// The Tier-0 radar (dashboard/scripts/tier0-radar.js, core/perp-physics.js,
// core/public-feeds.js; 2026-12-01): a screen over free public feeds that
// spends no Alchemy compute unit and calls no model. A missing or null field
// is Unknown and never 0; a perp must pass the liquidity floor and the funding
// cap before any trigger counts; a coin is tied to a DefiLlama entity only by
// an explicit binding that is checked on every scan; and a dry run writes
// nothing. Offline: every feed is a FICTIONAL fixture, and a test that could
// reach a network fails.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { tempWorkspace, hashTree } = require('./helpers');
const P = require('../core/perp-physics');
const G = require('../core/short-gate');
const F = require('../core/public-feeds');
const R = require('../scripts/tier0-radar');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'tier0-radar.js');
const FIXTURE = path.join(__dirname, 'fixtures', 'tier0', 'radar-scan.fixture.json');
const fixture = () => JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
const NOW = Date.parse('2026-11-20T12:00:00Z');
const noNetwork = async () => { throw new Error('FICTIONAL: a test reached for the network'); };

// A scan over the fixture, with every feed answered from it.
async function scanFixture(mutate = null, opts = {}) {
  const fx = fixture();
  if (mutate) mutate(fx);
  const bindings = R.parseBindings(fx.bindings).bindings;
  return R.scan({ feeds: R.fixtureFeeds(fx), bindings, state: fx.state, now: NOW, source: 'fixture', sleep: async () => {}, ...opts });
}
const tmpDir = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-test-radar-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

// ---------------------------------------------------------------------------
// Perp physics: Unknown is never 0

test('a missing, null or unreadable venue field is Unknown (null), never 0', () => {
  const parsed = P.parseMetaAndAssetCtxs(fixture().hyperliquid);
  assert.equal(parsed.ok, true);
  const by = Object.fromEntries(parsed.assets.map((a) => [a.coin, a]));
  // A delisted market answers nulls.
  const eps = by.XEPS;
  assert.equal(eps.listed, false);
  assert.deepEqual([eps.impact_bid_px, eps.impact_ask_px, eps.mid_px, eps.premium], [null, null, null, null]);
  assert.deepEqual(eps.unknown, ['mid_px', 'premium', 'impact_bid_px', 'impact_ask_px']);
  assert.equal(eps.day_ntl_vlm_usd, 0, 'a reported zero stays zero');
  assert.equal(P.impactSpreadPct(eps), null);
  // Missing funding and missing volume.
  assert.equal(by.XZETA.funding_hourly, null);
  assert.equal(P.shortCarryAprPct(by.XZETA), null, 'no rate, no carry: not 0% APR');
  assert.equal(by.XETA.day_ntl_vlm_usd, null);
  assert.equal(by.XNU.day_ntl_vlm_usd, null, 'text that is not a number is not a number');
  for (const v of [null, undefined, '', '  ', 'n/a', 'NaN', 'Infinity', '1,000', '0x10', {}, [], true]) assert.equal(P.num(v), null, JSON.stringify(v));
  assert.deepEqual([P.num('0'), P.num('0.0'), P.num('-0.0000125'), P.num('1e-5'), P.num(2.5)], [0, 0, -0.0000125, 0.00001, 2.5]);
  // A price of zero is not a price.
  assert.equal(P.assetOf({ name: 'X' }, { markPx: '0.0', oraclePx: '-1' }).mark_px, null);
  assert.equal(P.assetOf({ name: 'X' }, { markPx: '0.0', oraclePx: '-1' }).oracle_px, null);
  // Open interest in dollars needs both the size and the mark.
  assert.equal(P.assetOf({ name: 'X' }, { openInterest: '10', markPx: null }).open_interest_usd, null);
  assert.equal(P.assetOf({ name: 'X' }, { openInterest: '10', markPx: '2.5' }).open_interest_usd, 25);
  // An answer that cannot be paired by position is read as nothing.
  for (const bad of [null, {}, [], [{ universe: [{ name: 'A' }] }], [{ universe: [{ name: 'A' }, { name: 'B' }] }, [{}]], [{}, []]]) assert.equal(P.parseMetaAndAssetCtxs(bad).ok, false, JSON.stringify(bad));
  const dup = P.parseMetaAndAssetCtxs([{ universe: [{ name: 'A' }, { name: 'A' }, {}] }, [{}, {}, {}]]);
  assert.deepEqual([dup.assets.length, dup.problems.length], [1, 2]);
});

test('the liquidity floor: $5M a day and a 1% impact round trip, and an unknown never passes', () => {
  const a = (o) => ({ coin: 'X', listed: true, day_ntl_vlm_usd: 25e6, impact_bid_px: 1.999, impact_ask_px: 2.001, ...o });
  assert.equal(P.liquidityCheck(a({})).status, 'pass');
  assert.equal(P.liquidityCheck(a({ day_ntl_vlm_usd: 5000000 })).status, 'pass', 'exactly the floor passes');
  assert.equal(P.liquidityCheck(a({ day_ntl_vlm_usd: 4999999.99 })).status, 'fail');
  // (2.01 - 1.99) / 2.00 = 1.0% exactly; a hair wider fails.
  assert.equal(P.liquidityCheck(a({ impact_bid_px: 1.99, impact_ask_px: 2.01 })).status, 'pass');
  assert.equal(P.liquidityCheck(a({ impact_bid_px: 1.9899, impact_ask_px: 2.01 })).status, 'fail');
  assert.equal(P.liquidityCheck(a({ day_ntl_vlm_usd: null })).status, 'unknown');
  assert.equal(P.liquidityCheck(a({ impact_bid_px: null })).status, 'unknown');
  assert.equal(P.liquidityCheck(a({ impact_bid_px: 2.01, impact_ask_px: 1.99 })).status, 'unknown', 'crossed impact prices are not a spread');
  assert.equal(P.liquidityCheck(a({ day_ntl_vlm_usd: 1, impact_bid_px: null })).status, 'fail', 'a known failure is not softened by an unknown');
  assert.equal(P.liquidityCheck(a({ listed: false })).status, 'fail');
  assert.equal(P.liquidityCheck(null).status, 'unknown');
  assert.deepEqual(P.THRESHOLDS, { min_day_ntl_vlm_usd: 5000000, max_impact_spread_pct: 1, min_short_carry_apr_pct: -15 });
});

test('the funding cap: hourly funding annualized as a short\'s carry, strictly better than -15% APR', () => {
  // The venue's baseline, 0.0000125 an hour, is 10.95% APR received by shorts.
  assert.equal(P.round(P.shortCarryAprPct({ funding_hourly: 0.0000125 }), 2), 10.95);
  assert.equal(P.round(P.shortCarryAprPct({ funding_hourly: -0.00003 }), 2), -26.28);
  assert.equal(P.carryCheck({ funding_hourly: 0.0000125 }).status, 'pass');
  assert.equal(P.carryCheck({ funding_hourly: 0 }).status, 'pass', 'a reported zero rate is a reading');
  assert.equal(P.carryCheck({ funding_hourly: -0.000017 }).status, 'pass', '-14.89% APR');
  assert.equal(P.carryCheck({ funding_hourly: -0.0000172 }).status, 'fail', '-15.07% APR');
  const crowded = P.carryCheck({ funding_hourly: -0.00003 });
  assert.deepEqual([crowded.status, crowded.short_carry_apr_pct], ['fail', -26.28]);
  assert.match(crowded.reasons[0], /-26\.28% APR, not better than -15% APR: a crowded short/);
  const unknown = P.carryCheck({ funding_hourly: null });
  assert.deepEqual([unknown.status, unknown.short_carry_apr_pct], ['unknown', null]);
  assert.equal(P.carryCheck(null).status, 'unknown');
});

test('a ticker is matched to one listing by its exact name; a 1000x contract is a lead, never the match', () => {
  const assets = [{ coin: 'kPEPE' }, { coin: 'UNI' }, { coin: 'XDUP' }, { coin: 'xdup' }];
  assert.equal(P.findCoin(assets, 'uni').asset.coin, 'UNI');
  const pepe = P.findCoin(assets, 'PEPE');
  assert.deepEqual([pepe.asset, pepe.lead], [null, 'kPEPE (a 1000x contract, not matched)']);
  assert.equal(P.findCoin(assets, 'XDUP').asset, null, 'two listings under one name match nothing');
  for (const none of [null, '', '  ', 42]) assert.equal(P.findCoin(assets, none).asset, null);
});

// ---------------------------------------------------------------------------
// The scan

test('the fixture scan: floors first, then triggers, with every request counted and none spent on Alchemy or a model', async () => {
  const out = await scanFixture();
  const s = out.scan;
  assert.deepEqual([s.schema_version, s.source, s.markets, s.listed, s.passed_floors, s.triggers, s.passed_floors_without_trigger], ['cr.radar-scan.v1', 'fixture', 14, 13, 7, 3, 4]);
  assert.deepEqual(s.rejected, { delisted: 1, liquidity_fail: 2, liquidity_unknown: 2, carry_fail: 1, carry_unknown: 1 });
  // One venue call; one DefiLlama price call and two series per bound coin
  // whose identity held (XKAPPA's did not, so its series were never asked for).
  assert.deepEqual(s.requests, { hyperliquid: 1, defillama: 9, alchemy_compute_units: 0, model_calls: 0 });
  assert.deepEqual(out.records.map((r) => r.coin), ['XTHETA', 'XALPHA', 'XBETA']);
  for (const r of out.records) {
    assert.equal(r.schema_version, 'cr.radar-trigger.v1');
    assert.deepEqual([r.floors.perp_liquidity.status, r.floors.funding_carry.status], ['pass', 'pass'], `${r.coin} passed both floors`);
    assert.ok(r.triggers.length >= 1);
    assert.ok(r.reading.day_ntl_vlm_usd >= 5000000 && r.reading.impact_spread_pct <= 1 && r.reading.short_carry_apr_pct > -15);
    assert.match(r.meaning, /sizes nothing and places no order/);
  }
  const theta = out.records[0];
  assert.deepEqual(theta.triggers.map((x) => (x.metric ? `${x.id}:${x.metric}` : `${x.id}:${x.kind}`)), ['oi_premium_dislocation:oi_flush', 'low_30d_break:mark_under_30d_low', 'fee_drop:fees', 'fee_drop:revenue']);
  const flush = theta.triggers[0];
  assert.deepEqual([flush.oi_drop_pct, flush.oi_then, flush.oi_now, flush.day_change_pct], [30, 1000000, 700000, -10]);
  assert.deepEqual([theta.triggers[1].mark_px, theta.triggers[1].low_30d], [1.8, 2]);
  assert.deepEqual([theta.binding.status, theta.binding.defillama_slug, theta.binding.diff_pct], ['price_agrees', 'example-theta', 0.06]);
  const alpha = out.records[1];
  // early 1000 a day, late 380: avg30 = (23000 + 2660) / 30 = 855.33; 1 - 380 / 855.33 = 55.57%
  assert.deepEqual([alpha.triggers.length, alpha.triggers[0].id, alpha.triggers[0].metric, alpha.triggers[0].drop_pct, alpha.triggers[0].total_7d_usd, alpha.triggers[0].total_30d_usd], [1, 'fee_drop', 'fees', 55.57, 2660, 25660]);
  assert.ok(alpha.not_confirmed.includes('fee_drop:revenue'), 'a 20% revenue drop is under 40%');
  assert.deepEqual([out.records[2].triggers[0].kind, out.records[2].triggers[0].premium_pct, out.records[2].binding], ['premium_rich', 0.8, null]);
});

test('funding-cap rejections: a crowded short is never emitted, whatever its triggers', async () => {
  const out = await scanFixture();
  assert.deepEqual(out.scan.crowded_shorts, [{ coin: 'XGAMMA', short_carry_apr_pct: -26.28, day_ntl_vlm_usd: 25000000 }]);
  assert.equal(out.records.some((r) => r.coin === 'XGAMMA'), false);
  // Give the crowded short every trigger there is: a 100% fee drop, a rich
  // premium. It is still rejected, and DefiLlama is not even asked about it.
  const loaded = await scanFixture((fx) => {
    fx.bindings.bindings.push({ coin: 'XGAMMA', defillama_slug: 'example-alpha', scope: 'parent', gecko_id: 'example-alpha' });
    const i = fx.hyperliquid[0].universe.findIndex((u) => u.name === 'XGAMMA');
    fx.hyperliquid[1][i].premium = '0.05';
  });
  assert.equal(loaded.records.some((r) => r.coin === 'XGAMMA'), false);
  assert.equal(loaded.scan.requests.defillama, 9, 'no request was spent on a coin that failed a floor');
  // The same market one tick inside the cap is emitted for its premium.
  const inside = await scanFixture((fx) => {
    const i = fx.hyperliquid[0].universe.findIndex((u) => u.name === 'XGAMMA');
    Object.assign(fx.hyperliquid[1][i], { funding: '-0.000017', premium: '0.05' });
  });
  assert.deepEqual(inside.records.filter((r) => r.coin === 'XGAMMA').map((r) => [r.reading.short_carry_apr_pct, r.triggers[0].kind]), [[-14.89, 'premium_rich']]);
  // Unknown funding and unknown volume are rejections too, never passes.
  for (const coin of ['XZETA', 'XETA', 'XNU', 'XEPS', 'XDELTA', 'XLAMBDA']) assert.equal(out.records.some((r) => r.coin === coin), false, coin);
});

test('trigger ranking: most confirmed triggers, then the largest fee drop, the kindest carry, the deepest market, the name', async () => {
  const out = await scanFixture();
  assert.deepEqual(out.records.map((r) => [r.rank, r.coin, r.triggers.length]), [[1, 'XTHETA', 4], [2, 'XALPHA', 1], [3, 'XBETA', 1]]);
  const rec = (coin, triggers, carry = 10.95, vol = 25e6) => ({ coin, triggers, reading: { short_carry_apr_pct: carry, day_ntl_vlm_usd: vol } });
  const fee = (drop) => ({ id: 'fee_drop', metric: 'fees', drop_pct: drop });
  const prem = { id: 'oi_premium_dislocation', kind: 'premium_rich' };
  const order = (rs) => R.rank(rs).map((r) => r.coin);
  assert.deepEqual(order([rec('B', [prem]), rec('A', [fee(50), prem])]), ['A', 'B'], 'two triggers before one');
  assert.deepEqual(order([rec('B', [fee(45)]), rec('A', [fee(80)]), rec('C', [prem])]), ['A', 'B', 'C'], 'the larger fee drop first; no fee drop last');
  assert.deepEqual(order([rec('B', [prem], -5), rec('A', [prem], 10.95)]), ['A', 'B'], 'the kinder carry first');
  assert.deepEqual(order([rec('B', [prem], 10.95, 6e6), rec('A', [prem], 10.95, 9e8)]), ['A', 'B'], 'the deeper market first');
  assert.deepEqual(order([rec('ZED', [prem]), rec('ABE', [prem])]), ['ABE', 'ZED'], 'then the name');
  assert.deepEqual(R.rank([rec('B', [prem]), rec('A', [prem, fee(41)])]).map((r) => r.rank), [1, 2]);
  assert.deepEqual(R.rank([]), []);
});

test('a binding is explicit and checked on every scan: another entity, another token or a broken series reads Unknown', async () => {
  const out = await scanFixture();
  // None of the three has a confirmed trigger, so none is written as a record;
  // the scan's summary says what each read.
  const quiet = Object.fromEntries(out.scan.passed_floors_no_trigger.map((q) => [q.coin, q]));
  for (const coin of ['XIOTA', 'XKAPPA', 'XMU', 'XBTC']) {
    assert.ok(quiet[coin], coin);
    assert.deepEqual([quiet[coin].fee_drop_pct, quiet[coin].revenue_drop_pct], [null, null], `${coin}: unknown, not 0`);
  }
  const fx = fixture();
  const b = (coin) => R.parseBindings(fx.bindings).bindings.find((x) => x.coin === coin);
  const dates = G.windowDates(NOW);
  // DefiLlama answered for a different entity.
  const iota = R.metricTrigger({ key: 'fees', type: 'dailyFees' }, b('XIOTA'), fx.llama.series['example-iota'].dailyFees, dates, R.RULES);
  assert.deepEqual([iota.status, iota.reason], ['unknown', 'DefiLlama answered for "other-entity", not the bound "example-iota".']);
  // DefiLlama links the entity to another token than the binding names.
  const linked = R.metricTrigger({ key: 'fees', type: 'dailyFees' }, { ...b('XALPHA'), gecko_id: 'some-other-token' }, fx.llama.series['example-alpha'].dailyFees, dates, R.RULES);
  assert.match(linked.reason, /links "example-alpha" to CoinGecko ID "example-alpha", not the bound "some-other-token"/);
  // Eric's own desk binding is his verification: only the slug is required of it.
  assert.equal(R.metricTrigger({ key: 'fees', type: 'dailyFees' }, { ...b('XALPHA'), gecko_id: 'some-other-token', source: 'desk' }, fx.llama.series['example-alpha'].dailyFees, dates, R.RULES).status, 'confirmed');
  // The price disagrees: the perp is $2.00, DefiLlama's token is $4.00.
  const assets = P.parseMetaAndAssetCtxs(fx.hyperliquid).assets;
  const kappa = R.feeTriggersOf(b('XKAPPA'), assets.find((a) => a.coin === 'XKAPPA'), { prices: fx.llama.prices.coins, pricesError: null }, NOW, R.RULES);
  assert.deepEqual([kappa.identity.status, kappa.identity.diff_pct, kappa.triggers.map((x) => x.status)], ['unverified', 50, ['unknown', 'unknown']]);
  assert.match(kappa.identity.reason, /may name another token/);
  // Two days missing from the series: Unknown, and the missing days are not zeros.
  const mu = R.metricTrigger({ key: 'fees', type: 'dailyFees' }, b('XMU'), fx.llama.series['example-mu'].dailyFees, dates, R.RULES);
  assert.deepEqual([mu.status, mu.reason], ['unknown', 'Only 28 of the 30 completed days were reported, so no trend is read.']);
  // No binding: nothing is matched by ticker.
  const none = R.feeTriggersOf(null, assets.find((a) => a.coin === 'XBETA'), { prices: {}, pricesError: null }, NOW, R.RULES);
  assert.match(none.triggers[0].reason, /nothing is matched by ticker/);
  // A feed failure is an Unknown with its reason, never a guess.
  const down = await scanFixture((f) => { f.llama.prices = { error: { code: 'NETWORK', message: 'FICTIONAL outage' } }; });
  assert.deepEqual(down.records.map((r) => r.coin), ['XTHETA', 'XBETA'], 'XALPHA\'s only trigger was its fees');
  assert.deepEqual(down.records[0].triggers.map((x) => x.id), ['oi_premium_dislocation', 'low_30d_break']);
  assert.equal(down.scan.requests.defillama, 1, 'no series is asked for without a price to check the binding against');
  const limited = await scanFixture((f) => { f.llama.series['example-alpha'].dailyFees = { error: { code: 'RATE_LIMITED', http_status: 429 } }; });
  assert.ok(limited.records.find((r) => r.coin === 'XBETA'));
  assert.equal(limited.records.some((r) => r.coin === 'XALPHA'), false);
  assert.ok(limited.scan.requests.defillama < 9, 'a 429 stops the asking');
});

test('the shipped bindings parse, and a bad row is left out and said', () => {
  const doc = JSON.parse(fs.readFileSync(R.DEFAULT_BINDINGS, 'utf8'));
  const { bindings, problems } = R.parseBindings(doc);
  assert.deepEqual(problems, []);
  assert.equal(bindings.length, doc.bindings.length);
  assert.equal(new Set(bindings.map((b) => b.coin)).size, bindings.length, 'one binding per coin');
  for (const b of bindings) assert.ok(['product', 'parent', 'chain'].includes(b.scope) && F.ID_RE.test(b.defillama_slug) && F.ID_RE.test(b.gecko_id) && b.source === 'file', b.coin);
  const bad = R.parseBindings({ schema_version: 'cr.radar-bindings.v1', bindings: [{ coin: 'OK', defillama_slug: 'ok', scope: 'parent', gecko_id: 'ok' }, { coin: 'OK', defillama_slug: 'ok2', scope: 'parent', gecko_id: 'ok2' }, { coin: 'NOSLUG', scope: 'parent', gecko_id: 'x' }, { coin: 'BAD/..', defillama_slug: 'x', scope: 'parent', gecko_id: 'x' }, { coin: 'SCOPE', defillama_slug: 'x', scope: 'ticker', gecko_id: 'x' }, { coin: 'URL', defillama_slug: 'https://evil.example/x', scope: 'parent', gecko_id: 'x' }] });
  assert.deepEqual([bad.bindings.map((b) => b.coin), bad.problems.length], [['OK'], 5]);
  assert.equal(R.parseBindings({ nope: true }).bindings.length, 0);
  // The desk's own binding for a coin wins over the shipped list's.
  assert.deepEqual(R.mergeBindings([{ coin: 'A', defillama_slug: 'file', source: 'file' }], [{ coin: 'a', defillama_slug: 'desk', source: 'desk' }]).map((b) => b.defillama_slug), ['desk']);
});

test('the desk\'s verified DefiLlama bindings are read from its files without opening or changing the workspace', (t) => {
  const w = tempWorkspace('radar-bind');
  t.after(w.cleanup);
  const projects = require('../core/projects');
  projects.addProject(w.ws, { name: 'Example Lend (FICTIONAL)', symbol: 'XLND', official_website: 'https://xlnd.example/', coingecko_id: 'xlnd-fictional', evidence: [{ url: 'https://xlnd.example/docs', note: 'fictional test evidence' }], sector: 'defi', defillama: { slug: 'example-lend', scope: 'product', source_url: 'https://defillama.com/protocol/example-lend' } });
  projects.addProject(w.ws, { name: 'Unbound (FICTIONAL)', symbol: 'XUNB', official_website: 'https://xunb.example/', coingecko_id: 'xunb-fictional', evidence: [{ url: 'https://xunb.example/docs', note: 'fictional test evidence' }] });
  const before = hashTree(w.root);
  assert.deepEqual(R.deskBindings(w.root), [{ coin: 'XLND', defillama_slug: 'example-lend', scope: 'product', gecko_id: 'xlnd-fictional', source: 'desk' }]);
  assert.deepEqual(hashTree(w.root), before, 'nothing written');
  assert.deepEqual(R.deskBindings(path.join(w.root, 'no-such-folder')), []);
});

// ---------------------------------------------------------------------------
// The radar's own history, and the two triggers one call cannot answer

test('without history the open-interest and 30-day-low triggers are Unknown, and the history keeps an unknown as null', async () => {
  const cold = await scanFixture((fx) => { delete fx.state; }, { state: null });
  assert.deepEqual(cold.records.map((r) => [r.coin, r.triggers.length]), [['XTHETA', 2], ['XALPHA', 1], ['XBETA', 1]], 'XTHETA is left with its two fee triggers, still the most');
  const theta = cold.records.find((r) => r.coin === 'XTHETA');
  assert.deepEqual(theta.triggers.map((x) => x.id), ['fee_drop', 'fee_drop']);
  const reasons = Object.fromEntries(theta.unknown.map((u) => [u.kind || u.id, u.reason]));
  assert.match(reasons.oi_flush, /No reading of open interest from 18 to 36 hours earlier is on file/);
  assert.match(reasons.mark_under_30d_low, /does not cover the 30 days yet \(0 days on file\)/);
  // The state a scan leaves: one reading per listed coin, unknowns as null.
  const st = cold.state;
  assert.equal(st.schema_version, 'cr.radar-state.v1');
  assert.equal('XEPS' in st.coins, false, 'a delisted market is not tracked');
  assert.deepEqual(st.coins.XZETA.recent[0], { at: '2026-11-20T12:00:00.000Z', mark_px: 2, open_interest: 1000000 });
  const blind = R.nextState(null, [{ coin: 'X', listed: true, mark_px: null, open_interest: null }], NOW);
  assert.deepEqual([blind.coins.X.recent[0].mark_px, blind.coins.X.recent[0].open_interest, blind.coins.X.days], [null, null, {}], 'no price, no day low: never 0');
  // Readings accumulate: the day's low and high, and only 48 hours of detail.
  let s = null;
  for (const [h, px] of [[0, 2.0], [1, 1.9], [2, 2.2], [60, 2.1]]) s = R.nextState(s, [{ coin: 'X', listed: true, mark_px: px, open_interest: 5 }], NOW + h * 3600000);
  assert.deepEqual(s.coins.X.days['2026-11-20'], { low: 1.9, high: 2.2, n: 3 });
  assert.equal(s.coins.X.recent.length, 1, 'readings older than 48 hours are dropped');
  // Noon plus 60 hours is midnight on the 23rd.
  assert.deepEqual(Object.keys(s.coins.X.days).sort(), ['2026-11-20', '2026-11-23']);
});

test('the open-interest flush and the 30-day low read exactly what their rule says', () => {
  const a = { coin: 'X', mark_px: 1.8, prev_day_px: 2.0, open_interest: 700000 };
  const at = (h) => new Date(NOW - h * 3600000).toISOString();
  const hist = (rows) => ({ recent: rows.map(([h, oi]) => ({ at: at(h), mark_px: 2, open_interest: oi })) });
  assert.equal(R.oiFlushTrigger(a, hist([[24, 1000000]]), NOW, R.RULES).status, 'confirmed', '30% down with the price down 10%');
  assert.equal(R.oiFlushTrigger(a, hist([[24, 800000]]), NOW, R.RULES).status, 'not_confirmed', '12.5% down');
  assert.equal(R.oiFlushTrigger({ ...a, prev_day_px: 1.7 }, hist([[24, 1000000]]), NOW, R.RULES).status, 'not_confirmed', 'open interest fell but the price rose: not a long flush');
  assert.equal(R.oiFlushTrigger(a, hist([[2, 1000000], [50, 1000000]]), NOW, R.RULES).status, 'unknown', 'nothing from about a day earlier');
  assert.equal(R.oiFlushTrigger(a, hist([[24, null]]), NOW, R.RULES).status, 'unknown', 'an unknown earlier reading is not a zero');
  assert.equal(R.oiFlushTrigger({ ...a, open_interest: null }, hist([[24, 1000000]]), NOW, R.RULES).status, 'unknown');
  assert.equal(R.oiFlushTrigger({ ...a, prev_day_px: null }, hist([[24, 1000000]]), NOW, R.RULES).status, 'unknown');
  // The reading nearest 24 hours earlier is the one compared.
  assert.equal(R.oiFlushTrigger(a, hist([[19, 720000], [25, 1000000], [35, 600000]]), NOW, R.RULES).oi_then, 1000000);
  // The 30-day low from daily candles: 30 completed days are needed.
  const day0 = Math.floor(NOW / 86400000) * 86400000;
  const candles = (n, low = '2.0') => Array.from({ length: n }, (_, i) => ({ t: day0 - (i + 1) * 86400000, l: low, h: '2.4' }));
  assert.equal(R.lowTrigger({ mark_px: 1.8 }, null, candles(30), NOW, R.RULES).status, 'confirmed');
  assert.equal(R.lowTrigger({ mark_px: 2.0 }, null, candles(30), NOW, R.RULES).status, 'not_confirmed', 'at the low is not under it');
  const short = R.lowTrigger({ mark_px: 1.8 }, null, candles(12), NOW, R.RULES);
  assert.deepEqual([short.status, short.reason], ['unknown', 'Only 12 of the 30 completed daily candles came back.']);
  // Today's unfinished candle is not a completed day, and an unreadable low is not a low.
  assert.equal(R.lowTrigger({ mark_px: 1.8 }, null, [...candles(29), { t: day0, l: '1.0', h: '2' }], NOW, R.RULES).status, 'unknown');
  assert.equal(R.lowTrigger({ mark_px: 1.8 }, null, [...candles(29), { t: day0 - 30 * 86400000, l: null, h: '2' }], NOW, R.RULES).status, 'unknown');
  assert.equal(R.lowTrigger({ mark_px: null }, null, candles(30), NOW, R.RULES).status, 'unknown');
  assert.equal(R.premiumTrigger({ premium: null }, R.RULES).status, 'unknown');
  assert.equal(R.premiumTrigger({ premium: 0.005 }, R.RULES).status, 'confirmed', 'exactly 0.5% rich');
  assert.equal(R.premiumTrigger({ premium: 0.00499 }, R.RULES).status, 'not_confirmed');
  assert.equal(R.premiumTrigger({ premium: -0.02 }, R.RULES).status, 'not_confirmed', 'a discount is not the trigger');
});

test('--candles asks the venue for the 30-day low, one request per floor-passing coin', async () => {
  const day0 = Math.floor(NOW / 86400000) * 86400000;
  const rows = (low) => Array.from({ length: 31 }, (_, i) => ({ t: day0 - i * 86400000, l: String(low), h: '9' }));
  const out = await scanFixture((fx) => { fx.candles = { XBETA: rows(2.5), XALPHA: rows(1.0) }; delete fx.state; }, { state: null, withCandles: true });
  assert.equal(out.scan.requests.hyperliquid, 1 + 7, 'the one call and seven candle calls');
  const beta = out.records.find((r) => r.coin === 'XBETA');
  assert.deepEqual(beta.triggers.map((x) => x.id), ['oi_premium_dislocation', 'low_30d_break']);
  assert.equal(beta.triggers[1].basis, 'venue daily candles');
  // A coin whose candles did not come back is Unknown, with why.
  const theta = out.records.find((r) => r.coin === 'XTHETA');
  assert.match(theta.unknown.find((u) => u.id === 'low_30d_break').reason, /candles could not be read/);
});

// ---------------------------------------------------------------------------
// Dry run, fixture and what is written

test('--dry-run writes nothing; without it the radar appends its records and keeps its history', async (t) => {
  const dir = tmpDir(t);
  const home = tmpDir(t);
  const out = [];
  const stdout = { write: (x) => out.push(x) };
  const dry = await R.main(['--fixture', FIXTURE, '--dry-run', '--out', dir], { fetchImpl: noNetwork, stdout, home });
  assert.deepEqual(fs.readdirSync(dir), [], 'a dry run leaves its output folder empty');
  assert.deepEqual(fs.readdirSync(home), [], 'and nothing in the home folder');
  assert.deepEqual([dry.wrote, dry.scan.dry_run, dry.records.length], [null, true, 3]);
  assert.match(out.join(''), /dry run: nothing written/);
  assert.match(out.join(''), /Alchemy compute units 0, model calls 0/);
  const live = await R.main(['--fixture', FIXTURE, '--out', dir], { fetchImpl: noNetwork, stdout: { write: () => {} }, home });
  assert.deepEqual(fs.readdirSync(dir).sort(), ['last-scan.json', 'perp-latest.json', 'state.json', 'triggers.jsonl']);
  const lines = fs.readFileSync(path.join(dir, 'triggers.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((r) => [r.schema_version, r.rank, r.coin]), [['cr.radar-trigger.v1', 1, 'XTHETA'], ['cr.radar-trigger.v1', 2, 'XALPHA'], ['cr.radar-trigger.v1', 3, 'XBETA']]);
  assert.equal(live.wrote.records, 3);
  const snap = JSON.parse(fs.readFileSync(path.join(dir, 'perp-latest.json'), 'utf8'));
  assert.deepEqual([snap.schema_version, snap.venue, snap.fetched_at, snap.assets.length], ['cr.perp-snapshot.v1', 'hyperliquid', '2026-11-20T12:00:00.000Z', 14]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')).schema_version, 'cr.radar-state.v1');
  // A second run appends; it never rewrites what it recorded.
  await R.main(['--fixture', FIXTURE, '--out', dir], { fetchImpl: noNetwork, stdout: { write: () => {} }, home });
  assert.equal(fs.readFileSync(path.join(dir, 'triggers.jsonl'), 'utf8').trim().split('\n').length, 6);
  assert.deepEqual(fs.readdirSync(home), [], 'the default folder is used only when --out is not given');
  for (const bad of [['--store'], ['--fixture'], ['--nope'], ['stray']]) await assert.rejects(R.main(bad, { fetchImpl: noNetwork, stdout: { write: () => {} }, home }), (e) => e instanceof R.RadarError, bad.join(' '));
});

test('--fixture runs the whole script with no network: the standalone command, as a process', () => {
  const r = spawnSync(process.execPath, [SCRIPT, '--fixture', FIXTURE, '--dry-run', '--json'], { encoding: 'utf8', timeout: 60000, env: { ...process.env, HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9' } });
  assert.equal(r.status, 0, r.stderr);
  const doc = JSON.parse(r.stdout);
  assert.deepEqual([doc.scan.source, doc.scan.dry_run, doc.records.length, doc.scan.requests.alchemy_compute_units, doc.scan.requests.model_calls], ['fixture', true, 3, 0, 0]);
  const src = fs.readFileSync(SCRIPT, 'utf8');
  assert.doesNotMatch(src, /child_process|process\.env|api[_-]?key|alchemy\.com/i, 'the worker starts no process and reads no key');
  // Zero dependencies: node built-ins and this repository's own files only.
  const required = [...src.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]);
  assert.ok(required.length > 0);
  for (const r0 of required) assert.ok(['fs', 'os', 'path', 'crypto'].includes(r0) || r0.startsWith('../core/'), `requires ${r0}`);
});

test('--store keeps the perp snapshot and the triggers in a desk for the ticket gate, under its lock', async (t) => {
  const w = tempWorkspace('radar-store');
  t.after(w.cleanup);
  const dir = tmpDir(t);
  const RS = require('../core/radar-store');
  assert.equal(RS.readSnapshot(w.ws), null);
  assert.deepEqual(RS.readTriggers(w.ws), []);
  await R.main(['--fixture', FIXTURE, '--out', dir, '--workspace', w.root, '--store'], { fetchImpl: noNetwork, stdout: { write: () => {} }, home: dir });
  const snap = RS.readSnapshot(w.ws);
  assert.deepEqual([snap.schema_version, snap.assets.length], ['cr.perp-snapshot.v1', 14]);
  assert.deepEqual(RS.readTriggers(w.ws).map((r) => r.coin), ['XTHETA', 'XALPHA', 'XBETA']);
  assert.ok(fs.existsSync(w.ws.abs(G.PERP_SNAPSHOT_REL)) && fs.existsSync(w.ws.abs(G.TRIGGERS_REL)));
  // A dry run with --store stores nothing.
  const w2 = tempWorkspace('radar-store-dry');
  t.after(w2.cleanup);
  const before = hashTree(w2.root);
  await R.main(['--fixture', FIXTURE, '--dry-run', '--workspace', w2.root, '--store'], { fetchImpl: noNetwork, stdout: { write: () => {} }, home: dir });
  assert.deepEqual(hashTree(w2.root), before);
  assert.throws(() => RS.store(w.ws, { snapshot: { schema_version: 'something-else' } }), /Not a cr\.perp-snapshot\.v1 snapshot/);
});

// ---------------------------------------------------------------------------
// The feeds

test('the public feeds are three fixed keyless origins: nothing else is asked, and nothing identifying is sent', async () => {
  assert.deepEqual(F.ORIGINS, { hyperliquid: 'https://api.hyperliquid.xyz', llama: 'https://api.llama.fi', llama_coins: 'https://coins.llama.fi' });
  const calls = [];
  const ok = (body) => async (url, opts) => { calls.push({ url, opts }); return { ok: true, status: 200, text: async () => JSON.stringify(body) }; };
  await F.hyperliquidMetaAndAssetCtxs({ fetchImpl: ok([{ universe: [] }, []]) });
  await F.llamaPrices(['aave', 'aave', 'BAD ID', '../x'], { fetchImpl: ok({ coins: {} }) });
  await F.llamaFeeSeries('aave', 'dailyFees', { fetchImpl: ok({}) });
  await F.hyperliquidDailyCandles('UNI', { fetchImpl: ok([]), now: NOW });
  assert.deepEqual(calls.map((c) => [c.opts.method, c.url]), [
    ['POST', 'https://api.hyperliquid.xyz/info'],
    ['GET', 'https://coins.llama.fi/prices/current/coingecko:aave'],
    ['GET', 'https://api.llama.fi/summary/fees/aave?dataType=dailyFees&excludeTotalDataChartBreakdown=true'],
    ['POST', 'https://api.hyperliquid.xyz/info'],
  ]);
  assert.deepEqual(JSON.parse(calls[0].opts.body), { type: 'metaAndAssetCtxs' });
  assert.equal(JSON.parse(calls[3].opts.body).type, 'candleSnapshot');
  for (const c of calls) {
    assert.deepEqual(Object.keys(c.opts.headers).sort(), c.opts.method === 'POST' ? ['Accept', 'Content-Type'] : ['Accept'], 'no key, cookie, agent or referrer header');
    assert.equal(c.opts.redirect, 'error');
  }
  const never = async () => { throw new Error('must not be called'); };
  for (const url of ['http://api.llama.fi/x', 'https://api.llama.fi.evil.example/x', 'https://example.com/', 'https://user:pw@api.llama.fi/x', 'file:///etc/passwd', 'not a url']) await assert.rejects(F.requestJson(url, { fetchImpl: never }), (e) => e instanceof F.FeedError && ['REFUSED', 'INVALID'].includes(e.code), url);
  assert.throws(() => F.hyperliquidDailyCandles('../x', { fetchImpl: never }), (e) => e.code === 'INVALID');
  assert.deepEqual(await F.llamaPrices(['BAD ID'], { fetchImpl: never }), { coins: {} }, 'no usable ID, no request');
  await assert.rejects(F.requestJson('https://api.llama.fi/x', { fetchImpl: async () => ({ ok: false, status: 429, text: async () => '' }) }), (e) => e.code === 'RATE_LIMITED');
  await assert.rejects(F.requestJson('https://api.llama.fi/x', { fetchImpl: async () => ({ ok: false, status: 400, text: async () => '' }) }), (e) => e.code === 'HTTP' && e.details.http_status === 400);
  await assert.rejects(F.requestJson('https://api.llama.fi/x', { fetchImpl: async () => ({ ok: true, status: 200, text: async () => '<html>' }) }), (e) => e.code === 'NOT_JSON');
  await assert.rejects(F.requestJson('https://api.llama.fi/x', { fetchImpl: async () => ({ ok: true, status: 200, text: async () => 'x'.repeat(64) }), maxBytes: 16 }), (e) => e.code === 'TOO_LARGE');
  await assert.rejects(F.requestJson('https://api.llama.fi/x', { fetchImpl: async () => { throw new Error('FICTIONAL reset'); } }), (e) => e.code === 'NETWORK');
  await assert.rejects(F.requestJson('https://api.llama.fi/x', { fetchImpl: (u, o) => new Promise((_, rej) => o.signal.addEventListener('abort', () => rej(new Error('aborted')))), timeoutMs: 20 }), (e) => e.code === 'TIMEOUT');
});
