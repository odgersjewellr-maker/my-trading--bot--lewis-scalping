#!/usr/bin/env node
/**
 * Long-running runner for the swing paper books: runs each book every minute
 * (a few seconds after the minute, so a closed 4H candle is acted on within a
 * minute instead of whenever the GitHub cron gets round to it) and commits the
 * books' state files back to the repo.
 *
 *   node server/run-books.mjs --books swing-book [--minutes 340]
 *        [--interval 60] [--commit-every 15] [--no-push] [--reset-peak BOOK-ID]
 *
 * Books are defined in books/<name>.env (non-secret config only). The swing
 * books are PAPER and use BitGet's public market data only, so no API keys are
 * needed or passed: the BitGet key names get placeholder values just to satisfy
 * bot.js's start-up check. bot.js itself refuses these modes with
 * PAPER_TRADING=false.
 *
 * Runs anywhere with Node + git push access: the book-runner.yml GitHub
 * workflow (default), Render, or a VPS. Only ONE runner may drive a given book.
 */
import { spawnSync, execFileSync } from "child_process";
import { readFileSync, existsSync, writeFileSync, statSync } from "fs";

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const BOOKS = arg("--books", "swing-book").split(",").map((s) => s.trim()).filter(Boolean);
const MINUTES = parseFloat(arg("--minutes", "340"));
const INTERVAL = parseFloat(arg("--interval", "60")) * 1000;
const COMMIT_EVERY = parseFloat(arg("--commit-every", "15")) * 60e3;
const PUSH = !process.argv.includes("--no-push");
const RESET = arg("--reset-peak", "");
const OFFSET_MS = 5000; // run at hh:mm:05

const loadBook = (name) => {
  const file = `books/${name}.env`;
  if (!existsSync(file)) throw new Error(`No book config ${file}`);
  const env = {};
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m) env[m[1]] = m[2];
  }
  if (env.PAPER_TRADING !== "true") throw new Error(`${file}: runner only drives paper books (PAPER_TRADING=true)`);
  if (!env.INSTANCE_ID) throw new Error(`${file}: INSTANCE_ID is required`);
  if (/KEY|SECRET|PASSPHRASE/.test(Object.keys(env).join(" "))) throw new Error(`${file}: credentials don't belong in a tracked book file`);
  return { name, env, id: env.INSTANCE_ID };
};
const books = BOOKS.map(loadBook);
const stateFiles = (id) => [`position-${id}.json`, `trades-${id}.csv`, `safety-check-log-${id}.json`, `nkb-state-${id}.json`, `portfolio-${id}.json`];
// bot.js exits early without a .env file; the books' settings come from the environment instead
if (!existsSync(".env")) writeFileSync(".env", "# placeholder: book settings are passed as environment variables by server/run-books.mjs\n");

// Identity on every git call: `pull --rebase` re-creates our commits when main has moved, and needs it too.
const git = (...a) => execFileSync("git", ["-c", "user.name=trading-bot", "-c", "user.email=actions@users.noreply.github.com", ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tradeLogSize = (id) => { try { return statSync(`trades-${id}.csv`).size; } catch { return 0; } };

function commitAndPush(reason) {
  const files = books.flatMap((b) => stateFiles(b.id)).filter((f) => existsSync(f));
  if (!files.length) return true;
  git("add", "--", ...files);
  if (!git("diff", "--cached", "--name-only")) return true;
  git("-c", "user.name=trading-bot", "-c", "user.email=actions@users.noreply.github.com", "commit", "-q", "-m", `SWING books ${reason} ${new Date().toISOString().slice(0, 19)}Z`);
  if (!PUSH) return true;
  const branch = git("rev-parse", "--abbrev-ref", "HEAD");
  // This runner is the only writer of its state files, so its working copy is the newest truth:
  // put the files on top of the latest remote branch as one commit (no merging of state files).
  const msg = git("log", "-1", "--format=%s");
  for (let i = 1; i <= 5; i++) {
    try {
      git("fetch", "-q", "origin", branch);
      git("reset", "-q", "--soft", `origin/${branch}`);   // keep our files, move onto the remote tip
      git("add", "--", ...files);
      if (git("diff", "--cached", "--name-only")) git("commit", "-q", "-m", msg);
      git("push", "-q", "origin", `HEAD:${branch}`);
      return true;
    } catch (e) { console.log(`  push attempt ${i} failed: ${(e.stderr || e.message).toString().split("\n")[0]}`); }
    spawnSync("sleep", [String(i * 3)]);
  }
  console.log("  ⚠️ push failed after retries — state kept locally, retried at the next commit");
  return false;
}

function runBook(b, extraEnv = {}) {
  const env = { ...process.env, BITGET_API_KEY: "paper-unused", BITGET_SECRET_KEY: "paper-unused", BITGET_PASSPHRASE: "paper-unused", ...b.env, ...extraEnv };
  const r = spawnSync(process.execPath, ["bot.js"], { env, encoding: "utf8", timeout: 120e3 });
  const out = (r.stdout || "") + (r.stderr || "");
  const keep = out.split("\n").filter((l) => /✅ (LONG|SHORT)|⛔|➕|🛑|↺|💱|Resting stop moved|Error|⚠️/.test(l));
  const eq = (out.match(/Book: .*equity \$([\d.]+)/) || [])[1];
  console.log(`  ${b.id}: ${r.status === 0 ? "ok" : `EXIT ${r.status ?? r.signal}`}${eq ? ` equity $${eq}` : ""}`);
  for (const l of keep) console.log(`    ${l.trim()}`);
  if (r.status !== 0) console.log(out.split("\n").slice(-15).join("\n"));
  return r.status === 0;
}

// A scheduled run checks out the commit it was queued at, which can predate the last
// state commit of the run before it (they overlap in the concurrency queue). Start from the
// remote tip so the books continue from their latest saved state.
if (PUSH) {
  const branch = git("rev-parse", "--abbrev-ref", "HEAD");
  try { git("fetch", "-q", "origin", branch); git("reset", "-q", "--hard", `origin/${branch}`); console.log(`Synced to origin/${branch} ${git("rev-parse", "--short", "HEAD")}`); }
  catch (e) { console.log(`  ⚠️ could not sync to origin/${branch}: ${(e.stderr || e.message).toString().split("\n")[0]}`); }
}
const t0 = Date.now(), tEnd = t0 + MINUTES * 60e3;
let lastCommit = Date.now(), first = true;
console.log(`Runner: books ${books.map((b) => b.id).join(", ")} | every ${INTERVAL / 1000}s | commit on trades or every ${COMMIT_EVERY / 60e3} min | until ${new Date(tEnd).toISOString()}${PUSH ? "" : " | NO PUSH"}`);
while (Date.now() < tEnd) {
  const next = Math.ceil((Date.now() - OFFSET_MS) / INTERVAL) * INTERVAL + OFFSET_MS;
  await sleep(Math.max(0, next - Date.now()));
  console.log(new Date().toISOString());
  const before = books.map((b) => tradeLogSize(b.id));
  for (const b of books) runBook(b, first && RESET === b.id ? { SWING_RESET_PEAK: "true" } : {});
  first = false;
  const traded = books.some((b, i) => tradeLogSize(b.id) !== before[i]);
  if (traded || Date.now() - lastCommit >= COMMIT_EVERY) {
    if (commitAndPush(traded ? "trade" : "state")) lastCommit = Date.now();
  }
}
commitAndPush("final");
console.log("Runner finished.");
