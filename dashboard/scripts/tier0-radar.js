#!/usr/bin/env node
'use strict';
// The Tier-0 radar (2026-12-01): an event-driven screen that costs no Alchemy
// compute unit and calls no model. It reads free public feeds, applies fixed
// rules, and writes a trigger record only when a perp passes every floor and
// at least one breakdown trigger fires.
//
//   node dashboard/scripts/tier0-radar.js
//     [--dry-run]            read, print, write nothing
//     [--fixture <file>]     read everything from a saved file: no network
//     [--bindings <file>]    coin -> DefiLlama bindings (default: tier0-bindings.json)
//     [--workspace <dir>]    also read the desk's own verified DefiLlama bindings
//     [--store]              with --workspace: store the perp snapshot and the
//                            trigger records there for the ticket gate to read
//     [--out <dir>]          where triggers.jsonl and state.json go
//                            (default: ~/.cryptoresearch/radar)
//     [--candles]            one more free request per floor-passing coin, for
//                            the 30-day low before the radar has its own history
//     [--json] [--limit <n>]
//
// Tier-0A, perp physics: Hyperliquid POST /info {"type":"metaAndAssetCtxs"},
// one call for every market.
// Tier-0B, fundamentals: DefiLlama's free fee and revenue series for a bound
// entity (the URL the desk's own fundamentals use) and its free price endpoint.
// Never the paid unlocks API.
//
// The floors (all must pass; unknown never passes):
//   liquidity   24-hour notional volume >= $5,000,000 and an impact-price
//               round trip <= 1.0%
//   carry       annualized short funding carry strictly better than -15% APR
//               (worse is a crowded short paying punitive funding)
// The breakdown triggers (any one):
//   fee_drop                the last 7 completed days' daily average of fees
//                           or revenue at least 40% under the 30 days'
//   oi_premium_dislocation  the perp at least 0.5% rich to its oracle (crowded
//                           longs paying), or open interest down at least 20%
//                           against the reading about a day earlier with the
//                           price down on the day (a long flush)
//   low_30d_break           the mark under the lowest low of the 30 completed
//                           days before today
//
// A coin is tied to a DefiLlama entity only by an explicit binding, and the
// binding is checked on every scan: DefiLlama's answer must name the bound
// slug (and, for the shipped list, the bound CoinGecko ID), and its price for
// that ID must agree with the perp's oracle price. A field that is missing or
// null is Unknown, never 0, and an Unknown trigger never fires.
//
// A trigger is a lead for the Prosecutor to investigate. It sizes nothing and
// places no order.

const fs = require('fs');
const os = require('os');
const path = require('path');
const P = require('../core/perp-physics');
const G = require('../core/short-gate');

const SCAN_FORMAT = 'cr.radar-scan.v1';
const STATE_FORMAT = 'cr.radar-state.v1';
const BINDINGS_FORMAT = 'cr.radar-bindings.v1';
const DEFAULT_BINDINGS = path.join(__dirname, 'tier0-bindings.json');
const HOUR = 3600000;
const DAY = 86400000;
// The radar's rules (2026-12-01): the floors and the fee drop are the short
// sleeve's (core/short-gate.js); the rest are this screen's own, Eric's to change.
const RULES = Object.freeze({
  min_day_ntl_vlm_usd: G.RULES.min_day_ntl_vlm_usd,
  max_impact_spread_pct: G.RULES.max_impact_spread_pct,
  min_short_carry_apr_pct: G.RULES.min_short_carry_apr_pct,
  fee_drop_min_pct: G.RULES.fee_drop_min_pct,
  identity_price_tolerance_pct: G.RULES.identity_price_tolerance_pct,
  premium_rich_min_pct: 0.5,
  oi_flush_min_drop_pct: 20,
  oi_compare_min_hours: 18,
  oi_compare_max_hours: 36,
  low_window_days: 30,
  low_min_days_read: 20,
  state_recent_hours: 48,
  state_keep_days: 35,
  max_bound_assets: 40,
  max_candle_assets: 40,
});
const METRICS = [{ key: 'fees', type: 'dailyFees' }, { key: 'revenue', type: 'dailyRevenue' }];
const SCOPES = ['product', 'parent', 'chain'];

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const round = (n, dp = 2) => (isNum(n) ? Math.round(n * 10 ** dp) / 10 ** dp : null);
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);

class RadarError extends Error {}

// ---------------------------------------------------------------------------
// Bindings

function validBinding(b, source) {
  const F = require('../core/public-feeds');
  if (!b || typeof b !== 'object') return null;
  const coin = typeof b.coin === 'string' ? b.coin.trim() : '';
  if (!F.COIN_RE.test(coin) || !F.ID_RE.test(String(b.defillama_slug || '')) || !F.ID_RE.test(String(b.gecko_id || '')) || !SCOPES.includes(b.scope)) return null;
  return { coin, defillama_slug: b.defillama_slug, scope: b.scope, gecko_id: b.gecko_id, source };
}

