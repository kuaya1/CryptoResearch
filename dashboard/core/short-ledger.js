'use strict';
// The shadow short book (cr-shadow-short@1, 2026-12-01): paper accounting for
// the SHORT_CANDIDATE sleeve. An isolated ledger of its own:
//
//   paper/shorts/ledger.jsonl    append-only events: open, mark, close, void
//
// It is not the PM Cohort book (core/paper.js) and not the trader's Paper Book
// (core/paper-trader.js), calls neither and changes neither: both are long
// only and protected (docs/CONSTITUTION.md, Invariant 3). Nothing here holds a
// key, signs, reaches a network or places an order.
//
// What the book refuses to take from its caller:
//   the risk      read from the saved ticket receipt's own short gate
//                 (desk.short), recomputed against its pinned frozen packet:
//                 approve is the amount the gate suggested, halve the starter
//                 tranche, and a receipt whose gate capped the short to $0
//                 opens nothing
//   the prices    read from the desk's stored perp snapshot
//                 (market-data/radar/perp-latest.json), only while it is fresh
//   the rules     Eric's (settings tickets.short_sleeve.book): the fee, the
//                 slippage, the minimum stop distance and the notional cap.
//                 None has a default: unset, nothing opens.
//
// The arithmetic (Invariant 2), in exact decimals (core/decimal.js):
//   entry fill    = entry x (1 - slippage)          a short sells lower
//   stop fill     = ceiling x (1 + slippage)        and buys back higher
//   loss per unit = stop fill - entry fill + fee(entry fill) + fee(stop fill)
//   quantity      = risk / loss per unit, capped so quantity x entry fill
//                   stays within the notional cap
//   P&L           = (entry fill - exit) x quantity - fees + funding known
// A ceiling closer to the entry than the minimum stop distance is refused, so
// a razor-thin stop cannot inflate the position. The stop is the invalidation
// ceiling: a reading at or above it closes the short at the stop fill, and
// when one reading shows both the stop and the target, the stop is taken.
//
// Funding is counted only for hours a reading covers; the rest are recorded
// as unknown hours and the P&L says its funding is incomplete. An optional BTC
// pair reads the same short against a long BTC leg of beta x notional, only
// when Eric set a beta: none is estimated here.

const D = require('./decimal');
const { runOp, OpError } = require('./ops');
const { readJson } = require('./fsx');
const { isProjectId } = require('./ids');
const SG = require('./short-gate');

const VERSION = 'cr-shadow-short@1';
const EVENT_FORMAT = 'cr.shadow-short-event.v1';
const LEDGER_REL = 'paper/shorts/ledger.jsonl';
const RECEIPT_RE = /^tr_\d{4}-\d{2}-\d{2}T\d{6}Z_[a-z2-9]{5}$/;
const POSITION_RE = /^ss_[0-9a-f]{16}$/;
const HOUR = 3600000;
// The book's own limits (2026-12-01), Eric's to change.
const LIMITS = Object.freeze({
  // A short is opened only this long after its ticket was saved: the gate's
  // readings are of then.
  open_within_hours: 72,
  // Funding is paid by the hour at that hour's rate. One reading covers at
  // most this much of the time since the reading before it.
  funding_cover_hours: 1.5,
});
const RULE_FIELDS = ['fee_bps', 'slippage_bps', 'stop_min_pct', 'max_notional_usd'];
const RULE_BOUNDS = { fee_bps: [0, 100], slippage_bps: [0, 500], stop_min_pct: [0.1, 100], max_notional_usd: [1, 1e9] };

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const iso = (ms) => new Date(ms).toISOString();
const dec = (v, label) => D.parse(typeof v === 'number' ? String(v) : v, { round: true, label }).value;
const TEN_K = D.of('10000');
const HUNDRED = D.of('100');
const bps = (n) => D.div(dec(n, 'bps'), TEN_K);
const s = (v) => (v === null || v === undefined ? null : D.toString(v));

// ---------------------------------------------------------------------------
// Eric's rules

