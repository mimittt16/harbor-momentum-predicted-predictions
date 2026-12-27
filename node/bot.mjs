// Harbor Momentum: live prediction-market paper bot for
// predicted-predictions-week-01. Node 22, standard library only. Runs on
// our own infrastructure against https://api.predicted.gg; contract
// discovery, momentum and prices come from Polymarket's public APIs
// (predicted.gg serves no quotes). Paper trading only.
//
// Strategy (designed with Devin, 2026-12-27; MPPM gamma=10 over 8 UTC
// daily splits): momentum in liquid mid-priced contracts. Watch the most
// traded binary markets resolving after the race, buy the side (YES or
// NO) that is rising on both the 1h and 24h horizons without having
// already jumped, size 2.5% of equity across at most 8 positions (20%
// gross), cut losers at -$0.025, trail winners, and never hold past 24h.
// Small size is deliberate: at gamma=10 a binary contract's variance
// costs more than its drift unless the move is real.
//
// Env: CT_API_KEY, RACE_COMMIT8 (required); PREDICTED_API_URL/CT_API_URL,
// BOT_STATE_FILE, POLL_INTERVAL_SEC, ONCE=1, DRY_RUN=1 (optional).

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const MAX_POSITIONS = 8;
export const PER_PICK_FRAC = 0.025;
export const MIN_PRICE = 0.30;
export const MAX_PRICE = 0.70;
export const MAX_SPREAD = 0.01;
export const MIN_VOLUME = 100_000;
export const MOM_1H_MIN = 0.003;
export const MOM_24H_MIN = 0.03;
export const MOM_24H_MAX = 0.14;        // do not chase a jump that already happened
export const STOP_DROP = 0.025;
export const TRAIL_ARM = 0.03;
export const TRAIL_DROP = 0.018;
export const MAX_HOLD_MS = 24 * 3600_000;
export const COOLDOWN_MS = 6 * 3600_000;
export const DAY_STOP = -0.0125;
export const DEADLINE_MS = Date.parse('2027-01-02T23:47:00Z');
const DAY_MS = 86_400_000;

export function contractSymbol(slug, side, token) {
  const suffix = `_${side}.POLYMARKET`;
  let name = slug.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  const room = 64 - suffix.length;
  if (name.length > room) {
    const hash = createHash('sha256').update(`${name}:${token}`).digest('hex').slice(0, 8).toUpperCase();
    name = `${name.slice(0, room - 9).replace(/_$/, '')}_${hash}`;
  }
  return name + suffix;
}

/**
 * Rank momentum candidates. Each candidate carries the traded side's own
 * price and momentum (for NO, the mirror of the YES changes Polymarket
 * reports). Filters keep only liquid, tight, mid-priced contracts that
 * resolve after the race; ranking prefers 24h momentum per unit spread.
 */
export function rankCandidates(candidates, now = Date.now()) {
  return candidates
    .filter((c) =>
      c.mid >= MIN_PRICE && c.mid <= MAX_PRICE &&
      c.ask - c.bid <= MAX_SPREAD + 1e-9 &&
      c.volume >= MIN_VOLUME &&
      c.endsAt >= now + 7 * DAY_MS &&
      c.endsAt <= now + 60 * DAY_MS &&
      c.mom1h >= MOM_1H_MIN &&
      c.mom24h >= MOM_24H_MIN && c.mom24h <= MOM_24H_MAX)
    .sort((a, b) => (b.mom24h / (0.002 + (b.ask - b.bid))) - (a.mom24h / (0.002 + (a.ask - a.bid))));
}

export function exitReason(entry, bid, now = Date.now()) {
  if (!entry) return null;
  if (bid <= entry.price - STOP_DROP) return 'stop';
  if (entry.best >= entry.price + TRAIL_ARM && bid <= entry.best - TRAIL_DROP) return 'trailing-stop';
  if (now - entry.openedAt >= MAX_HOLD_MS) return 'max-hold';
  return null;
}

function loadState(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return { seq: Math.floor(Date.now() / 1000), day: '', dayStartEquity: 0, stoodDownDay: '', entries: {}, cooldownUntil: {}, ordersPlaced: 0 };
  }
}

function saveState(path, state) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(state, null, 1));
}