function parseBindings(doc, source = 'file') {
  const rows = doc && doc.schema_version === BINDINGS_FORMAT && Array.isArray(doc.bindings) ? doc.bindings : Array.isArray(doc) ? doc : null;
  if (!rows) return { bindings: [], problems: [`The bindings are not ${BINDINGS_FORMAT}.`] };
  const out = [];
  const problems = [];
  const seen = new Set();
  rows.forEach((b, i) => {
    const v = validBinding(b, source);
    if (!v) { problems.push(`Binding ${i + 1} is not usable (it needs coin, defillama_slug, scope and gecko_id) and was left out.`); return; }
    const k = v.coin.toUpperCase();
    if (seen.has(k)) { problems.push(`${v.coin} is bound twice; the later row was left out.`); return; }
    seen.add(k);
    out.push(v);
  });
  return { bindings: out, problems };
}

// The desk's own verified DefiLlama bindings, read from its project files only
// (the workspace is never opened, so nothing is recovered or written).
function deskBindings(workspaceRoot) {
  const dir = path.join(workspaceRoot, 'projects');
  const out = [];
  let names = [];
  try { names = fs.readdirSync(dir); } catch (_) { return out; }
  for (const n of names) {
    let p;
    try { p = JSON.parse(fs.readFileSync(path.join(dir, n, 'project.json'), 'utf8')); } catch (_) { continue; }
    const id = p && p.identity;
    const d = id && id.defillama;
    if (!id || id.status !== 'verified' || !d || typeof p.symbol !== 'string') continue;
    const v = validBinding({ coin: p.symbol.trim(), defillama_slug: d.slug, scope: d.scope, gecko_id: id.coingecko_id }, 'desk');
    if (v) out.push(v);
  }
  return out;
}

// The desk's binding for a coin wins over the shipped list's.
function mergeBindings(file, desk) {
  const by = new Map();
  for (const b of [...file, ...desk]) by.set(b.coin.toUpperCase(), b);
  return [...by.values()];
}

// ---------------------------------------------------------------------------
// The radar's own history: what it read before, for the two triggers one call
// cannot answer (open interest a day ago, the 30-day low).

function emptyState() {
  return { schema_version: STATE_FORMAT, updated_at: null, coins: {} };
}

function nextState(state, assets, now, rules = RULES) {
  const prev = state && state.schema_version === STATE_FORMAT && state.coins && typeof state.coins === 'object' ? state.coins : {};
  const coins = {};
  const today = dayOf(now);
  const oldestDay = dayOf(now - rules.state_keep_days * DAY);
  for (const a of assets) {
    if (!a.listed) continue;
    const old = prev[a.coin] && typeof prev[a.coin] === 'object' ? prev[a.coin] : {};
    const days = {};
    for (const [d, v] of Object.entries(old.days && typeof old.days === 'object' ? old.days : {})) if (d >= oldestDay && v && isNum(v.low) && isNum(v.high)) days[d] = { low: v.low, high: v.high, n: Number.isInteger(v.n) ? v.n : 1 };
    const recent = (Array.isArray(old.recent) ? old.recent : []).filter((r) => r && Number.isFinite(Date.parse(r.at)) && now - Date.parse(r.at) <= rules.state_recent_hours * HOUR);
    if (a.mark_px !== null) {
      const d = days[today];
      days[today] = d ? { low: Math.min(d.low, a.mark_px), high: Math.max(d.high, a.mark_px), n: d.n + 1 } : { low: a.mark_px, high: a.mark_px, n: 1 };
    }
    // An unknown stays unknown in the history too: null, never 0.
    recent.push({ at: new Date(now).toISOString(), mark_px: a.mark_px, open_interest: a.open_interest });
    coins[a.coin] = { days, recent };
  }
  return { schema_version: STATE_FORMAT, updated_at: new Date(now).toISOString(), coins };
}

// ---------------------------------------------------------------------------
// Triggers

function premiumTrigger(a, rules) {
  if (a.premium === null) return { id: 'oi_premium_dislocation', kind: 'premium_rich', status: 'unknown', reason: 'The venue sent no premium.' };
  const pct = a.premium * 100;
  if (pct >= rules.premium_rich_min_pct) return { id: 'oi_premium_dislocation', kind: 'premium_rich', status: 'confirmed', premium_pct: round(pct, 3), words: `The perp is ${round(pct, 3)}% rich to its oracle price (at least ${rules.premium_rich_min_pct}%): crowded longs paying.` };
  return { id: 'oi_premium_dislocation', kind: 'premium_rich', status: 'not_confirmed', premium_pct: round(pct, 3) };
}

