#!/usr/bin/env node
'use strict';
// The historical Prosecutor short backtest (2026-12-01, the AT-1/AT-2 smoke
// test): what would shorting the desk's own rejections have returned?
//
//   node dashboard/scripts/backtest-prosecutor-shorts.js
//     [--package <file>]   a pulled offsite package (cr.package.v1)
//     [--offsite <folder>] else the newest package in this folder
//     [--fixture <file>]   a saved metaAndAssetCtxs answer instead of the venue
//     [--verify-identity]  one more free request: DefiLlama's price for each
//                          listed token's CoinGecko ID, to check the ticker match
//     [--json]             print the JSON summary only
//     [--out <file>]       also write the JSON summary to a file you name
//
// Read-only. It reads one local offsite package (by default the newest in the
// workspace's backups/offsite, or settings offsite.folder), checks every file
// it uses against that file's hash in the package, and writes nothing unless
// --out names a file. It never contacts the desk, never spends an Alchemy
// compute unit and calls no model: its one request is Hyperliquid's free
// POST /info {"type":"metaAndAssetCtxs"}, and --fixture makes it none.
//
// Each saved HARD_PASS or WATCH_ONLY receipt (a Prosecutor's ticket, or the
// desk's own gate when no Prosecutor ran) is one row: Agent 1's grade and the
// Prosecutor's verdict and conviction side by side (never averaged), the
// desk's stored price frozen in that ticket's packet, the perp's mark now, and
// the raw return of a short between the two.
//
// Beside it, a BTC short over the same window and the difference between the
// two (the beta-neutral excess return, at a beta of 1: no beta is estimated).
// BTC at the ticket is the desk's own hourly market-context record in the same
// package, the nearest reading within six hours of the ticket's price; BTC now
// is the venue's BTC perp mark from the same answer. No further request.
//
// What it is not: a strategy result. The return is price only (no fees, no
// slippage, no funding paid over the holding period: only this hour's rate is
// known), only tokens with a perp listed today appear (survivorship), and a
// ticker match is not proof of identity, so the perp's oracle price is checked
// against the desk's own stored price and a row that disagrees shows no return.
// Missing data is Unknown, never 0.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const P = require('../core/perp-physics');

const FORMAT = 'cr.prosecutor-short-backtest.v1';
const FILE_RE = /^cryptoresearch-desk-(\d{4}-\d{2}-\d{2}T[\dZ-]+)\.json$/;
const RECEIPT_RE = /^projects\/([^/]+)\/tickets\/receipts\/(tr_\d{4}-\d{2}-\d{2}T\d{6}Z_[a-z2-9]{5})\.json$/;
const PROJECT_RE = /^projects\/([^/]+)\/project\.json$/;
const REJECTIONS = new Set(['HARD_PASS', 'WATCH_ONLY']);
// The perp's oracle price against the desk's stored price for the verified
// token. The package is hours older than the venue reading, so this is wide:
// it catches a different token under the same ticker, not a day's move. A
// stored price older than the limit is not used (an archived project's price
// stops being refreshed): the row then says its identity was not checked.
const IDENTITY_TOLERANCE_PCT = 25;
const IDENTITY_PRICE_MAX_AGE_HOURS = 48;
// With --verify-identity: DefiLlama's current price for the token's verified
// CoinGecko ID, read at the same time as the venue, so the band is narrower.
const LLAMA_TOLERANCE_PCT = 10;
// The benchmark: a BTC short over the same window. BTC at the ticket is the
// desk's own hourly market-context record in the same package (the same
// CoinGecko source as the ticket's price), the nearest reading within this
// many hours of the ticket's price; BTC now is the venue's BTC perp mark, read
// in the same answer as the token's. So no further request is made for it.
const BTC_COIN = 'BTC';
const BTC_TOLERANCE_HOURS = 6;
const CONTEXT_RE = /^market-data\/context\/\d{4}-\d{2}\.jsonl$/;
const LIMITS = [
  'Price only: no fees, slippage or borrow, and no funding over the holding period (the funding shown is this hour\'s rate annualized, not what a short would have paid or earned).',
  'The raw short return includes whatever the whole market did between the ticket and now, so in a falling market every short looks right. The excess return takes a BTC short over the same window away from it.',
  'Beta-neutral here means a beta of 1: one dollar of BTC against one dollar of the token. No beta is estimated. A small token usually moves more than BTC, so part of an excess return can still be the market.',
  'Survivorship: a row has a return only when a perp is listed for its ticker today.',
  'Identity: the perp is matched by ticker, then its oracle price is checked against the desk\'s stored price; a match that fails the check shows no return, and one that could not be checked says so.',
  'The entry is the desk\'s stored spot price frozen in the ticket\'s packet, not a fill.',
  'Each receipt is a row, so a project rejected twice counts twice; the summary also counts distinct projects.',
  'Counts, a median and a mean describe these rows only. They are not a win rate to expect and not a probability.',
];

