// Naiwa Forex — slow macro trend with a volatility gate for the
// predicted.gg FX race. Deliberately the slowest book of the five: it
// reads hourly closes (seeded from Yahoo, a month of history), compares
// the 24-hour mean with the 96-hour mean, and only holds a pair when
// the slow trend is up AND realised hourly volatility sits in a calm
// band — dead tape has no trend to harvest and storm tape whipsaws a
// weekly race. Position size scales inversely with volatility inside
// per-pair caps and a 30% total cap; entries split into two tranches
// half a day apart. Long/flat only, no shorting, no leverage. UTC-day
// kill switches: halve at -0.5%, flat at -0.8%, halt at -2% from peak;
// per-pair -3% hard stop. Orders carry client_order_id
// "mf1.<commit8>.<n>" from a persistent counter; the API key comes from
// CT_API_KEY in the environment only.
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

const note = (...parts) => console.log(`[${new Date().toISOString()}]`, ...parts);
const todayUtc = () => new Date().toISOString().slice(0, 10);

function freshState() {
  return { seq: 0, entryAt: {}, bannedDay: {}, editsToday: {}, tranches: {},
           dayKey: null, dayOpenEquity: null, peakEquity: null, halted: false };
}
function readState() {
  if (!existsSync(STATE_PATH)) return freshState();
  try { return { ...freshState(), ...JSON.parse(readFileSync(STATE_PATH, 'utf8')) }; }
  catch { return freshState(); }
}
const persist = state => writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));

async function getJson(url, init = {}, budgetMs = 20000) {
  const reply = await fetch(url, { ...init, signal: AbortSignal.timeout(budgetMs),
    headers: { accept: 'application/json', 'content-type': 'application/json',
               'user-agent': 'Mozilla/5.0', ...(init.headers || {}) } });
  const body = await reply.text();
  if (!reply.ok) throw new Error(`HTTP ${reply.status} from ${new URL(url).host}: ${body.slice(0, 180)}`);
  return JSON.parse(body);
}
function authed(path, init = {}) {
  const key = process.env.CT_API_KEY;
  if (!key) throw new Error('CT_API_KEY is not set');
  return getJson(HOST + path, { ...init, headers: { authorization: `Bearer ${key}` } }, 30000);
}

// Hourly closes for a month: the slow averages need days, not minutes.
async function hourlySeries(pairs) {
  const out = new Map();
  for (const pair of pairs) {
    const ticker = pair.split('.')[0].replace('-', '') + '=X';
    try {
      const doc = await getJson(
        `https://query1.finance.yahoo.com/v8/finance/chart/${ticker}?interval=60m&range=1mo`);
      const result = doc?.chart?.result?.[0];
      const closes = (result?.indicators?.quote?.[0]?.close || []).filter(p => p > 0);
      const last = Number(result?.meta?.regularMarketPrice);
      if (last > 0) closes.push(last);
      if (closes.length >= 96) out.set(pair, closes);
    } catch (err) { note(pair, 'quote failed:', err.message); }
  }
  return out;
}

// Slow trend gap plus realised hourly volatility over the last day.
export function slowTrend(closes) {
  if (!closes || closes.length < 96) return null;
  const avg = xs => xs.reduce((a, b) => a + b, 0) / xs.length;
  const fast = avg(closes.slice(-24)), slow = avg(closes.slice(-96));
  const rets = [];
  for (let i = closes.length - 24; i < closes.length; i++)
    rets.push(Math.log(closes[i] / closes[i - 1]));
  const mean = avg(rets);
  const vol = Math.sqrt(rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length);
  return { gap: (fast - slow) / slow, vol };
}
// Calm-band gate: too quiet means no trend, too wild means whipsaw.
export function volGate(vol) {
  return vol >= 0.0002 && vol <= 0.0025;
}
// Inverse-vol sizing multiplier, clamped so one quiet pair cannot
// swallow the whole book.
export function volScale(vol) {
  if (!(vol > 0)) return 0;
  return Math.max(0.5, Math.min(1.5, 0.0008 / vol));
}
// USD value of a position. qty is in base-currency units and px is
// quote-per-base, so EUR-USD value is qty*px but USD-JPY (base USD,
// quote JPY) value is just qty — multiplying by the JPY rate was the
// bug that made held look ~162x too large. Prefer the API's own
// market_value (already USD) when present.
export function usdValue(pair, qty, px, marketValue) {
  if (Number.isFinite(marketValue) && marketValue !== 0) return marketValue;
  const [base, quote] = pair.split('.')[0].split('-');
  if (quote === 'USD') return qty * px;
  if (base === 'USD') return qty;
  return qty * px;
}
// Sell quantity in base units for a USD delta. FX instruments here
// trade in integer steps (qty_increment 1), so floor to whole units;
// USD-base pairs convert 1:1, USD-quote pairs divide by price.
export function sellQty(pair, deltaUsd, px, heldQty) {
  const [base, quote] = pair.split('.')[0].split('-');
  const units = quote === 'USD' ? Math.abs(deltaUsd) / px
    : base === 'USD' ? Math.abs(deltaUsd) : Math.abs(deltaUsd) / px;
  return Math.floor(Math.min(heldQty, units));
}