function oiFlushTrigger(a, hist, now, rules) {
  const base = { id: 'oi_premium_dislocation', kind: 'oi_flush' };
  if (a.open_interest === null) return { ...base, status: 'unknown', reason: 'The venue sent no open interest.' };
  const day = P.dayChangePct(a);
  if (day === null) return { ...base, status: 'unknown', reason: 'The price change on the day is unknown.' };
  const target = now - 24 * HOUR;
  const prior = ((hist && hist.recent) || [])
    .map((r) => ({ ...r, t: Date.parse(r.at) }))
    .filter((r) => Number.isFinite(r.t) && now - r.t >= rules.oi_compare_min_hours * HOUR && now - r.t <= rules.oi_compare_max_hours * HOUR && isNum(r.open_interest) && r.open_interest > 0)
    .sort((x, y) => Math.abs(x.t - target) - Math.abs(y.t - target))[0];
  if (!prior) return { ...base, status: 'unknown', reason: `No reading of open interest from ${rules.oi_compare_min_hours} to ${rules.oi_compare_max_hours} hours earlier is on file.` };
  const drop = ((prior.open_interest - a.open_interest) / prior.open_interest) * 100;
  const numbers = { oi_drop_pct: round(drop), oi_then: prior.open_interest, oi_then_at: prior.at, oi_now: a.open_interest, day_change_pct: round(day) };
  if (drop >= rules.oi_flush_min_drop_pct && day < 0) return { ...base, status: 'confirmed', ...numbers, words: `Open interest is down ${round(drop)}% against ${prior.at} with the price down ${round(-day)}% on the day: a long flush.` };
  return { ...base, status: 'not_confirmed', ...numbers };
}

// The lowest low of the 30 completed days before today, from daily candles
// when they were asked for, else from the radar's own history.
function lowTrigger(a, hist, candles, now, rules) {
  const base = { id: 'low_30d_break', kind: 'mark_under_30d_low' };
  if (a.mark_px === null) return { ...base, status: 'unknown', reason: 'The venue sent no mark price.' };
  const todayStart = Math.floor(now / DAY) * DAY;
  let lows = null;
  let basis = null;
  if (Array.isArray(candles)) {
    const done = candles.filter((c) => c && Number.isInteger(c.t) && c.t < todayStart && c.t >= todayStart - rules.low_window_days * DAY && P.num(c.l) !== null && P.num(c.l) > 0);
    if (done.length < rules.low_window_days) return { ...base, status: 'unknown', reason: `Only ${done.length} of the ${rules.low_window_days} completed daily candles came back.` };
    lows = done.map((c) => P.num(c.l));
    basis = 'venue daily candles';
  } else {
    const first = dayOf(todayStart - rules.low_window_days * DAY);
    const today = dayOf(todayStart);
    const days = Object.entries((hist && hist.days) || {}).filter(([d, v]) => d >= first && d < today && v && isNum(v.low));
    const covers = days.some(([d]) => d === first);
    if (!covers || days.length < rules.low_min_days_read) return { ...base, status: 'unknown', reason: `The radar's own history does not cover the ${rules.low_window_days} days yet (${days.length} day${days.length === 1 ? '' : 's'} on file). --candles reads them from the venue.` };
    lows = days.map(([, v]) => v.low);
    basis = `the radar's own readings on ${days.length} days`;
  }
  const low = Math.min(...lows);
  if (a.mark_px < low) return { ...base, status: 'confirmed', mark_px: a.mark_px, low_30d: low, basis, words: `The mark $${a.mark_px} is under the 30-day low $${low} (${basis}).` };
  return { ...base, status: 'not_confirmed', mark_px: a.mark_px, low_30d: low, basis };
}

// DefiLlama's answer for a bound entity, read only when it names that entity.
function feeTriggersOf(binding, a, feeds, now, rules) {
  const unknown = (reason) => METRICS.map((m) => ({ id: 'fee_drop', metric: m.key, status: 'unknown', reason }));
  if (!binding) return { triggers: unknown('No DefiLlama entity is bound to this coin, and nothing is matched by ticker.'), identity: null };
  const identity = { source: binding.source, defillama_slug: binding.defillama_slug, scope: binding.scope, gecko_id: binding.gecko_id, perp_oracle_px: a.oracle_px, llama_price_usd: null, diff_pct: null, tolerance_pct: rules.identity_price_tolerance_pct, status: 'unverified', reason: null };
  if (feeds.pricesError) { identity.reason = `DefiLlama's prices could not be read (${feeds.pricesError}).`; return { triggers: unknown(identity.reason), identity }; }
  const row = feeds.prices[`coingecko:${binding.gecko_id}`];
  if (!row || !isNum(row.price) || !(row.price > 0)) { identity.reason = `DefiLlama returned no price for ${binding.gecko_id}.`; return { triggers: unknown(identity.reason), identity }; }
  identity.llama_price_usd = row.price;
  if (a.oracle_px === null) { identity.reason = 'The venue sent no oracle price.'; return { triggers: unknown(identity.reason), identity }; }
  const diff = (Math.abs(a.oracle_px - row.price) / row.price) * 100;
  identity.diff_pct = round(diff);
  if (diff > rules.identity_price_tolerance_pct) { identity.reason = `The perp's oracle price ($${a.oracle_px}) is ${round(diff)}% from DefiLlama's price for ${binding.gecko_id} ($${row.price}): the binding may name another token.`; return { triggers: unknown(identity.reason), identity }; }
  identity.status = 'price_agrees';
  return { triggers: null, identity };
}

