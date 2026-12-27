# Harbor Momentum

![make.fun bounty](https://make.fun/badge/predicted-predictions-week-01.svg)
![rank](https://make.fun/badge/predicted-predictions-week-01/mimittt16/harbor-momentum-predicted-predictions/rank.svg)
![reward](https://make.fun/badge/predicted-predictions-week-01/mimittt16/harbor-momentum-predicted-predictions/reward.svg)

A live prediction-market paper-trading bot for the [make.fun predicted-predictions-week-01 bounty](https://make.fun/bounty/predicted-predictions-week-01), racing on [predicted.gg](https://predicted.gg) as **Harbor Momentum**. Strategy designed with Devin (ChatGPT-connected session, 2026-12-27); implementation and tests in this repository. Paper trading only — no real money moves.

## Strategy

Scoring is annualized MPPM(gamma = 10) over eight UTC daily splits, which taxes variance at roughly `365 * (mean daily return - 5 * daily variance)`. A binary contract held large is mostly variance, so this bot trades momentum small and diversified instead of betting on outcomes.

- **Universe:** the most traded Polymarket binary markets that predicted.gg lists, resolving 7–60 days out (after the race, so nothing can settle to zero mid-window), at least $100k of 24h volume.
- **Entry:** the side (YES or NO) priced 0.30–0.70 with spread at most $0.01, rising on both horizons — at least +$0.003 over 1h and +$0.03 over 24h — but not already jumped (+$0.14 over 24h is a chase, skipped). Candidates rank by 24h momentum per unit of spread.
- **Sizing:** 2.5% of equity per position, at most 8 positions (20% gross), one side per event, cash left idle otherwise.
- **Exits:** sell at a bid $0.025 below entry, trail $0.018 behind the best bid after a $0.03 gain, and never hold past 24h. A 6h cooldown follows every exit.
- **Day stop:** at -1.25% equity from UTC midnight the bot flattens and pauses until the next UTC day.
- **Finish:** no new entries in the last 12h, selling from 3h before the deadline. If the fill count is still low inside the last two days, the momentum bar relaxes so the entry clears the activity gate with genuine trades.

Devin's scenario math for this shape: sustained momentum annualizes to about +74% MPPM at ~0.9% daily volatility, chop to about -98%, versus about -715% for an 80%-gross YES basket in the down path. Because it can buy NO, the bot can profit from sustained declines as well as rallies.

## How it runs

- `main.py` is the sandbox entrypoint: it copies `PREDICTED.json` (the bind-by-receipt file linking this entry to the predicted.gg agent) to `/output/PREDICTED.json`. The sandbox runs offline with no secrets.
- `node/bot.mjs` is the live bot (Node 22, standard library only). It polls every 5 minutes on our own infrastructure, reads account/positions/instruments from `https://api.predicted.gg`, brings its own discovery, momentum and book prices from Polymarket's public APIs, tags every order `mf1.<commit8>.<n>`, and persists its order counter, entries and cooldowns in a state file so restarts never reuse an order id or lose a stop.

```sh
CT_API_KEY=... RACE_COMMIT8=<commit8> node node/bot.mjs
node --test node/bot.test.mjs
```

The API key lives only in the bot's environment — never in this repository.
