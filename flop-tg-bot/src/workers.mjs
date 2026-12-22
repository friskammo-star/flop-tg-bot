// src/workers.mjs: Multi-worker coordinator for 1 wallet:
// - claim worker (single or infinite rounds of N retries, default 20/round)
// - spend worker pool (1..5 parallel inference workers, each locks a unique miner, TXs serialized via txMutex)
// - recover worker (auto-finalize/refund when economic)
// - scanner worker (periodic GitHub HTML scrape)
// - autopilot (claim -> auto-detect short/csv/long spend -> recover -> repeat)
import { EventEmitter } from "node:events";
import * as sdk from "../../flop-agent/node_modules/@flop-labs/sdk/dist/index.js";
import { u8aToHex, hexToU8a } from "../../flop-agent/node_modules/@polkadot/util/index.js";
import {
  TESTNET_GENESIS,
  PROMPTS,
  dataPrompt,
  promptFor,
  cleanReply,
  formatFlop,
  parseFlop,
  minBig,
  maxBig,
  nextClaimNonce,
  nonceFloorFrom,
  chainCachingFetch,
  multiplierText,
  parseMinimumEscrow,
  WARM_UP,
  FOLLOW_UPS,
  LONG_BRIEF,
  turnGnEstimate,
  turnMessages,
  historyText,
  identityFromWire,
} from "../../flop-agent/lib.mjs";
import {
  MIN_SETTLED_FOR_FAUCET_UNLOCK,
  VOUCHER_PRICE_PER_GN,
  getStateDir,
} from "./config.mjs";
import { scrapeGithubMinersHtml, rankLiveMiners, chainConstants } from "./scanner.mjs";
import { join } from "node:path";

const FIXED = 10n ** 18n;
const GRANT_SEEN_RAW = parseFlop("1.9");
const CLAIM_TIMEOUT_MS = 120000;
const CLAIM_SPACING_SECONDS = 60;
const IP_COOLDOWN_SECONDS = 10;
const EMPTY_WAIT_SECONDS = 600;
const IP_CAP_WAIT_SECONDS = 1800;
const RATE_LIMIT_MIN_SECONDS = 300;
const RATE_LIMIT_MAX_SECONDS = 900;
const MAX_LOGS = 80;
const SETTLE_BLOCKS = 240n;
const MIN_INPUT_TOKENS = 2000;

const sleep = (ms, signal) =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });

const tsShort = () => new Date().toISOString().slice(11, 19);
const escHtml = (s) =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

/** Tracks miner addresses currently reserved by active parallel spend workers. */
export class MinerReservationSet {
  #inUse = new Map(); // address -> workerId
  reserve(address, workerId) {
    if (this.#inUse.has(address)) return false;
    this.#inUse.set(address, workerId);
    return true;
  }
  release(address, workerId) {
    if (this.#inUse.get(address) === workerId) this.#inUse.delete(address);
  }
  all() {
    return new Set(this.#inUse.keys());
  }
  get size() {
    return this.#inUse.size;
  }
}

export class WorkerManager extends EventEmitter {
  constructor(chainHub, settingsStore) {
    super();
    this.chain = chainHub;
    this.settings = settingsStore;
    this.minerLocks = new MinerReservationSet();
    this.lastScanSummary = null;
    this.lastRanked = null;
    this.spendCostlyStreak = 0;

    this.workers = {
      claim: this.#makeState("claim", "Claim Faucet"),
      spend: this.#makeState("spend", "Spend Pool"),
      recover: this.#makeState("recover", "Auto-Recover"),
      scanner: this.#makeState("scanner", "Miner Scanner"),
      autopilot: this.#makeState("autopilot", "Auto-Pilot"),
    };
    this.spendSlots = new Map(); // slotId -> { id, status, miner, model, channelId, mode, startedAt }
    this.controllers = new Map(); // key -> AbortController
  }

  #makeState(id, label) {
    return {
      id,
      label,
      running: false,
      status: "idle",
      startedAt: null,
      detail: "",
      stats: {},
      logs: [],
    };
  }

  log(workerId, msg) {
    const w = this.workers[workerId];
    if (!w) return;
    const line = `[${tsShort()}] ${msg}`;
    w.logs.push(line);
    if (w.logs.length > MAX_LOGS) w.logs.splice(0, w.logs.length - MAX_LOGS);
    this.emit("status", workerId, this.getWorkerSnapshot(workerId));
  }

  notify(kind, text) {
    this.emit("alert", { kind, text });
  }

  getWorkerSnapshot(id) {
    const w = this.workers[id];
    if (!w) return null;
    return {
      ...w,
      logs: [...w.logs],
      stats: { ...w.stats },
      slots: id === "spend" ? [...this.spendSlots.values()] : undefined,
    };
  }

  getAllSnapshots() {
    return Object.keys(this.workers).map((id) => this.getWorkerSnapshot(id));
  }

  stopWorker(id) {
    const ctrl = this.controllers.get(id);
    if (ctrl) ctrl.abort();
    const w = this.workers[id];
    if (w && w.running) {
      w.detail = "Stopping...";
      this.log(id, "Stop requested.");
    }
  }

  stopAll() {
    for (const id of Object.keys(this.workers)) this.stopWorker(id);
  }

  // ---------- 1) SCANNER WORKER ----------
  async runScanOnce() {
    const w = this.workers.scanner;
    w.status = "scanning";
    w.detail = "Scraping GitHub HTML...";
    this.log("scanner", "Refreshing miners from GitHub HTML...");
    const res = await scrapeGithubMinersHtml(this.chain.stateDir, (m) => this.log("scanner", m));
    this.lastScanSummary = { ...res, at: new Date().toISOString() };
    w.stats = { miners: res.count, probedReady: res.probedReady, lastScan: this.lastScanSummary.at };
    w.detail = `${res.count} miners (+${res.probedReady} new)`;
    w.status = w.running ? "waiting" : "idle";
    this.log("scanner", `Done: ${res.count} total miners cached.`);
    return res;
  }

  startScannerWorker() {
    const w = this.workers.scanner;
    if (w.running) return false;
    const ctrl = new AbortController();
    this.controllers.set("scanner", ctrl);
    w.running = true;
    w.startedAt = new Date().toISOString();
    w.status = "running";
    this.#loopScanner(ctrl.signal).catch((e) => {
      this.log("scanner", `Error: ${e.message}`);
    }).finally(() => {
      w.running = false;
      w.status = "idle";
      this.controllers.delete("scanner");
      this.emit("status", "scanner", this.getWorkerSnapshot("scanner"));
    });
    return true;
  }