function rulesOf(ws) {
  const b = (ws.settings && ws.settings.tickets && ws.settings.tickets.short_sleeve && ws.settings.tickets.short_sleeve.book) || {};
  const rules = {};
  const missing = [];
  for (const f of RULE_FIELDS) {
    const [lo, hi] = RULE_BOUNDS[f];
    if (isNum(b[f]) && b[f] >= lo && b[f] <= hi) rules[f] = b[f];
    else missing.push(f);
  }
  // Optional: the beta of the BTC pair leg. Unset, no hedge leg is sized.
  rules.pair_beta = isNum(b.pair_beta) && b.pair_beta > 0 && b.pair_beta <= 5 ? b.pair_beta : null;
  return { ok: missing.length === 0, rules, missing };
}

// ---------------------------------------------------------------------------
// The arithmetic (pure)

// The size of a short from its risk: decimal strings in, decimal strings out.
function sizeShort({ risk_usd: risk, entry_px: entry, ceiling_px: ceiling, rules }) {
  const R = dec(risk, 'risk_usd');
  const E = dec(entry, 'entry_px');
  const C = dec(ceiling, 'ceiling_px');
  if (D.cmp(R, 0n) <= 0) throw new OpError('REFUSED', 'No risk to size: the short sleeve suggested none.');
  if (D.cmp(E, 0n) <= 0 || D.cmp(C, 0n) <= 0) throw new OpError('INVALID', 'The entry and the ceiling are positive prices.');
  if (D.cmp(C, E) <= 0) throw new OpError('REFUSED', `Not opened: the invalidation ceiling $${s(C)} is not above the entry $${s(E)}. The short would be stopped the moment it opened.`, { reason: 'CEILING_NOT_ABOVE_ENTRY' });
  const distPct = D.mul(D.div(D.sub(C, E), E), HUNDRED);
  if (D.cmp(distPct, dec(rules.stop_min_pct, 'stop_min_pct')) < 0) throw new OpError('REFUSED', `Not opened: the ceiling is ${D.toNumber(distPct).toFixed(2)}% above the entry, under your ${rules.stop_min_pct}% minimum stop distance. A stop that thin would inflate the position.`, { reason: 'STOP_TOO_TIGHT' });
  const slip = bps(rules.slippage_bps);
  const fee = bps(rules.fee_bps);
  const entryFill = D.mul(E, D.sub(D.ONE, slip));
  const stopFill = D.mul(C, D.add(D.ONE, slip));
  const perUnit = D.add(D.sub(stopFill, entryFill), D.add(D.mul(entryFill, fee), D.mul(stopFill, fee)));
  const byRisk = D.div(R, perUnit);
  const byCap = D.div(dec(rules.max_notional_usd, 'max_notional_usd'), entryFill);
  const capped = D.cmp(byCap, byRisk) < 0;
  const qty = capped ? byCap : byRisk;
  return {
    quantity: s(qty),
    entry_fill_px: s(entryFill),
    stop_fill_px: s(stopFill),
    per_unit_loss_usd: s(perUnit),
    notional_usd: s(D.mul(qty, entryFill)),
    risk_at_stop_usd: s(D.mul(qty, perUnit)),
    stop_distance_pct: s(distPct),
    capped_by_notional: capped,
  };
}

// A short's P&L at an exit price: price, both fees, and the funding known so
// far (positive is received).
function pnlOf({ quantity, entry_fill_px: entryFill, exit_px: exit, fee_bps: feeBps, funding_usd: funding = '0' }) {
  const q = dec(quantity, 'quantity');
  const e = dec(entryFill, 'entry_fill_px');
  const x = dec(exit, 'exit_px');
  const fee = bps(feeBps);
  const price = D.mul(D.sub(e, x), q);
  const fees = D.add(D.mul(D.mul(q, e), fee), D.mul(D.mul(q, x), fee));
  const f = dec(funding, 'funding_usd');
  return { price_pnl_usd: s(price), fees_usd: s(fees), funding_usd: s(f), pnl_usd: s(D.add(D.sub(price, fees), f)) };
}

