"""Export OHLC data from SQLite to static JSON for the GitHub Pages client-side build.

Writes:
  docs/data/manifest.json           - eligible symbols + metadata + row counts
  docs/data/symbols/<SYMBOL>.json   - columnar OHLCV arrays for that symbol
"""
import json
import sqlite3
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DB_PATH = ROOT / "data" / "ohlc.db"
OUT_DIR = ROOT / "docs" / "data"
MIN_ROWS_REQUIRED = 504  # LOOKBACK_DAYS + FORWARD_DAYS


def main() -> None:
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row

    eligible = conn.execute(
        """
        SELECT symbol, COUNT(*) AS c FROM ohlc_daily
        GROUP BY symbol HAVING c >= ?
        """,
        (MIN_ROWS_REQUIRED,),
    ).fetchall()

    symbols_dir = OUT_DIR / "symbols"
    symbols_dir.mkdir(parents=True, exist_ok=True)

    manifest = []
    for row in eligible:
        symbol = row["symbol"]
        company_name, sector = conn.execute(
            "SELECT company_name, industry FROM constituents WHERE symbol = ?",
            (symbol,),
        ).fetchone()

        ohlc = conn.execute(
            "SELECT date, open, high, low, close, volume FROM ohlc_daily "
            "WHERE symbol = ? ORDER BY date",
            (symbol,),
        ).fetchall()

        payload = {
            "dates": [r["date"] for r in ohlc],
            "open": [round(r["open"], 2) for r in ohlc],
            "high": [round(r["high"], 2) for r in ohlc],
            "low": [round(r["low"], 2) for r in ohlc],
            "close": [round(r["close"], 2) for r in ohlc],
            "volume": [r["volume"] for r in ohlc],
        }
        (symbols_dir / f"{symbol}.json").write_text(json.dumps(payload, separators=(",", ":")))

        manifest.append(
            {
                "symbol": symbol,
                "company_name": company_name,
                "sector": sector,
                "row_count": len(ohlc),
            }
        )

    (OUT_DIR / "manifest.json").write_text(json.dumps(manifest, separators=(",", ":")))
    conn.close()

    total_bytes = sum(f.stat().st_size for f in symbols_dir.glob("*.json"))
    print(f"Wrote manifest with {len(manifest)} symbols")
    print(f"Symbol files total: {total_bytes / 1_000_000:.1f} MB")


if __name__ == "__main__":
    main()
