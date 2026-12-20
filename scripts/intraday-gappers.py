"""Free 5-minute bars (Yahoo, last ~60 days) for every liquid US stock that gapped >=3% on any day
in that window, for the gap + early-relative-volume day-trade test. Research data only.
Gappers are found from Yahoo daily bars for the current listed universe (same filter as stock-data.py).
Output: gappers-5m.parquet (ts in America/New_York, sym, open, high, low, close, volume) and
gappers-daily.parquet (date, sym, open, close, prev_close, avg_vol50, dollar_vol20)."""
import io, sys, time, urllib.request
import pandas as pd, yfinance as yf

def table(url):
    return pd.read_csv(io.StringIO(urllib.request.urlopen(url, timeout=60).read().decode()), sep="|")[:-1]
nas = table("https://www.nasdaqtrader.com/dynamic/SymDir/nasdaqlisted.txt"); oth = table("https://www.nasdaqtrader.com/dynamic/SymDir/otherlisted.txt")
nas = nas[(nas["ETF"] == "N") & (nas["Test Issue"] == "N")]; oth = oth[(oth["ETF"] == "N") & (oth["Test Issue"] == "N") & oth["Exchange"].isin(["N", "A"])]
bad = ("warrant", "unit", "right", "preferred", "depositary", "notes", "debenture", "% ")
syms = sorted({s for s, n in zip(list(nas["Symbol"]) + list(oth["ACT Symbol"]), list(nas["Security Name"]) + list(oth["Security Name"]))
               if isinstance(s, str) and s.isalpha() and not any(b in str(n).lower() for b in bad)})
print(len(syms), "symbols", flush=True)

def dl(chunk, **kw):
    for a in range(4):
        try: return yf.download(chunk, auto_adjust=False, progress=False, threads=True, group_by="ticker", **kw)
        except Exception as e: print("retry", e, flush=True); time.sleep(20 * (a + 1))

rows = []
for k in range(0, len(syms), 200):
    ch = syms[k:k + 200]; df = dl(ch, period="8mo", interval="1d")
    if df is None: continue
    for s in ch:
        if s not in df.columns.get_level_values(0): continue
        x = df[s].dropna(subset=["Close"]).copy()
        if len(x) < 70: continue
        x["prev_close"] = x["Close"].shift(1); x["avg_vol50"] = x["Volume"].rolling(50).mean().shift(1)
        x["dollar_vol20"] = (x["Close"] * x["Volume"]).rolling(20).mean().shift(1); x["sym"] = s
        rows.append(x.reset_index().rename(columns={"Date": "date", "Open": "open", "Close": "close"})[["date", "sym", "open", "close", "prev_close", "avg_vol50", "dollar_vol20"]])
    print(f"daily {min(k + 200, len(syms))}/{len(syms)}", flush=True)
D = pd.concat(rows); D["date"] = pd.to_datetime(D["date"]).dt.tz_localize(None)
D["gap"] = D["open"] / D["prev_close"] - 1
start = D["date"].max() - pd.Timedelta(days=58)
G = D[(D["date"] >= start) & (D["gap"].abs() >= 0.03) & (D["dollar_vol20"] >= 1e7) & (D["prev_close"] >= 5)]
gs = sorted(G["sym"].unique()); print(f"{len(G)} gap-days, {len(gs)} symbols since {start.date()}", flush=True)
D[D["sym"].isin(gs)].to_parquet("gappers-daily.parquet", index=False)

frames = []
for k in range(0, len(gs), 50):
    ch = gs[k:k + 50]; df = dl(ch, period="60d", interval="5m", prepost=False)
    if df is None: continue
    for s in ch:
        if s not in df.columns.get_level_values(0): continue
        x = df[s].dropna(subset=["Close"])
        if not len(x): continue
        x = x.rename(columns=str.lower)[["open", "high", "low", "close", "volume"]].astype("float32"); x["sym"] = s
        x.index = x.index.tz_convert("America/New_York").tz_localize(None); x.index.name = "ts"; frames.append(x.reset_index())
    print(f"5m {min(k + 50, len(gs))}/{len(gs)}", flush=True); time.sleep(1)
M = pd.concat(frames); M.to_parquet("gappers-5m.parquet", compression="zstd", index=False)
print(f"5m rows {len(M)}, symbols {M['sym'].nunique()}, {M['ts'].min()} -> {M['ts'].max()}")
if M["sym"].nunique() < 100: sys.exit("too few symbols")