// The BTC pair: the short beside a long BTC leg of beta x the short's
// notional, fees on the leg at the same rate. Unknown without a beta or
// without both BTC prices; a beta is never assumed.
function pairOf({ short_pnl_usd: shortPnl, notional_usd: notional, beta, btc_entry_px: btc0, btc_px: btc1, fee_bps: feeBps }) {
  if (beta === null || beta === undefined) return { status: 'unknown', reason: 'No pair beta is set (settings tickets.short_sleeve.book.pair_beta), so no BTC leg is sized.', btc_leg_pnl_usd: null, pair_pnl_usd: null };
  if (btc0 === null || btc0 === undefined || btc1 === null || btc1 === undefined) return { status: 'unknown', reason: 'The BTC price at the open or now is not on file.', btc_leg_pnl_usd: null, pair_pnl_usd: null };
  const leg = D.mul(dec(notional, 'notional_usd'), dec(beta, 'beta'));
  const b0 = dec(btc0, 'btc_entry_px');
  const b1 = dec(btc1, 'btc_px');
  const fee = bps(feeBps);
  const gross = D.mul(leg, D.sub(D.div(b1, b0), D.ONE));
  const fees = D.add(D.mul(leg, fee), D.mul(D.mul(leg, D.div(b1, b0)), fee));
  const legPnl = D.sub(gross, fees);
  return { status: 'known', reason: null, beta, hedge_notional_usd: s(leg), btc_leg_pnl_usd: s(legPnl), pair_pnl_usd: s(D.add(dec(shortPnl, 'short_pnl_usd'), legPnl)) };
}

// ---------------------------------------------------------------------------
// The ledger

function readLines(ws) {
  let text;
  try { text = require('fs').readFileSync(ws.abs(LEDGER_REL), 'utf8'); } catch (err) { if (err && err.code === 'ENOENT') return []; throw err; }
  const out = [];
  text.split('\n').forEach((line, i) => {
    if (!line.trim()) return;
    let e;
    try { e = JSON.parse(line); } catch (_) { throw new OpError('INTEGRITY', `${LEDGER_REL} line ${i + 1} does not read. The shadow short book is not changed until it does.`); }
    out.push(e);
  });
  return out;
}

// Every position as its events leave it.
function positionsOf(lines) {
  const by = new Map();
  for (const e of lines) {
    if (!e || e.schema_version !== EVENT_FORMAT) continue;
    if (e.event === 'open') { by.set(e.position_id, { ...e, status: 'open', marks: 0, last_mark: null, funding_usd: '0', funding_unknown_hours: 0, funding_through: e.opened_at, closed: null, voided: null }); continue; }
    const p = by.get(e.position_id);
    if (!p || p.status !== 'open') continue;
    if (e.event === 'mark') {
      p.marks += 1;
      p.last_mark = { at: e.at, last_px: e.last_px, high_px: e.high_px, low_px: e.low_px, btc_px: e.btc_px === undefined ? null : e.btc_px };
      p.funding_usd = e.funding_usd_total;
      p.funding_unknown_hours = e.funding_unknown_hours_total;
      p.funding_through = e.at;
    } else if (e.event === 'close') {
      p.status = 'closed';
      p.funding_usd = e.funding_usd_total === undefined ? p.funding_usd : e.funding_usd_total;
      p.funding_unknown_hours = e.funding_unknown_hours_total === undefined ? p.funding_unknown_hours : e.funding_unknown_hours_total;
      p.closed = { at: e.at, reason: e.reason, exit_px: e.exit_px, btc_px: e.btc_px === undefined ? null : e.btc_px };
    } else if (e.event === 'void') {
      p.status = 'void';
      p.voided = { at: e.at, reason: e.reason || null };
    }
  }
  return by;
}

