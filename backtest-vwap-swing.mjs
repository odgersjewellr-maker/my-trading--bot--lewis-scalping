// Research: intraday-swing strategy on 1H bars (EMA11 vs VWAP angle/gap, 200-EMA trajectory, 20h channel,
// entry-hour filter, fade / turn / cross exits) for SOL+ETH in one account. Verdict 2026-12-19: REJECT —
// best structure (EMA11 vs rolling 72h VWAP, angle ≥0.2 ATR/bar, 200 EMA rising, exit when EMA11 crosses
// back through VWAP; ~2-day holds) makes IS Sharpe 1.34 but OOS 0.56, and correlates 0.62 with the NKB book.
// Needs the 1H cache from backtest-swing-book.mjs (run that once first).
//   node backtest-vwap-swing.mjs
import { readFileSync, existsSync } from "fs";
const H1 = 36e5, CACHE = ".backtest-cache";
const BASE = { risk: 0.01, perPos: 1, gross: 2, haltDd: 0.35, slip: 0.0005, fee: 0.0008,
  vwap: "d", sMin: 0.1, sBars: 3, widen: 3, t200: 0, t200Bars: 24, entry: "close", hours: null, don: 20,
  exit: "fade", fade: 0.5, sExit: 0, stop: 2, trail: 0, maxHold: 120, minGap: 0 };

const ema = (x, N) => { const k = 2 / (N + 1); let e = x[0]; return x.map((v, i) => (e = i ? v * k + e * (1 - k) : v)); };
export function prep(sym) {
  const H = JSON.parse(readFileSync(`${CACHE}/${sym}-1h-ohlcv.json`));
  const t = H.map((k) => k[0]), o = H.map((k) => k[1]), h = H.map((k) => k[2]), l = H.map((k) => k[3]), c = H.map((k) => k[4]), v = H.map((k) => k[5]);
  const n = H.length, atr = new Array(n).fill(null);
  let a = 0; for (let i = 1; i < n; i++) { const tr = Math.max(h[i] - l[i], Math.abs(h[i] - c[i - 1]), Math.abs(l[i] - c[i - 1])); a = i < 15 ? (a * (i - 1) + tr) / i : (a * 13 + tr) / 14; if (i >= 14) atr[i] = a; }
  const e11 = ema(c, 11), e200 = ema(c, 200), e50 = ema(c, 50);
  const vwapD = new Array(n), vwap24 = new Array(n);
  let pv = 0, vv = 0, day = -1;
  for (let i = 0; i < n; i++) { const d = Math.floor(t[i] / 864e5); if (d !== day) { day = d; pv = 0; vv = 0; } const tp = (h[i] + l[i] + c[i]) / 3; pv += tp * v[i]; vv += v[i]; vwapD[i] = vv ? pv / vv : c[i]; }
  let rp = 0, rv = 0; for (let i = 0; i < n; i++) { const tp = (h[i] + l[i] + c[i]) / 3; rp += tp * v[i]; rv += v[i]; if (i >= 24) { const tq = (h[i - 24] + l[i - 24] + c[i - 24]) / 3; rp -= tq * v[i - 24]; rv -= v[i - 24]; } vwap24[i] = rv ? rp / rv : c[i]; }
  const rollV = (N) => { const out = new Array(n); let rp = 0, rv = 0; for (let i = 0; i < n; i++) { const tp = (h[i] + l[i] + c[i]) / 3; rp += tp * v[i]; rv += v[i]; if (i >= N) { const tq = (h[i - N] + l[i - N] + c[i - N]) / 3; rp -= tq * v[i - N]; rv -= v[i - N]; } out[i] = rv ? rp / rv : c[i]; } return out; };
  const vwap72 = rollV(72), vwap168 = rollV(168);
  // anchored weekly VWAP too
  const vwapW = new Array(n); pv = 0; vv = 0; let wk = -1;
  for (let i = 0; i < n; i++) { const w = Math.floor((t[i] / 864e5 + 3) / 7); if (w !== wk) { wk = w; pv = 0; vv = 0; } const tp = (h[i] + l[i] + c[i]) / 3; pv += tp * v[i]; vv += v[i]; vwapW[i] = vv ? pv / vv : c[i]; }
  const fund = existsSync(`${CACHE}/${sym}-funding.json`) ? new Map(Object.values(JSON.parse(readFileSync(`${CACHE}/${sym}-funding.json`))).flat()) : new Map();
  return { sym, t, o, h, l, c, v, atr, e11, e200, e50, vw: { d: vwapD, r: vwap24, r72: vwap72, r168: vwap168, w: vwapW }, fund, idx: new Map(t.map((x, i) => [x, i])), lastT: t[n - 1] };
}

