/**
 * Market-structure recorder — appends one snapshot per run to
 * market-snapshots-<SYMBOL>.jsonl so order-book / positioning ideas can be
 * backtested later. BitGet serves no order-book history, so this file IS the
 * history. Read-only public endpoints; never places orders, never touches bot
 * state, and always exits 0 so it can't break a workflow run.
 *
 *   SYMBOL=SOLUSDT node record-market.mjs
 *
 * Each line: { t, mid, spreadBps, book: { "0.1": {bid, ask, imb}, "0.5": …, "1.5": … },
 *              oi, funding, accountLS, positionLS, takerBuy, takerSell }
 * book values are USD notional resting within ±X% of mid; imb = (bid−ask)/(bid+ask).
 */
import { appendFileSync } from "fs";

const SYMBOL = process.env.SYMBOL || "SOLUSDT";
const BASE = process.env.BITGET_BASE_URL || "https://api.bitget.com";
const PT = "usdt-futures";
const OUT = `market-snapshots-${SYMBOL.replace(/[^A-Za-z0-9_-]/g, "")}.jsonl`;

async function get(path) {
  const r = await fetch(`${BASE}${path}`, { signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error(`${path} HTTP ${r.status}`);
  const j = await r.json();
  if (j.code !== "00000") throw new Error(`${path} ${j.msg}`);
  return j.data;
}
const safe = async (fn) => { try { return await fn(); } catch (e) { console.log(`  recorder: ${e.message}`); return null; } };

try {
  // Fine book (tick precision, ~±0.2%) for the near touch; coarse book (~±1.75%) for depth.
  const [fine, coarse] = await Promise.all([
    safe(() => get(`/api/v2/mix/market/merge-depth?symbol=${SYMBOL}&productType=${PT}&precision=scale0&limit=max`)),
    safe(() => get(`/api/v2/mix/market/merge-depth?symbol=${SYMBOL}&productType=${PT}&precision=scale1&limit=max`)),
  ]);
  let mid = null, spreadBps = null; const book = {};
  if (fine?.bids?.length && fine?.asks?.length) {
    const bb = +fine.bids[0][0], ba = +fine.asks[0][0];
    mid = (bb + ba) / 2; spreadBps = ((ba - bb) / mid) * 1e4;
    const within = (levels, pct, side) => levels.reduce((s, [p, q]) => {
      p = +p; q = +q;
      const inside = side === "bid" ? p >= mid * (1 - pct / 100) : p <= mid * (1 + pct / 100);
      return inside ? s + p * q : s;
    }, 0);
    for (const [pct, src] of [[0.1, fine], [0.5, coarse ?? fine], [1.5, coarse ?? fine]]) {
      const bid = within(src.bids, pct, "bid"), ask = within(src.asks, pct, "ask");
      book[pct] = { bid: Math.round(bid), ask: Math.round(ask), imb: bid + ask ? +((bid - ask) / (bid + ask)).toFixed(4) : null };
    }
  }
  const last = (arr) => (Array.isArray(arr) && arr.length ? arr[arr.length - 1] : null);
  const [oi, fund, acc, pos, taker] = await Promise.all([
    safe(() => get(`/api/v2/mix/market/open-interest?symbol=${SYMBOL}&productType=${PT}`)),
    safe(() => get(`/api/v2/mix/market/current-fund-rate?symbol=${SYMBOL}&productType=${PT}`)),
    safe(() => get(`/api/v2/mix/market/account-long-short?symbol=${SYMBOL}&period=5m`)),
    safe(() => get(`/api/v2/mix/market/position-long-short?symbol=${SYMBOL}&period=5m`)),
    safe(() => get(`/api/v2/mix/market/taker-buy-sell?symbol=${SYMBOL}&period=5m`)),
  ]);
  const row = {
    t: new Date().toISOString(),
    mid, spreadBps: spreadBps != null ? +spreadBps.toFixed(2) : null, book,
    oi: oi?.openInterestList?.[0]?.size != null ? +oi.openInterestList[0].size : null,
    funding: Array.isArray(fund) && fund[0]?.fundingRate != null ? +fund[0].fundingRate : null,
    accountLS: last(acc)?.longShortAccountRatio != null ? +last(acc).longShortAccountRatio : null,
    positionLS: last(pos)?.longShortPositionRatio != null ? +last(pos).longShortPositionRatio : null,
    takerBuy: last(taker)?.buyVolume != null ? +last(taker).buyVolume : null,
    takerSell: last(taker)?.sellVolume != null ? +last(taker).sellVolume : null,
  };
  if (row.mid == null && row.oi == null) throw new Error("no data fetched — nothing recorded");
  appendFileSync(OUT, JSON.stringify(row) + "\n");
  console.log(`  recorder: ${OUT} ← mid ${mid} | imb±0.5% ${book[0.5]?.imb ?? "N/A"} | OI ${row.oi} | funding ${row.funding}`);
} catch (e) {
  console.log(`  recorder failed (ignored): ${e.message}`);
}
process.exit(0);