  async #loopScanner(signal) {
    while (!signal.aborted) {
      try {
        await this.runScanOnce();
      } catch (e) {
        this.log("scanner", `Scan failed: ${String(e?.message ?? e).slice(0, 120)}`);
      }
      const waitMin = this.settings.get().scanIntervalMin;
      this.workers.scanner.detail = `Next scan in ${waitMin}m`;
      await sleep(waitMin * 60e3, signal);
    }
  }

  // ---------- 2) RECOVER WORKER ----------
  async runRecoverOnce({ send = true } = {}) {
    const w = this.workers.recover;
    const pending = this.chain.journal.getPending();
    if (pending.length === 0) {
      w.detail = "No pending channels";
      return [];
    }
    const results = [];
    for (const entry of pending) {
      try {
        const r = await this.chain.recoverChannel(entry, send);
        results.push({ channelId: entry.channelId, ...r });
        if (r.action === "done" && r.status === "settled") {
          this.log("recover", `Channel ${entry.channelId.slice(0, 10)}… confirmed PAID!`);
          this.notify("recover", `✅ Channel <code>${entry.channelId.slice(0, 12)}…</code> confirmed <b>PAID</b>!`);
        } else if (["timeout", "expireForceOpen"].includes(r.action)) {
          const amt = r.result?.refunded ? formatFlop(r.result.refunded, 4) : "?";
          this.log("recover", `Refunded ${amt} FLOP (${entry.channelId.slice(0, 10)}…)`);
          this.notify("recover", `💸 Refund berhasil: <b>${amt} FLOP</b>\nChannel: <code>${entry.channelId.slice(0, 12)}…</code>`);
        } else if (r.action === "finalize") {
          const paid = r.result?.minerPaid ? formatFlop(r.result.minerPaid, 4) : "?";
          this.log("recover", `Finalized ${paid} FLOP (${entry.channelId.slice(0, 10)}…)`);
          this.notify("recover", `✅ Payment finalized: <b>${paid} FLOP</b>\nChannel: <code>${entry.channelId.slice(0, 12)}…</code>`);
        } else if (r.action === "uneconomic") {
          entry.lastRecoverNote = `tunggu fee < ${formatFlop(r.amount, 2)} FLOP (fee kini ${formatFlop(r.fee, 2)})`;
          this.chain.journal.upsertChannel(entry);
          this.log("recover", `Skip refund ${entry.channelId.slice(0, 10)}…: fee ${formatFlop(r.fee, 4)} >= escrow ${formatFlop(r.amount, 4)}`);
        } else if (r.action === "wait") {
          const left = r.until && r.info?.block ? Number(r.until - r.info.block) : "?";
          entry.lastRecoverNote = `${r.info?.state ?? "?"} (${left} blok lagi)`;
          this.chain.journal.upsertChannel(entry);
          this.log("recover", `${entry.channelId.slice(0, 10)}… ${r.info?.state ?? "?"} (${left} blocks left)`);
        }
      } catch (e) {
        this.log("recover", `Error on ${entry.channelId.slice(0, 10)}…: ${String(e?.message ?? e).slice(0, 100)}`);
      }
    }
    w.stats = { pending: this.chain.journal.getPending().length, lastCheck: new Date().toISOString() };
    w.detail = `${w.stats.pending} pending`;
    return results;
  }

  startRecoverWorker() {
    const w = this.workers.recover;
    if (w.running) return false;
    const ctrl = new AbortController();
    this.controllers.set("recover", ctrl);
    w.running = true;
    w.startedAt = new Date().toISOString();
    w.status = "running";
    this.#loopRecover(ctrl.signal).catch((e) => {
      this.log("recover", `Error: ${e.message}`);
    }).finally(() => {
      w.running = false;
      w.status = "idle";
      this.controllers.delete("recover");
      this.emit("status", "recover", this.getWorkerSnapshot("recover"));
    });
    return true;
  }

  async #loopRecover(signal) {
    while (!signal.aborted) {
      await this.runRecoverOnce({ send: true });
      const waitMin = this.settings.get().recoverIntervalMin;
      await sleep(waitMin * 60e3, signal);
    }
  }

  // ---------- 3) CLAIM WORKER ----------
  startClaimWorker({ infinite = true } = {}) {
    const w = this.workers.claim;
    if (w.running) return false;
    const ctrl = new AbortController();
    this.controllers.set("claim", ctrl);
    w.running = true;
    w.startedAt = new Date().toISOString();
    w.status = "running";
    w.stats = { round: 0, attempt: 0, total: 0, queued: false };
    this.#runClaimLoop({ infinite, signal: ctrl.signal })
      .then((res) => {
        if (!res.ok && res.reason) {
          this.log("claim", `Stopped: ${res.reason}`);
          this.notify("claim", `⚠️ Claim worker berhenti: ${res.reason}`);
        }
      })
      .catch((e) => {
        this.log("claim", `Fatal error: ${String(e?.message ?? e).slice(0, 150)}`);
        this.notify("claim", `❌ Claim worker error: ${String(e?.message ?? e).slice(0, 150)}`);
      })
      .finally(() => {
        w.running = false;
        w.status = "idle";
        this.controllers.delete("claim");
        this.emit("status", "claim", this.getWorkerSnapshot("claim"));
      });
    return true;
  }

  async #runClaimLoop({ infinite = true, signal }) {
    const w = this.workers.claim;
    const s = this.settings.get();
    const retriesPerRound = infinite ? s.claimRetriesPerRound : 4;
    const pauseSec = s.claimRoundPauseSec;
    const addr = this.chain.wallet.address;

    const startBalance = (await this.chain.freeBalance().catch(() => 0n)) ?? 0n;
    const journal = this.chain.journal;
    let lastSent = /^\d+$/.test(String(journal.data.lastClaimNonce ?? "")) ? BigInt(journal.data.lastClaimNonce) : 0n;
    let nonce = journal.data.faucet?.nonce ?? nextClaimNonce(Date.now(), lastSent);
    let queued = false;
    const startedWithSaved = Boolean(journal.data.faucet);
    let total = 0;

    const sign = (message) => {
      const saved = journal.data.faucet;
      if (typeof saved?.signature === "string") return saved.signature;
      const signature = u8aToHex(this.chain.wallet.pair.sign(message));
      journal.data.faucet = { ...saved, signature };
      journal.save();
      return signature;
    };
    const forget = () => {
      journal.data.lastClaimNonce = String(nonce);
      journal.data.faucet = null;
      journal.save();
    };

    const claimKind = (r) => {
      if (r.success === true) return "ok";
      if (r.outcome === "unknown" && (r.reason === "grant_pending" || r.status === 202 || /grant still pending/i.test(String(r.error ?? "")))) return "queued";
      if (["agent_daily_cap", "daily_cap", "agent_spend_missing"].includes(r.reason)) return r.reason;
      if (r.status === 403 || /HTTP 403\b/.test(String(r.error ?? ""))) return "blocked";
      if (r.reason === "ip_daily_budget" || /ip_daily_budget/i.test(String(r.error ?? ""))) return "ipCap";
      if (r.status === 429 || /HTTP 429/.test(`${r.error ?? ""} ${r.reason ?? ""}`)) return "limited";
      if (r.reason === "transfer_failed" || r.reason === "transfer_preparation_failed") return "failed";
      if ((r.reason === "faucet_busy" || /faucet busy/i.test(String(r.error ?? ""))) && r.queue === "busy") return "full";
      if (r.reason === "faucet_busy" || /faucet busy/i.test(String(r.error ?? ""))) return "busy";
      if (r.reason === "low_balance" || /faucet is out of funds/i.test(String(r.error ?? ""))) return "empty";
      if (r.outcome === "refused" && r.status === undefined) return "noAnswer";
      if (r.outcome === "unknown") return "unclear";
      return "refused";
    };

    const waitFor = (kind, r) => {
      const after = Number(r.retryAfterSeconds);
      const valid = Number.isFinite(after) && after > 0;
      if (kind === "full") return valid ? Math.min(CLAIM_SPACING_SECONDS, Math.max(IP_COOLDOWN_SECONDS, Math.ceil(after))) : CLAIM_SPACING_SECONDS;
      if (kind === "empty") return valid ? Math.min(EMPTY_WAIT_SECONDS, Math.max(CLAIM_SPACING_SECONDS, Math.ceil(after))) : EMPTY_WAIT_SECONDS;
      if (kind === "limited") return valid ? Math.min(RATE_LIMIT_MAX_SECONDS, Math.max(RATE_LIMIT_MIN_SECONDS, Math.ceil(after))) : RATE_LIMIT_MIN_SECONDS;
      if (kind === "ipCap") return valid ? Math.ceil(after) + 5 : IP_CAP_WAIT_SECONDS;
      if (kind === "daily_cap") return valid ? Math.min(3600, Math.ceil(after) + 10) : 1800;
      return Math.min(300, Math.max(CLAIM_SPACING_SECONDS, valid ? Math.ceil(after) : 0));
    };

    const realFetch = globalThis.fetch;
    globalThis.fetch = chainCachingFetch(realFetch, 30 * 60e3, () => Date.now());
    try {
      const maxRounds = infinite ? Infinity : 1;
      for (let round = 1; round <= maxRounds && !signal.aborted; round++) {
        w.stats.round = round;
        for (let attempt = 1; attempt <= retriesPerRound && !signal.aborted; attempt++) {
          total++;
          w.stats.attempt = attempt;
          w.stats.total = total;
          w.detail = `R${round} ${attempt}/${retriesPerRound}${queued ? " (queued)" : ""}`;
          const kept = journal.data.faucet;
          journal.data.faucet = {
            nonce,
            at: new Date().toISOString(),
            ...(kept?.nonce === nonce && typeof kept.signature === "string" ? { signature: kept.signature } : {}),
          };
          journal.save();

          let r;
          try {
            r = await sdk.claimTestnetAgentFunds(addr, { nonce, sign, timeout: CLAIM_TIMEOUT_MS, retryBusy: true });
          } catch (e) {
            r = { success: false, outcome: "refused", error: String(e?.message ?? e) };
          }
          const kind = claimKind(r);

          if (kind === "ok") {
            forget();
            this.settings.update({ lastGrantAt: new Date().toISOString() });
            this.log("claim", `SUCCESS! +${r.amount ?? "?"} FLOP (tx ${r.txHash ?? "?"})`);
            this.notify("claim", `🎉 <b>Faucet Claim Berhasil!</b>\nJumlah: <b>+${escHtml(r.amount ?? "?")} FLOP</b>\nTx: <code>${escHtml(r.txHash ?? "?")}</code>`);
            return { ok: true, amount: r.amount, txHash: r.txHash };
          }

          if (kind === "queued") {
            queued = true;
            w.stats.queued = true;
          }

          if (queued || startedWithSaved || total % 10 === 0) {
            const nowBal = await this.chain.freeBalance().catch(() => null);
            if (nowBal !== null && nowBal - startBalance >= GRANT_SEEN_RAW) {
              const delta = formatFlop(nowBal - startBalance, 4);
              forget();
              this.settings.update({ lastGrantAt: new Date().toISOString() });
              this.log("claim", `SUCCESS! Grant landed in balance: +${delta} FLOP`);
              this.notify("claim", `🎉 <b>Faucet Grant Masuk!</b>\nBertambah: <b>+${escHtml(delta)} FLOP</b>\nSaldo: <b>${escHtml(formatFlop(nowBal, 4))} FLOP</b>`);
              return { ok: true, amount: delta };
            }
          }

          if (kind === "failed") {
            queued = false;
            w.stats.queued = false;
          }

          if ((r.status === 409 || r.reason === "nonce_reused") && !queued) {
            nonce = nextClaimNonce(Date.now(), nonceFloorFrom(r.error) ?? BigInt(nonce));
            this.log("claim", `Nonce raised -> ${nonce}`);
            attempt--;
            continue;
          }

          if (kind === "blocked") {
            if (r.reason !== undefined) forget();
            return { ok: false, reason: "Cloudflare HTTP 403 block" };
          }
          if (kind === "agent_daily_cap" || kind === "agent_spend_missing") {
            forget();
            return { ok: false, reason: kind === "agent_spend_missing" ? "Belum ada ≥ 0.425 FLOP settled sejak grant terakhir" : "Wallet sudah mencapai limit 24 jam (100 FLOP)" };
          }

          const waitSec = waitFor(kind, r);
          this.log("claim", `R${round} ${attempt}/${retriesPerRound}: ${kind} -> wait ${waitSec}s`);
          if (signal.aborted) break;
          await sleep(waitSec * 1000, signal);
          if (kind === "failed" || (kind === "busy" && !queued)) nonce = nextClaimNonce(Date.now(), BigInt(nonce));
        }
        if (infinite && !signal.aborted) {
          this.log("claim", `Round ${round} done. Pause ${pauseSec}s...`);
          await sleep(pauseSec * 1000, signal);
        }
      }
      return { ok: false, reason: signal.aborted ? "Dihentikan user" : "Batas percobaan selesai" };
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  // ---------- 4) PARALLEL SPEND WORKER POOL ----------
  startSpendPool({ mode = null, sessions = 1, parallel = null } = {}) {
    const w = this.workers.spend;
    if (w.running) return false;
    const s = this.settings.get();
    const useMode = mode ?? s.defaultSpendMode;
    const workersCount = Math.min(s.parallelWorkers, sessions, 5);
    const ctrl = new AbortController();
    this.controllers.set("spend", ctrl);
    w.running = true;
    w.startedAt = new Date().toISOString();
    w.status = "running";
    w.detail = `${workersCount}w · mode=${useMode} · target=${sessions}`;
    w.stats = { done: 0, failed: 0, target: sessions, mode: useMode, parallel: workersCount, spentFlop: "0.0000", totalGn: "0" };
    this.spendCostlyStreak = 0;

    this.#runSpendPool({ mode: useMode, sessions, workersCount, signal: ctrl.signal })
      .catch((e) => {
        this.log("spend", `Pool error: ${String(e?.message ?? e).slice(0, 150)}`);
        this.notify("spend", `❌ Spend pool error: ${String(e?.message ?? e).slice(0, 150)}`);
      })
      .finally(() => {
        w.running = false;
        w.status = "idle";
        this.spendSlots.clear();
        this.controllers.delete("spend");
        this.emit("status", "spend", this.getWorkerSnapshot("spend"));
      });
    return true;
  }

  async #runSpendPool({ mode, sessions, workersCount, signal }) {
    const w = this.workers.spend;
    let launched = 0;
    let totalSpent = 0n;
    let totalGn = 0n;

    const runSlot = async (slotNum) => {
      const slotId = `W${slotNum}`;
      this.spendSlots.set(slotId, { id: slotId, status: "starting", miner: "-", model: "-", channelId: null, mode });
      while (!signal.aborted) {
        if (this.spendCostlyStreak >= 2) {
          this.log("spend", `[${slotId}] Stopped: 2 consecutive costly failures.`);
          break;
        }
        if (launched >= sessions) break;
        const seq = ++launched;

        const r = await this.#executeSingleSpend({ slotId, seq, mode, signal });
        if (r.stopAll) {
          this.log("spend", `[${slotId}] Pool stopping: ${r.reason}`);
          this.notify("spend", `⚠️ Spend pool berhenti: ${r.reason}`);
          this.stopWorker("spend");
          break;
        }
        if (r.ok) {
          w.stats.done++;
          this.spendCostlyStreak = 0;
          totalSpent += r.escrow ?? 0n;
          totalGn += r.gn ?? 0n;
          w.stats.spentFlop = formatFlop(totalSpent, 4);
          w.stats.totalGn = totalGn.toString();
        } else if (r.countedFail) {
          w.stats.failed++;
          if (r.costly) this.spendCostlyStreak++;
        }
        if (launched < sessions && !signal.aborted) await sleep(5000, signal);
      }
      this.spendSlots.delete(slotId);
    };

    await Promise.all(Array.from({ length: workersCount }, (_, i) => runSlot(i + 1)));
    this.log("spend", `Pool finished: ${w.stats.done} ok, ${w.stats.failed} fail, spent ${w.stats.spentFlop} FLOP, ${w.stats.totalGn} G_n`);
    this.notify("spend", `📊 <b>Spend Pool Selesai</b>\nOK: <b>${w.stats.done}</b> | Gagal: <b>${w.stats.failed}</b>\nSpent: <b>${escHtml(w.stats.spentFlop)} FLOP</b> | Compute: <b>${escHtml(w.stats.totalGn)} G_n</b>`);
  }

  async #executeSingleSpend({ slotId, seq, mode, signal }) {
    const slot = this.spendSlots.get(slotId);
    const s = this.settings.get();
    const ceilingRaw = BigInt(s.maxFeeMultiplier) * FIXED;

    // Guardrail 1: Fee multiplier check
    const mult = await this.chain.feeMultiplierNow().catch(() => null);
    if (mult !== null && mult > ceilingRaw) {
      return { ok: false, stopAll: true, reason: `Fee multiplier ${multiplierText(mult)} > batas ${s.maxFeeMultiplier}x (ubah di Settings)` };
    }

    // Guardrail 2: Daily budget & balance reserve
    const summary = this.chain.journal.getSummary(s.lastGrantAt);
    const dailyCap = parseFlop(s.dailyBudget);
    const remaining = dailyCap > summary.spentToday ? dailyCap - summary.spentToday : 0n;
    const perSession = parseFlop(s.perSession);
    if (remaining < perSession) {
      return { ok: false, stopAll: true, reason: `Budget harian tercapai (${formatFlop(summary.spentToday, 4)} / ${s.dailyBudget} FLOP)` };
    }

    const fees = await this.chain.channelFeesNow().catch(() => null);
    const reserve = fees?.reserve ?? parseFlop("0.05");
    const bal = await this.chain.freeBalance().catch(() => 0n);
    const available = bal > reserve ? bal - reserve : 0n;
    if (available < perSession) {
      return { ok: false, stopAll: true, reason: `Saldo tidak cukup (${formatFlop(bal, 4)} FLOP, reserve fee ~${formatFlop(reserve, 4)} FLOP)` };
    }

    // Guardrail 3: Finality check
    const lag = await this.chain.finalityLag().catch(() => null);
    if (lag === null || lag > 30n) {
      this.log("spend", `[${slotId}] Finality lag ${lag ?? "?"}, waiting 20s...`);
      await sleep(20000, signal);
      return { ok: false, countedFail: false };
    }

    // Rank miners excluding ones already reserved by sibling parallel workers
    slot.status = "scanning";
    this.emit("status", "spend", this.getWorkerSnapshot("spend"));
    const exclude = this.minerLocks.all();
    const ranking = await rankLiveMiners(this.chain, { mode, remaining, available, excludeAddresses: exclude });
    this.lastRanked = { at: new Date().toISOString(), ok: ranking.ok, skipped: ranking.skipped };

    // Reserve first available miner atomically
    let chosen = null;
    for (const c of ranking.ok) {
      if (this.minerLocks.reserve(c.address, slotId)) {
        chosen = c;
        break;
      }
    }
    if (!chosen) {
      this.log("spend", `[${slotId}] No free usable miner right now (${ranking.skipped.length} skipped).`);
      return { ok: false, stopAll: true, reason: `Tidak ada miner bebas yang layak untuk mode ${mode} saat ini` };
    }

    const host = chosen.endpoint.replace(/^https:\/\//, "");
    slot.miner = host;
    slot.model = chosen.model;
    slot.status = "opening";
    this.log("spend", `[${slotId} #${seq}] Picked ${host} (${chosen.model}) · ${formatFlop(chosen.escrow, 4)} FLOP · mode=${mode}`);
    this.emit("status", "spend", this.getWorkerSnapshot("spend"));

    const entry = {
      id: `${Date.now()}-${slotId}-${seq}`,
      kind: mode === "long" ? "long" : "single",
      channelId: null,
      miner: chosen.address,
      endpoint: chosen.endpoint,
      model: chosen.model,
      escrow: chosen.escrow.toString(),
      status: "starting",
      createdAt: new Date().toISOString(),
    };

    try {
      if (mode === "long") {
        return await this.#runLongMultiTurn({ slotId, slot, chosen, entry, s, ceilingRaw, signal });
      }
      return await this.#runDirectSingle({ slotId, slot, chosen, entry, s, mode, catalog: ranking.catalog, ceilingRaw });
    } finally {
      this.minerLocks.release(chosen.address, slotId);
    }
  }

  async #runDirectSingle({ slotId, slot, chosen, entry, s, mode, catalog, ceilingRaw }) {
    const client = await this.chain.ensureClient();
    const maxTokens = mode === "short" ? 128 : s.maxTokens;
    let promptText = s.promptShort;
    if (mode === "csv") {
      const rate = chosen.capacity?.rate ?? 0n;
      const byRate = rate > 0n ? Number((rate * SETTLE_BLOCKS * 10n) / (30n * 13n)) - maxTokens : s.inputTokens;
      const tokens = Math.min(s.inputTokens, byRate);
      promptText = tokens >= MIN_INPUT_TOKENS
        ? dataPrompt("en", tokens, (Date.now() + Math.floor(Math.random() * 9999)) >>> 0)
        : PROMPTS.en[Math.floor(Math.random() * PROMPTS.en.length)];
    }

    try {
      // Serialize the open/TX phase using txMutex so parallel workers never collide on Substrate nonces.
      // Wait: runDirectSession both opens and waits for inference internally, so we hold txMutex
      // ONLY until onPrepared returns (no, submit happens inside runDirectSession right after onPrepared).
      // To prevent nonce collisions while still allowing parallel inference, we stagger opens by 1 tx slot
      // inside a small releaseable gate around onPrepared -> chain seen.
      let releaseOpenGate;
      const openGateDone = new Promise((res) => { releaseOpenGate = res; });
      let gateReleased = false;
      const safeRelease = () => {
        if (!gateReleased) { gateReleased = true; releaseOpenGate(); }
      };

      const sessionPromise = (async () => {
        return sdk.runDirectSession({
          api: client.api,
          signer: client.signer,
          miner: chosen.address,
          model: chosen.model,
          prompt: promptFor(chosen.model, promptText),
          maxFlop: chosen.escrow,
          maxTokens,
          maxDurationSeconds: 1200,
          via: "force",
          endpoint: chosen.endpoint,
          maxFeeMultiplierRaw: ceilingRaw,
          beforeOpen: async () => {
            const cap = await sdk.computeChannel.readMinerCapacity(client.api, chosen.address).catch(() => null);
            if (cap && cap.fits === false) throw Object.assign(new Error("capacity gone"), { capacityGone: true });
          },
          onPrepared: async (intent) => {
            entry.channelId = intent.channelId;
            entry.status = "prepared";
            entry.intent = intent;
            slot.channelId = intent.channelId;
            slot.status = "running";
            this.chain.journal.upsertChannel(entry);
            this.emit("status", "spend", this.getWorkerSnapshot("spend"));
            // Wait briefly for extrinsic broadcast before releasing TX mutex to next parallel worker
            setTimeout(safeRelease, 6000).unref?.();
          },
        }).finally(safeRelease);
      })();

      // Hold txMutex only during open broadcast window, then let inference run concurrently!
      this.chain.txMutex.run(() => Promise.race([openGateDone, sleep(25000)]));

      const res = await sessionPromise;
      entry.channelId ??= u8aToHex(res.channelId);
      entry.seenOnChain = true;
      entry.settleTx = res.settleTx;
      entry.reply = cleanReply(res.reply).slice(0, 400);
      entry.finishedAt = new Date().toISOString();

      let gn = 0n;
      if ("minerPaid" in res.settlement) {
        entry.status = "settled";
        entry.minerPaid = res.settlement.minerPaid.toString();
        entry.cooperative = res.settlement.cooperative === true;
        if (typeof res.settlement.aggregateGn === "bigint") {
          gn = res.settlement.aggregateGn;
          entry.aggregateGn = gn.toString();
        }
        delete entry.intent;
        this.chain.journal.upsertChannel(entry);
        const vouch = minBig(gn * VOUCHER_PRICE_PER_GN, chosen.escrow);
        this.log("spend", `[${slotId}] DONE ✓ paid ${formatFlop(res.settlement.minerPaid, 4)} FLOP · ${gn} G_n`);
        const replyPreview = entry.reply ? `\nReply: <i>${escHtml(entry.reply.slice(0, 120))}${entry.reply.length > 120 ? "…" : ""}</i>` : "";
        const txLine = entry.settleTx ? `\nSettle TX: <code>${escHtml(entry.settleTx)}</code>` : "";
        this.notify(
          "spend",
          `✅ <b>Sesi Settled</b> (${escHtml(slotId)} · ${escHtml(mode)})\nMiner: <code>${escHtml(slot.miner)}</code>\nEscrow: <b>${escHtml(formatFlop(chosen.escrow, 4))} FLOP</b> | Paid miner: <b>${escHtml(formatFlop(res.settlement.minerPaid, 4))} FLOP</b>\nCompute: <b>${escHtml(gn.toString())} G_n</b> (voucher ≈ <b>${escHtml(formatFlop(vouch, 6))}</b>)\nChannel: <code>${escHtml(entry.channelId)}</code>${txLine}${replyPreview}`
        );
        return { ok: true, escrow: chosen.escrow, gn };
      }
      entry.status = "settling";
      entry.challengeEnd = res.settlement.challengeEnd.toString();
      this.chain.journal.upsertChannel(entry);
      this.log("spend", `[${slotId}] Settling (challenge window until block ${entry.challengeEnd})`);
      this.notify("spend", `⏳ <b>Sesi Settling</b> (${escHtml(slotId)} · ${escHtml(mode)})\nMiner: <code>${escHtml(slot.miner)}</code>\nChallenge window sampai block <b>${escHtml(entry.challengeEnd)}</b>\nChannel: <code>${escHtml(entry.channelId)}</code>`);
      return { ok: true, escrow: chosen.escrow, gn: 0n };
    } catch (e) {
      const msg = String(e?.message ?? e).slice(0, 200);
      if (e?.capacityGone) {
        this.log("spend", `[${slotId}] Miner filled before open, nothing paid.`);
        return { ok: false, countedFail: false };
      }
      const named = parseMinimumEscrow(msg);
      if (named !== null) this.chain.rememberMinimum(chosen.address, named);
      if (/acknowledg\w* timed out/i.test(msg)) this.chain.rememberCooldown(chosen.address, chosen.endpoint);
      if (entry.channelId) {
        entry.status = "failed";
        entry.error = msg;
        this.chain.journal.upsertChannel(entry);
      }
      this.log("spend", `[${slotId}] FAIL: ${msg}`);
      this.notify("spend", `❌ <b>Sesi Gagal</b> (${escHtml(slotId)} · ${escHtml(mode)})\nMiner: <code>${escHtml(slot.miner)}</code>\nAlasan: ${escHtml(msg.slice(0, 160))}`);
      return { ok: false, countedFail: true, costly: Boolean(entry.channelId) };
    }
  }

  async #runLongMultiTurn({ slotId, slot, chosen, entry, s, ceilingRaw, signal }) {
    const client = await this.chain.ensureClient();
    const cc = sdk.computeChannel;
    const plan = chosen.long;
    const identity = identityFromWire(chosen.proof.identity, hexToU8a);
    const model = identity.requestedSlug;
    const consts = chainConstants(client.api);
    let session;
    try {
      session = await this.chain.txMutex.run(async () => {
        const submitter = new cc.FlopChainSubmitter(client.api, client.signer, true);
        const spendJournal = new cc.FileSpendJournal(
          join(this.chain.stateDir, "sessions"),
          TESTNET_GENESIS,
          submitter.payer,
          { payersRoot: join(this.chain.stateDir, "payers") }
        );
        await spendJournal.acquire();
        let prior;
        try {
          await spendJournal.clearTerminal();
          prior = BigInt(spendJournal.budgetDebit());
        } finally {
          await spendJournal.release();
        }
        const mirrored = new Proxy(spendJournal, {
          get: (target, prop) => {
            if (prop === "putChannel") {
              return async (record) => {
                await target.putChannel(record);
                if (!entry.channelId && record.state === "opening") {
                  entry.channelId = record.channel;
                  slot.channelId = record.channel;
                }
                if (record.channel === entry.channelId) {
                  if (record.state === "opening") entry.status = "prepared";
                  if (record.state === "open") { entry.seenOnChain = true; entry.endBlock = String(record.endBlock); }
                  this.chain.journal.upsertChannel(entry);
                }
              };
            }
            const v = Reflect.get(target, prop);
            return typeof v === "function" ? v.bind(target) : v;
          },
        });
        const windowSeconds = Number((plan.window * consts.blockMs + 999n) / 1000n);
        const rt = await cc.createLongSessionRuntime({
          api: client.api, endpoint: chosen.endpoint, miner: chosen.address, turnTimeoutSeconds: 300,
        });
        const sObj = await cc.LongSession.open({
          api: client.api, submitter, journal: mirrored, miner: chosen.address, endpoint: chosen.endpoint,
          modelIdentity: identity, windowSeconds, maxLockSeconds: windowSeconds + 5, maxTurns: plan.maxTurns,
          turnTimeoutSeconds: 300, maxChannelPlanck: plan.cap, topUpPlanck: "required",
          budgetPlanck: prior + plan.cap, enclaveKey: hexToU8a(chosen.proof.enclaveKey), runtime: rt,
          worstCaseTurnGn: () => plan.turnGn,
          ...(plan.minBinding ? { minChannelPlanck: plan.escrow } : {}),
          maxFeeMultiplierRaw: ceilingRaw,
        });
        return { sObj, rt };
      });
    } catch (e) {
      const msg = String(e?.message ?? e).slice(0, 180);
      this.log("spend", `[${slotId}] Multi-turn open failed: ${msg}`);
      return { ok: false, countedFail: true, costly: Boolean(entry.channelId) };
    }

    const { sObj, rt } = session;
    slot.status = "multi-turn";
    let agg = 0n;
    let turnsDone = 0;
    try {
      const env = (messages, maxTokens) => ({ version: "flop.chat-turn.v1", model, messages, max_tokens: maxTokens });
      const warm = await sObj.turn(env([{ role: "user", content: promptFor(model, WARM_UP.en) }], 64), { requestId: `${entry.id}-0` });
      agg += BigInt(warm.receipt.gN);
      turnsDone++;

      const tableQ = promptFor(model, `${dataPrompt("en", plan.table, Date.now() >>> 0)}\n\n${LONG_BRIEF.en}`);
      let table = null;
      const pairs = [];
      for (let k = 1; k <= plan.turns && !signal.aborted; k++) {
        const q = table === null ? tableQ : promptFor(model, `${FOLLOW_UPS.en[(k - 2) % FOLLOW_UPS.en.length]} ${LONG_BRIEF.en}`);
        const msgs = table === null ? [{ role: "user", content: q }] : turnMessages({
          table, pairs, question: q, budgetTokens: plan.context - 256 - 1500, tokensOf: (t) => Math.ceil(Buffer.byteLength(t) * 0.7) + 8,
        }).messages;
        const turnRes = await sObj.turn(env(msgs, 256), { requestId: `${entry.id}-${k}` });
        const gn = BigInt(turnRes.receipt.gN);
        agg += gn;
        turnsDone++;
        const ans = historyText(new TextDecoder().decode(cc.decodeTextTurnOutput(turnRes.receipt.output)));
        if (table === null) table = { question: q, answer: ans };
        else pairs.push({ question: q, answer: ans });
        entry.turns = turnsDone;
        entry.aggregateGn = agg.toString();
        this.chain.journal.upsertChannel(entry);
        this.log("spend", `[${slotId}] Turn ${k}/${plan.turns} ✓ ${gn} G_n (total ${agg})`);
      }

      const report = await this.chain.txMutex.run(() => sObj.close());
      const rec = report?.channels?.find((c) => c.channel === entry.channelId);
      if (rec?.state === "closed" && turnsDone > 0) {
        entry.status = "settled";
        entry.minerPaid = entry.escrow;
        entry.finishedAt = new Date().toISOString();
        this.chain.journal.upsertChannel(entry);
        this.notify("spend", `✅ <b>Multi-Turn Selesai</b> (${escHtml(slotId)})\nMiner: <code>${escHtml(slot.miner)}</code>\nTurns: <b>${turnsDone - 1}</b> | Compute: <b>${escHtml(agg.toString())} G_n</b>\nChannel: <code>${escHtml(entry.channelId)}</code>`);
        return { ok: true, escrow: BigInt(entry.escrow), gn: agg };
      }
      entry.status = "failed";
      this.chain.journal.upsertChannel(entry);
      return { ok: false, countedFail: true, costly: true };
    } catch (e) {
      await this.chain.txMutex.run(() => sObj.close()).catch(() => {});
      const msg = String(e?.message ?? e).slice(0, 180);
      entry.status = "failed";
      entry.error = msg;
      this.chain.journal.upsertChannel(entry);
      this.chain.rememberCooldown(chosen.address, chosen.endpoint);
      this.notify("spend", `❌ <b>Multi-Turn Gagal</b> (${escHtml(slotId)}): ${escHtml(msg)}`);
      return { ok: false, countedFail: true, costly: true };
    }
  }

  // ---------- 5) AUTO-PILOT ----------
  startAutopilot() {
    const w = this.workers.autopilot;
    if (w.running) return false;
    const ctrl = new AbortController();
    this.controllers.set("autopilot", ctrl);
    w.running = true;
    w.startedAt = new Date().toISOString();
    w.status = "running";
    this.#loopAutopilot(ctrl.signal).catch((e) => {
      this.log("autopilot", `Error: ${String(e?.message ?? e).slice(0, 150)}`);
    }).finally(() => {
      w.running = false;
      w.status = "idle";
      this.controllers.delete("autopilot");
      this.emit("status", "autopilot", this.getWorkerSnapshot("autopilot"));
    });
    return true;
  }

  async #loopAutopilot(signal) {
    const w = this.workers.autopilot;
    while (!signal.aborted) {
      const s = this.settings.get();
      // Step 1: recover pending
      await this.runRecoverOnce({ send: true });

      // Step 2: check balance & faucet unlock status
      const bal = await this.chain.freeBalance().catch(() => 0n);
      const summary = this.chain.journal.getSummary(s.lastGrantAt);
      const minNeeded = parseFlop(s.perSession) + parseFlop("1.0");
      const faucetUnlocked = summary.paidSinceGrant >= MIN_SETTLED_FOR_FAUCET_UNLOCK;

      if (faucetUnlocked && bal < parseFlop("8")) {
        w.detail = "Claiming faucet grant...";
        this.log("autopilot", "Eligible for faucet grant & balance low -> starting claim worker.");
        if (!this.workers.claim.running) {
          this.startClaimWorker({ infinite: true });
          while (this.workers.claim.running && !signal.aborted) await sleep(5000, signal);
        }
        continue;
      }

      if (bal < minNeeded) {
        w.detail = "Waiting for funds / faucet...";
        this.log("autopilot", `Balance low (${formatFlop(bal, 4)} FLOP); trying claim worker.`);
        if (!this.workers.claim.running) this.startClaimWorker({ infinite: true });
        await sleep(30000, signal);
        continue;
      }

      // Step 3: Auto-detect mode! Short prompt first if not yet unlocked for faucet, else user's configured mode.
      const mode = faucetUnlocked ? s.defaultSpendMode : "short";
      w.detail = `Spending (mode=${mode})...`;
      this.log("autopilot", `Running spend cycle: mode=${mode}, balance=${formatFlop(bal, 4)} FLOP`);
      if (!this.workers.spend.running) {
        this.startSpendPool({ mode, sessions: faucetUnlocked ? s.parallelWorkers : 1 });
        while (this.workers.spend.running && !signal.aborted) await sleep(5000, signal);
      }

      if (this.spendCostlyStreak >= 2) {
        this.log("autopilot", "Stopping Auto-Pilot: 2 consecutive costly failures.");
        this.notify("autopilot", "🛑 <b>Auto-Pilot berhenti otomatis</b> karena 2x sesi gagal beruntun (<i>costly fail</i>).");
        break;
      }

      w.detail = "Cooldown 60s before next cycle...";
      await sleep(60000, signal);
    }
  }
}
