"""Fetch the current NIFTY500 constituent list from NSE and save it locally."""
import csv
import sqlite3
from pathlib import Path

import requests

NSE_URL = "https://nsearchives.nseindia.com/content/indices/ind_nifty500list.csv"
HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36"
    ),
    "Accept": "text/csv,*/*",
}

DATA_DIR = Path(__file__).resolve().parent.parent / "data"
DB_PATH = DATA_DIR / "ohlc.db"


def fetch_constituents() -> list[dict]:
    session = requests.Session()
    session.get("https://www.nseindia.com", headers=HEADERS, timeout=10)
    resp = session.get(NSE_URL, headers=HEADERS, timeout=10)
    resp.raise_for_status()
    reader = csv.DictReader(resp.text.splitlines())
    rows = []
    for row in reader:
        symbol = row["Symbol"].strip()
        rows.append(
            {
                "symbol": symbol,
                "yahoo_ticker": f"{symbol}.NS",
                "company_name": row["Company Name"].strip(),
                "industry": row["Industry"].strip(),
                "isin": row["ISIN Code"].strip(),
            }
        )
    return rows


def save_constituents(rows: list[dict]) -> None:
    DATA_DIR.mkdir(exist_ok=True)
    conn = sqlite3.connect(DB_PATH)
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS constituents (
            symbol TEXT PRIMARY KEY,
            yahoo_ticker TEXT NOT NULL,
            company_name TEXT,
            industry TEXT,
            isin TEXT
        )
        """
    )
    conn.executemany(
        """
        INSERT INTO constituents (symbol, yahoo_ticker, company_name, industry, isin)
        VALUES (:symbol, :yahoo_ticker, :company_name, :industry, :isin)
        ON CONFLICT(symbol) DO UPDATE SET
            yahoo_ticker=excluded.yahoo_ticker,
            company_name=excluded.company_name,
            industry=excluded.industry,
            isin=excluded.isin
        """,
        rows,
    )
    conn.commit()
    conn.close()


if __name__ == "__main__":
    rows = fetch_constituents()
    save_constituents(rows)
    print(f"Saved {len(rows)} NIFTY500 constituents to {DB_PATH}")