const sha256 = (v) => crypto.createHash('sha256').update(typeof v === 'string' ? Buffer.from(v, 'utf8') : v).digest('hex');
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const round = (n, dp = 2) => (isNum(n) ? Math.round(n * 10 ** dp) / 10 ** dp : null);

class BacktestError extends Error {}

// ---------------------------------------------------------------------------
// The package

function newestPackage(folder) {
  let names;
  try { names = fs.readdirSync(folder); } catch (_) { return null; }
  const hit = names.filter((n) => FILE_RE.test(n)).sort().pop();
  return hit ? path.join(folder, hit) : null;
}

// The offsite folder a workspace keeps its pulled copies in, read from its
// settings file only (the workspace is never opened, so nothing is recovered
// or written).
function offsiteFolderOf(workspaceRoot) {
  let folder = null;
  try {
    const s = JSON.parse(fs.readFileSync(path.join(workspaceRoot, 'config', 'settings.json'), 'utf8'));
    if (s && s.offsite && typeof s.offsite.folder === 'string' && s.offsite.folder) folder = s.offsite.folder;
  } catch (_) { /* no settings: the default folder */ }
  return path.resolve(folder || path.join(workspaceRoot, 'backups', 'offsite'));
}

function loadPackage(file) {
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new BacktestError(`${file} could not be read as a package: ${String(err.message).slice(0, 160)}`);
  }
  if (!pkg || pkg.schema_version !== 'cr.package.v1' || !Array.isArray(pkg.files)) throw new BacktestError(`${path.basename(file)} is not a CryptoResearch complete package (cr.package.v1).`);
  return pkg;
}

// One file's text from the package, only when it matches the hash the package
// records for it.
function reader(pkg) {
  const byPath = new Map();
  for (const f of pkg.files) if (f && typeof f.path === 'string') byPath.set(f.path, f);
  const text = (rel) => {
    const f = byPath.get(rel);
    if (!f) return { text: null, problem: 'not in the package' };
    if (!['utf8', 'base64'].includes(f.encoding) || typeof f.content !== 'string') return { text: null, problem: 'malformed in the package' };
    const buf = f.encoding === 'base64' ? Buffer.from(f.content, 'base64') : Buffer.from(f.content, 'utf8');
    if (sha256(buf) !== f.sha256) return { text: null, problem: 'does not match its hash in the package' };
    return { text: buf.toString('utf8'), problem: null };
  };
  const json = (rel) => {
    const t = text(rel);
    if (t.text === null) return { value: null, problem: t.problem, text: null };
    try { return { value: JSON.parse(t.text), problem: null, text: t.text }; } catch (_) { return { value: null, problem: 'is not JSON', text: null }; }
  };
  return { paths: [...byPath.keys()], text, json };
}

// The desk's own BTC price history in the package: every market-context
// snapshot (cr.market-context.v1, about one an hour) that carries a BTC price
// and a time, oldest first. A file that fails its hash is said and not read.
function btcHistoryOf(R, problems = []) {
  const out = [];
  for (const rel of R.paths.filter((p) => CONTEXT_RE.test(p)).sort()) {
    const got = R.text(rel);
    if (got.text === null) { problems.push(`${rel} ${got.problem}`); continue; }
    for (const line of got.text.split('\n')) {
      if (!line.trim()) continue;
      let s;
      try { s = JSON.parse(line); } catch (_) { continue; }
      const px = s && s.bitcoin ? s.bitcoin.price_usd : null;
      const t = Date.parse(s && (s.as_of || s.captured_at));
      if (isNum(px) && px > 0 && Number.isFinite(t)) out.push({ t, price_usd: px });
    }
  }
  return out.sort((a, b) => a.t - b.t);
}

// BTC at a time: the nearest reading, only within the tolerance. No reading
// near enough is Unknown; a price is never carried across a gap.
function btcAt(history, at) {
  const t = Date.parse(at);
  if (!Number.isFinite(t) || !history.length) return null;
  let best = null;
  for (const h of history) if (best === null || Math.abs(h.t - t) < Math.abs(best.t - t)) best = h;
  const gap = Math.abs(best.t - t);
  return gap <= BTC_TOLERANCE_HOURS * 3600000 ? { price_usd: best.price_usd, as_of: new Date(best.t).toISOString(), gap_minutes: Math.round(gap / 60000) } : null;
}

