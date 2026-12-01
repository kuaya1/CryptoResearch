'use strict';
// The short sleeve's deterministic gate (cr-short-gate@1, 2026-12-01).
//
// A Prosecutor under cr-ticket-prompt@2 may propose SHORT_CANDIDATE: the
// rejection as a paper short. The model proposes; this code decides whether
// any paper risk is suggested, from evidence the desk froze into the ticket's
// packet and nothing else. Pure: no network, no file, no clock of its own.
//
// Three anti-squeeze gates, each pass, fail or unknown, and unknown is never
// a pass:
//   1. Perp venue liquidity   a verified Hyperliquid perp with 24-hour notional
//                             volume of at least $5M and an impact round trip
//                             of at most 1.0%.
//   2. Funding carry cap      annualized short funding carry strictly better
//                             than -15% APR; worse is a crowded short.
//   3. Breakdown confirmation at least one deterministic trigger the desk
//                             itself can read: the stored price at or under
//                             the support level the Prosecutor named, a fee or
//                             revenue drop of at least 40% (last 7 completed
//                             days against the 30), or a fresh radar trigger.
// With them, what a SHORT_CANDIDATE must state: an invalidation ceiling above
// the stored price, a concrete breakdown catalyst, and at least one of the
// four Prosecutor tests failed in its own block.
//
// Anything short of all of it caps the paper risk to $0 and reads WATCH_ONLY,
// and the model's proposal is kept beside the reason. The amounts are Eric's
// sizing rules frozen in the ticket: this module never invents one. Paper
// only: nothing here holds a key, signs, or places an order.

const P = require('./perp-physics');

const VERSION = 'cr-short-gate@1';
const EVIDENCE_VERSION = 'cr.short-evidence.v1';
const SNAPSHOT_VERSION = 'cr.perp-snapshot.v1';
const TRIGGER_FORMAT = 'cr.radar-trigger.v1';
const SHORT = 'SHORT_CANDIDATE';
const TESTS = ['mercenary_emissions', 'tax_revenue', 'exit_slippage', 'unverified_claims'];
const WINDOW_DAYS = 30;
const RECENT_DAYS = 7;
const DAY_MS = 86400000;
// Where a local desk keeps the radar's readings (derived and refetchable).
const PERP_SNAPSHOT_REL = 'market-data/radar/perp-latest.json';
const TRIGGERS_REL = 'market-data/radar/triggers.jsonl';
// Eric's short-sleeve rules (2026-12-01), his choices and not universal rules.
const RULES = Object.freeze({
  ...P.THRESHOLDS,
  fee_drop_min_pct: 40,
  // A perp reading older than this when the packet is captured is no reading.
  perp_fresh_minutes: 90,
  // The perp's oracle price against the desk's stored price for the verified
  // token: a ticker match alone never verifies a perp.
  identity_price_tolerance_pct: 10,
  radar_trigger_fresh_hours: 24,
  min_catalyst_chars: 20,
});

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const round = (n, dp = 2) => (isNum(n) ? Math.round(n * 10 ** dp) / 10 ** dp : null);
const str = (v, max) => (typeof v === 'string' ? v.replace(/\r\n/g, '\n').trim().slice(0, max) : '');
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);

// ---------------------------------------------------------------------------
// Fees: the last 7 completed days against the 30

// The 30 completed UTC days before the day `now` falls in, oldest first (the
// same window core/fundamentals.js reads).
function windowDates(now) {
  const today = Math.floor(now / DAY_MS) * DAY_MS;
  const out = [];
  for (let i = WINDOW_DAYS; i >= 1; i--) out.push(dayOf(today - i * DAY_MS));
  return out;
}

// DefiLlama's totalDataChart ([[unix seconds at a UTC day start, value], ...])
// as date -> value. A row that is not a whole day or not a finite number is
// left out; a day reported twice with different values is left out.
function chartToDaily(chart) {
  const daily = {};
  const conflicting = new Set();
  let ignored = 0;
  for (const row of Array.isArray(chart) ? chart : []) {
    if (!Array.isArray(row) || row.length < 2 || !Number.isInteger(row[0]) || row[0] % 86400 !== 0 || !isNum(row[1])) { ignored += 1; continue; }
    const date = dayOf(row[0] * 1000);
    if (conflicting.has(date)) continue;
    if (Object.prototype.hasOwnProperty.call(daily, date) && daily[date] !== row[1]) { conflicting.add(date); delete daily[date]; continue; }
    daily[date] = row[1];
  }
  return { daily, ignored, conflicting: [...conflicting].sort() };
}

