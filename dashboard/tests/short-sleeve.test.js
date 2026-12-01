'use strict';
// The short sleeve (2026-12-01; core/short-gate.js, core/short-ledger.js, the
// cr-ticket-prompt@2 path of core/tickets.js): a Prosecutor may propose
// SHORT_CANDIDATE and the desk alone decides whether any paper risk is
// suggested. Three anti-squeeze gates, each of which caps the risk to $0 when
// it fails or cannot be read; the model's proposal kept beside the reason; the
// long fields the books read never carry a short's risk; cr-ticket-prompt@1
// tickets opened, saved and read exactly as before; and the shadow book's
// arithmetic. Fictional workspaces and readings only; nothing is fetched.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { tempWorkspace, addFixtureProject, importAllFixtures, hashTree, withExitReadings, freshPrice } = require('./helpers');
const T = require('../core/tickets');
const SG = require('../core/short-gate');
const SL = require('../core/short-ledger');
const RS = require('../core/radar-store');
const P = require('../core/perp-physics');
const L = require('../core/template-lock');
const { sha256, readJson, atomicWrite, jsonText } = require('../core/fsx');

const ROOT = path.join(__dirname, '..', '..');
const CG = 'example-payfi-fictional';
const BOOK = { fee_bps: 4.5, slippage_bps: 5, stop_min_pct: 5, max_notional_usd: 10000 };
const lf = (rel) => sha256(fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n'));

function setup(t, { sleeve = true, book = BOOK } = {}) {
  const w = tempWorkspace('short', sleeve ? { tickets: { short_sleeve: { enabled: true, ...(book ? { book } : {}) } } } : {});
  t.after(w.cleanup);
  const pid = addFixtureProject(w.ws).project_id;
  importAllFixtures(w.ws);
  return { ...w, pid };
}

// A stored venue snapshot (FICTIONAL) for the fixture project's ticker.
function storePerp(ws, over = {}, { ageMs = 60000, coin = 'XMPL' } = {}) {
  const ctx = { funding: '0.0000125', openInterest: '1000000.0', prevDayPx: '2.05', dayNtlVlm: '25000000.0', premium: '0.0', oraclePx: '2.0', markPx: '2.0', midPx: '2.0', impactPxs: ['1.999', '2.001'], ...over };
  const btc = { funding: '0.0000125', openInterest: '30000.0', prevDayPx: '59000.0', dayNtlVlm: '5000000000.0', premium: '0.0', oraclePx: '60000.0', markPx: '60000.0', midPx: '60000.0', impactPxs: ['59999.0', '60001.0'] };
  const parsed = P.parseMetaAndAssetCtxs([{ universe: [{ name: coin, szDecimals: 1, maxLeverage: 10 }, { name: 'BTC', szDecimals: 5, maxLeverage: 40 }] }, [ctx, btc]]);
  const snapshot = { schema_version: SG.SNAPSHOT_VERSION, venue: 'hyperliquid', fetched_at: new Date(Date.now() - ageMs).toISOString(), assets: parsed.assets };
  RS.store(ws, { snapshot });
  return snapshot;
}

const AT = new Date().toISOString();
const SHORT = { invalidation_ceiling_usd: 2.5, breakdown_catalyst: 'The emission schedule doubles on a stated date inside the horizon (FICTIONAL).', failed_checks: ['mercenary_emissions'], breakdown_trigger_price_usd: 2.1, downside_target_usd: 1.2, pair: null, basis: 'The prior range high (FICTIONAL).' };
function answer(ticket, { proposal = {}, prosecution = {}, short = SHORT, ...over } = {}) {
  const v2 = ticket.versions.format === T.FORMAT_V2;
  const b = {
    format: v2 ? T.FORMAT_V2 : T.FORMAT,
    ticket_id: ticket.ticket_id,
    project_id: ticket.project_id,
    prompt_version: v2 ? T.PROMPT_V2 : T.PROMPT_VERSION,
    role: 'prosecutor',
    model: 'claude',
    model_version: 'claude-test',
    as_of: AT,
    researcher_report_id: ticket.basis.researcher.report_id,
    researcher_report_sha256: ticket.basis.researcher.original.sha256,
    prosecution: {
      verdict: 'fatal_flaw',
      conviction_score: 22,
      tests: { mercenary_emissions: { result: 'fail', finding: 'Rewards exceed fees (FICTIONAL).', source_ids: ['S1'] }, tax_revenue: { result: 'pass', finding: '' }, exit_slippage: { result: 'unknown', finding: 'No reading.' }, unverified_claims: { result: 'pass', finding: '' } },
      fatal_flaws: [{ test: 'mercenary_emissions', severity: 'fatal', finding: 'Activity is paid for by emissions (FICTIONAL).', source_ids: ['S1'] }],
      strongest_bull_rebuttal: 'Emissions taper next quarter.',
      ...prosecution,
    },
    proposal: {
      proposal_type: 'SHORT_CANDIDATE',
      non_consensus_thesis: 'The market assumes organic demand; the evidence shows paid activity; the emission step makes the difference observable.',
      entry_zone: null,
      upside_target: null,
      invalidation_trigger: { price_usd: null, metric: null, statement: 'See the short ceiling.' },
      ...(v2 ? { short } : {}),
      ...proposal,
    },
    agent_disagreement_note: 'The researcher grades 60.5; I score 22 on emissions.',
    sources: [{ source_id: 'S1', url: 'https://example.com/xmpl/emissions', publisher: 'Example (FICTIONAL)', retrieved_at: AT, excerpt: 'fictional' }],
    ...over,
  };
  return `# Prosecution (FICTIONAL)\n\n${'The four tests and the flaws, written out for the test fixture. '.repeat(12)}\n\n\`\`\`json\n${JSON.stringify(b, null, 2)}\n\`\`\`\n`;
}

// A v2 ticket opened with a fresh stored price and a stored perp reading, then
// answered with a SHORT_CANDIDATE.
function shortTicket(s, { perp = {}, perpOpts = {}, price = 2.0, store = true, over = {} } = {}) {
  if (price !== null) freshPrice(s.ws, CG, price);
  if (store) storePerp(s.ws, perp, perpOpts);
  const tk = T.createTicket(s.ws, { project_id: s.pid, assistant: true, force_prosecution: true }).ticket;
  const out = T.saveTicket(s.ws, { project_id: s.pid, ticket_id: tk.ticket_id, text: answer(tk, over) });
  return { tk, out, receipt: out.receipt };
}

// ---------------------------------------------------------------------------
// v1 stays exactly as published

const V1_PROMPT = '2bbd6a60e571aed13e60813535af623ee00e0da16b75e326bb308e293350e06c';
const V1_CHALLENGE = '75b6bccacbae60f62f8d43e636e867c7df005f82fadc26a078bc116d4ef60679';
const V2_PROMPT = '34abfedbdc7112b749e5e89cdf3c8e5be722c27c1aa55e50e84348e95c1b6ca6';

test('the published v1 artifacts are byte for byte what they were, and @2 is pinned beside them in the one lock', () => {
  assert.equal(lf('templates/tickets/ticket-prompt.v1.md'), V1_PROMPT, 'the @1 prompt');
  assert.equal(lf('templates/tickets/challenge-prompt.v1.md'), V1_CHALLENGE, 'the challenge prompt');
  assert.equal(lf('templates/schemas/ticket.v1.schema.json'), '1e0b02b3bf4575165bc7d028aa8ed18549af48b58a9753a733594e7df67e809b', 'the v1 schema');
  // LOCK.json gained one line, the @2 pin; every line it had is as published.
  const lockText = fs.readFileSync(path.join(ROOT, 'templates', 'tickets', 'LOCK.json'), 'utf8').replace(/\r\n/g, '\n');
  const added = lockText.split('\n').filter((l) => l.includes('"ticket-prompt.v2.md"'));
  assert.equal(added.length, 1);
  assert.equal(sha256(lockText.split('\n').filter((l) => !l.includes('"ticket-prompt.v2.md"')).join('\n')), '997db862a9764536437713ae3f6605d476f81f9db4c0c6c68a0554ee570bcb37', 'without the @2 line the lock is the file as it was published');
  const lock = JSON.parse(lockText);
  assert.deepEqual(lock.sha256, { 'ticket-prompt.v1.md': V1_PROMPT, 'ticket-prompt.v2.md': V2_PROMPT, 'challenge-prompt.v1.md': V1_CHALLENGE });
  assert.equal(lf('templates/tickets/ticket-prompt.v2.md'), V2_PROMPT, 'the @2 prompt changed: publish the next version instead');
  assert.deepEqual(fs.readdirSync(path.join(ROOT, 'templates', 'tickets')).filter((n) => /^LOCK/.test(n)), ['LOCK.json'], 'one lock, no second file beside it');
  assert.deepEqual(L.pinOf('tickets'), lock.sha256);
  assert.ok(L.lockedText('tickets', 'ticket-prompt.v2.md').includes('cr-ticket-prompt@2'));
  assert.ok(L.lockedText('tickets', 'ticket-prompt.v1.md').includes('cr-ticket-prompt@1'));
  assert.deepEqual(T.PROPOSALS, ['ACCUMULATE', 'LIMIT_TRAP', 'TRIM_EXIT', 'WATCH_ONLY', 'HARD_PASS'], 'the v1 proposals are unchanged');
  assert.deepEqual(T.PROPOSALS_V2, [...T.PROPOSALS, 'SHORT_CANDIDATE']);
  assert.equal(T.PROMPT_VERSION, 'cr-ticket-prompt@1');
  assert.equal(T.FORMAT, 'cr.ticket.v1');
});

test('one changed byte in the @2 prompt is refused by name and nothing is built from it; @1 still reads', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-test-templates-'));
  fs.cpSync(path.join(ROOT, 'templates'), dir, { recursive: true });
  const before = L.state.root;
  L.state.root = dir;
  t.after(() => { L.state.root = before; fs.rmSync(dir, { recursive: true, force: true }); });
  const f = path.join(dir, 'tickets', 'ticket-prompt.v2.md');
  fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('short-seller', 'short seller'));
  assert.throws(() => L.lockedText('tickets', 'ticket-prompt.v2.md'), (e) => e.code === 'INTEGRITY' && e.message.includes('ticket-prompt.v2.md') && e.message.includes('templates/tickets/LOCK.json') && /nothing was built from it/.test(e.message));
  assert.ok(L.lockedText('tickets', 'ticket-prompt.v1.md'), '@1 is pinned on its own and still reads');
  // A desk with the sleeve on opens no ticket from the changed prompt, and writes nothing.
  const s = setup(t);
  freshPrice(s.ws, CG, 2.0);
  const tree = hashTree(s.root);
  assert.throws(() => T.createTicket(s.ws, { project_id: s.pid, assistant: true, force_prosecution: true }), (e) => e.code === 'INTEGRITY');
  assert.deepEqual(hashTree(s.root), tree, 'nothing written');
});

