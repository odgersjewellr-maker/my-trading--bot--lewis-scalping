"""Free US stock daily history for the breakout-scanner research (no API key).

Universe: every common stock currently listed on NASDAQ/NYSE/NYSE American (nasdaqtrader.com
symbol files; ETFs, test issues, warrants, units, rights and preferreds removed) plus SPY/QQQ/IWM.
Prices: Yahoo Finance daily via yfinance, split/dividend adjusted, from 2010.
Caveat: currently listed names only (delisted stocks are missing) -> survivorship bias;
backtests on this data overstate results, more so the further back they go.
Output: stocks-daily.parquet (date, sym, open, high, low, close, volume as float32).
"""
import io, sys, time, urllib.request
import pandas as pd, yfinance as yf

def table(url):
    txt = urllib.request.urlopen(url, timeout=60).read().decode()
    return pd.read_csv(io.StringIO(txt), sep="|")[:-1]  # last line is a file-creation footer

nas = table("https://www.nasdaqtrader.com/dynamic/SymDir/nasdaqlisted.txt")
oth = table("https://www.nasdaqtrader.com/dynamic/SymDir/otherlisted.txt")
nas = nas[(nas["ETF"] == "N") & (nas["Test Issue"] == "N")]
oth = oth[(oth["ETF"] == "N") & (oth["Test Issue"] == "N") & oth["Exchange"].isin(["N", "A"])]
syms = list(nas["Symbol"]) + list(oth["ACT Symbol"])
bad = ("warrant", "unit", "right", "preferred", "depositary", "notes", "debenture", "% ")
names = list(nas["Security Name"]) + list(oth["Security Name"])
syms = sorted({s for s, n in zip(syms, names) if isinstance(s, str) and s.isalpha() and not any(b in str(n).lower() for b in bad)})
syms = ["SPY", "QQQ", "IWM"] + syms
print(f"{len(syms)} symbols", flush=True)

frames, start, B = [], "2010-01-01", 100
for k in range(0, len(syms), B):
    chunk = syms[k:k + B]
    for attempt in range(4):
        try:
            df = yf.download(chunk, start=start, auto_adjust=True, progress=False, threads=True, group_by="ticker")
            break
        except Exception as e:
            print("retry", k, e, flush=True); time.sleep(30 * (attempt + 1))
    else:
        continue
    for s in chunk:
        if s not in df.columns.get_level_values(0): continue
        d = df[s].dropna(subset=["Close"])
        if len(d) < 60: continue
        d = d.rename(columns=str.lower)[["open", "high", "low", "close", "volume"]].astype("float32")
        d["sym"] = s; d.index.name = "date"; frames.append(d.reset_index())
    print(f"{min(k + B, len(syms))}/{len(syms)} done, {len(frames)} with data", flush=True)
    time.sleep(2)

out = pd.concat(frames, ignore_index=True)
out["date"] = pd.to_datetime(out["date"]).dt.tz_localize(None)
out.to_parquet("stocks-daily.parquet", compression="zstd", index=False)
print(f"rows {len(out)}, symbols {out['sym'].nunique()}, {out['date'].min().date()} -> {out['date'].max().date()}")
if out["sym"].nunique() < 2000: sys.exit("too few symbols downloaded")
