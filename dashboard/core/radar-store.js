'use strict';
// Where a local desk keeps what the Tier-0 radar read (2026-12-01): the
// latest perp snapshot and the trigger records, under market-data/radar/.
// Derived and refetchable, kept with the market data. The Prosecutor's v2
// ticket freezes a reading from here into its packet (core/tickets.js); a desk
// with nothing stored here suggests no short risk, because a missing reading
// is never a pass.
//
// Written only under the workspace lock, by the radar when it is told to
// store (dashboard/scripts/tier0-radar.js --workspace <dir> --store). The
// online desk has no job that writes here yet.

const fs = require('fs');
const path = require('path');
const { withLock, replaceFile } = require('./ops');
const { readJson, jsonText, mkdirp } = require('./fsx');
const G = require('./short-gate');

// The trigger file keeps its newest lines only: it is a reading, not a ledger.
const KEEP_LINES = 5000;

function readSnapshot(ws) {
  const s = readJson(ws.abs(G.PERP_SNAPSHOT_REL), null);
  return s && s.schema_version === G.SNAPSHOT_VERSION && Array.isArray(s.assets) ? s : null;
}

// Every stored trigger record that reads; a line that does not parse is left out.
function readTriggers(ws) {
  let text;
  try { text = fs.readFileSync(ws.abs(G.TRIGGERS_REL), 'utf8'); } catch (_) { return []; }
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { const r = JSON.parse(line); if (r && r.schema_version === G.TRIGGER_FORMAT) out.push(r); } catch (_) { /* not a record */ }
  }
  return out;
}

function store(ws, { snapshot, records = [] }) {
  if (!snapshot || snapshot.schema_version !== G.SNAPSHOT_VERSION || !Array.isArray(snapshot.assets)) throw new Error(`Not a ${G.SNAPSHOT_VERSION} snapshot.`);
  const lines = records.filter((r) => r && r.schema_version === G.TRIGGER_FORMAT).map((r) => JSON.stringify(r));
  return withLock(ws, 'radar store', () => {
    const snapAbs = ws.abs(G.PERP_SNAPSHOT_REL);
    mkdirp(path.dirname(snapAbs));
    replaceFile(ws, snapAbs, jsonText(snapshot));
    if (lines.length) {
      const trigAbs = ws.abs(G.TRIGGERS_REL);
      let cur = [];
      try { cur = fs.readFileSync(trigAbs, 'utf8').split('\n').filter(Boolean); } catch (_) { cur = []; }
      replaceFile(ws, trigAbs, `${[...cur, ...lines].slice(-KEEP_LINES).join('\n')}\n`);
    }
    return { snapshot: G.PERP_SNAPSHOT_REL, triggers: G.TRIGGERS_REL, assets: snapshot.assets.length, records: lines.length };
  });
}

module.exports = { KEEP_LINES, readSnapshot, readTriggers, store };