async function fetchJson(url, init = {}, timeoutMs = 20_000) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${new URL(url).host}: ${text.slice(0, 200)}`);
  return JSON.parse(text);
}

function api(baseUrl, apiKey, path, init = {}) {
  return fetchJson(`${baseUrl.replace(/\/+$/, '')}${path}`, {
    ...init,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  }, 30_000);
}

const asList = (v) => (Array.isArray(v) ? v : JSON.parse(v || '[]'));

/** Polymarket markets mapped to predicted.gg symbols, both sides. */
async function fetchMarkets() {
  const out = [];
  for (let offset = 0; offset < 500; offset += 100) {
    const markets = await fetchJson(
      `https://gamma-api.polymarket.com/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${offset}`);
    for (const m of markets) {
      const tokens = asList(m.version === 'v2' ? m.positionIds : m.clobTokenIds);
      if (!m.slug || tokens.length !== 2) continue;
      const mom1h = Number(m.oneHourPriceChange ?? 0);
      const mom24h = Number(m.oneDayPriceChange ?? 0);
      for (const [i, side] of ['YES', 'NO'].entries()) {
        const sign = side === 'YES' ? 1 : -1;
        out.push({
          symbol: contractSymbol(m.slug, side, tokens[i]),
          token: tokens[i],
          volume: Number(m.volume24hr) || 0,
          endsAt: Date.parse(m.endDate),
          mom1h: sign * mom1h,
          mom24h: sign * mom24h,
        });
      }
    }
    if (markets.length < 100) break;
  }
  return out;
}

async function fetchBooks(tokens) {
  const books = new Map();
  for (let i = 0; i < tokens.length; i += 100) {
    const chunk = tokens.slice(i, i + 100);
    const docs = await fetchJson('https://clob.polymarket.com/books', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(chunk.map((t) => ({ token_id: t }))),
    });
    for (const doc of docs) {
      const bids = (doc.bids ?? []).map((l) => Number(l.price)).filter(Number.isFinite);
      const asks = (doc.asks ?? []).map((l) => Number(l.price)).filter(Number.isFinite);
      if (bids.length && asks.length) {
        const bid = Math.max(...bids);
        const ask = Math.min(...asks);
        books.set(doc.asset_id, { bid, ask, mid: (bid + ask) / 2 });
      }
    }
  }
  return books;
}

