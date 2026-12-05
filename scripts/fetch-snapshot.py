#!/usr/bin/env python3
"""Fetch a momentum snapshot for Momentum's screener.

Reads the trending Solana pools, the global top gainers/losers and the
SOL/BTC prices from the CoinGecko Pro API through the vault-backed
helper (this script never sees, prints or stores any API key), computes
a transparent 0-100 momentum score for every screened pool, flags
breakouts and risks, and writes data.json into the repo root. The
static site renders the snapshot first and only uses live fetching as
a background refresh, so visitors still see real data even when the
public API is flaky.

Momentum score (0-100, computed from live numbers only, never
hardcoded) — the same formula is printed on the page and mirrored in
app.js for the live refresh:
  price  (0-50 pts): 50 * (clamp(change24h, -30, +150) + 30) / 180
  volume (0-30 pts): 30 * percentile rank of volume24h within the
                      screened set (0 = smallest volume, 1 = largest)
  flow   (0-20 pts): 20 * buys24h / (buys24h + sells24h); 10 if no trades
  score = round(price + volume + flow)
Bands are descriptive only, never a recommendation: 70+ STRONG,
45-69 WATCH, below 45 WEAK.

Volume breakout: volume24h > 2x the median volume24h of the screened
set. Risk flags: HIGH VOLATILITY (|change24h| >= 50%), LOW LIQUIDITY
(reserve < $50,000), VERY NEW (pool younger than 7 days).

Usage (from anywhere):
  python3 scripts/fetch-snapshot.py

Exit code: 0 on success; non-zero if a core step (trending pools or
the SOL price) failed after retries. Prints exactly one summary line.
"""

import json
import math
import os
import statistics
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone

HELPER = os.path.expanduser(
    "~/workspace/custom-connectors/custom.coingecko/bin/coingecko.py"
)
REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA_PATH = os.path.join(REPO_ROOT, "data.json")

POOL_LIMIT = 20
BREAKOUT_MULTIPLE = 2.0
HIGH_VOL_PCT = 50.0
LOW_LIQUIDITY_USD = 50000.0
VERY_NEW_DAYS = 7.0

MAX_ATTEMPTS = 3
RETRY_DELAYS = (2, 5)
CALL_TIMEOUT = 60


def fmt_usd(n):
    neg = n < 0
    n = abs(n)
    if n == 0:
        s = "$0"
    elif n >= 1e9:
        s = "$%.2fB" % (n / 1e9)
    elif n >= 1e6:
        s = "$%.2fM" % (n / 1e6)
    elif n >= 1e3:
        s = "$%s" % format(int(round(n)), ",")
    elif n >= 1:
        s = "$%.2f" % n
    elif n >= 0.01:
        s = "$%.2f" % n
    else:
        s = "$%.2g" % n
    return ("-$" + s[1:]) if neg else s


def fmt_pct(n):
    if n is None:
        return "—"
    return ("%+0.2f%%" % n)


def helper(argv):
    """Run one CoinGecko helper command; return parsed JSON or None."""
    for attempt in range(MAX_ATTEMPTS):
        try:
            proc = subprocess.run(
                [sys.executable, HELPER] + argv,
                capture_output=True,
                text=True,
                timeout=CALL_TIMEOUT,
            )
        except (subprocess.TimeoutExpired, OSError):
            proc = None
        if proc is not None and proc.returncode == 0:
            try:
                return json.loads(proc.stdout)
            except (json.JSONDecodeError, ValueError):
                pass
        if attempt < MAX_ATTEMPTS - 1:
            time.sleep(RETRY_DELAYS[attempt])
    return None


def fnum(v, default=None):
    try:
        n = float(v)
    except (TypeError, ValueError):
        return default
    if math.isnan(n) or math.isinf(n):
        return default
    return n


def clamp(v, lo, hi):
    return max(lo, min(hi, v))


def fmt_chg(n):
    if n is None:
        return "—"
    sign = "+" if n >= 0 else "-"
    a = abs(n)
    if a >= 100:
        return "%s%s%%" % (sign, format(int(round(a)), ","))
    return "%s%.2f%%" % (sign, a)