function metricTrigger(m, binding, body, dates, rules) {
  const base = { id: 'fee_drop', metric: m.key };
  if (!body || typeof body !== 'object') return { ...base, status: 'unknown', reason: 'DefiLlama\'s answer could not be read.' };
  if (body.slug !== binding.defillama_slug) return { ...base, status: 'unknown', reason: `DefiLlama answered for "${String(body.slug).slice(0, 60)}", not the bound "${binding.defillama_slug}".` };
  // The shipped list is bound to DefiLlama's own token link; Eric's desk
  // binding is his own verification, so only the slug is required of it.
  if (binding.source !== 'desk' && body.gecko_id !== binding.gecko_id) return { ...base, status: 'unknown', reason: `DefiLlama links "${binding.defillama_slug}" to CoinGecko ID ${JSON.stringify(body.gecko_id === undefined ? null : body.gecko_id)}, not the bound "${binding.gecko_id}".` };
  const t = G.feeTrend(G.chartToDaily(body.totalDataChart).daily, dates);
  if (t.status !== 'known') return { ...base, status: 'unknown', reason: t.reason };
  const numbers = { drop_pct: t.drop_pct, total_7d_usd: t.total_7d_usd, total_30d_usd: t.total_30d_usd, daily_avg_7d_usd: t.daily_avg_7d_usd, daily_avg_30d_usd: t.daily_avg_30d_usd, window: t.window };
  if (t.drop_pct >= rules.fee_drop_min_pct) return { ...base, status: 'confirmed', ...numbers, words: `DefiLlama ${m.key} for ${binding.defillama_slug}: the last 7 completed days average ${t.drop_pct}% under the 30-day average.${t.total_7d_usd === 0 ? ' The last 7 days are reported as zero: check that the series is still being published.' : ''}` };
  return { ...base, status: 'not_confirmed', ...numbers };
}

// ---------------------------------------------------------------------------
// The scan

// Most confirmed triggers first, then the largest fee drop, the kindest carry,
// the deepest market, and the name.
function rank(records) {
  const drop = (r) => Math.max(-Infinity, ...r.triggers.filter((t) => t.id === 'fee_drop' && isNum(t.drop_pct)).map((t) => t.drop_pct));
  const sorted = [...records].sort((x, y) =>
    y.triggers.length - x.triggers.length
    || drop(y) - drop(x)
    || (y.reading.short_carry_apr_pct - x.reading.short_carry_apr_pct)
    || (y.reading.day_ntl_vlm_usd - x.reading.day_ntl_vlm_usd)
    || x.coin.localeCompare(y.coin));
  return sorted.map((r, i) => ({ ...r, rank: i + 1 }));
}

