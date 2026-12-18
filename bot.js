/**
 * Claude + TradingView MCP — Automated Trading Bot
 *
 * Cloud mode: runs on a schedule (e.g. GitHub Actions). Pulls candle data
 * from BitGet's public market-data endpoint (free, no auth — Binance's
 * equivalent endpoint returns HTTP 451 from US-hosted CI runners), calculates
 * all indicators, runs safety check, executes via BitGet if everything lines up.
 *
 * Local mode: run manually — node bot.js
 */

import "dotenv/config";
import { readFileSync, writeFileSync, existsSync, appendFileSync } from "fs";
import { vtPlaceMarketOrder, vtPlaceStopOrder, vtReplaceStopOrder, vtSafeCancelStop, vtAccountMetrics, vtHasOpenPosition } from "./velotrade.js";
import { htPlaceMarketOrder, htPlaceStopOrder, htReplaceStopOrder, htSafeCancelStop, htAccountMetrics, htHasOpenPosition } from "./hyrotrader.js";

// ── Prop-broker dispatch ─────────────────────────────────────────────────────
// velotrade (DXtrade) and hyrotrader (Bybit v5) expose the same interface;
// the bot's prop logic is broker-agnostic through this shim. hyrotrader path
// live-verified on the $5k trial 2026-07-16 (hyrotrader-stoptest.mjs: entry →
// stop → amend-in-place → cancel → close, all green).
const _BROKER = (process.env.BROKER || "bitget").toLowerCase();
const IS_PROP_BROKER = _BROKER === "velotrade" || _BROKER === "hyrotrader";
const PROP_EXEC = _BROKER === "hyrotrader"
  ? { placeMarket: htPlaceMarketOrder, placeStop: htPlaceStopOrder, replaceStop: htReplaceStopOrder, safeCancelStop: htSafeCancelStop, accountMetrics: htAccountMetrics, hasOpenPosition: htHasOpenPosition }
  : { placeMarket: vtPlaceMarketOrder, placeStop: vtPlaceStopOrder, replaceStop: vtReplaceStopOrder, safeCancelStop: vtSafeCancelStop, accountMetrics: vtAccountMetrics, hasOpenPosition: vtHasOpenPosition };
import crypto from "crypto";
import { execSync } from "child_process";
import { pathToFileURL } from "url";

// ─── Onboarding ───────────────────────────────────────────────────────────────

function checkOnboarding() {
  const required = ["BITGET_API_KEY", "BITGET_SECRET_KEY", "BITGET_PASSPHRASE"];
  const missing = required.filter((k) => !process.env[k]);

  if (!existsSync(".env")) {
    console.log(
      "\n⚠️  No .env file found — opening it for you to fill in...\n",
    );
    writeFileSync(
      ".env",
      [
        "# BitGet credentials",
        "BITGET_API_KEY=",
        "BITGET_SECRET_KEY=",
        "BITGET_PASSPHRASE=",
        "",
        "# Trading config",
        "PORTFOLIO_VALUE_USD=1000",
        "MAX_TRADE_SIZE_USD=100",
        "MAX_TRADES_PER_DAY=3",
        "PAPER_TRADING=true",
        "SYMBOL=BTCUSDT",
        "TIMEFRAME=4H",
      ].join("\n") + "\n",
    );
    try {
      execSync("open .env");
    } catch {}
    console.log(
      "Fill in your BitGet credentials in .env then re-run: node bot.js\n",
    );
    process.exit(0);
  }

  if (missing.length > 0) {
    console.log(`\n⚠️  Missing credentials in .env: ${missing.join(", ")}`);
    console.log("Opening .env for you now...\n");
    try {
      execSync("open .env");
    } catch {}
    console.log("Add the missing values then re-run: node bot.js\n");
    process.exit(0);
  }

  // Always print the CSV location so users know where to find their trade log
  const csvPath = new URL("trades.csv", import.meta.url).pathname;
  console.log(`\n📄 Trade log: ${csvPath}`);
  console.log(
    `   Open in Google Sheets or Excel any time — or tell Claude to move it:\n` +
      `   "Move my trades.csv to ~/Desktop" or "Move it to my Documents folder"\n`,
  );
}

// ─── Config ────────────────────────────────────────────────────────────────

export const CONFIG = {
  symbol: process.env.SYMBOL || "BTCUSDT",
  timeframe: process.env.TIMEFRAME || "4H",
  portfolioValue: parseFloat(process.env.PORTFOLIO_VALUE_USD || "1000"),
  tradeSizePct: parseFloat(process.env.TRADE_SIZE_PCT || "80") / 100,
  riskPct: parseFloat(process.env.RISK_PCT || "5") / 100, // % of portfolio to risk per trade (stop-loss basis)
  // ADX entry gate — block NEW entries when ADX(14) is below this (weak/no trend).
  // Never blocks exits, stops, or ADX-hold logic. 0 = off (default, so existing
  // books are unaffected). Harvested from PR #1; validated with 2% risk in
  // strategy-lab walk-forward: MAR 1.83 vs 1.43 risk-only (BTC daily OOS).
  adxEntryMin: parseFloat(process.env.ADX_ENTRY_MIN || "0"),
  // RSI momentum + ATR-expansion entry gates (opt-in, both default off).
  // Backtested together with ADX+regime on 8y of BTC daily data (see
  // backtest-confluence.mjs): stacking all four as a hard AND — not a scored
  // "N of 4" — took win rate from 59% to 63.5%, PF 1.24->1.38, max drawdown
  // 43.7%->29.7%, and roughly 5x'd the recent-2-year return (4.4%->22.0%).
  // A scored/partial-confluence gate was tested too and was worse than either
  // extreme (no gates, or all of them) — loosening the AND into an OR-ish
  // score let bad combinations through just as easily as good ones.
  rsiEntryGate: process.env.RSI_ENTRY_GATE === "true",  // require RSI(14) agree with trade direction (>50 long, <50 short)
  atrExpansionGate: process.env.ATR_EXPANSION_GATE === "true", // require ATR(14) > its own 20-bar average
  // Moving-average trend filter (opt-in, default off): only open longs with price
  // above the MA and shorts with price below it, on the bot's own TIMEFRAME.
  // "off" | "sma21" | "sma50" | "ema21" | "ema50". Gates new entries AND the
  // re-entry after a stop; never blocks exits or stops. Backtested 2026-12 by
  // replaying the bot at its real run times (honest stop fills, 0.08% costs):
  // SOL 15m sma50 took Jul–Dec from +12% to +23% and Jan–Jun from -4% to +29%,
  // roughly halving max drawdown (26%->18%, 52%->24%). Both periods were mostly
  // falling markets — untested in a sustained uptrend.
  maFilter: (process.env.MA_FILTER || "off").toLowerCase(),
  // Immediate same-direction re-entry after a paper stop when ADX is strong.
  // Default true (existing behaviour). Same backtest: turning it off alongside
  // sma50 took SOL Jan–Jun from +29% to +50% (DD 24%->17%), Jul–Dec unchanged.
  reentryAfterStop: process.env.REENTRY_AFTER_STOP !== "false",
  // Strategy mode: "scalp" (default — the 15m NKB logic below, unchanged) or
  // "swing" (runSwing): NKB on CLOSED higher-timeframe candles, swing-sized ATR
  // stop, chandelier trail, fixed % risk per trade. Built to hold multi-day
  // moves instead of 15m noise. Backtest (2021–26, stops filled at the 15m
  // close that crossed them, 0.08%/side): SOL in-sample 2021–24 CAGR 18% /
  // max DD 9%; out-of-sample 2025–26 CAGR 17% / DD 9%. BTC out-of-sample was
  // weak (CAGR 4%). Paper-only until the trail is synced to the exchange.
  strategyMode: (process.env.STRATEGY_MODE || "scalp").toLowerCase(),
  swing: {
    timeframe: process.env.SWING_TIMEFRAME || "4H",
    riskPct:   parseFloat(process.env.SWING_RISK_PCT || "1"),     // % of portfolio risked per trade
    stopAtr:   parseFloat(process.env.SWING_STOP_ATR || "3"),     // initial stop = ATR(14, signal TF) × this
    trailAtr:  parseFloat(process.env.SWING_TRAIL_ATR || "3"),    // chandelier: best close − ATR × this
    trendEma:  parseInt(process.env.SWING_TREND_EMA || "200", 10), // trade only on this EMA's side (0 = off)
    reenter:   process.env.SWING_REENTER !== "false",             // re-enter while the trend state holds
  },
  // "swing-book" (runSwingBook): the swing rules above on SEVERAL symbols out of
  // ONE shared paper account, on BitGet USDT-M futures data (sizes rounded to the
  // contract step, perpetual funding charged), with stops modelled as resting exchange stop
  // orders (filled when any 1m wick touches them, at the stop or the gap open,
  // plus slippage) instead of a bot-side check at the run price. Backtest
  // (2021–26, SOL+ETH, 2% risk, stop 3×ATR, trail 5×ATR, resting-stop fills,
  // 0.08%/side, funding from history): $1000 → ~$19.4k, CAGR 64%, max DD 29%;
  // 2025–26 out-of-sample CAGR 57% / DD 25%; every calendar year positive. Paper-only.
  swingBook: {
    symbols:        (process.env.SWING_SYMBOLS || "SOLUSDT,ETHUSDT").split(",").map((s) => s.trim().toUpperCase()).filter(Boolean),
    maxPosNotional: parseFloat(process.env.SWING_MAX_POS_NOTIONAL || "1"), // one position's notional ≤ equity × this
    maxGross:       parseFloat(process.env.SWING_MAX_GROSS || "2"),        // all positions' notional ≤ equity × this
    haltDdPct:      parseFloat(process.env.SWING_HALT_DD_PCT || "35"),     // no new entries while equity is this % below its peak
    stopSlippage:   parseFloat(process.env.SWING_STOP_SLIPPAGE || "0.0005"), // stop-market fill slippage (fraction)
    // A flat book can't climb back to its peak, so the drawdown halt holds until a
    // person reviews it and runs once with SWING_RESET_PEAK=true (logged).
    resetPeak:      process.env.SWING_RESET_PEAK === "true",
    // Adding to winners (off unless SWING_PYRAMID_R > 0): on a closed signal
    // candle, once the position is up SWING_PYRAMID_R × its initial stop
    // distance (from the first entry), add SWING_PYRAMID_RISK_PCT of equity
    // measured to the CURRENT trailing stop. Up to SWING_PYRAMID_MAX adds; the
    // n-th add needs n × SWING_PYRAMID_R. Same per-position / book caps apply.
    pyramidR:       parseFloat(process.env.SWING_PYRAMID_R || "0"),
    pyramidRiskPct: parseFloat(process.env.SWING_PYRAMID_RISK_PCT || "1"),
    pyramidMax:     parseInt(process.env.SWING_PYRAMID_MAX || "1", 10),
    // Momentum sizing (off while both multipliers are 1): at entry, if the last
    // SWING_MOM_BARS closed candles moved ≥ SWING_MOM_ATR × ATR in the trade's
    // direction, risk SWING_RISK_PCT × SWING_MOM_HI, otherwise × SWING_MOM_LO.
    // From a profile of all 478 backtest trades (2021–26): entries with momentum
    // behind them averaged far more R, in-sample and out-of-sample, on both coins.
    momBars:        parseInt(process.env.SWING_MOM_BARS || "6", 10),
    momAtr:         parseFloat(process.env.SWING_MOM_ATR || "1"),
    momHi:          parseFloat(process.env.SWING_MOM_HI || "1"),
    momLo:          parseFloat(process.env.SWING_MOM_LO || "1"),
  },
  maxTradeSizeUSD: parseFloat(process.env.MAX_TRADE_SIZE_USD || "5000"),
  maxTradesPerDay: parseInt(process.env.MAX_TRADES_PER_DAY || "3"),
  paperTrading: process.env.PAPER_TRADING !== "false",
  // Paper mode only — estimated taker fee + slippage deducted per side so paper
  // P&L tracks what live-money results would be (live fees come from the exchange).
  paperFeeRate: parseFloat(process.env.PAPER_FEE_RATE || "0.0008"),
  // Regime gate (idea #1 backtest, trading-firm institutional memory 2026-07-02):
  // "off" | "chop" | "markov" | "chop+markov". Blocks NEW entries (incl. re-entries)
  // in choppy/sideways regimes; never blocks exits.
  regimeGate: (process.env.REGIME_GATE || "off").toLowerCase(),
  // Prop mode — challenge risk architecture, Board-approved 2026-07-02.
  // Validated in trading-firm/backtests/prop-challenge-sim.mjs (+ Breakout variant).
  propMode: process.env.PROP_MODE === "true",
  propRiskPct: parseFloat(process.env.PROP_RISK_PCT || "1.0"),            // % of INITIAL balance risked per trade
  propTargetPct: parseFloat(process.env.PROP_TARGET_PCT || "10"),         // profit target, closed-balance basis
  propMaxDdPct: parseFloat(process.env.PROP_MAX_DD_PCT || "6"),           // firm max drawdown (equity, static)
  propDdGuard: parseFloat(process.env.PROP_DD_GUARD || "0.9"),            // flatten+halt at this fraction of max DD
  propDailyLimitPct: parseFloat(process.env.PROP_DAILY_LIMIT_PCT || "0"), // 0 = firm has no daily loss rule
  propDailyGuard: parseFloat(process.env.PROP_DAILY_GUARD || "0.7"),      // flatten+halt day at this fraction of daily limit
  propLevCap: parseFloat(process.env.PROP_LEV_CAP || "2"),                // firm notional leverage cap
  propSwapRate: parseFloat(process.env.PROP_SWAP_RATE || "0"),            // overnight swap: fraction of notional charged per night a position is held (paper only; live equity already reflects it)
  propDayResetMin: parseInt(process.env.PROP_DAY_RESET_MIN || "0"),       // minutes past 00:00 UTC the firm's daily window resets (Velotrade = 30)
  // Execution venue for LIVE orders: "bitget" (default), "velotrade", or "hyrotrader" (prop accounts).
  // Paper mode ignores this entirely.
  broker: (process.env.BROKER || "bitget").toLowerCase(),
  tradeMode: process.env.TRADE_MODE || "spot",
  // Sent to BitGet as presetStopLossPrice on the entry order itself (see
  // computeStopLossPrice) — enforced by the exchange on real trades, not by us.
  stopLossPct: parseFloat(process.env.STOP_LOSS_PCT || "0.3"),
  atrPeriod: parseInt(process.env.ATR_PERIOD || "14"),
  // Scale-out (opt-in, default off — existing books are unaffected unless set).
  // Banks scaleOutBankFrac of the position once unrealised profit reaches
  // scaleOutTPMult × the trade's initial risk distance (R), then locks the
  // runner's stop to breakeven. Backtested on 8y of BTC daily data: raises the
  // combined-book win rate from ~30% to ~55-60% and cuts recent-regime drawdown
  // roughly in half, at the cost of some upside in strongly trending years —
  // see backtest-scaleout.mjs. True 80-90% hit rate was also tested and is NOT
  // viable here — profit factor drops below 1 (net losing) past ~65-70%.
  scaleOutEnabled:   process.env.SCALE_OUT_ENABLED === "true",
  scaleOutBankFrac:  parseFloat(process.env.SCALE_OUT_BANK_FRAC || "0.7"),
  scaleOutTPMult:    parseFloat(process.env.SCALE_OUT_TP_MULT || "1.0"),
  // Futures only. Left unset, BitGet falls back to whatever leverage is
  // already configured on the account for this symbol — explicit here so
  // it's never a surprise.
  leverage: parseInt(process.env.LEVERAGE || "1", 10),
  bitget: {
    apiKey: process.env.BITGET_API_KEY,
    secretKey: process.env.BITGET_SECRET_KEY,
    passphrase: process.env.BITGET_PASSPHRASE,
    baseUrl: process.env.BITGET_BASE_URL || "https://api.bitget.com",
  },
};

