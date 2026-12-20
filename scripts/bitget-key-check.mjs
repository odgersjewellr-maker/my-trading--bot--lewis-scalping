// Read-only check of the BitGet key in BITGET_API_KEY / BITGET_SECRET_KEY / BITGET_PASSPHRASE:
// does it work on the demo (paptrading) futures account, on the live account, and what permissions
// does it have? Prints response codes and permission names only — never balances or key material.
import { createHmac } from "crypto";
const { BITGET_API_KEY: K, BITGET_SECRET_KEY: S, BITGET_PASSPHRASE: P } = process.env;
if (!K || !S || !P) { console.log("RESULT: one or more of BITGET_API_KEY / BITGET_SECRET_KEY / BITGET_PASSPHRASE is not set"); process.exit(0); }
async function get(path, demo) {
  const ts = Date.now().toString();
  const sign = createHmac("sha256", S).update(ts + "GET" + path).digest("base64");
  const h = { "ACCESS-KEY": K, "ACCESS-SIGN": sign, "ACCESS-TIMESTAMP": ts, "ACCESS-PASSPHRASE": P, "Content-Type": "application/json", locale: "en-US" };
  if (demo) h.paptrading = "1";
  const r = await fetch("https://api.bitget.com" + path, { headers: h });
  let j = {}; try { j = await r.json(); } catch {}
  return { http: r.status, code: j.code, msg: j.msg, data: j.data };
}
const demo = await get("/api/v2/mix/account/accounts?productType=SUSDT-FUTURES", true);
console.log(`RESULT demo futures (SUSDT-FUTURES, paptrading): http ${demo.http} code ${demo.code} ${demo.msg} | accounts ${Array.isArray(demo.data) ? demo.data.length : "-"}`);
const live = await get("/api/v2/mix/account/accounts?productType=USDT-FUTURES", false);
console.log(`RESULT live futures (USDT-FUTURES): http ${live.http} code ${live.code} ${live.msg}`);
for (const [name, d] of [["demo", true], ["live", false]]) {
  const info = await get("/api/v2/spot/account/info", d);
  const a = info.data || {};
  console.log(`RESULT key info (${name}): code ${info.code} ${info.msg} | permissions ${JSON.stringify(a.authorities ?? null)} | ip-bound ${a.ips ? "yes" : "no/unknown"}`);
}
