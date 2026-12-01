'use strict';
// The free public feeds the Tier-0 radar and the Prosecutor short backtest
// read (2026-12-01): Hyperliquid's info endpoint and DefiLlama's fee series
// and price endpoints. Keyless, on three fixed origins, and nothing else.
//
// No key, cookie or header that names this desk or its owner is ever sent,
// no Alchemy compute unit is spent and no model is called. Every request has
// a time limit and a size limit, and an answer that is not JSON is an error,
// never an empty reading. tickets.js does not require this file: a ticket is
// sized from stored, frozen evidence only.

const ORIGINS = Object.freeze({
  hyperliquid: 'https://api.hyperliquid.xyz',
  llama: 'https://api.llama.fi',
  llama_coins: 'https://coins.llama.fi',
});
const ALLOWED = new Set(Object.values(ORIGINS));
const TIMEOUT_MS = 20000;
const MAX_BYTES = 16 * 1024 * 1024;
const ID_RE = /^[a-z0-9][a-z0-9._-]{0,119}$/;
const COIN_RE = /^[A-Za-z0-9]{1,20}$/;

class FeedError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

// One JSON request to a fixed origin. Throws a FeedError; never returns a
// partial or guessed answer.
async function requestJson(url, { method = 'GET', body = null, fetchImpl = globalThis.fetch, timeoutMs = TIMEOUT_MS, maxBytes = MAX_BYTES } = {}) {
  let u;
  try { u = new URL(url); } catch (_) { throw new FeedError('INVALID', 'Not a URL.'); }
  if (u.protocol !== 'https:' || !ALLOWED.has(u.origin) || u.username || u.password) throw new FeedError('REFUSED', `${u.origin} is not one of the radar's public feeds.`);
  if (typeof fetchImpl !== 'function') throw new FeedError('UNAVAILABLE', 'No fetch is available.');
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  let res;
  let text;
  try {
    res = await fetchImpl(u.toString(), {
      method,
      headers: body === null ? { Accept: 'application/json' } : { Accept: 'application/json', 'Content-Type': 'application/json' },
      ...(body === null ? {} : { body: JSON.stringify(body) }),
      redirect: 'error',
      signal: ctl.signal,
    });
    text = await res.text();
  } catch (err) {
    throw new FeedError(ctl.signal.aborted ? 'TIMEOUT' : 'NETWORK', ctl.signal.aborted ? `${u.origin} did not answer within ${Math.round(timeoutMs / 1000)} s.` : `${u.origin} could not be reached: ${String(err && err.message || err).slice(0, 160)}`);
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) throw new FeedError(res.status === 429 ? 'RATE_LIMITED' : 'HTTP', `${u.origin} answered HTTP ${res.status}.`, { http_status: res.status });
  if (Buffer.byteLength(text) > maxBytes) throw new FeedError('TOO_LARGE', `${u.origin} answered more than ${Math.round(maxBytes / 1048576)} MB.`);
  try {
    return JSON.parse(text);
  } catch (_) {
    throw new FeedError('NOT_JSON', `${u.origin} answered something that is not JSON.`);
  }
}

// Tier-0A, one call: every listed perp's mark, oracle, volume, open interest,
// funding and impact prices.
function hyperliquidMetaAndAssetCtxs(opts = {}) {
  return requestJson(`${ORIGINS.hyperliquid}/info`, { ...opts, method: 'POST', body: { type: 'metaAndAssetCtxs' } });
}

// Daily candles for one coin, for the 30-day low. Opt-in only: it is one more
// request per coin, so the radar asks it only when told to (--candles).
function hyperliquidDailyCandles(coin, { days = 31, now = Date.now(), ...opts } = {}) {
  if (!COIN_RE.test(String(coin))) throw new FeedError('INVALID', `Not a venue coin name: ${JSON.stringify(String(coin).slice(0, 30))}`);
  return requestJson(`${ORIGINS.hyperliquid}/info`, { ...opts, method: 'POST', body: { type: 'candleSnapshot', req: { coin, interval: '1d', startTime: now - days * 86400000, endTime: now } } });
}

// Tier-0B: DefiLlama's own daily series for one bound entity, from the same
// URL the desk's fundamentals use (core/fundamentals.js metricUrl).
function llamaFeeSeries(slug, type, opts = {}) {
  return requestJson(require('./fundamentals').metricUrl(slug, type), opts);
}

// DefiLlama's current price for CoinGecko IDs, one request for all of them.
// Used only to check that a venue coin and a bound entity are the same token.
function llamaPrices(geckoIds, opts = {}) {
  const ids = [...new Set(geckoIds)].filter((g) => typeof g === 'string' && ID_RE.test(g));
  if (!ids.length) return Promise.resolve({ coins: {} });
  return requestJson(`${ORIGINS.llama_coins}/prices/current/${ids.map((g) => `coingecko:${g}`).join(',')}`, opts);
}

module.exports = { ORIGINS, TIMEOUT_MS, MAX_BYTES, ID_RE, COIN_RE, FeedError, requestJson, hyperliquidMetaAndAssetCtxs, hyperliquidDailyCandles, llamaFeeSeries, llamaPrices };