test('the v2 schema documents the block: SHORT_CANDIDATE needs its short block, and every v1 proposal still validates', () => {
  const { validate } = require('../core/schema');
  const schema = JSON.parse(fs.readFileSync(path.join(ROOT, 'templates', 'schemas', 'ticket.v2.schema.json'), 'utf8'));
  assert.equal(schema.$id, 'cr.ticket.v2');
  const base = { format: 'cr.ticket.v2', ticket_id: 'tk_2026-12-01T000000Z_abcde', project_id: 'fict', prompt_version: 'cr-ticket-prompt@2', role: 'prosecutor', model: 'claude', researcher_report_id: 'r', researcher_report_sha256: 'a'.repeat(64), prosecution: { verdict: 'fatal_flaw' } };
  const block = (proposal) => ({ ...base, proposal: { non_consensus_thesis: 'One sentence.', ...proposal } });
  for (const type of T.PROPOSALS) assert.deepEqual(validate(schema, block({ proposal_type: type, short: null })).errors, [], type);
  assert.deepEqual(validate(schema, block({ proposal_type: 'SHORT_CANDIDATE', short: SHORT })).errors, []);
  for (const bad of [{ proposal_type: 'SHORT_CANDIDATE' }, { proposal_type: 'SHORT_CANDIDATE', short: null }, { proposal_type: 'SHORT_CANDIDATE', short: { ...SHORT, failed_checks: [] } }, { proposal_type: 'SHORT_CANDIDATE', short: { ...SHORT, invalidation_ceiling_usd: 0 } }, { proposal_type: 'SHORT_CANDIDATE', short: { ...SHORT, breakdown_catalyst: 'soon' } }, { proposal_type: 'SHORT_CANDIDATE', short: { ...SHORT, failed_checks: ['vibes'] } }, { proposal_type: 'GO_SHORT' }]) {
    assert.equal(validate(schema, block(bad)).valid, false, JSON.stringify(bad));
  }
  assert.equal(validate(schema, { ...block({ proposal_type: 'WATCH_ONLY' }), format: 'cr.ticket.v1' }).valid, false, 'a v1 block is not a v2 block');
});