function append(ws, summary, build) {
  return runOp(ws, { type: 'shadow_short', summary }, (op) => {
    const cur = op.readText(LEDGER_REL, '');
    const lines = cur.split('\n').filter(Boolean).map((l, i) => { try { return JSON.parse(l); } catch (_) { throw new OpError('INTEGRITY', `${LEDGER_REL} line ${i + 1} does not read. Nothing was written.`); } });
    const out = build(lines);
    const events = out.events || [];
    if (events.length) op.write(LEDGER_REL, `${cur}${cur && !cur.endsWith('\n') ? '\n' : ''}${events.map((e) => JSON.stringify(e)).join('\n')}\n`);
    return out.result;
  });
}

// A restored copy on hold funds nothing and applies no hour; this book holds
// with it. Taking exposure off (void) is still allowed.
function assertNotHeld(ws) {
  let hold;
  try { hold = require('./research').restoredHold(ws); } catch (_) { hold = { unreadable: true }; }
  if (hold) throw new OpError('RESTORE_HELD', 'This is a restored copy on hold: the shadow short book opens, marks and closes nothing until it is released.');
}

// ---------------------------------------------------------------------------
// What the book reads for itself

// The stored perp snapshot's reading for a coin, only while it is fresh.
function venueReading(ws, coin, now) {
  const snap = require('./radar-store').readSnapshot(ws);
  if (!snap) return { ok: false, reason: 'No perp reading is stored on this desk.' };
  const at = Date.parse(snap.fetched_at);
  const age = Number.isFinite(at) ? Math.round((now - at) / 60000) : null;
  if (age === null || age < -5 || age > SG.RULES.perp_fresh_minutes) return { ok: false, reason: `The stored perp reading is ${age === null ? 'of unknown age' : `${age} min old`}, past the ${SG.RULES.perp_fresh_minutes}-minute limit.` };
  const a = snap.assets.find((x) => x.coin === coin);
  if (!a || a.listed === false) return { ok: false, reason: `The stored perp reading has no live market for ${coin}.` };
  const btc = snap.assets.find((x) => x.coin === 'BTC');
  return { ok: true, at: snap.fetched_at, asset: a, btc_px: btc && btc.listed !== false && isNum(btc.mark_px) ? btc.mark_px : null };
}

// The receipt's short gate, checked against its pinned frozen packet: the
// gate is recomputed from the packet's evidence and the price the receipt
// recorded, and must suggest what the receipt says.
function grantOf(ws, pid, rid) {
  const receipt = readJson(ws.abs(`projects/${pid}/tickets/receipts/${rid}.json`), null);
  if (!receipt) throw new OpError('NOT_FOUND', `No ticket ${rid} for ${pid}.`);
  const d = receipt.desk || {};
  const sh = d.short;
  if (!sh || d.model_proposal_type !== SG.SHORT) throw new OpError('REFUSED', `Ticket ${rid} did not propose a short: the shadow short book opens only a SHORT_CANDIDATE.`, { reason: 'NOT_A_SHORT' });
  if (sh.version !== SG.VERSION) throw new OpError('REFUSED', `Ticket ${rid} was gated under ${sh.version}, which this book does not read.`, { reason: 'GATE_VERSION' });
  if (!(sh.risk_allowed === true && isNum(sh.suggested_risk_usd) && sh.suggested_risk_usd > 0)) throw new OpError('REFUSED', `Not opened: the short gate suggested no risk on ${rid}${sh.capped && sh.capped.reason ? ` (${sh.capped.reason})` : ''}.`, { reason: 'NO_RISK' });
  let packet;
  try {
    packet = JSON.parse(require('./forensics').verifiedFrozen(ws, receipt.packet && receipt.packet.path, receipt.packet && receipt.packet.sha256, 'The frozen ticket packet'));
  } catch (err) {
    throw new OpError('INTEGRITY', `Not opened: ${String(err && err.message || err).slice(0, 200)}`);
  }
  const ceil = sh.requirements && sh.requirements.invalidation_ceiling;
  const price = ceil && isNum(ceil.price_usd) ? { status: 'fresh', price_usd: ceil.price_usd, as_of: ceil.price_as_of || null, age_minutes: 0 } : null;
  const again = SG.shortGate({ short: receipt.proposal && receipt.proposal.short, prosecution: receipt.prosecution, evidence: packet.short_sleeve || null, price, sizing: d.sizing });
  if (again.suggested_risk_usd !== sh.suggested_risk_usd || again.risk_allowed !== true) throw new OpError('INTEGRITY', `Not opened: the short gate recomputed from ${rid}'s frozen packet suggests $${again.suggested_risk_usd}, not the $${sh.suggested_risk_usd} on the receipt.`, { fields: ['desk.short.suggested_risk_usd'] });
  const perp = packet.short_sleeve && packet.short_sleeve.perp;
  return { receipt, short: sh, proposal: receipt.proposal.short, coin: perp.coin, starter_risk_usd: isNum(sh.starter_risk_usd) ? sh.starter_risk_usd : null };
}