function gradeOf(grade) {
  if (!grade || typeof grade !== 'object') return { value: null, display: 'Unknown' };
  const display = typeof grade.display === 'string' && grade.display ? grade.display : grade.status === 'withheld' ? 'withheld' : isNum(grade.value) ? String(grade.value) : 'Unknown';
  return { value: isNum(grade.value) ? grade.value : null, display, status: grade.status || null };
}

// Every saved HARD_PASS or WATCH_ONLY receipt in the package, with the price
// its own frozen packet carried.
function rejectionsOf(pkg) {
  const R = reader(pkg);
  const projects = new Map();
  const problems = [];
  for (const rel of R.paths) {
    const m = PROJECT_RE.exec(rel);
    if (!m) continue;
    const p = R.json(rel);
    if (p.value) projects.set(m[1], p.value);
    else problems.push(`${rel} ${p.problem}`);
  }
  const latest = R.json('market-data/latest.json').value;
  const deskPrices = latest && latest.assets && typeof latest.assets === 'object' ? latest.assets : {};
  const out = [];
  let receiptsRead = 0;
  const gradedProjects = new Set();
  for (const rel of R.paths) {
    const m = RECEIPT_RE.exec(rel);
    if (!m) continue;
    const got = R.json(rel);
    if (!got.value) { problems.push(`${rel} ${got.problem}`); continue; }
    receiptsRead += 1;
    const r = got.value;
    const pid = m[1];
    const grade = gradeOf(r.researcher && r.researcher.grade);
    if (grade.value !== null) gradedProjects.add(pid);
    const type = r.desk && r.desk.proposal_type;
    if (!REJECTIONS.has(type)) continue;
    const project = projects.get(pid) || null;
    // The price at the ticket: the receipt's own frozen packet, pin checked.
    let ticketPrice = { price_usd: null, as_of: null, problem: null };
    const pin = r.packet && typeof r.packet.path === 'string' ? r.packet : null;
    if (!pin) ticketPrice.problem = 'the receipt names no packet';
    else {
      const pk = R.json(pin.path);
      if (!pk.value) ticketPrice.problem = `its packet ${pk.problem}`;
      else if (pin.sha256 && sha256(pk.text) !== pin.sha256) ticketPrice.problem = 'its packet does not match the receipt\'s pin';
      else {
        const mk = pk.value.market || {};
        if (isNum(mk.price_usd) && mk.price_usd > 0) ticketPrice = { price_usd: mk.price_usd, as_of: mk.as_of || null, problem: null };
        else ticketPrice.problem = 'the packet carried no stored price';
      }
    }
    const cg = project && project.identity ? project.identity.coingecko_id || null : null;
    const dp = cg && deskPrices[cg] && isNum(deskPrices[cg].price_usd) && deskPrices[cg].price_usd > 0 ? { price_usd: deskPrices[cg].price_usd, as_of: deskPrices[cg].source_last_updated_at || deskPrices[cg].fetched_at || null } : null;
    const pr = r.prosecution && typeof r.prosecution === 'object' ? r.prosecution : null;
    out.push({
      project_id: pid,
      name: project ? project.name : pid,
      symbol: project && typeof project.symbol === 'string' && project.symbol.trim() ? project.symbol.trim() : null,
      project_status: project ? project.status || null : null,
      receipt_id: r.receipt_id || m[2],
      kind: r.kind === 'desk_gate' ? 'desk_gate' : 'prosecutor',
      desk_type: type,
      saved_at: r.saved_at || null,
      agent1: { grade: grade.value, grade_display: grade.display, verdict: r.researcher ? r.researcher.verdict || null : null },
      prosecutor: pr ? { verdict: pr.verdict || null, conviction_score: isNum(pr.conviction_score) ? pr.conviction_score : null } : null,
      ticket_price: ticketPrice,
      coingecko_id: cg,
      desk_latest: dp,
    });
  }
  out.sort((a, b) => String(a.saved_at).localeCompare(String(b.saved_at)) || a.project_id.localeCompare(b.project_id));
  const btcHistory = btcHistoryOf(R, problems);
  return { rejections: out, problems, btcHistory, counts: { projects: projects.size, projects_with_graded_receipt: gradedProjects.size, receipts_read: receiptsRead, rejection_receipts: out.length } };
}

// ---------------------------------------------------------------------------
// Rows