test('with the sleeve off every ticket is cr-ticket-prompt@1, and a v1 block cannot propose a short', (t) => {
  const s = setup(t, { sleeve: false });
  assert.equal(T.shortSleeveOn(s.ws), false);
  freshPrice(s.ws, CG, 2.0);
  storePerp(s.ws);
  const tk = withExitReadings(3, () => T.createTicket(s.ws, { project_id: s.pid, assistant: true })).ticket;
  assert.deepEqual([tk.versions.prompt, tk.versions.format, tk.prompt.version], ['cr-ticket-prompt@1', 'cr.ticket.v1', 'cr-ticket-prompt@1']);
  assert.equal('short_gate' in tk.versions, false);
  const packet = readJson(s.ws.abs(tk.packet.path));
  assert.equal('short_sleeve' in packet, false, 'a v1 packet carries no short evidence, stored reading or not');
  const prompt = fs.readFileSync(s.ws.abs(tk.prompt.path), 'utf8');
  assert.match(prompt, /cr-ticket-prompt@1/);
  assert.doesNotMatch(prompt, /SHORT_CANDIDATE|short sleeve/i);
  assert.throws(() => T.saveTicket(s.ws, { project_id: s.pid, ticket_id: tk.ticket_id, text: answer(tk) }), (e) => e.code === 'INVALID' && /proposal_type must be one of ACCUMULATE, LIMIT_TRAP, TRIM_EXIT, WATCH_ONLY, HARD_PASS\./.test(e.message));
  // A cr.ticket.v2 block does not answer a v1 ticket either.
  assert.throws(() => T.saveTicket(s.ws, { project_id: s.pid, ticket_id: tk.ticket_id, text: answer({ ...tk, versions: { ...tk.versions, format: T.FORMAT_V2 } }) }), (e) => e.code === 'INVALID' && /No cr\.ticket\.v1 JSON block/.test(e.message));
  const long = T.saveTicket(s.ws, { project_id: s.pid, ticket_id: tk.ticket_id, text: answer(tk, { proposal: { proposal_type: 'ACCUMULATE', entry_zone: { low_usd: 1.8, high_usd: 2.0, basis: 'range' }, upside_target: { price_usd: 3, basis: 'x' }, invalidation_trigger: { price_usd: 1.5, metric: null, statement: 'Below $1.50.' } }, prosecution: { verdict: 'thesis_damaged', fatal_flaws: [] } }) });
  assert.equal(long.receipt.desk.proposal_type, 'ACCUMULATE');
  assert.equal(long.receipt.desk.suggested_risk_usd, 500);
  assert.equal('short' in long.receipt.desk, false, 'a v1 receipt has no short block');
  assert.equal('short' in long.receipt.proposal, false);
  assert.equal('short' in T.view(s.ws, s.pid).ticket, false, 'and its view is as before');
});

test('a v2 ticket with a long proposal is sized by the same gate as v1, and the mandate still reads its block', (t) => {
  const s = setup(t);
  assert.equal(T.shortSleeveOn(s.ws), true);
  freshPrice(s.ws, CG, 2.0);
  const tk = withExitReadings(3, () => T.createTicket(s.ws, { project_id: s.pid, assistant: true })).ticket;
  assert.deepEqual([tk.versions.prompt, tk.versions.format, tk.versions.short_gate], ['cr-ticket-prompt@2', 'cr.ticket.v2', 'cr-short-gate@1']);
  const prompt = fs.readFileSync(s.ws.abs(tk.prompt.path), 'utf8');
  assert.match(prompt, /cr-ticket-prompt@2/);
  assert.match(prompt, /Gate 2, funding carry cap: annualized short funding carry better than -15% APR/);
  assert.match(prompt, /at least \$5,000,000 and an impact-price round trip of at most 1%/);
  assert.doesNotMatch(prompt, /\{\{[A-Z_]+\}\}/, 'every placeholder is filled');
  const long = { proposal: { proposal_type: 'ACCUMULATE', entry_zone: { low_usd: 1.8, high_usd: 2.0, basis: 'range' }, upside_target: { price_usd: 3, basis: 'x' }, invalidation_trigger: { price_usd: 1.5, metric: null, statement: 'Below $1.50.' } }, prosecution: { verdict: 'thesis_damaged', fatal_flaws: [] }, short: null };
  const out = T.saveTicket(s.ws, { project_id: s.pid, ticket_id: tk.ticket_id, text: answer(tk, long) });
  const d = out.receipt.desk;
  assert.deepEqual([d.proposal_type, d.model_proposal_type, d.suggested_risk_usd], ['ACCUMULATE', 'ACCUMULATE', 500]);
  assert.equal('short' in d, false, 'no short gate ran for a long proposal');
  assert.equal(out.receipt.proposal.short, null);
  assert.deepEqual(d.gate, T.gate({ researcher: { grade: tk.basis.researcher.grade }, held: tk.basis.held, exits: tk.basis.exits, native: tk.basis.native }, tk.sizing, 'ACCUMULATE'), 'the long gate is the v1 gate');
  assert.equal(require('../core/mandate-authority').prosecutionHoldOf(s.ws, out.receipt), null, 'a v2 block is read in its own format, not held as missing');
});

// ---------------------------------------------------------------------------
// The three gates, through a saved ticket

test('every gate passing: the short sleeve suggests $500 of paper risk, and no long field carries it', (t) => {
  const s = setup(t);
  const { tk, out, receipt } = shortTicket(s);
  const packet = readJson(s.ws.abs(tk.packet.path));
  assert.equal(packet.short_sleeve.schema_version, 'cr.short-evidence.v1');
  assert.equal(packet.short_sleeve.perp.state, 'verified');
  assert.deepEqual([packet.short_sleeve.perp.identity.agrees, packet.short_sleeve.perp.identity.basis], [true, 'ticker and price agreement']);
  const d = receipt.desk;
  const sh = d.short;
  assert.equal(sh.version, 'cr-short-gate@1');
  assert.deepEqual([sh.proposal_type, sh.risk_allowed, sh.suggested_risk_usd, sh.starter_risk_usd, sh.capped, sh.paper_only], ['SHORT_CANDIDATE', true, 500, 250, null, true]);
  assert.deepEqual([sh.gates.perp_liquidity.status, sh.gates.funding_carry.status, sh.gates.breakdown_confirmation.status], ['pass', 'pass', 'pass']);
  assert.deepEqual(sh.gates.breakdown_confirmation.confirmed, ['price_below_trigger']);
  assert.equal(sh.gates.funding_carry.short_carry_apr_pct, 10.95);
  // The firewall: what the PM Cohort book, the trader's book and the mandate read.
  assert.deepEqual([d.proposal_type, d.model_proposal_type, d.suggested_risk_usd, d.gate.capped], ['WATCH_ONLY', 'SHORT_CANDIDATE', 0, null]);
  assert.deepEqual([receipt.proposal.entry_zone, receipt.proposal.upside_target, receipt.proposal.invalidation_trigger.price_usd], [null, null, null]);
  assert.match(out.message, /WATCH_ONLY, suggested risk \$0\..*Short sleeve: SHORT_CANDIDATE passed every gate; suggested paper risk \$500 on the shadow book\./);
  for (const action of ['approve', 'halve']) assert.throws(() => T.decide(s.ws, s.pid, { receipt_id: receipt.receipt_id, action }), (e) => e.code === 'REFUSED' && /suggests no risk/.test(e.message), action);
  assert.equal(fs.existsSync(s.ws.abs('paper/positions.jsonl')), false, 'no long paper position was opened');
  assert.equal(T.integrityOf(s.ws, receipt).status, 'ok');
  const v = T.view(s.ws, s.pid).ticket;
  assert.deepEqual([v.proposal_type, v.suggested_risk_usd, v.short.suggested_risk_usd, v.status], ['WATCH_ONLY', 0, 500, 'pending_pm_review']);
});

