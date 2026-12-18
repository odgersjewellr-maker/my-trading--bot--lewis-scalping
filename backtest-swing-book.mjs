/**
 * Swing-book backtest — mirrors runSwingBook() in bot.js (STRATEGY_MODE=swing-book).
 *
 *   node backtest-swing-book.mjs                       SOL+ETH, 2% risk (the book's settings)
 *   node backtest-swing-book.mjs --risk 1              another risk % per trade
 *   node backtest-swing-book.mjs --symbols SOLUSDT,ETHUSDT,BTCUSDT
 *   node backtest-swing-book.mjs --table               risk 1-5% table with 2-year bootstrap odds
 *   node backtest-swing-book.mjs --from 2026-07-02 --to 2026-12-17   one window
 *   node backtest-swing-book.mjs --risk 1.5 --pyramid 2,1.5,1   add to winners (the pyramid book)
 *   node backtest-swing-book.mjs --risk 1.6 --mom 6,1,1.25,0.8  momentum sizing (SWING_MOM_BARS/ATR/HI/LO):
 *        risk × 1.25 when the last 6 closed candles moved ≥ 1 ATR in the trade's direction, else × 0.8
 *
 * One shared account. NKB on CLOSED 4H candles; EMA(200, 4H) side only; enter on
 * a state flip or re-enter while the state holds (not on the exit candle); initial
 * stop 3×ATR(14, 4H); chandelier trail 5×ATR from the best 4H close, moved on 4H
 * closes. Stops are RESTING orders: any 1H wick that touches one fills it at the
 * stop, or at the open if price gapped through, minus 0.05% slippage. Position
 * notional ≤ 1× equity, book ≤ 2×; no new entries 35% below peak equity (in the
 * bot that halt holds until a person resets it, so here it ends the run). Risk is a
 * % of mark-to-market equity. 0.08% cost per side (BitGet taker 0.06% + slippage).
 * Perpetual funding is charged/credited every 8h from Binance USDT-M funding history
 * (data.binance.vision); --no-funding turns it off.
 *
 * Settings chosen on 2021–2024 (in-sample), checked on 2025+ (out-of-sample).
 * Data: Binance spot klines (data-api.binance.vision), cached in .backtest-cache/.
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "fs";
import { inflateRawSync } from "zlib";
process.env.NKB_KERNEL = "gaussian"; process.env.NKB_BAND_MULT = "3.0"; process.env.NKB_BANDWIDTH = "6.0";
process.env.STRATEGY_MODE = "scalp"; process.env.PAPER_TRADING = "true"; // keep bot.js load-time guards neutral
const { calcNKB, calcATR } = await import("./bot.js");

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const SYMS = arg("--symbols", "SOLUSDT,ETHUSDT").split(",");
const RISK = parseFloat(arg("--risk", "2")) / 100;
const FUNDING = !process.argv.includes("--no-funding");
// --pyramid R,riskPct,max   e.g. --pyramid 2,1.5,1 : add riskPct% (to the current stop) once up R×initial stop
const TRAIL = arg("--trail", "chandelier"); // see trailStop()
const MOM = arg("--mom") ? (([b, a, h, l]) => ({ bars: +b, atr: +a, hi: +h, lo: +l }))(arg("--mom").split(",")) : null;
const PYR = arg("--pyramid") ? (([r, k, m]) => ({ r: +r, risk: +k / 100, max: +(m ?? 1) }))(arg("--pyramid").split(",")) : null;
const H1 = 36e5, H4 = 144e5, CACHE = ".backtest-cache";
const P = { stop: 3, trail: 5, ema: 200, perPos: 1, gross: 2, haltDd: 0.35, slip: 0.0005, fee: 0.0008 };

async function klines(sym, iv) {
  if (!existsSync(CACHE)) mkdirSync(CACHE);
  const file = `${CACHE}/${sym}-${iv}-ohlcv.json`, step = { "1h": H1, "4h": H4 }[iv];
  const out = existsSync(file) ? JSON.parse(readFileSync(file)) : [];
  let t = out.length ? out.at(-1)[0] + step : Date.parse("2020-06-01");
  while (t < Date.now()) {
    const r = await fetch(`https://data-api.binance.vision/api/v3/klines?symbol=${sym}&interval=${iv}&limit=1000&startTime=${t}`);
    if (!r.ok) throw new Error(`Binance klines ${r.status}`);
    const k = await r.json(); if (!k.length) break;
    for (const x of k) if (x[0] + step <= Date.now()) out.push([x[0], +x[1], +x[2], +x[3], +x[4], +x[5]]);
    t = k.at(-1)[0] + step;
  }
  writeFileSync(file, JSON.stringify(out));
  return out; // [time, open, high, low, close, volume]
}

// Binance USDT-M funding history: monthly zip archives (one CSV each), cached.
async function funding(sym) {
  const file = `${CACHE}/${sym}-funding.json`;
  const out = existsSync(file) ? JSON.parse(readFileSync(file)) : {};
  const now = new Date();
  for (let y = 2020; y <= now.getUTCFullYear(); y++) for (let m = 1; m <= 12; m++) {
    const key = `${y}-${String(m).padStart(2, "0")}`;
    if (out[key] || new Date(Date.UTC(y, m, 1)) > now) continue; // month not finished yet
    const r = await fetch(`https://data.binance.vision/data/futures/um/monthly/fundingRate/${sym}/${sym}-fundingRate-${key}.zip`);
    if (!r.ok) continue; // before listing, or not yet published
    const z = Buffer.from(await r.arrayBuffer());
    const nameLen = z.readUInt16LE(26), extraLen = z.readUInt16LE(28), size = z.readUInt32LE(18), method = z.readUInt16LE(8);
    const body = z.subarray(30 + nameLen + extraLen, 30 + nameLen + extraLen + size);
    const csv = (method === 8 ? inflateRawSync(body) : body).toString();
    out[key] = csv.trim().split("\n").slice(1).map((l) => l.split(",")).filter((c) => c.length >= 3 && !isNaN(+c[0])).map((c) => [Math.round(+c[0] / H1) * H1, +c[2]]);
  }
  writeFileSync(file, JSON.stringify(out));
  return new Map(Object.values(out).flat());
}

async function prep(sym) {
  const raw = await klines(sym, "4h"), H = await klines(sym, "1h");
  const B = raw.map((k) => ({ time: k[0], open: k[1], high: k[2], low: k[3], close: k[4], volume: k[5] })); // NKB is volume-weighted
  const ind = B.map((b, j) => { if (j < 300) return null; const w = B.slice(Math.max(0, j - 499), j + 1); return { state: calcNKB(w).state, atr: calcATR(w, 14) }; });
  const k = 2 / (P.ema + 1); let e = B[0].close;
  const ema = B.map((b, j) => (e = j ? b.close * k + e * (1 - k) : b.close, j < P.ema ? null : e));
  const emaN = {}; // EMA(N) of 4H closes, for MA-anchored trails
  for (const N of [10, 20, 50]) { const kk = 2 / (N + 1); let v = B[0].close; emaN[N] = B.map((b, j) => (v = j ? b.close * kk + v * (1 - kk) : b.close, j < N ? null : v)); }
  const atrAvg = ind.map((x, j) => { if (j < 400 || !x) return null; let s = 0, n = 0; for (let i = j - 99; i <= j; i++) if (ind[i]) { s += ind[i].atr; n++; } return s / n; });
  const F = FUNDING ? await funding(sym) : new Map();
  return { sym, F, B, ind, ema, emaN, atrAvg, H, j4: new Map(B.map((b, j) => [b.time, j])), h1: new Map(H.map((x, i) => [x[0], i])), lastT: H.at(-1)[0] };
}

// Trailing-stop level for a position on 4H candle j. Modes:
//   chandelier (default)   best close ∓ P.trail × ATR
//   ma:N:k                 EMA(N) ∓ k × ATR
//   tight:N:k / loose:N:k  tighter / looser of the chandelier and the MA trail
//   vol:a                  chandelier with its ATR multiple × (ATR / 100-bar avg ATR)^a, clamped 0.6–1.6
function trailStop(mode = "chandelier", D, j, p, atr) {
  const s = p.side, ch = p.best - s * P.trail * atr;
  const [kind, a1, a2] = mode.split(":");
  if (kind === "chandelier") return ch;
  if (kind === "vol") { const r = D.atrAvg[j] ? atr / D.atrAvg[j] : 1; const m = Math.min(1.6, Math.max(0.6, Math.pow(r, +a1))); return p.best - s * P.trail * m * atr; }
  const m = D.emaN[+a1][j]; if (m == null) return ch;
  const ma = m - s * +a2 * atr;
  if (kind === "ma") return ma;
  if (kind === "tight") return s === 1 ? Math.max(ch, ma) : Math.min(ch, ma);
  if (kind === "loose") return s === 1 ? Math.min(ch, ma) : Math.max(ch, ma);
  throw new Error(`unknown trail mode ${mode}`);
}

function run(U, o) {
  const start = Date.parse(o.start), end = Math.min(Date.parse(o.end ?? "2100-01-01"), Math.min(...U.map((D) => D.lastT)));
  let cash = 1000, peak = 1000, maxDD = 0, t = 0, halted = null, fundingPaid = 0;
  const pos = new Map(), lastExit = new Map(), prev = new Map(), trades = [], daily = [];
  const px = (D) => { const i = D.h1.get(t); return i == null ? null : D.H[i][4]; };
  const m2m = () => { let u = 0; for (const [D, p] of pos) u += ((px(D) ?? p.last) - p.entry) * p.qty * p.side; return cash + u; };
  const exit = (D, fill) => { const p = pos.get(D); const pnl = (fill - p.entry) * p.qty * p.side - fill * p.qty * P.fee; cash += pnl; p.net += pnl; trades.push({ sym: D.sym, R: p.net / p.risk, net: p.net, t: p.t, exitT: t }); pos.delete(D); lastExit.set(D, Math.floor(t / H4) * H4); };
  for (t = start; t <= end; t += H1) {
    for (const [D, p] of pos) { // perpetual funding settles on the hour: longs pay a positive rate
      const fr = D.F.get(t); if (fr == null) continue;
      const i = D.h1.get(t); const mark = i == null ? p.last : D.H[i][1];
      const pay = p.side * fr * p.qty * mark; cash -= pay; p.net -= pay; fundingPaid += pay;
    }
    for (const [D, p] of [...pos]) { // resting stops on the 1H bar starting at t
      const i = D.h1.get(t); if (i == null) continue;
      const [, op, hi, lo, cl] = D.H[i]; p.last = cl;
      if (p.side === 1 && lo <= p.stop) exit(D, Math.min(p.stop, op) * (1 - P.slip));
      else if (p.side === -1 && hi >= p.stop) exit(D, Math.max(p.stop, op) * (1 + P.slip));
    }
    if ((t + H1) % H4 === 0) { // a 4H candle just closed
      const t4 = t + H1 - H4, eqNow = m2m(), cands = [];
      for (const D of U) {
        const j = D.j4.get(t4); if (j == null || !D.ind[j]) continue;
        const { state, atr } = D.ind[j], close = D.B[j].close, ps = prev.get(D);
        const flipped = ps != null && state !== 0 && state !== ps; prev.set(D, state);
        const p = pos.get(D);
        if (p) {
          p.best = p.side === 1 ? Math.max(p.best, close) : Math.min(p.best, close); const ns = trailStop(o.trailMode, D, j, p, atr); p.stop = p.side === 1 ? Math.max(p.stop, ns) : Math.min(p.stop, ns);
          const pyr = o.pyramid;
          if (pyr && p.adds < pyr.max && (close - p.first) * p.side >= pyr.r * (p.adds + 1) * p.sd0 && (close - p.stop) * p.side > 0 && 1 - eqNow / peak < P.haltDd) {
            let gross = 0; for (const [, q] of pos) gross += q.last * q.qty;
            const aq = Math.min(eqNow * pyr.risk / Math.abs(close - p.stop), eqNow * P.perPos / close - p.qty, (eqNow * P.gross - gross) / close);
            if (aq > 0) { const f = aq * close * P.fee; cash -= f; p.net -= f; p.entry = (p.entry * p.qty + close * aq) / (p.qty + aq); p.qty += aq; p.adds++; }
          }
          continue;
        }
        const want = (flipped || t4 > (lastExit.get(D) ?? -1)) ? state : 0;
        if (!want || D.ema[j] == null || (want === 1 ? close <= D.ema[j] : close >= D.ema[j])) continue;
        cands.push({ D, want, atr, close, mom: MOM ? (close - D.B[j - MOM.bars].close) * want / atr : 0 });
      }
      if (cands.length && 1 - eqNow / peak >= P.haltDd && !halted) halted = new Date(t).toISOString().slice(0, 10);
      for (const c of cands) {
        if (halted) break;
        let gross = 0; for (const [, p] of pos) gross += p.last * p.qty;
        const room = eqNow * P.gross - gross; if (room <= eqNow * 0.02) break;
        const rk = MOM ? o.risk * (c.mom >= MOM.atr ? MOM.hi : MOM.lo) : o.risk;
        const sd = P.stop * c.atr, qty = Math.min(eqNow * rk / sd, eqNow * P.perPos / c.close, room / c.close);
        cash -= qty * c.close * P.fee;
        pos.set(c.D, { side: c.want, entry: c.close, first: c.close, sd0: sd, adds: 0, qty, stop: c.want === 1 ? c.close - sd : c.close + sd, best: c.close, risk: qty * sd, net: -qty * c.close * P.fee, last: c.close, t });
      }
    }
    const eq = m2m(); peak = Math.max(peak, eq); maxDD = Math.max(maxDD, 1 - eq / peak);
    if ((t + H1) % 864e5 === 0) daily.push(eq);
  }
  const fin = m2m(), yrs = (end - start) / (365.25 * 864e5);
  const rets = daily.slice(1).map((v, i) => v / daily[i] - 1), mu = rets.reduce((a, b) => a + b, 0) / rets.length;
  const sdv = Math.sqrt(rets.reduce((a, b) => a + (b - mu) ** 2, 0) / rets.length);
  const w = trades.filter((x) => x.net > 0), l = trades.filter((x) => x.net <= 0);
  return { fin, cagr: (Math.pow(fin / 1000, 1 / yrs) - 1) * 100, maxDD: maxDD * 100, sharpe: (mu / sdv) * Math.sqrt(365), trades: trades.length, win: (100 * w.length) / Math.max(1, trades.length),
    pf: w.reduce((a, x) => a + x.net, 0) / Math.max(1e-9, -l.reduce((a, x) => a + x.net, 0)), rets, halted, fundingPaid };
}
const fmt = (r) => `$1000→$${r.fin.toFixed(0).padStart(6)}  CAGR ${r.cagr.toFixed(0).padStart(4)}%  maxDD ${r.maxDD.toFixed(0).padStart(2)}%  Sharpe ${r.sharpe.toFixed(2)}  PF ${r.pf.toFixed(2)}  ${r.trades}tr win ${r.win.toFixed(0)}%  funding ${r.fundingPaid >= 0 ? "-" : "+"}$${Math.abs(r.fundingPaid).toFixed(0)}${r.halted ? `  ** HALTED ${r.halted} (35% below peak) **` : ""}`;

// 2-year block bootstrap (30-day blocks) of the full-period daily returns
function bootstrap(rets, n = 5000) {
  let seed = 12345; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const ends = [], dds = [];
  for (let k = 0; k < n; k++) { let eq = 1000, pk = 1000, dd = 0; for (let d = 0; d < 730; d += 30) { const s = Math.floor(rnd() * (rets.length - 30)); for (let i = 0; i < 30; i++) { eq *= 1 + rets[s + i]; pk = Math.max(pk, eq); dd = Math.max(dd, 1 - eq / pk); } } ends.push(eq); dds.push(dd); }
  ends.sort((a, b) => a - b);
  return `2y: median $${ends[n >> 1].toFixed(0)}, p10 $${ends[Math.floor(n * 0.1)].toFixed(0)}, P(DD>30%) ${((100 * dds.filter((x) => x > 0.3).length) / n).toFixed(0)}%, P(DD>50%) ${((100 * dds.filter((x) => x > 0.5).length) / n).toFixed(0)}%`;
}

const U = []; for (const s of SYMS) U.push(await prep(s));
if (process.argv.includes("--trail-grid")) { // hybrid volatility / moving-average trails, chosen on 2021-24
  const modes = ["chandelier"];
  for (const N of [10, 20, 50]) for (const k of [0.5, 1, 2, 3]) modes.push(`ma:${N}:${k}`, `tight:${N}:${k}`, `loose:${N}:${k}`);
  for (const a of [0.5, 1, -0.5]) modes.push(`vol:${a}`);
  const rows = modes.map((m) => ({ m, is: run(U, { start: "2021-01-01", end: "2024-12-31T23:00:00Z", risk: RISK, pyramid: PYR, trailMode: m }), oos: run(U, { start: "2025-01-01", risk: RISK, pyramid: PYR, trailMode: m }) }));
  rows.sort((a, b) => b.is.cagr / Math.max(1, b.is.maxDD) - a.is.cagr / Math.max(1, a.is.maxDD));
  const f = (r) => `${r.cagr.toFixed(0).padStart(4)}%/${r.maxDD.toFixed(0).padStart(2)}% Sh ${r.sharpe.toFixed(2)} PF ${r.pf.toFixed(2)} ${String(r.trades).padStart(3)}tr`;
  console.log(`Trail modes, risk ${(RISK * 100).toFixed(1)}%${PYR ? " + pyramid" : ""}, ranked by in-sample CAGR/maxDD (2021-24 | 2025+):`);
  for (const r of rows) console.log(`  ${r.m.padEnd(14)} IS ${f(r.is)}  | OOS ${f(r.oos)}${r.m === "chandelier" ? "   <- current" : ""}`);
  process.exit(0);
}
if (arg("--from")) { // one custom window, e.g. --from 2026-07-02 --to 2026-12-17T21:00:00Z
  const r = run(U, { start: arg("--from"), end: arg("--to"), risk: RISK, pyramid: PYR, trailMode: TRAIL });
  console.log(`${SYMS.join("+")} ${arg("--from")} → ${arg("--to") ?? "now"}, risk ${(RISK * 100).toFixed(1)}%:`, fmt(r));
  process.exit(0);
}
const risks = process.argv.includes("--table") ? [0.01, 0.015, 0.02, 0.03, 0.05] : [RISK];
for (const risk of risks) {
  console.log(`\n${SYMS.join("+")} swing book — risk ${(risk * 100).toFixed(1)}%/trade, stop ${P.stop}×ATR, trail ${P.trail}×ATR, resting-stop fills, funding ${FUNDING ? "on" : "off"}${PYR ? `, add ${(PYR.risk * 100).toFixed(1)}% at +${PYR.r}R (max ${PYR.max})` : ""}, trail ${TRAIL}${MOM ? `, momentum sizing ×${MOM.hi}/×${MOM.lo} at ${MOM.atr} ATR over ${MOM.bars} candles` : ""}`);
  const full = run(U, { start: "2021-01-01", risk, pyramid: PYR, trailMode: TRAIL });
  console.log("  full 2021+          :", fmt(full));
  console.log("  in-sample 2021-24   :", fmt(run(U, { start: "2021-01-01", end: "2024-12-31T23:00:00Z", risk, pyramid: PYR, trailMode: TRAIL })));
  console.log("  out-of-sample 2025+ :", fmt(run(U, { start: "2025-01-01", risk, pyramid: PYR, trailMode: TRAIL })));
  let ys = "  years:"; for (let y = 2021; y <= new Date().getUTCFullYear(); y++) ys += ` ${y} ${run(U, { start: `${y}-01-01`, end: `${y}-12-31T23:00:00Z`, risk, pyramid: PYR, trailMode: TRAIL }).cagr.toFixed(0)}%`;
  console.log(ys);
  console.log("  " + bootstrap(full.rets));
}