// ─── Config validation — fail loudly, not silently ──────────────────────────
// A malformed numeric env var (typo, stray text, wrong format) makes
// parseFloat/parseInt return NaN, and a NaN guardrail comparison (e.g.
// `tradeSize > CONFIG.maxTradeSizeUSD`) is always false — that silently
// disables the guardrail instead of erroring. Refuse to start rather than
// run with a guardrail that looks configured but never fires.
const NUMERIC_GUARDRAILS = [
  "portfolioValue", "tradeSizePct", "riskPct", "adxEntryMin", "maxTradeSizeUSD",
  "maxTradesPerDay", "paperFeeRate", "propRiskPct", "propTargetPct", "propMaxDdPct",
  "propDdGuard", "propDailyLimitPct", "propDailyGuard", "propLevCap", "propSwapRate",
  "propDayResetMin", "stopLossPct", "atrPeriod", "scaleOutBankFrac", "scaleOutTPMult",
  "leverage",
];
for (const key of NUMERIC_GUARDRAILS) {
  if (!Number.isFinite(CONFIG[key])) {
    throw new Error(
      `Invalid config: CONFIG.${key} parsed to ${CONFIG[key]} — check the matching env var for typos or non-numeric text.`,
    );
  }
}

// INSTANCE_ID lets multiple books trade the same symbol without sharing state
// (e.g. the SOLUSDT live-paper book and the SOLUSDT-PROP challenge book).
// Sanitized to safe filename characters — INSTANCE_ID/SYMBOL feed straight
// into on-disk file paths below, so strip anything that isn't alphanumeric,
// dash, or underscore before it can affect where a file gets read/written.
const FILE_KEY_RAW = process.env.INSTANCE_ID || CONFIG.symbol;
const FILE_KEY = FILE_KEY_RAW.replace(/[^A-Za-z0-9_-]/g, "");
if (!FILE_KEY) {
  throw new Error(`INSTANCE_ID/SYMBOL produced an empty file key from "${FILE_KEY_RAW}"`);
}
export const LOG_FILE        = `safety-check-log-${FILE_KEY}.json`;
export const POSITION_FILE   = `position-${FILE_KEY}.json`;
export const PORTFOLIO_FILE  = `portfolio-${FILE_KEY}.json`;
export const STATE_FILE      = `nkb-state-${FILE_KEY}.json`;
export const PROP_STATE_FILE = `prop-state-${FILE_KEY}.json`;

function loadPropState() {
  if (!existsSync(PROP_STATE_FILE)) return null;
  return JSON.parse(readFileSync(PROP_STATE_FILE, "utf8"));
}
function savePropState(p) {
  writeFileSync(PROP_STATE_FILE, JSON.stringify(p, null, 2));
}

// ─── Logging ────────────────────────────────────────────────────────────────

function loadLog() {
  if (!existsSync(LOG_FILE)) return { trades: [] };
  return JSON.parse(readFileSync(LOG_FILE, "utf8"));
}

function saveLog(log) {
  writeFileSync(LOG_FILE, JSON.stringify(log, null, 2));
}

function countTodaysTrades(log) {
  const today = new Date().toISOString().slice(0, 10);
  return log.trades.filter(
    (t) => t.type === "entry" && t.timestamp.startsWith(today) && t.orderPlaced,
  ).length;
}

// ─── Position State (persisted between cron runs) ───────────────────────────

export function loadPosition() {
  if (!existsSync(POSITION_FILE)) return null;
  const raw = JSON.parse(readFileSync(POSITION_FILE, "utf8"));
  return raw === null ? null : raw;
}

function savePosition(position) {
  writeFileSync(POSITION_FILE, JSON.stringify(position, null, 2));
}

function loadPortfolio() {
  if (!existsSync(PORTFOLIO_FILE)) return CONFIG.portfolioValue;
  return JSON.parse(readFileSync(PORTFOLIO_FILE, "utf8")).value;
}

function savePortfolio(value) {
  writeFileSync(PORTFOLIO_FILE, JSON.stringify({ value, updatedAt: new Date().toISOString() }, null, 2));
}

// Persists the NKB band state (1=bullish, -1=bearish, 0=neutral) between runs
// so Buy/Sell labels only fire on genuine bearish↔bullish transitions, exactly
// matching what the Pine Script indicator shows on the chart.
function loadNKBState() {
  if (!existsSync(STATE_FILE)) return 0;
  return JSON.parse(readFileSync(STATE_FILE, "utf8")).state ?? 0;
}

function saveNKBState(state) {
  writeFileSync(STATE_FILE, JSON.stringify({ state, updatedAt: new Date().toISOString() }, null, 2));
}

// ─── Market Data (BitGet public API — free, no auth) ────────────────────────

export async function fetchCandles(symbol, interval, limit = 100) {
  // Map our timeframe format to BitGet granularity format
  const granularityMap = {
    "1m": "1min",
    "3m": "3min",
    "5m": "5min",
    "15m": "15min",
    "30m": "30min",
    "1H": "1h",
    "4H": "4h",
    "1D": "1day",
    "1W": "1week",
  };
  const granularity = granularityMap[interval] || "1min";

  const url = `${CONFIG.bitget.baseUrl}/api/v2/spot/market/candles?symbol=${symbol}&granularity=${granularity}&limit=${limit}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`BitGet candles API error: ${res.status}`);
  const data = await res.json();
  if (data.code !== "00000") throw new Error(`BitGet candles API error: ${data.msg}`);

  // BitGet returns oldest-first, same ordering Binance used — no resort needed
  return data.data.map((k) => ({
    time: parseInt(k[0]),
    open: parseFloat(k[1]),
    high: parseFloat(k[2]),
    low: parseFloat(k[3]),
    close: parseFloat(k[4]),
    volume: parseFloat(k[5]),
  }));
}

// Choppiness Index over the last `period` completed candles: 100 = pure chop, 0 = pure trend
export function calcChop(candles, period = 14) {
  if (candles.length < period + 1) return null;
  const seg = candles.slice(-(period + 1));
  let sumTR = 0, hi = -Infinity, lo = Infinity;
  for (let i = 1; i < seg.length; i++) {
    const c = seg[i], p = seg[i - 1];
    sumTR += Math.max(c.high - c.low, Math.abs(c.high - p.close), Math.abs(c.low - p.close));
    if (c.high > hi) hi = c.high;
    if (c.low < lo) lo = c.low;
  }
  if (hi - lo <= 0 || sumTR <= 0) return null;
  return 100 * Math.log10(sumTR / (hi - lo)) / Math.log10(period);
}

// ─── Neural Kernel Bands — Indicator Calculations ────────────────────────────

const NKB = {
  length:         parseInt(process.env.NKB_LENGTH       || "30"),
  bandwidth:      parseFloat(process.env.NKB_BANDWIDTH   || "6.0"),
  adaptive:       process.env.NKB_ADAPTIVE !== "false",
  atrLen:         parseInt(process.env.NKB_ATR_LEN      || "14"),
  smooth:         parseInt(process.env.NKB_SMOOTH        || "3"),
  bandMult:       parseFloat(process.env.NKB_BAND_MULT   || "3.0"), // 3σ — optimised: fewer trades, 44% win rate, PF 6.23
  bandLen:        parseInt(process.env.NKB_BAND_LEN      || "24"),
  bandSmooth:     parseInt(process.env.NKB_BAND_SMOOTH   || "5"),
  volumeWeighted: process.env.NKB_VOLUME_WEIGHTED !== "false",       // weight kernel by bar volume
  volumeFilter:   parseFloat(process.env.NKB_VOLUME_FILTER || "0.8"), // skip if vol < SMA×this
  volumeSMA:      parseInt(process.env.NKB_VOLUME_SMA    || "20"),   // bars for volume SMA
  atrStopMult:    parseFloat(process.env.NKB_ATR_STOP_MULT || "1.0"), // dynamic stop = ATR × this
  kernel:         (process.env.NKB_KERNEL || "gaussian").toLowerCase(),
};

// u = distance-from-current-bar / bandwidth. Gaussian never reaches zero so every
// bar in the fetched window still has some pull; the other two are zero past u=1,
// so they only look back roughly one bandwidth's worth of bars.
const KERNELS = {
  gaussian: (j, h) => Math.exp(-(j * j) / (2 * h * h)),
  epanechnikov: (j, h) => {
    const u = j / h;
    return Math.abs(u) > 1 ? 0 : 0.75 * (1 - u * u);
  },
  tricube: (j, h) => {
    const u = j / h;
    return Math.abs(u) > 1 ? 0 : (1 - Math.abs(u) ** 3) ** 3;
  },
};
if (!KERNELS[NKB.kernel]) {
  throw new Error(`Unknown NKB_KERNEL "${NKB.kernel}" — expected gaussian, epanechnikov, or tricube`);
}

if (!["scalp", "swing", "swing-book"].includes(CONFIG.strategyMode)) {
  throw new Error(`Unknown STRATEGY_MODE "${CONFIG.strategyMode}" — expected scalp, swing or swing-book`);
}
if (CONFIG.strategyMode === "swing-book") {
  // Paper-only: live would need real stop orders placed and re-placed on the
  // exchange as the trail moves; this mode only simulates them.
  if (!CONFIG.paperTrading) throw new Error("STRATEGY_MODE=swing-book is paper-only (PAPER_TRADING must be true): exchange stop orders are simulated, not placed");
  const b = CONFIG.swingBook;
  if (!(b.symbols.length >= 1 && b.symbols.length <= 4) || b.symbols.some((s) => !/^[A-Z0-9]{2,20}$/.test(s)) || new Set(b.symbols).size !== b.symbols.length)
    throw new Error(`SWING_SYMBOLS must be 1-4 distinct symbols like SOLUSDT,ETHUSDT (got "${process.env.SWING_SYMBOLS}")`);
  if (!(b.maxGross > 0 && b.maxGross <= 3)) throw new Error(`SWING_MAX_GROSS must be in (0, 3] (got ${b.maxGross})`);
  if (!(b.maxPosNotional > 0 && b.maxPosNotional <= b.maxGross)) throw new Error(`SWING_MAX_POS_NOTIONAL must be in (0, SWING_MAX_GROSS] (got ${b.maxPosNotional})`);
  if (!(b.haltDdPct > 0 && b.haltDdPct <= 50)) throw new Error(`SWING_HALT_DD_PCT must be in (0, 50] (got ${b.haltDdPct})`);
  if (!(b.stopSlippage >= 0 && b.stopSlippage <= 0.01)) throw new Error(`SWING_STOP_SLIPPAGE must be in [0, 0.01] (got ${b.stopSlippage})`);
  if (!(b.pyramidR >= 0 && b.pyramidR <= 10)) throw new Error(`SWING_PYRAMID_R must be in [0, 10] (0 = off) (got ${b.pyramidR})`);
  if (b.pyramidR > 0) {
    if (!(b.pyramidRiskPct > 0 && b.pyramidRiskPct <= 2)) throw new Error(`SWING_PYRAMID_RISK_PCT must be in (0, 2] (got ${b.pyramidRiskPct})`);
    if (!(b.pyramidMax >= 1 && b.pyramidMax <= 3)) throw new Error(`SWING_PYRAMID_MAX must be 1-3 (got ${b.pyramidMax})`);
    const total = CONFIG.swing.riskPct + b.pyramidRiskPct * b.pyramidMax;
    if (total > 4) throw new Error(`SWING_RISK_PCT + SWING_PYRAMID_RISK_PCT × SWING_PYRAMID_MAX must be ≤ 4 (got ${total})`);
  }
  if (!(b.momBars >= 1 && b.momBars <= 50)) throw new Error(`SWING_MOM_BARS must be 1-50 (got ${b.momBars})`);
  if (!(b.momAtr >= 0 && b.momAtr <= 10)) throw new Error(`SWING_MOM_ATR must be in [0, 10] (got ${b.momAtr})`);
  if (!(b.momHi >= 1 && b.momHi <= 1.5)) throw new Error(`SWING_MOM_HI must be in [1, 1.5] (got ${b.momHi})`);
  if (!(b.momLo >= 0.5 && b.momLo <= 1)) throw new Error(`SWING_MOM_LO must be in [0.5, 1] (got ${b.momLo})`);
  // Per-trade risk can never exceed 2.7% of equity, momentum boost included
  // (cap raised from 2% by the owner for momentum-confirmed entries, 2026-12-18).
  if (CONFIG.swing.riskPct * b.momHi > 2.7 + 1e-9) throw new Error(`SWING_RISK_PCT × SWING_MOM_HI must be ≤ 2.7 (got ${CONFIG.swing.riskPct * b.momHi})`);
}
if (CONFIG.strategyMode === "swing" || CONFIG.strategyMode === "swing-book") {
  // Guardrails: the swing trail is only enforced bot-side (checked each run).
  // A live BitGet order only carries the initial preset stop, so live swing
  // trading would run without its trailing exit. Refuse rather than degrade.
  if (!CONFIG.paperTrading) throw new Error("STRATEGY_MODE=swing/swing-book is paper-only (PAPER_TRADING must be true) until the trailing stop is synced to the exchange");
  if (CONFIG.propMode) throw new Error("STRATEGY_MODE=swing/swing-book does not support PROP_MODE");
  const s = CONFIG.swing;
  if (!["1H", "4H", "1D"].includes(s.timeframe)) throw new Error(`SWING_TIMEFRAME must be 1H, 4H or 1D (got "${s.timeframe}")`);
  if (!(s.riskPct > 0 && s.riskPct <= 2)) throw new Error(`SWING_RISK_PCT must be in (0, 2] (got ${s.riskPct})`);
  if (!(s.stopAtr > 0) || !(s.trailAtr > 0)) throw new Error("SWING_STOP_ATR and SWING_TRAIL_ATR must be > 0");
  if (!(s.trendEma >= 0)) throw new Error("SWING_TREND_EMA must be >= 0");
}

const MA_FILTERS = ["off", "sma21", "sma50", "ema21", "ema50"];
if (!MA_FILTERS.includes(CONFIG.maFilter)) {
  throw new Error(`Unknown MA_FILTER "${CONFIG.maFilter}" — expected ${MA_FILTERS.join(", ")}`);
}

// Value of the configured MA_FILTER moving average on the latest candle
// (the same candle set — forming bar included — that "price" comes from).
function calcMAFilter(candles, kind) {
  if (kind === "off") return null;
  const period = parseInt(kind.slice(3), 10);
  const closes = candles.map((c) => c.close);
  if (closes.length < period) return null;
  if (kind.startsWith("sma")) {
    return closes.slice(-period).reduce((a, b) => a + b, 0) / period;
  }
  const k = 2 / (period + 1);
  let ema = closes[0];
  for (const c of closes) ema = c * k + ema * (1 - k);
  return ema;
}

function calcATR(candles, period = 14) {
  if (candles.length < period + 1) return null;
  const trs = [];
  for (let i = 1; i < candles.length; i++) {
    const c = candles[i], p = candles[i - 1];
    trs.push(Math.max(c.high - c.low, Math.abs(c.high - p.close), Math.abs(c.low - p.close)));
  }
  return trs.slice(-period).reduce((a, b) => a + b, 0) / period;
}

// Wilder's RMA-smoothed ATR series, matching Pine's ta.atr() exactly —
// seeded with a simple average of the first `period` true ranges, then
// each subsequent value is a recursive (period-1)/period-weighted average.
function calcATRSeries(candles, period) {
  const n = candles.length;
  const tr = new Array(n).fill(null);
  for (let i = 1; i < n; i++) {
    const c = candles[i], p = candles[i - 1];
    tr[i] = Math.max(c.high - c.low, Math.abs(c.high - p.close), Math.abs(c.low - p.close));
  }
  const atr = new Array(n).fill(null);
  if (n <= period) return atr;
  let sum = 0;
  for (let i = 1; i <= period; i++) sum += tr[i];
  atr[period] = sum / period;
  for (let i = period + 1; i < n; i++) {
    atr[i] = (atr[i - 1] * (period - 1) + tr[i]) / period;
  }
  return atr;
}

// EMA series matching Pine's ta.ema() — seeds on the first non-null value
// (no SMA pre-seed), then recurses with alpha = 2/(period+1).
function calcEMASeries(values, period) {
  const k = 2 / (period + 1);
  const out = new Array(values.length).fill(null);
  let ema = null;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v == null) continue;
    ema = ema == null ? v : v * k + ema * (1 - k);
    out[i] = ema;
  }
  return out;
}

// Population standard deviation over a trailing window, matching ta.stdev().
function calcStddevSeries(values, period) {
  const out = new Array(values.length).fill(null);
  for (let i = period - 1; i < values.length; i++) {
    const window = values.slice(i - period + 1, i + 1).map((v) => v ?? 0);
    const mean = window.reduce((a, b) => a + b, 0) / period;
    const variance = window.reduce((s, v) => s + (v - mean) ** 2, 0) / period;
    out[i] = Math.sqrt(variance);
  }
  return out;
}

// ADX (Wilder smoothing) — returns final ADX value for the last candle
function calcADX(candles, period = 14) {
  const n = candles.length;
  if (n < period * 2) return null;
  const plusDM = [], minusDM = [], tr = [];
  for (let i = 1; i < n; i++) {
    const c = candles[i], p = candles[i - 1];
    tr.push(Math.max(c.high - c.low, Math.abs(c.high - p.close), Math.abs(c.low - p.close)));
    const up = c.high - p.high, dn = p.low - c.low;
    plusDM.push(up > dn && up > 0 ? up : 0);
    minusDM.push(dn > up && dn > 0 ? dn : 0);
  }
  // initial Wilder sum
  let smTR = tr.slice(0, period).reduce((a, b) => a + b, 0);
  let smP  = plusDM.slice(0, period).reduce((a, b) => a + b, 0);
  let smM  = minusDM.slice(0, period).reduce((a, b) => a + b, 0);
  const dx = [];
  for (let i = period; i < tr.length; i++) {
    smTR = smTR - smTR / period + tr[i];
    smP  = smP  - smP  / period + plusDM[i];
    smM  = smM  - smM  / period + minusDM[i];
    const pdi = smTR ? 100 * smP / smTR : 0;
    const mdi = smTR ? 100 * smM / smTR : 0;
    dx.push((pdi + mdi) > 0 ? 100 * Math.abs(pdi - mdi) / (pdi + mdi) : 0);
  }
  // ADX = Wilder smooth of DX
  let adx = dx.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < dx.length; i++) adx = (adx * (period - 1) + dx[i]) / period;
  return adx;
}

// RSI (Wilder smoothing) — returns final RSI value for the last candle. Used
// as a momentum-strength confluence (is the move already pushing in this
// direction, not just poking through the band) — not the fast RSI(3) pullback
// timing idea from the old rules.json template, which bot.js doesn't use.
function calcRSI(candles, period = 14) {
  const n = candles.length;
  if (n < period + 1) return null;
  const closes = candles.map((c) => c.close);
  let avgGain = 0, avgLoss = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) avgGain += d; else avgLoss -= d;
  }
  avgGain /= period; avgLoss /= period;
  for (let i = period + 1; i < n; i++) {
    const d = closes[i] - closes[i - 1];
    avgGain = (avgGain * (period - 1) + (d > 0 ? d : 0)) / period;
    avgLoss = (avgLoss * (period - 1) + (d < 0 ? -d : 0)) / period;
  }
  return avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
}

// ATR-expansion state — true when current-run volatility is picking up
// relative to its own recent average (a real move brewing), false when it's
// flat/contracting (chop). Cheap to compute since atrSeries is already built.
function calcATRExpanding(candles, period = 14, smaPeriod = 20) {
  const atrArr = calcATRSeries(candles, period);
  const window = atrArr.slice(-smaPeriod).filter((v) => v != null);
  if (window.length < smaPeriod) return null;
  const sma = window.reduce((a, b) => a + b, 0) / smaPeriod;
  const current = atrArr[atrArr.length - 1];
  return current != null && sma > 0 ? current > sma : null;
}

// Faithful port of the Neural Kernel Bands [JOAT] Pine script. Replays the
// full fetched window so `lastState` ends up exactly where the indicator's
// persistent `var int lastState` would be — it only flips on a genuine
// opposite-band close, not on every dip back inside the bands.
// Volume SMA — used by calcNKB volume filter and volume-weighted kernel
function calcVolumeSMA(candles, period) {
  return candles.map((_, i) => {
    if (i < period - 1) return null;
    const slice = candles.slice(i - period + 1, i + 1);
    return slice.reduce((s, c) => s + c.volume, 0) / period;
  });
}

function calcNKB(candles) {
  const closes  = candles.map((c) => c.close);
  const volumes = candles.map((c) => c.volume);
  const n = closes.length;

  // Normalise volumes to [0,1] range so they act as weights without dominating
  const maxVol = Math.max(...volumes.filter(Boolean));
  const normVol = volumes.map((v) => (maxVol > 0 ? v / maxVol : 1));

  const atrArr = calcATRSeries(candles, NKB.atrLen);
  const atrNorm = atrArr.map((a, i) => (a != null ? a / closes[i] : null));
  const atrFactor = calcEMASeries(atrNorm, NKB.atrLen);

  const h = atrFactor.map((f) =>
    NKB.bandwidth * (NKB.adaptive ? 1 + (f ?? 0) * 200 : 1),
  );

  // Nadaraya-Watson kernel regression — optionally volume-weighted
  // High-volume bars pull the kernel line toward them more strongly,
  // anchoring the regression to price action that actually matters.
  const kernelFn = KERNELS[NKB.kernel];
  const nwRaw = new Array(n);
  for (let i = 0; i < n; i++) {
    const hi = h[i];
    let sumW = 0, sumWC = 0;
    const lookback = Math.min(NKB.length, i + 1);
    for (let j = 0; j < lookback; j++) {
      const kw = kernelFn(j, hi) * (NKB.volumeWeighted ? normVol[i - j] : 1);
      sumWC += kw * closes[i - j];
      sumW  += kw;
    }
    nwRaw[i] = sumW > 0 ? sumWC / sumW : closes[i];
  }

  const kernelArr = calcEMASeries(nwRaw, NKB.smooth);
  const residuals = closes.map((c, i) => (kernelArr[i] != null ? c - kernelArr[i] : null));
  const sigmaRawArr = calcStddevSeries(residuals, NKB.bandLen);
  const sigmaArr = calcEMASeries(sigmaRawArr, NKB.bandSmooth);

  const upperBand = new Array(n).fill(null);
  const lowerBand = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    if (kernelArr[i] == null || sigmaArr[i] == null) continue;
    upperBand[i] = kernelArr[i] + NKB.bandMult * sigmaArr[i];
    lowerBand[i] = kernelArr[i] - NKB.bandMult * sigmaArr[i];
  }

  // Sticky state replay — matches `if close > upperBand: lastState := 1
  // else if close < lowerBand: lastState := -1` (unchanged otherwise).
  let lastState = 0;
  for (let i = 0; i < n; i++) {
    if (upperBand[i] == null || lowerBand[i] == null) continue;
    if (closes[i] > upperBand[i]) lastState = 1;
    else if (closes[i] < lowerBand[i]) lastState = -1;
  }

  const last = n - 1;
  return {
    kernelMA: kernelArr[last],
    sigma: sigmaArr[last],
    upperBand: upperBand[last],
    lowerBand: lowerBand[last],
    state: lastState,
  };
}

