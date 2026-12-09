"""In-memory game session logic for the strategy-pick trading game.

Flow per round:
  1. A random stock + random contiguous window of LOOKBACK_DAYS + FORWARD_DAYS
     trading days is picked uniformly at random. The stock symbol and real
     calendar dates are never sent to the client.
  2. The lookback window (1 trading year) is sent to the client in full, as
     the only basis for choosing a strategy.
  3. The client picks one of a small set of systematic strategies. The server
     instantly backtests it over the hidden forward year (causal signals
     only, using the lookback as indicator warm-up) and returns the full
     result: final P&L, trade log, and a buy-and-hold benchmark.
  4. The real symbol/company/sector/date range is revealed alongside the
     result.
"""
import random
import sqlite3
import statistics
import uuid
from pathlib import Path
from typing import Optional

DB_PATH = Path(__file__).resolve().parent.parent / "data" / "ohlc.db"

LOOKBACK_DAYS = 252
FORWARD_DAYS = 252
MIN_ROWS_REQUIRED = LOOKBACK_DAYS + FORWARD_DAYS
STARTING_CASH = 100_000.0
RANDOM_SAMPLE_COUNT = 10_000
SLIPPAGE_BPS = 20  # 0.20% applied against you on every buy and every sell

STRATEGIES = {
    "buy_hold": {
        "name": "Buy & Hold",
        "description": "Buy on day 1 and hold for the full year.",
        "params": {},
    },
    "ema5_cross": {
        "name": "EMA Crossover",
        "description": "Buy when the EMA is above the current price, sell when it's below.",
        "params": {
            "span": {"label": "EMA span (days)", "default": 5, "min": 2, "max": 50, "step": 1},
        },
    },
    "rsi_meanrev": {
        "name": "RSI Mean-Reversion",
        "description": "Buy when RSI drops below the oversold line, sell when it rises above the overbought line.",
        "params": {
            "period": {"label": "RSI period (days)", "default": 14, "min": 5, "max": 30, "step": 1},
            "oversold": {"label": "Oversold below", "default": 30, "min": 5, "max": 45, "step": 1},
            "overbought": {"label": "Overbought above", "default": 70, "min": 55, "max": 95, "step": 1},
        },
    },
    "momentum": {
        "name": "Momentum",
        "description": "Buy when price is above where it was N days ago, sell when it's below.",
        "params": {
            "lookback_days": {"label": "Lookback (days)", "default": 10, "min": 2, "max": 60, "step": 1},
        },
    },
    "cash": {
        "name": "Stay in Cash",
        "description": "Never invest. A zero-risk baseline.",
        "params": {},
    },
}

SESSIONS: dict[str, "GameSession"] = {}


def _ema(closes: list[float], span: int) -> list[float]:
    alpha = 2 / (span + 1)
    out = [closes[0]]
    for c in closes[1:]:
        out.append(alpha * c + (1 - alpha) * out[-1])
    return out


def _rsi(closes: list[float], period: int = 14) -> list[Optional[float]]:
    rsis: list[Optional[float]] = [None] * len(closes)
    if len(closes) <= period:
        return rsis
    deltas = [closes[i] - closes[i - 1] for i in range(1, len(closes))]
    gains = [max(d, 0.0) for d in deltas]
    losses = [max(-d, 0.0) for d in deltas]

    avg_gain = sum(gains[:period]) / period
    avg_loss = sum(losses[:period]) / period

    def calc(ag: float, al: float) -> float:
        if al == 0:
            return 100.0
        rs = ag / al
        return 100 - 100 / (1 + rs)

    rsis[period] = calc(avg_gain, avg_loss)
    for i in range(period, len(deltas)):
        avg_gain = (avg_gain * (period - 1) + gains[i]) / period
        avg_loss = (avg_loss * (period - 1) + losses[i]) / period
        rsis[i + 1] = calc(avg_gain, avg_loss)
    return rsis


def _fill_price(price: float, side: str) -> float:
    """Execution price after slippage/transaction costs (always moves against you)."""
    factor = 1 + SLIPPAGE_BPS / 10_000 if side == "buy" else 1 - SLIPPAGE_BPS / 10_000
    return price * factor


def _display_name(key: str, params: dict) -> str:
    spec = STRATEGIES[key]["params"]
    name = STRATEGIES[key]["name"]
    custom = [f"{p}={params[p]}" for p in spec if params[p] != spec[p]["default"]]
    return f"{name} ({', '.join(custom)})" if custom else name