def build_decision(row, median_vol):
    """One audit-trail sentence per token: what drove its score, and
    what the risk flags say about it. Computed from the row's own
    numbers — never hardcoded. Mirrored in app.js for live refresh."""
    p = row["scoreParts"]
    mult = (row["volume24h"] / median_vol) if median_vol > 0 else 0.0
    buy_pct = (row["buyRatio"] * 100) if row["buyRatio"] is not None else None
    s = ("Score %d — %s in 24h (%.1f of 50 price points); volume %s, %.1f× the median "
         "(%.1f of 30); " % (row["score"], fmt_chg(row["change24h"]), p["price"],
         fmt_usd(row["volume24h"]), mult, p["volume"]))
    if buy_pct is not None:
        s += "buys %.0f%% of 24h trades (%.1f of 20). " % (buy_pct, p["flow"])
    else:
        s += "no 24h trades recorded (10.0 of 20, neutral). "
    if row["flags"]:
        clauses = []
        if "HIGH VOLATILITY" in row["flags"]:
            clauses.append("an extreme 24h move")
        if "LOW LIQUIDITY" in row["flags"]:
            clauses.append("a thin pool that can move fast on small orders")
        if "VERY NEW" in row["flags"]:
            age = row["ageDays"]
            if age is not None and age < 1:
                clauses.append("a pool only %d hours old" % max(1, round(age * 24)))
            elif age is not None and age < 2:
                clauses.append("a pool only 1 day old")
            elif age is not None:
                clauses.append("a pool only %.0f days old" % age)
            else:
                clauses.append("a pool only days old")
        s += "But: %s — %s; the score records the past 24 hours, not a prediction." % (
            ", ".join(row["flags"]), " and ".join(clauses))
    else:
        s += ("No risk flags fired — the pool is established and liquid, "
              "but the score still only records the past 24 hours.")
    return s


def score_parts(change24h, volume_rank, buy_ratio):
    """Return (price_pts, volume_pts, flow_pts, total) per the formula."""
    if change24h is None:
        price_pts = 0.0
    else:
        price_pts = 50.0 * (clamp(change24h, -30.0, 150.0) + 30.0) / 180.0
    volume_pts = 30.0 * clamp(volume_rank, 0.0, 1.0)
    flow_pts = 10.0 if buy_ratio is None else 20.0 * clamp(buy_ratio, 0.0, 1.0)
    total = int(round(price_pts + volume_pts + flow_pts))
    return {
        "price": round(price_pts, 1),
        "volume": round(volume_pts, 1),
        "flow": round(flow_pts, 1),
    }, total


def grade(score):
    if score >= 70:
        return "STRONG"
    if score >= 45:
        return "WATCH"
    return "WEAK"


def parse_pool(p, volume_ranks):
    """One trending pool -> screener row (or None if unusable)."""
    a = p.get("attributes") or {}
    name = a.get("name") or ""
    parts = [s.strip() for s in name.split("/")]
    symbol = parts[0] if parts else "?"
    quote = parts[1] if len(parts) > 1 else ""
    rels = p.get("relationships") or {}
    base_id = ((rels.get("base_token") or {}).get("data") or {}).get("id") or ""
    base_mint = base_id[7:] if base_id.startswith("solana_") else None
    quote_id = ((rels.get("quote_token") or {}).get("data") or {}).get("id") or ""
    quote_mint = quote_id[7:] if quote_id.startswith("solana_") else None
    dex_id = ((rels.get("dex") or {}).get("data") or {}).get("id") or ""

    chg = a.get("price_change_percentage") or {}
    vol = a.get("volume_usd") or {}
    tx = a.get("transactions") or {}
    tx24 = tx.get("h24") or {}
    change24h = fnum(chg.get("h24"))
    change1h = fnum(chg.get("h1"))
    change6h = fnum(chg.get("h6"))
    volume24h = fnum(vol.get("h24"), 0.0)
    volume1h = fnum(vol.get("h1"), 0.0)
    reserve = fnum(a.get("reserve_in_usd"))
    fdv = fnum(a.get("fdv_usd"))
    mcap = fnum(a.get("market_cap_usd"))
    price = fnum(a.get("base_token_price_usd"))
    if price is None or change24h is None:
        return None

    buys = fnum(tx24.get("buys"), 0.0)
    sells = fnum(tx24.get("sells"), 0.0)
    buy_ratio = None
    if buys + sells > 0:
        buy_ratio = buys / (buys + sells)

    created = a.get("pool_created_at") or ""
    age_days = None
    try:
        dt = datetime.fromisoformat(created.replace("Z", "+00:00"))
        age_days = (datetime.now(timezone.utc) - dt).total_seconds() / 86400.0
    except (ValueError, TypeError):
        pass

    parts_score, total = score_parts(
        change24h, volume_ranks.get(id(p), 0.0), buy_ratio
    )
    flags = []
    if abs(change24h) >= HIGH_VOL_PCT:
        flags.append("HIGH VOLATILITY")
    if reserve is not None and reserve < LOW_LIQUIDITY_USD:
        flags.append("LOW LIQUIDITY")
    if age_days is not None and age_days < VERY_NEW_DAYS:
        flags.append("VERY NEW")
    return {
        "poolId": p.get("id"),
        "name": name,
        "symbol": symbol,
        "quote": quote,
        "baseMint": base_mint,
        "quoteMint": quote_mint,
        "dex": dex_id,
        "price": price,
        "change24h": change24h,
        "change1h": change1h,
        "change6h": change6h,
        "volume24h": volume24h,
        "volume1h": volume1h,
        "reserveUsd": reserve,
        "fdvUsd": fdv,
        "marketCapUsd": mcap,
        "poolCreatedAt": created,
        "ageDays": (round(age_days, 1) if age_days is not None else None),
        "buys24h": int(buys),
        "sells24h": int(sells),
        "buyRatio": (round(buy_ratio, 3) if buy_ratio is not None else None),
        "score": total,
        "scoreParts": parts_score,
        "grade": grade(total),
        "flags": flags,
    }