test('gate 1, perp venue liquidity: thin, wide, missing, stale, unverified or unlisted caps the risk to $0', (t) => {
  const cases = [
    ['volume under $5M', { perp: { dayNtlVlm: '4999999.0' } }, 'fail', /24-hour notional volume \$4,999,999 is under \$5,000,000/],
    ['impact round trip over 1%', { perp: { impactPxs: ['1.988', '2.012'] } }, 'fail', /impact round trip is 1\.2%, over 1%/],
    ['volume unknown', { perp: { dayNtlVlm: null } }, 'unknown', /24-hour notional volume is unknown/],
    ['impact prices unknown', { perp: { impactPxs: null } }, 'unknown', /impact-price round trip is unknown/],
    ['no stored reading', { store: false }, 'unknown', /No perp reading is stored on this desk/],
    ['a stale reading', { perpOpts: { ageMs: 4 * 3600000 } }, 'unknown', /240 min old, past the 90-minute limit/],
    ['another token under the ticker', { perp: { oraclePx: '4.0', markPx: '4.0' } }, 'unknown', /may be another token under the same ticker/],
    ['no listing', { perpOpts: { coin: 'XOTHER' } }, 'fail', /lists no perp for this ticker/],
    ['no desk price to check the ticker against', { price: null }, 'unknown', /ticker match could not be checked: no stored price/],
  ];
  for (const [name, opts, status, words] of cases) {
    const s = setup(t);
    const { receipt } = shortTicket(s, opts);
    const sh = receipt.desk.short;
    assert.equal(sh.gates.perp_liquidity.status, status, name);
    assert.deepEqual([sh.suggested_risk_usd, sh.risk_allowed, sh.proposal_type, sh.capped.to], [0, false, 'WATCH_ONLY', 'WATCH_ONLY'], name);
    assert.match(sh.capped.reason, words, name);
    assert.equal(receipt.desk.suggested_risk_usd, 0, name);
  }
});

test('gate 2, the funding carry cap: a short paying worse than -15% APR is a crowded short', (t) => {
  // -0.00002 an hour is -17.52% APR; -0.0000171 is -14.98%; an unknown rate is unknown.
  const cases = [
    [{ funding: '-0.00002' }, 'fail', 0, -17.52],
    [{ funding: '-0.0000171' }, 'pass', 500, -14.98],
    [{ funding: '0.0' }, 'pass', 500, 0],
    [{ funding: null }, 'unknown', 0, null],
    [{ funding: 'n/a' }, 'unknown', 0, null],
  ];
  for (const [perp, status, risk, apr] of cases) {
    const s = setup(t);
    const sh = shortTicket(s, { perp }).receipt.desk.short;
    assert.equal(sh.gates.funding_carry.status, status, JSON.stringify(perp));
    assert.equal(sh.gates.funding_carry.short_carry_apr_pct, apr, 'an unknown rate is null, never 0');
    assert.equal(sh.suggested_risk_usd, risk, JSON.stringify(perp));
    if (status === 'fail') assert.match(sh.capped.reason, /Gate 2, funding carry \(fail\): Short funding carry is -17\.52% APR, not better than -15% APR: a crowded short\./);
    if (status === 'unknown') assert.match(sh.capped.reason, /Gate 2, funding carry \(unknown\): The funding rate is unknown\./);
  }
  // Exactly the floor does not pass: the carry must be strictly better.
  assert.equal(P.carryCheck({ funding_hourly: -15 / 100 / P.FUNDING_PERIODS_PER_YEAR }).status, 'fail');
});

test('gate 3, breakdown confirmation: no deterministic trigger, no risk', (t) => {
  const s = setup(t);
  // The stored price is above the support level the Prosecutor named.
  const none = shortTicket(s, { over: { short: { ...SHORT, breakdown_trigger_price_usd: 1.7 } } }).receipt.desk.short;
  assert.equal(none.gates.breakdown_confirmation.status, 'unknown', 'not confirmed, and some triggers could not be read');
  assert.equal(none.suggested_risk_usd, 0);
  assert.match(none.capped.reason, /Gate 3, breakdown confirmation \(unknown\): No breakdown trigger is confirmed \(\d could not be read\)\./);
  const price = none.gates.breakdown_confirmation.triggers.find((x) => x.id === 'price_below_trigger');
  assert.deepEqual([price.status, price.level_usd, price.price_usd], ['not_confirmed', 1.7, 2]);
  assert.equal(none.gates.breakdown_confirmation.triggers.find((x) => x.id === 'supply_lp_event').status, 'unknown', 'a source the desk cannot read is unknown, never assumed');
  // No level named at all.
  const s2 = setup(t);
  const unnamed = shortTicket(s2, { over: { short: { ...SHORT, breakdown_trigger_price_usd: null } } }).receipt.desk.short;
  assert.equal(unnamed.suggested_risk_usd, 0);
  // A fresh radar trigger for the verified coin confirms it.
  const s3 = setup(t);
  freshPrice(s3.ws, CG, 2.0);
  const snap = storePerp(s3.ws);
  RS.store(s3.ws, { snapshot: snap, records: [{ schema_version: SG.TRIGGER_FORMAT, scan_id: 'rs_fict', at: new Date(Date.now() - 3600000).toISOString(), coin: 'XMPL', triggers: [{ id: 'low_30d_break', kind: 'mark_under_30d_low', words: 'FICTIONAL' }] }] });
  const tk = T.createTicket(s3.ws, { project_id: s3.pid, assistant: true, force_prosecution: true }).ticket;
  const radar = T.saveTicket(s3.ws, { project_id: s3.pid, ticket_id: tk.ticket_id, text: answer(tk, { short: { ...SHORT, breakdown_trigger_price_usd: null } }) }).receipt.desk.short;
  assert.deepEqual([radar.gates.breakdown_confirmation.status, radar.gates.breakdown_confirmation.confirmed, radar.suggested_risk_usd], ['pass', ['radar_trigger'], 500]);
});

