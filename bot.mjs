// Naiwa Forex — conservative spot-FX paper bot for the predicted.gg race.
// Trend-following long/flat book over four USD pairs. No shorting, no leverage:
// a pair is either held at its capped weight or not held at all.
// Orders carry client_order_id "mf1.<commit8>.<n>"; the counter lives in the
// state file so tags stay monotonic across restarts. The API key is read from
// the CT_API_KEY environment variable only and is never written to disk here.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url));
const CFG = JSON.parse(readFileSync(join(ROOT, 'config.json'), 'utf8'));
const LIVE = process.env.DRY_RUN === '0';
const SINGLE = process.env.ONCE === '1';
const HOST = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const STATE_PATH = process.env.STATE_FILE || join(ROOT, '.state.json');
const CADENCE_MS = Math.max(60, Number(process.env.POLL_INTERVAL_SEC) || CFG.poll_sec || 300) * 1000;

const stamp = () => new Date().toISOString();
const note = (...parts) => console.log(`[${stamp()}]`, ...parts);
const todayUtc = () => stamp().slice(0, 10);

function freshState() {
  return {
    seq: 0, samples: {}, entryAt: {}, bannedDay: {}, editsToday: {},
    dayKey: null, dayOpenEquity: null, peakEquity: null, halted: false,
  };
}
function readState() {
  if (!existsSync(STATE_PATH)) return freshState();
  try { return { ...freshState(), ...JSON.parse(readFileSync(STATE_PATH, 'utf8')) }; }
  catch { return freshState(); }
}
function persist(state) {
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
}

async function getJson(url, init = {}, budgetMs = 20000) {
  const reply = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(budgetMs),
    headers: { accept: 'application/json', 'content-type': 'application/json', ...(init.headers || {}) },
  });
  const body = await reply.text();
  if (!reply.ok) throw new Error(`HTTP ${reply.status} from ${new URL(url).host}: ${body.slice(0, 180)}`);
  return JSON.parse(body);
}
function authed(path, init = {}) {
  const key = process.env.CT_API_KEY;
  if (!key) throw new Error('CT_API_KEY is not set');
  return getJson(HOST + path, { ...init, headers: { authorization: `Bearer ${key}` } }, 30000);
}

// Yahoo's public chart endpoint quotes each pair as e.g. EURUSD=X. It is only
// the signal source; fills happen on predicted.gg at its own prices.
async function quotePairs(pairs) {
  const quotes = new Map();
  for (const pair of pairs) {
    const ticker = pair.split('.')[0].replace('-', '') + '=X';
    try {
      const doc = await getJson(
        `https://query1.finance.yahoo.com/v8/finance/chart/${ticker}?interval=5m&range=1d`,
        { headers: { 'user-agent': 'Mozilla/5.0' } });
      const px = Number(doc?.chart?.result?.[0]?.meta?.regularMarketPrice);
      if (px > 0) quotes.set(pair, px);
    } catch (err) {
      note(pair, 'quote failed:', err.message);
    }
  }
  return quotes;
}

// Fast/slow moving-average gap, expressed relative to the slow average.
// Returns 1 (uptrend), -1 (downtrend), 0 (flat tape) or null while warming up.
export function trendSignal(series, fast = CFG.ma.fast, slow = CFG.ma.slow, band = CFG.ma.threshold) {
  if (series.length < slow) return null;
  const avg = xs => xs.reduce((sum, x) => sum + x, 0) / xs.length;
  const gap = (avg(series.slice(-fast)) - avg(series.slice(-slow))) / avg(series.slice(-slow));
  if (gap > band) return 1;
  if (gap < -band) return -1;
  return 0;
}

async function submit(state, fields) {
  state.seq += 1;
  const tag = `mf1.${(process.env.RACE_COMMIT8 || 'dryrun00').toLowerCase()}.${state.seq}`;
  const payload = { client_order_id: tag, asset_class: 'fx', time_in_force: CFG.time_in_force, ...fields };
  if (!LIVE) {
    note('dry-run order', JSON.stringify(payload));
    return { dry: true };
  }
  const ack = await authed('/v1/orders', { method: 'POST', body: JSON.stringify(payload) });
  note('order', payload.side, payload.symbol, payload.notional || payload.qty,
    'tag=' + tag, 'status=' + (ack.order?.status || 'accepted'));
  return ack;
}