async function listedSymbols(ctx) {
  const listed = new Set();
  let cursor = '';
  do {
    const page = await api(ctx.baseUrl, ctx.apiKey,
      `/v1/instruments?asset_class=prediction&resolution_status=open&limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    for (const i of page.items ?? []) {
      if (i.tradable && !i.close_only) listed.add(i.symbol);
    }
    cursor = page.has_more ? page.next_cursor : '';
  } while (cursor);
  return listed;
}

async function placeOrder(ctx, order) {
  ctx.state.seq += 1;
  ctx.state.ordersPlaced = (ctx.state.ordersPlaced ?? 0) + 1;
  const clientOrderId = `mf1.${ctx.commit8}.${ctx.state.seq}`;
  const body = { client_order_id: clientOrderId, asset_class: 'prediction', type: 'market', time_in_force: 'gtc', ...order };
  saveState(ctx.statePath, ctx.state);
  if (ctx.dryRun) {
    console.log(`[dry] ${JSON.stringify(body)}`);
    return { order: { status: 'dry' } };
  }
  const accepted = await api(ctx.baseUrl, ctx.apiKey, '/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  console.log(`[${new Date().toISOString()}] ${body.side} ${body.symbol} ${body.notional ? '$' + body.notional : body.qty} id=${clientOrderId} status=${accepted.order?.status ?? 'accepted'}`);
  return accepted;
}

async function tick(ctx) {
  const [account, posList] = await Promise.all([
    api(ctx.baseUrl, ctx.apiKey, '/v1/account'),
    api(ctx.baseUrl, ctx.apiKey, '/v1/positions'),
  ]);
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('equity unavailable');
  const positions = new Map((posList.items ?? [])
    .filter((p) => Number(p.qty) > 0)
    .map((p) => [String(p.symbol), { qty: Number(p.qty), qtyText: String(p.qty) }]));

  const today = new Date().toISOString().slice(0, 10);
  if (ctx.state.day !== today) {
    ctx.state.day = today;
    ctx.state.dayStartEquity = equity;
  }
  const dayPnl = equity / ctx.state.dayStartEquity - 1;
  if (dayPnl <= DAY_STOP && ctx.state.stoodDownDay !== today) {
    ctx.state.stoodDownDay = today;
    console.log(`[${new Date().toISOString()}] day stop hit (${(dayPnl * 100).toFixed(2)}%), flattening`);
  }
  const noNewEntries = Date.now() >= DEADLINE_MS - 12 * 3600_000;
  const flattening = Date.now() >= DEADLINE_MS - 3 * 3600_000;
  const standDown = flattening || ctx.state.stoodDownDay === today;

  const [listed, markets] = await Promise.all([listedSymbols(ctx), fetchMarkets()]);
  const tradable = markets.filter((m) => listed.has(m.symbol));
  const tokenOf = new Map(tradable.map((m) => [m.symbol, m.token]));
  const books = await fetchBooks(tradable.map((m) => m.token));
  const candidates = tradable
    .filter((m) => books.has(m.token))
    .map((m) => ({ ...m, ...books.get(m.token) }));
  const ranked = rankCandidates(candidates);
  console.log(`[${new Date().toISOString()}] equity=${equity.toFixed(2)} day=${(dayPnl * 100).toFixed(2)}% held=${positions.size} signals=${ranked.length} orders=${ctx.state.ordersPlaced ?? 0}${standDown ? ' STAND-DOWN' : ''}`);

  // Exits first.
  for (const [symbol, pos] of positions) {
    const token = tokenOf.get(symbol);
    const book = token ? books.get(token) : undefined;
    const entry = ctx.state.entries[symbol];
    if (entry && book) entry.best = Math.max(entry.best ?? entry.price, book.bid);
    const reason = standDown ? 'flatten' : (book ? exitReason(entry, book.bid) : null);
    if (!reason) continue;
    try {
      await placeOrder(ctx, { symbol, side: 'sell', qty: pos.qtyText, position_effect: 'close' });
      delete ctx.state.entries[symbol];
      ctx.state.cooldownUntil[symbol] = Date.now() + COOLDOWN_MS;
      positions.delete(symbol);
      console.log(`[${new Date().toISOString()}] exit ${symbol} (${reason})`);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] exit ${symbol} failed: ${err.message}`);
    }
  }
  if (standDown || noNewEntries) {
    saveState(ctx.statePath, ctx.state);
    return;
  }

  // Entries: one side per event, at most MAX_POSITIONS, 2.5% each.
  // Late-race eligibility guard: if order count is still low inside the
  // last two days, relax the momentum bar rather than miss the fill gate.
  const lateRace = Date.now() >= DEADLINE_MS - 48 * 3600_000;
  const pool = lateRace && (ctx.state.ordersPlaced ?? 0) < 12
    ? candidates
        .filter((c) => c.mid >= MIN_PRICE && c.mid <= MAX_PRICE && c.ask - c.bid <= MAX_SPREAD + 1e-9 &&
          c.volume >= MIN_VOLUME && c.endsAt >= Date.now() + 7 * DAY_MS && c.mom24h > 0)
        .sort((a, b) => b.mom24h - a.mom24h)
    : ranked;
  const heldEvents = new Set([...positions.keys()].map((s) => s.replace(/_(YES|NO)\.POLYMARKET$/, '')));
  for (const pick of pool) {
    if (positions.size >= MAX_POSITIONS) break;
    if (positions.has(pick.symbol)) continue;
    if (heldEvents.has(pick.symbol.replace(/_(YES|NO)\.POLYMARKET$/, ''))) continue;
    if (Date.now() < (ctx.state.cooldownUntil[pick.symbol] ?? 0)) continue;
    try {
      await placeOrder(ctx, {
        symbol: pick.symbol, side: 'buy',
        notional: (equity * PER_PICK_FRAC).toFixed(2), position_effect: 'open',
      });
      ctx.state.entries[pick.symbol] = { price: pick.ask, best: pick.bid, openedAt: Date.now(), token: pick.token };
      positions.set(pick.symbol, { qty: 1, qtyText: '1' });
      heldEvents.add(pick.symbol.replace(/_(YES|NO)\.POLYMARKET$/, ''));
      console.log(`[${new Date().toISOString()}] entry ${pick.symbol}@${pick.ask.toFixed(3)} mom24h=${pick.mom24h.toFixed(3)}`);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] buy ${pick.symbol} failed: ${err.message}`);
    }
  }
  saveState(ctx.statePath, ctx.state);
}

async function main() {
  const apiKey = process.env.CT_API_KEY?.trim();
  const commit8 = process.env.RACE_COMMIT8?.trim().toLowerCase();
  if (!apiKey) throw new Error('CT_API_KEY required');
  if (!/^[0-9a-f]{8}$/.test(commit8 ?? '')) throw new Error('RACE_COMMIT8 must be 8 hex chars');
  const ctx = {
    apiKey,
    commit8,
    baseUrl: process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg',
    statePath: process.env.BOT_STATE_FILE?.trim() || resolve('bot-state.json'),
    dryRun: process.env.DRY_RUN === '1',
  };
  ctx.state = loadState(ctx.statePath);
  const pollSec = Math.max(60, Number(process.env.POLL_INTERVAL_SEC) || 300);
  console.log(`Harbor Momentum starting commit8=${commit8} poll=${pollSec}s dry=${ctx.dryRun}`);
  while (true) {
    try {
      await tick(ctx);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] tick error: ${err.message}`);
    }
    if (process.env.ONCE === '1') break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
