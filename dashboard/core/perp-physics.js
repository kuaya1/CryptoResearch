'use strict';
// Perp venue physics (cr-perp-physics@1): what one Hyperliquid
// `metaAndAssetCtxs` answer says about each listed perp, and the two checks
// the short sleeve reads it with (liquidity, funding carry). Pure: no network,
// no file and no clock of its own, so every caller reads the same numbers.
//
// A field the venue did not send, sent as null, or sent as something that is
// not a plain decimal is UNKNOWN (null here), never 0. A delisted market
// answers `impactPxs: null`, `midPx: null` and `premium: null`, and an unknown
// volume is not a volume of zero. A reported zero stays zero. Every check
// answers pass, fail or unknown, and unknown is never a pass.
//
// These are venue readings for screening and paper accounting. Nothing here
// holds a key, signs, or can place an order.

const VERSION = 'cr-perp-physics@1';
const VENUE = 'hyperliquid';
// Hyperliquid pays funding every hour, and `funding` is that hour's rate (its
// baseline is 0.0000125 an hour, 0.01% per eight hours). A positive rate is
// paid by longs to shorts, so it is carry a short receives.
const FUNDING_PERIODS_PER_YEAR = 24 * 365;
// Eric's short-sleeve floors (2026-12-01), his choices and not universal rules.
const THRESHOLDS = Object.freeze({
  min_day_ntl_vlm_usd: 5000000,
  max_impact_spread_pct: 1.0,
  min_short_carry_apr_pct: -15,
});
const FIELDS = ['mark_px', 'oracle_px', 'mid_px', 'prev_day_px', 'day_ntl_vlm_usd', 'open_interest', 'funding_hourly', 'premium', 'impact_bid_px', 'impact_ask_px'];

const DECIMAL_RE = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

// A finite number from the venue's decimal string (or a number), else null.
function num(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!s || !DECIMAL_RE.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}
// A price is positive or it is not a price.
const price = (v) => { const n = num(v); return n !== null && n > 0 ? n : null; };
// A volume or an open interest may be zero, never negative.
const nonNegative = (v) => { const n = num(v); return n !== null && n >= 0 ? n : null; };
const round = (n, dp = 4) => (n === null ? null : Math.round(n * 10 ** dp) / 10 ** dp);

function assetOf(u, c) {
  const ctx = c && typeof c === 'object' && !Array.isArray(c) ? c : {};
  const impact = Array.isArray(ctx.impactPxs) && ctx.impactPxs.length === 2 ? ctx.impactPxs.map(price) : [null, null];
  const lev = u && Number.isInteger(u.maxLeverage) && u.maxLeverage > 0 ? u.maxLeverage : null;
  const a = {
    coin: u && typeof u.name === 'string' ? u.name.trim() : '',
    listed: !(u && u.isDelisted === true),
    max_leverage: lev,
    mark_px: price(ctx.markPx),
    oracle_px: price(ctx.oraclePx),
    mid_px: price(ctx.midPx),
    prev_day_px: price(ctx.prevDayPx),
    day_ntl_vlm_usd: nonNegative(ctx.dayNtlVlm),
    open_interest: nonNegative(ctx.openInterest),
    funding_hourly: num(ctx.funding),
    premium: num(ctx.premium),
    impact_bid_px: impact[0],
    impact_ask_px: impact[1],
  };
  a.open_interest_usd = a.open_interest !== null && a.mark_px !== null ? a.open_interest * a.mark_px : null;
  a.unknown = FIELDS.filter((f) => a[f] === null);
  return a;
}

// One answer of POST /info {"type":"metaAndAssetCtxs"}: [meta, assetCtxs],
// paired by position. An answer that cannot be paired is read as nothing.
function parseMetaAndAssetCtxs(payload) {
  const bad = (why) => ({ ok: false, venue: VENUE, assets: [], problems: [why] });
  if (!Array.isArray(payload) || payload.length < 2) return bad('not a metaAndAssetCtxs answer (expected [meta, assetCtxs])');
  const [meta, ctxs] = payload;
  const universe = meta && typeof meta === 'object' && Array.isArray(meta.universe) ? meta.universe : null;
  if (!universe || !Array.isArray(ctxs)) return bad('the answer has no universe or no asset contexts');
  if (universe.length !== ctxs.length) return bad(`the universe lists ${universe.length} markets and ${ctxs.length} contexts came back; they pair by position, so nothing was read`);
  const problems = [];
  const assets = [];
  const seen = new Set();
  universe.forEach((u, i) => {
    const a = assetOf(u, ctxs[i]);
    if (!a.coin) { problems.push(`market ${i} has no name and was left out`); return; }
    if (seen.has(a.coin)) { problems.push(`${a.coin} is listed twice; the later one was left out`); return; }
    seen.add(a.coin);
    assets.push(a);
  });
  return { ok: true, venue: VENUE, assets, problems };
}