// ---------------------------------------------------------------------------
// Opening

function open(ws, { project_id: pid, receipt_id: rid, action, note = null, request_id: requestId = null, by = null, now = Date.now() }) {
  if (!isProjectId(pid)) throw new OpError('BAD_ID', `Not a project ID: ${JSON.stringify(pid)}`);
  if (!RECEIPT_RE.test(String(rid))) throw new OpError('BAD_ID', 'Name the ticket the short is opened from (its receipt ID).');
  if (!['approve', 'halve'].includes(action)) throw new OpError('INVALID', 'The decision is approve (the suggested paper risk) or halve (the starter tranche).');
  assertNotHeld(ws);
  const r = rulesOf(ws);
  if (!r.ok) throw new OpError('REFUSED', `Not opened: your shadow short book has no ${r.missing.join(', ')} (settings tickets.short_sleeve.book). None has a default.`, { reason: 'RULES_UNSET', missing: r.missing });
  const grant = grantOf(ws, pid, rid);
  const latest = require('./tickets').view(ws, pid, { now }).ticket;
  if (latest && latest.receipt_id !== rid) throw new OpError('NEWER_REPORT', `Not opened: a newer ticket was saved (${latest.receipt_id}). Look at it, then decide that one.`);
  const savedAt = Date.parse(grant.receipt.saved_at);
  if (!Number.isFinite(savedAt) || now - savedAt > LIMITS.open_within_hours * HOUR) throw new OpError('REFUSED', `Not opened: ${rid} was saved ${Number.isFinite(savedAt) ? `${Math.round((now - savedAt) / HOUR)} hours ago` : 'at an unknown time'}, past the ${LIMITS.open_within_hours}-hour limit. Its gate read the market as it was then; open a new ticket.`, { reason: 'EVIDENCE_EXPIRED' });
  const venue = venueReading(ws, grant.coin, now);
  if (!venue.ok) throw new OpError('REFUSED', `Not opened: ${venue.reason} The book takes its entry from the desk's own stored reading, never from its caller.`, { reason: 'NO_ENTRY_PRICE' });
  // A short sells into the bid: the venue's impact bid when it sent one, else its mark.
  const a = venue.asset;
  const entry = isNum(a.impact_bid_px) ? { px: a.impact_bid_px, basis: 'impact_bid' } : isNum(a.mark_px) ? { px: a.mark_px, basis: 'mark' } : null;
  if (!entry) throw new OpError('REFUSED', `Not opened: the stored perp reading for ${grant.coin} has no price.`, { reason: 'NO_ENTRY_PRICE' });
  const risk = action === 'approve' ? grant.short.suggested_risk_usd : Math.min(grant.starter_risk_usd === null ? grant.short.suggested_risk_usd : grant.starter_risk_usd, grant.short.suggested_risk_usd);
  const size = sizeShort({ risk_usd: risk, entry_px: entry.px, ceiling_px: grant.proposal.invalidation_ceiling_usd, rules: r.rules });
  const target = isNum(grant.proposal.downside_target_usd) && grant.proposal.downside_target_usd < entry.px ? grant.proposal.downside_target_usd : null;
  const wantsPair = Boolean(grant.proposal.pair && grant.proposal.pair.benchmark === 'BTC') || r.rules.pair_beta !== null;
  const reqId = typeof requestId === 'string' && /^[A-Za-z0-9_-]{8,80}$/.test(requestId) ? requestId : null;
  const at = iso(now);
  const out = append(ws, `Shadow short ${action} on ${rid} for ${pid}`, (lines) => {
    const positions = [...positionsOf(lines).values()];
    const same = reqId ? positions.find((p) => p.request_id === reqId) : null;
    if (same) return { result: { status: 'unchanged', position: same } };
    const live = positions.find((p) => p.receipt_id === rid && p.status !== 'void');
    if (live) return { result: { status: 'unchanged', position: live } };
    const id = `ss_${require('crypto').createHash('sha256').update(`${pid}:${rid}:${action}:${at}:${lines.length}`).digest('hex').slice(0, 16)}`;
    const event = {
      schema_version: EVENT_FORMAT,
      event: 'open',
      book: VERSION,
      position_id: id,
      project_id: pid,
      receipt_id: rid,
      ticket_id: grant.receipt.ticket_id || null,
      coin: grant.coin,
      side: 'SHORT',
      decision: action,
      risk_usd: String(risk),
      suggested_risk_usd: String(grant.short.suggested_risk_usd),
      entry: { reference_px: String(entry.px), basis: entry.basis, venue_reading_at: venue.at },
      ceiling_px: String(grant.proposal.invalidation_ceiling_usd),
      target_px: target === null ? null : String(target),
      ...size,
      rules: r.rules,
      pair: wantsPair ? { benchmark: 'BTC', beta: r.rules.pair_beta, btc_entry_px: venue.btc_px === null ? null : String(venue.btc_px) } : null,
      gate_version: grant.short.version,
      opened_at: at,
      decided_by: by || ws.actor || null,
      request_id: reqId,
      note: note === null || note === undefined ? null : String(note).slice(0, 1000),
      meaning: 'A paper short on the desk\'s shadow book: it records Eric\'s choice on a SHORT_CANDIDATE ticket and places no order at any venue.',
    };
    return { events: [event], result: { status: 'opened', position: positionsOf([event]).get(id) } };
  });
  return { ...out.result, verified: out.verified !== false };
}