def _random_params(key: str) -> dict:
    spec = STRATEGIES[key]["params"]
    params = {}
    for name, p in spec.items():
        steps = round((p["max"] - p["min"]) / p["step"])
        value = p["min"] + random.randint(0, steps) * p["step"]
        params[name] = int(value) if float(value).is_integer() else value
    return params


def normalize_params(key: str, raw_params: Optional[dict]) -> dict:
    spec = STRATEGIES[key]["params"]
    raw_params = raw_params or {}
    params = {}
    for name, p in spec.items():
        try:
            value = float(raw_params[name]) if name in raw_params else p["default"]
        except (TypeError, ValueError):
            value = p["default"]
        value = max(p["min"], min(p["max"], value))
        params[name] = int(value) if float(value).is_integer() else value
    return params


def _desired_long_flags(
    key: str, warmup: list[sqlite3.Row], target: list[sqlite3.Row], params: dict
) -> list[bool]:
    n = len(warmup)
    closes = [r["close"] for r in warmup] + [r["close"] for r in target]

    if key == "cash":
        return [False] * len(target)
    if key == "buy_hold":
        return [True] * len(target)
    if key == "ema5_cross":
        ema = _ema(closes, span=params["span"])
        return [ema[n + i] > closes[n + i] for i in range(len(target))]
    if key == "momentum":
        lb = params["lookback_days"]
        flags = []
        for i in range(len(target)):
            ref = n + i - lb
            flags.append(ref >= 0 and closes[n + i] > closes[ref])
        return flags
    if key == "rsi_meanrev":
        rsi = _rsi(closes, period=params["period"])
        oversold, overbought = params["oversold"], params["overbought"]
        flags = []
        long_now = False
        for i in range(len(target)):
            r = rsi[n + i]
            if r is not None:
                if r < oversold:
                    long_now = True
                elif r > overbought:
                    long_now = False
            flags.append(long_now)
        return flags
    raise ValueError(f"Unknown strategy: {key}")


