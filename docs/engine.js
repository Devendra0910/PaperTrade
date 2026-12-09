/* Client-side port of app/game.py's simulation engine. No backend involved —
   all strategy backtesting, Monte Carlo percentile, and window selection
   happen here in the browser. */

const Engine = (() => {
  const LOOKBACK_DAYS = 252;
  const FORWARD_DAYS = 252;
  const MIN_ROWS_REQUIRED = LOOKBACK_DAYS + FORWARD_DAYS;
  const STARTING_CASH = 100000.0;
  const RANDOM_SAMPLE_COUNT = 10000;
  const SLIPPAGE_BPS = 20;

  const STRATEGIES = {
    buy_hold: {
      name: "Buy & Hold",
      description: "Buy on day 1 and hold for the full year.",
      params: {},
    },
    ema5_cross: {
      name: "EMA Crossover",
      description: "Buy when the EMA is above the current price, sell when it's below.",
      params: {
        span: { label: "EMA span (days)", default: 5, min: 2, max: 50, step: 1 },
      },
    },
    rsi_meanrev: {
      name: "RSI Mean-Reversion",
      description: "Buy when RSI drops below the oversold line, sell when it rises above the overbought line.",
      params: {
        period: { label: "RSI period (days)", default: 14, min: 5, max: 30, step: 1 },
        oversold: { label: "Oversold below", default: 30, min: 5, max: 45, step: 1 },
        overbought: { label: "Overbought above", default: 70, min: 55, max: 95, step: 1 },
      },
    },
    momentum: {
      name: "Momentum",
      description: "Buy when price is above where it was N days ago, sell when it's below.",
      params: {
        lookback_days: { label: "Lookback (days)", default: 10, min: 2, max: 60, step: 1 },
      },
    },
    cash: {
      name: "Stay in Cash",
      description: "Never invest. A zero-risk baseline.",
      params: {},
    },
  };

  function ema(closes, span) {
    const alpha = 2 / (span + 1);
    const out = [closes[0]];
    for (let i = 1; i < closes.length; i++) {
      out.push(alpha * closes[i] + (1 - alpha) * out[i - 1]);
    }
    return out;
  }

  function rsi(closes, period) {
    const rsis = new Array(closes.length).fill(null);
    if (closes.length <= period) return rsis;
    const deltas = [];
    for (let i = 1; i < closes.length; i++) deltas.push(closes[i] - closes[i - 1]);
    const gains = deltas.map((d) => Math.max(d, 0));
    const losses = deltas.map((d) => Math.max(-d, 0));

    const calc = (ag, al) => (al === 0 ? 100.0 : 100 - 100 / (1 + ag / al));

    let avgGain = gains.slice(0, period).reduce((a, b) => a + b, 0) / period;
    let avgLoss = losses.slice(0, period).reduce((a, b) => a + b, 0) / period;
    rsis[period] = calc(avgGain, avgLoss);
    for (let i = period; i < deltas.length; i++) {
      avgGain = (avgGain * (period - 1) + gains[i]) / period;
      avgLoss = (avgLoss * (period - 1) + losses[i]) / period;
      rsis[i + 1] = calc(avgGain, avgLoss);
    }
    return rsis;
  }

  function fillPrice(price, side) {
    const factor = side === "buy" ? 1 + SLIPPAGE_BPS / 10000 : 1 - SLIPPAGE_BPS / 10000;
    return price * factor;
  }

  function displayName(key, params) {
    const spec = STRATEGIES[key].params;
    const name = STRATEGIES[key].name;
    const custom = Object.keys(spec)
      .filter((p) => params[p] !== spec[p].default)
      .map((p) => `${p}=${params[p]}`);
    return custom.length ? `${name} (${custom.join(", ")})` : name;
  }

  function randomParams(key) {
    const spec = STRATEGIES[key].params;
    const params = {};
    for (const [name, p] of Object.entries(spec)) {
      const steps = Math.round((p.max - p.min) / p.step);
      params[name] = p.min + Math.floor(Math.random() * (steps + 1)) * p.step;
    }
    return params;
  }

  function normalizeParams(key, rawParams) {
    const spec = STRATEGIES[key].params;
    rawParams = rawParams || {};
    const params = {};
    for (const [name, p] of Object.entries(spec)) {
      let value = rawParams[name] !== undefined ? Number(rawParams[name]) : p.default;
      if (!Number.isFinite(value)) value = p.default;
      value = Math.max(p.min, Math.min(p.max, value));
      params[name] = value;
    }
    return params;
  }

  function desiredLongFlags(key, warmup, target, params) {
    const n = warmup.length;
    const closes = warmup.map((r) => r.close).concat(target.map((r) => r.close));

    if (key === "cash") return new Array(target.length).fill(false);
    if (key === "buy_hold") return new Array(target.length).fill(true);

    if (key === "ema5_cross") {
      const e = ema(closes, params.span);
      return target.map((_, i) => e[n + i] > closes[n + i]);
    }
    if (key === "momentum") {
      const lb = params.lookback_days;
      return target.map((_, i) => {
        const ref = n + i - lb;
        return ref >= 0 && closes[n + i] > closes[ref];
      });
    }
    if (key === "rsi_meanrev") {
      const r = rsi(closes, params.period);
      const { oversold, overbought } = params;
      let longNow = false;
      return target.map((_, i) => {
        const v = r[n + i];
        if (v !== null) {
          if (v < oversold) longNow = true;
          else if (v > overbought) longNow = false;
        }
        return longNow;
      });
    }
    throw new Error(`Unknown strategy: ${key}`);
  }

  function simulate(key, warmup, target, params, trackStats = true) {
    params = normalizeParams(key, params);
    let cash = STARTING_CASH;
    let shares = 0;
    let position = "flat";
    const trades = [];
    const equityCurve = [];

    let desiredLong;
    if (key === "buy_hold") desiredLong = new Array(target.length).fill(true);
    else if (key === "cash") desiredLong = new Array(target.length).fill(false);
    else desiredLong = desiredLongFlags(key, warmup, target, params);

    for (let i = 0; i < desiredLong.length; i++) {
      const wantLong = desiredLong[i];
      const day = i + 1;
      const closePrice = target[i].close;

      if (key === "buy_hold" && i === 0) {
        const fill = fillPrice(target[0].open, "buy");
        const qty = Math.floor(cash / fill);
        cash -= qty * fill;
        shares = qty;
        position = "long";
        trades.push({ day, action: "buy", price: fill, quantity: qty });
      } else if (wantLong && position === "flat") {
        const fill = fillPrice(closePrice, "buy");
        const qty = Math.floor(cash / fill);
        if (qty >= 1) {
          cash -= qty * fill;
          shares = qty;
          position = "long";
          trades.push({ day, action: "buy", price: fill, quantity: qty });
        }
      } else if (!wantLong && position === "long") {
        const fill = fillPrice(closePrice, "sell");
        cash += shares * fill;
        trades.push({ day, action: "sell", price: fill, quantity: shares });
        shares = 0;
        position = "flat";
      }
      if (trackStats) equityCurve.push(cash + shares * closePrice);
    }

    if (position === "long") {
      const fill = fillPrice(target[target.length - 1].close, "sell");
      cash += shares * fill;
      trades.push({
        day: target.length,
        action: "sell",
        price: fill,
        quantity: shares,
        note: "auto-closed at round end",
      });
      shares = 0;
      position = "flat";
    }

    const finalEquity = cash;
    const pnl = finalEquity - STARTING_CASH;
    const pnlPct = (pnl / STARTING_CASH) * 100;

    const buys = trades.filter((t) => t.action === "buy");
    const sells = trades.filter((t) => t.action === "sell");
    let wins = 0;
    for (let i = 0; i < Math.min(buys.length, sells.length); i++) {
      if (sells[i].price > buys[i].price) wins++;
    }
    const winRatePct = buys.length ? round(((wins / buys.length) * 100), 1) : 0.0;

    let maxDrawdownPct = null, sharpeRatio = null, volatilityPct = null;
    if (trackStats) {
      let peak = STARTING_CASH;
      let maxDd = 0.0;
      const dailyReturns = [];
      let prev = STARTING_CASH;
      for (const e of equityCurve) {
        peak = Math.max(peak, e);
        if (peak > 0) maxDd = Math.max(maxDd, (peak - e) / peak);
        if (prev > 0) dailyReturns.push(e / prev - 1);
        prev = e;
      }
      maxDrawdownPct = round(-maxDd * 100, 2) + 0.0;

      const std = pstdev(dailyReturns);
      if (dailyReturns.length > 1 && std > 0) {
        const mean = dailyReturns.reduce((a, b) => a + b, 0) / dailyReturns.length;
        sharpeRatio = round((mean / std) * Math.sqrt(252), 2);
        volatilityPct = round(std * Math.sqrt(252) * 100, 2);
      } else {
        sharpeRatio = 0.0;
        volatilityPct = 0.0;
      }
    }

    return {
      key,
      name: STRATEGIES[key].name,
      params,
      trades,
      final_equity: round(finalEquity, 2),
      pnl: round(pnl, 2),
      pnl_pct: round(pnlPct, 2),
      max_drawdown_pct: maxDrawdownPct,
      sharpe_ratio: sharpeRatio,
      volatility_pct: volatilityPct,
      trades_count: trades.length,
      buys_count: buys.length,
      sells_count: sells.length,
      win_rate_pct: winRatePct,
    };
  }

  function pstdev(arr) {
    if (arr.length === 0) return 0;
    const mean = arr.reduce((a, b) => a + b, 0) / arr.length;
    const variance = arr.reduce((a, b) => a + (b - mean) ** 2, 0) / arr.length;
    return Math.sqrt(variance);
  }

  function round(v, n) {
    const f = 10 ** n;
    return Math.round(v * f) / f;
  }

  function randomStrategyPercentile(lookback, forward, pnlPct) {
    const keys = Object.keys(STRATEGIES);
    let atOrBelow = 0;
    for (let i = 0; i < RANDOM_SAMPLE_COUNT; i++) {
      const k = keys[Math.floor(Math.random() * keys.length)];
      const p = randomParams(k);
      const r = simulate(k, lookback, forward, p, false);
      if (r.pnl_pct <= pnlPct) atOrBelow++;
    }
    return round((atOrBelow / RANDOM_SAMPLE_COUNT) * 100, 1);
  }

  function previewBacktest(key, lookback, params) {
    const r = simulate(key, [], lookback, params, true);
    return {
      key: r.key,
      name: displayName(key, r.params),
      pnl_pct: r.pnl_pct,
      volatility_pct: r.volatility_pct,
      max_drawdown_pct: r.max_drawdown_pct,
      sharpe_ratio: r.sharpe_ratio,
      trades_count: r.trades_count,
      buys_count: r.buys_count,
      win_rate_pct: r.win_rate_pct,
    };
  }

  function runStrategy(session, key, params) {
    const keys = Object.keys(STRATEGIES);
    const allResults = keys.map((k) =>
      simulate(k, session.lookback, session.forward, k === key ? params : null, true)
    );
    allResults.sort((a, b) => b.pnl_pct - a.pnl_pct);
    const chosen = allResults.find((r) => r.key === key);
    const buyHold = allResults.find((r) => r.key === "buy_hold");
    const percentile = randomStrategyPercentile(session.lookback, session.forward, chosen.pnl_pct);

    return {
      symbol: session.symbol,
      company_name: session.company_name,
      sector: session.sector,
      strategy_key: key,
      strategy_name: displayName(key, chosen.params),
      lookback_start_date: session.lookback[0].date,
      forward_start_date: session.forward[0].date,
      forward_end_date: session.forward[session.forward.length - 1].date,
      final_equity: chosen.final_equity,
      pnl: chosen.pnl,
      pnl_pct: chosen.pnl_pct,
      max_drawdown_pct: chosen.max_drawdown_pct,
      sharpe_ratio: chosen.sharpe_ratio,
      buy_hold_pnl_pct: buyHold.pnl_pct,
      percentile,
      random_sample_count: RANDOM_SAMPLE_COUNT,
      trades_count: chosen.trades_count,
      buys_count: chosen.buys_count,
      sells_count: chosen.sells_count,
      win_rate_pct: chosen.win_rate_pct,
      trades: chosen.trades,
      all_results: allResults.map((r) => ({
        key: r.key,
        name: displayName(r.key, r.params),
        pnl_pct: r.pnl_pct,
        max_drawdown_pct: r.max_drawdown_pct,
        sharpe_ratio: r.sharpe_ratio,
        trades_count: r.trades_count,
        win_rate_pct: r.win_rate_pct,
        is_chosen: r.key === key,
      })),
    };
  }

  return {
    LOOKBACK_DAYS,
    FORWARD_DAYS,
    MIN_ROWS_REQUIRED,
    STARTING_CASH,
    STRATEGIES,
    simulate,
    previewBacktest,
    runStrategy,
  };
})();