// feeds: { hyperliquid(), prices(ids), series(slug, type), candles(coin) },
// each async; a failure is thrown and becomes an Unknown, never a guess.
async function scan({ feeds, bindings = [], state = null, now = Date.now(), rules = RULES, withCandles = false, source = 'live', sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const requests = { hyperliquid: 0, defillama: 0, alchemy_compute_units: 0, model_calls: 0 };
  const problems = [];
  requests.hyperliquid += 1;
  const parsed = P.parseMetaAndAssetCtxs(await feeds.hyperliquid());
  if (!parsed.ok) throw new RadarError(`The venue's answer could not be read: ${parsed.problems.join('; ')}.`);
  problems.push(...parsed.problems);
  const at = new Date(now).toISOString();
  const scanId = `rs_${at.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}`;
  const rejected = { delisted: 0, liquidity_fail: 0, liquidity_unknown: 0, carry_fail: 0, carry_unknown: 0 };
  const crowded = [];
  const eligible = [];
  for (const a of parsed.assets) {
    if (!a.listed) { rejected.delisted += 1; continue; }
    const liq = P.liquidityCheck(a, rules);
    const carry = P.carryCheck(a, rules);
    if (liq.status !== 'pass') { rejected[`liquidity_${liq.status}`] += 1; continue; }
    if (carry.status !== 'pass') {
      rejected[`carry_${carry.status}`] += 1;
      if (carry.status === 'fail') crowded.push({ coin: a.coin, short_carry_apr_pct: carry.short_carry_apr_pct, day_ntl_vlm_usd: Math.round(a.day_ntl_vlm_usd) });
      continue;
    }
    eligible.push({ a, liq, carry });
  }
  const bindingOf = new Map(bindings.map((b) => [b.coin.toUpperCase(), b]));
  const bound = eligible.filter((e) => bindingOf.has(e.a.coin.toUpperCase())).slice(0, rules.max_bound_assets);
  const boundSet = new Set(bound.map((e) => e.a.coin));
  const feedState = { prices: {}, pricesError: null };
  if (bound.length) {
    requests.defillama += 1;
    try {
      const got = await feeds.prices(bound.map((e) => bindingOf.get(e.a.coin.toUpperCase()).gecko_id));
      feedState.prices = got && got.coins && typeof got.coins === 'object' ? got.coins : {};
    } catch (err) {
      feedState.pricesError = String(err && err.message || err).slice(0, 140);
      problems.push(`DefiLlama prices: ${feedState.pricesError}`);
    }
  }
  const dates = G.windowDates(now);
  const coinsState = state && state.schema_version === STATE_FORMAT && state.coins ? state.coins : {};
  let limited = null;
  let candleBudget = rules.max_candle_assets;
  const records = [];
  const quiet = [];
  let withoutTrigger = 0;
  for (const { a, liq, carry } of eligible) {
    const hist = coinsState[a.coin] || null;
    let candles = null;
    let candleNote = null;
    if (withCandles && candleBudget > 0) {
      candleBudget -= 1;
      requests.hyperliquid += 1;
      try { candles = await feeds.candles(a.coin); if (!Array.isArray(candles)) { candles = null; candleNote = 'The venue\'s candles could not be read.'; } } catch (err) { candleNote = `The venue's candles could not be read (${String(err && err.message || err).slice(0, 100)}).`; }
    }
    const all = [premiumTrigger(a, rules), oiFlushTrigger(a, hist, now, rules)];
    const low = lowTrigger(a, hist, candles, now, rules);
    all.push(candleNote && low.status === 'unknown' ? { ...low, reason: `${candleNote} ${low.reason}` } : low);
    const binding = boundSet.has(a.coin) ? bindingOf.get(a.coin.toUpperCase()) : null;
    const pre = feeTriggersOf(binding, a, feedState, now, rules);
    if (bindingOf.has(a.coin.toUpperCase()) && !binding) all.push(...METRICS.map((m) => ({ id: 'fee_drop', metric: m.key, status: 'unknown', reason: `More than ${rules.max_bound_assets} bound coins passed the floors; this one was not asked for.` })));
    else if (pre.triggers) all.push(...pre.triggers);
    else {
      for (const m of METRICS) {
        if (limited) { all.push({ id: 'fee_drop', metric: m.key, status: 'unknown', reason: limited }); continue; }
        requests.defillama += 1;
        try {
          all.push(metricTrigger(m, binding, await feeds.series(binding.defillama_slug, m.type), dates, rules));
        } catch (err) {
          const code = err && err.code;
          if (code === 'RATE_LIMITED') limited = 'DefiLlama answered 429, so no more series were asked for in this scan.';
          all.push({ id: 'fee_drop', metric: m.key, status: 'unknown', reason: code === 'RATE_LIMITED' ? limited : code === 'HTTP' && err.details && err.details.http_status === 400 ? `DefiLlama does not publish ${m.type} for "${binding.defillama_slug}".` : `DefiLlama's ${m.key} series could not be read (${String(err && err.message || err).slice(0, 100)}).` });
        }
        await sleep(150);
      }
    }
    const confirmed = all.filter((t) => t.status === 'confirmed').map(({ status, ...t }) => t);
    if (!confirmed.length) {
      withoutTrigger += 1;
      // What a floor-passing coin read, for the scan's summary only: it is not
      // a trigger and is never written as one.
      const feeOf = (key) => { const t = all.find((x) => x.id === 'fee_drop' && x.metric === key); return t && isNum(t.drop_pct) ? t.drop_pct : null; };
      const lowT = all.find((x) => x.id === 'low_30d_break');
      quiet.push({ coin: a.coin, day_ntl_vlm_usd: Math.round(a.day_ntl_vlm_usd), short_carry_apr_pct: carry.short_carry_apr_pct, premium_pct: a.premium === null ? null : round(a.premium * 100, 3), day_change_pct: round(P.dayChangePct(a)), fee_drop_pct: feeOf('fees'), revenue_drop_pct: feeOf('revenue'), above_30d_low_pct: lowT && isNum(lowT.low_30d) ? round((a.mark_px / lowT.low_30d - 1) * 100) : null, unknown: all.filter((t) => t.status === 'unknown').length });
      continue;
    }
    records.push({
      schema_version: G.TRIGGER_FORMAT,
      scan_id: scanId,
      at,
      venue: P.VENUE,
      coin: a.coin,
      rank: null,
      triggers: confirmed,
      unknown: all.filter((t) => t.status === 'unknown').map((t) => ({ id: t.id, ...(t.kind ? { kind: t.kind } : {}), ...(t.metric ? { metric: t.metric } : {}), reason: t.reason })),
      not_confirmed: all.filter((t) => t.status === 'not_confirmed').map((t) => (t.metric ? `${t.id}:${t.metric}` : `${t.id}:${t.kind}`)),
      floors: { perp_liquidity: liq, funding_carry: carry },
      reading: { mark_px: a.mark_px, oracle_px: a.oracle_px, day_ntl_vlm_usd: Math.round(a.day_ntl_vlm_usd), impact_spread_pct: liq.impact_spread_pct, funding_hourly: a.funding_hourly, short_carry_apr_pct: carry.short_carry_apr_pct, open_interest_usd: isNum(a.open_interest_usd) ? Math.round(a.open_interest_usd) : null, premium_pct: a.premium === null ? null : round(a.premium * 100, 3), day_change_pct: round(P.dayChangePct(a)) },
      binding: pre.identity,
      rules: { ...rules },
      meaning: 'A lead for the Prosecutor: a perp that passed the liquidity and funding floors with a breakdown trigger. It sizes nothing and places no order.',
    });
  }
  const ranked = rank(records);
  crowded.sort((x, y) => x.short_carry_apr_pct - y.short_carry_apr_pct);
  return {
    scan: {
      schema_version: SCAN_FORMAT,
      scan_id: scanId,
      at,
      source,
      markets: parsed.assets.length,
      listed: parsed.assets.filter((x) => x.listed).length,
      passed_floors: eligible.length,
      passed_floors_without_trigger: withoutTrigger,
      triggers: ranked.length,
      rejected,
      crowded_shorts: crowded.slice(0, 10),
      passed_floors_no_trigger: quiet.sort((x, y) => y.day_ntl_vlm_usd - x.day_ntl_vlm_usd),
      bindings: { total: bindings.length, asked: bound.length },
      requests,
      rules: { ...rules },
      problems,
    },
    records: ranked,
    state: nextState(state, parsed.assets, now, rules),
    snapshot: { schema_version: G.SNAPSHOT_VERSION, venue: P.VENUE, fetched_at: at, assets: parsed.assets },
  };
}

// ---------------------------------------------------------------------------
// Feeds: the network, or a fixture that stands in for all of it

function liveFeeds({ fetchImpl = globalThis.fetch, now = Date.now() } = {}) {
  const F = require('../core/public-feeds');
  return {
    hyperliquid: () => F.hyperliquidMetaAndAssetCtxs({ fetchImpl }),
    prices: (ids) => F.llamaPrices(ids, { fetchImpl }),
    series: (slug, type) => F.llamaFeeSeries(slug, type, { fetchImpl }),
    candles: (coin) => F.hyperliquidDailyCandles(coin, { fetchImpl, now }),
  };
}

// A fixture answers every feed from one file: { now, hyperliquid, llama:
// { prices, series: { <slug>: { dailyFees, dailyRevenue } } }, candles,
// bindings, state }. An entry { "error": { code, http_status } } is thrown as
// the feed would throw it. Nothing here can reach a network.
function fixtureFeeds(fx) {
  const fail = (e) => Object.assign(new Error(e.message || `fixture error ${e.code || ''}`), { code: e.code || 'HTTP', details: { http_status: e.http_status || null } });
  const give = (v, what) => {
    if (v === undefined) throw fail({ code: 'HTTP', http_status: 400, message: `the fixture has no ${what}` });
    if (v && typeof v === 'object' && v.error) throw fail(v.error);
    return v;
  };
  const llama = (fx && fx.llama) || {};
  return {
    hyperliquid: async () => give(fx.hyperliquid, 'hyperliquid answer'),
    prices: async () => give(llama.prices, 'llama prices'),
    series: async (slug, type) => give(((llama.series || {})[slug] || {})[type], `${type} series for ${slug}`),
    candles: async (coin) => give((fx.candles || {})[coin], `candles for ${coin}`),
  };
}

// ---------------------------------------------------------------------------
// Printing and writing

function fmtUsd(n) {
  if (!isNum(n)) return 'Unknown';
  if (n >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `$${(n / 1e6).toFixed(2)}M`;
  return `$${Math.round(n).toLocaleString('en-US')}`;
}
const pct = (n, dp = 2) => (isNum(n) ? `${n > 0 ? '+' : ''}${n.toFixed(dp)}%` : 'Unknown');
const triggerLabel = (t) => (t.id === 'fee_drop' ? `fee_drop:${t.metric} ${t.drop_pct}%` : t.id === 'low_30d_break' ? 'low_30d_break' : `${t.kind}`);

function renderText(result, { limit = 25, dryRun = false, wrote = null } = {}) {
  const s = result.scan;
  const head = ['#', 'Coin', 'Triggers', '24h volume', 'Impact rt', 'Short carry APR', 'Day', 'Unknown'];
  const body = result.records.slice(0, limit).map((r) => [String(r.rank), r.coin, r.triggers.map(triggerLabel).join(', '), fmtUsd(r.reading.day_ntl_vlm_usd), isNum(r.reading.impact_spread_pct) ? `${r.reading.impact_spread_pct.toFixed(3)}%` : 'Unknown', pct(r.reading.short_carry_apr_pct), pct(r.reading.day_change_pct), String(r.unknown.length)]);
  const widths = head.map((h, i) => Math.max(h.length, ...body.map((b) => b[i].length)));
  const line = (cs) => cs.map((c, i) => c.padEnd(widths[i])).join(' | ').trimEnd();
  const out = [
    `Tier-0 radar ${s.scan_id} (${s.source}${dryRun ? ', dry run: nothing written' : ''})`,
    `Requests: Hyperliquid ${s.requests.hyperliquid}, DefiLlama ${s.requests.defillama}, Alchemy compute units ${s.requests.alchemy_compute_units}, model calls ${s.requests.model_calls}.`,
    `Markets: ${s.markets} (${s.listed} listed). Passed both floors: ${s.passed_floors}. Rejected: ${s.rejected.liquidity_fail} on liquidity, ${s.rejected.carry_fail} on the funding cap, ${s.rejected.liquidity_unknown + s.rejected.carry_unknown} unknown, ${s.rejected.delisted} delisted.`,
    `Triggers: ${s.triggers} (${s.passed_floors_without_trigger} passed the floors with no trigger). Bound to DefiLlama: ${s.bindings.asked} of the ${s.passed_floors} asked.`,
    '',
    ...(body.length ? [line(head), widths.map((w) => '-'.repeat(w)).join('-|-'), ...body.map(line)] : ['No trigger record: nothing passed both floors with a confirmed breakdown trigger.']),
  ];
  if (result.records.length > limit) out.push(`... and ${result.records.length - limit} more.`);
  if (s.passed_floors_no_trigger.length) {
    const h2 = ['Coin', '24h volume', 'Short carry APR', 'Day', 'Premium', 'Fee drop 7d/30d', 'Revenue drop', 'Above 30d low', 'Unknown'];
    const b2 = s.passed_floors_no_trigger.slice(0, limit).map((q) => [q.coin, fmtUsd(q.day_ntl_vlm_usd), pct(q.short_carry_apr_pct), pct(q.day_change_pct), pct(q.premium_pct, 3), q.fee_drop_pct === null ? 'Unknown' : `${q.fee_drop_pct}%`, q.revenue_drop_pct === null ? 'Unknown' : `${q.revenue_drop_pct}%`, q.above_30d_low_pct === null ? 'Unknown' : `${q.above_30d_low_pct}%`, String(q.unknown)]);
    const w2 = h2.map((h, i) => Math.max(h.length, ...b2.map((b) => b[i].length)));
    const l2 = (cs) => cs.map((c, i) => c.padEnd(w2[i])).join(' | ').trimEnd();
    out.push('', 'Passed both floors, no trigger (not written as triggers):', l2(h2), w2.map((w) => '-'.repeat(w)).join('-|-'), ...b2.map(l2));
  }
  if (s.crowded_shorts.length) out.push('', `Rejected by the funding cap (carry not better than ${s.rules.min_short_carry_apr_pct}% APR): ${s.crowded_shorts.map((c) => `${c.coin} ${pct(c.short_carry_apr_pct)}`).join(', ')}.`);
  if (s.problems.length) out.push('', 'Not read:', ...s.problems.map((p) => `- ${p}`));
  if (wrote) out.push('', `Wrote ${wrote.records} record${wrote.records === 1 ? '' : 's'} to ${wrote.triggers}; state in ${wrote.state}.${wrote.workspace ? ` Stored for the ticket gate in ${wrote.workspace}.` : ''}`);
  return out.join('\n');
}

function readJsonFile(file, what) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (err) { throw new RadarError(`${what} ${file} could not be read: ${String(err.message).slice(0, 140)}`); }
}

function writeOut(dir, result) {
  fs.mkdirSync(dir, { recursive: true });
  const trig = path.join(dir, 'triggers.jsonl');
  if (result.records.length) fs.appendFileSync(trig, `${result.records.map((r) => JSON.stringify(r)).join('\n')}\n`);
  const put = (name, obj) => { const f = path.join(dir, name); const tmp = `${f}.tmp-${process.pid}`; fs.writeFileSync(tmp, `${JSON.stringify(obj)}\n`); fs.renameSync(tmp, f); return f; };
  const statePath = put('state.json', result.state);
  put('perp-latest.json', result.snapshot);
  put('last-scan.json', result.scan);
  return { triggers: trig, state: statePath, records: result.records.length };
}

function parseArgs(argv) {
  const flags = {};
  const bool = ['dry-run', 'json', 'candles', 'store', 'help'];
  const valued = ['fixture', 'bindings', 'workspace', 'out', 'limit'];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) throw new RadarError(`Unexpected argument ${a}.`);
    const eq = a.indexOf('=');
    const key = eq < 0 ? a.slice(2) : a.slice(2, eq);
    if (bool.includes(key)) { flags[key] = true; continue; }
    if (!valued.includes(key)) throw new RadarError(`Unknown option --${key}.`);
    const value = eq < 0 ? argv[++i] : a.slice(eq + 1);
    if (!value) throw new RadarError(`--${key} needs a value.`);
    flags[key] = value;
  }
  return flags;
}