// signal side at closed bar i (or 0)
function signal(D, i, o) {
  if (i < 300 || D.atr[i] == null) return 0;
  const A = D.atr[i], VW = D.vw[o.vwap];
  const gap = (D.e11[i] - VW[i]) / A, side = gap > 0 ? 1 : -1;
  if (Math.abs(gap) < o.minGap) return 0;
  const slope = (D.e11[i] - D.e11[i - o.sBars]) / (o.sBars * A) * side;
  if (slope < o.sMin) return 0;
  if (o.widen) { const g0 = (D.e11[i - o.widen] - VW[i - o.widen]) / D.atr[i - o.widen]; if (gap * side <= g0 * side) return 0; }
  if (o.t200 != null && o.t200 !== false) { const s2 = (D.e200[i] - D.e200[i - o.t200Bars]) / A * side; if (s2 < o.t200) return 0; if (o.above200 && (D.c[i] - D.e200[i]) * side <= 0) return 0; }
  if (o.hours) { const hr = new Date(D.t[i] + H1).getUTCHours(); if (!o.hours.includes(hr)) return 0; } // hour at which the bar closed
  if (o.bocl) { let m = side === 1 ? -Infinity : Infinity; for (let k = i - o.don; k < i; k++) m = side === 1 ? Math.max(m, D.h[k]) : Math.min(m, D.l[k]); if ((D.c[i] - m) * side <= 0) return 0; }
  return side;
}