test('gate 3 from fees: a 40% drop of the last 7 days against the 30 confirms; a missing day is unknown, never zero', () => {
  const dates = SG.windowDates(Date.parse('2026-11-20T12:00:00Z'));
  assert.deepEqual([dates.length, dates[0], dates[29]], [30, '2026-10-21', '2026-11-19']);
  const daily = (early, late) => Object.fromEntries(dates.map((d, i) => [d, i >= 23 ? late : early]));
  const drop = SG.feeTrend(daily(1000, 500), dates);
  // avg30 = (23000 + 3500) / 30 = 883.33; 1 - 500 / 883.33 = 43.4%
  assert.deepEqual([drop.status, drop.drop_pct, drop.total_7d_usd, drop.total_30d_usd], ['known', 43.4, 3500, 26500]);
  // avg30 = (23000 + 4900) / 30 = 930; 1 - 700 / 930 = 24.73%
  assert.equal(SG.feeTrend(daily(1000, 700), dates).drop_pct, 24.73);
  const zeros = SG.feeTrend(daily(1000, 0), dates);
  assert.deepEqual([zeros.status, zeros.drop_pct, zeros.total_7d_usd], ['known', 100, 0], 'a reported zero is a reading');
  const gap = daily(1000, 0);
  delete gap[dates[28]];
  const missing = SG.feeTrend(gap, dates);
  assert.deepEqual([missing.status, missing.drop_pct, missing.observed_days], ['unknown', null, 29]);
  assert.match(missing.reason, /Only 29 of the 30 completed days were reported/);
  assert.equal(SG.feeTrend(daily(0, 0), dates).status, 'unknown', 'no positive total, no drop to measure');
  const sizing = { standard_risk_usd: 500, starter_risk_usd: 250 };
  const prosecution = { verdict: 'fatal_flaw', tests: { mercenary_emissions: { result: 'fail' } } };
  const perp = SG.perpEvidence({ symbol: 'XMPL', snapshot: { schema_version: SG.SNAPSHOT_VERSION, fetched_at: '2026-11-20T11:59:00Z', assets: P.parseMetaAndAssetCtxs([{ universe: [{ name: 'XMPL' }] }, [{ funding: '0.0000125', openInterest: '1.0', prevDayPx: '2.0', dayNtlVlm: '25000000.0', premium: '0.0', oraclePx: '2.0', markPx: '2.0', midPx: '2.0', impactPxs: ['1.999', '2.001'] }]]).assets }, price: { status: 'fresh', price_usd: 2.0, as_of: '2026-11-20T11:58:00Z', age_minutes: 2 }, now: Date.parse('2026-11-20T12:00:00Z') });
  const gateWith = (feeTrend) => SG.shortGate({ short: SG.normalizeShort({ ...SHORT, breakdown_trigger_price_usd: null }).short, prosecution, evidence: { perp, fee_trend: feeTrend, radar: { state: 'none' } }, price: { status: 'fresh', price_usd: 2.0, as_of: 'x', age_minutes: 2 }, sizing });
  const pass = gateWith({ state: 'read', fees: drop, revenue: { status: 'unknown', reason: 'no series' } });
  assert.deepEqual([pass.suggested_risk_usd, pass.gates.breakdown_confirmation.confirmed], [500, ['fee_drop:fees']]);
  assert.equal(gateWith({ state: 'read', fees: SG.feeTrend(daily(1000, 700), dates), revenue: missing }).suggested_risk_usd, 0, 'a 25% drop and an unknown revenue trend confirm nothing');
  assert.equal(gateWith({ state: 'unavailable', reason: 'none' }).suggested_risk_usd, 0);
});

test('what a SHORT_CANDIDATE must state: a ceiling above the price, a catalyst, a test it failed, and a verdict that fits', (t) => {
  const cases = [
    ['a ceiling at the price', { short: { ...SHORT, invalidation_ceiling_usd: 2.0 } }, /invalidation ceiling \$2 is not above the stored price \$2/],
    ['a ceiling under the price', { short: { ...SHORT, invalidation_ceiling_usd: 1.5 } }, /not above the stored price/],
    ['no ceiling', { short: { ...SHORT, invalidation_ceiling_usd: null } }, /No invalidation ceiling/],
    ['no catalyst', { short: { ...SHORT, breakdown_catalyst: 'soon' } }, /No concrete breakdown catalyst/],
    ['no failed test named', { short: { ...SHORT, failed_checks: [] } }, /None of the four Prosecutor tests is named as failed/],
    ['a test named as failed that passed', { short: { ...SHORT, failed_checks: ['tax_revenue'] } }, /names tax_revenue as failed, but its own test result is pass/],
    ['a thesis the prosecution says survives', { prosecution: { verdict: 'thesis_survives', fatal_flaws: [] } }, /contradicts itself/],
    ['no short block at all', { short: null }, /proposal carries no short block/],
  ];
  for (const [name, over, words] of cases) {
    const s = setup(t);
    const { receipt } = shortTicket(s, { over });
    const sh = receipt.desk.short;
    assert.deepEqual([sh.suggested_risk_usd, sh.proposal_type], [0, 'WATCH_ONLY'], name);
    assert.match(sh.capped.reason, words, name);
    // The model's proposal is kept beside the cap.
    assert.equal(sh.model_proposal.proposal_type, 'SHORT_CANDIDATE', name);
    assert.equal(sh.capped.from, 'SHORT_CANDIDATE', name);
    assert.equal(receipt.desk.model_proposal_type, 'SHORT_CANDIDATE', name);
    assert.equal(receipt.proposal.proposal_type, 'SHORT_CANDIDATE', name);
  }
  // The ceiling cannot be checked without a fresh price: unknown is never a pass.
  const sh = SG.shortGate({ short: SG.normalizeShort(SHORT).short, prosecution: { verdict: 'fatal_flaw', tests: { mercenary_emissions: { result: 'fail' } } }, evidence: {}, price: { status: 'stale', price_usd: 2, as_of: 'x', age_minutes: 400 }, sizing: { standard_risk_usd: 500, starter_risk_usd: 250 } });
  assert.equal(sh.requirements.invalidation_ceiling.status, 'unknown');
  assert.equal(sh.suggested_risk_usd, 0);
});