// ---------------------------------------------------------------------------
// Marking and closing

// One reading applied to one open position: funding for the hours it covers,
// then the stop, then the target. Returns the events it makes.
function applyReading(p, reading) {
  const at = Date.parse(reading.at);
  const from = Date.parse(p.funding_through);
  if (!Number.isFinite(at) || !Number.isFinite(from) || at <= from) return [];
  const gapHours = (at - from) / HOUR;
  const covered = Math.min(gapHours, LIMITS.funding_cover_hours);
  const last = reading.last_px;
  let funding = dec(p.funding_usd, 'funding_usd');
  let unknownHours = p.funding_unknown_hours + (gapHours - covered);
  if (isNum(reading.funding_hourly) && isNum(last)) {
    // A positive rate is paid by longs to shorts: the short receives it.
    funding = D.add(funding, D.mul(D.mul(D.mul(dec(p.quantity, 'quantity'), dec(last, 'last_px')), dec(reading.funding_hourly, 'funding_hourly')), dec(covered, 'hours')));
  } else unknownHours += covered;
  unknownHours = Math.round(unknownHours * 1000) / 1000;
  const high = isNum(reading.high_px) ? reading.high_px : last;
  const low = isNum(reading.low_px) ? reading.low_px : last;
  const base = { schema_version: EVENT_FORMAT, position_id: p.position_id, at: reading.at, funding_usd_total: s(funding), funding_unknown_hours_total: unknownHours, btc_px: isNum(reading.btc_px) ? String(reading.btc_px) : null };
  if (!isNum(last)) return [{ ...base, event: 'mark', last_px: null, high_px: null, low_px: null, note: 'The reading carried no price: funding hours counted as unknown, no stop or target read.' }];
  const mark = { ...base, event: 'mark', last_px: String(last), high_px: String(high), low_px: String(low) };
  // The stop first: the worse outcome when a reading shows both.
  if (D.cmp(dec(high, 'high_px'), dec(p.ceiling_px, 'ceiling_px')) >= 0) return [mark, { ...base, event: 'close', reason: 'stopped', exit_px: p.stop_fill_px }];
  if (p.target_px !== null && D.cmp(dec(low, 'low_px'), dec(p.target_px, 'target_px')) <= 0) return [mark, { ...base, event: 'close', reason: 'target', exit_px: s(D.mul(dec(p.target_px, 'target_px'), D.add(D.ONE, bps(p.rules.slippage_bps)))) }];
  return [mark];
}