// Is the perp this token? Its oracle price against a price for the verified
// token: DefiLlama's for the CoinGecko ID when asked for (--verify-identity),
// else the desk's own stored price when it is recent enough to compare.
function identityOf(x, a, { now, llama = null }) {
  if (a.oracle_px === null) return { status: 'unchecked', basis: 'ticker only', reason: 'the venue sent no oracle price' };
  const judge = (ref, tolerance, basis, extra) => {
    const diff = (Math.abs(a.oracle_px - ref) / ref) * 100;
    return { status: diff <= tolerance ? 'agrees' : 'disagrees', basis, perp_oracle_px: a.oracle_px, diff_pct: round(diff, 2), tolerance_pct: tolerance, ...extra };
  };
  if (llama) {
    const row = x.coingecko_id ? llama[`coingecko:${x.coingecko_id}`] : null;
    if (row && isNum(row.price) && row.price > 0) return judge(row.price, LLAMA_TOLERANCE_PCT, 'ticker and DefiLlama\'s price for the verified CoinGecko ID', { reference_price_usd: row.price, reference_as_of: isNum(row.timestamp) ? new Date(row.timestamp * 1000).toISOString() : null, coingecko_id: x.coingecko_id });
    return { status: 'unchecked', basis: 'ticker only', reason: x.coingecko_id ? `DefiLlama returned no price for ${x.coingecko_id}` : 'the project has no CoinGecko ID' };
  }
  if (!x.desk_latest) return { status: 'unchecked', basis: 'ticker only', reason: 'the package holds no stored price for this token' };
  const at = Date.parse(x.desk_latest.as_of);
  const ageHours = Number.isFinite(at) ? (now - at) / 3600000 : null;
  if (ageHours === null || ageHours > IDENTITY_PRICE_MAX_AGE_HOURS) return { status: 'unchecked', basis: 'ticker only', reason: `the desk's stored price is ${ageHours === null ? 'of unknown age' : `${Math.round(ageHours / 24)} days old`}, too old to compare`, desk_price_usd: x.desk_latest.price_usd, desk_price_as_of: x.desk_latest.as_of };
  return judge(x.desk_latest.price_usd, IDENTITY_TOLERANCE_PCT, 'ticker and the desk\'s stored price', { reference_price_usd: x.desk_latest.price_usd, reference_as_of: x.desk_latest.as_of });
}

// A BTC short over the row's own window: the desk's stored BTC price nearest
// the ticket's price to the venue's BTC mark now. Unknown without both.
function benchmarkOf(x, btc) {
  const then = btc ? btcAt(btc.history || [], x.ticket_price.as_of || x.saved_at) : null;
  const mark = btc && btc.now && isNum(btc.now.mark_px) ? btc.now.mark_px : null;
  let ret = null;
  let basis;
  if (!then) basis = `unknown: the package holds no BTC reading within ${BTC_TOLERANCE_HOURS} hours of the ticket's price`;
  else if (mark === null) basis = 'unknown: the venue sent no BTC mark';
  else {
    ret = ((then.price_usd - mark) / then.price_usd) * 100;
    basis = 'the desk\'s stored BTC price nearest the ticket to the BTC perp mark now';
  }
  return { coin: BTC_COIN, beta: 1, price_at_ticket_usd: then ? then.price_usd : null, price_at_ticket_as_of: then ? then.as_of : null, gap_minutes: then ? then.gap_minutes : null, mark_px: mark, short_return_pct: round(ret, 2), basis };
}

// The token short less the BTC short, from the two figures as shown.
const excessOf = (raw, btc) => (raw === null || btc === null ? null : round(raw - btc, 2));