test('a capped short keeps the model\'s proposal as written, and a long plan on a short is dropped and said', (t) => {
  const s = setup(t);
  const over = { perp: { funding: '-0.00005' }, over: { proposal: { proposal_type: 'SHORT_CANDIDATE', entry_zone: { low_usd: 1.5, high_usd: 1.8, basis: 'x' }, upside_target: { price_usd: 3, basis: 'y' }, invalidation_trigger: { price_usd: 2.6, metric: { key: 'fees', below_30d_usd: 1000 }, statement: 'above' } } } };
  const { receipt, out } = shortTicket(s, over);
  const sh = receipt.desk.short;
  assert.equal(sh.suggested_risk_usd, 0);
  assert.deepEqual(sh.model_proposal, { proposal_type: 'SHORT_CANDIDATE', ...SHORT });
  assert.deepEqual(receipt.proposal.short, SHORT);
  assert.deepEqual([receipt.proposal.entry_zone, receipt.proposal.upside_target, receipt.proposal.invalidation_trigger.price_usd, receipt.proposal.invalidation_trigger.metric], [null, null, null, null], 'a price above the market written as a long trigger is not read as one');
  assert.ok(receipt.validation.errors.some((e) => /A SHORT_CANDIDATE has no long plan/.test(e)));
  assert.match(out.message, /Short sleeve: the desk capped SHORT_CANDIDATE to \$0 \(WATCH_ONLY\): Gate 2, funding carry \(fail\)/);
  assert.equal(receipt.desk.admission.price.status, 'unchecked', 'the long admission check has no long trigger to read');
  // The saved text is what the model wrote, pinned.
  assert.equal(sha256(fs.readFileSync(s.ws.abs(receipt.text.path), 'utf8')), receipt.text.sha256);
});

// ---------------------------------------------------------------------------
// The shadow book's arithmetic

const FREE = { fee_bps: 0, slippage_bps: 0, stop_min_pct: 5, max_notional_usd: 100000, pair_beta: null };

test('sizing: the quantity is the risk over the loss per unit at the stop, never the notional', () => {
  const z = SL.sizeShort({ risk_usd: 500, entry_px: 2, ceiling_px: 2.4, rules: FREE });
  assert.deepEqual([z.quantity, z.entry_fill_px, z.stop_fill_px, z.per_unit_loss_usd, z.notional_usd, z.risk_at_stop_usd, z.stop_distance_pct, z.capped_by_notional], ['1250', '2', '2.4', '0.4', '2500', '500', '20', false]);
  // Fees and slippage make the stop cost more per unit, so the position is smaller.
  const real = SL.sizeShort({ risk_usd: 500, entry_px: 2, ceiling_px: 2.4, rules: { ...FREE, fee_bps: 4.5, slippage_bps: 5 } });
  // entry fill 1.999, stop fill 2.4012, fees 0.00089955 + 0.00108054
  assert.deepEqual([real.entry_fill_px, real.stop_fill_px, real.per_unit_loss_usd], ['1.999', '2.4012', '0.40418009']);
  assert.ok(Number(real.quantity) < 1250);
  assert.ok(Math.abs(Number(real.risk_at_stop_usd) - 500) < 1e-9, 'the loss at the stop is the risk');
  // The notional cap binds before the risk does.
  const capped = SL.sizeShort({ risk_usd: 500, entry_px: 2, ceiling_px: 2.4, rules: { ...FREE, max_notional_usd: 1000 } });
  assert.deepEqual([capped.quantity, capped.notional_usd, capped.risk_at_stop_usd, capped.capped_by_notional], ['500', '1000', '200', true]);
  // A razor-thin stop is refused, not sized into a huge position.
  assert.throws(() => SL.sizeShort({ risk_usd: 500, entry_px: 2, ceiling_px: 2.02, rules: FREE }), (e) => e.code === 'REFUSED' && e.details.reason === 'STOP_TOO_TIGHT' && /1\.00% above the entry, under your 5% minimum stop distance/.test(e.message));
  for (const ceiling of [2, 1.9]) assert.throws(() => SL.sizeShort({ risk_usd: 500, entry_px: 2, ceiling_px: ceiling, rules: FREE }), (e) => e.details.reason === 'CEILING_NOT_ABOVE_ENTRY');
  assert.throws(() => SL.sizeShort({ risk_usd: 0, entry_px: 2, ceiling_px: 2.4, rules: FREE }), /No risk to size/);
});

test('short P&L: a fall is a gain, the stop costs the risk, and fees and funding are counted as they are', () => {
  const pos = { quantity: '1250', entry_fill_px: '2', fee_bps: 0 };
  assert.equal(SL.pnlOf({ ...pos, exit_px: '1.5' }).pnl_usd, '625');
  assert.equal(SL.pnlOf({ ...pos, exit_px: '2.4' }).pnl_usd, '-500', 'stopped out: exactly -1R');
  assert.equal(SL.pnlOf({ ...pos, exit_px: '2' }).pnl_usd, '0');
  const fees = SL.pnlOf({ ...pos, fee_bps: 10, exit_px: '1.5' });
  // 1250 x 2 x 0.001 + 1250 x 1.5 x 0.001 = 2.5 + 1.875
  assert.deepEqual([fees.price_pnl_usd, fees.fees_usd, fees.pnl_usd], ['625', '4.375', '620.625']);
  assert.equal(SL.pnlOf({ ...pos, exit_px: '2', funding_usd: '-12.5' }).pnl_usd, '-12.5', 'funding paid is a cost');
  assert.equal(SL.pnlOf({ ...pos, exit_px: '2', funding_usd: '3.25' }).pnl_usd, '3.25', 'funding received is income');
  // With fees and slippage, the stop fill costs the sized risk.
  const z = SL.sizeShort({ risk_usd: 250, entry_px: 2, ceiling_px: 2.4, rules: { ...FREE, fee_bps: 4.5, slippage_bps: 5 } });
  const stopped = SL.pnlOf({ quantity: z.quantity, entry_fill_px: z.entry_fill_px, exit_px: z.stop_fill_px, fee_bps: 4.5 });
  assert.ok(Math.abs(Number(stopped.pnl_usd) + 250) < 1e-9, stopped.pnl_usd);
});

test('the BTC pair: a long BTC leg of beta x notional, and unknown without a beta', () => {
  const none = SL.pairOf({ short_pnl_usd: '100', notional_usd: '2500', beta: null, btc_entry_px: '60000', btc_px: '66000', fee_bps: 0 });
  assert.deepEqual([none.status, none.pair_pnl_usd, none.btc_leg_pnl_usd], ['unknown', null, null], 'no beta is assumed');
  assert.match(none.reason, /No pair beta is set/);
  const up = SL.pairOf({ short_pnl_usd: '-100', notional_usd: '2500', beta: 1, btc_entry_px: '60000', btc_px: '66000', fee_bps: 0 });
  assert.deepEqual([up.status, up.hedge_notional_usd, up.btc_leg_pnl_usd, up.pair_pnl_usd], ['known', '2500', '250', '150']);
  const half = SL.pairOf({ short_pnl_usd: '625', notional_usd: '2500', beta: 0.5, btc_entry_px: '60000', btc_px: '54000', fee_bps: 0 });
  assert.deepEqual([half.hedge_notional_usd, half.btc_leg_pnl_usd, half.pair_pnl_usd], ['1250', '-125', '500']);
  assert.equal(SL.pairOf({ short_pnl_usd: '1', notional_usd: '2500', beta: 1, btc_entry_px: null, btc_px: '1', fee_bps: 0 }).status, 'unknown');
});