// Marks every open position from the desk's stored perp snapshot.
function markFromSnapshot(ws, { now = Date.now() } = {}) {
  assertNotHeld(ws);
  const out = append(ws, 'Shadow short marks', (lines) => {
    const open = [...positionsOf(lines).values()].filter((p) => p.status === 'open');
    const events = [];
    const skipped = [];
    for (const p of open) {
      const v = venueReading(ws, p.coin, now);
      if (!v.ok) { skipped.push({ position_id: p.position_id, reason: v.reason }); continue; }
      events.push(...applyReading(p, { at: v.at, last_px: v.asset.mark_px, high_px: v.asset.mark_px, low_px: v.asset.mark_px, funding_hourly: v.asset.funding_hourly, btc_px: v.btc_px }));
    }
    return { events, result: { marked: events.filter((e) => e.event === 'mark').length, closed: events.filter((e) => e.event === 'close').map((e) => ({ position_id: e.position_id, reason: e.reason })), skipped } };
  });
  return { ...out.result, verified: out.verified !== false };
}

// Eric closes a short (manual), or its horizon ends: bought back at the
// stored mark plus slippage.
function close(ws, { position_id: id, reason = 'manual', now = Date.now() }) {
  if (!POSITION_RE.test(String(id))) throw new OpError('BAD_ID', 'Name the shadow short position (ss_...).');
  if (!['manual', 'horizon'].includes(reason)) throw new OpError('INVALID', 'A short is closed by hand (manual) or at its horizon.');
  assertNotHeld(ws);
  const out = append(ws, `Shadow short close ${id}`, (lines) => {
    const p = positionsOf(lines).get(id);
    if (!p) throw new OpError('NOT_FOUND', `No shadow short ${id}.`);
    if (p.status !== 'open') return { result: { status: 'unchanged', position: p } };
    const v = venueReading(ws, p.coin, now);
    if (!v.ok || !isNum(v.asset.mark_px)) throw new OpError('REFUSED', `Not closed: ${v.ok ? `the stored perp reading for ${p.coin} has no price` : v.reason} The book takes its exit from the desk's own stored reading.`, { reason: 'NO_EXIT_PRICE' });
    const marks = applyReading(p, { at: v.at, last_px: v.asset.mark_px, high_px: v.asset.mark_px, low_px: v.asset.mark_px, funding_hourly: v.asset.funding_hourly, btc_px: v.btc_px });
    const stopped = marks.find((e) => e.event === 'close');
    if (stopped) return { events: marks, result: { status: 'closed', reason: stopped.reason } };
    const lastMark = marks.find((e) => e.event === 'mark');
    const event = { schema_version: EVENT_FORMAT, event: 'close', position_id: id, at: iso(now), reason, exit_px: s(D.mul(dec(v.asset.mark_px, 'mark_px'), D.add(D.ONE, bps(p.rules.slippage_bps)))), funding_usd_total: lastMark ? lastMark.funding_usd_total : p.funding_usd, funding_unknown_hours_total: lastMark ? lastMark.funding_unknown_hours_total : p.funding_unknown_hours, btc_px: v.btc_px === null ? null : String(v.btc_px) };
    return { events: [...marks, event], result: { status: 'closed', reason } };
  });
  return { ...out.result, verified: out.verified !== false };
}