function rowOf(x, assets, { now = Date.now(), llama = null, btc = null } = {}) {
  const found = P.findCoin(assets, x.symbol);
  const a = found.asset;
  const benchmark = benchmarkOf(x, btc);
  const base = {
    project_id: x.project_id,
    project: x.symbol ? `${x.name} (${x.symbol})` : x.name,
    symbol: x.symbol,
    receipt_id: x.receipt_id,
    kind: x.kind,
    desk_type: x.desk_type,
    agent1_grade: x.agent1.grade,
    agent1_grade_display: x.agent1.grade_display,
    agent1_verdict: x.agent1.verdict,
    prosecutor_verdict: x.prosecutor ? x.prosecutor.verdict : null,
    prosecutor_conviction: x.prosecutor ? x.prosecutor.conviction_score : null,
    ticket_date: x.saved_at,
    price_at_ticket_usd: x.ticket_price.price_usd,
    price_at_ticket_as_of: x.ticket_price.as_of,
    price_at_ticket_problem: x.ticket_price.problem,
    benchmark,
    btc_short_return_pct: benchmark.short_return_pct,
  };
  if (!a) {
    return { ...base, perp: { listed: false, reason: found.reason, lead: found.lead }, current_mark_px: null, raw_short_return_pct: null, beta_neutral_excess_return_pct: null, return_basis: 'unknown: no perp listed for this ticker', short_carry_apr_pct: null, short_funding_cost_apr_pct: null, day_ntl_vlm_usd: null, liquidity: null, carry: null, identity: { status: 'not_listed' } };
  }
  const identity = identityOf(x, a, { now, llama });
  const carry = P.shortCarryAprPct(a);
  let ret = null;
  let basis;
  if (a.listed === false) basis = 'unknown: the perp is delisted';
  else if (identity.status === 'disagrees') basis = `unknown: the perp's oracle price ($${a.oracle_px}) is ${identity.diff_pct}% from the reference price ($${identity.reference_price_usd}); it may be another token`;
  else if (base.price_at_ticket_usd === null) basis = `unknown: ${x.ticket_price.problem || 'no price at the ticket'}`;
  else if (a.mark_px === null) basis = 'unknown: the venue sent no mark price';
  else {
    ret = ((base.price_at_ticket_usd - a.mark_px) / base.price_at_ticket_usd) * 100;
    basis = identity.status === 'agrees' ? 'the desk\'s stored spot at the ticket to the perp mark now' : 'the desk\'s stored spot at the ticket to the perp mark now (identity not checked: ticker only)';
  }
  const live = a.listed !== false;
  return {
    ...base,
    perp: { listed: true, coin: a.coin, delisted: a.listed === false, unknown_fields: a.unknown },
    current_mark_px: live ? a.mark_px : null,
    raw_short_return_pct: round(ret, 2),
    beta_neutral_excess_return_pct: excessOf(round(ret, 2), benchmark.short_return_pct),
    return_basis: basis,
    short_carry_apr_pct: live ? round(carry, 2) : null,
    short_funding_cost_apr_pct: live && carry !== null ? round(-carry, 2) : null,
    day_ntl_vlm_usd: live ? a.day_ntl_vlm_usd : null,
    liquidity: P.liquidityCheck(a),
    carry: P.carryCheck(a),
    identity,
  };
}

function median(xs) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function summarize(rows) {
  const withReturn = rows.filter((r) => r.raw_short_return_pct !== null);
  const rets = withReturn.map((r) => r.raw_short_return_pct);
  const passBoth = withReturn.filter((r) => r.liquidity && r.liquidity.status === 'pass' && r.carry && r.carry.status === 'pass');
  const group = (rs) => ({ rows: rs.length, distinct_projects: new Set(rs.map((r) => r.project_id)).size, short_gained: rs.filter((r) => r.raw_short_return_pct > 0).length, short_lost: rs.filter((r) => r.raw_short_return_pct < 0).length, flat: rs.filter((r) => r.raw_short_return_pct === 0).length, median_raw_short_return_pct: round(median(rs.map((r) => r.raw_short_return_pct)), 2), mean_raw_short_return_pct: rs.length ? round(rs.reduce((s, r) => s + r.raw_short_return_pct, 0) / rs.length, 2) : null });
  // The same rows against a BTC short over each one's own window (beta 1).
  const hasExcess = (r) => r.beta_neutral_excess_return_pct !== null && r.beta_neutral_excess_return_pct !== undefined;
  const mean = (xs) => (xs.length ? xs.reduce((s, v) => s + v, 0) / xs.length : null);
  const excess = (rs) => {
    const xs = rs.filter(hasExcess);
    const ex = xs.map((r) => r.beta_neutral_excess_return_pct);
    const btc = xs.map((r) => r.btc_short_return_pct);
    return { rows: xs.length, distinct_projects: new Set(xs.map((r) => r.project_id)).size, beat_btc_short: ex.filter((v) => v > 0).length, lagged_btc_short: ex.filter((v) => v < 0).length, level: ex.filter((v) => v === 0).length, median_excess_return_pct: round(median(ex), 2), mean_excess_return_pct: round(mean(ex), 2), median_btc_short_return_pct: round(median(btc), 2), mean_btc_short_return_pct: round(mean(btc), 2) };
  };
  return {
    rows: rows.length,
    distinct_projects: new Set(rows.map((r) => r.project_id)).size,
    perp_listed: rows.filter((r) => r.perp.listed).length,
    perp_not_listed: rows.filter((r) => !r.perp.listed).length,
    identity_disagrees: rows.filter((r) => r.identity.status === 'disagrees').length,
    with_return: group(withReturn),
    with_return_passing_liquidity_and_carry_today: group(passBoth),
    beta_neutral_excess: excess(withReturn),
    beta_neutral_excess_passing_liquidity_and_carry_today: excess(passBoth),
    by_desk_type: Object.fromEntries(['HARD_PASS', 'WATCH_ONLY'].map((t) => [t, group(withReturn.filter((r) => r.desk_type === t))])),
    returns_note: rets.length ? null : 'No row has a return: no rejected project has a perp whose identity and prices could be read.',
  };
}