test('a reading: funding for the hours it covers, the stop before the target, and unknown hours said', () => {
  const p = { position_id: 'ss_0000000000000001', quantity: '1250', ceiling_px: '2.4', stop_fill_px: '2.4012', target_px: '1.2', rules: { slippage_bps: 5 }, funding_usd: '0', funding_unknown_hours: 0, funding_through: '2026-11-20T12:00:00.000Z' };
  // One hour at +0.0000125 on 1250 x $2: the short receives $0.03125.
  const [m1] = SL.applyReading(p, { at: '2026-11-20T13:00:00.000Z', last_px: 2, high_px: 2, low_px: 2, funding_hourly: 0.0000125, btc_px: 60000 });
  assert.deepEqual([m1.event, m1.funding_usd_total, m1.funding_unknown_hours_total, m1.last_px, m1.btc_px], ['mark', '0.03125', 0, '2', '60000']);
  // A negative rate is paid by the short.
  assert.equal(SL.applyReading(p, { at: '2026-11-20T13:00:00.000Z', last_px: 2, funding_hourly: -0.0001 })[0].funding_usd_total, '-0.25');
  // Six hours since the last reading: 1.5 are covered by this one, 4.5 are unknown.
  const [gap] = SL.applyReading(p, { at: '2026-11-20T18:00:00.000Z', last_px: 2, funding_hourly: 0.0000125 });
  assert.deepEqual([gap.funding_usd_total, gap.funding_unknown_hours_total], ['0.046875', 4.5]);
  // No rate: every hour is unknown, and nothing is added as if it were zero.
  const [norate] = SL.applyReading(p, { at: '2026-11-20T13:00:00.000Z', last_px: 2, funding_hourly: null });
  assert.deepEqual([norate.funding_usd_total, norate.funding_unknown_hours_total], ['0', 1]);
  // At or above the ceiling: stopped at the stop fill.
  const stop = SL.applyReading(p, { at: '2026-11-20T13:00:00.000Z', last_px: 2.3, high_px: 2.4, low_px: 2.2, funding_hourly: 0 });
  assert.deepEqual(stop.map((e) => [e.event, e.reason || null, e.exit_px || null]), [['mark', null, null], ['close', 'stopped', '2.4012']]);
  // One reading shows both the stop and the target: the stop is taken.
  const both = SL.applyReading(p, { at: '2026-11-20T13:00:00.000Z', last_px: 1.5, high_px: 2.5, low_px: 1.1, funding_hourly: 0 });
  assert.equal(both[1].reason, 'stopped');
  // The target alone: bought back a little above it.
  const target = SL.applyReading(p, { at: '2026-11-20T13:00:00.000Z', last_px: 1.2, high_px: 1.6, low_px: 1.15, funding_hourly: 0 });
  assert.deepEqual([target[1].reason, target[1].exit_px], ['target', '1.2006']);
  // A reading with no price values nothing and reads no stop.
  const blind = SL.applyReading(p, { at: '2026-11-20T13:00:00.000Z', last_px: null, funding_hourly: 0.0000125 });
  assert.deepEqual([blind.length, blind[0].last_px, blind[0].funding_unknown_hours_total], [1, null, 1]);
  assert.deepEqual(SL.applyReading(p, { at: '2026-11-20T11:00:00.000Z', last_px: 2 }), [], 'a reading from before the last one changes nothing');
});

test('the book opens only what a saved gate allowed, at the desk\'s own stored price, under Eric\'s rules', (t) => {
  const s = setup(t);
  const { receipt } = shortTicket(s);
  const rid = receipt.receipt_id;
  const before = hashTree(s.root);
  const v0 = SL.view(s.ws);
  assert.deepEqual([v0.book, v0.paper_only, v0.positions.length, v0.rules_missing], ['cr-shadow-short@1', true, 0, []]);
  assert.deepEqual(hashTree(s.root), before, 'reading the book writes nothing');
  assert.throws(() => SL.open(s.ws, { project_id: s.pid, receipt_id: rid, action: 'veto' }), /approve .* or halve/);
  const opened = SL.open(s.ws, { project_id: s.pid, receipt_id: rid, action: 'approve', request_id: 'req-short-0001' });
  assert.equal(opened.status, 'opened');
  const p = opened.position;
  // Entry from the stored impact bid ($1.999), not from any caller.
  assert.deepEqual([p.side, p.coin, p.decision, p.risk_usd, p.entry.reference_px, p.entry.basis, p.ceiling_px, p.target_px], ['SHORT', 'XMPL', 'approve', '500', '1.999', 'impact_bid', '2.5', '1.2']);
  const want = SL.sizeShort({ risk_usd: 500, entry_px: 1.999, ceiling_px: 2.5, rules: { ...BOOK } });
  assert.deepEqual([p.quantity, p.notional_usd, p.stop_fill_px], [want.quantity, want.notional_usd, want.stop_fill_px]);
  assert.ok(Math.abs(Number(p.risk_at_stop_usd) - 500) < 1e-9);
  assert.equal(SL.open(s.ws, { project_id: s.pid, receipt_id: rid, action: 'approve', request_id: 'req-short-0001' }).status, 'unchanged', 'the same request again opens nothing');
  assert.equal(SL.open(s.ws, { project_id: s.pid, receipt_id: rid, action: 'halve' }).status, 'unchanged', 'one live short per ticket');
  assert.equal(SL.view(s.ws).positions.length, 1);
  // The long books are untouched by a short.
  for (const rel of ['paper/positions.jsonl', 'paper/trader']) assert.equal(fs.existsSync(s.ws.abs(rel)), false, rel);
  // Marked from the stored reading: the price fell to $1.50.
  storePerp(s.ws, { markPx: '1.5', oraclePx: '1.5', midPx: '1.5', impactPxs: ['1.499', '1.501'] }, { ageMs: 0 });
  const marked = SL.markFromSnapshot(s.ws, { now: Date.now() + 1000 });
  assert.deepEqual([marked.marked, marked.closed], [1, []]);
  const open = SL.view(s.ws).positions[0];
  assert.deepEqual([open.status, open.pnl.kind, open.pnl.at_px], ['open', 'unrealized', '1.5']);
  assert.ok(Number(open.pnl.pnl_usd) > 0 && open.pnl.r_multiple > 0, 'the short gains when the price falls');
  // Then through the ceiling: stopped, and the loss is the risk.
  storePerp(s.ws, { markPx: '2.6', oraclePx: '2.6', midPx: '2.6', impactPxs: ['2.599', '2.601'] }, { ageMs: 0 });
  const stopped = SL.markFromSnapshot(s.ws, { now: Date.now() + 5000 });
  assert.deepEqual(stopped.closed.map((c) => c.reason), ['stopped']);
  const view = SL.view(s.ws);
  const closed = view.positions[0];
  assert.deepEqual([closed.status, closed.closed.reason, closed.closed.exit_px], ['closed', 'stopped', want.stop_fill_px]);
  assert.ok(Math.abs(Number(closed.pnl.price_pnl_usd) - Number(closed.pnl.fees_usd) + 500) < 1e-6, 'price and fees at the stop are the risk');
  assert.deepEqual([view.totals.closed, view.totals.stopped, view.totals.open], [1, 1, 0]);
  assert.equal(SL.markFromSnapshot(s.ws, { now: Date.now() + 9000 }).marked, 0, 'a closed short is not marked again');
});