// ─── Trade Limits ────────────────────────────────────────────────────────────

function checkTradeLimits(log) {
  const todayCount = countTodaysTrades(log);
  const noDailyLimit = CONFIG.maxTradesPerDay <= 0;

  console.log("\n── Trade Limits ─────────────────────────────────────────\n");

  if (!noDailyLimit && todayCount >= CONFIG.maxTradesPerDay) {
    console.log(
      `🚫 Max trades per day reached: ${todayCount}/${CONFIG.maxTradesPerDay}`,
    );
    return false;
  }

  console.log(
    noDailyLimit
      ? `✅ Trades today: ${todayCount} — no daily limit set`
      : `✅ Trades today: ${todayCount}/${CONFIG.maxTradesPerDay} — within limit`,
  );

  const tradeSize = Math.min(
    CONFIG.portfolioValue * 0.01,
    CONFIG.maxTradeSizeUSD,
  );

  if (tradeSize > CONFIG.maxTradeSizeUSD) {
    console.log(
      `🚫 Trade size $${tradeSize.toFixed(2)} exceeds max $${CONFIG.maxTradeSizeUSD}`,
    );
    return false;
  }

  console.log(
    `✅ Trade size: $${tradeSize.toFixed(2)} — within max $${CONFIG.maxTradeSizeUSD}`,
  );

  return true;
}

// ─── BitGet Execution ────────────────────────────────────────────────────────

export function signBitGet(timestamp, method, path, body = "") {
  const message = `${timestamp}${method}${path}${body}`;
  return crypto
    .createHmac("sha256", CONFIG.bitget.secretKey)
    .update(message)
    .digest("base64");
}

// BitGet's preset stop-loss only makes sense on the *entry* order — a
// reversal/close order should never carry one. positionSide is "long"/"short".
export function computeStopLossPrice(positionSide, entryPrice) {
  return positionSide === "long"
    ? entryPrice * (1 - CONFIG.stopLossPct / 100)
    : entryPrice * (1 + CONFIG.stopLossPct / 100);
}

// Isolated margin sets leverage per holdSide ("long"/"short"), so it must be
// called for the side we're about to open before placeOrder — otherwise
// BitGet uses whatever leverage was last set (or the account default) for
// that side, which may not match CONFIG.leverage.
export async function setLeverage(symbol, holdSide) {
  const timestamp = Date.now().toString();
  const path = "/api/v2/mix/account/set-leverage";
  const body = JSON.stringify({
    symbol,
    productType: "USDT-FUTURES",
    marginCoin: "USDT",
    leverage: String(CONFIG.leverage),
    holdSide,
  });
  const signature = signBitGet(timestamp, "POST", path, body);

  const res = await fetch(`${CONFIG.bitget.baseUrl}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "ACCESS-KEY": CONFIG.bitget.apiKey,
      "ACCESS-SIGN": signature,
      "ACCESS-TIMESTAMP": timestamp,
      "ACCESS-PASSPHRASE": CONFIG.bitget.passphrase,
    },
    body,
  });

  const data = await res.json();
  if (data.code !== "00000") {
    throw new Error(`BitGet set-leverage failed: ${data.msg}`);
  }
}

async function placeBitGetOrder(symbol, side, quantity, stopLossPrice, positionSide) {
  const qty = parseFloat(quantity).toFixed(6);
  const timestamp = Date.now().toString();
  const path =
    CONFIG.tradeMode === "spot"
      ? "/api/v2/spot/trade/placeOrder"
      : "/api/v2/mix/order/placeOrder";

  if (CONFIG.tradeMode === "futures" && positionSide) {
    await setLeverage(symbol, positionSide);
  }

  const body = JSON.stringify({
    symbol,
    side,
    orderType: "market",
    quantity: qty,
    ...(CONFIG.tradeMode === "futures" && {
      productType: "USDT-FUTURES",
      marginMode: "isolated",
      marginCoin: "USDT",
      ...(stopLossPrice && { presetStopLossPrice: stopLossPrice.toFixed(2) }),
    }),
  });

  const signature = signBitGet(timestamp, "POST", path, body);

  const res = await fetch(`${CONFIG.bitget.baseUrl}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "ACCESS-KEY": CONFIG.bitget.apiKey,
      "ACCESS-SIGN": signature,
      "ACCESS-TIMESTAMP": timestamp,
      "ACCESS-PASSPHRASE": CONFIG.bitget.passphrase,
    },
    body,
  });

  const data = await res.json();
  if (data.code !== "00000") {
    throw new Error(`BitGet order failed: ${data.msg}`);
  }

  return data.data;
}

// Executes (or, in paper mode, simulates) a single order. Used for both
// opening and closing positions — `side` is "buy" or "sell". `positionSide`
// ("long"/"short") is only passed when opening a new position, so leverage
// gets (re)set for that holdSide; closing an existing position reuses
// whatever leverage it was opened with.
async function executeOrder(side, quantity, stopLossPrice, positionSide) {
  if (CONFIG.paperTrading) {
    return { orderId: `PAPER-${Date.now()}`, paper: true };
  }
  if (IS_PROP_BROKER) {
    // Entry calls pass positionSide; close calls don't.
    const order = await PROP_EXEC.placeMarket(side, quantity, positionSide ? "OPEN" : "CLOSE");
    let stopOrderId = null;
    if (stopLossPrice != null && positionSide) {
      // Protective stop rests on the firm's book — the bot only wakes every 15m,
      // and a gap between runs must not be able to breach the daily/max limits.
      // (Also satisfies HyroTrader's stop-within-5-min-of-entry bot rule.)
      try {
        stopOrderId = await PROP_EXEC.placeStop(positionSide === "long" ? "sell" : "buy", quantity, stopLossPrice);
      } catch (err) {
        console.log(`  ⚠️ ${CONFIG.broker} protective stop failed (bot-side stop still active): ${err.message}`);
      }
    }
    return { orderId: order.orderId, stopOrderId, paper: false };
  }
  const order = await placeBitGetOrder(CONFIG.symbol, side, quantity, stopLossPrice, positionSide);
  return { orderId: order.orderId, paper: false };
}

// ─── Tax CSV Logging ─────────────────────────────────────────────────────────

export const CSV_FILE = `trades-${FILE_KEY}.csv`;

// Always ensure trades.csv exists with headers — open it in Excel/Sheets any time
function initCsv() {
  if (!existsSync(CSV_FILE)) {
    writeFileSync(CSV_FILE, CSV_HEADERS + "\n");
    console.log(
      `📄 Created ${CSV_FILE} — open in Google Sheets or Excel to track trades.`,
    );
  }
}
const CSV_HEADERS = [
  "Date",
  "Time (UTC)",
  "Exchange",
  "Symbol",
  "Side",
  "Quantity",
  "Price",
  "Total USD",
  "Fee (est.)",
  "Net Amount",
  "Order ID",
  "Mode",
  "Notes",
].join(",");

function writeCsvRow({ side = "", quantity = "", price, totalUSD = "", orderId = "", mode, notes = "", symbol = CONFIG.symbol }) {
  const now = new Date();
  const date = now.toISOString().slice(0, 10);
  const time = now.toISOString().slice(11, 19);

  const fee = totalUSD !== "" ? (parseFloat(totalUSD) * CONFIG.paperFeeRate).toFixed(4) : "";
  const netAmount =
    totalUSD !== "" && fee !== "" ? (parseFloat(totalUSD) - parseFloat(fee)).toFixed(2) : "";

  const row = [
    date,
    time,
    "BitGet",
    symbol,
    side,
    quantity,
    price !== undefined ? price.toFixed(2) : "",
    totalUSD,
    fee,
    netAmount,
    orderId,
    mode,
    `"${notes}"`,
  ].join(",");

  if (!existsSync(CSV_FILE)) {
    writeFileSync(CSV_FILE, CSV_HEADERS + "\n");
  }

  appendFileSync(CSV_FILE, row + "\n");
  console.log(`Tax record saved → ${CSV_FILE}`);
}

