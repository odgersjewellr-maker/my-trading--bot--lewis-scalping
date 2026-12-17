/**
 * Swing-mode backtest — mirrors runSwing() in bot.js (STRATEGY_MODE=swing).
 *
 *   node backtest-swing.mjs [SYMBOL]          e.g. node backtest-swing.mjs SOLUSDT
 *   node backtest-swing.mjs SOLUSDT --grid    re-run the parameter search
 *
 * NKB on CLOSED 4H candles; initial stop SWING_STOP_ATR x ATR(14,4H); chandelier
 * trail SWING_TRAIL_ATR x ATR from the best 4H close, ratcheted on 4H closes;
 * only trades on the EMA(200,4H) side; re-enters while the NKB state holds (but
 * not before the candle after an exit closes). Stops are checked on every 15m
 * close (the bot runs every ~15 min) and filled AT that close, not at the stop
 * level. 0.08% cost per side. Risk SWING_RISK_PCT of equity per trade, notional
 * capped at 1x equity.
 *
 * Data: Binance spot klines from data-api.binance.vision, cached in
 * .backtest-cache/. Settings were chosen on 2021-2024 (in-sample) and checked
 * on 2025+ (out-of-sample) — keep that split when re-tuning.
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "fs";
process.env.NKB_KERNEL = "gaussian"; process.env.NKB_BAND_MULT = "3.0"; process.env.NKB_BANDWIDTH = "6.0";
process.env.STRATEGY_MODE = "scalp"; process.env.PAPER_TRADING = "true"; // keep bot.js load-time guards neutral
const { calcNKB, calcATR } = await import("./bot.js");

const SYM = process.argv.slice(2).find(a => !a.startsWith("--")) || "SOLUSDT";
const GRID = process.argv.includes("--grid");
const H4 = 4 * 3600e3, CACHE = ".backtest-cache";
const CHOSEN = { stop: 3, trail: 3, ma: "ema200", partialR: 0, reenter: true, exitOnFlip: false, risk: 0.01 };

async function klines(sym, iv, from) {
  if (!existsSync(CACHE)) mkdirSync(CACHE);
  const file = `${CACHE}/${sym}-${iv}.json`;
  const step = { "15m": 9e5, "4h": H4 }[iv];
  let out = existsSync(file) ? JSON.parse(readFileSync(file)) : [];
  let t = out.length ? out.at(-1)[0] + step : Date.parse(from);
  const end = Date.now();
  while (t < end) {
    const r = await fetch(`https://data-api.binance.vision/api/v3/klines?symbol=${sym}&interval=${iv}&limit=1000&startTime=${t}`);
    if (!r.ok) throw new Error(`Binance klines ${r.status}`);
    const k = await r.json(); if (!k.length) break;
    for (const x of k) if (x[0] + step <= end) out.push([x[0], +x[1], +x[2], +x[3], +x[4], +x[5]]);
    t = k.at(-1)[0] + step;
  }
  writeFileSync(file, JSON.stringify(out));
  return out.map(k => ({ time: k[0], open: k[1], high: k[2], low: k[3], close: k[4], volume: k[5] }));
}

async function prep(sym) {
  const B = await klines(sym, "4h", "2020-09-01"), C = await klines(sym, "15m", "2020-09-01");
  const ind = B.map((b, j) => { if (j < 300) return null; const win = B.slice(Math.max(0, j - 499), j + 1); return { state: calcNKB(win).state, atr: calcATR(win, 14) }; });
  const closes = B.map(b => b.close);
  const sma = p => closes.map((_, j) => j < p - 1 ? null : closes.slice(j - p + 1, j + 1).reduce((a, c) => a + c, 0) / p);
  const ema = p => { const k = 2 / (p + 1); let e = closes[0]; return closes.map((c, j) => (e = j ? c * k + e * (1 - k) : c, j < p ? null : e)); };
  return { B, C, ind, MA: { sma50: sma(50), ema200: ema(200) }, jIdx: new Map(B.map((b, j) => [b.time, j])) };
}

function swing(D, o = {}) {
  const { B, C, ind, MA, jIdx } = D;
  const start = Date.parse(o.start ?? "2021-01-01"), end = Date.parse(o.end ?? "2100-01-01");
  const FEE = o.fee ?? 0.0008, RISK = o.risk ?? 0.01, LEVCAP = o.levCap ?? 1;
  let eq = 1000, pos = null, peak = 1000, maxDD = 0, lastExitJ = -99, fees = 0;
  const trades = [], curve = [];
  const fee = n => { eq -= n * FEE; fees += n * FEE; };
  const close = (px, t, why, frac = 1) => {
    const q = pos.qty * frac, pnl = (pos.side === 1 ? px - pos.entry : pos.entry - px) * q;
    eq += pnl; fee(px * q); pos.realized += pnl - px * q * FEE; pos.qty -= q;
    if (frac === 1 || pos.qty <= 1e-12) { trades.push({ side: pos.side, t: pos.t, exitT: t, R: pos.realized / pos.risk, net: pos.realized, why, best: pos.best, entry: pos.entry, sd: pos.sd }); pos = null; }
  };
  let prevState = null;
  for (let i = 0; i < C.length; i++) {
    const c = C[i]; if (c.time < start - 30 * 864e5) continue; if (c.time > end) break;
    const live = c.time >= start, px = c.close;
    // 1) every 15m run: stop check, then partial take-profit
    if (pos && live) {
      pos.best = pos.side === 1 ? Math.max(pos.best, px) : Math.min(pos.best, px);
      if (pos.side === 1 ? px <= pos.stop : px >= pos.stop) { close(px, c.time, "stop"); lastExitJ = jIdx.get(Math.floor(c.time / H4) * H4); }
      else if (o.partialR && !pos.partial && (pos.side === 1 ? px >= pos.entry + o.partialR * pos.sd : px <= pos.entry - o.partialR * pos.sd)) {
        close(px, c.time, "partial", o.partialFrac ?? 0.5); if (pos) { pos.partial = true; pos.stop = pos.side === 1 ? Math.max(pos.stop, pos.entry) : Math.min(pos.stop, pos.entry); }
      }
    }
    // 2) on the 15m bar that completes a 4H candle: evaluate the closed 4H candle
    if ((c.time + 9e5) % H4 !== 0) continue;
    const j = jIdx.get(c.time + 9e5 - H4); if (j == null || !ind[j]) continue;
    const { state, atr } = ind[j], flipped = prevState != null && state !== 0 && state !== prevState;
    prevState = state;
    if (!live) continue;
    if (pos) { // chandelier trail on 4H closes
      const best = pos.side === 1 ? Math.max(pos.hiClose, B[j].close) : Math.min(pos.hiClose, B[j].close); pos.hiClose = best;
      const ns = pos.side === 1 ? best - (o.trail ?? 3) * atr : best + (o.trail ?? 3) * atr;
      pos.stop = pos.side === 1 ? Math.max(pos.stop, ns) : Math.min(pos.stop, ns);
      if (o.exitOnFlip !== false && flipped && state !== pos.side) close(px, c.time, "flip");
    }
    const filt = side => { if (!o.ma) return true; const m = MA[o.ma][j]; return m != null && (side === 1 ? px > m : px < m); };
    const want = (flipped || (o.reenter && j - lastExitJ >= 1)) ? state : 0;
    if (!pos && want !== 0 && filt(want)) {
      const sd = (o.stop ?? 2.5) * atr, q = Math.min(eq * RISK / sd, eq * LEVCAP / px);
      pos = { side: want, entry: px, qty: q, sd, stop: want === 1 ? px - sd : px + sd, risk: q * sd, t: c.time, best: px, hiClose: px, realized: 0, partial: false };
      fee(q * px); pos.realized -= q * px * FEE;
    }
    const m2m = eq + (pos ? (pos.side === 1 ? px - pos.entry : pos.entry - px) * pos.qty : 0);
    peak = Math.max(peak, m2m); maxDD = Math.max(maxDD, 1 - m2m / peak); curve.push([c.time, m2m]);
  }
  const yrs = (Math.min(end, C.at(-1).time) - start) / (365.25 * 864e5);
  const fin = curve.at(-1)?.[1] ?? 1000, cagr = (Math.pow(fin / 1000, 1 / yrs) - 1) * 100;
  const w = trades.filter(t => t.net > 0), l = trades.filter(t => t.net <= 0);
  const pf = w.reduce((a, t) => a + t.net, 0) / Math.max(1e-9, -l.reduce((a, t) => a + t.net, 0));
  return { ret: (fin / 1000 - 1) * 100, cagr, maxDD: maxDD * 100, mar: cagr / Math.max(1, maxDD * 100), trades: trades.length, win: 100 * w.length / Math.max(1, trades.length), pf,
    avgR: trades.reduce((a, t) => a + t.R, 0) / Math.max(1, trades.length), holdD: trades.reduce((a, t) => a + (t.exitT - t.t) / 864e5, 0) / Math.max(1, trades.length), fees, trades_: trades, curve };
}
const fmt = r => `ret ${r.ret.toFixed(0).padStart(5)}%  CAGR ${r.cagr.toFixed(0).padStart(4)}%  maxDD ${r.maxDD.toFixed(0).padStart(3)}%  ${String(r.trades).padStart(3)}tr  win ${r.win.toFixed(0).padStart(2)}%  PF ${r.pf.toFixed(2)}  avgR ${r.avgR.toFixed(2).padStart(5)}  hold ${r.holdD.toFixed(1).padStart(4)}d`;

const D = await prep(SYM);
const IS = { start: "2021-01-01", end: "2024-12-31" }, OOS = { start: "2025-01-01" };
let best = CHOSEN;
if (GRID) {
  const lab = o => `stop${o.stop} trail${o.trail} ${o.ma ?? "noMA"} ${o.partialR ? "partial2R" : "noPartial"} ${o.reenter ? "reenter" : "flipOnly"} ${o.exitOnFlip ? "flipExit" : "trailOnly"}`;
  const grid = [];
  for (const stop of [2, 3]) for (const trail of [3, 4, 5]) for (const ma of [null, "sma50", "ema200"]) for (const partialR of [0, 2]) for (const reenter of [false, true]) for (const exitOnFlip of [true, false])
    grid.push({ stop, trail, ma, partialR, reenter, exitOnFlip, risk: 0.01 });
  const res = grid.map(o => ({ o, r: swing(D, { ...o, ...IS }) })).sort((a, b) => b.r.mar - a.r.mar);
  console.log(`IN-SAMPLE 2021-24 grid for ${SYM}, top 10 by MAR (CAGR / max DD):`);
  for (const { o, r } of res.slice(0, 10)) console.log("  " + lab(o).padEnd(52), fmt(r));
  best = res[0].o;
  console.log("  best:", lab(best), "(the bot's defaults were chosen on SOL+BTC jointly: worse-of-two MAR)");
}
console.log(`\n${SYM} swing backtest — settings ${JSON.stringify(best)}`);
console.log("  in-sample     2021-24:", fmt(swing(D, { ...best, ...IS })));
console.log("  out-of-sample 2025+  :", fmt(swing(D, { ...best, ...OOS })));
for (let y = 2021; y <= new Date().getUTCFullYear(); y++) console.log(`  ${y}${y >= 2025 ? "*" : " "}             :`, fmt(swing(D, { ...best, start: `${y}-01-01`, end: `${y}-12-31T23:59:59Z` })));
console.log("  (* = out-of-sample)");
