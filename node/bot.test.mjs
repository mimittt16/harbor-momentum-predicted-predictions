import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rankCandidates, exitReason, contractSymbol, DEADLINE_MS } from './bot.mjs';

const DAY = 86_400_000;
const now = DEADLINE_MS - 6 * DAY;
const cand = (over = {}) => ({
  symbol: 'X_YES.POLYMARKET', token: 't', mid: 0.5, bid: 0.495, ask: 0.505,
  volume: 200_000, endsAt: now + 20 * DAY, mom1h: 0.01, mom24h: 0.06, ...over,
});

test('momentum filter keeps liquid tight mid-priced risers', () => {
  const picks = rankCandidates([
    cand(),
    cand({ mid: 0.9, bid: 0.895, ask: 0.905 }),       // favorite, not momentum universe
    cand({ bid: 0.47, ask: 0.53 }),                    // wide spread
    cand({ endsAt: now + 2 * DAY }),                    // settles during race
    cand({ volume: 1_000 }),                            // illiquid
    cand({ mom24h: 0.2 }),                              // already jumped
    cand({ mom1h: -0.01 }),                             // 1h rolling over
    cand({ mom24h: 0.01 }),                             // too weak
  ], now);
  assert.equal(picks.length, 1);
});

test('ranking prefers momentum per unit spread', () => {
  const picks = rankCandidates([
    cand({ symbol: 'A', mom24h: 0.05 }),
    cand({ symbol: 'B', mom24h: 0.09 }),
  ], now);
  assert.equal(picks[0].symbol, 'B');
});

test('exit rules: stop, trailing, max-hold, hold', () => {
  const entry = { price: 0.5, best: 0.5, openedAt: now };
  assert.equal(exitReason(entry, 0.47, now), 'stop');
  assert.equal(exitReason({ ...entry, best: 0.54 }, 0.52, now), 'trailing-stop');
  assert.equal(exitReason(entry, 0.51, now + 25 * 3600_000), 'max-hold');
  assert.equal(exitReason(entry, 0.51, now), null);
});

test('contract symbol matches predicted.gg naming', () => {
  assert.equal(contractSymbol('us-strike-on-cuba-by-december-31', 'YES', '123'),
    'US_STRIKE_ON_CUBA_BY_DECEMBER_31_YES.POLYMARKET');
  const long = contractSymbol('a-'.repeat(60), 'NO', '999');
  assert.ok(long.length <= 64 && long.endsWith('_NO.POLYMARKET'));
});
