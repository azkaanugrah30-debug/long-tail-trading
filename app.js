/* Momentum — a momentum screener for long-tail Solana tokens.
   Static site, no backend. The screen is produced by
   scripts/fetch-snapshot.py (CoinGecko Pro API via the vault-backed
   helper, every 10 min) and written to data.json; this page renders
   that snapshot first, then refreshes live in the background from the
   public CoinGecko API (trending pools + simple prices, no key). If
   the live refresh fails, the snapshot stays on screen.

   The momentum score is rule-based, not AI: every score is computed
   from the published formula on the page — price (0-50) + volume
   (0-30) + flow (0-20) — and every token gets a one-line decision log
   entry explaining its score from its own numbers. The same scoring
   code runs in fetch-snapshot.py and here, so a live refresh produces
   the same kind of scores as the snapshot.

   Endpoints used (live, no key):
   - CoinGecko public /onchain/networks/solana/trending_pools
   - CoinGecko public /simple/price?ids=solana,bitcoin
*/
(function () {
  'use strict';

  var API_PUBLIC = 'https://api.coingecko.com/api/v3';
  var SNAPSHOT_MAX_AGE_MS = 60 * 60 * 1000; // data.json valid for 60 min

  var BREAKOUT_MULTIPLE = 2.0;
  var HIGH_VOL_PCT = 50.0;
  var LOW_LIQUIDITY_USD = 50000.0;
  var VERY_NEW_DAYS = 7.0;

  /* ---------- helpers ---------- */
  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>\"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function num(v) { var n = parseFloat(v); return isNaN(n) ? 0 : n; }
  function fnum(v, dflt) {
    var n = parseFloat(v);
    if (isNaN(n) || !isFinite(n)) return (dflt === undefined ? null : dflt);
    return n;
  }
  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
  function fmtUsd(n) {
    n = num(n);
    if (n === 0) return '$0';
    if (n >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
    if (n >= 1e6) return '$' + (n / 1e6).toFixed(2) + 'M';
    if (n >= 1e3) return '$' + n.toLocaleString('en-US', { maximumFractionDigits: 0 });
    if (n >= 1) return '$' + n.toLocaleString('en-US', { maximumFractionDigits: 2 });
    if (n >= 0.01) return '$' + n.toFixed(2);
    return '$' + n.toPrecision(2);
  }
  function fmtPrice(n) {
    n = num(n);
    if (n === 0) return '—';
    if (n >= 1000) return '$' + n.toLocaleString('en-US', { maximumFractionDigits: 0 });
    if (n >= 1) return '$' + n.toFixed(2);
    if (n >= 0.01) return '$' + n.toFixed(4);
    return '$' + n.toPrecision(3);
  }
  function fmtPct(n) {
    if (n == null || isNaN(n)) return '—';
    return (n >= 0 ? '+' : '') + num(n).toFixed(2) + '%';
  }
  function fmtChg(n) {
    if (n == null || isNaN(n)) return '—';
    var sign = n >= 0 ? '+' : '-';
    var a = Math.abs(n);
    if (a >= 100) return sign + Math.round(a).toLocaleString('en-US') + '%';
    return sign + a.toFixed(2) + '%';
  }
  function fmtClock(ts) {
    try { return new Date(ts).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }); }
    catch (e) { return ''; }
  }

  /* ---------- scoring (mirrors scripts/fetch-snapshot.py) ---------- */
  function scoreParts(change24h, volumeRank, buyRatio) {
    var pricePts = change24h == null ? 0 : 50 * (clamp(change24h, -30, 150) + 30) / 180;
    var volumePts = 30 * clamp(volumeRank, 0, 1);
    var flowPts = buyRatio == null ? 10 : 20 * clamp(buyRatio, 0, 1);
    return {
      price: Math.round(pricePts * 10) / 10,
      volume: Math.round(volumePts * 10) / 10,
      flow: Math.round(flowPts * 10) / 10,
      total: Math.round(pricePts + volumePts + flowPts)
    };
  }
  function grade(score) {
    if (score >= 70) return 'STRONG';
    if (score >= 45) return 'WATCH';
    return 'WEAK';
  }
  function flagsFor(change24h, reserveUsd, ageDays) {
    var flags = [];
    if (change24h != null && Math.abs(change24h) >= HIGH_VOL_PCT) flags.push('HIGH VOLATILITY');
    if (reserveUsd != null && reserveUsd < LOW_LIQUIDITY_USD) flags.push('LOW LIQUIDITY');
    if (ageDays != null && ageDays < VERY_NEW_DAYS) flags.push('VERY NEW');
    return flags;
  }
  function buildDecision(row, medianVol) {
    var p = row.scoreParts;
    var mult = medianVol > 0 ? row.volume24h / medianVol : 0;
    var buyPct = row.buyRatio != null ? row.buyRatio * 100 : null;
    var s = 'Score ' + row.score + ' — ' + fmtChg(row.change24h) + ' in 24h (' +
      p.price.toFixed(1) + ' of 50 price points); volume ' + fmtUsd(row.volume24h) +
      ', ' + mult.toFixed(1) + '× the median (' + p.volume.toFixed(1) + ' of 30); ';
    if (buyPct != null) s += 'buys ' + Math.round(buyPct) + '% of 24h trades (' + p.flow.toFixed(1) + ' of 20). ';
    else s += 'no 24h trades recorded (10.0 of 20, neutral). ';
    if (row.flags.length) {
      var clauses = [];
      if (row.flags.indexOf('HIGH VOLATILITY') !== -1) clauses.push('an extreme 24h move');
      if (row.flags.indexOf('LOW LIQUIDITY') !== -1) clauses.push('a thin pool that can move fast on small orders');
      if (row.flags.indexOf('VERY NEW') !== -1) {
        var age = row.ageDays;
        if (age != null && age < 1) clauses.push('a pool only ' + Math.max(1, Math.round(age * 24)) + ' hours old');
        else if (age != null && age < 2) clauses.push('a pool only 1 day old');
        else if (age != null) clauses.push('a pool only ' + Math.round(age) + ' days old');
        else clauses.push('a pool only days old');
      }
      s += 'But: ' + row.flags.join(', ') + ' — ' + clauses.join(' and ') +
        '; the score records the past 24 hours, not a prediction.';
    } else {
      s += 'No risk flags fired — the pool is established and liquid, but the score still only records the past 24 hours.';
    }
    return s;
  }

  /* ---------- network ---------- */
  function fetchJSON(url, opts, retries) {
    var attempt = 0;
    function tryOnce() {
      return fetch(url, opts).then(function (r) {
        if (!r.ok) {
          var e = new Error('HTTP ' + r.status);
          e.status = r.status;
          throw e;
        }
        return r.json();
      }).catch(function (e) {
        if (attempt < (retries == null ? 2 : retries) && (e.status === 401 || e.status === 429 || e.status === 500 || e.status === 502 || e.status === 503 || !e.status)) {
          attempt++;
          return new Promise(function (res) { setTimeout(res, 800 * attempt); }).then(tryOnce);
        }
        throw e;
      });
    }
    return tryOnce();
  }

  /* ---------- live refresh: rebuild the screen from public data ---------- */
  function parsePublicPool(p, volumeRank) {
    var a = p.attributes || {};
    var name = a.name || '';
    var parts = name.split('/').map(function (s) { return s.trim(); });
    var symbol = parts[0] || '?';
    var quote = parts[1] || '';
    var rels = p.relationships || {};
    var baseId = ((rels.base_token || {}).data || {}).id || '';
    var baseMint = baseId.indexOf('solana_') === 0 ? baseId.slice(7) : null;
    var quoteId = ((rels.quote_token || {}).data || {}).id || '';
    var quoteMint = quoteId.indexOf('solana_') === 0 ? quoteId.slice(7) : null;
    var dexId = ((rels.dex || {}).data || {}).id || '';
    var chg = a.price_change_percentage || {};
    var vol = a.volume_usd || {};
    var tx24 = ((a.transactions || {}).h24) || {};
    var change24h = fnum(chg.h24);
    var change1h = fnum(chg.h1);
    var change6h = fnum(chg.h6);
    var volume24h = fnum(vol.h24, 0);
    var volume1h = fnum(vol.h1, 0);
    var reserve = fnum(a.reserve_in_usd);
    var fdv = fnum(a.fdv_usd);
    var mcap = fnum(a.market_cap_usd);
    var price = fnum(a.base_token_price_usd);
    if (price == null || change24h == null) return null;
    var buys = fnum(tx24.buys, 0);
    var sells = fnum(tx24.sells, 0);
    var buyRatio = (buys + sells) > 0 ? buys / (buys + sells) : null;
    var ageDays = null;
    try {
      var dt = new Date(a.pool_created_at);
      if (!isNaN(dt.getTime())) ageDays = (Date.now() - dt.getTime()) / 86400000;
    } catch (e) { /* leave null */ }
    var sp = scoreParts(change24h, volumeRank, buyRatio);
    var flags = flagsFor(change24h, reserve, ageDays);
    return {
      poolId: p.id, name: name, symbol: symbol, quote: quote,
      baseMint: baseMint, quoteMint: quoteMint, dex: dexId,
      price: price, change24h: change24h, change1h: change1h, change6h: change6h,
      volume24h: volume24h, volume1h: volume1h,
      reserveUsd: reserve, fdvUsd: fdv, marketCapUsd: mcap,
      poolCreatedAt: a.pool_created_at || '',
      ageDays: ageDays == null ? null : Math.round(ageDays * 10) / 10,
      buys24h: Math.round(buys), sells24h: Math.round(sells),
      buyRatio: buyRatio == null ? null : Math.round(buyRatio * 1000) / 1000,
      score: sp.total, scoreParts: { price: sp.price, volume: sp.volume, flow: sp.flow },
      grade: grade(sp.total), flags: flags
    };
  }

  function median(nums) {
    if (!nums.length) return 0;
    var s = nums.slice().sort(function (a, b) { return a - b; });
    var mid = Math.floor(s.length / 2);
    return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
  }

  /* ---------- rendering ---------- */
  function flagChip(f) {
    if (f === 'HIGH VOLATILITY') return '<span class="flag vol">HIGH VOLATILITY</span>';
    if (f === 'LOW LIQUIDITY') return '<span class="flag liq">LOW LIQUIDITY</span>';
    if (f === 'VERY NEW') return '<span class="flag new">VERY NEW</span>';
    return '<span class="flag">' + esc(f) + '</span>';
  }

  /* ---------- top-10 chart ---------- */
  function renderTopChart(pools) {
    var top = pools.slice().sort(function (a, b) { return b.score - a.score; }).slice(0, 10);
    $('topChart').innerHTML = top.map(function (r) {
      var cls = r.grade === 'STRONG' ? 'strong' : (r.grade === 'WATCH' ? 'watch' : 'weak');
      return '<div class="chart-row">' +
        '<span class="chart-sym">' + esc(r.symbol) + '</span>' +
        '<div class="chart-track"><div class="chart-fill ' + cls + '" style="width:' + clamp(r.score, 0, 100) + '%"></div></div>' +
        '<span class="chart-score">' + r.score + '</span>' +
        '</div>';
    }).join('') || '<p class="section-note">No pools to chart yet.</p>';
  }

  function render(data, source) {
    var pools = data.pools || [];
    var solChg = data.solChange;
    $('solChip').innerHTML = 'SOL ' + fmtPrice(data.solPrice) + ' <span class="' + (solChg >= 0 ? 'up' : 'down') + '">' + fmtPct(solChg) + '</span>';
    $('btcChip').innerHTML = data.btcPrice != null
      ? 'BTC ' + fmtPrice(data.btcPrice) + ' <span class="' + (data.btcChange >= 0 ? 'up' : 'down') + '">' + fmtPct(data.btcChange) + '</span>'
      : 'BTC —';

    var sorted = pools.slice().sort(function (a, b) { return b.change24h - a.change24h; });
    var topG = sorted[0], botL = sorted[sorted.length - 1];
    $('headlineFacts').innerHTML =
      '<span class="fact">Top score: <b>' + esc(data.topPool || (pools[0] && pools[0].symbol) || '—') + ' ' + (data.topScore != null ? data.topScore : '') + '</b></span>' +
      '<span class="fact"><b>' + (data.breakoutCount != null ? data.breakoutCount : 0) + '</b> volume breakouts</span>' +
      '<span class="fact"><b>' + (data.flaggedCount != null ? data.flaggedCount : 0) + '</b> pools carry risk flags</span>' +
      (topG ? '<span class="fact">Biggest 24h gainer: <b>' + esc(topG.symbol) + '</b> <span class="up">' + fmtChg(topG.change24h) + '</span></span>' : '') +
      (botL ? '<span class="fact">Biggest 24h loser: <b>' + esc(botL.symbol) + '</b> <span class="down">' + fmtChg(botL.change24h) + '</span></span>' : '');

    $('screenCount').textContent = pools.length ? pools.length + ' trending Solana pools, ranked by score' : '';
    var rows = pools.map(function (r) {
      var link = r.baseMint
        ? '<a href="https://solscan.io/token/' + encodeURIComponent(r.baseMint) + '" target="_blank" rel="noopener">' + esc(r.symbol) + ' ↗</a>'
        : esc(r.symbol);
      var chgCls = r.change24h >= 0 ? 'up' : 'down';
      var gradeCls = r.grade === 'STRONG' ? 'strong' : (r.grade === 'WATCH' ? 'watch' : 'weak');
      var flags = (r.flags && r.flags.length) ? r.flags.map(flagChip).join(' ') : '<span class="flag none">—</span>';
      var breakout = r.breakout ? '<span class="badge">BREAKOUT</span>' : '<span class="badge none">—</span>';
      var barCls = r.score >= 70 ? 'score-fill hot' : 'score-fill';
      return '<tr><td>' + (r.rank || '') + '</td>' +
        '<td><span class="tok-name">' + link + '</span><span class="tok-sub">' + esc(r.name) + (r.dex ? ' · ' + esc(r.dex) : '') + '</span></td>' +
        '<td>' + fmtPrice(r.price) + '</td>' +
        '<td class="' + chgCls + '">' + fmtPct(r.change24h) + '</td>' +
        '<td>' + fmtUsd(r.volume24h) + '</td>' +
        '<td class="score-cell"><span class="score-num">' + r.score + '</span><div class="score-bar"><div class="' + barCls + '" style="width:' + clamp(r.score, 0, 100) + '%"></div></div></td>' +
        '<td><span class="grade ' + gradeCls + '">' + esc(r.grade) + '</span></td>' +
        '<td>' + breakout + '</td>' +
        '<td>' + flags + '</td></tr>';
    }).join('');
    $('screenBody').innerHTML = rows || '<tr><td colspan="9">No pools in this screen yet.</td></tr>';
    renderTopChart(pools);
    $('medianLine').textContent = 'Median 24h volume of the screened set: ' + fmtUsd(data.medianVolume24h) +
      ' · Breakout line (2× median): ' + fmtUsd(data.breakoutThreshold);

    var dec = pools.map(function (r) {
      var text = r.decision || buildDecision(r, data.medianVolume24h);
      return '<li><span class="dec-rank">#' + (r.rank || '') + '</span> <span class="dec-sym">' + esc(r.symbol) + '</span> — ' + esc(text) + '</li>';
    }).join('');
    $('decisionList').innerHTML = dec || '<li>No decisions yet.</li>';

    function moverItem(m) {
      var cls = m.change24h >= 0 ? 'up' : 'down';
      return '<li><span class="m-sym">' + esc(m.symbol) + '</span> ' + esc(m.name) +
        ' <span class="m-chg ' + cls + '">' + fmtPct(m.change24h) + '</span>' +
        '<span class="m-vol">' + fmtPrice(m.price) + ' · 24h vol ' + fmtUsd(m.volume24h) + '</span></li>';
    }
    $('gainersList').innerHTML = (data.topGainers || []).map(moverItem).join('') || '<li>—</li>';
    $('losersList').innerHTML = (data.topLosers || []).map(moverItem).join('') || '<li>—</li>';

    $('lastUpdated').textContent = 'Last updated: ' + fmtClock(data.fetchedAt);
    $('cacheState').textContent = source === 'live' ? 'Live data' : 'Snapshot';
    var bar = $('statusBar');
    if (source === 'live') {
      bar.className = 'status ok';
      bar.textContent = 'Live data — refreshed just now from the CoinGecko public API.';
    } else if (source === 'snapshot') {
      bar.className = 'status';
      bar.textContent = 'Showing the snapshot from ' + fmtClock(data.fetchedAt) + ' — live refresh in progress…';
    }
  }

  function setWarn(snapshotAt) {
    var bar = $('statusBar');
    bar.className = 'status warn';
    bar.textContent = 'Live refresh failed — still showing the snapshot from ' + fmtClock(snapshotAt) + '.';
  }

  /* ---------- boot: snapshot first, then live refresh ---------- */
  function load() {
    fetchJSON('data.json', {}, 1).then(function (snap) {
      if (!snap || !snap.pools) throw new Error('bad snapshot');
      render(snap, 'snapshot');
      return snap;
    }).then(function (snap) {
      var ageMs = Date.now() - new Date(snap.fetchedAt).getTime();
      if (ageMs > SNAPSHOT_MAX_AGE_MS) {
        // Stale snapshot: still show it, but do not pretend it is fresh.
        setWarn(snap.fetchedAt);
      }
      return Promise.all([
        fetchJSON(API_PUBLIC + '/onchain/networks/solana/trending_pools', {}, 2),
        fetchJSON(API_PUBLIC + '/simple/price?ids=solana,bitcoin&vs_currencies=usd&include_24hr_change=true', {}, 2)
      ]).then(function (res) {
        var trending = res[0] || {};
        var rows = trending.data || [];
        if (!rows.length) throw new Error('empty trending pools');
        var vols = rows.map(function (p) { return num(((p.attributes || {}).volume_usd || {}).h24); });
        var order = vols.map(function (v, i) { return i; }).sort(function (a, b) { return vols[a] - vols[b]; });
        var ranks = {};
        order.forEach(function (idx, r) { ranks[idx] = vols.length > 1 ? r / (vols.length - 1) : 0.5; });
        var med = median(vols);
        var pools = [];
        rows.forEach(function (p, i) {
          var row = parsePublicPool(p, ranks[i]);
          if (!row) return;
          row.breakout = row.volume24h > BREAKOUT_MULTIPLE * med;
          row.decision = buildDecision(row, med);
          pools.push(row);
        });
        if (!pools.length) throw new Error('no usable pools');
        pools.sort(function (a, b) { return b.score - a.score; });
        pools.forEach(function (r, i) { r.rank = i + 1; });
        var sp = res[1] || {};
        var sol = sp.solana || {};
        var btc = sp.bitcoin || {};
        var live = {
          fetchedAt: new Date().toISOString(),
          solPrice: num(sol.usd), solChange: (sol.usd_24h_change == null ? null : num(sol.usd_24h_change)),
          btcPrice: (btc.usd == null ? null : num(btc.usd)),
          btcChange: (btc.usd_24h_change == null ? null : num(btc.usd_24h_change)),
          poolCount: pools.length,
          medianVolume24h: med,
          breakoutThreshold: BREAKOUT_MULTIPLE * med,
          breakoutMultiple: BREAKOUT_MULTIPLE,
          breakoutCount: pools.filter(function (r) { return r.breakout; }).length,
          flaggedCount: pools.filter(function (r) { return r.flags.length; }).length,
          topPool: pools[0].symbol, topScore: pools[0].score,
          biggestGainer: null, biggestLoser: null,
          pools: pools,
          topGainers: snap.topGainers || [],
          topLosers: snap.topLosers || [],
          failed: []
        };
        var byChg = pools.slice().sort(function (a, b) { return b.change24h - a.change24h; });
        live.biggestGainer = { symbol: byChg[0].symbol, change24h: byChg[0].change24h };
        live.biggestLoser = { symbol: byChg[byChg.length - 1].symbol, change24h: byChg[byChg.length - 1].change24h };
        render(live, 'live');
      }).catch(function () {
        setWarn(snap.fetchedAt);
      });
    }).catch(function () {
      var bar = $('statusBar');
      bar.className = 'status warn';
      bar.textContent = 'Could not load the momentum screen. Check your connection and reload.';
    });
  }

  document.addEventListener('DOMContentLoaded', load);
})();