def main():
    fetched_at = datetime.now(timezone.utc).isoformat()
    failed = []

    # 1. Trending Solana pools (the screener universe).
    trending = helper(["trending-pools", "--network", "solana",
                       "--limit", str(POOL_LIMIT)])
    rows = (trending or {}).get("data") or []
    if not rows:
        print("snapshot FAILED: could not fetch trending pools")
        return 1

    # Volume percentile ranks within this set (for the volume component).
    vols = []
    for p in rows:
        v = fnum(((p.get("attributes") or {}).get("volume_usd") or {}).get("h24"), 0.0)
        vols.append(v)
    order = sorted(range(len(rows)), key=lambda i: vols[i])
    ranks = {}
    n = len(rows)
    for r, i in enumerate(order):
        ranks[id(rows[i])] = (r / (n - 1)) if n > 1 else 0.5
    median_vol = statistics.median(vols) if vols else 0.0
    breakout_threshold = BREAKOUT_MULTIPLE * median_vol

    pools = []
    for p in rows:
        row = parse_pool(p, ranks)
        if row is None:
            continue
        row["breakout"] = bool(row["volume24h"] > breakout_threshold)
        row["decision"] = build_decision(row, median_vol)
        pools.append(row)
    if not pools:
        print("snapshot FAILED: no usable pools in trending data")
        return 1
    pools.sort(key=lambda r: r["score"], reverse=True)
    for i, row in enumerate(pools):
        row["rank"] = i + 1

    # 2. Global top gainers / losers (CoinGecko, all chains).
    tgl = helper(["top-gainers-losers", "--vs", "usd"])
    gainers, losers = [], []
    if tgl:
        for src, dst in (("top_gainers", gainers), ("top_losers", losers)):
            for i, g in enumerate((tgl.get(src) or [])[:10]):
                dst.append({
                    "rank": i + 1,
                    "id": g.get("id"),
                    "symbol": (g.get("symbol") or "?").upper(),
                    "name": g.get("name") or g.get("symbol") or "?",
                    "price": fnum(g.get("usd")),
                    "change24h": fnum(g.get("usd_24h_change")),
                    "volume24h": fnum(g.get("usd_24h_vol")),
                    "marketCapRank": g.get("market_cap_rank"),
                })
    else:
        failed.append("top-gainers-losers")

    # 3. SOL + BTC reference prices.
    sp = helper(["simple-price", "--ids", "solana,bitcoin", "--vs", "usd"])
    if not sp or "solana" not in sp or sp["solana"].get("usd") is None:
        print("snapshot FAILED: could not fetch SOL price")
        return 1
    sol_price = float(sp["solana"]["usd"])
    sol_change = fnum(sp["solana"].get("usd_24h_change"))
    btc = sp.get("bitcoin") or {}
    btc_price = fnum(btc.get("usd"))
    btc_change = fnum(btc.get("usd_24h_change"))

    # 4. Headline facts for the page + thread.
    top_pool = pools[0]
    gainers_sorted = sorted(pools, key=lambda r: r["change24h"], reverse=True)
    losers_sorted = sorted(pools, key=lambda r: r["change24h"])
    breakout_count = sum(1 for r in pools if r["breakout"])
    flagged_count = sum(1 for r in pools if r["flags"])

    data = {
        "fetchedAt": fetched_at,
        "solPrice": sol_price,
        "solChange": sol_change,
        "btcPrice": btc_price,
        "btcChange": btc_change,
        "poolCount": len(pools),
        "medianVolume24h": median_vol,
        "breakoutThreshold": breakout_threshold,
        "breakoutMultiple": BREAKOUT_MULTIPLE,
        "breakoutCount": breakout_count,
        "flaggedCount": flagged_count,
        "topPool": top_pool["symbol"],
        "topScore": top_pool["score"],
        "biggestGainer": {
            "symbol": gainers_sorted[0]["symbol"],
            "change24h": gainers_sorted[0]["change24h"],
        },
        "biggestLoser": {
            "symbol": losers_sorted[0]["symbol"],
            "change24h": losers_sorted[0]["change24h"],
        },
        "pools": pools,
        "topGainers": gainers,
        "topLosers": losers,
        "failed": failed,
    }

    # Atomic write.
    fd, tmp_path = tempfile.mkstemp(dir=REPO_ROOT, prefix="data.json.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, separators=(",", ":"))
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_path, DATA_PATH)
    except BaseException:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise

    print(
        "snapshot fetchedAt={} pools={} top={} score={} breakout={} flagged={} "
        "gainers={} losers={} sol={} ({}) failed={}".format(
            fetched_at, len(pools), top_pool["symbol"], top_pool["score"],
            breakout_count, flagged_count, len(gainers), len(losers),
            fmt_usd(sol_price), fmt_pct(sol_change),
            ",".join(failed) if failed else "none",
        )
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