// ---------------------------------------------------------------------------
// Printing

function fmtPx(n) {
  if (!isNum(n)) return 'Unknown';
  if (n >= 100) return `$${n.toFixed(2)}`;
  if (n >= 1) return `$${n.toFixed(4)}`;
  return `$${Number(n.toPrecision(4))}`;
}
const fmtPct = (n) => (isNum(n) ? `${n > 0 ? '+' : ''}${n.toFixed(2)}%` : 'Unknown');
function fmtUsd(n) {
  if (!isNum(n)) return 'Unknown';
  if (n >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `$${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e3) return `$${(n / 1e3).toFixed(1)}K`;
  return `$${n.toFixed(0)}`;
}

function cells(r) {
  const listed = r.perp.listed;
  const verdict = r.kind === 'desk_gate' ? `${r.desk_type} · desk gate, no Prosecutor ran` : `${r.desk_type} · ${r.prosecutor_verdict || 'Unknown'} / ${r.prosecutor_conviction === null ? 'Unknown' : r.prosecutor_conviction}`;
  const na = listed ? 'Unknown' : 'not listed';
  return [
    r.project,
    r.agent1_grade_display,
    verdict,
    r.ticket_date ? String(r.ticket_date).slice(0, 10) : 'Unknown',
    fmtPx(r.price_at_ticket_usd),
    listed && isNum(r.current_mark_px) ? fmtPx(r.current_mark_px) : na,
    r.raw_short_return_pct === null ? (r.identity.status === 'disagrees' ? 'Unknown (id?)' : na) : `${fmtPct(r.raw_short_return_pct)}${r.identity.status === 'unchecked' ? ' *' : ''}`,
    fmtPct(r.btc_short_return_pct),
    r.raw_short_return_pct === null ? na : fmtPct(r.beta_neutral_excess_return_pct),
    isNum(r.short_funding_cost_apr_pct) ? `${fmtPct(r.short_funding_cost_apr_pct)} ${r.short_funding_cost_apr_pct > 0 ? '(pays)' : r.short_funding_cost_apr_pct < 0 ? '(earns)' : ''}`.trim() : na,
    isNum(r.day_ntl_vlm_usd) ? fmtUsd(r.day_ntl_vlm_usd) : na,
  ];
}

const HEAD = ['Project', 'Agent 1 Grade', 'Prosecutor Verdict & Conviction', 'Ticket Date', 'Price at Ticket', 'Current Mark Price', 'Raw Short Return %', 'BTC Short Return %', 'Beta-Neutral Excess Return %', 'Annualized Funding Cost %', 'Hyperliquid 24h Volume'];

function renderTable(rows) {
  const body = rows.map(cells);
  const widths = HEAD.map((h, i) => Math.max(h.length, ...body.map((b) => b[i].length)));
  const line = (cs) => cs.map((c, i) => c.padEnd(widths[i])).join(' | ').trimEnd();
  return [line(HEAD), widths.map((w) => '-'.repeat(w)).join('-|-'), ...body.map(line)].join('\n');
}

function renderText(summary) {
  const s = summary.aggregate;
  const g = s.with_return;
  const e = s.beta_neutral_excess;
  const ep = s.beta_neutral_excess_passing_liquidity_and_carry_today;
  const bm = summary.benchmark;
  const out = [
    `Prosecutor short backtest (${FORMAT})`,
    `Package: ${summary.package.file} (made ${summary.package.created_at || 'at an unknown time'}${summary.package.desk_revision ? `, desk at ${summary.package.desk_revision}` : ''})`,
    `Venue: Hyperliquid, ${summary.venue.source === 'fixture' ? `fixture ${summary.venue.fixture}` : `read ${summary.venue.fetched_at}`} (${summary.venue.markets} markets)`,
    `Identity check: ${summary.identity_check} (within ${summary.thresholds.identity_tolerance_pct}%).`,
    `Benchmark: a BTC short over each row's own window. BTC at the ticket is the desk's stored reading nearest the ticket's price, within ${bm.tolerance_hours} hours (${bm.readings} reading${bm.readings === 1 ? '' : 's'} in the package${bm.first ? `, ${bm.first.slice(0, 10)} to ${bm.last.slice(0, 10)}` : ''}); BTC now is the perp mark, ${isNum(bm.mark_px_now) ? fmtPx(bm.mark_px_now) : 'Unknown'}.`,
    `Records: ${summary.counts.projects} projects, ${summary.counts.projects_with_graded_receipt} with a graded ticket receipt, ${summary.counts.receipts_read} ticket receipts, ${summary.counts.rejection_receipts} of them HARD_PASS or WATCH_ONLY.`,
    '',
    renderTable(summary.rows),
    '',
    `Rows with a return: ${g.rows} of ${s.rows} (${g.distinct_projects} distinct project${g.distinct_projects === 1 ? '' : 's'}); the short gained in ${g.short_gained}, lost in ${g.short_lost}; median ${fmtPct(g.median_raw_short_return_pct)}, mean ${fmtPct(g.mean_raw_short_return_pct)}.`,
    `Of those, passing today's liquidity floor and funding cap: ${s.with_return_passing_liquidity_and_carry_today.rows} (median ${fmtPct(s.with_return_passing_liquidity_and_carry_today.median_raw_short_return_pct)}).`,
    `Beta-neutral excess (the token short less a BTC short, beta 1): ${e.rows} row${e.rows === 1 ? '' : 's'}; the token short beat the BTC short in ${e.beat_btc_short}, lagged it in ${e.lagged_btc_short}; median excess ${fmtPct(e.median_excess_return_pct)}, mean excess ${fmtPct(e.mean_excess_return_pct)}. The BTC short alone: median ${fmtPct(e.median_btc_short_return_pct)}, mean ${fmtPct(e.mean_btc_short_return_pct)}.`,
    `Of those, passing today's liquidity floor and funding cap: ${ep.rows} (median excess ${fmtPct(ep.median_excess_return_pct)}, mean excess ${fmtPct(ep.mean_excess_return_pct)}).`,
    `No perp listed for the ticker: ${s.perp_not_listed} row${s.perp_not_listed === 1 ? '' : 's'}.${s.identity_disagrees ? ` Identity check failed: ${s.identity_disagrees}.` : ''}`,
    'Funding cost: this hour\'s rate annualized, as a short\'s cost (positive: the short pays; negative: it earns).',
    '* identity not checked (ticker only).',
    '',
    'Limits:',
    ...summary.limits.map((l) => `- ${l}`),
  ];
  if (summary.problems.length) out.push('', 'Not read:', ...summary.problems.map((p) => `- ${p}`));
  return out.join('\n');
}

