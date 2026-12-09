"""Fetch/refresh daily OHLC bars for all NIFTY500 constituents via yfinance.

Usage:
    python scripts/fetch_ohlc.py              # backfill from 2024-01-01, then incremental on reruns
    python scripts/fetch_ohlc.py --start 2024-01-01 --end 2024-12-31
"""
import argparse
import sqlite3
import time
from datetime import date, datetime, timedelta
from pathlib import Path

import pandas as pd
import yfinance as yf

DATA_DIR = Path(__file__).resolve().parent.parent / "data"
DB_PATH = DATA_DIR / "ohlc.db"
DEFAULT_START = "2024-01-01"
BATCH_SIZE = 25
BATCH_SLEEP_SECONDS = 2


def ensure_schema(conn: sqlite3.Connection) -> None:
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS ohlc_daily (
            symbol TEXT NOT NULL,
            date TEXT NOT NULL,
            open REAL,
            high REAL,
            low REAL,
            close REAL,
            adj_close REAL,
            volume INTEGER,
            PRIMARY KEY (symbol, date)
        )
        """
    )
    conn.commit()


def get_symbols(conn: sqlite3.Connection) -> list[str]:
    rows = conn.execute("SELECT symbol, yahoo_ticker FROM constituents").fetchall()
    if not rows:
        raise RuntimeError(
            "No constituents found. Run scripts/fetch_constituents.py first."
        )
    return rows


def get_last_dates(conn: sqlite3.Connection) -> dict[str, str]:
    rows = conn.execute(
        "SELECT symbol, MAX(date) FROM ohlc_daily GROUP BY symbol"
    ).fetchall()
    return {symbol: last_date for symbol, last_date in rows}


def build_fetch_plan(
    symbols: list[tuple[str, str]],
    last_dates: dict[str, str],
    forced_start: str | None,
    forced_end: str | None,
) -> dict[str, list[tuple[str, str]]]:
    """Group (symbol, yahoo_ticker) pairs by the start date to fetch from."""
    end = forced_end or date.today().isoformat()
    plan: dict[str, list[tuple[str, str]]] = {}
    for symbol, yahoo_ticker in symbols:
        if forced_start:
            start = forced_start
        else:
            last = last_dates.get(symbol)
            if last:
                next_day = (
                    datetime.strptime(last, "%Y-%m-%d").date() + timedelta(days=1)
                )
                start = next_day.isoformat()
            else:
                start = DEFAULT_START
        if start >= end:
            continue  # already up to date
        plan.setdefault(start, []).append((symbol, yahoo_ticker))
    return plan, end


def fetch_batch(
    yahoo_tickers: list[str], start: str, end: str, retries: int = 3
) -> pd.DataFrame:
    last_exc = None
    for attempt in range(1, retries + 1):
        try:
            data = yf.download(
                tickers=yahoo_tickers,
                start=start,
                end=end,
                group_by="ticker",
                auto_adjust=False,
                progress=False,
                threads=True,
            )
            if not data.empty:
                return data
        except Exception as exc:
            last_exc = exc
        if attempt < retries:
            time.sleep(3 * attempt)
    if last_exc:
        raise last_exc
    return data


def rows_from_batch(
    data: pd.DataFrame, batch: list[tuple[str, str]]
) -> list[tuple]:
    rows = []
    single = len(batch) == 1
    for symbol, yahoo_ticker in batch:
        try:
            df = data if single else data[yahoo_ticker]
        except KeyError:
            continue
        df = df.dropna(how="all")
        for idx, r in df.iterrows():
            if pd.isna(r.get("Close")):
                continue
            rows.append(
                (
                    symbol,
                    idx.strftime("%Y-%m-%d"),
                    float(r["Open"]) if pd.notna(r["Open"]) else None,
                    float(r["High"]) if pd.notna(r["High"]) else None,
                    float(r["Low"]) if pd.notna(r["Low"]) else None,
                    float(r["Close"]) if pd.notna(r["Close"]) else None,
                    float(r["Adj Close"]) if pd.notna(r.get("Adj Close")) else None,
                    int(r["Volume"]) if pd.notna(r["Volume"]) else None,
                )
            )
    return rows


def save_rows(conn: sqlite3.Connection, rows: list[tuple]) -> None:
    if not rows:
        return
    conn.executemany(
        """
        INSERT INTO ohlc_daily (symbol, date, open, high, low, close, adj_close, volume)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(symbol, date) DO UPDATE SET
            open=excluded.open, high=excluded.high, low=excluded.low,
            close=excluded.close, adj_close=excluded.adj_close, volume=excluded.volume
        """,
        rows,
    )
    conn.commit()


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--start", default=None, help="Force start date (YYYY-MM-DD), overrides incremental resume")
    parser.add_argument("--end", default=None, help="End date (YYYY-MM-DD), defaults to today")
    args = parser.parse_args()

    conn = sqlite3.connect(DB_PATH)
    ensure_schema(conn)
    symbols = get_symbols(conn)
    last_dates = get_last_dates(conn)
    plan, end = build_fetch_plan(symbols, last_dates, args.start, args.end)

    if not plan:
        print("Everything already up to date.")
        return

    total_rows = 0
    for start, group in plan.items():
        print(f"Fetching {len(group)} tickers from {start} to {end}...")
        for i in range(0, len(group), BATCH_SIZE):
            batch = group[i : i + BATCH_SIZE]
            yahoo_tickers = [t for _, t in batch]
            try:
                data = fetch_batch(yahoo_tickers, start, end)
            except Exception as exc:
                print(f"  batch failed ({yahoo_tickers[:3]}...): {exc}")
                continue
            rows = rows_from_batch(data, batch)
            save_rows(conn, rows)
            total_rows += len(rows)
            print(f"  [{i + len(batch)}/{len(group)}] +{len(rows)} rows")
            time.sleep(BATCH_SLEEP_SECONDS)

    conn.close()
    print(f"Done. Inserted/updated {total_rows} rows into {DB_PATH}")


if __name__ == "__main__":
    main()