// Tax summary command: node bot.js --tax-summary
function generateTaxSummary() {
  if (!existsSync(CSV_FILE)) {
    console.log("No trades.csv found — no trades have been recorded yet.");
    return;
  }

  const lines = readFileSync(CSV_FILE, "utf8").trim().split("\n");
  const rows = lines.slice(1).map((l) => l.split(","));

  const live = rows.filter((r) => r[11] === "LIVE");
  const paper = rows.filter((r) => r[11] === "PAPER");
  const blocked = rows.filter((r) => r[11] === "BLOCKED");

  const totalVolume = live.reduce((sum, r) => sum + parseFloat(r[7] || 0), 0);
  const totalFees = live.reduce((sum, r) => sum + parseFloat(r[8] || 0), 0);

  console.log("\n── Tax Summary ──────────────────────────────────────────\n");
  console.log(`  Total decisions logged : ${rows.length}`);
  console.log(`  Live trades executed   : ${live.length}`);
  console.log(`  Paper trades           : ${paper.length}`);
  console.log(`  Blocked by safety check: ${blocked.length}`);
  console.log(`  Total volume (USD)     : $${totalVolume.toFixed(2)}`);
  console.log(`  Total fees paid (est.) : $${totalFees.toFixed(4)}`);
  console.log(`\n  Full record: ${CSV_FILE}`);
  console.log("─────────────────────────────────────────────────────────\n");
}

// ─── Entry Decision Tree ─────────────────────────────────────────────────────
// Every fresh-entry decision walks this same ordered tree, top to bottom, one
// node at a time. Each node either passes (fall through to the next node) or
// blocks (short-circuit with a specific, loggable reason) — so it's always
// visible exactly how far a signal got and what stopped it, instead of an
// implicit chain of booleans. Order matches what's actually enforced live:
// tradability (can we even take this side) -> regime -> ADX -> RSI -> ATR.
// Gates that are off (CONFIG.regimeGate === "off", adxEntryMin <= 0, etc.) are
// skipped as nodes entirely rather than auto-passed, so the tree only ever
// shows checks that are actually in force for this run.
function buildEntryDecisionTree({ buySignal, sellSignal, canShort, regimeAllows, regimeNote, adxValue, rsiValue, atrExpanding, maAllows }) {
  const side = buySignal ? "buy" : sellSignal ? "sell" : null;
  const positionSide = buySignal ? "long" : sellSignal ? "short" : null;
  const nodes = [];
  const node = (id, label, passed, detail) => { nodes.push({ id, label, passed, detail }); return passed; };

  if (!node("signal", "NKB confirmed band flip (2 bars, volume, 4H MTF)", !!side,
      side ? `${side.toUpperCase()} confirmed` : "no confirmed flip")) {
    return { verdict: "none", side: null, positionSide: null, nodes };
  }

  if (side === "sell" && !node("shortable", "Shorting available", canShort,
      canShort ? "futures mode" : "spot mode — set TRADE_MODE=futures")) {
    return { verdict: "unshortable", side, positionSide, nodes };
  }

  if (CONFIG.regimeGate !== "off" && !node("regime", `Regime gate [${CONFIG.regimeGate}]`, regimeAllows, regimeNote)) {
    return { verdict: "blocked", side, positionSide, blockedAt: "regime", note: regimeNote, nodes };
  }

  if (CONFIG.maFilter !== "off") {
    const { pass, note } = maAllows(positionSide);
    if (!node("ma", `MA filter [${CONFIG.maFilter}]`, pass, note)) {
      return { verdict: "blocked", side, positionSide, blockedAt: "ma", note, nodes };
    }
  }

  if (CONFIG.adxEntryMin > 0) {
    const pass = adxValue != null && adxValue >= CONFIG.adxEntryMin;
    const note = `ADX(14) ${adxValue != null ? adxValue.toFixed(1) : "N/A"} ${pass ? "≥" : "<"} ${CONFIG.adxEntryMin}`;
    if (!node("adx", "ADX entry gate", pass, note)) {
      return { verdict: "blocked", side, positionSide, blockedAt: "adx", note, nodes };
    }
  }

  if (CONFIG.rsiEntryGate) {
    const pass = rsiValue != null && (side === "buy" ? rsiValue > 50 : rsiValue < 50);
    const note = `RSI(14) ${rsiValue != null ? rsiValue.toFixed(1) : "N/A"} ${pass ? "confirms" : "doesn't confirm"} ${positionSide} momentum (need ${side === "buy" ? ">50" : "<50"})`;
    if (!node("rsi", "RSI momentum gate", pass, note)) {
      return { verdict: "blocked", side, positionSide, blockedAt: "rsi", note, nodes };
    }
  }

  if (CONFIG.atrExpansionGate) {
    const pass = atrExpanding === true;
    const note = `ATR(${CONFIG.atrPeriod}) vs its 20-bar average: ${atrExpanding == null ? "N/A" : atrExpanding ? "expanding" : "contracting"}`;
    if (!node("atr", "ATR expansion gate", pass, note)) {
      return { verdict: "blocked", side, positionSide, blockedAt: "atr", note, nodes };
    }
  }

  return { verdict: "enter", side, positionSide, nodes };
}

function printDecisionTree(nodes) {
  console.log("\n── Entry Decision Tree ──────────────────────────────────\n");
  for (const n of nodes) {
    console.log(`  ${n.passed ? "✅" : "🚫"} ${n.label}${n.detail ? ` — ${n.detail}` : ""}`);
  }
}

// ─── Main ────────────────────────────────────────────────────────────────────

// ─── Swing mode (STRATEGY_MODE=swing) ────────────────────────────────────────
// Each run (every ~15 min): check the stop against the current price and exit at
// market if crossed. Only when a NEW signal-timeframe candle has closed: ratchet
// the chandelier trail, then look for an entry. Signals use closed candles only.
const TF_MS = { "1H": 3600e3, "4H": 4 * 3600e3, "1D": 864e5 };

function calcEMA(values, period) {
  if (values.length < period) return null;
  const k = 2 / (period + 1);
  let ema = values[0];
  for (const v of values) ema = v * k + ema * (1 - k);
  return ema;
}

export async function runSwing() {
  const S = CONFIG.swing, tfMs = TF_MS[S.timeframe];
  console.log(`\nStrategy: NKB SWING — closed ${S.timeframe} candles | risk ${S.riskPct}%/trade | stop ${S.stopAtr}×ATR | trail ${S.trailAtr}×ATR | trend EMA ${S.trendEma || "off"}`);
  console.log(`Symbol: ${CONFIG.symbol}\n`);

  const all = await fetchCandles(CONFIG.symbol, S.timeframe, 500);
  const now = Date.now();
  const closed = all.filter((c) => c.time + tfMs <= now);
  const price = all[all.length - 1].close; // forming candle's close = latest price
  const minBars = Math.max(60, S.trendEma + 20);
  if (closed.length < minBars) {
    console.log(`  Only ${closed.length} closed ${S.timeframe} candles (need ${minBars}) — no trading this run.`);
    return;
  }
  const bar = closed[closed.length - 1];
  const nkb = calcNKB(closed);
  const atr = calcATR(closed, 14);
  const ema = S.trendEma > 0 ? calcEMA(closed.map((c) => c.close), S.trendEma) : null;
  console.log(`  Price:        $${price.toFixed(2)}`);
  console.log(`  Last closed ${S.timeframe}: ${new Date(bar.time).toISOString()} close $${bar.close.toFixed(2)}`);
  console.log(`  NKB state:    ${nkb.state === 1 ? "BULLISH" : nkb.state === -1 ? "BEARISH" : "NEUTRAL"} (bands $${nkb.lowerBand.toFixed(2)} – $${nkb.upperBand.toFixed(2)})`);
  console.log(`  ATR(14):      $${atr.toFixed(2)} (${((atr / price) * 100).toFixed(2)}%)`);
  if (ema != null) console.log(`  EMA(${S.trendEma}):     $${ema.toFixed(2)} — ${price > ema ? "longs only" : "shorts only"}`);

  const log = loadLog();
  let position = loadPosition();
  let portfolioValue = loadPortfolio();
  const st = existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, "utf8")) : {};
  const mode = CONFIG.paperTrading ? "PAPER" : "LIVE";
  const fee = (notional) => { if (CONFIG.paperTrading && CONFIG.paperFeeRate > 0) portfolioValue -= notional * CONFIG.paperFeeRate; };
  const legPnl = (px) => (position.side === "long" ? px - position.entryPrice : position.entryPrice - px) * position.quantity;

  // 1) Stop check every run — exit at the current market price
  if (position) {
    const hit = position.side === "long" ? price <= position.stopLossPrice : price >= position.stopLossPrice;
    console.log(`\n── Position: ${position.side.toUpperCase()} ${position.quantity} @ $${position.entryPrice.toFixed(2)} | stop $${position.stopLossPrice.toFixed(2)} | unrealised $${legPnl(price).toFixed(2)}`);
    if (hit) {
      const closeSide = position.side === "long" ? "sell" : "buy";
      const order = await executeOrder(closeSide, position.quantity);
      const pnl = legPnl(price);
      const gapUSD = Math.abs(price - position.stopLossPrice) * position.quantity;
      portfolioValue += pnl;
      fee(price * position.quantity);
      savePortfolio(portfolioValue);
      const R = position.riskUSD ? pnl / position.riskUSD : null;
      console.log(`  ⛔ STOP HIT — stop $${position.stopLossPrice.toFixed(2)}, filled at market $${price.toFixed(2)} — P&L $${pnl.toFixed(2)}${R != null ? ` (${R.toFixed(2)}R)` : ""} | Portfolio: $${portfolioValue.toFixed(2)}`);
      log.trades.push({ timestamp: new Date().toISOString(), type: "stop", symbol: CONFIG.symbol, side: position.side, price, stopPrice: position.stopLossPrice, gapUSD, pnlUSD: pnl, rMultiple: R, reason: "swing stop/trail hit", paperTrading: CONFIG.paperTrading, orderId: order.orderId });
      saveLog(log);
      writeCsvRow({ side: closeSide.toUpperCase(), quantity: position.quantity, price, totalUSD: position.sizeUSD, orderId: order.orderId, mode, notes: `Swing stop/trail hit (stop $${position.stopLossPrice.toFixed(2)}, filled at market) — P&L $${pnl.toFixed(2)}${R != null ? ` (${R.toFixed(2)}R)` : ""} | Portfolio: $${portfolioValue.toFixed(2)}` });
      savePosition(null);
      position = null;
      st.lastExitBarStart = Math.floor(now / tfMs) * tfMs; // re-entry waits for the next candle to close
    }
  }

  // 2) Only act on a newly closed signal candle
  const isNewBar = st.lastBarTime !== bar.time;
  const prevState = st.state ?? null;
  const flipped = isNewBar && prevState != null && nkb.state !== 0 && nkb.state !== prevState;
  if (isNewBar) {
    st.lastBarTime = bar.time;
    st.state = nkb.state;
    if (position) {
      const best = position.side === "long" ? Math.max(position.bestClose, bar.close) : Math.min(position.bestClose, bar.close);
      position.bestClose = best;
      const trail = position.side === "long" ? best - S.trailAtr * atr : best + S.trailAtr * atr;
      const newStop = position.side === "long" ? Math.max(position.stopLossPrice, trail) : Math.min(position.stopLossPrice, trail);
      if (newStop !== position.stopLossPrice) console.log(`  Trail ratcheted: $${position.stopLossPrice.toFixed(2)} → $${newStop.toFixed(2)}`);
      position.stopLossPrice = newStop;
      savePosition(position);
    } else {
      const canReenter = S.reenter && (st.lastExitBarStart == null || bar.time > st.lastExitBarStart);
      const want = (flipped || canReenter) ? nkb.state : 0;
      const side = want === 1 ? "long" : want === -1 ? "short" : null;
      const trendOk = side && (ema == null || (side === "long" ? price > ema : price < ema));
      if (!side) {
        console.log(`  No entry — ${nkb.state === 0 ? "NKB neutral" : "waiting for a flip or for the candle after the last exit to close"}`);
      } else if (!trendOk) {
        console.log(`  🚦 ${side.toUpperCase()} blocked by trend filter — price $${price.toFixed(2)} vs EMA(${S.trendEma}) $${ema.toFixed(2)}`);
      } else if (side === "short" && CONFIG.tradeMode !== "futures") {
        console.log("  🚫 Short signal — spot mode can't short (set TRADE_MODE=futures)");
      } else if (!checkTradeLimits(log)) {
        console.log("  Trade limits reached for today — no entry.");
      } else {
        const stopDist = S.stopAtr * atr;
        const riskUSD = portfolioValue * (S.riskPct / 100);
        const maxQty = (portfolioValue * Math.max(1, CONFIG.leverage)) / price;
        const quantity = parseFloat(Math.min(riskUSD / stopDist, maxQty).toFixed(6));
        const sizeUSD = quantity * price;
        const stopLossPrice = side === "long" ? price - stopDist : price + stopDist;
        const order = await executeOrder(side === "long" ? "buy" : "sell", quantity, stopLossPrice, side);
        fee(sizeUSD);
        savePortfolio(portfolioValue);
        const actualRisk = quantity * stopDist;
        position = { side, entryPrice: price, quantity, sizeUSD, stopLossPrice, riskDist: stopDist, riskUSD: actualRisk, bestClose: price, partialTaken: false, realizedPnl: 0, openedAt: new Date().toISOString(), orderId: order.orderId, stopOrderId: order.stopOrderId ?? null, pyramided: 0, mode: "swing" };
        savePosition(position);
        const why = flipped ? `NKB ${S.timeframe} flipped ${side === "long" ? "bullish" : "bearish"}` : `NKB ${S.timeframe} trend ${side === "long" ? "bullish" : "bearish"} (re-entry)`;
        console.log(`\n✅ SWING ${side.toUpperCase()} — ${why} | size $${sizeUSD.toFixed(2)} | risk $${actualRisk.toFixed(2)} | stop $${stopLossPrice.toFixed(2)}`);
        log.trades.push({ timestamp: new Date().toISOString(), type: "entry", symbol: CONFIG.symbol, side: side === "long" ? "buy" : "sell", quantity, price, sizeUSD, portfolioValue, riskUSD: actualRisk, stopLossPrice, nkb, orderPlaced: true, orderId: order.orderId, paperTrading: CONFIG.paperTrading, mode: "swing" });
        saveLog(log);
        writeCsvRow({ side: (side === "long" ? "buy" : "sell").toUpperCase(), quantity, price, totalUSD: sizeUSD, orderId: order.orderId, mode, notes: `Swing entry — ${why} | risk $${actualRisk.toFixed(2)} | stop $${stopLossPrice.toFixed(2)} | Portfolio: $${portfolioValue.toFixed(2)}` });
      }
    }
  } else if (position) {
    savePosition(position);
    console.log(`  Holding — no new ${S.timeframe} candle since last run`);
  } else {
    console.log(`  Flat — no new ${S.timeframe} candle since last run`);
  }
  st.updatedAt = new Date().toISOString();
  writeFileSync(STATE_FILE, JSON.stringify(st, null, 2));
  console.log(`\n  Portfolio value: $${portfolioValue.toFixed(2)}`);
}