// ---------------------------------------------------------------------------
// The run

function parseArgs(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) throw new BacktestError(`Unexpected argument ${a}.`);
    const eq = a.indexOf('=');
    const key = eq < 0 ? a.slice(2) : a.slice(2, eq);
    if (key === 'json' || key === 'help' || key === 'verify-identity') { flags[key] = true; continue; }
    if (!['package', 'offsite', 'fixture', 'out'].includes(key)) throw new BacktestError(`Unknown option --${key}.`);
    const value = eq < 0 ? argv[++i] : a.slice(eq + 1);
    if (!value) throw new BacktestError(`--${key} needs a value.`);
    flags[key] = value;
  }
  return flags;
}

async function backtest({ packageFile, fixture = null, verifyIdentity = false, fetchImpl = globalThis.fetch, now = Date.now() }) {
  if (fixture && verifyIdentity) throw new BacktestError('--verify-identity asks DefiLlama for prices, so it cannot be combined with --fixture (which asks no one).');
  const pkg = loadPackage(packageFile);
  const { rejections, problems, counts, btcHistory } = rejectionsOf(pkg);
  let payload;
  let venue;
  if (fixture) {
    try { payload = JSON.parse(fs.readFileSync(fixture, 'utf8')); } catch (err) { throw new BacktestError(`The fixture ${fixture} could not be read: ${String(err.message).slice(0, 160)}`); }
    venue = { name: 'hyperliquid', source: 'fixture', fixture: path.basename(fixture), fetched_at: null };
  } else {
    payload = await require('../core/public-feeds').hyperliquidMetaAndAssetCtxs({ fetchImpl });
    venue = { name: 'hyperliquid', source: 'live', fetched_at: new Date(now).toISOString() };
  }
  const parsed = P.parseMetaAndAssetCtxs(payload);
  if (!parsed.ok) throw new BacktestError(`The venue's answer could not be read: ${parsed.problems.join('; ')}.`);
  // Opt-in: one more free request, for the tokens with a listed perp only.
  let llama = null;
  if (verifyIdentity) {
    const ids = rejections.filter((x) => x.coingecko_id && P.findCoin(parsed.assets, x.symbol).asset).map((x) => x.coingecko_id);
    try {
      const got = await require('../core/public-feeds').llamaPrices(ids, { fetchImpl });
      llama = got && got.coins && typeof got.coins === 'object' ? got.coins : {};
    } catch (err) {
      problems.push(`DefiLlama's prices could not be read (${String(err.message).slice(0, 120)}), so identity fell back to the desk's stored prices.`);
    }
  }
  // BTC now: the venue's own BTC perp mark, from the same answer.
  const b = P.findCoin(parsed.assets, BTC_COIN).asset;
  const btcNow = b && b.listed !== false && b.mark_px !== null ? { mark_px: b.mark_px } : null;
  const rows = rejections.map((x) => rowOf(x, parsed.assets, { now, llama, btc: { history: btcHistory, now: btcNow } }));
  return {
    schema_version: FORMAT,
    generated_at: new Date(now).toISOString(),
    package: { file: path.basename(packageFile), created_at: pkg.created_at || null, desk_revision: pkg.desk && pkg.desk.revision ? pkg.desk.revision.short || null : null, files: pkg.files.length },
    venue: { ...venue, markets: parsed.assets.length, listed: parsed.assets.filter((a) => a.listed).length, problems: parsed.problems },
    benchmark: { coin: BTC_COIN, beta: 1, at_ticket: 'the desk\'s market-context record in the package (market-data/context), the nearest reading to the ticket\'s price', tolerance_hours: BTC_TOLERANCE_HOURS, readings: btcHistory.length, first: btcHistory.length ? new Date(btcHistory[0].t).toISOString() : null, last: btcHistory.length ? new Date(btcHistory[btcHistory.length - 1].t).toISOString() : null, now: 'the venue\'s BTC perp mark', mark_px_now: btcNow ? btcNow.mark_px : null },
    identity_check: llama ? 'DefiLlama price for the verified CoinGecko ID (--verify-identity)' : 'the desk\'s stored price in the package, when recent enough',
    thresholds: { ...P.THRESHOLDS, identity_tolerance_pct: llama ? LLAMA_TOLERANCE_PCT : IDENTITY_TOLERANCE_PCT, identity_price_max_age_hours: IDENTITY_PRICE_MAX_AGE_HOURS },
    counts,
    rows,
    aggregate: summarize(rows),
    limits: LIMITS,
    problems,
  };
}

