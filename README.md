# 📈 Jaren's Stock Market Tracker — Autonomous Advisor Edition

A self-driving investment advisor that **runs itself**, **keeps score honestly**, and
**can't rewrite its own history**. Live site: the repo's GitHub Pages deployment of
[`index.html`](index.html).

<!-- ADVISOR:START -->
### 📊 Live track record — as of 2026-12-27 (since the next market open)

| Strategy | Return | vs S&P 500 | Trades | Win rate |
|---|---|---|---|---|
| ⚡ Day Trader | +0.00% | +0.00% | 0 | — |
| 🚀 Fast Mover | +0.00% | +0.00% | 0 | — |
| 📈 Steady Climber | +0.00% | +0.00% | 0 | — |
| 🏛️ Nest Egg | +0.00% | +0.00% | 0 | — |
| 🧭 S&P 500 (SPY) | +0.00% | — | — | — |

_Traded live by the Cloudflare worker at real quoted prices; archived here daily · [full report](REPORT.md) · [verify in commit history](../../commits/main/data)_
<!-- ADVISOR:END -->

## The four strategies

Each strategy is scored as a percentage — what following its calls would have earned on the money
actually put into them. An S&P 500 (SPY) buy-and-hold line runs alongside as the honest yardstick.

| | Strategy | How it works | Risk |
|---|---|---|---|
| ⚡ | **Day Trader** | 45 liquid high-beta names. Buys **one share** of any that is **up 2–8% on the day and still above its opening price**, 9:35–11:30am ET, unless the whole market is down 1%+ or the stock has bad news that week. Out at +3%, −2% (stop moves to breakeven at +1.5%), and **always sold by 3:50pm** — never held overnight. | Extreme |
| 🚀 | **Fast Mover** | Quality momentum: 3- and 6-month climbers ranked by risk-adjusted strength, weekly spikes and blow-off tops filtered out, paused when the market itself is weak. **One share of every qualifier.** Out at +20%, −8% (breakeven once up 10%), after ~15 trading days, or when its momentum fades. | Very high |
| 📈 | **Steady Climber** | Large caps rising over 3, 6 and 12 months with moderate volatility, near their highs. **One share of every qualifier.** Out at +15%, −10%, or when the trend breaks. | Moderate |
| 🏛️ | **Nest Egg** | Fixed mix — 40% VOO, 20% QQQ, 20% SCHD, 10% VXUS, 10% BND — rebalanced when a weight drifts 5 points. | Lower |

**Every suggestion is a purchase**, so every recommendation is scored — never a cherry-picked subset.

## How it runs

```
            nightly (GitHub Actions)                    every few minutes (Cloudflare Worker)
 ┌─────────────────────────────────────┐         ┌───────────────────────────────────────────┐
 │ scripts/research.py                 │ picks → │ worker/engine.js — the live engine          │
 │  rank ~320 stocks (Finnhub windows) │         │  buys picks at live quotes                  │
 │  read each candidate's news         │         │  exits the moment a stop/target trips       │
 │  flag broken trends · self-tuned    │ ← record│  runs the Day Trader, flat by the bell      │
 │  rules → data/picks*.json           │         │  daily scorecard after the close            │
 │  archive the live record into git   │         │  push notifications for every trade         │
 └─────────────────────────────────────┘         └───────────────────────────────────────────┘
```

- **The live engine** is a Cloudflare Worker (free plan). A Durable Object alarm wakes it every
  5 minutes on weekdays during market hours (the account's free cron slots belong to other sites,
  so it uses none). The wake-up interval is adjustable in the app's ⚙️ Settings — 5 to 60 minutes,
  PIN-protected; slower intervals use less of the free allowances, but it always flattens day
  trades before the bell and records the scorecard after the close.
- **Nightly research** ([`advisor.yml`](.github/workflows/advisor.yml)) ranks the universe, checks
  news, flags broken trends and publishes `data/picks.json` (the site's boards) and
  `data/picks-core.json` (what the engine trades from). It is lean — Finnhub only, no position
  accounting — so it finishes in about 15 minutes; several evening retries cover GitHub's late or
  skipped schedules.
- **Self-tuning** ([`tuner.yml`](.github/workflows/tuner.yml)) runs every Sunday against every
  live trade: the Day Trader's stop/gap/target ladders and a 60-day bench for repeat losers, and
  the daily strategies' stops and targets — one notch at a time, only with 25–30+ fresh trades of
  evidence, along fixed ladders. The Nest Egg is never tuned.
- **Frugal by design.** The account is shared with other sites, so the engine does no KV list
  operations, writes only when a trade or scorecard changes something (a simulated full trading
  day: 6 writes of the account's 1,000/day), and stays under ~30 outbound requests and ~half the
  CPU limit per run. Nights and weekends it touches nothing.

## The app

The site is an install-only home-screen app (PWA) — in a browser tab it shows how to add it to
the home screen. Inside the app: the four strategy boards, your own tracked positions with exact
sell points, 🔔 **Alerts** (push notifications for every buy and sell, plus "suggested sell" alerts
for stocks you track, checked every few minutes while the market is open), and ⚙️ **Settings**.

## Why the record is trustworthy

- **Live, timestamped fills.** Every trade happens at a real quoted price at a recorded time, net
  of modeled slippage (0.05% per fill, 0.10% for day trades; commissions are $0).
- **Every suggestion is a purchase**; sells happen only when a rule fires.
- **New money can't flatter the numbers.** Pots are unitized like a fund: buying one share of
  everything that qualifies adds capital, and the published percentage is a true time-weighted
  return, directly comparable to the S&P line.
- **Public archive.** Every night the live record — positions, every closed trade
  ([`data/trades.json`](data/trades.json)), [`REPORT.md`](REPORT.md) — is committed here, so the
  history can't be quietly rewritten.

## Repo layout

```
index.html, sw.js, manifest.json   the installable app
worker/                            the live engine + notifications (Cloudflare Worker)
  engine.js  worker.js  clock.js  webpush.js  deploy.py  test/
scripts/research.py                nightly research, archive and Sunday tuning
scripts/advisor.py                 scoring, metrics and news helpers (and the retired engine)
data/picks.json, picks-core.json   tonight's research
data/live-state.json, trades.json  the archived live record
```

---

_Simulated paper-money portfolios for an educational project. **Not financial advice.**_