// The drop of the last 7 completed days' daily average against the 30 days'.
// Known only when every one of the 30 days was reported and their total is
// positive; a missing day is never filled and never read as zero.
function feeTrend(daily, dates) {
  const base = { status: 'unknown', total_7d_usd: null, total_30d_usd: null, daily_avg_7d_usd: null, daily_avg_30d_usd: null, drop_pct: null, window: dates && dates.length ? { start: dates[0], end: dates[dates.length - 1] } : null, observed_days: 0, reason: null };
  if (!Array.isArray(dates) || dates.length !== WINDOW_DAYS) return { ...base, reason: `The window is not ${WINDOW_DAYS} days.` };
  const d = daily && typeof daily === 'object' ? daily : {};
  const have = dates.filter((x) => isNum(d[x]));
  base.observed_days = have.length;
  if (have.length !== WINDOW_DAYS) return { ...base, reason: `Only ${have.length} of the ${WINDOW_DAYS} completed days were reported, so no trend is read.` };
  const sum = (xs) => xs.reduce((s, x) => s + d[x], 0);
  const total30 = sum(dates);
  const total7 = sum(dates.slice(-RECENT_DAYS));
  if (!(total30 > 0)) return { ...base, total_7d_usd: round(total7), total_30d_usd: round(total30), reason: 'The 30-day total is not positive, so a drop cannot be measured.' };
  const avg7 = total7 / RECENT_DAYS;
  const avg30 = total30 / WINDOW_DAYS;
  return { ...base, status: 'known', total_7d_usd: round(total7), total_30d_usd: round(total30), daily_avg_7d_usd: round(avg7), daily_avg_30d_usd: round(avg30), drop_pct: round((1 - avg7 / avg30) * 100) };
}

// The trend of each metric in the desk's own stored DefiLlama snapshot
// (core/fundamentals.js): fees and revenue, from their reported days.
function feeTrendsOfSnapshot(snapshot) {
  if (!snapshot || !snapshot.metrics || !snapshot.window) return { state: 'unavailable', reason: 'No DefiLlama series is stored for this project.', fees: null, revenue: null };
  const out = { state: 'read', reason: null, fetched_at: snapshot.fetched_at || null };
  for (const key of ['fees', 'revenue']) {
    const m = snapshot.metrics[key];
    const dates = m && m.daily ? windowDatesBetween(snapshot.window.start, snapshot.window.end) : null;
    out[key] = m && m.status === 'complete' && dates ? feeTrend(m.daily, dates) : { status: 'unknown', drop_pct: null, reason: m ? `DefiLlama's ${key} series is ${m.status}, not complete.` : `No ${key} series.` };
  }
  return out;
}

