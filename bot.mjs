// Northstar Steady Crypto II — predicted-crypto-race-01 paper bot.
// Strategy parameters (kept identical in README.md and race.json):
//   leg BTC-USD weight 1.0, base_gross 0.20, clip_usd 2000, poll_s 120.
//   Split 1 plan: gross 0.20, stop -25bp, trim +25bp, lock +40bp.
//   Split 2 plan by split-1 pnl r1 (bp):
//     r1 >= +15   -> gross 0.08, stop -12bp, trim +12bp, lock +18bp
//     0 <= r1 <15 -> gross 0.15, stop -20bp, trim +20bp, lock +32bp
//     -15 <= r1<0 -> gross 0.25, stop -35bp, trim +25bp, lock +40bp
//     r1 < -15    -> gross 0.35, stop -50bp, trim +42bp, lock +55bp (trim/fade
//     stay above the MPPM break-even r2 for a stopped-out split 1)
//   Trend gate (Kraken hourly XBTUSD): last >= MA4*0.998, 1h mom > -0.002,
//   4h mom > -0.01. Normal entry also needs >45min to flat-by and a sane
//   price hint; the late-split fallback (split 2 with r1<0 within 6h of
//   flat: half plan gross; else n<14 within 3h: gross 0.05; clip 500)
//   protects the fill count and sizes from price_hint if Kraken/hint fail.
//   After a trim, the entry target is capped at half the plan gross.
// Paper trading on predicted.gg only. The API key comes from the
// CT_API_KEY environment variable and is never logged or written to disk.
import { readFileSync, writeFileSync, renameSync, existsSync, appendFileSync, unlinkSync } from "node:fs";
import { dirname, resolve, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const API = "https://api.predicted.gg";
const KRAKEN_OHLC = "https://api.kraken.com/0/public/OHLC?pair=XBTUSD&interval=60";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function planFor(splitIndex, prevPnlBp = 0) {
  if (!Number.isFinite(prevPnlBp)) prevPnlBp = 0; // corrupt state must not select max gross
  if (splitIndex === 1) return { gross: 0.20, sl_bp: -25, trim_bp: 25, lock_bp: 40 };
  if (prevPnlBp >= 15) return { gross: 0.08, sl_bp: -12, trim_bp: 12, lock_bp: 18 };
  if (prevPnlBp >= 0) return { gross: 0.15, sl_bp: -20, trim_bp: 20, lock_bp: 32 };
  if (prevPnlBp >= -15) return { gross: 0.25, sl_bp: -35, trim_bp: 25, lock_bp: 40 };
  return { gross: 0.35, sl_bp: -50, trim_bp: 42, lock_bp: 55 };
}

export function trendGate(closes) {
  if (!Array.isArray(closes) || closes.length < 5 || closes.slice(-5).some((c) => !Number.isFinite(c) || c <= 0)) {
    return { open: false, last: NaN, ma4: NaN, mom1h: NaN, mom4h: NaN, reason: "bad_closes" };
  }
  const last = closes[closes.length - 1];
  const ma4 = closes.slice(-4).reduce((a, b) => a + b, 0) / 4;
  const mom1h = last / closes[closes.length - 2] - 1;
  const mom4h = last / closes[closes.length - 5] - 1;
  const open = last >= ma4 * 0.998 && mom1h > -0.002 && mom4h > -0.01;
  return { open, last, ma4, mom1h, mom4h, reason: open ? "open" : "closed" };
}

export function normalizePositions(raw) {
  const items = Array.isArray(raw) ? raw : raw?.items ?? raw?.positions ?? raw?.data;
  if (!Array.isArray(items)) return null;
  const out = [];
  for (const p of items) {
    if (!p || typeof p !== "object") return null;
    const rawQty = p.qty ?? p.quantity ?? p.position_qty;
    const qty = typeof rawQty === 'string' && rawQty.trim() === '' ? NaN : Number(rawQty);
    if (!Number.isFinite(qty)) return null;
    const mark = Number(p.mark_price ?? p.current_price ?? p.price ?? p.mark);
    let mv = Number(p.market_value ?? p.marketValue ?? p.value);
    if (!Number.isFinite(mv)) mv = Number.isFinite(mark) ? qty * mark : NaN;
    if (qty !== 0 && !Number.isFinite(mv)) return null;
    out.push({ symbol: String(p.symbol ?? "BTC-USD"), qty, mark_price: mark, market_value: Number.isFinite(mv) ? mv : 0 });
  }
  return out;
}

export function grossOf(positions) {
  return positions.reduce((a, p) => a + Math.abs(p.market_value), 0);
}

// Only this bot's own orders may ever be cancelled: a string client order id
// starting with mf1.<commit8>. . Missing/unknown shapes (including the mf1:
// bind order) are never ours.
export function isOwnClientOrderId(cid, commit8) {
  return typeof cid === "string"
    && /^[0-9a-f]{8}$/i.test(commit8 ?? "")
    && cid.startsWith(`mf1.${String(commit8).toLowerCase()}.`);
}

function parseArgs(argv) {
  const args = { config: null, dryRun: false, once: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--config") args.config = argv[++i];
    else if (argv[i] === "--dry-run") args.dryRun = true;
    else if (argv[i] === "--once") args.once = true;
    else throw new Error(`unknown arg ${argv[i]}`);
  }
  return args;
}

async function fetchJson(url, { method = "GET", key = null, body = null, retryNetwork = method !== 'POST' } = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, {
        method,
        headers: {
          "User-Agent": "curl/8.5.0",
          connection: "close",
          "Content-Type": "application/json",
          ...(key ? { Authorization: `Bearer ${key}` } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(15000),
      });
      const text = await res.text();
      let data = null;
      try { data = JSON.parse(text); } catch { /* keep raw text */ }
      if (res.status === 429 && attempt < 3) {
        const ra = Number(res.headers.get("retry-after"));
        await sleep(Math.min(Number.isFinite(ra) && ra > 0 ? ra * 1000 : 2000 * (attempt + 1), 30000));
        continue;
      }
      return { status: res.status, data, text };
    } catch (err) {
      lastErr = err;
      if (retryNetwork && attempt < 3) await sleep(1000 * (attempt + 1)); else break;
    }
  }
  return { status: 0, data: null, text: String(lastErr?.message ?? lastErr) };
}