async function main(argv = process.argv.slice(2), { fetchImpl = globalThis.fetch, stdout = process.stdout, home = os.homedir(), sleep } = {}) {
  const flags = parseArgs(argv);
  if (flags.help) {
    stdout.write('node dashboard/scripts/tier0-radar.js [--dry-run] [--fixture <file>] [--bindings <file>] [--workspace <dir>] [--store] [--out <dir>] [--candles] [--json] [--limit <n>]\n');
    return null;
  }
  if (flags.store && !flags.workspace) throw new RadarError('--store needs --workspace <dir>: the desk to store the readings in.');
  const dryRun = Boolean(flags['dry-run']);
  const fx = flags.fixture ? readJsonFile(path.resolve(flags.fixture), 'The fixture') : null;
  const now = fx && fx.now ? Date.parse(fx.now) : Date.now();
  if (!Number.isFinite(now)) throw new RadarError('The fixture\'s "now" is not a time.');
  const outDir = path.resolve(flags.out || path.join(home, '.cryptoresearch', 'radar'));
  const problems = [];
  let file = { bindings: [], problems: [] };
  if (fx && fx.bindings) file = parseBindings(fx.bindings, 'file');
  else file = parseBindings(readJsonFile(path.resolve(flags.bindings || DEFAULT_BINDINGS), 'The bindings file'), 'file');
  problems.push(...file.problems);
  const desk = flags.workspace ? deskBindings(path.resolve(flags.workspace)) : [];
  const bindings = mergeBindings(file.bindings, desk);
  // A dry run reads the history the radar already has and changes none of it.
  let state = fx && fx.state ? fx.state : null;
  if (!state && !fx) { try { state = JSON.parse(fs.readFileSync(path.join(outDir, 'state.json'), 'utf8')); } catch (_) { state = null; } }
  const feeds = fx ? fixtureFeeds(fx) : liveFeeds({ fetchImpl, now });
  const result = await scan({ feeds, bindings, state, now, withCandles: Boolean(flags.candles), source: fx ? 'fixture' : 'live', ...(fx ? { sleep: async () => {} } : sleep ? { sleep } : {}) });
  result.scan.problems.push(...problems);
  result.scan.dry_run = dryRun;
  let wrote = null;
  if (!dryRun) {
    wrote = writeOut(outDir, result);
    if (flags.store) {
      const ws = require('../core/workspace').openWorkspace({ root: path.resolve(flags.workspace), actor: 'radar', recover: false });
      require('../core/radar-store').store(ws, { snapshot: result.snapshot, records: result.records });
      wrote.workspace = path.resolve(flags.workspace);
    }
  }
  const limit = flags.limit && Number.isInteger(Number(flags.limit)) && Number(flags.limit) > 0 ? Number(flags.limit) : 25;
  stdout.write(flags.json ? `${JSON.stringify({ scan: result.scan, records: result.records }, null, 2)}\n` : `${renderText(result, { limit, dryRun, wrote })}\n`);
  return { ...result, wrote };
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err instanceof RadarError || (err && err.code) ? `Radar stopped: ${err.message}` : err);
    process.exitCode = 1;
  });
}

module.exports = { SCAN_FORMAT, STATE_FORMAT, BINDINGS_FORMAT, DEFAULT_BINDINGS, RULES, RadarError, parseBindings, deskBindings, mergeBindings, emptyState, nextState, premiumTrigger, oiFlushTrigger, lowTrigger, feeTriggersOf, metricTrigger, rank, scan, liveFeeds, fixtureFeeds, renderText, writeOut, parseArgs, main };
