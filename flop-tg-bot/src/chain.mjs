// src/chain.mjs: Shared RPC connection with fallback, async TX nonce mutex,
// centralized single-wallet journal store, cooldowns, and miner minimums.
import { readFileSync, existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import * as sdk from "../../flop-agent/node_modules/@flop-labs/sdk/dist/index.js";
import {
  TESTNET_GENESIS,
  formatFlop,
  parseFlop,
  maxBig,
  minBig,
  recoveryAction,
} from "../../flop-agent/lib.mjs";
import { RPC_PRESETS, writeJsonAtomic, getStateDir } from "./config.mjs";

function serverOf(endpoint) {
  let host;
  try { host = new URL(endpoint).hostname.toLowerCase(); } catch { return null; }
  const named = /(\d{1,3}-\d{1,3}-\d{1,3}-\d{1,3})\.(?:sslip|nip)\.io$/.exec(host);
  if (named) return `server:${named[1]}`;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return `server:${host.replaceAll(".", "-")}`;
  return null;
}

const SESSION_SECONDS = 1200;
const FIXED = 10n ** 18n;
const FEE_RESERVE = parseFlop("0.03");
const YOUNG_MS = 10 * 60e3;
const MINER_COOLDOWN_MS = 6 * 3600e3;
const MINIMUM_MEMORY_MS = 24 * 3600e3;
const FLOPSCAN = "https://testnet.flopscan.io";

/** Async FIFO mutex to serialize all on-chain write TXs (prevents Substrate nonce collisions). */
export class AsyncMutex {
  #queue = Promise.resolve();
  #active = 0;

  run(fn) {
    this.#active++;
    const next = this.#queue.then(fn, fn);
    this.#queue = next.then(() => undefined, () => undefined);
    return next.finally(() => {
      this.#active--;
    });
  }

  get busy() {
    return this.#active > 0;
  }

  get pendingCount() {
    return this.#active;
  }
}

/** Centralized atomic journal store compatible with kfa.mjs journal-<address>.json */
export class JournalStore {
  constructor(address, stateDir = getStateDir()) {
    this.address = address;
    this.stateDir = stateDir;
    this.file = join(stateDir, `journal-${address}.json`);
    this.data = existsSync(this.file)
      ? JSON.parse(readFileSync(this.file, "utf8"))
      : { version: 1, address, channels: [], faucet: null };
  }

  reload() {
    if (existsSync(this.file)) {
      this.data = JSON.parse(readFileSync(this.file, "utf8"));
    }
    return this.data;
  }

  save() {
    writeJsonAtomic(this.file, this.data);
  }

  upsertChannel(entry) {
    const i = this.data.channels.findIndex((c) => c.id === entry.id);
    if (i === -1) this.data.channels.push(entry);
    else this.data.channels[i] = entry;
    this.save();
  }

  getPending() {
    return this.data.channels.filter((c) => c.channelId && ["prepared", "failed", "settling"].includes(c.status));
  }

  getSummary(lastGrantAtIso = null) {
    const settled = this.data.channels.filter((c) => c.status === "settled");
    const settling = this.data.channels.filter((c) => c.status === "settling");
    const pending = this.getPending();
    const totalSpent = settled.reduce((s, c) => s + BigInt(c.escrow ?? 0), 0n);
    const totalMinerPaid = settled.reduce((s, c) => s + BigInt(c.minerPaid ?? 0), 0n);
    const totalGn = settled.reduce((s, c) => s + (/^\d+$/.test(String(c.aggregateGn ?? "")) ? BigInt(c.aggregateGn) : 0n), 0n);
    const totalVouchers = settled.reduce((s, c) => {
      if (!/^\d+$/.test(String(c.aggregateGn ?? ""))) return s;
      const gn = BigInt(c.aggregateGn);
      const esc = BigInt(c.escrow ?? 0);
      return s + minBig(gn * 20000000000n, esc);
    }, 0n);

    // Spent today (UTC)
    const todayPrefix = new Date().toISOString().slice(0, 10);
    const spentToday = settled
      .filter((c) => String(c.finishedAt ?? c.createdAt ?? "").startsWith(todayPrefix))
      .reduce((s, c) => s + BigInt(c.escrow ?? 0), 0n);

    // Settled minerPaid since last grant (for auto-detect faucet unlock)
    const sinceMs = lastGrantAtIso ? Date.parse(lastGrantAtIso) : 0;
    const paidSinceGrant = settled
      .filter((c) => {
        const t = Date.parse(c.finishedAt ?? c.createdAt ?? "");
        return Number.isFinite(t) && t >= sinceMs;
      })
      .reduce((s, c) => s + BigInt(c.minerPaid ?? 0), 0n);

    return {
      settledCount: settled.length,
      settlingCount: settling.length,
      pendingCount: pending.length,
      totalSpent,
      totalMinerPaid,
      totalGn,
      totalVouchers,
      spentToday,
      paidSinceGrant,
      pending,
    };
  }
}

/** Manages shared RPC client, wallet lock file, cooldowns, minimums, and TX mutex. */
export class ChainHub {
  constructor(wallet, settingsStore, stateDir = getStateDir()) {
    this.wallet = wallet;
    this.settings = settingsStore;
    this.stateDir = stateDir;
    this.journal = new JournalStore(wallet.address, stateDir);
    this.txMutex = new AsyncMutex();
    this.client = null;
    this.activeRpc = null;
    this.lockFile = join(stateDir, `lock-${wallet.address}.json`);
    this.cooldownFile = join(stateDir, "miner-cooldown.json");
    this.minimumsFile = join(stateDir, "miner-minimums.json");
    this.#silenceRpcNoise();
  }

  #silenceRpcNoise() {
    if (process.env.KFA_DEBUG !== undefined) return;
    const origErr = console.error;
    const origWarn = console.warn;
    const isNoise = (args) => args.length >= 2
      && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(String(args[0]))
      && /^\s*(API-WS|RPC-CORE):$/.test(String(args[1]));
    console.error = (...args) => { if (!isNoise(args)) origErr(...args); };
    console.warn = (...args) => { if (!isNoise(args)) origWarn(...args); };
  }

  acquireLock() {
    if (existsSync(this.lockFile)) {
      try {
        const held = JSON.parse(readFileSync(this.lockFile, "utf8"));
        if (held.pid && held.pid !== process.pid) {
          let alive = false;
          try { process.kill(held.pid, 0); alive = true; } catch (e) { alive = e?.code === "EPERM"; }
          if (alive) throw new Error(`Another kfa process holds wallet lock (${held.command}, PID ${held.pid})`);
        }
      } catch (e) {
        if (String(e.message).includes("holds wallet lock")) throw e;
      }
    }
    writeJsonAtomic(this.lockFile, { pid: process.pid, command: "flop-tg-bot", at: new Date().toISOString() });
  }

  releaseLock() {
    try {
      if (existsSync(this.lockFile) && JSON.parse(readFileSync(this.lockFile, "utf8")).pid === process.pid) {
        unlinkSync(this.lockFile);
      }
    } catch { /* ignore */ }
  }

  async switchWallet(newWallet) {
    this.releaseLock();
    await this.disconnect();
    this.wallet = newWallet;
    this.journal = new JournalStore(newWallet.address, this.stateDir);
    this.lockFile = join(this.stateDir, `lock-${newWallet.address}.json`);
    this.acquireLock();
  }

  rpcCandidates() {
    const preferred = this.settings.get().rpc;
    return [preferred, ...RPC_PRESETS.filter((u) => u !== preferred)];
  }

  async ensureClient() {
    if (this.client?.api?.isConnected) return this.client;
    if (this.client) await this.client.disconnect().catch(() => {});
    let lastErr;
    for (const rpc of this.rpcCandidates()) {
      try {
        const client = await sdk.FlopClient.createWithKeypair(rpc, this.wallet.pair, {
          expectedGenesisHash: TESTNET_GENESIS,
        });
        this.client = client;
        this.activeRpc = rpc;
        return client;
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr ?? new Error("Could not connect to any FLOP RPC endpoint");
  }

  async disconnect() {
    if (this.client) {
      await this.client.disconnect().catch(() => {});
      this.client = null;
      this.activeRpc = null;
    }
  }

  async freeBalance() {
    const client = await this.ensureClient();
    const acc = await client.api.query.system.account(this.wallet.address);
    const free = BigInt(acc.data.free.toString());
    const frozen = acc.data.frozen === undefined ? 0n : BigInt(acc.data.frozen.toString());
    return free > frozen ? free - frozen : 0n;
  }

  async fetchBalancesForAddresses(addresses) {
    const out = new Map();
    const uniq = [...new Set(addresses.filter(Boolean))];
    if (uniq.length === 0) return out;
    const client = await this.ensureClient();
    const accounts = await client.api.query.system.account.multi(uniq);
    for (let i = 0; i < uniq.length; i++) {
      try {
        const acc = accounts[i];
        const free = BigInt(acc.data.free.toString());
        const frozen = acc.data.frozen === undefined ? 0n : BigInt(acc.data.frozen.toString());
        out.set(uniq[i], free > frozen ? free - frozen : 0n);
      } catch {
        out.set(uniq[i], null);
      }
    }
    return out;
  }

  async feeMultiplierNow() {
    const client = await this.ensureClient();
    try {
      const raw = await client.api.query.transactionPayment.nextFeeMultiplier();
      const value = BigInt(raw.toString());
      return value > 0n ? value : null;
    } catch {
      return null;
    }
  }

  async channelFeesNow() {
    const client = await this.ensureClient();
    const price = async (tx) => {
      const info = await tx.paymentInfo(this.wallet.address);
      const fee = BigInt(info.partialFee.toString());
      return fee > 0n ? fee : null;
    };
    try {
      const cc = client.api.tx.computeChannel;
      const zero = new Uint8Array(32);
      const sla = { max_turns: 1, max_duration: SESSION_SECONDS, reattest_every: 1 };
      const open = await price(cc.forceOpen(this.wallet.address, zero, zero, zero, 0, zero, sla, FIXED, 1));
      const refund = await price(cc.timeout(zero));
      if (open !== null && refund !== null) return { open, refund, reserve: maxBig(FEE_RESERVE, open + refund) };
    } catch { /* fallback below */ }
    try {
      const info = await client.api.tx.system.remark(new Uint8Array(400)).paymentInfo(this.wallet.address);
      const base = BigInt(info.partialFee.toString());
      const open = base * 5n;
      const refund = base * 8n;
      return { open, refund, reserve: maxBig(FEE_RESERVE, open + refund) };
    } catch {
      return null;
    }
  }

  async finalityLag() {
    const client = await this.ensureClient();
    const [best, finalizedHash] = await Promise.all([
      client.api.rpc.chain.getHeader(),
      client.api.rpc.chain.getFinalizedHead(),
    ]);
    const finalized = await client.api.rpc.chain.getHeader(finalizedHash);
    return BigInt(best.number.toString()) - BigInt(finalized.number.toString());
  }

  async inspectChannel(channelId, { deadlines = true } = {}) {
    const client = await this.ensureClient();
    const api = client.api;
    const head = await api.rpc.chain.getFinalizedHead();
    const [at, header] = await Promise.all([api.at(head), api.rpc.chain.getHeader(head)]);
    const block = BigInt(header.number.toString());
    const raw = await at.query.computeChannel.channels(channelId);
    if (raw.isNone) return { block, state: null, end: 0n, ackDeadline: null, challengeEnd: null };
    const ch = raw.unwrap();
    const state = ch.state.type;
    const openedAt = BigInt(ch.openedAt.toString());
    const end = openedAt + BigInt(ch.sla.maxDuration.toString());
    let ackDeadline = null;
    let challengeEnd = null;
    if (state === "Settling") challengeEnd = BigInt(ch.state.asSettling.challengeEnd.toString());
    if (state === "PendingAck" && deadlines) {
      try {
        const opened = await api.at(await api.rpc.chain.getBlockHash(openedAt));
        for (const { event } of await opened.query.system.events()) {
          if (event.section === "computeChannel" && event.method === "ForceOpenRequested"
            && event.data.channelId.toHex() === channelId) {
            ackDeadline = BigInt(event.data.ackDeadline.toString());
          }
        }
      } catch {
        ackDeadline = null;
      }
    }
    return { block, state, end, ackDeadline, challengeEnd };
  }

  async refundFeeNow(action) {
    const client = await this.ensureClient();
    try {
      const zero = new Uint8Array(32);
      const call = action === "expireForceOpen"
        ? client.api.tx.computeChannel.expireForceOpen(zero)
        : client.api.tx.computeChannel.timeout(zero);
      const fee = BigInt((await call.paymentInfo(this.wallet.address)).partialFee.toString());
      return fee > 0n ? fee : null;
    } catch {
      return null;
    }
  }

  async channelOutcomeFlopscan(entry) {
    const closed = (x) => (["PAID", "REFUNDED"].includes(x?.paymentStatus) ? x : null);
    try {
      const r = await fetch(`${FLOPSCAN}/api/compute-channels/${entry.channelId}`, { signal: AbortSignal.timeout(10000) });
      if (r.ok) {
        const own = closed(await r.json());
        if (own) {
          const gn = /^\d+$/.test(String(own.aggregateGn ?? "")) ? BigInt(own.aggregateGn) : null;
          return { paid: own.paymentStatus === "PAID", minerPaid: own.minerPaid ?? null, status: own.paymentStatus, gn };
        }
      }
    } catch { /* ignore */ }
    try {
      const r = await fetch(`${FLOPSCAN}/api/miners/${entry.miner}`, { signal: AbortSignal.timeout(10000) });
      if (r.ok) {
        const rec = await r.json();
        const hit = closed((rec?.work?.recentSessions ?? []).find((x) => String(x.channelId).toLowerCase() === entry.channelId.toLowerCase()));
        if (hit) {
          const gn = /^\d+$/.test(String(hit.aggregateGn ?? "")) ? BigInt(hit.aggregateGn) : null;
          return { paid: hit.paymentStatus === "PAID", minerPaid: hit.minerPaid ?? null, status: hit.paymentStatus, gn };
        }
      }
    } catch { /* ignore */ }
    return null;
  }

  async recoverChannel(entry, send = false) {
    const info = await this.inspectChannel(entry.channelId);
    if (info.state !== null && entry.seenOnChain !== true) {
      entry.seenOnChain = true;
      this.journal.upsertChannel(entry);
    }
    const young = entry.seenOnChain !== true && Date.now() - Date.parse(entry.createdAt ?? "") < YOUNG_MS;
    const plan = recoveryAction({ ...info, young });

    if (plan.action === "done") {
      entry.status = entry.status === "settling" ? "settled" : "closed";
      const outcome = await this.channelOutcomeFlopscan(entry);
      if (outcome?.paid) {
        entry.status = "settled";
        if (outcome.minerPaid) entry.minerPaid = String(outcome.minerPaid);
        if (outcome.gn !== null) entry.aggregateGn = outcome.gn.toString();
      } else if (outcome?.status === "REFUNDED") {
        entry.status = "refunded";
      } else if (entry.paymentPending && outcome === null) {
        entry.outcomeUnknown = true;
      }
      entry.closedAt = new Date().toISOString();
      delete entry.intent;
      this.journal.upsertChannel(entry);
      return { action: "done", status: entry.status, info, outcome };
    }

    if (send && ["timeout", "expireForceOpen", "finalize"].includes(plan.action)) {
      if (plan.action !== "finalize") {
        const fee = await this.refundFeeNow(plan.action);
        const amount = BigInt(entry.escrow ?? 0);
        if (fee !== null && fee >= amount) {
          return { action: "uneconomic", fee, amount, info };
        }
      }
      const res = await this.txMutex.run(async () => {
        const client = await this.ensureClient();
        const cc = sdk.computeChannel;
        const chain = new cc.ComputeChannelChainClient(new cc.FlopChainSubmitter(client.api, client.signer, true));
        const { hexToU8a } = await import("../../flop-agent/node_modules/@polkadot/util/index.js");
        const id = hexToU8a(entry.channelId);
        if (plan.action === "timeout") return chain.timeout(id);
        if (plan.action === "expireForceOpen") return chain.expireForceOpen(id);
        return chain.finalize(id);
      });
      if (plan.action === "finalize") {
        entry.status = "settled";
        entry.minerPaid = res.minerPaid.toString();
        entry.finalizeTx = String(res.txHash);
      } else {
        entry.status = "refunded";
        entry.refunded = res.refunded.toString();
        entry.refundTx = String(res.txHash);
      }
      entry.closedAt = new Date().toISOString();
      delete entry.intent;
      this.journal.upsertChannel(entry);
      return { action: plan.action, status: entry.status, result: res, info };
    }

    return { action: plan.action, until: plan.until ?? null, info };
  }

  loadCooldowns() {
    try {
      const raw = JSON.parse(readFileSync(this.cooldownFile, "utf8"));
      const out = new Map();
      for (const [k, until] of Object.entries(raw)) {
        if (Number(until) > Date.now()) out.set(k, Number(until));
      }
      return out;
    } catch {
      return new Map();
    }
  }

  rememberCooldown(address, endpoint, durationMs = MINER_COOLDOWN_MS) {
    const live = this.loadCooldowns();
    live.set(address, Date.now() + durationMs);
    const srv = endpoint ? serverOf(endpoint) : null;
    if (srv) live.set(srv, Date.now() + durationMs);
    writeJsonAtomic(this.cooldownFile, Object.fromEntries(live));
  }

  loadMinimums() {
    try {
      const raw = JSON.parse(readFileSync(this.minimumsFile, "utf8"));
      const out = {};
      for (const [addr, v] of Object.entries(raw)) {
        if (Date.now() - Number(v.at) < MINIMUM_MEMORY_MS) out[addr] = BigInt(v.min);
      }
      return out;
    } catch {
      return {};
    }
  }

  rememberMinimum(address, min) {
    let raw = {};
    try { raw = JSON.parse(readFileSync(this.minimumsFile, "utf8")); } catch { raw = {}; }
    raw[address] = { min: min.toString(), at: Date.now() };
    writeJsonAtomic(this.minimumsFile, raw);
  }

  formatSnapshot(summary) {
    return {
      ...summary,
      totalSpentText: formatFlop(summary.totalSpent, 4),
      totalMinerPaidText: formatFlop(summary.totalMinerPaid, 4),
      totalVouchersText: formatFlop(summary.totalVouchers, 6),
      spentTodayText: formatFlop(summary.spentToday, 4),
      paidSinceGrantText: formatFlop(summary.paidSinceGrant, 4),
    };
  }
}