// ─── Swing book (STRATEGY_MODE=swing-book) ───────────────────────────────────
// One shared paper account trading the swing rules on SWING_SYMBOLS. Each run:
//  1) for every open position, replay the 1m candles since the last check
//     against its stop as if a stop-market order were resting on the exchange:
//     the first candle whose wick touches it fills at the stop (or at that
//     candle's open if price gapped through), minus SWING_STOP_SLIPPAGE;
//  2) mark the book to market and track peak equity;
//  3) on each symbol's newly closed signal candle: ratchet the chandelier trail
//     (that is the new resting stop), or look for an entry sized off the
//     shared equity, capped per position and in total.
// Files: position-<KEY>.json holds { positions: { SYMBOL: position } },
// nkb-state-<KEY>.json holds per-symbol candle state + peak equity.

// BitGet USDT-M perpetual futures market data (public). The book trades
// futures, and a real stop order triggers on futures prices, so signals, stop
// replays and fills all use futures candles, not spot.
const FUT = "USDT-FUTURES";
async function bitgetPublic(path) {
  const res = await fetch(`${CONFIG.bitget.baseUrl}${path}`);
  if (!res.ok) throw new Error(`BitGet ${path.split("?")[0]} HTTP ${res.status}`);
  const j = await res.json();
  if (j.code !== "00000") throw new Error(`BitGet ${path.split("?")[0]}: ${j.msg}`);
  return j.data;
}
async function fetchFuturesCandles(symbol, granularity, limit) {
  const d = await bitgetPublic(`/api/v2/mix/market/candles?symbol=${symbol}&productType=${FUT}&granularity=${granularity}&limit=${limit}`);
  return d.map((k) => ({ time: +k[0], open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +k[5] })).sort((a, b) => a.time - b.time);
}
async function fetchContractSpec(symbol) {
  const d = await bitgetPublic(`/api/v2/mix/market/contracts?productType=${FUT}&symbol=${symbol}`);
  const c = d && d[0];
  if (!c) throw new Error(`BitGet has no ${FUT} contract for ${symbol}`);
  return { minQty: +c.minTradeNum, step: +c.sizeMultiplier, minUSDT: +(c.minTradeUSDT || 5), volumePlace: +c.volumePlace };
}
async function fetchFundingHistory(symbol) {
  const d = await bitgetPublic(`/api/v2/mix/market/history-fund-rate?symbol=${symbol}&productType=${FUT}&pageSize=100`);
  return d.map((x) => ({ time: +x.fundingTime, rate: +x.fundingRate }));
}

// Candles that cover (since, now], oldest first: 1m where BitGet still has
// them (1000 max ≈ 16h), 15m for anything older.
async function candlesSince(symbol, since) {
  const m1 = await fetchFuturesCandles(symbol, "1m", 1000);
  let out = m1.filter((c) => c.time + 60e3 > since);
  if (!m1.length || m1[0].time > since) {
    const m15 = await fetchFuturesCandles(symbol, "15m", 1000);
    out = m15.filter((c) => c.time + 900e3 > since && (!m1.length || c.time < m1[0].time)).concat(out);
  }
  return out;
}

export async function runSwingBook() {
  const S = CONFIG.swing, B = CONFIG.swingBook, tfMs = TF_MS[S.timeframe];
  console.log(`\nStrategy: NKB SWING BOOK — ${B.symbols.join(" + ")} | closed ${S.timeframe} candles | risk ${S.riskPct}%/trade | stop ${S.stopAtr}×ATR | trail ${S.trailAtr}×ATR | trend EMA ${S.trendEma || "off"}`);
  console.log(`Caps: position ≤ ${B.maxPosNotional}× equity, book ≤ ${B.maxGross}× equity | no entries below −${B.haltDdPct}% from peak | stops = simulated resting exchange orders (slippage ${(B.stopSlippage * 100).toFixed(2)}%)\n`);

  const now = Date.now();
  const log = loadLog();
  let cash = loadPortfolio();
  const book = existsSync(POSITION_FILE) ? (JSON.parse(readFileSync(POSITION_FILE, "utf8")) || {}) : {};
  const positions = book.positions || {};
  const st = existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, "utf8")) : {};
  st.bars = st.bars || {};
  const mode = CONFIG.paperTrading ? "PAPER" : "LIVE";
  const FEE = CONFIG.paperTrading && CONFIG.paperFeeRate > 0 ? CONFIG.paperFeeRate : 0;
  const pnlAt = (p, px) => (p.side === "long" ? px - p.entryPrice : p.entryPrice - px) * p.quantity;

  // Market data per symbol
  const mkt = {};
  for (const sym of B.symbols) {
    const all = await fetchFuturesCandles(sym, S.timeframe, 500);
    const closed = all.filter((c) => c.time + tfMs <= now);
    mkt[sym] = { closed, price: all[all.length - 1].close };
  }

  // 1) Resting-stop replay for open positions
  for (const sym of Object.keys(positions)) {
    const p = positions[sym];
    if (!p) { delete positions[sym]; continue; }
    const price = mkt[sym]?.price;
    console.log(`── ${sym}: ${p.side.toUpperCase()} ${p.quantity} @ $${p.entryPrice.toFixed(2)} | resting stop $${p.stopLossPrice.toFixed(2)} | unrealised $${price != null ? pnlAt(p, price).toFixed(2) : "N/A"}`);
    const since = Math.max(p.lastCheck ?? 0, Date.parse(p.openedAt)); // never count candles from before entry
    const cs = await candlesSince(sym, since);
    let fill = null, hitAt = null;
    for (const c of cs) {
      if (p.side === "long" && c.low <= p.stopLossPrice) { fill = Math.min(p.stopLossPrice, c.open) * (1 - B.stopSlippage); hitAt = c.time; break; }
      if (p.side === "short" && c.high >= p.stopLossPrice) { fill = Math.max(p.stopLossPrice, c.open) * (1 + B.stopSlippage); hitAt = c.time; break; }
    }
    // Perpetual funding settled while the position was open (longs pay a
    // positive rate, shorts receive it), valued at the futures price then.
    const fundFrom = Math.max(p.lastFunding ?? 0, Date.parse(p.openedAt)), fundTo = hitAt ?? now;
    try {
      for (const f of (await fetchFundingHistory(sym)).filter((x) => x.time > fundFrom && x.time <= fundTo).sort((a, b) => a.time - b.time)) {
        const at = cs.filter((c) => c.time <= f.time).pop();
        const mark = at ? at.close : price ?? p.entryPrice;
        const pay = (p.side === "long" ? 1 : -1) * f.rate * p.quantity * mark;
        cash -= pay; p.fundingPaid = (p.fundingPaid ?? 0) + pay; p.lastFunding = f.time;
        console.log(`  💱 Funding ${new Date(f.time).toISOString()} rate ${(f.rate * 100).toFixed(4)}% — ${pay >= 0 ? "paid" : "received"} $${Math.abs(pay).toFixed(4)}`);
        log.trades.push({ timestamp: new Date(now).toISOString(), fundingTime: new Date(f.time).toISOString(), type: "funding", symbol: sym, side: p.side, rate: f.rate, markPrice: mark, amountUSD: -pay, paperTrading: CONFIG.paperTrading, mode: "swing-book" });
      }
    } catch (err) {
      console.log(`  ⚠️ Funding history unavailable (${err.message}) — will retry next run`);
    }
    if (fill == null) { p.lastCheck = now; continue; }
    const closeSide = p.side === "long" ? "sell" : "buy";
    const pnl = pnlAt(p, fill), fee = fill * p.quantity * FEE;
    cash += pnl - fee;
    const funding = p.fundingPaid ?? 0;
    const R = p.riskUSD ? (pnl - fee - funding) / p.riskUSD : null;
    const gapUSD = Math.abs(fill - p.stopLossPrice) * p.quantity;
    const orderId = `PAPER-STOP-${hitAt}`;
    console.log(`  ⛔ STOP FILLED (resting order) — stop $${p.stopLossPrice.toFixed(2)}, filled $${fill.toFixed(2)} at ${new Date(hitAt).toISOString()} — P&L $${(pnl - fee).toFixed(2)}, funding ${funding >= 0 ? "−" : "+"}$${Math.abs(funding).toFixed(2)}${R != null ? ` (${R.toFixed(2)}R all-in)` : ""}`);
    log.trades.push({ timestamp: new Date(now).toISOString(), filledAt: new Date(hitAt).toISOString(), type: "stop", symbol: sym, side: p.side, quantity: p.quantity, price: fill, stopPrice: p.stopLossPrice, gapUSD, pnlUSD: pnl - fee, fundingUSD: -funding, rMultiple: R, reason: "swing-book resting stop filled", paperTrading: CONFIG.paperTrading, orderId, mode: "swing-book" });
    writeCsvRow({ symbol: sym, side: closeSide.toUpperCase(), quantity: p.quantity, price: fill, totalUSD: fill * p.quantity, orderId, mode, notes: `${sym} swing-book stop filled (stop $${p.stopLossPrice.toFixed(2)}, fill $${fill.toFixed(2)}) — P&L $${(pnl - fee).toFixed(2)}, funding ${funding >= 0 ? "-" : "+"}$${Math.abs(funding).toFixed(2)}${R != null ? ` (${R.toFixed(2)}R all-in)` : ""} | Cash: $${cash.toFixed(2)}` });
    delete positions[sym];
    st.bars[sym] = { ...(st.bars[sym] || {}), lastExitBarStart: Math.floor(hitAt / tfMs) * tfMs };
  }

  // 2) Mark to market
  const equityNow = () => cash + Object.entries(positions).reduce((a, [s, p]) => a + pnlAt(p, mkt[s]?.price ?? p.entryPrice), 0);
  let equity = equityNow();
  if (B.resetPeak) {
    console.log(`  ↺ SWING_RESET_PEAK=true — peak equity reset from $${(st.peakEquity ?? CONFIG.portfolioValue).toFixed(2)} to $${equity.toFixed(2)} (drawdown halt cleared by a person)`);
    log.trades.push({ timestamp: new Date(now).toISOString(), type: "peak-reset", previousPeak: st.peakEquity ?? null, newPeak: equity, mode: "swing-book" });
    st.peakEquity = equity;
  }
  st.peakEquity = Math.max(st.peakEquity ?? CONFIG.portfolioValue, equity);
  const ddPct = (1 - equity / st.peakEquity) * 100;
  console.log(`\n  Equity $${equity.toFixed(2)} (cash $${cash.toFixed(2)}) | peak $${st.peakEquity.toFixed(2)} | drawdown ${ddPct.toFixed(1)}%`);

  // 3) Per-symbol: new closed candle → trail or entry
  for (const sym of B.symbols) {
    const { closed, price } = mkt[sym];
    const minBars = Math.max(60, S.trendEma + 20);
    if (closed.length < minBars) { console.log(`\n  ${sym}: only ${closed.length} closed ${S.timeframe} candles (need ${minBars}) — skipped`); continue; }
    const bar = closed[closed.length - 1];
    const bs = st.bars[sym] || (st.bars[sym] = {});
    if (bs.lastBarTime === bar.time) { console.log(`\n  ${sym} $${price.toFixed(2)}: ${positions[sym] ? "holding" : "flat"} — no new ${S.timeframe} candle since last run`); continue; }
    const nkb = calcNKB(closed), atr = calcATR(closed, 14);
    const ema = S.trendEma > 0 ? calcEMA(closed.map((c) => c.close), S.trendEma) : null;
    const flipped = bs.state != null && nkb.state !== 0 && nkb.state !== bs.state;
    bs.lastBarTime = bar.time; bs.state = nkb.state;
    console.log(`\n  ${sym} $${price.toFixed(2)} | closed ${S.timeframe} ${new Date(bar.time).toISOString()} $${bar.close.toFixed(2)} | NKB ${nkb.state === 1 ? "BULLISH" : nkb.state === -1 ? "BEARISH" : "NEUTRAL"} | ATR $${atr.toFixed(2)} | EMA${S.trendEma} ${ema != null ? "$" + ema.toFixed(2) : "off"}`);
    const p = positions[sym];
    if (p) {
      p.bestClose = p.side === "long" ? Math.max(p.bestClose, bar.close) : Math.min(p.bestClose, bar.close);
      const trail = p.side === "long" ? p.bestClose - S.trailAtr * atr : p.bestClose + S.trailAtr * atr;
      const ns = p.side === "long" ? Math.max(p.stopLossPrice, trail) : Math.min(p.stopLossPrice, trail);
      if (ns !== p.stopLossPrice) console.log(`    Resting stop moved: $${p.stopLossPrice.toFixed(2)} → $${ns.toFixed(2)}`);
      p.stopLossPrice = ns;
      // Add to a winner
      const adds = p.adds ?? 0, firstEntry = p.firstEntryPrice ?? p.entryPrice;
      const gainR = (p.side === "long" ? bar.close - firstEntry : firstEntry - bar.close) / p.riskDist;
      if (B.pyramidR > 0 && adds < B.pyramidMax && gainR >= B.pyramidR * (adds + 1)) {
        const dist = p.side === "long" ? price - p.stopLossPrice : p.stopLossPrice - price;
        const eqA = equityNow();
        const gross = Object.entries(positions).reduce((a, [s, q]) => a + q.quantity * (mkt[s]?.price ?? q.entryPrice), 0);
        const capQty = Math.min(eqA * B.maxPosNotional / price - p.quantity, (eqA * B.maxGross - gross) / price);
        if (!(dist > 0)) { console.log(`    ➕ Add skipped — price is not beyond the stop`); continue; }
        if (ddPct >= B.haltDdPct) { console.log(`    ➕ Add skipped — drawdown halt`); continue; }
        let spec;
        try { spec = await fetchContractSpec(sym); } catch (err) { console.log(`    ➕ Add skipped — contract spec unavailable (${err.message})`); continue; }
        const raw = Math.min(eqA * (B.pyramidRiskPct / 100) / dist, capQty);
        const addQty = raw > 0 ? parseFloat((Math.floor(raw / spec.step + 1e-9) * spec.step).toFixed(spec.volumePlace)) : 0;
        if (!(addQty >= spec.minQty) || addQty * price < spec.minUSDT) { console.log(`    ➕ Add skipped — size ${raw > 0 ? raw.toFixed(4) : 0} below minimum or caps reached`); continue; }
        const fee = addQty * price * FEE; cash -= fee;
        const orderId = `PAPER-${now}-${sym}-ADD${adds + 1}`;
        p.firstEntryPrice = firstEntry;
        p.entryPrice = (p.entryPrice * p.quantity + price * addQty) / (p.quantity + addQty);
        p.quantity = parseFloat((p.quantity + addQty).toFixed(spec.volumePlace));
        p.sizeUSD = p.entryPrice * p.quantity;
        p.adds = adds + 1;
        p.addRiskUSD = (p.addRiskUSD ?? 0) + addQty * dist;
        console.log(`    ➕ ADD #${p.adds} ${sym} — up ${gainR.toFixed(1)}R | +${addQty} @ $${price.toFixed(2)} | add risk $${(addQty * dist).toFixed(2)} to stop $${p.stopLossPrice.toFixed(2)} | now ${p.quantity} @ avg $${p.entryPrice.toFixed(2)}`);
        log.trades.push({ timestamp: new Date(now).toISOString(), type: "add", symbol: sym, side: p.side === "long" ? "buy" : "sell", quantity: addQty, price, sizeUSD: addQty * price, equity: eqA, addRiskUSD: addQty * dist, stopLossPrice: p.stopLossPrice, gainR, orderPlaced: true, orderId, paperTrading: CONFIG.paperTrading, mode: "swing-book" });
        writeCsvRow({ symbol: sym, side: (p.side === "long" ? "buy" : "sell").toUpperCase(), quantity: addQty, price, totalUSD: addQty * price, orderId, mode, notes: `${sym} swing-book add #${p.adds} — up ${gainR.toFixed(1)}R | add risk $${(addQty * dist).toFixed(2)} | stop $${p.stopLossPrice.toFixed(2)} | Equity: $${eqA.toFixed(2)}` });
      }
      continue;
    }
    const canReenter = S.reenter && (bs.lastExitBarStart == null || bar.time > bs.lastExitBarStart);
    const want = (flipped || canReenter) ? nkb.state : 0;
    const side = want === 1 ? "long" : want === -1 ? "short" : null;
    if (!side) { console.log(`    No entry — ${nkb.state === 0 ? "NKB neutral" : "waiting for a flip or for the candle after the last exit to close"}`); continue; }
    if (ema != null && (side === "long" ? price <= ema : price >= ema)) { console.log(`    🚦 ${side.toUpperCase()} blocked by trend filter (EMA${S.trendEma} $${ema.toFixed(2)})`); continue; }
    if (side === "short" && CONFIG.tradeMode !== "futures") { console.log("    🚫 Short signal — spot mode can't short (set TRADE_MODE=futures)"); continue; }
    if (ddPct >= B.haltDdPct) { console.log(`    🛑 ${side.toUpperCase()} blocked — book is ${ddPct.toFixed(1)}% below peak (halt at ${B.haltDdPct}%). Holds until a person reviews and runs once with SWING_RESET_PEAK=true.`); continue; }
    if (!checkTradeLimits(log)) { console.log("    Trade limits reached for today — no entry."); continue; }
    equity = equityNow();
    const gross = Object.entries(positions).reduce((a, [s, q]) => a + q.quantity * (mkt[s]?.price ?? q.entryPrice), 0);
    const room = equity * B.maxGross - gross;
    if (room <= equity * 0.02) { console.log(`    🚫 ${side.toUpperCase()} skipped — book at its ${B.maxGross}× notional cap`); continue; }
    const stopDist = S.stopAtr * atr;
    let spec;
    try { spec = await fetchContractSpec(sym); } catch (err) { console.log(`    🚫 Contract spec unavailable (${err.message}) — skipped`); continue; }
    const mom = (bar.close - closed[closed.length - 1 - B.momBars].close) * (side === "long" ? 1 : -1) / atr;
    const riskMult = mom >= B.momAtr ? B.momHi : B.momLo, riskPct = S.riskPct * riskMult;
    if (riskMult !== 1) console.log(`    Momentum ${mom.toFixed(2)}×ATR over ${B.momBars} candles ${mom >= B.momAtr ? "≥" : "<"} ${B.momAtr} → risk ${riskPct.toFixed(2)}% (×${riskMult})`);
    const rawQty = Math.min(equity * (riskPct / 100) / stopDist, equity * B.maxPosNotional / price, room / price);
    // Round DOWN to the contract's size step, like a real order (never more risk than planned)
    const quantity = parseFloat((Math.floor(rawQty / spec.step + 1e-9) * spec.step).toFixed(spec.volumePlace));
    if (!(quantity >= spec.minQty) || quantity * price < spec.minUSDT) { console.log(`    🚫 Size ${rawQty.toFixed(4)} below BitGet minimum (${spec.minQty} / $${spec.minUSDT}) — skipped`); continue; }
    const sizeUSD = quantity * price, stopLossPrice = side === "long" ? price - stopDist : price + stopDist;
    const fee = sizeUSD * FEE; cash -= fee;
    const orderId = `PAPER-${now}-${sym}`, riskUSD = quantity * stopDist;
    positions[sym] = { symbol: sym, side, entryPrice: price, quantity, sizeUSD, stopLossPrice, riskDist: stopDist, riskUSD, bestClose: price, openedAt: new Date(now).toISOString(), lastCheck: now, lastFunding: now, fundingPaid: 0, orderId, mode: "swing-book" };
    const why = flipped ? `NKB ${S.timeframe} flipped ${side === "long" ? "bullish" : "bearish"}` : `NKB ${S.timeframe} trend ${side === "long" ? "bullish" : "bearish"} (re-entry)`;
    console.log(`    ✅ ${side.toUpperCase()} ${sym} — ${why} | size $${sizeUSD.toFixed(2)} (${(sizeUSD / equity).toFixed(2)}× equity) | risk $${riskUSD.toFixed(2)} | resting stop $${stopLossPrice.toFixed(2)}`);
    log.trades.push({ timestamp: new Date(now).toISOString(), type: "entry", symbol: sym, side: side === "long" ? "buy" : "sell", quantity, price, sizeUSD, equity, riskUSD, riskPct, momentumAtr: mom, stopLossPrice, nkb, orderPlaced: true, orderId, paperTrading: CONFIG.paperTrading, mode: "swing-book" });
    writeCsvRow({ symbol: sym, side: (side === "long" ? "buy" : "sell").toUpperCase(), quantity, price, totalUSD: sizeUSD, orderId, mode, notes: `${sym} swing-book entry — ${why} | risk $${riskUSD.toFixed(2)} | stop $${stopLossPrice.toFixed(2)} | Equity: $${equity.toFixed(2)}` });
  }

  saveLog(log);
  savePortfolio(cash);
  writeFileSync(POSITION_FILE, JSON.stringify({ positions }, null, 2));
  st.updatedAt = new Date(now).toISOString();
  st.equity = equityNow();
  writeFileSync(STATE_FILE, JSON.stringify(st, null, 2));
  const n = Object.keys(positions).length;
  console.log(`\n  Book: ${n} open position${n === 1 ? "" : "s"} | equity $${st.equity.toFixed(2)} | cash $${cash.toFixed(2)}`);
}