export function run(U, oo) {
  const o = { ...BASE, ...oo };
  const start = Date.parse(o.start), end = Math.min(Date.parse(o.end ?? "2100-01-01"), Math.min(...U.map((D) => D.lastT)));
  let cash = 1000, peak = 1000, maxDD = 0, halted = null;
  const pos = new Map(), pend = new Map(), lastExit = new Map(), trades = [], daily = [];
  const last = (D, t) => { const i = D.idx.get(t); return i == null ? null : D.c[i]; };
  let t;
  const m2m = () => { let u = 0; for (const [D, p] of pos) u += ((last(D, t) ?? p.last) - p.entry) * p.qty * p.side; return cash + u; };
  const gross = () => { let g = 0; for (const [, p] of pos) g += p.last * p.qty; return g; };
  const exit = (D, i, fill, why) => { const p = pos.get(D); const pnl = (fill - p.entry) * p.qty * p.side - fill * p.qty * o.fee; cash += pnl; p.net += pnl;
    trades.push({ sym: D.sym, side: p.side, R: p.net / p.risk, t: p.t, bars: p.bars, why, hr: p.hr, mfe: p.mfe }); pos.delete(D); lastExit.set(D, i); };
  const open = (D, i, side, price) => {
    const eq = m2m(); if (halted || 1 - eq / peak >= o.haltDd) { if (!halted) halted = new Date(t).toISOString().slice(0, 10); return; }
    const room = eq * o.gross - gross(); if (room <= eq * 0.02) return;
    const sd = o.stop * D.atr[i], qty = Math.min(eq * o.risk / sd, eq * o.perPos / price, room / price);
    cash -= qty * price * o.fee;
    pos.set(D, { side, entry: price, qty, sd, stop: price - side * sd, best: price, risk: qty * sd, net: -qty * price * o.fee, last: price, t, bars: 0, peakGap: 0, hr: new Date(D.t[i] + H1).getUTCHours(), mfe: 0 });
  };
  for (t = start; t <= end; t += H1) {
    for (const D of U) {
      const i = D.idx.get(t); if (i == null) continue;
      const p = pos.get(D);
      if (p) { // funding at the hour, then resting stop inside this bar
        const fr = D.fund.get(t); if (fr != null) { const pay = p.side * fr * p.qty * D.o[i]; cash -= pay; p.net -= pay; }
        p.last = D.c[i]; p.mfe = Math.max(p.mfe, ((p.side === 1 ? D.h[i] : D.l[i]) - p.entry) * p.side / p.sd);
        if (p.side === 1 ? D.l[i] <= p.stop : D.h[i] >= p.stop) { exit(D, i, p.side === 1 ? Math.min(p.stop, D.o[i]) * (1 - o.slip) : Math.max(p.stop, D.o[i]) * (1 + o.slip), "stop"); continue; }
      } else if (pend.has(D)) { // breakout stop-entry resting through this bar
        const q = pend.get(D); pend.delete(D);
        if (q.side === 1 ? D.h[i] >= q.lvl : D.l[i] <= q.lvl) { open(D, i - 1, q.side, (q.side === 1 ? Math.max(q.lvl, D.o[i]) : Math.min(q.lvl, D.o[i])) * (1 + q.side * o.slip)); const np = pos.get(D); if (np) { np.last = D.c[i]; if (np.side === 1 ? D.l[i] <= np.stop : D.h[i] >= np.stop) exit(D, i, np.stop * (1 - np.side * o.slip), "stop"); } }
      }
    }
    // bar closed: manage / enter
    for (const D of U) {
      const i = D.idx.get(t); if (i == null || D.atr[i] == null || i < 300) continue;
      const p = pos.get(D), VW = D.vw[o.vwap], A = D.atr[i];
      if (p) {
        p.bars++; const s = p.side, gap = (D.e11[i] - VW[i]) / A * s;
        p.peakGap = Math.max(p.peakGap, gap);
        if ((D.c[i] - p.best) * s > 0) p.best = D.c[i];
        if (o.trail) { const ns = p.best - s * o.trail * A; p.stop = s === 1 ? Math.max(p.stop, ns) : Math.min(p.stop, ns); }
        let why = null;
        if (o.exit === "fade" && p.peakGap > 0 && gap < p.peakGap * (1 - o.fade)) why = "fade";
        if (o.exit === "slope" && (D.e11[i] - D.e11[i - o.sBars]) / (o.sBars * A) * s < o.sExit) why = "turn";
        if (o.exit === "cross" && gap < 0) why = "cross";
        if (o.exit === "fadeturn" && p.peakGap > 0 && gap < p.peakGap * (1 - o.fade) && (D.e11[i] - D.e11[i - 1]) * s < 0) why = "fade+turn";
        if (p.bars >= o.maxHold) why = "time";
        if (why) exit(D, i, D.c[i] * (1 - s * o.slip), why);
        continue;
      }
      if (lastExit.get(D) === i) continue;
      const sd = signal(D, i, o); if (!sd) continue;
      if (o.entry === "close") open(D, i, sd, D.c[i]);
      else { let m = sd === 1 ? -Infinity : Infinity; for (let k = i - o.don + 1; k <= i; k++) m = sd === 1 ? Math.max(m, D.h[k]) : Math.min(m, D.l[k]); pend.set(D, { side: sd, lvl: m }); }
    }
    const eq = m2m(); peak = Math.max(peak, eq); maxDD = Math.max(maxDD, 1 - eq / peak);
    if ((t + H1) % 864e5 === 0) daily.push(eq);
  }
  const fin = m2m(), yrs = (end - start) / (365.25 * 864e5);
  const rets = daily.slice(1).map((v, k) => v / daily[k] - 1), mu = rets.reduce((a, b) => a + b, 0) / rets.length;
  const sdv = Math.sqrt(rets.reduce((a, b) => a + (b - mu) ** 2, 0) / rets.length);
  const w = trades.filter((x) => x.R > 0), l = trades.filter((x) => x.R <= 0);
  return { fin, cagr: (Math.pow(fin / 1000, 1 / yrs) - 1) * 100, maxDD: maxDD * 100, sharpe: (mu / sdv) * Math.sqrt(365), trades: trades.length, win: (100 * w.length) / Math.max(1, trades.length),
    avgR: trades.reduce((a, x) => a + x.R, 0) / Math.max(1, trades.length), pf: w.reduce((a, x) => a + x.R, 0) / Math.max(1e-9, -l.reduce((a, x) => a + x.R, 0)),
    hold: trades.reduce((a, x) => a + x.bars, 0) / Math.max(1, trades.length), rets, halted, trd: trades };
}
export const f = (r) => `${r.cagr.toFixed(0).padStart(4)}%/${r.maxDD.toFixed(0).padStart(2)}% Sh${r.sharpe.toFixed(2).padStart(5)} PF${r.pf.toFixed(2)} ${String(r.trades).padStart(4)}tr avg${r.avgR.toFixed(2).padStart(5)}R hold${r.hold.toFixed(0).padStart(3)}h${r.halted ? " HALT" : ""}`;
export const U = ["SOLUSDT", "ETHUSDT"].map(prep);
export function report(label, oo) {
  const is = run(U, { ...oo, start: "2021-01-01", end: "2024-12-31T23:00:00Z" }), oos = run(U, { ...oo, start: "2025-01-01" });
  let ys = ""; for (let y = 2021; y <= 2026; y++) ys += ` ${String(y).slice(2)}:${run(U, { ...oo, start: `${y}-01-01`, end: `${y}-12-31T23:00:00Z` }).cagr.toFixed(0).padStart(4)}`;
  console.log(`${label.padEnd(34)} IS ${f(is)} | OOS ${f(oos)} |${ys}`);
  return { is, oos };
}
console.log("Strict version (daily VWAP, angle ≥0.1, gap widening, fade exit), 1% risk:"); report("strict", {});
console.log("Best structure from a 4,320-config grid chosen on 2021-24 (halt off):");
report("r72 VWAP, angle≥0.2, 200 rising, cross exit", { vwap: "r72", sMin: 0.2, sBars: 3, widen: 0, t200: 0, entry: "close", exit: "cross", stop: 3, haltDd: 0.99 });