function windowDatesBetween(start, end) {
  const a = Date.parse(`${start}T00:00:00Z`);
  const z = Date.parse(`${end}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(z) || z < a) return null;
  const out = [];
  for (let t = a; t <= z; t += DAY_MS) out.push(dayOf(t));
  return out;
}

// ---------------------------------------------------------------------------
// The evidence a ticket freezes

// A stored price as the gate may use it: fresh, stale or none.
function priceReading(market, now, staleMinutes) {
  if (!market || !isNum(market.price_usd) || !(market.price_usd > 0)) return { status: 'none', price_usd: null, as_of: null, age_minutes: null };
  const at = Date.parse(market.as_of);
  const age = Number.isFinite(at) ? Math.max(0, Math.round((now - at) / 60000)) : null;
  return { status: age !== null && age <= staleMinutes ? 'fresh' : 'stale', price_usd: market.price_usd, as_of: market.as_of || null, age_minutes: age };
}

// The perp for a project's ticker, from a stored venue snapshot. Verified only
// when the snapshot is fresh, one live listing carries the ticker and its
// oracle price agrees with the desk's own fresh stored price for the token.
function perpEvidence({ symbol, snapshot, price, now, rules = RULES }) {
  const base = { venue: P.VENUE, state: 'unavailable', reason: null, coin: null, fetched_at: null, age_minutes: null, reading: null, identity: null };
  if (!snapshot || snapshot.schema_version !== SNAPSHOT_VERSION || !Array.isArray(snapshot.assets)) return { ...base, reason: 'No perp reading is stored on this desk.' };
  const at = Date.parse(snapshot.fetched_at);
  const age = Number.isFinite(at) ? Math.round((now - at) / 60000) : null;
  const stamped = { ...base, fetched_at: snapshot.fetched_at || null, age_minutes: age };
  if (age === null || age < -5 || age > rules.perp_fresh_minutes) return { ...stamped, state: 'stale', reason: `The stored perp reading is ${age === null ? 'of unknown age' : age < 0 ? 'dated after this ticket' : `${age} min old`}, past the ${rules.perp_fresh_minutes}-minute limit.` };
  const found = P.findCoin(snapshot.assets, symbol);
  if (!found.asset) return { ...stamped, state: 'not_listed', reason: `Hyperliquid lists no perp for this ticker (${found.reason}${found.lead ? `; ${found.lead}` : ''}).` };
  const a = found.asset;
  const spread = P.impactSpreadPct(a);
  const carry = P.shortCarryAprPct(a);
  const reading = { coin: a.coin, listed: a.listed !== false, mark_px: a.mark_px, oracle_px: a.oracle_px, day_ntl_vlm_usd: a.day_ntl_vlm_usd, impact_bid_px: a.impact_bid_px, impact_ask_px: a.impact_ask_px, impact_spread_pct: P.round(spread), funding_hourly: a.funding_hourly, short_carry_apr_pct: P.round(carry, 2), open_interest_usd: isNum(a.open_interest_usd) ? Math.round(a.open_interest_usd) : null, premium: a.premium, unknown: a.unknown || [] };
  const withReading = { ...stamped, coin: a.coin, reading };
  const idBase = { basis: 'ticker and price agreement', symbol: typeof symbol === 'string' ? symbol : null, perp_oracle_px: a.oracle_px, desk_price_usd: price ? price.price_usd : null, desk_price_as_of: price ? price.as_of : null, tolerance_pct: rules.identity_price_tolerance_pct, diff_pct: null, agrees: null };
  if (a.listed === false) return { ...withReading, state: 'not_listed', reason: `${a.coin} is delisted on Hyperliquid.`, identity: idBase };
  if (a.oracle_px === null) return { ...withReading, state: 'unverified', reason: 'The venue sent no oracle price, so the ticker match could not be checked.', identity: idBase };
  if (!price || price.status !== 'fresh') return { ...withReading, state: 'unverified', reason: `The ticker match could not be checked: ${!price || price.status === 'none' ? 'no stored price for this token' : `the stored price is ${price.age_minutes === null ? 'of unknown age' : `${price.age_minutes} min old`}`}.`, identity: idBase };
  const diff = (Math.abs(a.oracle_px - price.price_usd) / price.price_usd) * 100;
  const agrees = diff <= rules.identity_price_tolerance_pct;
  const identity = { ...idBase, diff_pct: round(diff), agrees };
  if (!agrees) return { ...withReading, state: 'unverified', reason: `The perp's oracle price ($${a.oracle_px}) is ${round(diff)}% from the desk's stored price ($${price.price_usd}), over ${rules.identity_price_tolerance_pct}%: it may be another token under the same ticker.`, identity };
  return { ...withReading, state: 'verified', identity };
}

// The newest radar trigger record for a coin, when it is recent enough.
function radarEvidence({ records, coin, now, rules = RULES }) {
  if (!coin) return { state: 'none', reason: 'No verified perp, so no radar trigger is read.', record: null };
  const mine = (Array.isArray(records) ? records : []).filter((r) => r && r.schema_version === TRIGGER_FORMAT && r.coin === coin && Number.isFinite(Date.parse(r.at)));
  if (!mine.length) return { state: 'none', reason: `No radar trigger on file for ${coin}.`, record: null };
  const last = mine.sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).pop();
  const ageHours = (now - Date.parse(last.at)) / 3600000;
  const record = { at: last.at, scan_id: last.scan_id || null, triggers: (Array.isArray(last.triggers) ? last.triggers : []).map((t) => ({ id: t.id, kind: t.kind || null, words: typeof t.words === 'string' ? t.words.slice(0, 300) : null })) };
  if (ageHours < -0.1 || ageHours > rules.radar_trigger_fresh_hours) return { state: 'stale', reason: `The latest radar trigger for ${coin} is ${Math.round(ageHours)} h old, past ${rules.radar_trigger_fresh_hours} h.`, record };
  if (!record.triggers.length) return { state: 'none', reason: `The latest radar record for ${coin} carries no trigger.`, record };
  return { state: 'fresh', reason: null, record };
}

// ---------------------------------------------------------------------------
// What the Prosecutor wrote

// proposal.short, normalized. Nothing is completed or guessed: a field that
// does not read is kept as unknown and named.
function normalizeShort(raw) {
  const errors = [];
  const s = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
  if (!s) return { short: null, errors: ['proposal.short is missing: a SHORT_CANDIDATE states its invalidation ceiling, its breakdown catalyst and the tests it failed.'] };
  const pos = (v, what) => {
    if (v === null || v === undefined || v === '') return null;
    if (isNum(v) && v > 0) return v;
    errors.push(`${what} is not a positive number; kept as unknown.`);
    return null;
  };
  const failed = [];
  for (const t of Array.isArray(s.failed_checks) ? s.failed_checks.slice(0, 12) : []) {
    if (TESTS.includes(t)) { if (!failed.includes(t)) failed.push(t); } else errors.push(`proposal.short.failed_checks names ${JSON.stringify(String(t).slice(0, 40))}, which is not one of the four tests; left out.`);
  }
  const pair = s.pair && typeof s.pair === 'object' && s.pair.benchmark === 'BTC' ? { benchmark: 'BTC' } : null;
  if (s.pair && !pair) errors.push('proposal.short.pair names a benchmark other than BTC; not used.');
  const short = {
    invalidation_ceiling_usd: pos(s.invalidation_ceiling_usd, 'proposal.short.invalidation_ceiling_usd'),
    breakdown_catalyst: str(s.breakdown_catalyst, 800),
    failed_checks: failed,
    breakdown_trigger_price_usd: pos(s.breakdown_trigger_price_usd, 'proposal.short.breakdown_trigger_price_usd'),
    downside_target_usd: pos(s.downside_target_usd, 'proposal.short.downside_target_usd'),
    pair,
    basis: str(s.basis, 600),
  };
  return { short, errors };
}

// ---------------------------------------------------------------------------
// The gate

const usd = (n) => `$${Number(n).toLocaleString('en-US')}`;

function perpWords(perp) {
  return perp.reason || { unavailable: 'No perp reading is stored on this desk.', stale: 'The stored perp reading is too old.', not_listed: 'Hyperliquid lists no perp for this ticker.', unverified: 'The perp could not be verified as this token.' }[perp.state] || 'No verified perp reading.';
}

// short: normalizeShort's result. prosecution: the block's normalized
// prosecution. evidence: the packet's short_sleeve section. price: the stored
// price now (priceReading). sizing: the ticket's frozen sizing.
function shortGate({ short, prosecution, evidence, price, sizing, rules = RULES }) {
  const ev = evidence && typeof evidence === 'object' ? evidence : {};
  const perp = ev.perp && typeof ev.perp === 'object' ? ev.perp : { state: 'unavailable', reason: 'The ticket\'s packet carried no perp reading.' };
  const verified = perp.state === 'verified' && perp.reading;
  const asset = verified ? { coin: perp.coin, listed: true, ...perp.reading } : null;
  const s = short || { invalidation_ceiling_usd: null, breakdown_catalyst: '', failed_checks: [], breakdown_trigger_price_usd: null, downside_target_usd: null, pair: null, basis: '' };
  const tests = (prosecution && prosecution.tests) || {};

  // What the proposal must state.
  const req = {};
  if (!short) req.invalidation_ceiling = { status: 'fail', words: 'The proposal carries no short block.' };
  else if (s.invalidation_ceiling_usd === null) req.invalidation_ceiling = { status: 'fail', ceiling_usd: null, words: 'No invalidation ceiling: the price above which the short is wrong.' };
  else if (!price || price.status !== 'fresh') req.invalidation_ceiling = { status: 'unknown', ceiling_usd: s.invalidation_ceiling_usd, price_usd: price ? price.price_usd : null, price_as_of: price ? price.as_of : null, words: `The invalidation ceiling ${usd(s.invalidation_ceiling_usd)} could not be checked against the market: ${!price || price.status === 'none' ? 'no stored price' : `the stored price is ${price.age_minutes === null ? 'of unknown age' : `${price.age_minutes} min old`}`}.` };
  else if (!(s.invalidation_ceiling_usd > price.price_usd)) req.invalidation_ceiling = { status: 'fail', ceiling_usd: s.invalidation_ceiling_usd, price_usd: price.price_usd, price_as_of: price.as_of, words: `The invalidation ceiling ${usd(s.invalidation_ceiling_usd)} is not above the stored price ${usd(price.price_usd)}: the short would be invalidated the moment it is saved.` };
  else req.invalidation_ceiling = { status: 'pass', ceiling_usd: s.invalidation_ceiling_usd, price_usd: price.price_usd, price_as_of: price.as_of, distance_pct: round(((s.invalidation_ceiling_usd - price.price_usd) / price.price_usd) * 100), words: null };
  req.breakdown_catalyst = s.breakdown_catalyst.length >= rules.min_catalyst_chars ? { status: 'pass', words: null } : { status: 'fail', words: 'No concrete breakdown catalyst is stated.' };
  const notFailed = s.failed_checks.filter((t) => !(tests[t] && tests[t].result === 'fail'));
  if (!s.failed_checks.length) req.failed_structural_check = { status: 'fail', failed: [], words: 'None of the four Prosecutor tests is named as failed.' };
  else if (notFailed.length) req.failed_structural_check = { status: 'fail', failed: s.failed_checks, words: `The proposal names ${notFailed.join(', ')} as failed, but its own test result is ${notFailed.map((t) => (tests[t] && tests[t].result) || 'missing').join(', ')}.` };
  else req.failed_structural_check = { status: 'pass', failed: s.failed_checks, words: null };
  const verdict = prosecution ? prosecution.verdict : null;
  req.verdict = verdict === 'fatal_flaw' || verdict === 'thesis_damaged' ? { status: 'pass', verdict, words: null } : { status: 'fail', verdict: verdict || null, words: `A short against a thesis the prosecution reads as ${verdict || 'unjudged'} contradicts itself.` };

  // Gate 1 and 2: the verified perp's own readings.
  const g1 = verified ? P.liquidityCheck(asset, rules) : { id: 'perp_liquidity', status: perp.state === 'not_listed' ? 'fail' : 'unknown', day_ntl_vlm_usd: null, impact_spread_pct: null, min_day_ntl_vlm_usd: rules.min_day_ntl_vlm_usd, max_impact_spread_pct: rules.max_impact_spread_pct, reasons: [perpWords(perp)] };
  g1.perp_state = perp.state;
  const g2 = verified ? P.carryCheck(asset, rules) : { id: 'funding_carry', status: 'unknown', funding_hourly: null, short_carry_apr_pct: null, min_short_carry_apr_pct: rules.min_short_carry_apr_pct, reasons: ['No verified perp reading, so the funding carry is unknown.'] };

  // Gate 3: one deterministic breakdown trigger.
  const triggers = [];
  const level = s.breakdown_trigger_price_usd;
  if (level === null) triggers.push({ id: 'price_below_trigger', status: 'not_named', words: 'The Prosecutor named no support level.' });
  else if (!price || price.status !== 'fresh') triggers.push({ id: 'price_below_trigger', status: 'unknown', level_usd: level, words: `No fresh stored price to read against the support level ${usd(level)}.` });
  else if (price.price_usd <= level) triggers.push({ id: 'price_below_trigger', status: 'confirmed', level_usd: level, price_usd: price.price_usd, price_as_of: price.as_of, words: `The stored price ${usd(price.price_usd)} is at or under the support level ${usd(level)}.` });
  else triggers.push({ id: 'price_below_trigger', status: 'not_confirmed', level_usd: level, price_usd: price.price_usd, price_as_of: price.as_of, words: `The stored price ${usd(price.price_usd)} is still above the support level ${usd(level)}.` });
  const ft = ev.fee_trend && typeof ev.fee_trend === 'object' ? ev.fee_trend : { state: 'unavailable', reason: 'The packet carried no fee trend.' };
  for (const key of ['fees', 'revenue']) {
    const m = ft[key];
    if (!m || m.status !== 'known') triggers.push({ id: 'fee_drop', metric: key, status: 'unknown', words: (m && m.reason) || ft.reason || `No ${key} trend.` });
    else if (m.drop_pct >= rules.fee_drop_min_pct) triggers.push({ id: 'fee_drop', metric: key, status: 'confirmed', drop_pct: m.drop_pct, words: `DefiLlama ${key}: the last 7 completed days average ${m.drop_pct}% under the 30-day average (${usd(m.daily_avg_7d_usd)} a day against ${usd(m.daily_avg_30d_usd)}).` });
    else triggers.push({ id: 'fee_drop', metric: key, status: 'not_confirmed', drop_pct: m.drop_pct, words: `DefiLlama ${key}: a ${m.drop_pct}% drop, under ${rules.fee_drop_min_pct}%.` });
  }
  const radar = ev.radar && typeof ev.radar === 'object' ? ev.radar : { state: 'none', reason: 'The packet carried no radar reading.' };
  if (radar.state === 'fresh' && verified) triggers.push({ id: 'radar_trigger', status: 'confirmed', at: radar.record.at, triggers: radar.record.triggers.map((t) => t.id), words: `The Tier-0 radar recorded ${radar.record.triggers.map((t) => t.id).join(', ')} for ${perp.coin} at ${radar.record.at}.` });
  else triggers.push({ id: 'radar_trigger', status: radar.state === 'stale' ? 'unknown' : 'not_confirmed', words: radar.state === 'fresh' ? 'A radar trigger is on file, but the perp is not verified as this token.' : radar.reason || 'No radar trigger on file.' });
  // A supply or liquidity-pool event needs a source the desk can read by
  // itself. None is wired to the sleeve yet, so it is unknown, never assumed.
  const lp = ev.supply_lp_event && typeof ev.supply_lp_event === 'object' ? ev.supply_lp_event : { status: 'unknown', reason: 'No supply or liquidity-pool event source is read by the short sleeve yet.' };
  triggers.push({ id: 'supply_lp_event', status: lp.status === 'confirmed' ? 'confirmed' : 'unknown', words: lp.reason || null });
  const confirmed = triggers.filter((t) => t.status === 'confirmed');
  const unknown = triggers.filter((t) => t.status === 'unknown');
  const g3 = { id: 'breakdown_confirmation', status: confirmed.length ? 'pass' : unknown.length ? 'unknown' : 'fail', confirmed: confirmed.map((t) => (t.metric ? `${t.id}:${t.metric}` : t.id)), triggers, reasons: confirmed.length ? [] : [`No breakdown trigger is confirmed${unknown.length ? ` (${unknown.length} could not be read)` : ''}.`] };

  const reasons = [];
  for (const [k, r] of Object.entries(req)) if (r.status !== 'pass') reasons.push(r.words || `${k} is ${r.status}.`);
  if (g1.status !== 'pass') reasons.push(`Gate 1, perp liquidity (${g1.status}): ${g1.reasons.join(' ')}`);
  if (g2.status !== 'pass') reasons.push(`Gate 2, funding carry (${g2.status}): ${g2.reasons.join(' ')}`);
  if (g3.status !== 'pass') reasons.push(`Gate 3, breakdown confirmation (${g3.status}): ${g3.reasons.join(' ')}`);
  const allowed = reasons.length === 0;
  const standard = sizing && isNum(sizing.standard_risk_usd) ? sizing.standard_risk_usd : null;
  const starter = sizing && isNum(sizing.starter_risk_usd) ? sizing.starter_risk_usd : null;
  if (allowed && standard === null) reasons.push('The ticket froze no standard risk, so no amount can be suggested.');
  const risk = allowed && standard !== null;
  return {
    version: VERSION,
    paper_only: true,
    proposal_type: risk ? SHORT : 'WATCH_ONLY',
    // What the model proposed, kept as written beside what the desk computed.
    model_proposal: { proposal_type: SHORT, ...s },
    requirements: req,
    gates: { perp_liquidity: g1, funding_carry: g2, breakdown_confirmation: g3 },
    risk_allowed: risk,
    suggested_risk_usd: risk ? standard : 0,
    starter_risk_usd: starter,
    capped: risk ? null : { from: SHORT, to: 'WATCH_ONLY', risk_usd: 0, reason: reasons.join(' '), reasons },
    rules: { ...rules },
    note: 'A paper short on the desk\'s shadow book only. The desk suggests the amount from Eric\'s sizing rules; he approves, halves or leaves it. Nothing here places an order.',
  };
}

module.exports = { VERSION, EVIDENCE_VERSION, SNAPSHOT_VERSION, TRIGGER_FORMAT, SHORT, TESTS, RULES, WINDOW_DAYS, RECENT_DAYS, PERP_SNAPSHOT_REL, TRIGGERS_REL, windowDates, windowDatesBetween, chartToDaily, feeTrend, feeTrendsOfSnapshot, priceReading, perpEvidence, radarEvidence, normalizeShort, shortGate };
