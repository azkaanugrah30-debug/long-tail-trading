# Momentum — Solana Momentum Screener

**Track:** Trading & Financial Markets — Long Tail Hackathon (CoinGecko API × Superteam)

Momentum is a momentum screener for long-tail Solana tokens.
It answers one question with numbers you can check: **which trending
Solana pools are moving, how strongly, and how risky is the move?**

> Who it is for: a trader (or a curious observer) who sees a token up
> hundreds of percent and wants to know whether the move has volume
> and flow behind it — and what the risks are — before believing the
> hype. No profits are shown or promised; this is a screening and risk
> tool, not a trading bot.

Every trending Solana pool gets a **momentum score from 0 to 100**,
computed from live numbers only — never hardcoded, never a guess. The
formula is printed on the page, and every token gets a **decision log**
line that says, in words, why it scored what it did: what drove the
score up, and what the risk flags say about it. A high score with risk
flags is a warning, not a signal.

> Honesty note: this is a **rule-based screener**, not AI and not a
> trading app. It never tells you to buy or sell anything, it never
> connects to a wallet, and no real money is involved. Scores describe
> the past 24 hours; they predict nothing. Not financial advice.

## What it shows

- **Momentum at a glance** — a horizontal bar chart of the top 10
  pools by momentum score, coloured by grade (cyan-green STRONG,
  amber WATCH, slate WEAK). It renders from the same scored rows as
  the table, so it updates with every snapshot and live refresh.
- **Momentum screen** — 20 trending Solana pools, ranked by score:
  price, 24h change, 24h volume, score bar, grade (STRONG / WATCH /
  WEAK), volume-breakout badge, and risk flags. Each token links to
  Solscan.
- **The score formula, in the open** — price (0–50) + volume (0–30) +
  flow (0–20). Anyone can recompute a score from the numbers in its
  row. The same formula runs in `scripts/fetch-snapshot.py` and in
  `app.js`, so the snapshot and the live refresh score the same way.
- **Decision log** — one audit-trail line per token: the score
  broken into its three parts, the volume multiple vs the median, and
  the risk flags with a plain-words warning. If a score looks wrong,
  the reason is here.
- **Volume breakouts** — a token whose 24h volume is above 2× the
  median 24h volume of the screened set (median and threshold printed
  under the table).
- **Risk flags, next to every score** — HIGH VOLATILITY (|24h change|
  ≥ 50%), LOW LIQUIDITY (pool reserve under $50,000), VERY NEW (pool
  younger than 7 days) — plus a "how to read the risk" section and a
  clear not-financial-advice disclaimer.
- **Biggest movers, 24 hours** — CoinGecko's global top gainers and
  top losers (all chains, labelled as such); the Solana-only extremes
  are the top and bottom rows of the screen.

## The score, exactly

```
price  (0–50): 50 × (clamp(24h change, −30%, +150%) + 30) ÷ 180
volume (0–30): 30 × the token's volume-rank percentile among the screened pools
flow   (0–20): 20 × buys ÷ (buys + sells) over 24h; 10 if no trades
score  = round(price + volume + flow)          grades: 70+ STRONG · 45–69 WATCH · <45 WEAK
```

Breakout: volume24h > 2 × median volume24h of the screened set.

Example (snapshot 2 Dec 2026, 03:29 UTC): Warren scored **82** —
+12,182% in 24h (50.0 of 50 price points), volume $3.90M, 2.5× the
median (20.5 of 30), buys 57% of 24h trades (11.3 of 20). But: HIGH
VOLATILITY, VERY NEW — an extreme 24h move from a pool only 5 hours
old. The highest score on the page is also the biggest warning.

## How it works

```
CoinGecko Pro API ──> scripts/fetch-snapshot.py ──> data.json
(trending pools,        (every 10 min)             (repo root)
 top gainers/losers,
 SOL/BTC prices)
Static site (index.html + app.js + styles.css) ────────┘
   renders data.json first, then refreshes live in the
   background (public CoinGecko API: trending pools +
   simple prices — no key). If the live refresh fails,
   the snapshot stays on screen with a note. The top
   gainers/losers panel is snapshot-only: that endpoint
   needs a Pro key, so it updates every 10 minutes with
   the snapshot instead of live.
```

- `data.json` — the latest screen: `fetchedAt`, `solPrice`,
  `solChange`, `btcPrice`, `btcChange`, `medianVolume24h`,
  `breakoutThreshold`, `breakoutCount`, `flaggedCount`,
  `pools[]` (symbol, price, 24h change, volume, score, scoreParts,
  grade, breakout, flags, decision), `topGainers[]`, `topLosers[]`.
- Prices, changes, volumes and flows come from the **CoinGecko API**
  — they drive the whole product (every score, every breakout, every
  flag). Without CoinGecko data there is no screen at all.
- Every pool is a **Solana onchain** pool: the page shows the pool
  name, DEX and age, and every token links to Solscan for onchain
  verification.
- The site works without an API key (public endpoints). The snapshot
  script uses the CoinGecko Pro key only through the vault-backed
  helper — the key is never in this repo (see `.env.example`).

## Run it yourself

No build step, no backend, no dependencies beyond Python 3 (standard
library only) for the snapshot script.

```bash
git clone https://github.com/azkaanugrah30-debug/long-tail-trading.git
cd long-tail-trading
python3 -m http.server 8000
```

Then open <http://localhost:8000> in any browser. (Opening
`index.html` directly from the folder also works.)

To refresh the screen snapshot:

```bash
python3 scripts/fetch-snapshot.py
```

Exit 0 on success (prints one summary line); non-zero only if the
trending pools or the SOL price failed after retries. Schedule it
every 10 minutes (cron) so `data.json` stays fresh.

## Project structure

```
index.html            Dark navy trading-terminal layout: headline facts,
                      score formula, top-10 momentum chart, momentum
                      screen, decision log, top gainers/losers, risk section
app.js                Snapshot-first rendering, live refresh (public
                      CoinGecko API), scoring + decision log mirrored
                      from the snapshot script, snapshot kept on failure
styles.css            Midnight-blue terminal theme with cyan accents
data.json             Latest momentum screen (scripts/fetch-snapshot.py)
scripts/fetch-snapshot.py  Screen snapshot: trending pools + gainers/
                      losers + SOL/BTC, scoring, breakouts, flags,
                      decision log
screenshots/          Real rendered screenshots of the working app
.env.example          No secrets live here — key stays in the secure vault
```

## How CoinGecko API is used

Every score, breakout and risk flag is computed from CoinGecko API data —
trending Solana pools, the global top gainers and losers, and SOL/BTC
prices. The snapshot script fetches them from the CoinGecko Pro API
every 10 minutes (via the secure-vault helper); live refresh uses the
public CoinGecko API.

## How Solana is used

Every pool on the screen is a Solana onchain pool — prices, volumes,
transactions, reserves and creation times from Solana mainnet through
CoinGecko's onchain endpoints. Every token links to Solscan so anyone
can verify it onchain.

## Data

Market data by [CoinGecko API](https://www.coingecko.com/en/api). Built for
the Long Tail Hackathon (CoinGecko API × Superteam), Trading track.
Pools are Solana onchain data, with links to
[Solscan](https://solscan.io/) for verification. Not financial advice —
do your own research.