function weightFor(pair) {
  const table = CFG.per_symbol_frac;
  if (typeof table === 'number') return table;
  return table[pair] ?? table.default ?? 0.05;
}

async function cycle(state) {
  const day = todayUtc();
  const [account, book] = await Promise.all([authed('/v1/account'), authed('/v1/positions')]);
  const equity = Number(account.equity ?? account.equity_usd ?? 0);
  if (!(equity > 0)) throw new Error('account equity missing');
  if (state.dayKey !== day) {
    state.dayKey = day;
    state.dayOpenEquity = equity;
    state.editsToday = {};
  }
  state.peakEquity = Math.max(state.peakEquity || equity, equity);
  const dayMove = equity / state.dayOpenEquity - 1;
  const peakMove = equity / state.peakEquity - 1;
  if (peakMove <= -0.02) state.halted = true;
  const flatten = state.halted || dayMove <= -0.008;
  const cautious = !flatten && dayMove <= -0.005;
  if (flatten) note(`risk-off: day ${(dayMove * 100).toFixed(2)}%, from peak ${(peakMove * 100).toFixed(2)}%`);

  const held = new Map((book.items || []).map(p =>
    [String(p.symbol), { qty: Number(p.qty || 0), qtyText: String(p.qty || '0') }]));
  const quotes = await quotePairs(CFG.symbols);

  let gross = 0;
  for (const [pair, pos] of held) {
    const px = quotes.get(pair);
    if (px) gross += Math.abs(pos.qty * px);
  }

  for (const pair of CFG.symbols) {
    const px = quotes.get(pair);
    if (!px) { note(pair, 'no quote this cycle'); continue; }
    const series = state.samples[pair] || [];
    series.push(px);
    while (series.length > 96) series.shift();
    state.samples[pair] = series;

    const pos = held.get(pair) || { qty: 0, qtyText: '0' };
    const current = pos.qty * px;
    const trend = trendSignal(series);

    let desired = 0;
    if (!flatten && trend === 1 && state.bannedDay[pair] !== day) {
      desired = equity * weightFor(pair) * (cautious ? 0.5 : 1);
      const room = equity * CFG.total_frac - (gross - current);
      if (desired > room) desired = Math.max(current, room);
    }
    const entry = state.entryAt[pair];
    if (pos.qty > 0 && entry && px / entry - 1 <= -0.03) {
      desired = 0;
      state.bannedDay[pair] = day;
      note(pair, 'hard stop at -3% from entry');
    }
    if (trend === null && !flatten) continue; // still collecting the slow window

    const delta = desired - current;
    // Skip dust-sized rebalances: FX spreads would eat any edge they carry.
    if (Math.abs(delta) < equity * 0.003) continue;
    if (desired > 0 && (state.editsToday[pair] || 0) >= (CFG.max_changes_per_day || 4)) continue;

    try {
      if (delta > 0) {
        await submit(state, { symbol: pair, side: 'buy', type: 'market', notional: delta.toFixed(2) });
        state.entryAt[pair] = px;
      } else {
        const qty = desired === 0
          ? pos.qtyText
          : (Math.floor(Math.min(pos.qty, Math.abs(delta) / px) * 100) / 100).toFixed(2);
        if (!(Number(qty) > 0)) continue;
        await submit(state, { symbol: pair, side: 'sell', type: 'market', qty });
        if (desired === 0) delete state.entryAt[pair];
      }
      state.editsToday[pair] = (state.editsToday[pair] || 0) + 1;
      gross += delta;
    } catch (err) {
      note(pair, 'order refused:', err.message);
    }
  }
  persist(state);
}

async function run() {
  if (LIVE && !/^[0-9a-f]{8}$/i.test(process.env.RACE_COMMIT8 || ''))
    throw new Error('live trading needs RACE_COMMIT8 set to the submitted commit prefix');
  note(`Naiwa Forex starting, live=${LIVE}, cadence=${CADENCE_MS / 1000}s, pairs=${CFG.symbols.join(' ')}`);
  const state = readState();
  for (;;) {
    try { await cycle(state); } catch (err) { note('cycle error:', err.message); }
    persist(state);
    if (SINGLE) break;
    await new Promise(done => setTimeout(done, CADENCE_MS));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  run().catch(err => { console.error(err.message); process.exit(1); });
