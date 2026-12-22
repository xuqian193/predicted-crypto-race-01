// Offline checks for Northstar Steady Crypto II. No keys, no live orders:
// the dry-run tick runs in a temp copy with a synthetic account.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { planFor, trendGate, normalizePositions, grossOf } from "../bot.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");

// --- MPPM (gamma = 10) over the two split returns, annualised by 365 ---
function mppm(returns, gamma = 10) {
  const mean = returns.reduce((a, r) => a + Math.pow(1 + r, 1 - gamma), 0) / returns.length;
  return (365 / (1 - gamma)) * Math.log(mean);
}
const bp = (x) => x / 1e4;
assert.ok(Math.abs(mppm([bp(10), bp(10)]) - 0.365) < 0.01, `double +10bp: ${mppm([bp(10), bp(10)])}`);
assert.ok(mppm([bp(50), bp(-50)]) < 0, "+50/-50bp must score below zero");
assert.ok(Math.abs(mppm([0, bp(10)]) - 0.182) < 0.01, `0/+10bp: ${mppm([0, bp(10)])}`);
assert.ok(mppm([bp(25), bp(25)]) > mppm([bp(60), bp(-20)]), "steady beats swingy under MPPM");

// --- planFor tiers ---
assert.deepEqual(planFor(1, 0), { gross: 0.20, sl_bp: -25, trim_bp: 25, lock_bp: 40 });
assert.deepEqual(planFor(2, 20), { gross: 0.08, sl_bp: -12, trim_bp: 12, lock_bp: 18 });
assert.deepEqual(planFor(2, 15), { gross: 0.08, sl_bp: -12, trim_bp: 12, lock_bp: 18 });
assert.deepEqual(planFor(2, 5), { gross: 0.15, sl_bp: -20, trim_bp: 20, lock_bp: 32 });
assert.deepEqual(planFor(2, 0), { gross: 0.15, sl_bp: -20, trim_bp: 20, lock_bp: 32 });
assert.deepEqual(planFor(2, -5), { gross: 0.25, sl_bp: -35, trim_bp: 25, lock_bp: 40 });
assert.deepEqual(planFor(2, -15), { gross: 0.25, sl_bp: -35, trim_bp: 25, lock_bp: 40 });
assert.deepEqual(planFor(2, -30), { gross: 0.35, sl_bp: -50, trim_bp: 42, lock_bp: 55 });
assert.ok(planFor(2, -30).trim_bp - 7 > 25.6, "deep-tier fade must stay above MPPM break-even r2");

// --- trend gate ---
assert.equal(trendGate([100, 100, 100, 100, 101]).open, true);
assert.equal(trendGate([100, 100, 100, 100, 90]).open, false);
assert.equal(trendGate([100, 101]).open, false);

// --- positions / gross ---
const pos = normalizePositions({ items: [{ symbol: "BTC-USD", qty: "0.5", mark_price: "40000" }] });
assert.equal(grossOf(pos), 20000);
assert.equal(normalizePositions({ nope: true }), null);
assert.equal(normalizePositions([{ symbol: "BTC-USD", qty: "1" }]), null);

// --- race.json sanity ---
const cfg = JSON.parse(readFileSync(join(root, "race.json"), "utf8"));
assert.equal(cfg.slug, "predicted-crypto-race-01");
assert.equal(cfg.asset_class, "crypto");
assert.ok(cfg.clip_usd > 0 && cfg.poll_s > 0 && cfg.base_gross > 0);
assert.ok(Math.abs(cfg.legs.reduce((a, l) => a + l.weight, 0) - 1) < 1e-9, "leg weights sum to 1");
assert.ok(cfg.legs.every((l) => l.symbol === "BTC-USD" && l.price_hint > 0));
assert.equal(cfg.splits.length, 2);
const times = cfg.splits.flatMap((s) => [Date.parse(s.trade_from), Date.parse(s.flat_by), Date.parse(s.end)]);
assert.ok(times.every(Number.isFinite));
assert.ok(times[0] < times[1] && times[1] < times[2] && times[2] <= times[3] && times[3] < times[4] && times[4] < times[5], "split times ordered");
assert.ok(cfg.state_file && cfg.log_file);

// --- dry-run one tick in an isolated copy: tagged order, nothing written ---
const tmp = mkdtempSync(join(tmpdir(), "crypto01-dry-"));
copyFileSync(join(root, "bot.mjs"), join(tmp, "bot.mjs"));
copyFileSync(join(root, "race.json"), join(tmp, "race.json"));
const env = { ...process.env, RACE_COMMIT8: "abcd1234" };
delete env.CT_API_KEY;
const out = execFileSync(process.execPath, [join(tmp, "bot.mjs"), "--dry-run", "--once", "--config", join(tmp, "race.json")], { env, encoding: "utf8", timeout: 60000 });
assert.match(out, /mf1\.abcd1234\.1/, `dry order tag missing:\n${out}`);
assert.ok(!existsSync(join(tmp, cfg.state_file)), "dry-run must not write state");
assert.ok(!existsSync(join(tmp, cfg.log_file)), "dry-run must not write log");
assert.ok(!existsSync(join(tmp, `${cfg.state_file}.lock`)), "dry-run must not write lock");

console.log("all tests passed");