async function run() {
  checkOnboarding();
  initCsv();
  if (CONFIG.strategyMode === "swing" || CONFIG.strategyMode === "swing-book") {
    console.log("═══════════════════════════════════════════════════════════");
    console.log(`  Claude Trading Bot — ${new Date().toISOString()} — ${CONFIG.paperTrading ? "📋 PAPER" : "🔴 LIVE"}`);
    console.log("═══════════════════════════════════════════════════════════");
    if (CONFIG.strategyMode === "swing-book") await runSwingBook(); else await runSwing();
    console.log("═══════════════════════════════════════════════════════════\n");
    return;
  }
  console.log("═══════════════════════════════════════════════════════════");
  console.log("  Claude Trading Bot");
  console.log(`  ${new Date().toISOString()}`);
  console.log(
    `  Mode: ${CONFIG.paperTrading ? "📋 PAPER TRADING" : "🔴 LIVE TRADING"}`,
  );
  console.log("═══════════════════════════════════════════════════════════");

  console.log(`\nStrategy: Neural Kernel Bands (NKB)`);
  console.log(`Symbol: ${CONFIG.symbol} | Timeframe: ${CONFIG.timeframe}`);

  console.log("\n── Fetching market data from BitGet ─────────────────────\n");
  const candles = await fetchCandles(CONFIG.symbol, CONFIG.timeframe, 500);
  const closes = candles.map((c) => c.close);
  const price = closes[closes.length - 1];
  const atr = calcATR(candles, CONFIG.atrPeriod);

  // 4H MTF filter — only trade with the higher-timeframe trend
  const candles4h = await fetchCandles(CONFIG.symbol, "4H", 100);
  const nkb4h = calcNKB(candles4h);

  console.log(`  Current price: $${price.toFixed(2)}`);

  const nkb = calcNKB(candles);
  const adxValue = calcADX(candles, 14);
  const adxStrong = adxValue != null && adxValue >= 25;
  const rsiValue = calcRSI(candles, 14);
  const atrExpanding = calcATRExpanding(candles, CONFIG.atrPeriod, 20);
  const maValue = calcMAFilter(candles, CONFIG.maFilter);
  // Side-aware MA check shared by fresh entries and re-entries. A missing MA
  // value (not enough candles) fails closed: no entry rather than an unfiltered one.
  const maAllows = (positionSide) => {
    if (CONFIG.maFilter === "off") return { pass: true, note: "off" };
    const pass = maValue != null && (positionSide === "long" ? price > maValue : price < maValue);
    const note = `price $${price.toFixed(2)} ${maValue == null ? "vs N/A" : (price > maValue ? ">" : "<=") + ` ${CONFIG.maFilter.toUpperCase()} $${maValue.toFixed(2)}`} — ${positionSide} ${pass ? "allowed" : "blocked"}`;
    return { pass, note };
  };
  console.log(`  Kernel MA:    $${nkb.kernelMA.toFixed(2)}`);
  console.log(`  Upper Band:   $${nkb.upperBand.toFixed(2)}`);
  console.log(`  Lower Band:   $${nkb.lowerBand.toFixed(2)}`);
  console.log(`  Band σ:       $${nkb.sigma.toFixed(2)}`);
  console.log(`  State:        ${nkb.state === 1 ? "BULLISH" : nkb.state === -1 ? "BEARISH" : "NEUTRAL"}`);
  console.log(`  ADX(14):      ${adxValue != null ? adxValue.toFixed(1) : "N/A"}${adxStrong ? " 💪 STRONG TREND" : " (weak)"}`);
  console.log(`  RSI(14):      ${rsiValue != null ? rsiValue.toFixed(1) : "N/A"}`);
  console.log(`  ATR(${CONFIG.atrPeriod}):      ${atr ? "$" + atr.toFixed(2) : "N/A"}${atrExpanding != null ? (atrExpanding ? " 📈 expanding" : " 📉 contracting") : ""}`);
  console.log(`  4H State:     ${nkb4h.state === 1 ? "🟢 BULLISH" : nkb4h.state === -1 ? "🔴 BEARISH" : "⚪ NEUTRAL"} (MTF filter)`);
  if (CONFIG.maFilter !== "off") {
    console.log(`  ${CONFIG.maFilter.toUpperCase().padEnd(13)} ${maValue != null ? "$" + maValue.toFixed(2) : "N/A"} — ${maValue == null ? "not enough candles" : price > maValue ? "longs only" : "shorts only"} (MA filter)`);
  }

  // ── Volume filter ──────────────────────────────────────────────────────────
  const volSMAArr  = calcVolumeSMA(candles, NKB.volumeSMA);
  const currentVol = candles[candles.length - 1].volume;
  const volSMA     = volSMAArr[volSMAArr.length - 1];
  const volOk      = volSMA == null || currentVol >= volSMA * NKB.volumeFilter;
  console.log(`  Volume:       ${currentVol.toFixed(2)} (SMA${NKB.volumeSMA}: ${volSMA?.toFixed(2) ?? "N/A"}) ${volOk ? "✅" : "🚫 LOW — no trade"}`);

  // ── ATR dynamic stop distance ──────────────────────────────────────────────
  const atrStopDist = atr ? atr * NKB.atrStopMult : null;

  const log = loadLog();
  let position = loadPosition();
  let portfolioValue = loadPortfolio();

  // Paper-mode fee: deduct estimated taker fee + slippage per side from the paper
  // portfolio so paper results don't overstate live-money results.
  const paperFee = (notional) => {
    if (!CONFIG.paperTrading || !notional || CONFIG.paperFeeRate <= 0) return;
    const fee = notional * CONFIG.paperFeeRate;
    portfolioValue -= fee;
    console.log(`  Paper fee: -$${fee.toFixed(2)} (${(CONFIG.paperFeeRate * 100).toFixed(2)}% of $${notional.toFixed(2)})`);
  };

  // nkb.state is now a sticky replay of the indicator's persistent lastState
  // (see calcNKB) — it only changes on a genuine opposite-band close, same as
  // the Pine script. We still track the previously-saved state across runs so
  // we only act once per transition instead of re-firing every 5 minutes.
  // Load full state file to track consecutive bars and pending signals
  const stateFile     = existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, "utf8")) : {};
  const prevNKBState  = stateFile.state ?? 0;
  const prevPending   = stateFile.pendingSignal ?? null; // "BUY" | "SELL" | null
  const pendingBars   = stateFile.pendingBars   ?? 0;

  const flippedBull = nkb.state === 1  && prevNKBState !== 1;
  const flippedBear = nkb.state === -1 && prevNKBState !== -1;

  // On a new flip, start a pending signal counter (1 bar so far).
  // If state holds from last run, increment the counter.
  // Fire the signal only once it has held for 2+ consecutive bars.
  let newPending   = prevPending;
  let newPendingBars = pendingBars;
  if (flippedBull)                        { newPending = "BUY";  newPendingBars = 1; }
  else if (flippedBear)                   { newPending = "SELL"; newPendingBars = 1; }
  else if (nkb.state === prevNKBState)    { newPendingBars = pendingBars + 1; }
  else                                    { newPending = null; newPendingBars = 0; }

  writeFileSync(STATE_FILE, JSON.stringify({
    state: nkb.state, pendingSignal: newPending, pendingBars: newPendingBars,
    updatedAt: new Date().toISOString(),
  }, null, 2));

  // 4H MTF: only trade with the higher-timeframe trend (neutral 4H allows both directions)
  const mtfOkLong  = nkb4h.state >= 0; // 4H bullish or neutral
  const mtfOkShort = nkb4h.state <= 0; // 4H bearish or neutral

  // Fire when signal confirmed 2+ bars, 4H aligned, AND volume is healthy
  const buySignal  = newPending === "BUY"  && newPendingBars >= 2 && volOk && mtfOkLong;
  const sellSignal = newPending === "SELL" && newPendingBars >= 2 && volOk && mtfOkShort;

  // ── Regime gate — blocks new entries (and re-entries) in chop/sideways; never exits
  let regimeAllows = true;
  let regimeNote = "off";
  if (CONFIG.regimeGate !== "off") {
    const parts = [];
    if (CONFIG.regimeGate.includes("chop")) {
      const candles1h = await fetchCandles(CONFIG.symbol, "1H", 40);
      const chopVal = calcChop(candles1h.slice(0, -1), 14); // completed 1H bars only
      const chopOk = chopVal == null || chopVal < 61.8;
      if (!chopOk) regimeAllows = false;
      parts.push(`CHOP(14,1H) ${chopVal != null ? chopVal.toFixed(1) : "N/A"} ${chopOk ? "<" : "≥"} 61.8`);
    }
    if (CONFIG.regimeGate.includes("markov")) {
      const daily = await fetchCandles(CONFIG.symbol, "1D", 30);
      const completed = daily.slice(0, -1); // exclude forming day
      if (completed.length >= 21) {
        const ret20 = completed[completed.length - 1].close / completed[completed.length - 21].close - 1;
        const trending = Math.abs(ret20) > 0.05; // Bull >+5% / Bear <−5%; Sideways blocks
        if (!trending) regimeAllows = false;
        parts.push(`20d ret ${(ret20 * 100).toFixed(1)}% ${trending ? "(trending)" : "(sideways)"}`);
      }
    }
    regimeNote = parts.join(" | ");
    console.log(`  Regime gate:  [${CONFIG.regimeGate}] ${regimeAllows ? "✅ entries allowed" : "🚦 entries blocked"} — ${regimeNote}`);
  }

  // ── Prop-broker live: reconcile with the firm's account before anything else ──
  let vtLiveEquity = null;
  if (IS_PROP_BROKER && !CONFIG.paperTrading) {
    // If our position file says open but the firm shows flat, the resting
    // protective stop filled between runs — book it as a stop exit.
    if (position) {
      try {
        const stillOpen = await PROP_EXEC.hasOpenPosition();
        if (!stillOpen) {
          const exitPrice = position.stopLossPrice ?? price;
          const legPnl = position.side === "long"
            ? (exitPrice - position.entryPrice) * position.quantity
            : (position.entryPrice - exitPrice) * position.quantity;
          // Includes any scale-out leg banked on an earlier run (real balance/equity
          // for sizing still comes from the exchange via accountMetrics() below).
          const pnl = (position.realizedPnl ?? 0) + legPnl;
          console.log(`  ⛔ Velotrade: position closed exchange-side (stop filled) — est. P&L $${pnl.toFixed(2)} total`);
          log.trades.push({ timestamp: new Date().toISOString(), type: "stop", symbol: CONFIG.symbol, side: position.side, price: exitPrice, pnlUSD: pnl, reason: "protective stop filled exchange-side", paperTrading: false });
          saveLog(log);
          writeCsvRow({ side: (position.side === "long" ? "sell" : "buy").toUpperCase(), quantity: position.quantity, price: exitPrice, totalUSD: position.sizeUSD, orderId: position.stopOrderId ?? "VT-STOP", mode: "LIVE", notes: `Protective stop filled exchange-side — est. P&L $${pnl.toFixed(2)}` });
          savePosition(null);
          position = null;
        }
      } catch (err) {
        console.log(`  ⚠️ Velotrade position reconciliation failed: ${err.message} — continuing with local state`);
      }
    }
    // The firm's balance/equity are authoritative for sizing and prop guards
    try {
      const m = await PROP_EXEC.accountMetrics();
      if (m.balance != null) { portfolioValue = m.balance; savePortfolio(portfolioValue); }
      if (m.equity != null) vtLiveEquity = m.equity;
      console.log(`  ${CONFIG.broker} account: equity $${m.equity != null ? m.equity.toFixed(2) : "N/A"} | balance $${m.balance != null ? m.balance.toFixed(2) : "N/A"}`);
    } catch (err) {
      console.log(`  ⚠️ Velotrade metrics fetch failed: ${err.message}`);
    }
  }

  // ── Prop mode guards — run BEFORE any position management ──────────────────
  let prop = null;
  if (CONFIG.propMode) {
    prop = loadPropState() ?? {
      startedAt: new Date().toISOString(),
      initialBalance: portfolioValue,
      status: "active",
      dayDate: null,
      dayStartEquity: portfolioValue,
      dayHalted: false,
    };
    const initial = prop.initialBalance;
    const unreal = position
      ? (position.side === "long" ? (price - position.entryPrice) * position.quantity : (position.entryPrice - price) * position.quantity)
      : 0;
    // On a live Velotrade account, guard on the firm's own equity number
    let equity = vtLiveEquity ?? (portfolioValue + unreal);
    // Daily window boundary — shift by the firm's reset offset (Velotrade resets 00:30 UTC)
    const today = new Date(Date.now() - CONFIG.propDayResetMin * 60 * 1000).toISOString().slice(0, 10);
    if (prop.dayDate !== today) {
      // Overnight swap (paper only — a live account's equity already reflects the firm's charge):
      // deduct propSwapRate of held notional once per night rolled over.
      if (position && CONFIG.paperTrading && CONFIG.propSwapRate > 0) {
        const swap = (position.quantity * price) * CONFIG.propSwapRate;
        portfolioValue -= swap;
        savePortfolio(portfolioValue);
        equity = portfolioValue + unreal;
        console.log(`  Overnight swap: -$${swap.toFixed(2)} (${(CONFIG.propSwapRate * 100).toFixed(3)}% of notional held overnight)`);
        log.trades.push({ timestamp: new Date().toISOString(), type: "swap", symbol: CONFIG.symbol, costUSD: swap, paperTrading: true });
        saveLog(log);
      }
      prop.dayDate = today; prop.dayStartEquity = equity; prop.dayHalted = false;
    }

    const targetAbs = initial * (1 + CONFIG.propTargetPct / 100);
    const firmFloor = initial * (1 - CONFIG.propMaxDdPct / 100);
    const guardFloor = initial * (1 - (CONFIG.propMaxDdPct / 100) * CONFIG.propDdGuard);

    // Flatten at market — used only by prop guards. Returns false if the close order fails.
    const flatten = async (reason) => {
      const closeSide = position.side === "long" ? "sell" : "buy";
      console.log(`  PROP FLATTEN (${reason}) — closing ${position.side.toUpperCase()} ${position.quantity} at ~$${price.toFixed(2)}`);
      let order;
      try {
        order = await executeOrder(closeSide, position.quantity);
      } catch (err) {
        console.log(`  ❌ PROP FLATTEN FAILED — ${err.message} (will retry next run)`);
        log.trades.push({ timestamp: new Date().toISOString(), type: "exit", symbol: CONFIG.symbol, side: closeSide, orderPlaced: false, error: err.message, reason: `prop: ${reason}`, paperTrading: CONFIG.paperTrading });
        saveLog(log);
        return false;
      }
      const legPnl = position.side === "long"
        ? (price - position.entryPrice) * position.quantity
        : (position.entryPrice - price) * position.quantity;
      // Includes any scale-out leg banked (and already added to portfolioValue) on
      // an earlier run — position.realizedPnl persists across runs via position-*.json.
      const pnl = (position.realizedPnl ?? 0) + legPnl;
      portfolioValue += legPnl;
      paperFee(price * position.quantity);
      savePortfolio(portfolioValue);
      log.trades.push({ timestamp: new Date().toISOString(), type: "exit", symbol: CONFIG.symbol, side: closeSide, quantity: position.quantity, price, sizeUSD: position.sizeUSD, pnlUSD: pnl, reason: `prop: ${reason}`, orderPlaced: true, orderId: order.orderId, paperTrading: CONFIG.paperTrading });
      saveLog(log);
      writeCsvRow({ side: closeSide.toUpperCase(), quantity: position.quantity, price, totalUSD: position.sizeUSD, orderId: order.orderId, mode: CONFIG.paperTrading ? "PAPER" : "LIVE", notes: `PROP ${reason} — P&L $${pnl.toFixed(2)} | Portfolio: $${portfolioValue.toFixed(2)}` });
      if (IS_PROP_BROKER && !CONFIG.paperTrading) await PROP_EXEC.safeCancelStop(position.stopOrderId);
      savePosition(null);
      position = null;
      equity = portfolioValue;
      return true;
    };

    console.log(`\n── PROP MODE ────────────────────────────────────────────\n`);
    console.log(`  Status: ${prop.status} | Equity: $${equity.toFixed(2)} | Target: $${targetAbs.toFixed(2)} | Guard floor: $${guardFloor.toFixed(2)} (firm floor $${firmFloor.toFixed(2)})`);

    if (prop.status !== "active") {
      savePropState(prop);
      console.log(`  Challenge status "${prop.status}" — trading stopped. Board action required.`);
      console.log("═══════════════════════════════════════════════════════════\n");
      return;
    }

    // Target lock: flatten to convert floating gain to closed balance (firms measure target on balance)
    if (equity >= targetAbs) {
      if (position && !(await flatten("target lock"))) { savePropState(prop); return; }
      if (portfolioValue >= targetAbs) {
        prop.status = "passed";
        savePropState(prop);
        console.log(`  🎉 TARGET REACHED — closed balance $${portfolioValue.toFixed(2)} ≥ $${targetAbs.toFixed(2)}. Trading stopped.`);
        console.log("═══════════════════════════════════════════════════════════\n");
        return;
      }
    }

    // Max-DD guard: halt before the firm's floor is breached
    if (equity <= guardFloor) {
      if (position && !(await flatten("max-DD guard"))) { savePropState(prop); return; }
      prop.status = "halted-dd";
      savePropState(prop);
      console.log(`  🛑 MAX-DD GUARD — equity $${equity.toFixed(2)} ≤ guard floor $${guardFloor.toFixed(2)}. Trading halted BEFORE firm breach. Board review required.`);
      console.log("═══════════════════════════════════════════════════════════\n");
      return;
    }

    // Daily circuit breaker (only for firms with a daily loss rule)
    if (CONFIG.propDailyLimitPct > 0) {
      const dayLoss = prop.dayStartEquity - equity;
      const guardAt = initial * (CONFIG.propDailyLimitPct / 100) * CONFIG.propDailyGuard;
      if (!prop.dayHalted && dayLoss >= guardAt) {
        if (position && !(await flatten("daily circuit breaker"))) { savePropState(prop); return; }
        prop.dayHalted = true;
        savePropState(prop);
        console.log(`  🛑 DAILY BREAKER — day loss $${dayLoss.toFixed(2)} ≥ $${guardAt.toFixed(2)}. Flat until next UTC day.`);
        console.log("═══════════════════════════════════════════════════════════\n");
        return;
      }
      if (prop.dayHalted) {
        savePropState(prop);
        console.log(`  Day halted by circuit breaker — no trading until next UTC day.`);
        console.log("═══════════════════════════════════════════════════════════\n");
        return;
      }
    }
    savePropState(prop);
  }

  const stateLabel = nkb.state === 1 ? "BULLISH" : nkb.state === -1 ? "BEARISH" : "NEUTRAL";
  console.log(`\n  Portfolio value: $${portfolioValue.toFixed(2)}`);
  console.log(`  NKB state: ${stateLabel} (prev: ${prevNKBState === 1 ? "BULLISH" : prevNKBState === -1 ? "BEARISH" : "NEUTRAL"})${buySignal ? " → 🟢 BUY SIGNAL" : sellSignal ? " → 🔴 SELL SIGNAL" : ""}`);

  // ── Manage an existing open position — NKB reversal closes it then flips ───
  if (position) {
    const crossExit = position.side === "long" ? sellSignal : buySignal;

    console.log("\n── Position Management ──────────────────────────────────\n");
    console.log(`  Side: ${position.side.toUpperCase()} | Entry: $${position.entryPrice.toFixed(2)} | Current: $${price.toFixed(2)}`);

    const pnlUSD = position.side === "long"
      ? (price - position.entryPrice) * position.quantity
      : (position.entryPrice - price) * position.quantity;
    const pnlPct = (pnlUSD / position.sizeUSD) * 100;
    console.log(`  Unrealized P&L: $${pnlUSD.toFixed(2)} (${pnlPct.toFixed(2)}%)`);

    // Scale-out — bank most of the position once it reaches scaleOutTPMult × initial
    // risk (R), lock the runner's stop to breakeven so the banked win can't be given back.
    if (CONFIG.scaleOutEnabled && !position.partialTaken && position.riskDist) {
      const tpPrice = position.side === "long"
        ? position.entryPrice + CONFIG.scaleOutTPMult * position.riskDist
        : position.entryPrice - CONFIG.scaleOutTPMult * position.riskDist;
      const tpHit = position.side === "long" ? price >= tpPrice : price <= tpPrice;
      if (tpHit) {
        const bankQty = position.quantity * CONFIG.scaleOutBankFrac;
        console.log(`\n💰 SCALE-OUT — banking ${(CONFIG.scaleOutBankFrac * 100).toFixed(0)}% at $${price.toFixed(2)} (${CONFIG.scaleOutTPMult}R target hit)`);
        let bankOrder;
        try {
          bankOrder = await executeOrder(position.side === "long" ? "sell" : "buy", bankQty.toFixed(6));
        } catch (err) {
          console.log(`  ❌ Scale-out order failed — ${err.message} (will retry next run)`);
          bankOrder = null;
        }
        if (bankOrder) {
          const bankPnl = position.side === "long"
            ? (price - position.entryPrice) * bankQty
            : (position.entryPrice - price) * bankQty;
          portfolioValue += bankPnl;
          paperFee(price * bankQty);
          position.quantity -= bankQty;
          position.sizeUSD = position.quantity * position.entryPrice;
          position.realizedPnl = (position.realizedPnl ?? 0) + bankPnl;
          position.partialTaken = true;
          position.stopLossPrice = position.side === "long"
            ? Math.max(position.stopLossPrice ?? -Infinity, position.entryPrice)
            : Math.min(position.stopLossPrice ?? Infinity, position.entryPrice);
          savePortfolio(portfolioValue);
          log.trades.push({ timestamp: new Date().toISOString(), type: "partial", symbol: CONFIG.symbol, side: position.side, quantity: bankQty, price, pnlUSD: bankPnl, reason: `scale-out ${CONFIG.scaleOutTPMult}R`, orderId: bankOrder.orderId, paperTrading: CONFIG.paperTrading });
          saveLog(log);
          writeCsvRow({ side: (position.side === "long" ? "sell" : "buy").toUpperCase(), quantity: bankQty, price, totalUSD: bankQty * price, orderId: bankOrder.orderId, mode: CONFIG.paperTrading ? "PAPER" : "LIVE", notes: `Scale-out ${(CONFIG.scaleOutBankFrac * 100).toFixed(0)}% @ ${CONFIG.scaleOutTPMult}R — P&L $${bankPnl.toFixed(2)} | Portfolio: $${portfolioValue.toFixed(2)}` });
          console.log(`  Runner: ${position.quantity.toFixed(6)} ${CONFIG.symbol} remains, stop locked to breakeven $${position.stopLossPrice.toFixed(2)}`);
        }
      }
    }

    // Trailing stop — ratchet 3×ATR each run to lock in profits
    const TRAIL_MULT = 3.0;
    let stopMoved = false;
    if (atr) {
      const trailDist = atr * TRAIL_MULT;
      if (position.side === "long") {
        const newStop = price - trailDist;
        if (newStop > (position.stopLossPrice ?? 0)) {
          console.log(`  Trailing stop ratcheted: $${(position.stopLossPrice ?? 0).toFixed(2)} → $${newStop.toFixed(2)}`);
          position.stopLossPrice = newStop;
          stopMoved = true;
        }
      } else {
        const newStop = price + trailDist;
        if (position.stopLossPrice == null || newStop < position.stopLossPrice) {
          console.log(`  Trailing stop ratcheted: $${(position.stopLossPrice ?? Infinity).toFixed(2)} → $${newStop.toFixed(2)}`);
          position.stopLossPrice = newStop;
          stopMoved = true;
        }
      }
    }
    // Live prop broker: keep the resting protective stop in sync with the ratchet
    if (stopMoved && IS_PROP_BROKER && !CONFIG.paperTrading) {
      try {
        position.stopOrderId = await PROP_EXEC.replaceStop(
          position.stopOrderId,
          position.side === "long" ? "sell" : "buy",
          position.quantity,
          position.stopLossPrice,
        );
        savePosition(position);
      } catch (err) {
        console.log(`  ⚠️ Velotrade stop replace failed (bot-side stop still active): ${err.message}`);
      }
    }
    console.log(`  Stop loss: $${position.stopLossPrice != null ? position.stopLossPrice.toFixed(2) : "N/A"}`);

    // Paper-mode stop hit check (live trades: BitGet enforces the preset stop)
    if (CONFIG.paperTrading && position.stopLossPrice != null) {
      const stopHit = position.side === "long"
        ? price <= position.stopLossPrice
        : price >= position.stopLossPrice;
      if (stopHit) {
        const stoppedSide = position.side;
        // Book the fill at the current market price, not the stop level. The bot
        // only checks every ~15 min, so by the time it sees the stop crossed the
        // market is usually past it — booking at the stop level hid that gap and
        // overstated paper P&L (median ~0.2-0.3% of notional per stop on SOL/BTC).
        // stopHit guarantees `price` is at or beyond the stop, never better.
        const stopLevel = position.stopLossPrice;
        const fillPrice = price;
        const gapUSD = Math.abs(fillPrice - stopLevel) * position.quantity;
        const stopPnl = position.side === "long"
          ? (fillPrice - position.entryPrice) * position.quantity
          : (position.entryPrice - fillPrice) * position.quantity;
        portfolioValue += stopPnl;
        paperFee(fillPrice * position.quantity);
        savePortfolio(portfolioValue);
        // Total trade P&L includes any scale-out leg already banked (and added to
        // portfolioValue) earlier in this trade's life — this leg's pnl alone would
        // understate a winning trade whose runner gave back gains before stopping.
        const totalPnl = (position.realizedPnl ?? 0) + stopPnl;
        console.log(`  ⛔ STOP HIT — stop $${stopLevel.toFixed(2)}, filled at market $${fillPrice.toFixed(2)} (gap -$${gapUSD.toFixed(2)}) — P&L $${stopPnl.toFixed(2)} this leg (P&L $${totalPnl.toFixed(2)} total incl. scale-out) | Portfolio: $${portfolioValue.toFixed(2)}`);
        log.trades.push({ timestamp: new Date().toISOString(), type: "stop", symbol: CONFIG.symbol, side: position.side, price: fillPrice, stopPrice: stopLevel, gapUSD, pnlUSD: totalPnl, reason: "trailing stop hit", paperTrading: true });
        saveLog(log);
        writeCsvRow({ side: (position.side === "long" ? "sell" : "buy").toUpperCase(), quantity: position.quantity, price: fillPrice, totalUSD: position.sizeUSD, orderId: "PAPER-STOP", mode: "PAPER", notes: `Trailing stop hit (stop $${stopLevel.toFixed(2)}, filled at market, gap -$${gapUSD.toFixed(2)}) — P&L $${totalPnl.toFixed(2)} total (${((totalPnl / position.sizeUSD) * 100).toFixed(2)}%) | Portfolio: $${portfolioValue.toFixed(2)}` });
        savePosition(null);
        position = null;

        // Re-entry: if ADX still strong, immediately re-enter same direction at full size
        // (disabled in prop mode — the validated challenge sim has no re-entries —
        // and when REENTRY_AFTER_STOP=false)
        if (adxStrong && !CONFIG.propMode && !CONFIG.reentryAfterStop) {
          console.log(`  Re-entry after stop disabled (REENTRY_AFTER_STOP=false) — waiting for a fresh signal`);
        } else if (adxStrong && !CONFIG.propMode) {
          const reOrderSide = stoppedSide === "long" ? "buy" : "sell";
          const mtfOk = stoppedSide === "long" ? mtfOkLong : mtfOkShort;
          const ma = maAllows(stoppedSide);
          if (mtfOk && !regimeAllows) {
            console.log(`  🚦 REGIME GATE — re-entry blocked (${regimeNote})`);
            log.gateBlocks = log.gateBlocks || [];
            log.gateBlocks.push({ timestamp: new Date().toISOString(), signal: `re-entry ${stoppedSide}`, note: regimeNote });
            saveLog(log);
          } else if (mtfOk && !ma.pass) {
            console.log(`  🚦 MA FILTER — re-entry blocked (${ma.note})`);
            log.gateBlocks = log.gateBlocks || [];
            log.gateBlocks.push({ timestamp: new Date().toISOString(), signal: `re-entry ${stoppedSide}`, gate: "ma", note: ma.note });
            saveLog(log);
          } else if (mtfOk) {
            console.log(`  ♻️  ADX ${adxValue.toFixed(1)} still strong — re-entering ${stoppedSide.toUpperCase()} at full size`);
            await openPosition(reOrderSide, stoppedSide, "Re-entry after stop (ADX strong)", 1.0);
          } else {
            console.log(`  ADX ${adxValue.toFixed(1)} strong but 4H trend flipped — skipping re-entry`);
          }
        }

        console.log("═══════════════════════════════════════════════════════════\n");
        return;
      }
    }

    // Pyramid — add to position when winning and trend is strong
    const PYRAMID_THRESHOLD = 0.10; // add every 10% of unrealised profit
    const MAX_PYRAMIDS      = 3;
    const alreadyPyramided  = position.pyramided ?? 0;
    const unrealisedPct = position.side === "long"
      ? (price - position.entryPrice) / position.entryPrice
      : (position.entryPrice - price) / position.entryPrice;
    const nextThreshold = PYRAMID_THRESHOLD * (alreadyPyramided + 1);

    if (alreadyPyramided < MAX_PYRAMIDS && unrealisedPct >= nextThreshold && adxStrong && atr && !CONFIG.propMode) {
      // Pyramid add: risk half the normal riskPct on each add, capped at 50% portfolio notional
      const addRisk    = portfolioValue * CONFIG.riskPct * 0.5;
      const addQty     = Math.min(addRisk / (atr * NKB.atrStopMult), (portfolioValue * 0.5) / price);
      const addSizeUSD = addQty * price;
      const addSide    = position.side === "long" ? "buy" : "sell";
      console.log(`\n📈 PYRAMID #${alreadyPyramided + 1} — unrealised ${(unrealisedPct * 100).toFixed(1)}% ≥ ${(nextThreshold * 100).toFixed(0)}%, ADX ${adxValue.toFixed(1)} — adding $${addSizeUSD.toFixed(2)}`);

      let addOrder;
      try {
        addOrder = await executeOrder(addSide, addQty.toFixed(6));
      } catch (err) {
        console.log(`❌ PYRAMID ORDER FAILED — ${err.message}`);
        addOrder = null;
      }

      if (addOrder) {
        const totalQty = position.quantity + addQty;
        position.entryPrice = (position.entryPrice * position.quantity + price * addQty) / totalQty;
        position.quantity   = totalQty;
        position.sizeUSD    = (position.sizeUSD ?? 0) + addSizeUSD;
        position.pyramided  = alreadyPyramided + 1;
        console.log(`  Blended entry: $${position.entryPrice.toFixed(2)} | Total qty: ${position.quantity.toFixed(6)} | Pyramids: ${position.pyramided}`);
        log.trades.push({ timestamp: new Date().toISOString(), type: "pyramid", symbol: CONFIG.symbol, side: addSide, quantity: addQty, price, sizeUSD: addSizeUSD, pyramidNum: position.pyramided, orderId: addOrder.orderId, paperTrading: CONFIG.paperTrading });
        saveLog(log);
        paperFee(addSizeUSD);
        savePortfolio(portfolioValue);
        writeCsvRow({ side: addSide.toUpperCase(), quantity: addQty, price, totalUSD: addSizeUSD, orderId: addOrder.orderId, mode: CONFIG.paperTrading ? "PAPER" : "LIVE", notes: `Pyramid #${position.pyramided} add | Portfolio: $${portfolioValue.toFixed(2)}` });
      }
    }

    // ADX hold: if trend is still strong (ADX > 25), ignore the NKB flip and stay in
    if (crossExit && adxStrong) {
      console.log(`  NKB flip detected BUT ADX ${adxValue.toFixed(1)} > 25 — trend still strong, holding`);
      savePosition(position);
      console.log("═══════════════════════════════════════════════════════════\n");
      return;
    }

    if (crossExit) {
      const closeSide = position.side === "long" ? "sell" : "buy";
      console.log(`  NKB reversal signal — closing position (ADX ${adxValue != null ? adxValue.toFixed(1) : "N/A"} ≤ 25, trend weak)`);
      console.log(`\n${CONFIG.paperTrading ? "📋 PAPER" : "🔴 LIVE"} CLOSE — ${closeSide.toUpperCase()} ${position.quantity} ${CONFIG.symbol} at ~$${price.toFixed(2)}`);

      let order;
      try {
        order = await executeOrder(closeSide, position.quantity);
      } catch (err) {
        console.log(`❌ CLOSE FAILED — ${err.message}`);
        log.trades.push({ timestamp: new Date().toISOString(), type: "exit", symbol: CONFIG.symbol, side: closeSide, orderPlaced: false, error: err.message, paperTrading: CONFIG.paperTrading });
        saveLog(log);
        return;
      }

      // Recompute fresh off current position.quantity — scale-out may have shrunk it
      // earlier in this same run, which would make the pnlUSD captured above stale.
      const finalLegPnl = position.side === "long"
        ? (price - position.entryPrice) * position.quantity
        : (position.entryPrice - price) * position.quantity;
      const totalPnl = (position.realizedPnl ?? 0) + finalLegPnl;
      const totalPnlPct = (totalPnl / position.sizeUSD) * 100;
      portfolioValue = portfolioValue + finalLegPnl;
      paperFee(price * position.quantity);
      savePortfolio(portfolioValue);
      console.log(`  Portfolio updated: $${portfolioValue.toFixed(2)} (${totalPnl >= 0 ? "+" : ""}$${totalPnl.toFixed(2)} total)`);

      log.trades.push({ timestamp: new Date().toISOString(), type: "exit", symbol: CONFIG.symbol, side: closeSide, quantity: position.quantity, price, sizeUSD: position.sizeUSD, pnlUSD: totalPnl, pnlPct: totalPnlPct, reason: "NKB reversal", orderPlaced: true, orderId: order.orderId, paperTrading: CONFIG.paperTrading });
      saveLog(log);
      writeCsvRow({ side: closeSide.toUpperCase(), quantity: position.quantity, price, totalUSD: position.sizeUSD, orderId: order.orderId, mode: CONFIG.paperTrading ? "PAPER" : "LIVE", notes: `NKB reversal exit — P&L $${totalPnl.toFixed(2)} total (${totalPnlPct.toFixed(2)}%) | Portfolio: $${portfolioValue.toFixed(2)}` });
      if (IS_PROP_BROKER && !CONFIG.paperTrading) await PROP_EXEC.safeCancelStop(position.stopOrderId);
      savePosition(null);
      position = null;
      console.log(`\n✅ Position closed — now opening new position in opposite direction`);
      // Fall through to entry logic below to immediately open the flip trade
    } else {
      savePosition(position);
      console.log("  ✅ Holding — waiting for NKB reversal signal");
      console.log("═══════════════════════════════════════════════════════════\n");
      return;
    }
  }

  // ── No open position — look for a new NKB entry ───────────────────────────
  const withinLimits = checkTradeLimits(log);
  if (!withinLimits) {
    console.log("\nBot stopping — trade limits reached for today.");
    console.log("═══════════════════════════════════════════════════════════\n");
    return;
  }

  console.log("\n── NKB Signal ───────────────────────────────────────────\n");

  const canShort = CONFIG.tradeMode === "futures";

  async function openPosition(side, positionSide, signalNote, sizeMult = 1.0, decisionTree = null) {
    // Fixed % risk sizing: risk riskPct of portfolio on this trade
    // Position size = riskAmount / stopDist — so a stop hit loses exactly riskPct
    const stopDist = atrStopDist ?? (price * (CONFIG.stopLossPct / 100));
    // Prop mode risks a fixed % of the INITIAL balance (predictable daily-loss math);
    // normal mode risks % of current portfolio.
    const riskBase = CONFIG.propMode && prop
      ? prop.initialBalance * (CONFIG.propRiskPct / 100)
      : portfolioValue * CONFIG.riskPct;
    const riskAmount = riskBase * sizeMult;
    const riskBasedQty = stopDist > 0 ? riskAmount / stopDist : 0;
    // Notional cap: prop mode uses the firm's leverage cap; normal mode 1x portfolio
    const maxQty = CONFIG.propMode
      ? (portfolioValue * CONFIG.propLevCap) / price
      : portfolioValue / price;
    const quantity = parseFloat(Math.min(riskBasedQty, maxQty).toFixed(6));
    const tradeSize = quantity * price;
    const stopLossPrice = positionSide === "long" ? price - stopDist : price + stopDist;
    console.log(`✅ ${side.toUpperCase()} SIGNAL — ${signalNote}`);
    console.log(`   Risk: $${riskAmount.toFixed(2)} (${(CONFIG.riskPct * 100).toFixed(0)}% of $${portfolioValue.toFixed(2)}) | Stop dist: $${stopDist.toFixed(2)} | Size: $${tradeSize.toFixed(2)}`);
    console.log(`   Stop loss: $${stopLossPrice.toFixed(2)} (ATR×${NKB.atrStopMult})`);
    console.log(`\n${CONFIG.paperTrading ? "📋 PAPER TRADE" : "🔴 PLACING LIVE ORDER"} — ${side.toUpperCase()} ~$${tradeSize.toFixed(2)} ${CONFIG.symbol}`);
    if (CONFIG.paperTrading) console.log(`   (Set PAPER_TRADING=false in .env to place real orders)`);

    let order;
    try {
      order = await executeOrder(side, quantity, stopLossPrice, positionSide);
    } catch (err) {
      console.log(`❌ ORDER FAILED — ${err.message}`);
      log.trades.push({ timestamp: new Date().toISOString(), type: "entry", symbol: CONFIG.symbol, price, nkb, orderPlaced: false, error: err.message, paperTrading: CONFIG.paperTrading });
      saveLog(log);
      writeCsvRow({ price, orderId: "FAILED", mode: "BLOCKED", notes: `Order failed: ${err.message}` });
      return;
    }

    savePosition({ side: positionSide, entryPrice: price, quantity, sizeUSD: tradeSize, stopLossPrice, riskDist: stopDist, partialTaken: false, realizedPnl: 0, openedAt: new Date().toISOString(), orderId: order.orderId, stopOrderId: order.stopOrderId ?? null, pyramided: 0 });
    paperFee(tradeSize);
    savePortfolio(portfolioValue);
    log.trades.push({ timestamp: new Date().toISOString(), type: "entry", symbol: CONFIG.symbol, side, quantity, price, sizeUSD: tradeSize, portfolioValue, nkb, decisionTree, orderPlaced: true, orderId: order.orderId, paperTrading: CONFIG.paperTrading });
    saveLog(log);
    writeCsvRow({ side: side.toUpperCase(), quantity, price, totalUSD: tradeSize, orderId: order.orderId, mode: CONFIG.paperTrading ? "PAPER" : "LIVE", notes: `NKB ${signalNote} | Portfolio: $${portfolioValue.toFixed(2)}` });
    console.log(`✅ ${positionSide} opened — exits on next NKB reversal signal only`);
  }

  const decision = buildEntryDecisionTree({ buySignal, sellSignal, canShort, regimeAllows, regimeNote, adxValue, rsiValue, atrExpanding, maAllows });
  printDecisionTree(decision.nodes);

  if (decision.verdict === "none") {
    console.log(`  No signal — ${stateLabel.toLowerCase()}, waiting for band flip`);
    // No CSV row written — would flood the file every 5 minutes with no-signal noise
  } else if (decision.verdict === "unshortable") {
    console.log("🚫 SELL SIGNAL — spot mode can't short. Set TRADE_MODE=futures in .env to enable.");
    writeCsvRow({ price, orderId: "BLOCKED", mode: "BLOCKED", notes: "NKB Sell — shorting unavailable in spot mode" });
  } else if (decision.verdict === "blocked") {
    console.log(`🚦 ENTRY BLOCKED at "${decision.blockedAt}" — ${decision.side.toUpperCase()} signal (${decision.note})`);
    log.gateBlocks = log.gateBlocks || [];
    log.gateBlocks.push({ timestamp: new Date().toISOString(), signal: decision.side.toUpperCase(), gate: decision.blockedAt, note: decision.note });
    saveLog(log);
  } else if (decision.verdict === "enter") {
    // ── Final confirmation — every node in the tree above already passed;
    // this is the explicit checkpoint between "all conditions align" and
    // "an order actually fires," so it's never implicit in a chain of ifs.
    console.log(`\n✅ ENTRY CONFIRMED — all ${decision.nodes.length} checks passed. Opening ${decision.positionSide.toUpperCase()}.`);
    const signalNote = decision.side === "buy" ? "NKB Buy — bands flipped bullish" : "NKB Sell — bands flipped bearish";
    await openPosition(decision.side, decision.positionSide, signalNote, 1.0, decision.nodes);
  }

  console.log("═══════════════════════════════════════════════════════════\n");
}

const isMainModule =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMainModule) {
  if (process.argv.includes("--tax-summary")) {
    generateTaxSummary();
  } else {
    run().catch((err) => {
      console.error("Bot error:", err);
      process.exit(1);
    });
  }
}

// Indicator functions exported for backtests (backtest-swing.mjs) — read-only helpers.
export { calcNKB, calcATR };