const fmtQty = (q) => (Math.floor(q * 1e6) / 1e6).toFixed(6);

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const here = dirname(fileURLToPath(import.meta.url));
  const configPath = resolve(args.config ?? join(here, "race.json"));
  const configDir = dirname(configPath);
  const cfg = JSON.parse(readFileSync(configPath, "utf8"));
  const statePath = resolve(configDir, cfg.state_file ?? "runner-state.json");
  const logPath = resolve(configDir, cfg.log_file ?? "runner.log.jsonl");
  const lockPath = `${statePath}.lock`;
  const key = process.env.CT_API_KEY ?? "";
  const commit8 = process.env.RACE_COMMIT8 ?? "";
  if (!args.dryRun && (!key || !/^[0-9a-f]{8}$/i.test(commit8))) {
    console.error("CT_API_KEY and RACE_COMMIT8 (8 hex) are required outside --dry-run");
    process.exit(2);
  }
  const dryCommit = /^[0-9a-f]{8}$/i.test(commit8) ? commit8.toLowerCase() : "00000000";

  const log = (event, fields = {}) => {
    const line = JSON.stringify({ ts: new Date().toISOString(), event, dry: args.dryRun || undefined, ...fields });
    console.log(line);
    if (!args.dryRun) appendFileSync(logPath, line + "\n");
  };

  // Single-runner pid lock (never in dry-run: dry writes nothing).
  if (!args.dryRun) {
    if (existsSync(lockPath)) {
      const pid = Number(readFileSync(lockPath, "utf8").trim());
      let alive = false;
      try { if (pid > 0) { process.kill(pid, 0); alive = true; } } catch { alive = false; }
      if (alive && pid !== process.pid) { console.error(`another runner alive pid=${pid}`); process.exit(3); }
    }
    writeFileSync(lockPath, String(process.pid));
    const release = () => { try { unlinkSync(lockPath); } catch { /* gone */ } };
    process.on("exit", release);
    process.on("SIGINT", () => process.exit(130));
    process.on("SIGTERM", () => process.exit(143));
  }

  let state = { n: 0, ok_n: 0, split_id: 0, split_start_equity: null, prev_split_pnl_bp: 0, stopped: false, trimmed: false, peak_pnl_bp: 0, s1_end_equity: null };
  if (existsSync(statePath)) {
    // Fail closed on a corrupt state file: restarting with n=0 would reuse
    // client order ids, so exit instead of trading on guessed state.
    let parsed;
    try { parsed = JSON.parse(readFileSync(statePath, "utf8")); }
    catch (err) {
      log("error", { where: "state_load", message: String(err.message ?? err) });
      console.error("corrupt state file; refusing to restart with n=0");
      process.exit(4);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)
      || !Number.isInteger(parsed.n) || parsed.n < 0) {
      log("error", { where: "state_load", message: "state shape invalid (n missing/not a non-negative integer)" });
      console.error("invalid state file; refusing to restart with n=0");
      process.exit(4);
    }
    state = { ...state, ...parsed };
  }
  const saveState = () => {
    if (args.dryRun) return;
    const tmp = `${statePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n");
    renameSync(tmp, statePath);
  };

  const splits = cfg.splits.map((s) => ({ ...s, tradeFrom: Date.parse(s.trade_from), flatBy: Date.parse(s.flat_by), end: Date.parse(s.end) }));
  const leg = cfg.legs[0];
  const clipUsd = Number(cfg.clip_usd) || 2000;

  async function placeOrder({ symbol, side, qty, reason }) {
    let attemptQty = qty;
    for (let retry = 0; retry <= 2; retry++) {
      state.n += 1;
      const clientOrderId = `mf1.${dryCommit}.${state.n}`;
      saveState(); // persist n before the order leaves the process
      const body = { client_order_id: clientOrderId, symbol, asset_class: cfg.asset_class, side, type: "market", qty: fmtQty(attemptQty), time_in_force: "gtc" };
      if (args.dryRun) {
        log("order", { status: "dry", client_order_id: clientOrderId, side, symbol, qty: body.qty, reason });
        return { ok: true, soldQty: attemptQty };
      }
      const res = await fetchJson(`${API}/v1/orders`, { method: "POST", key, body });
      const ord = res.data?.order ?? res.data ?? {};
      const ordStatus = String(ord.status ?? "");
      const rejected = res.status < 200 || res.status >= 300 || /reject|cancel|expir/i.test(ordStatus);
      const filledQty = Number(ord.filled_qty ?? ord.filledQty);
      const soldQty = Number.isFinite(filledQty) && filledQty >= 0 ? Math.min(filledQty, attemptQty) : (rejected ? 0 : attemptQty);
      log("order", { status: rejected ? "rejected" : "accepted", http: res.status, client_order_id: clientOrderId, side, symbol, qty: body.qty, filled_qty: Number.isFinite(filledQty) ? filledQty : undefined, ord_status: ordStatus || undefined, reason, detail: rejected ? String(res.text).slice(0, 300) : undefined });
      if (!rejected) { state.ok_n = (state.ok_n || 0) + 1; saveState(); return { ok: true, soldQty }; }
      if (/volume[_\s-]?cap/i.test(res.text) && retry < 2) { attemptQty /= 2; continue; }
      return { ok: false, soldQty: 0 };
    }
    return { ok: false, soldQty: 0 };
  }

  async function sellQty(symbol, totalQty, price, reason) {
    let remaining = totalQty;
    let sold = 0;
    let first = true;
    while (remaining > 1e-9) {
      if (!first && !args.dryRun) await sleep(4000);
      first = false;
      const chunkCapQty = price > 0 ? clipUsd / price : remaining;
      const chunk = Math.min(remaining, chunkCapQty);
      if (Number(fmtQty(chunk)) <= 0) break;
      const r = await placeOrder({ symbol, side: "sell", qty: chunk, reason });
      if (!r.ok) break; // remainder is retried next tick from fresh positions
      remaining -= r.soldQty;
      sold += r.soldQty;
      if (args.dryRun) remaining = 0; // one representative dry order per sell
    }
    return sold;
  }

  // Returns { known, ownCount }: known=false when the open-order list could
  // not be read, so callers never treat "unknown" as "no own orders".
  async function checkOpenOrders(phase) {
    if (args.dryRun && !key) return { known: false, ownCount: null };
    const res = await fetchJson(`${API}/v1/orders?status=open`, { key: key || null });
    if (res.status !== 200) { log("error", { where: "open_orders", http: res.status }); return { known: false, ownCount: null }; }
    const items = res.data?.items ?? res.data?.orders ?? (Array.isArray(res.data) ? res.data : null);
    if (!Array.isArray(items)) { log("error", { where: "open_orders", message: "unknown shape" }); return { known: false, ownCount: null }; }
    const own = items.filter((o) => isOwnClientOrderId(o?.client_order_id, dryCommit));
    log("open_orders", { phase, count: items.length, own_count: own.length });
    if (phase === "trade" || args.dryRun) return { known: true, ownCount: own.length };
    for (const o of own) {
      if (!o?.id) continue;
      const del = await fetchJson(`${API}/v1/orders/${encodeURIComponent(o.id)}`, { method: "DELETE", key });
      log("cancel_open", { phase, order_id: o.id, client_order_id: o.client_order_id, http: del.status });
    }
    return { known: true, ownCount: own.length };
  }

  async function tick() {
    const now = Date.now();
    const [s1, s2] = splits;
    if (now < s1.tradeFrom) { log("waiting", { until: s1.trade_from }); return; }
    const inBoundary = now >= s1.end && now < s2.tradeFrom;
    const split = now < s1.end ? s1 : s2;
    const derisk = split.id === 1 && now >= s1.flatBy && now < s1.end;
    const flattenPhase = split.id === 2 && now >= s2.flatBy;

    let equity, positions;
    if (args.dryRun && !key) {
      equity = 100000; positions = [];
    } else {
      const acct = await fetchJson(`${API}/v1/account`, { key });
      const pos = await fetchJson(`${API}/v1/positions`, { key });
      equity = Number(acct.data?.equity);
      positions = pos.status === 200 ? normalizePositions(pos.data) : null;
      if (acct.status !== 200 || !Number.isFinite(equity) || equity <= 0 || !positions) {
        log("bad_tick", { acct_http: acct.status, pos_http: pos.status, equity: Number.isFinite(equity) ? equity : null });
        return;
      }
    }
    const gross = grossOf(positions);
    const btcPos = positions.find((p) => p.symbol === leg.symbol && p.qty > 0);

    if (inBoundary) {
      if (state.split_id === 1) state.s1_end_equity = equity;
      saveState();
      log("boundary", { equity, gross, n: state.n });
      await checkOpenOrders("boundary");
      return;
    }

    if (state.split_id !== split.id) {
      if (split.id === 2 && state.split_id === 1 && state.split_start_equity > 0) {
        const endEq = state.s1_end_equity ?? equity;
        state.prev_split_pnl_bp = (endEq / state.split_start_equity - 1) * 1e4;
      }
      state.split_id = split.id;
      state.split_start_equity = equity;
      state.stopped = false;
      state.trimmed = false;
      state.peak_pnl_bp = 0;
      saveState();
      log("split_start", { split: split.id, equity, prev_split_pnl_bp: state.prev_split_pnl_bp });
    }
    if (derisk) { state.s1_end_equity = equity; saveState(); }

    const plan = planFor(split.id, state.prev_split_pnl_bp);
    const pnlBp = state.split_start_equity > 0 ? (equity / state.split_start_equity - 1) * 1e4 : 0;
    if (pnlBp > state.peak_pnl_bp) { state.peak_pnl_bp = pnlBp; saveState(); }
    log("tick", { equity, gross: Math.round(gross), split: split.id, n: state.n, pnl_bp: Math.round(pnlBp * 10) / 10, stopped: state.stopped, trimmed: state.trimmed });
    const openInfo = await checkOpenOrders(flattenPhase ? "flat" : derisk ? "derisk" : "trade");

    const markOf = (p) => (Number.isFinite(p.mark_price) && p.mark_price > 0 ? p.mark_price : leg.price_hint);

    if (flattenPhase) {
      // After split 2 ends, exit once flat is complete instead of polling
      // (and potentially re-ordering) forever.
      if (now >= s2.end && gross <= 50 && openInfo.known && openInfo.ownCount === 0) {
        log("done", { equity, gross: Math.round(gross), n: state.n });
        return true;
      }
      for (const p of positions.filter((x) => x.qty > 0)) await sellQty(p.symbol, p.qty, markOf(p), "flat");
      log("flat", { equity, gross: Math.round(gross), n: state.n });
      return;
    }
    if (derisk) {
      const excess = gross - 0.05 * equity;
      if (excess > 50 && btcPos) {
        const qty = Math.min(btcPos.qty, excess / markOf(btcPos));
        await sellQty(btcPos.symbol, qty, markOf(btcPos), "derisk");
      }
      log("boundary", { phase: "derisk", equity, gross: Math.round(gross), excess: Math.round(Math.max(excess, 0)), n: state.n });
      return;
    }

    // Risk exits before any entry.
    if (gross > 50 && pnlBp <= plan.sl_bp) {
      log("risk_exit", { kind: "stop", pnl_bp: pnlBp, plan });
      for (const p of positions.filter((x) => x.qty > 0)) await sellQty(p.symbol, p.qty, markOf(p), "stop");
      state.stopped = true; saveState(); return;
    }
    if (gross > 50 && pnlBp >= plan.lock_bp) {
      log("risk_exit", { kind: "lock", pnl_bp: pnlBp, plan });
      for (const p of positions.filter((x) => x.qty > 0)) await sellQty(p.symbol, p.qty, markOf(p), "lock");
      state.stopped = true; saveState(); return;
    }
    if (gross > 50 && state.trimmed && pnlBp <= plan.trim_bp - 7) {
      log("risk_exit", { kind: "trim_fade", pnl_bp: pnlBp, plan });
      for (const p of positions.filter((x) => x.qty > 0)) await sellQty(p.symbol, p.qty, markOf(p), "trim_fade");
      state.stopped = true; saveState(); return;
    }
    if (gross > 50 && !state.trimmed && pnlBp >= plan.trim_bp) {
      log("trim", { pnl_bp: pnlBp, plan });
      let soldQty = 0, wantQty = 0;
      for (const p of positions.filter((x) => x.qty > 0)) { wantQty += p.qty / 2; soldQty += await sellQty(p.symbol, p.qty / 2, markOf(p), "trim"); }
      // Latch trimmed only if the half-sale actually landed; otherwise retry
      // next tick instead of capping entries on a still-full position.
      if (wantQty > 0 && soldQty >= wantQty * 0.8) state.trimmed = true;
      saveState(); return;
    }
    if (state.stopped) return;

    // Trend gate from public Kraken hourly candles.
    const ohlc = await fetchJson(KRAKEN_OHLC);
    const rows = ohlc.data?.result?.XXBTZUSD;
    const closes = Array.isArray(rows) ? rows.map((r) => Number(r[4])) : [];
    const gate = trendGate(closes);
    const syntheticDry = args.dryRun && !key;
    log("trend", { open: gate.open, last: gate.last, ma4: gate.ma4, mom1h: gate.mom1h, mom4h: gate.mom4h, synthetic_dry: syntheticDry || undefined });
    const krakenOk = Number.isFinite(gate.last) && gate.last > 0;
    const hintOk = krakenOk && Math.abs(gate.last / leg.price_hint - 1) <= 0.25;
    const msToFlat = split.flatBy - now;

    // Fallback eligibility is time/count based only, so it can still protect
    // the fill count when Kraken fails or the hint sanity check trips.
    let fallback = null;
    if (split.id === 2 && state.prev_split_pnl_bp < 0 && msToFlat > 0 && msToFlat <= 6 * 3600e3) {
      fallback = { kind: "split2_half", targetGross: plan.gross / 2, entryClip: 500 };
    } else if ((state.ok_n || 0) < 14 && state.n < 40 && msToFlat > 0 && msToFlat <= 3 * 3600e3) {
      fallback = { kind: "late_fills", targetGross: 0.05, entryClip: 500 };
    }

    let targetGross = plan.gross;
    let entryClip = clipUsd;
    let entryPrice;
    let priceSource;
    if (syntheticDry) {
      entryPrice = hintOk ? gate.last : leg.price_hint;
      priceSource = hintOk ? "kraken" : "price_hint";
    } else if (gate.open && hintOk && msToFlat > 45 * 60e3) {
      // Normal entry: hint sanity and the >45min-to-flat rule apply here only.
      entryPrice = gate.last;
      priceSource = "kraken";
    } else if (fallback) {
      // Fallback entry: Kraken failure / hint deviation sizes qty from the
      // price hint instead of skipping the fill entirely.
      targetGross = fallback.targetGross;
      entryClip = fallback.entryClip;
      entryPrice = hintOk ? gate.last : leg.price_hint;
      priceSource = hintOk ? "kraken" : "price_hint";
      log("fallback_entry", { kind: fallback.kind, target_gross: targetGross, clip_usd: entryClip, price_source: priceSource, gate_open: gate.open, kraken_ok: krakenOk, hint_ok: hintOk, n: state.n });
    } else {
      if (!krakenOk) log("error", { where: "kraken", http: ohlc.status });
      else if (!hintOk) log("error", { where: "hint_sanity", last: gate.last, hint: leg.price_hint });
      else if (gate.open && msToFlat <= 45 * 60e3) log("entry_skip", { reason: "within_45m_of_flat", ms_to_flat: msToFlat, n: state.n });
      return; // gate closed (or no usable price) and no fallback: hold
    }

    if (openInfo.known && openInfo.ownCount > 0) { log("entry_skip", { reason: "own_orders_open", own_count: openInfo.ownCount, n: state.n }); return; }
    // After a trim the entry target is capped at half the plan gross, so
    // the trimmed half is never bought back on a later tick.
    if (state.trimmed) targetGross = Math.min(targetGross, plan.gross / 2);
    log("entry_plan", { target_gross: targetGross, clip_usd: entryClip, price: entryPrice, price_source: priceSource, trimmed: state.trimmed, gross: Math.round(gross), n: state.n });

    const targetUsd = targetGross * equity;
    if (gross >= targetUsd * 0.85) return;
    let placedUsd = 0;
    for (let i = 0; i < 6; i++) {
      const remainingUsd = targetUsd - gross - placedUsd;
      if (remainingUsd < 100) break;
      if (i > 0 && !args.dryRun) await sleep(4000);
      const usd = Math.min(entryClip, remainingUsd);
      const r = await placeOrder({ symbol: leg.symbol, side: "buy", qty: usd / entryPrice, reason: "entry" });
      if (!r.ok) break;
      placedUsd += usd;
      if (args.dryRun) break; // one representative dry order
    }
  }

  log("start", { slug: cfg.slug, split_plans: "s1 0.20/-25/+25/+40", poll_s: cfg.poll_s, once: args.once });
  for (;;) {
    let done = false;
    try { done = await tick(); } catch (err) { log("error", { where: "tick", message: String(err?.message ?? err) }); }
    if (done || args.once) break;
    await sleep((Number(cfg.poll_s) || 120) * 1000);
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main().catch((err) => { console.error(err); process.exit(1); });
}