async function main(argv = process.argv.slice(2), { env = process.env, fetchImpl = globalThis.fetch, stdout = process.stdout, now = Date.now() } = {}) {
  const flags = parseArgs(argv);
  if (flags.help) {
    stdout.write('node dashboard/scripts/backtest-prosecutor-shorts.js [--package <file>] [--offsite <folder>] [--fixture <file>] [--verify-identity] [--json] [--out <file>]\n');
    return null;
  }
  let file = flags.package ? path.resolve(flags.package) : null;
  if (!file) {
    const folder = flags.offsite ? path.resolve(flags.offsite) : offsiteFolderOf(env.CR_WORKSPACE ? path.resolve(env.CR_WORKSPACE) : path.join(__dirname, '..', '..'));
    file = newestPackage(folder);
    if (!file) throw new BacktestError(`No offsite package (cryptoresearch-desk-<time>.json) in ${folder}. Name one with --package, or its folder with --offsite.`);
  }
  if (!fs.existsSync(file)) throw new BacktestError(`${file} does not exist.`);
  const summary = await backtest({ packageFile: file, fixture: flags.fixture ? path.resolve(flags.fixture) : null, verifyIdentity: Boolean(flags['verify-identity']), fetchImpl, now });
  if (flags.out) fs.writeFileSync(path.resolve(flags.out), `${JSON.stringify(summary, null, 2)}\n`);
  stdout.write(flags.json ? `${JSON.stringify(summary, null, 2)}\n` : `${renderText(summary)}\n\nJSON summary:\n${JSON.stringify({ schema_version: summary.schema_version, generated_at: summary.generated_at, package: summary.package, venue: summary.venue, benchmark: summary.benchmark, thresholds: summary.thresholds, counts: summary.counts, aggregate: summary.aggregate }, null, 2)}\n`);
  return summary;
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err instanceof BacktestError || (err && err.code) ? `Backtest stopped: ${err.message}` : err);
    process.exitCode = 1;
  });
}

module.exports = { FORMAT, IDENTITY_TOLERANCE_PCT, IDENTITY_PRICE_MAX_AGE_HOURS, LLAMA_TOLERANCE_PCT, BTC_COIN, BTC_TOLERANCE_HOURS, LIMITS, identityOf, btcHistoryOf, btcAt, benchmarkOf, BacktestError, newestPackage, offsiteFolderOf, loadPackage, rejectionsOf, rowOf, summarize, renderTable, renderText, parseArgs, backtest, main };