test('halve is the starter tranche, and what the book refuses', (t) => {
  const s = setup(t);
  const { receipt } = shortTicket(s);
  const rid = receipt.receipt_id;
  // A changed receipt is not sized: the gate is recomputed from the pinned packet.
  const file = s.ws.abs(`projects/${s.pid}/tickets/receipts/${rid}.json`);
  const original = fs.readFileSync(file, 'utf8');
  const forged = JSON.parse(original);
  forged.desk.short.suggested_risk_usd = 5000;
  atomicWrite(file, jsonText(forged));
  assert.throws(() => SL.open(s.ws, { project_id: s.pid, receipt_id: rid, action: 'approve' }), (e) => e.code === 'INTEGRITY' && /suggests \$500, not the \$5000 on the receipt/.test(e.message));
  atomicWrite(file, original);
  // A stale stored reading is no entry price.
  storePerp(s.ws, {}, { ageMs: 5 * 3600000 });
  assert.throws(() => SL.open(s.ws, { project_id: s.pid, receipt_id: rid, action: 'halve' }), (e) => e.details.reason === 'NO_ENTRY_PRICE' && /never from its caller/.test(e.message));
  // A restored copy on hold opens nothing.
  storePerp(s.ws);
  atomicWrite(s.ws.abs('config/restored-copy.json'), jsonText({ research_held: true }));
  assert.throws(() => SL.open(s.ws, { project_id: s.pid, receipt_id: rid, action: 'halve' }), (e) => e.code === 'RESTORE_HELD');
  fs.unlinkSync(s.ws.abs('config/restored-copy.json'));
  const half = SL.open(s.ws, { project_id: s.pid, receipt_id: rid, action: 'halve' });
  assert.deepEqual([half.status, half.position.risk_usd, half.position.suggested_risk_usd, half.position.decision], ['opened', '250', '500', 'halve']);
  assert.ok(Math.abs(Number(half.position.risk_at_stop_usd) - 250) < 1e-9);
  // Undo: the position never counts, and the ticket can be opened again.
  assert.equal(SL.voidPosition(s.ws, { position_id: half.position.position_id, reason: 'FICTIONAL undo' }).status, 'voided');
  assert.deepEqual([SL.view(s.ws).totals.voided, SL.view(s.ws).totals.open], [1, 0]);
  assert.equal(SL.open(s.ws, { project_id: s.pid, receipt_id: rid, action: 'approve' }).status, 'opened');
  // Too old: the gate read the market as it was then.
  assert.throws(() => SL.open(s.ws, { project_id: s.pid, receipt_id: rid, action: 'approve', now: Date.now() + 80 * 3600000 }), (e) => e.code === 'REFUSED');
});

test('a capped ticket, a long ticket and unset rules open nothing', (t) => {
  const capped = setup(t);
  const c = shortTicket(capped, { perp: { funding: '-0.00005' } }).receipt;
  assert.throws(() => SL.open(capped.ws, { project_id: capped.pid, receipt_id: c.receipt_id, action: 'approve' }), (e) => e.details.reason === 'NO_RISK' && /crowded short/.test(e.message));
  const norules = setup(t, { book: null });
  const n = shortTicket(norules).receipt;
  assert.equal(n.desk.short.suggested_risk_usd, 500);
  assert.throws(() => SL.open(norules.ws, { project_id: norules.pid, receipt_id: n.receipt_id, action: 'approve' }), (e) => e.details.reason === 'RULES_UNSET' && /no fee_bps, slippage_bps, stop_min_pct, max_notional_usd/.test(e.message) && /None has a default/.test(e.message));
  assert.equal(fs.existsSync(norules.ws.abs(SL.LEDGER_REL)), false);
  const long = setup(t);
  freshPrice(long.ws, CG, 2.0);
  const tk = withExitReadings(3, () => T.createTicket(long.ws, { project_id: long.pid, assistant: true })).ticket;
  const lr = T.saveTicket(long.ws, { project_id: long.pid, ticket_id: tk.ticket_id, text: answer(tk, { short: null, proposal: { proposal_type: 'WATCH_ONLY' }, prosecution: { verdict: 'thesis_damaged', fatal_flaws: [] } }) }).receipt;
  assert.throws(() => SL.open(long.ws, { project_id: long.pid, receipt_id: lr.receipt_id, action: 'approve' }), (e) => e.details.reason === 'NOT_A_SHORT');
});

test('the sleeve is paper only: no key, no network, no order, and the protected books are not touched or called', () => {
  const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
  for (const rel of ['dashboard/core/short-gate.js', 'dashboard/core/short-ledger.js', 'dashboard/core/perp-physics.js', 'dashboard/core/radar-store.js']) {
    const src = read(rel);
    for (const re of [/process\.env/, /\bfetch\(/, /https?:\/\//, /api[_-]?key/i, /private[_-]?key/i, /signTransaction|signer|wallet/i, /child_process/]) assert.doesNotMatch(src, re, `${rel} ${re}`);
    assert.doesNotMatch(src, /require\(['"]\.\/(paper|paper-trader|trade-risk|public-feeds)['"]\)/, `${rel} calls no long book and no feed`);
  }
  // tickets.js sizes from stored, frozen evidence: it never requires the feeds.
  assert.doesNotMatch(read('dashboard/core/tickets.js'), /public-feeds/);
  // The only arithmetic the ledger uses is the desk's exact decimals.
  assert.match(read('dashboard/core/short-ledger.js'), /require\('\.\/decimal'\)/);
});