def _simulate(
    key: str,
    warmup: list[sqlite3.Row],
    target: list[sqlite3.Row],
    params: Optional[dict] = None,
    track_stats: bool = True,
) -> dict:
    """Backtest one strategy over `target`, using `warmup` only to seed indicators.

    track_stats=False skips the equity-curve/drawdown/Sharpe bookkeeping, for
    callers (e.g. Monte Carlo sampling) that only need pnl_pct and want speed.
    """
    params = normalize_params(key, params)
    cash = STARTING_CASH
    shares = 0
    position = "flat"
    trades: list[dict] = []
    equity_curve: list[float] = []

    if key == "buy_hold":
        desired_long = [True] * len(target)
    elif key == "cash":
        desired_long = [False] * len(target)
    else:
        desired_long = _desired_long_flags(key, warmup, target, params)

    for i, want_long in enumerate(desired_long):
        day = i + 1
        close_price = target[i]["close"]
        if key == "buy_hold" and i == 0:
            fill = _fill_price(target[0]["open"], "buy")
            qty = int(cash // fill)
            cash -= qty * fill
            shares = qty
            position = "long"
            trades.append({"day": day, "action": "buy", "price": fill, "quantity": qty})
        elif want_long and position == "flat":
            fill = _fill_price(close_price, "buy")
            qty = int(cash // fill)
            if qty >= 1:
                cash -= qty * fill
                shares = qty
                position = "long"
                trades.append({"day": day, "action": "buy", "price": fill, "quantity": qty})
        elif not want_long and position == "long":
            fill = _fill_price(close_price, "sell")
            cash += shares * fill
            trades.append({"day": day, "action": "sell", "price": fill, "quantity": shares})
            shares = 0
            position = "flat"
        if track_stats:
            equity_curve.append(cash + shares * close_price)

    if position == "long":
        fill = _fill_price(target[-1]["close"], "sell")
        cash += shares * fill
        trades.append(
            {
                "day": len(target),
                "action": "sell",
                "price": fill,
                "quantity": shares,
                "note": "auto-closed at round end",
            }
        )
        shares = 0
        position = "flat"

    final_equity = cash
    pnl = final_equity - STARTING_CASH
    pnl_pct = pnl / STARTING_CASH * 100

    buys = [t for t in trades if t["action"] == "buy"]
    sells = [t for t in trades if t["action"] == "sell"]
    wins = sum(1 for b, s in zip(buys, sells) if s["price"] > b["price"])
    win_rate_pct = round(wins / len(buys) * 100, 1) if buys else 0.0

    if track_stats:
        peak = STARTING_CASH
        max_dd = 0.0
        daily_returns = []
        prev = STARTING_CASH
        for e in equity_curve:
            peak = max(peak, e)
            if peak > 0:
                max_dd = max(max_dd, (peak - e) / peak)
            if prev > 0:
                daily_returns.append(e / prev - 1)
            prev = e
        max_drawdown_pct = round(-max_dd * 100, 2) + 0.0  # avoid "-0.0"

        if len(daily_returns) > 1 and statistics.pstdev(daily_returns) > 0:
            daily_vol = statistics.pstdev(daily_returns)
            sharpe_ratio = round(statistics.mean(daily_returns) / daily_vol * (252 ** 0.5), 2)
            volatility_pct = round(daily_vol * (252 ** 0.5) * 100, 2)
        else:
            sharpe_ratio = 0.0
            volatility_pct = 0.0
    else:
        max_drawdown_pct = None
        sharpe_ratio = None
        volatility_pct = None

    return {
        "key": key,
        "name": STRATEGIES[key]["name"],
        "params": params,
        "trades": trades,
        "final_equity": round(final_equity, 2),
        "pnl": round(pnl, 2),
        "pnl_pct": round(pnl_pct, 2),
        "max_drawdown_pct": max_drawdown_pct,
        "sharpe_ratio": sharpe_ratio,
        "volatility_pct": volatility_pct,
        "trades_count": len(trades),
        "buys_count": len(buys),
        "sells_count": len(sells),
        "win_rate_pct": win_rate_pct,
    }


def _random_strategy_percentile(
    lookback: list[sqlite3.Row], forward: list[sqlite3.Row], pnl_pct: float
) -> float:
    """Percentile rank of `pnl_pct` among RANDOM_SAMPLE_COUNT random (strategy, params) picks."""
    keys = list(STRATEGIES.keys())
    at_or_below = 0
    for _ in range(RANDOM_SAMPLE_COUNT):
        k = random.choice(keys)
        p = _random_params(k)
        r = _simulate(k, lookback, forward, p, track_stats=False)
        if r["pnl_pct"] <= pnl_pct:
            at_or_below += 1
    return round(at_or_below / RANDOM_SAMPLE_COUNT * 100, 1)


class GameSession:
    def __init__(self, symbol: str, company_name: str, sector: str, rows: list[sqlite3.Row]):
        self.id = str(uuid.uuid4())
        self.symbol = symbol
        self.company_name = company_name
        self.sector = sector
        self.lookback = rows[:LOOKBACK_DAYS]
        self.forward = rows[LOOKBACK_DAYS:LOOKBACK_DAYS + FORWARD_DAYS]

        self.phase = "choosing"  # choosing -> ended
        self.strategy_key: Optional[str] = None
        self.trades: list[dict] = []
        self.reveal: Optional[dict] = None

    def preview_backtest(self, key: str, params: Optional[dict] = None) -> dict:
        if key not in STRATEGIES:
            raise ValueError(f"Unknown strategy: {key}")
        r = _simulate(key, [], self.lookback, params)
        return {
            "key": r["key"],
            "name": _display_name(key, r["params"]),
            "pnl_pct": r["pnl_pct"],
            "volatility_pct": r["volatility_pct"],
            "max_drawdown_pct": r["max_drawdown_pct"],
            "sharpe_ratio": r["sharpe_ratio"],
            "trades_count": r["trades_count"],
            "buys_count": r["buys_count"],
            "win_rate_pct": r["win_rate_pct"],
        }

    def run_strategy(self, key: str, params: Optional[dict] = None) -> None:
        if self.phase != "choosing":
            raise ValueError("A strategy has already been chosen for this round.")
        if key not in STRATEGIES:
            raise ValueError(f"Unknown strategy: {key}")

        all_results = [
            _simulate(k, self.lookback, self.forward, params if k == key else None)
            for k in STRATEGIES
        ]
        all_results.sort(key=lambda r: r["pnl_pct"], reverse=True)
        chosen = next(r for r in all_results if r["key"] == key)
        buy_hold = next(r for r in all_results if r["key"] == "buy_hold")
        percentile = _random_strategy_percentile(self.lookback, self.forward, chosen["pnl_pct"])

        self.trades = chosen["trades"]
        self.strategy_key = key
        self.reveal = {
            "symbol": self.symbol,
            "company_name": self.company_name,
            "sector": self.sector,
            "strategy_key": key,
            "strategy_name": _display_name(key, chosen["params"]),
            "lookback_start_date": self.lookback[0]["date"],
            "forward_start_date": self.forward[0]["date"],
            "forward_end_date": self.forward[-1]["date"],
            "final_equity": chosen["final_equity"],
            "pnl": chosen["pnl"],
            "pnl_pct": chosen["pnl_pct"],
            "max_drawdown_pct": chosen["max_drawdown_pct"],
            "sharpe_ratio": chosen["sharpe_ratio"],
            "buy_hold_pnl_pct": buy_hold["pnl_pct"],
            "percentile": percentile,
            "random_sample_count": RANDOM_SAMPLE_COUNT,
            "trades_count": chosen["trades_count"],
            "buys_count": chosen["buys_count"],
            "sells_count": chosen["sells_count"],
            "win_rate_pct": chosen["win_rate_pct"],
            "all_results": [
                {
                    "key": r["key"],
                    "name": _display_name(r["key"], r["params"]),
                    "pnl_pct": r["pnl_pct"],
                    "max_drawdown_pct": r["max_drawdown_pct"],
                    "sharpe_ratio": r["sharpe_ratio"],
                    "trades_count": r["trades_count"],
                    "win_rate_pct": r["win_rate_pct"],
                    "is_chosen": r["key"] == key,
                }
                for r in all_results
            ],
        }
        self.phase = "ended"

    def state(self) -> dict:
        ended = self.phase == "ended"
        return {
            "session_id": self.id,
            "phase": self.phase,
            "starting_cash": STARTING_CASH,
            "strategies": [
                {"key": k, "name": v["name"], "description": v["description"], "params": v["params"]}
                for k, v in STRATEGIES.items()
            ],
            "lookback": [
                {
                    "day": -(LOOKBACK_DAYS - i),
                    "open": r["open"],
                    "high": r["high"],
                    "low": r["low"],
                    "close": r["close"],
                    "volume": r["volume"],
                }
                for i, r in enumerate(self.lookback)
            ],
            "forward": (
                [
                    {
                        "day": i + 1,
                        "open": r["open"],
                        "high": r["high"],
                        "low": r["low"],
                        "close": r["close"],
                        "volume": r["volume"],
                    }
                    for i, r in enumerate(self.forward)
                ]
                if ended
                else []
            ),
            "total_forward_days": FORWARD_DAYS,
            "trades": self.trades,
            "reveal": self.reveal,
        }


def _pick_window() -> tuple[str, str, str, list[sqlite3.Row]]:
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    try:
        eligible = [
            r["symbol"]
            for r in conn.execute(
                """
                SELECT symbol, COUNT(*) AS c FROM ohlc_daily
                GROUP BY symbol HAVING c >= ?
                """,
                (MIN_ROWS_REQUIRED,),
            ).fetchall()
        ]
        if not eligible:
            raise RuntimeError("No symbol has enough history for a round.")

        chosen_symbol = random.choice(eligible)
        rows = conn.execute(
            "SELECT date, open, high, low, close, volume FROM ohlc_daily "
            "WHERE symbol = ? ORDER BY date",
            (chosen_symbol,),
        ).fetchall()
        max_start = len(rows) - MIN_ROWS_REQUIRED
        start = random.randint(0, max_start)
        chosen_window = rows[start:start + MIN_ROWS_REQUIRED]

        company_name, sector = conn.execute(
            "SELECT company_name, industry FROM constituents WHERE symbol = ?",
            (chosen_symbol,),
        ).fetchone()

        return chosen_symbol, company_name, sector, chosen_window
    finally:
        conn.close()


def create_session() -> GameSession:
    symbol, company_name, sector, rows = _pick_window()
    session = GameSession(symbol, company_name, sector, rows)
    SESSIONS[session.id] = session
    return session


def get_session(session_id: str) -> GameSession:
    session = SESSIONS.get(session_id)
    if session is None:
        raise KeyError(session_id)
    return session