async function submit(state, fields) {
  state.seq += 1;
  const tag = `mf1.${(process.env.RACE_COMMIT8 || 'dryrun00').toLowerCase()}.${state.seq}`;
  const payload = { client_order_id: tag, asset_class: 'fx', time_in_force: CFG.time_in_force, ...fields };
  if (!LIVE) { note('dry-run order', JSON.stringify(payload)); return { dry: true }; }
  const ack = await authed('/v1/orders', { method: 'POST', body: JSON.stringify(payload) });
  note('order', payload.side, payload.symbol, payload.notional || payload.qty,
       'tag=' + tag, 'status=' + (ack.order?.status || 'accepted'));
  return ack;
}
const weightFor = pair => CFG.per_symbol_frac[pair] ?? CFG.per_symbol_frac.default ?? 0.05;

async function cycle(state) {
  const day = todayUtc();
  const [account, book] = await Promise.all([authed('/v1/account'), authed('/v1/positions')]);
  const equity = Number(account.equity ?? account.equity_usd ?? 0);
  if (!(equity > 0)) throw new Error('account equity missing');
  if (state.dayKey !== day) { state.dayKey = day; state.dayOpenEquity = equity; state.editsToday = {}; }
  state.peakEquity = Math.max(state.peakEquity || equity, equity);
  const dayMove = equity / state.dayOpenEquity - 1;
  const peakMove = equity / state.peakEquity - 1;
  if (peakMove <= -0.02) state.halted = true;
  const flatten = state.halted || dayMove <= -0.008;
  const cautious = !flatten && dayMove <= -0.005;
  if (flatten) note(`risk-off: day ${(dayMove * 100).toFixed(2)}%, from peak ${(peakMove * 100).toFixed(2)}%`);

  const held = new Map((book.items || []).map(p =>
    [String(p.symbol), { qty: Number(p.qty || 0), qtyText: String(p.qty || '0'),
                         marketValue: Number(p.market_value) }]));
  const series = await hourlySeries(CFG.symbols);
  let gross = 0;
  for (const [pair, closes] of series) {
    const pos = held.get(pair);
    if (pos) gross += Math.abs(usdValue(pair, pos.qty, closes[closes.length - 1], pos.marketValue));
  }

  for (const pair of CFG.symbols) {
    const closes = series.get(pair);
    if (!closes) { note(pair, 'no hourly series'); continue; }
    const px = closes[closes.length - 1];
    const pos = held.get(pair) || { qty: 0, qtyText: '0', marketValue: NaN };
    const current = usdValue(pair, pos.qty, px, pos.marketValue);
    const trend = slowTrend(closes);
    let desired = 0;
    if (!flatten && trend && trend.gap > 0.0005 && volGate(trend.vol) &&
        state.bannedDay[pair] !== day) {
      desired = equity * weightFor(pair) * volScale(trend.vol) * (cautious ? 0.5 : 1);
      const room = equity * CFG.total_frac - (gross - current);
      if (desired > room) desired = Math.max(current, room);
    }
    const entry = state.entryAt[pair];
    if (pos.qty > 0 && entry && px / entry - 1 <= -0.03) {
      desired = 0; state.bannedDay[pair] = day; note(pair, 'hard stop at -3%');
    }
    // Two tranches half a day apart: slow book, slow entries.
    const tranche = state.tranches[pair] || { done: 0, lastAt: 0 };
    if (desired > current && tranche.done < 2) {
      if (Date.now() - tranche.lastAt < 12 * 3600e3) desired = current;
      else desired = Math.min(desired, current + equity * weightFor(pair) / 2);
    }
    note(pair, `px=${px} gap=${trend ? (trend.gap * 100).toFixed(3) + '%' : 'warmup'}`,
         `vol=${trend ? (trend.vol * 100).toFixed(3) + '%' : '-'} desired=${desired.toFixed(0)} held=${current.toFixed(0)}`);
    const delta = desired - current;
    if (Math.abs(delta) < equity * 0.003) continue;
    if (desired > 0 && (state.editsToday[pair] || 0) >= (CFG.max_changes_per_day || 2)) continue;
    try {
      if (delta > 0) {
        await submit(state, { symbol: pair, side: 'buy', type: 'market', notional: delta.toFixed(2) });
        if (!entry) state.entryAt[pair] = px;
        state.tranches[pair] = { done: Math.min(2, tranche.done + 1), lastAt: Date.now() };
      } else {
        const qty = desired === 0 ? String(Math.floor(pos.qty))
          : String(sellQty(pair, delta, px, pos.qty));
        if (!(Number(qty) > 0)) continue;
        await submit(state, { symbol: pair, side: 'sell', type: 'market', qty });
        if (desired === 0) { delete state.entryAt[pair]; delete state.tranches[pair]; }
      }
      state.editsToday[pair] = (state.editsToday[pair] || 0) + 1;
      gross += delta;
    } catch (err) { note(pair, 'order refused:', err.message); }
  }
  persist(state);
}

async function run() {
  if (LIVE && !/^[0-9a-f]{8}$/i.test(process.env.RACE_COMMIT8 || ''))
    throw new Error('live trading needs RACE_COMMIT8 set to the submitted commit prefix');
  note(`Naiwa Forex slow-trend vol-gated live=${LIVE} cadence=${CADENCE_MS / 1000}s pairs=${CFG.symbols.join(' ')}`);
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