// The round trip between the venue's two impact prices, as a share of their
// midpoint. Unknown without both, or when they are crossed.
function impactSpreadPct(a) {
  const bid = a ? a.impact_bid_px : null;
  const ask = a ? a.impact_ask_px : null;
  if (bid === null || ask === null || bid === undefined || ask === undefined || ask < bid) return null;
  return ((ask - bid) / ((ask + bid) / 2)) * 100;
}

// What a short earns (positive) or pays (negative) in funding, annualized from
// this hour's rate. One hour's rate held for a year is a reading of now, not a
// forecast.
function shortCarryAprPct(a) {
  const f = a ? a.funding_hourly : null;
  return f === null || f === undefined ? null : f * FUNDING_PERIODS_PER_YEAR * 100;
}

function dayChangePct(a) {
  if (!a || a.mark_px === null || a.prev_day_px === null) return null;
  return ((a.mark_px - a.prev_day_px) / a.prev_day_px) * 100;
}

const usd = (n) => `$${Math.round(n).toLocaleString('en-US')}`;

// Gate 1: a verified perp deep enough to leave. Volume at least the floor and
// the impact round trip at most the limit; a missing reading is unknown.
function liquidityCheck(a, t = THRESHOLDS) {
  const out = { id: 'perp_liquidity', status: 'unknown', day_ntl_vlm_usd: null, impact_spread_pct: null, min_day_ntl_vlm_usd: t.min_day_ntl_vlm_usd, max_impact_spread_pct: t.max_impact_spread_pct, reasons: [] };
  if (!a) { out.reasons.push('No perp reading.'); return out; }
  if (a.listed === false) { out.status = 'fail'; out.reasons.push(`${a.coin} is delisted on the venue.`); return out; }
  const spread = impactSpreadPct(a);
  out.day_ntl_vlm_usd = a.day_ntl_vlm_usd;
  out.impact_spread_pct = round(spread);
  const fails = [];
  const unknowns = [];
  if (a.day_ntl_vlm_usd === null) unknowns.push('The 24-hour notional volume is unknown.');
  else if (a.day_ntl_vlm_usd < t.min_day_ntl_vlm_usd) fails.push(`24-hour notional volume ${usd(a.day_ntl_vlm_usd)} is under ${usd(t.min_day_ntl_vlm_usd)}.`);
  if (spread === null) unknowns.push('The impact-price round trip is unknown (no impact prices).');
  else if (spread > t.max_impact_spread_pct) fails.push(`The impact round trip is ${round(spread, 3)}%, over ${t.max_impact_spread_pct}%.`);
  out.status = fails.length ? 'fail' : unknowns.length ? 'unknown' : 'pass';
  out.reasons = [...fails, ...unknowns];
  return out;
}

// Gate 2: the anti-squeeze funding cap. A short paying more than the floor in
// annualized funding is a crowded short. Passing needs carry strictly better
// than the floor; exactly the floor does not pass.
function carryCheck(a, t = THRESHOLDS) {
  const out = { id: 'funding_carry', status: 'unknown', funding_hourly: null, short_carry_apr_pct: null, min_short_carry_apr_pct: t.min_short_carry_apr_pct, reasons: [] };
  if (!a) { out.reasons.push('No perp reading.'); return out; }
  const apr = shortCarryAprPct(a);
  out.funding_hourly = a.funding_hourly;
  out.short_carry_apr_pct = round(apr, 2);
  if (apr === null) { out.reasons.push('The funding rate is unknown.'); return out; }
  if (apr > t.min_short_carry_apr_pct) { out.status = 'pass'; return out; }
  out.status = 'fail';
  out.reasons.push(`Short funding carry is ${round(apr, 2)}% APR, not better than ${t.min_short_carry_apr_pct}% APR: a crowded short.`);
  return out;
}

// The listing for a ticker: the exact name, letter case aside. A 1000x
// contract (kPEPE for PEPE) is a different unit and is never the match; it is
// named as a lead only.
function findCoin(assets, symbol) {
  const want = typeof symbol === 'string' ? symbol.trim().toUpperCase() : '';
  if (!want) return { asset: null, reason: 'no ticker', lead: null };
  const hits = (assets || []).filter((a) => a.coin.toUpperCase() === want);
  if (hits.length === 1) return { asset: hits[0], reason: null, lead: null };
  if (hits.length > 1) return { asset: null, reason: `${hits.length} listings match ${want}`, lead: null };
  const k = (assets || []).find((a) => a.coin.toUpperCase() === `K${want}` && a.coin[0] === 'k');
  return { asset: null, reason: `no listing named ${want}`, lead: k ? `${k.coin} (a 1000x contract, not matched)` : null };
}

module.exports = { VERSION, VENUE, THRESHOLDS, FUNDING_PERIODS_PER_YEAR, FIELDS, num, round, parseMetaAndAssetCtxs, assetOf, impactSpreadPct, shortCarryAprPct, dayChangePct, liquidityCheck, carryCheck, findCoin };