// Undo: the position never counts. Allowed on a held copy (it takes exposure off).
function voidPosition(ws, { position_id: id, reason = null, now = Date.now() }) {
  if (!POSITION_RE.test(String(id))) throw new OpError('BAD_ID', 'Name the shadow short position (ss_...).');
  const out = append(ws, `Shadow short void ${id}`, (lines) => {
    const p = positionsOf(lines).get(id);
    if (!p) throw new OpError('NOT_FOUND', `No shadow short ${id}.`);
    if (p.status !== 'open') return { result: { status: 'unchanged', position: p } };
    return { events: [{ schema_version: EVENT_FORMAT, event: 'void', position_id: id, at: iso(now), reason: reason === null ? null : String(reason).slice(0, 300) }], result: { status: 'voided' } };
  });
  return { ...out.result, verified: out.verified !== false };
}

// ---------------------------------------------------------------------------
// Reading (writes nothing)

function valued(p) {
  const exit = p.status === 'closed' ? p.closed.exit_px : p.last_mark ? p.last_mark.last_px : null;
  const btc = p.status === 'closed' ? p.closed.btc_px : p.last_mark ? p.last_mark.btc_px : null;
  const fundingComplete = p.funding_unknown_hours === 0;
  if (exit === null || exit === undefined) return { ...p, pnl: null, pnl_note: 'No reading since the open: the position is not valued.', funding_complete: fundingComplete, pair_result: p.pair ? { status: 'unknown', reason: 'No reading since the open.', btc_leg_pnl_usd: null, pair_pnl_usd: null } : null };
  const pnl = pnlOf({ quantity: p.quantity, entry_fill_px: p.entry_fill_px, exit_px: exit, fee_bps: p.rules.fee_bps, funding_usd: p.funding_usd });
  const r = D.toNumber(D.div(dec(pnl.pnl_usd, 'pnl'), dec(p.risk_usd, 'risk')));
  return {
    ...p,
    pnl: { ...pnl, r_multiple: Math.round(r * 1000) / 1000, kind: p.status === 'closed' ? 'realized' : 'unrealized', at_px: exit },
    pnl_note: fundingComplete ? null : `Funding is unknown for ${p.funding_unknown_hours} hour${p.funding_unknown_hours === 1 ? '' : 's'}: the P&L counts only the funding on record.`,
    funding_complete: fundingComplete,
    pair_result: p.pair ? pairOf({ short_pnl_usd: pnl.pnl_usd, notional_usd: p.notional_usd, beta: p.pair.beta, btc_entry_px: p.pair.btc_entry_px, btc_px: btc, fee_bps: p.rules.fee_bps }) : null,
  };
}

function view(ws) {
  const positions = [...positionsOf(readLines(ws)).values()].map((p) => (p.status === 'void' ? { ...p, pnl: null, pnl_note: 'Voided: it never counts.', funding_complete: null, pair_result: null } : valued(p)));
  const closed = positions.filter((p) => p.status === 'closed' && p.pnl);
  const sum = (ps) => s(ps.reduce((acc, p) => D.add(acc, dec(p.pnl.pnl_usd, 'pnl')), 0n));
  const r = rulesOf(ws);
  return {
    book: VERSION,
    paper_only: true,
    rules: r.rules,
    rules_missing: r.missing,
    limits: { ...LIMITS },
    positions,
    totals: {
      open: positions.filter((p) => p.status === 'open').length,
      closed: closed.length,
      voided: positions.filter((p) => p.status === 'void').length,
      stopped: closed.filter((p) => p.closed.reason === 'stopped').length,
      realized_pnl_usd: sum(closed),
      funding_incomplete: positions.filter((p) => p.funding_complete === false).length,
    },
    note: 'The desk\'s shadow short book: paper only. Stops are read at the desk\'s stored perp readings, so a move above the ceiling between two readings is not seen until the next one.',
  };
}

module.exports = { VERSION, EVENT_FORMAT, LEDGER_REL, LIMITS, RULE_FIELDS, POSITION_RE, rulesOf, sizeShort, pnlOf, pairOf, positionsOf, applyReading, grantOf, venueReading, open, markFromSnapshot, close, voidPosition, view };
