// End-to-end flows of kfa.mjs against a simulated chain, explorer, miners and SDK (no network).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, statSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { Keyring } from "@polkadot/keyring";
import { cryptoWaitReady, decodeAddress } from "@polkadot/util-crypto";
import { u8aToHex, hexToU8a } from "@polkadot/util";
import { deps, main, VERSION, inputTokensFor } from "../kfa.mjs";
import { TESTNET_GENESIS, parseFlop } from "../lib.mjs";

await cryptoWaitReady();
const original = { ...deps };
const PASSWORD = "test-password-123";
const agent = new Keyring({ type: "ed25519", ss58Format: 42 }).addFromUri("//KfaTestAgent");
const third = new Keyring({ type: "sr25519", ss58Format: 42 }).addFromUri("//KfaThirdMiner").address;

const GOOD = { address: "5FNcP6DJeVoxipbzDsv77sHPQQnB93JcRK4yWnA4857pnJhU", endpoint: "https://miner08.95-216-35-23.sslip.io" };
const SECOND = { address: "5CLZPDADxCbkvpVnYRb4yCQ5KX7VbzCeqnGZyHwruzB4YTjF", endpoint: "https://miner02.95-216-35-23.sslip.io" };
const DEAD = { address: "5FkEZn3AVi7GMmD9qXqofzhWcjKHhbm2HBqHL3mZBKAbyu5M", endpoint: "https://edge-15.f.tensormesh.app" };
const WRONG = { address: "5Gn8Qn3BtPfBBjhzB4cCc1VqiRbjSi1Tt2Kc7bFaJKsWeEBe", endpoint: "https://miner.oblikhan.dev" };
const THIRD = { address: third, endpoint: "https://third.example.org" };
const FLAKY = { address: "5C7nvF6TaV6gppn4h3qWrhSUH6HitQotZvNVU7dX3e4FoPHk", endpoint: "https://pc1-flop.a8journey.com" };
const PRICEY = { address: "5CcjwftVMgWxdJV8Bfv5jPpVcuXyLFUgvAxibPnpDDxVjUbx", endpoint: "https://pc2-flop.a8journey.com" };
const OPEN_FEE = parseFlop("0.0084");

function world({ github = null, sessions = [], faucet = [], flopscanDown = false, long = {} } = {}) {
  const clock = { ms: Date.parse("2026-11-30T15:00:00Z") };
  const chain = { block: 461000n, lag: 0n, lagUntil: null, settleAt: null, channels: new Map(), events: new Map(), balance: parseFlop("2") };
  const net = { flopscanDown, extra: new Map() };
  const calls = [];
  const bare = (address) => u8aToHex(decodeAddress(address)).slice(2);
  const paid = (minutesAgo, escrow = "50000000000000000") => ({ paymentStatus: "PAID", status: "settled", escrow, openedAt: clock.ms - (minutesAgo + 3) * 60e3, updatedAt: clock.ms - minutesAgo * 60e3, agent: `agent${minutesAgo}` });
  const refunded = (minutesAgo) => ({ paymentStatus: "REFUNDED", status: "timedout", escrow: "50000000000000000", openedAt: clock.ms - (minutesAgo + 24) * 60e3, updatedAt: clock.ms - minutesAgo * 60e3 });
  const record = (paidCount, inFlight, refundedCount = 0, escrow = undefined) => ({
    isActive: true, blacklisted: false, availability: "available", calibration: { leaseState: "active" }, workerBuild: { version: "0.1.544" },
    work: {
      settled: 10, inFlight,
      recentSessions: [...Array.from({ length: paidCount }, (_, i) => paid(5 + i * 10, escrow)), ...Array.from({ length: refundedCount }, (_, i) => refunded(8 + i * 10))],
    },
  });
  const flopscan = new Map([
    [GOOD.address, () => record(3, 1)],
    [SECOND.address, () => record(5, 8)],
    [DEAD.address, () => record(0, 0)],
    [WRONG.address, () => record(4, 1)],
    [THIRD.address, () => record(2, 2)],
    [FLAKY.address, () => record(2, 0, 3)],
    [PRICEY.address, () => record(3, 0, 0, "900000000000000000")],
  ]);
  const proofs = new Map([
    [GOOD.endpoint, () => ({ account: GOOD.address })],
    [SECOND.endpoint, () => ({ account: SECOND.address })],
    [WRONG.endpoint, () => ({ account: GOOD.address })],
    [THIRD.endpoint, () => ({ account: THIRD.address })],
    [FLAKY.endpoint, () => ({ account: FLAKY.address })],
    [PRICEY.endpoint, () => ({ account: PRICEY.address })],
    [DEAD.endpoint, () => ({ account: DEAD.address })],
  ]);
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const visible = (x) => (x.visibleAt ?? 0) <= clock.ms; // FLOPScan can show a settlement a little later
  const fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith("https://testnet.flopscan.io/api/compute-channels/")) {
      if (net.flopscanDown) return json({ error: "Era-T reader unavailable" }, 503);
      const id = u.split("/").pop();
      for (const list of net.extra.values()) {
        const hit = list.find((x) => x.channelId === id && visible(x));
        if (hit) return json(hit);
      }
      return json({ error: "Era-T reader unavailable" }, 503);
    }
    if (u.startsWith("https://testnet.flopscan.io/api/miners/")) {
      if (net.flopscanDown) return json({ error: "Era-T reader unavailable" }, 503);
      const address = u.split("/").pop();
      const make = flopscan.get(address);
      if (make === undefined) return json({ error: "not found" }, 404);
      const rec = make();
      rec.work.recentSessions.push(...(net.extra.get(address) ?? []).filter(visible));
      return json(rec);
    }
    if (u === "https://gateway.testnet.flop.network/v1/models") {
      return json({ data: [{ id: "qwen/qwen3-8b", "x-flop": { price_sources: [{ miner_address: GOOD.address, flop_per_gn: "0.00000002", gn_per_completion_token: "30", gn_per_prompt_token: "30" }] } }] });
    }
    if (u.startsWith("https://api.github.com/")) {
      if (github === null) throw new TypeError("fetch failed");
      return json(u.includes("/comments") ? [] : { body: github });
    }
    if (u.endsWith("/session/info-proof")) {
      assert.equal(init.method, "POST");
      assert.match(JSON.parse(init.body).challenge, /^[0-9a-f]{64}$/);
      const make = proofs.get(u.replace("/session/info-proof", ""));
      if (make === undefined) throw new TypeError("fetch failed");
      const p = make();
      return json({
        genesis_hash: TESTNET_GENESIS.slice(2), account_id: bare(p.account), enclave_key: "00".repeat(32), ready: true,
        model_identity: {
          requested_slug: "qwen/qwen3-8b", registry_model: "Qwen/Qwen3-8B", registry_version: "1", model_hash: "11".repeat(32), precision: 2,
          decode_policy_hash: "22".repeat(32), measured_root: "33".repeat(32), backend_model_name: "qwen3-8b",
        },
        image: { version: "0.1.544", revision: "e574b0f" }, signature: "00".repeat(64),
      });
    }
    throw new Error(`unexpected fetch ${u}`);
  };
  const wrap = (c) => ({ state: { type: c.state, asSettling: { challengeEnd: c.challengeEnd } }, openedAt: c.openedAt, sla: { maxDuration: c.maxDuration } });
  const api = {
    consts: {
      computeChannel: { maxUnconsentedSessionBlocks: 1000, unconsentedReservationTariff: 100, basePerTurn: 1000 },
      babe: { expectedBlockTime: 1000 },
    },
    query: { system: { account: async () => ({ data: { free: chain.balance, frozen: 0n } }) } },
    rpc: {
      chain: {
        getFinalizedHead: async () => "0xhead",
        getHeader: async (hash) => ({ number: hash === undefined ? chain.block + chain.lag : chain.block }),
        getBlockHash: async (n) => `0xblock${n}`,
      },
    },
    at: async (hash) => ({
      query: {
        computeChannel: {
          channels: async (id) => {
            const c = chain.channels.get(id);
            return c ? { isNone: false, unwrap: () => wrap(c) } : { isNone: true };
          },
        },
        system: { events: async () => chain.events.get(hash) ?? [] },
      },
    }),
    disconnect: async () => {},
  };
  const capacities = new Map([[SECOND.address, { block: chain.block, cap: 10n ** 13n, reserved: 0n, rate: 10n ** 12n, free: 10n ** 13n, fits: true }]]);
  class ChainClient {
    async timeout(id) {
      const hex = u8aToHex(id);
      const c = chain.channels.get(hex);
      assert.ok(c && c.state === "Open" && chain.block > c.openedAt + c.maxDuration, "timeout only after the end block");
      chain.channels.delete(hex);
      chain.balance += c.escrow;
      calls.push(["timeout", hex]);
      return { channelId: id, refunded: c.escrow, txHash: "0xrefund" };
    }
    async expireForceOpen(id) {
      const hex = u8aToHex(id);
      const c = chain.channels.get(hex);
      assert.ok(c && c.state === "PendingAck" && chain.block > c.ackDeadline, "expire only after the ack deadline");
      chain.channels.delete(hex);
      chain.balance += c.escrow;
      calls.push(["expireForceOpen", hex]);
      return { channelId: id, refunded: c.escrow, failedAcks: 0, txHash: "0xexpire" };
    }
    async finalize(id) {
      const hex = u8aToHex(id);
      const c = chain.channels.get(hex);
      assert.ok(c && c.state === "Settling" && chain.block >= c.challengeEnd, "finalize only after the challenge window");
      chain.channels.delete(hex);
      calls.push(["finalize", hex]);
      return { channelId: id, minerPaid: (c.escrow * 85n) / 100n, burned: 0n, aggregateGn: 2000n, cooperative: false, txHash: "0xfinal" };
    }
  }
  const open = async (o, state = "Open") => {
    if (o.beforeOpen) await o.beforeOpen(); // like the SDK: before anything is persisted or submitted
    const channelId = u8aToHex(randomBytes(32));
    await o.onPrepared({ version: 1, channelId, sessionSeed: "0xsecretseed", escrow: o.maxFlop.toString(), miner: o.miner, model: o.model });
    chain.balance -= o.maxFlop + OPEN_FEE;
    chain.channels.set(channelId, { state, openedAt: chain.block, maxDuration: 1035n, escrow: o.maxFlop, ackDeadline: chain.block + 120n });
    return channelId;
  };
  const behaviours = {
    success: async (o) => {
      const channelId = await open(o);
      chain.channels.delete(channelId);
      const minerPaid = (o.maxFlop * 85n) / 100n;
      return {
        reply: "<think>\nkısa düşünce\n</think>\n\nBlokzincir, kayıtları bloklar halinde tutan ortak bir defterdir.", receipts: [], miner: o.miner,
        channelId: hexToU8a(channelId), settlement: { channelId: hexToU8a(channelId), minerPaid, burned: 0n, aggregateGn: 2315n, cooperative: true, txHash: "0xsettle" },
        settleTx: "0xsettle",
      };
    },
    stuck: async (o) => {
      const channelId = await open(o);
      throw Object.assign(new Error("direct session failed; on-chain recovery failed"), {
        channelId: hexToU8a(channelId),
        diagnostics: { version: 1, failure: { stage: "session", code: "RPC_DISCONNECTED" }, recovery: { stage: "inspect_finalized", code: "UNCLASSIFIED", outcome: "unknown" } },
      });
    },
    refundedBySdk: async (o) => {
      const channelId = await open(o);
      chain.channels.delete(channelId);
      chain.balance += o.maxFlop;
      throw Object.assign(new Error("miner acknowledgement timed out"), {
        channelId: hexToU8a(channelId),
        diagnostics: { version: 1, failure: { stage: "acknowledgement", code: "ACK_TIMEOUT" }, recovery: { stage: "expire_force_open", code: "FORCE_OPEN_EXPIRED", outcome: "confirmed" } },
      });
    },
    openUnknown: async (o) => {
      const channelId = await open(o, "PendingAck");
      chain.events.set(`0xblock${chain.block}`, [{ event: { section: "computeChannel", method: "ForceOpenRequested", data: { channelId: { toHex: () => channelId }, ackDeadline: chain.block + 120n } } }]);
      throw Object.assign(new Error(`open submission outcome unknown; retain the original intent and reconcile before retrying`), { channelId: hexToU8a(channelId) });
    },
    refused402: async (o) => {
      const channelId = await open(o);
      chain.channels.delete(channelId);
      chain.balance += o.maxFlop;
      throw Object.assign(new Error(`${o.endpoint}/session/open → 402 {"error":"this miner serves sessions with an escrow of at least 0.9 FLOP per turn (0.9 FLOP for 1 turn(s)); this channel holds 0.05 FLOP. A session below the minimum is not served"}`), {
        channelId: hexToU8a(channelId),
        diagnostics: { version: 1, failure: { stage: "session", code: "HTTP_402" }, recovery: { stage: "timeout", code: "TIMED_OUT_REFUNDED", outcome: "confirmed" } },
      });
    },
    reconLanded: async (o) => {
      const channelId = await open(o);
      chain.settleAt = { ms: clock.ms + 90e3, id: channelId, miner: o.miner, escrow: o.maxFlop, gn: 623229n };
      throw Object.assign(new Error(`cooperative settlement outcome unknown; inspect finalized history before recovery (channel ${channelId})`), {
        channelId: hexToU8a(channelId),
        diagnostics: { version: 1, failure: { stage: "settlement", code: "RECONCILIATION_UNKNOWN" }, recovery: { stage: "cooperative_settlement", code: "RECONCILIATION_UNKNOWN", outcome: "unknown" } },
      });
    },
    reconLate: async (o) => {
      const channelId = await open(o);
      chain.settleAt = { ms: clock.ms + 90e3, id: channelId, miner: o.miner, escrow: o.maxFlop, indexDelayMs: 60e3 };
      throw Object.assign(new Error(`cooperative settlement outcome unknown; inspect finalized history before recovery (channel ${channelId})`), {
        channelId: hexToU8a(channelId),
        diagnostics: { version: 1, failure: { stage: "settlement", code: "RECONCILIATION_UNKNOWN" }, recovery: { stage: "cooperative_settlement", code: "RECONCILIATION_UNKNOWN", outcome: "unknown" } },
      });
    },
    reconUnseen: async (o) => {
      const channelId = await open(o);
      chain.settleAt = { ms: clock.ms + 90e3, id: channelId, miner: o.miner, escrow: o.maxFlop, indexDelayMs: 3600e3 };
      throw Object.assign(new Error(`cooperative settlement outcome unknown; inspect finalized history before recovery (channel ${channelId})`), {
        channelId: hexToU8a(channelId),
        diagnostics: { version: 1, failure: { stage: "settlement", code: "RECONCILIATION_UNKNOWN" }, recovery: { stage: "cooperative_settlement", code: "RECONCILIATION_UNKNOWN", outcome: "unknown" } },
      });
    },
    reconNever: async (o) => {
      const channelId = await open(o);
      throw Object.assign(new Error(`cooperative settlement outcome unknown; inspect finalized history before recovery (channel ${channelId})`), {
        channelId: hexToU8a(channelId),
        diagnostics: { version: 1, failure: { stage: "settlement", code: "RECONCILIATION_UNKNOWN" }, recovery: { stage: "cooperative_settlement", code: "RECONCILIATION_UNKNOWN", outcome: "unknown" } },
      });
    },
    beforeOpen: async () => {
      throw new Error("named miner has no active calibration at the finalized head and cannot acknowledge a force-open; nothing was submitted");
    },
    feeCap: async () => {
      throw Object.assign(new Error("direct session open refused: chain fee multiplier 62.3x exceeds ceiling 50x"), {
        code: "FEE_MULTIPLIER_EXCEEDED", multiplierRaw: 623n * 10n ** 17n, maxMultiplierRaw: 50n * 10n ** 18n,
      });
    },
  };
  // Multi-turn sessions: the SDK's LongSession, its spend journal and runtime, as far as kfa uses them.
  const longState = { cfg: null, turns: [], closed: null, debited: 0n, ...long };
  class MinerTurnRejectedError extends Error {
    constructor(status, reason) {
      super(`miner rejected the turn before serving it (HTTP ${status}): ${reason}`);
      this.status = status;
    }
  }
  class FileSpendJournal {
    constructor(dir, genesis, owner, options) {
      assert.equal(genesis, TESTNET_GENESIS);
      assert.equal(owner, agent.address);
      assert.ok(options.payersRoot.startsWith(process.env.KFA_HOME), "the payer lock lives under KFA_HOME");
      assert.ok(dir.startsWith(process.env.KFA_HOME));
      Object.assign(this, { genesis, owner, records: new Map(), locked: false });
      longState.journal = this;
    }
    async acquire() { this.locked = true; }
    async release() { this.locked = false; }
    async clearTerminal() {}
    budgetDebit() { return longState.debited; }
    async putChannel(record) { this.records.set(record.channel, structuredClone(record)); }
    state() { return { channels: [...this.records.values()] }; }
  }
  const allowOf = (c) => (c.snapshotCap < c.currentCap ? c.snapshotCap : c.currentCap);
  class LongSession {
    static async open(cfg) {
      assert.equal(cfg.topUpPlanck, "required");
      assert.equal(typeof cfg.worstCaseTurnGn, "function");
      assert.ok(cfg.enclaveKey instanceof Uint8Array && cfg.enclaveKey.length === 32);
      assert.equal(cfg.modelIdentity.requestedSlug, "qwen/qwen3-8b");
      assert.equal(cfg.modelIdentity.measuredRoot.length, 32);
      assert.equal(cfg.budgetPlanck, longState.debited + cfg.maxChannelPlanck, "one channel's budget");
      assert.ok(cfg.windowSeconds <= cfg.maxLockSeconds);
      assert.equal(cfg.turnTimeoutSeconds, 300);
      longState.cfg = cfg;
      const refused = typeof longState.openError === "function" ? longState.openError(cfg) : longState.openError;
      if (refused) throw refused;
      return new LongSession(cfg);
    }
    constructor(cfg) {
      Object.assign(this, { cfg, verified: 0, agg: 0n, channel: null, failed: false, rejected: false });
    }
    async turn(env, { requestId }) {
      const cfg = this.cfg;
      assert.equal(env.model, "qwen/qwen3-8b");
      assert.match(requestId, /-\d+$/);
      const worst = cfg.worstCaseTurnGn(env);
      if (this.channel === null) {
        // A bare open at the miner's reservation rate for the whole window, journaled before it is broadcast.
        const capacity = capacities.get(cfg.miner);
        const window = BigInt(cfg.windowSeconds);
        const floor = capacity.rate * window * BigInt(api.consts.computeChannel.unconsentedReservationTariff);
        const escrow = cfg.minChannelPlanck !== undefined && cfg.minChannelPlanck > floor ? cfg.minChannelPlanck : floor;
        assert.ok(escrow <= cfg.maxChannelPlanck, "the escrow fits the cap");
        const channel = u8aToHex(randomBytes(32));
        const record = { channel, miner: cfg.miner, state: "opening", escrow: escrow.toString(), maxTurns: cfg.maxTurns, turns: 0 };
        await cfg.journal.putChannel(record);
        const failedOpen = typeof longState.openTxFails === "function" ? longState.openTxFails(cfg) : null;
        const refusedOpen = typeof longState.openRefused === "function" ? longState.openRefused(cfg) : null;
        if (failedOpen || refusedOpen) {
          // Included with a dispatch error: the fee is paid, no channel exists; reconcile() closes the record.
          // Refused by the submitter before signing: nothing was broadcast, so not even a fee.
          if (failedOpen) chain.balance -= OPEN_FEE;
          this.neverOpened = { ...record, state: "closed", note: "never opened" };
          throw failedOpen ?? refusedOpen;
        }
        const unconfirmed = typeof longState.openUnconfirmed === "function" ? longState.openUnconfirmed(cfg) : null;
        if (unconfirmed) {
          // Sent and included, but its finality was not seen in time: the channel is open on chain, the session never
          // went live, and the journal still says "opening".
          chain.balance -= escrow + OPEN_FEE;
          chain.channels.set(channel, { state: "Open", openedAt: chain.block, maxDuration: window, escrow, snapshotCap: capacity.rate, currentCap: capacity.cap, authoredOpenedAt: chain.block });
          throw unconfirmed;
        }
        chain.balance -= escrow + OPEN_FEE;
        chain.channels.set(channel, { state: "Open", openedAt: chain.block, maxDuration: window, escrow, snapshotCap: capacity.rate, currentCap: capacity.cap, authoredOpenedAt: chain.block });
        await cfg.journal.putChannel({ ...record, state: "open", endBlock: (chain.block + window).toString() });
        this.channel = channel;
        if (longState.connectError) {
          // Like the SDK's buy(): the channel is orphaned and never becomes live, so close() leaves it alone.
          this.unusable = true;
          await cfg.journal.putChannel({ ...record, state: "orphaned", note: `unusable after open: ${longState.connectError.message}` });
          throw longState.connectError;
        }
      }
      const c = chain.channels.get(this.channel);
      // kfa sends a turn only once the channel could settle all the work so far and this turn.
      if (this.verified > 0) assert.ok(this.agg + worst <= allowOf(c) * (chain.block - c.authoredOpenedAt), `turn ${this.verified} paced`);
      longState.turns.push({ env, worst, block: chain.block });
      if (longState.stopAt === this.verified) process.emit("SIGINT");
      if (longState.rejectAt === this.verified && this.rejected === false) {
        this.rejected = true;
        throw new MinerTurnRejectedError(400, "prompt longer than the model's context");
      }
      if (longState.failAt === this.verified) {
        this.failed = true;
        throw new Error("miner stream ended before the terminal receipt");
      }
      const warm = env.max_tokens <= 64;
      const gn = warm ? 3000n : (worst * 9n) / 10n;
      this.verified++;
      this.agg += gn;
      const text = warm ? "hazırım" : "<think>\n\n</think>\n\nAylık ortalama 12,4 °C; en yağışlı ay Mart.";
      const bytes = JSON.stringify(env).length;
      // How long the miner held the turn: longState.busyMs[turn index] (its signed receive and done times).
      const busyMs = longState.busyMs?.[this.verified - 1] ?? 20000;
      clock.ms += busyMs;
      const timing = { minerRecvMs: BigInt(clock.ms - busyMs), minerDoneMs: BigInt(clock.ms) };
      return { requestId, channelId: this.channel, replayed: false, receipt: { gN: gn, output: new TextEncoder().encode(text), promptTokens: BigInt(Math.floor(bytes * 0.95)), completionTokens: 400n, ...timing } };
    }
    async close() {
      if (this.neverOpened) await this.cfg.journal.putChannel(this.neverOpened);
      if (this.channel !== null) {
        const c = chain.channels.get(this.channel);
        const record = this.cfg.journal.state().channels.find((x) => x.channel === this.channel);
        if (this.unusable) {
          // reconcile(): an Open channel that is not live stays orphaned
        } else if (this.failed || longState.closeOrphan) {
          await this.cfg.journal.putChannel({ ...record, state: "orphaned", note: "turn failed; left for timeout refund or the miner's force settlement" });
        } else {
          assert.ok(this.agg <= allowOf(c) * (chain.block - c.authoredOpenedAt), "settleable when closed");
          chain.channels.delete(this.channel);
          longState.closed = { agg: this.agg, escrow: c.escrow, turns: this.verified };
          await this.cfg.journal.putChannel({ ...record, state: "closed", turns: this.verified });
        }
      }
      return { debited: 0n, unresolved: [], channels: this.cfg.journal.state().channels };
    }
  }
  const createLongSessionRuntime = async (cfg) => {
    assert.equal(cfg.turnTimeoutSeconds, 300);
    assert.match(cfg.endpoint, /^https:\/\//);
    return {
      finalizedBlock: async () => chain.block,
      channel: async (id) => {
        const c = chain.channels.get(u8aToHex(id));
        return { block: chain.block, channel: c ? { ...c } : null };
      },
    };
  };
  const sdk = {
    connectFlopApi: async (rpc, _rpc, options) => {
      assert.equal(options.expectedGenesisHash, TESTNET_GENESIS);
      return api;
    },
    FlopClient: { createWithKeypair: async (rpc, pair, options) => {
      assert.equal(options.expectedGenesisHash, TESTNET_GENESIS);
      assert.equal(pair.isLocked, false);
      return { api, signer: pair, disconnect: async () => {} };
    } },
    computeChannel: {
      readMinerCapacity: async (_api, miner) => capacities.get(miner) ?? { block: chain.block, cap: 1000n, reserved: 0n, rate: 100n, free: 1000n, fits: true },
      FlopChainSubmitter: class {
        constructor(_api, signer, waitForFinality) { assert.equal(waitForFinality, true); this.signer = signer; }
        get payer() { return this.signer.address; }
      },
      ComputeChannelChainClient: ChainClient,
      LongSession, FileSpendJournal, createLongSessionRuntime, MinerTurnRejectedError,
      encodeChatTurnEnvelope: (env) => new TextEncoder().encode(JSON.stringify(env)),
      decodeTextTurnOutput: (bytes) => bytes,
    },
    runDirectSession: async (o) => {
      assert.equal(o.via, "force");
      assert.equal(typeof o.onPrepared, "function");
      assert.equal(typeof o.maxFlop, "bigint");
      assert.equal(o.maxDurationSeconds, 1200);
      assert.match(o.endpoint, /^https:\/\//);
      calls.push(["session", o.miner, o.maxFlop, o.prompt, o.maxFeeMultiplierRaw]);
      const next = sessions.shift() ?? "success";
      return behaviours[next](o);
    },
    getDirectSessionDiagnostics: (e) => e?.diagnostics,
    claimTestnetAgentFunds: async (address, cfg) => {
      assert.equal(address, agent.address);
      const signature = await cfg.sign(new TextEncoder().encode(`claim ${cfg.nonce}`));
      assert.match(signature, /^0x[0-9a-f]{128}$/);
      assert.equal(cfg.timeout, 120000);
      assert.equal(cfg.retryBusy, true);
      calls.push(["claim", cfg.nonce, signature]);
      const r = faucet.shift() ?? { success: true, outcome: "accepted", amount: 10, txHash: "0xgrant" };
      if (r.success) chain.balance += parseFlop(String(r.amount));
      return { ...r, nonce: cfg.nonce };
    },
    waitForAvailableBalance: async () => true,
  };
  const sleep = async (ms) => {
    clock.ms += ms;
    chain.block += BigInt(Math.round(ms / 1160));
    if (chain.lagUntil !== null && clock.ms >= chain.lagUntil) chain.lag = 0n;
    if (chain.settleAt !== null && clock.ms >= chain.settleAt.ms) {
      const { id, miner, escrow, indexDelayMs = 0, gn } = chain.settleAt;
      chain.channels.delete(id);
      net.extra.set(miner, [...(net.extra.get(miner) ?? []), {
        channelId: id, paymentStatus: "PAID", status: "settled", escrow: escrow.toString(), minerPaid: ((escrow * 85n) / 100n).toString(),
        openedAt: clock.ms - 60e3, updatedAt: clock.ms, agent: "me", visibleAt: clock.ms + indexDelayMs,
        ...(gn === undefined ? {} : { aggregateGn: String(gn) }),
      }]);
      chain.settleAt = null;
    }
  };
  return { clock, chain, net, calls, api, capacities, longState, deps: { sdk, fetch, now: () => clock.ms, sleep } };
}

let home;
let keystore;
test.beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "kfa-test-"));
  process.env.KFA_HOME = home;
  process.env.FLOP_KEY_PASSWORD = PASSWORD;
  keystore = join(home, "flop-wallet-test.json");
  writeFileSync(keystore, JSON.stringify(agent.toJson(PASSWORD)));
});
test.afterEach(() => Object.assign(deps, original));

async function run(w, args) {
  Object.assign(deps, w.deps);
  const lines = [];
  const keep = { log: console.log, error: console.error };
  console.log = (...a) => lines.push(a.join(" "));
  console.error = (...a) => lines.push(a.join(" "));
  try {
    const code = await main(args);
    return { code, out: lines.join("\n") };
  } finally {
    console.log = keep.log;
    console.error = keep.error;
  }
}
const journalOf = () => JSON.parse(readFileSync(join(home, `journal-${agent.address}.json`), "utf8"));

test("miners: ranks usable miners and says why the others are skipped", async () => {
  const w = world();
  const { code, out } = await run(w, ["miners", "--no-github"]);
  assert.equal(code, 0, out);
  const lines = out.split("\n");
  const first = lines.findIndex((l) => l.startsWith("1. miner08.95-216-35-23.sslip.io"));
  const second = lines.findIndex((l) => l.startsWith("2. miner02.95-216-35-23.sslip.io"));
  assert.ok(first !== -1 && second === first + 1, out);
  assert.match(lines[first], /qwen\/qwen3-8b +PAID\(2sa\) 3 +iade 0 +son ödeme 5 dk önce +kuyruk 1 +ödeme 0\.0500 FLOP/);
  assert.match(lines[second], /ödeme 0\.1020 FLOP/, "SECOND's force-open floor is 0.1 FLOP, escrow +2%");
  assert.match(out, /^Elenen \d+ miner: .*son 2 saatte ödeme yok ya da çok iade.*\. Tek tek görmek için komutun sonuna --all ekle\.$/m);
  assert.match(out, /Elenen \d+ miner: .*oturum sınırının üstünde/);
  assert.match(out, /Elenen \d+ miner: .*ulaşılamıyor/);
  assert.doesNotMatch(out, /edge-15\.f\.tensormesh\.app:/, "one line per skipped miner only with --all");
  assert.doesNotMatch(out, /FLOPScan şu an yanıt vermiyor/);
  const all = (await run(w, ["miners", "--no-github", "--all"])).out;
  assert.match(all, /Elenenler:/);
  assert.match(all, /edge-15\.f\.tensormesh\.app: son 2 saatte hiç ödeme almamış/);
  assert.match(all, /miner\.oblikhan\.dev: uç nokta başka hesaba ait/);
  assert.match(all, /pc1-flop\.a8journey\.com: son 2 saatte ödenen\/olmayan oturum 2\/3/);
  assert.match(all, /m2\.138-201-203-184\.sslip\.io: ulaşılamıyor/);
  assert.match(all, /pc2-flop\.a8journey\.com: en az 0\.9000 FLOP gerekiyor \(oturum sınırının üstünde\)/);
});

test("spend: pays the best miner until the budget is used, journals without secrets", async () => {
  const w = world();
  const { code, out } = await run(w, ["spend", "--keystore", keystore, "--yes", "--no-github", "--budget", "0.1", "--sessions", "5"]);
  assert.equal(code, 0, out);
  const sessions = w.calls.filter((c) => c[0] === "session");
  assert.equal(sessions.length, 2, out);
  for (const s of sessions) {
    assert.equal(s[1], GOOD.address);
    assert.equal(s[2], parseFlop("0.05"));
    assert.match(s[3], / \/no_think$/);
  }
  assert.match(out, /\[1\] Tamam ✓ ödeme kesinleşti \(miner'a 0\.0425 FLOP; işlenen hesaplama 2315 G_n, voucher ≈ 0\.000046\)/);
  assert.match(out, /İşlenen hesaplama: 4630 G_n, voucher ≈ 0\.000092\. Voucher işlenen hesaplamaya göre yazılır/);
  assert.match(out, /Yanıt: Blokzincir, kayıtları bloklar halinde tutan ortak bir defterdir\./);
  assert.match(out, /Bütçe doldu: 0\.1000 \/ 0\.1000 FLOP\./);
  assert.match(out, /Özet: 2 oturum tamam, 0 olmadı\. Harcanan: 0\.1000 FLOP\./);
  const j = journalOf();
  assert.deepEqual(j.channels.map((c) => c.status), ["settled", "settled"]);
  assert.ok(j.channels.every((c) => c.intent === undefined && c.minerPaid === "42500000000000000"));
  assert.equal(readFileSync(join(home, `journal-${agent.address}.json`), "utf8").includes("secretseed"), false);
  assert.equal(statSync(join(home, `journal-${agent.address}.json`)).mode & 0o777, 0o600);
});

test("spend: a stuck channel is refunded by the tool, then the next miner is paid", async () => {
  const w = world({ sessions: ["stuck", "success"] });
  const { code, out } = await run(w, ["spend", "--keystore", keystore, "--yes", "--no-github", "--budget", "0.2", "--sessions", "2"]);
  assert.equal(code, 0, out);
  const sessions = w.calls.filter((c) => c[0] === "session");
  assert.deepEqual(sessions.map((s) => s[1]), [GOOD.address, SECOND.address]);
  assert.equal(sessions[1][2], parseFlop("0.102"));
  const refunds = w.calls.filter((c) => c[0] === "timeout");
  assert.equal(refunds.length, 1);
  assert.match(out, /Oturum olmadı: direct session failed/);
  assert.match(out, /SDK kurtarma: UNCLASSIFIED \(unknown\)/);
  assert.match(out, /İade için bekleniyor: blok \d+ \/ \d+/);
  assert.match(out, /İade edildi: 0\.0500 FLOP \(işlem 0xrefund\)/);
  assert.match(out, /Özet: 1 oturum tamam, 1 olmadı\. Harcanan: 0\.1020 FLOP\./);
  const j = journalOf();
  assert.deepEqual(j.channels.map((c) => c.status), ["refunded", "settled"]);
  assert.equal(j.channels[0].refundTx, "0xrefund");
  assert.equal(j.channels[0].intent, undefined);
});

test("spend: a refund the SDK already confirmed needs no waiting", async () => {
  const w = world({ sessions: ["refundedBySdk"] });
  const { out } = await run(w, ["spend", "--keystore", keystore, "--yes", "--no-github", "--sessions", "1"]);
  assert.match(out, /SDK kurtarma: FORCE_OPEN_EXPIRED \(confirmed\)/);
  assert.match(out, /Kanal kapalı; kilitli para kalmadı\./);
  assert.equal(w.calls.some((c) => c[0] === "timeout" || c[0] === "expireForceOpen"), false);
  assert.deepEqual(journalOf().channels.map((c) => c.status), ["refunded"]);
});

test("spend: failures before any open cost nothing and do not stop the run early; GitHub adds miners", async () => {
  const w = world({ sessions: ["beforeOpen", "beforeOpen", "success"], github: `Operator: ${THIRD.address} at ${THIRD.endpoint}/` });
  const { out } = await run(w, ["spend", "--keystore", keystore, "--yes", "--budget", "1", "--sessions", "6"]);
  assert.match(out, /GitHub'dan 1 miner adresi okundu\./);
  assert.doesNotMatch(out, /Üst üste/);
  const sessions = w.calls.filter((c) => c[0] === "session").map((s) => s[1]);
  assert.equal(new Set(sessions.slice(0, 3)).size, 3, "each failed miner is cooled down");
  assert.ok(sessions.includes(THIRD.address));
  assert.match(out, /\[3\] Tamam ✓/);
});

test("spend: two failures in a row that each opened a channel stop the run, so fees are not wasted", async () => {
  const w = world({ sessions: ["refundedBySdk", "refundedBySdk", "success"], github: `Operator: ${THIRD.address} at ${THIRD.endpoint}/` });
  const { out } = await run(w, ["spend", "--keystore", keystore, "--yes", "--budget", "1", "--sessions", "6"]);
  assert.match(out, /Üst üste 2 oturum olmadı; ağ ya da miner'lar şu an çok yoğun olabilir\. Ücret boşa gitmesin diye durduruldu; 30–60 dakika sonra tekrar dene\./);
  const sessions = w.calls.filter((c) => c[0] === "session").map((s) => s[1]);
  assert.equal(sessions.length, 2);
  assert.equal(new Set(sessions).size, 2);
  assert.match(out, /Özet: 0 oturum tamam, 2 olmadı/);
});

test("spend: when most of the network's recent sessions failed it says so and does not start under --yes; --ignore-busy goes on", async () => {
  const w = world();
  // 40 channels still open half an hour after opening at one miner: the network looks jammed (FLAKY is left out anyway).
  w.net.extra.set(FLAKY.address, Array.from({ length: 40 }, (_, i) => ({
    channelId: `0xstuck${i}`, paymentStatus: "LOCKED", status: "open", escrow: "50000000000000000",
    openedAt: w.clock.ms - (30 + i) * 60e3, updatedAt: w.clock.ms - (30 + i) * 60e3, agent: `a${i}`,
  })));
  const busy = await run(w, ["spend", "--keystore", keystore, "--yes", "--no-github", "--sessions", "1"]);
  assert.match(busy.out, /Ağ şu an çok yoğun: son 2 saatte miner'lara açılan kanalların yalnız %\d+'i ödendi \(\d+ ödendi, \d+ olmadı; FLOPScan\)\./);
  assert.match(busy.out, /--yes ile çalışırken ağ bu kadar yoğunken başlamıyor \(yine de denemek için --ignore-busy\)\./);
  assert.equal(w.calls.some((c) => c[0] === "session"), false, "nothing opened");
  const forced = await run(w, ["spend", "--keystore", keystore, "--yes", "--no-github", "--sessions", "1", "--ignore-busy"]);
  assert.doesNotMatch(forced.out, /Ağ şu an çok yoğun/);
  assert.match(forced.out, /\[1\] Tamam ✓/);
});

function existsJournal() {
  try {
    return journalOf().channels.length > 0;
  } catch {
    return false;
  }
}

test("spend: no usable miner left -> waits twice, then stops", async () => {
  const w = world({ sessions: ["beforeOpen", "beforeOpen"] });
  const { out } = await run(w, ["spend", "--keystore", keystore, "--yes", "--no-github", "--sessions", "5"]);
  assert.equal((out.match(/Uygun miner yok; 120 sn sonra tekrar bakılacak/g) ?? []).length, 2, out);
  assert.match(out, /Şu an ödeme yapılabilecek uygun miner yok\./);
});

test("spend: low balance stops before opening; --claim tops up from the faucet", async () => {
  const w = world();
  w.chain.balance = parseFlop("0.05");
  const low = await run(w, ["spend", "--keystore", keystore, "--yes", "--no-github", "--sessions", "1"]);
  assert.match(low.out, /Bakiye yetersiz: 0\.0500 FLOP; bir oturum için ~0\.0800 FLOP gerekir/);
  assert.equal(w.calls.some((c) => c[0] === "session"), false);
  const topped = await run(w, ["spend", "--keystore", keystore, "--yes", "--no-github", "--sessions", "1", "--claim"]);
  assert.match(topped.out, /Faucet kabul etti: 10 FLOP/);
  assert.match(topped.out, /\[1\] Tamam ✓/);
});

test("recover: dry run first, then --send expires an unacknowledged force-open", async () => {
  const w = world();
  const channelId = u8aToHex(randomBytes(32));
  w.chain.channels.set(channelId, { state: "PendingAck", openedAt: 460800n, maxDuration: 1035n, escrow: parseFlop("0.25"), ackDeadline: 460950n });
  w.chain.events.set("0xblock460800", [{ event: { section: "computeChannel", method: "ForceOpenRequested", data: { channelId: { toHex: () => channelId }, ackDeadline: 460950n } } }]);
  writeFileSync(join(home, `journal-${agent.address}.json`), JSON.stringify({
    version: 1, address: agent.address, faucet: null,
    channels: [{ id: "x1", channelId, miner: GOOD.address, endpoint: GOOD.endpoint, model: "qwen/qwen3-8b", escrow: "250000000000000000", status: "prepared", createdAt: "2026-11-30T12:00:00.000Z", intent: { sessionSeed: "0xsecretseed" } }],
  }));
  const dry = await run(w, ["recover", "--keystore", keystore]);
  assert.match(dry.out, /\(prepared\): iade edilebilir \(expireForceOpen\)/);
  assert.match(dry.out, /Gönderilebilir\. Göndermek için: --send/);
  assert.equal(w.calls.length, 0);
  const sent = await run(w, ["recover", "--keystore", keystore, "--send"]);
  assert.match(sent.out, /İade edildi: 0\.2500 FLOP \(işlem 0xexpire\)/);
  assert.deepEqual(w.calls.map((c) => c[0]), ["expireForceOpen"]);
  const entry = journalOf().channels[0];
  assert.equal(entry.status, "refunded");
  assert.equal(entry.intent, undefined);
  const again = await run(w, ["recover", "--keystore", keystore]);
  assert.match(again.out, /Bekleyen kanal yok\./);
});

test("recover --wait: finalizes a force-settled channel after its challenge window", async () => {
  const w = world();
  const channelId = u8aToHex(randomBytes(32));
  w.chain.channels.set(channelId, { state: "Settling", openedAt: 460900n, maxDuration: 1035n, escrow: parseFlop("0.05"), challengeEnd: w.chain.block + 200n });
  writeFileSync(join(home, `journal-${agent.address}.json`), JSON.stringify({
    version: 1, address: agent.address, faucet: null,
    channels: [{ id: "x2", channelId, miner: GOOD.address, endpoint: GOOD.endpoint, model: "qwen/qwen3-8b", escrow: "50000000000000000", status: "settling", createdAt: "2026-11-30T13:00:00.000Z" }],
  }));
  const { out } = await run(w, ["recover", "--keystore", keystore, "--wait"]);
  assert.match(out, /Ödeme kesinleştirildi: miner'a 0\.0425 FLOP \(işlem 0xfinal\)/);
  assert.deepEqual(w.calls.map((c) => c[0]), ["finalize"]);
  assert.equal(journalOf().channels[0].status, "settled");
});

test("recover: a just-prepared channel missing from the chain is watched, not dropped", async () => {
  const w = world();
  const channelId = u8aToHex(randomBytes(32));
  writeFileSync(join(home, `journal-${agent.address}.json`), JSON.stringify({
    version: 1, address: agent.address, faucet: null,
    channels: [{ id: "x3", channelId, miner: GOOD.address, endpoint: GOOD.endpoint, model: "qwen/qwen3-8b", escrow: "1", status: "prepared", createdAt: new Date(w.clock.ms - 60e3).toISOString() }],
  }));
  const young = await run(w, ["recover", "--keystore", keystore]);
  assert.match(young.out, /\(prepared\): zincirde henüz görünmüyor, bekleniyor/);
  w.clock.ms += 11 * 60e3;
  const later = await run(w, ["recover", "--keystore", keystore]);
  assert.match(later.out, /\(closed\): kapalı/);
});

test("claim: an unknown faucet outcome keeps its nonce for the retry", async () => {
  const w = world({ faucet: [{ success: false, outcome: "unknown", error: "timeout" }, { success: true, outcome: "accepted", amount: 1, txHash: "0xok" }] });
  const first = await run(w, ["claim", "--keystore", keystore]);
  assert.match(first.out, /Faucet sonucu belirsiz \(timeout\)\. Aynı istek \(nonce \d+\) bir sonraki claim'de tekrar gönderilir/);
  const status = await run(w, ["status", "--keystore", keystore]);
  assert.match(status.out, /Faucet: sonucu belirsiz bir istek var/);
  w.clock.ms += 3600e3;
  const second = await run(w, ["claim", "--keystore", keystore]);
  assert.match(second.out, /Faucet kabul etti: 1 FLOP \(işlem 0xok\)/);
  const nonces = w.calls.filter((c) => c[0] === "claim").map((c) => c[1]);
  assert.equal(nonces.length, 2);
  assert.equal(nonces[0], nonces[1]);
  assert.equal(journalOf().faucet, null);
});

test("wrong password and missing keystore are reported plainly", async () => {
  const w = world();
  process.env.FLOP_KEY_PASSWORD = "not-the-password";
  const bad = await run(w, ["status", "--keystore", keystore]);
  assert.equal(bad.code, 1);
  assert.match(bad.out, /Cüzdan açılamadı: parola yanlış ya da dosya bozuk\./);
  const missing = await run(w, ["spend"]);
  assert.equal(missing.code, 2);
  assert.match(missing.out, /--keystore gerekli/);
});

test("English output", async () => {
  const w = world();
  const { out } = await run(w, ["miners", "--no-github", "--lang", "en"]);
  assert.match(out, /Usable miners \(best first\):/);
  assert.match(out, /1\. miner08\.95-216-35-23\.sslip\.io +qwen\/qwen3-8b +paid\(2h\) 3 +refunded 0/);
  assert.match(out, /\d+ miners skipped: .*above the per-session cap.*\. To see each one, add --all to the command\./);
  const all = (await run(w, ["miners", "--no-github", "--lang", "en", "--all"])).out;
  assert.match(all, /endpoint belongs to another account/);
});

test("FLOPScan down: without its data nobody is paid", async () => {
  const w = world({ flopscanDown: true });
  const { out } = await run(w, ["spend", "--keystore", keystore, "--yes", "--no-github", "--sessions", "1"]);
  assert.match(out, /FLOPScan şu an yanıt vermiyor; son 30 dakikanın önbelleği kullanılıyor/);
  assert.match(out, /Şu an ödeme yapılabilecek uygun miner yok\./);
  assert.match(out, /Elenen \d+ miner: .*FLOPScan verisi yok/);
  assert.equal(w.calls.some((c) => c[0] === "session"), false);
});

test("FLOPScan down: a record cached in the last 30 minutes still counts", async () => {
  const w = world();
  await run(w, ["miners", "--no-github"]);
  w.net.flopscanDown = true;
  w.clock.ms += 10 * 60e3;
  const cached = await run(w, ["miners", "--no-github"]);
  assert.match(cached.out, /FLOPScan şu an yanıt vermiyor/);
  assert.match(cached.out, /1\. miner08\.95-216-35-23\.sslip\.io .* \(FLOPScan önbelleği\)/);
  const paid = await run(w, ["spend", "--keystore", keystore, "--yes", "--no-github", "--sessions", "1"]);
  assert.match(paid.out, /\[1\] Tamam ✓/);
  w.clock.ms += 31 * 60e3;
  const stale = await run(w, ["miners", "--no-github", "--all"]);
  assert.doesNotMatch(stale.out, /Uygun miner'lar/);
  assert.match(stale.out, /miner08\.95-216-35-23\.sslip\.io: FLOPScan verisi alınamadı/);
});

test("finality lag: waits before opening, then opens once finality catches up", async () => {
  const w = world();
  w.chain.lag = 200n;
  w.chain.lagUntil = w.clock.ms + 60e3;
  const { out } = await run(w, ["spend", "--keystore", keystore, "--yes", "--no-github", "--sessions", "1"]);
  assert.match(out, /Ağ blokları geç kesinleştiriyor \(fark 200 blok\); kanal açmadan önce bekleniyor/);
  assert.match(out, /\[1\] Tamam ✓/);
});

test("finality stuck: no channel is opened", async () => {
  const w = world();
  w.chain.lag = 500n;
  const { out } = await run(w, ["spend", "--keystore", keystore, "--yes", "--no-github", "--sessions", "1"]);
  assert.match(out, /Ağ 10 dakikadır blokları kesinleştirmiyor; güvenlik için yeni kanal açılmadı/);
  assert.equal(w.calls.some((c) => c[0] === "session"), false);
});

test("spend: an open the network did not finalize in time is watched and refunded", async () => {
  const w = world({ sessions: ["openUnknown"] });
  const { out } = await run(w, ["spend", "--keystore", keystore, "--yes", "--no-github", "--sessions", "1"]);
  assert.match(out, /Oturum olmadı: open submission outcome unknown/);
  assert.match(out, /Ağ kanal açılışını zamanında kesinleştirmedi; kanal yine de açılmış olabilir/);
  assert.match(out, /İade edildi: 0\.0500 FLOP \(işlem 0xexpire\)/);
  assert.deepEqual(w.calls.filter((c) => c[0] !== "session").map((c) => c[0]), ["expireForceOpen"]);
  assert.deepEqual(journalOf().channels.map((c) => c.status), ["refunded"]);
});

test("miners: a cap that reaches a miner's minimum makes it eligible", async () => {
  const w = world();
  const { out } = await run(w, ["miners", "--no-github", "--max-per-session", "1"]);
  assert.match(out, /pc2-flop\.a8journey\.com +qwen\/qwen3-8b +PAID\(2sa\) 3 +iade 0 .* ödeme 0\.9000 FLOP/);
});

test("miners: when the cap is too low it names the cheapest miner", async () => {
  const w = world();
  const { out } = await run(w, ["miners", "--no-github", "--per-session", "0.01", "--max-per-session", "0.01"]);
  assert.doesNotMatch(out, /Uygun miner'lar/);
  assert.match(out, /Oturum sınırının \(0\.0100 FLOP\) altında uygun miner yok\. En uygunu miner08\.95-216-35-23\.sslip\.io: 0\.0500 FLOP\. Bunu denemek için: --max-per-session 0\.0500/);
});

test("spend: a miner's 402 refusal is learned and respected next time", async () => {
  const w = world({ sessions: ["refused402"] });
  const first = await run(w, ["spend", "--keystore", keystore, "--yes", "--no-github", "--sessions", "1"]);
  assert.match(first.out, /Oturum olmadı: https:\/\/miner08\.95-216-35-23\.sslip\.io\/session\/open → 402/);
  assert.match(first.out, /Bu miner oturum başına en az 0\.9000 FLOP istiyor; araç bunu 24 saat hatırlayacak\./);
  assert.match(first.out, /Kanal kapalı; kilitli para kalmadı\./);
  const after = await run(w, ["miners", "--no-github", "--all"]);
  assert.match(after.out, /miner08\.95-216-35-23\.sslip\.io: en az 0\.9000 FLOP gerekiyor/);
  w.clock.ms += 25 * 3600e3;
  const forgotten = await run(w, ["miners", "--no-github"]);
  assert.match(forgotten.out, /1\. miner08\.95-216-35-23\.sslip\.io/);
});

test("spend: a payment the SDK could not confirm is watched, and counted when the miner settles", async () => {
  const w = world({ sessions: ["reconLanded"] });
  const { out } = await run(w, ["spend", "--keystore", keystore, "--yes", "--no-github", "--sessions", "1"]);
  assert.match(out, /SDK kurtarma: RECONCILIATION_UNKNOWN \(unknown\)/);
  assert.match(out, /Miner yanıt verdi ama ödemeyi zincire yazdığı doğrulanamadı/);
  assert.match(out, /Miner ödemeyi zincire yazdı ✓ \(miner'a 0\.0425 FLOP\)/);
  // FLOPScan's record gives the compute the SDK could not read: 623229 G_n × 0.00000002 ≈ 0.012464 vouchers (formatFlop truncates).
  assert.match(out, /İşlenen hesaplama: 623229 G_n, voucher ≈ 0\.012464 \(FLOPScan kaydından\)\./);
  assert.match(out, /İşlenen hesaplama: 623229 G_n, voucher ≈ 0\.012464\. Voucher işlenen hesaplamaya göre yazılır/);
  assert.doesNotMatch(out, /6 saat boyunca seçilmeyecek/, "a pending payment is not held against the miner");
  assert.doesNotMatch(out, /Kanal kapalı; kilitli para kalmadı/);
  assert.match(out, /Özet: 1 oturum tamam, 0 olmadı\. Harcanan: 0\.0500 FLOP\./);
  assert.equal(w.calls.some((c) => c[0] === "timeout"), false);
  const entry = journalOf().channels[0];
  assert.equal(entry.status, "settled");
  assert.equal(entry.minerPaid, "42500000000000000");
});

test("spend: a payment FLOPScan shows a minute late is still counted", async () => {
  const w = world({ sessions: ["reconLate"] });
  const { out } = await run(w, ["spend", "--keystore", keystore, "--yes", "--no-github", "--sessions", "1"]);
  assert.match(out, /Miner ödemeyi zincire yazdı ✓ \(miner'a 0\.0425 FLOP\)/);
  assert.doesNotMatch(out, /Kanal kapalı; kilitli para kalmadı/);
  assert.match(out, /Özet: 1 oturum tamam, 0 olmadı\. Harcanan: 0\.0500 FLOP\./);
  assert.equal(journalOf().channels[0].status, "settled");
});

test("spend: a payment FLOPScan does not show yet is named as unclear, and counted later by status", async () => {
  const w = world({ sessions: ["reconUnseen"] });
  const { out } = await run(w, ["spend", "--keystore", keystore, "--yes", "--no-github", "--sessions", "1"]);
  assert.match(out, /Kanal kapandı, kilitli para kalmadı; ödemenin miner'a gidip gitmediği FLOPScan'de henüz görünmüyor/);
  assert.doesNotMatch(out, /Kanal kapalı; kilitli para kalmadı/);
  assert.match(out, /Özet: 0 oturum tamam, 1 olmadı\./);
  assert.equal(journalOf().channels[0].outcomeUnknown, true);
  const early = await run(w, ["status", "--keystore", keystore]);
  assert.match(early.out, /Kayıt: 0 tamamlanmış oturum/);
  w.clock.ms += 3600e3;
  const later = await run(w, ["status", "--keystore", keystore]);
  assert.match(later.out, /Önceki bir oturumun ödemesi FLOPScan'de göründü ✓ \(kanal 0x[0-9a-f]{8}…, miner'a 0\.0425 FLOP\); tamam sayıldı\./);
  assert.match(later.out, /Kayıt: 1 tamamlanmış oturum/);
  const entry = journalOf().channels[0];
  assert.equal(entry.status, "settled");
  assert.equal(entry.outcomeUnknown, undefined);
  const again = await run(w, ["status", "--keystore", keystore]);
  assert.doesNotMatch(again.out, /Önceki bir oturumun ödemesi/, "counted once");
});

test("spend: a very long reply limit gets a note about the SDK's 255 s wait", async () => {
  const w = world();
  const long = await run(w, ["spend", "--keystore", keystore, "--yes", "--no-github", "--sessions", "1", "--max-tokens", "8192"]);
  assert.match(long.out, /Not: --max-tokens 8192 çok uzun bir yanıt ister\. SDK miner'ın yanıtını en fazla ~4 dk \(255 sn\) bekler/);
  const short = await run(w, ["spend", "--keystore", keystore, "--yes", "--no-github", "--sessions", "1", "--max-tokens", "4096"]);
  assert.doesNotMatch(short.out, /uzun bir yanıt/);
});

test("spend: a payment that never lands is refunded at the deadline", async () => {
  const w = world({ sessions: ["reconNever"] });
  const { out } = await run(w, ["spend", "--keystore", keystore, "--yes", "--no-github", "--sessions", "1"]);
  assert.match(out, /Miner yanıt verdi ama ödemeyi zincire yazdığı doğrulanamadı/);
  assert.match(out, /İade edildi: 0\.0500 FLOP \(işlem 0xrefund\)/);
  assert.match(out, /Özet: 0 oturum tamam, 1 olmadı\./);
  assert.deepEqual(journalOf().channels.map((c) => c.status), ["refunded"]);
});

test("claim: a busy faucet is tried again with a higher nonce each time", async () => {
  const busy = { success: false, outcome: "refused", status: 503, reason: "faucet_busy", error: "Faucet request failed: HTTP 503 - Faucet busy; retry with the same nonce", retryAfterSeconds: 1 };
  const w = world({ faucet: [busy, busy, { success: true, outcome: "accepted", amount: 10, txHash: "0xok" }] });
  const { out } = await run(w, ["claim", "--keystore", keystore]);
  assert.equal((out.match(/Faucet meşgul \(hiçbir şey ödenmedi\); 60 sn sonra yeni bir talep numarasıyla tekrar deneniyor \(\d\/4\)/g) ?? []).length, 2);
  assert.match(out, /Faucet kabul etti: 10 FLOP \(işlem 0xok\)/);
  const nonces = w.calls.filter((c) => c[0] === "claim").map((c) => BigInt(c[1]));
  assert.equal(nonces.length, 3);
  assert.ok(nonces[0] < nonces[1] && nonces[1] < nonces[2], "each try signs a higher nonce");
  assert.equal(String(nonces[0]).length, 19, "nanosecond nonce, like DID Studio");
  assert.equal(journalOf().faucet, null);
});

const CAPACITY_FULL = { success: false, outcome: "refused", status: 503, reason: "faucet_busy", queue: "busy", error: "Faucet request failed: HTTP 503 - Claim capacity full. This attempt was not forwarded.", retryAfterSeconds: 20 };
const STILL_PENDING = { success: false, outcome: "unknown", status: 202, retryAfterSeconds: 3, error: "Faucet request outcome unknown: Error: Grant still pending" };
const claimsOf = (w) => w.calls.filter((c) => c[0] === "claim");

test("claim: a full faucet gets the same signed request again, and a queued claim is followed to its grant", async () => {
  const w = world({ faucet: [CAPACITY_FULL, STILL_PENDING, { success: true, outcome: "accepted", amount: 10, txHash: "0xok", transferStatus: "included" }] });
  const { out } = await run(w, ["claim", "--keystore", keystore]);
  assert.match(out, /Faucet'in kapasitesi dolu, talep içeri girmedi \(hiçbir şey ödenmedi\); 20 sn sonra aynı talep yeniden gönderiliyor \(1\/4\)/, "the faucet's Retry-After, not a full minute");
  assert.match(out, /Talep faucet'in sırasında, hibe henüz gönderilmedi; 60 sn sonra aynı talep yeniden soruluyor \(2\/4; iki kez ödenmez\)/);
  assert.match(out, /Faucet kabul etti: 10 FLOP \(işlem 0xok\)/);
  const claims = claimsOf(w);
  assert.equal(claims.length, 3);
  assert.equal(new Set(claims.map((c) => c[1])).size, 1, "one nonce");
  assert.equal(new Set(claims.map((c) => c[2])).size, 1, "one signature: the same signed request");
  assert.equal(journalOf().faucet, null);
});

test("claim: a claim still queued keeps its nonce and signature; the next claim shows the grant", async () => {
  const pending = { success: false, outcome: "unknown", reason: "grant_pending", status: 503, retryAfterSeconds: 5, error: "Claim status unavailable. Reconcile the original nonce." };
  const w = world({ faucet: [STILL_PENDING, pending, STILL_PENDING, STILL_PENDING, { success: true, outcome: "accepted", amount: 10, txHash: "0xlater" }] });
  const first = await run(w, ["claim", "--keystore", keystore]);
  assert.match(first.out, /Talep faucet'in sırasında; hibe sırası gelince bu cüzdana gönderilir\. Birkaç dakika sonra claim'i yeniden çalıştır/);
  assert.doesNotMatch(first.out, /Faucet vermedi|meşgul/);
  const kept = journalOf().faucet;
  assert.equal(kept.nonce, claimsOf(w)[0][1]);
  assert.match(kept.signature, /^0x[0-9a-f]{128}$/);
  w.clock.ms += 10 * 60e3;
  const second = await run(w, ["claim", "--keystore", keystore]);
  assert.match(second.out, /Faucet kabul etti: 10 FLOP \(işlem 0xlater\)/);
  const claims = claimsOf(w);
  assert.equal(claims.length, 5);
  assert.equal(new Set(claims.map((c) => `${c[1]} ${c[2]}`)).size, 1, "the same nonce and signature every time");
  assert.equal(journalOf().faucet, null);
});

test("claim: a receipt outranks its status read; a failed transfer is final and signs a higher nonce", async () => {
  const blockedRead = { success: false, outcome: "unknown", reason: "grant_pending", status: 403, error: "Claim status unavailable. Reconcile the original nonce." };
  const failed = { success: false, outcome: "refused", status: 502, reason: "transfer_failed", error: "Faucet request failed: HTTP 502 - transfer failed" };
  const w = world({ faucet: [blockedRead, failed, { success: true, outcome: "accepted", amount: 10, txHash: "0xok" }] });
  const { out } = await run(w, ["claim", "--keystore", keystore, "--lang", "en"]);
  assert.doesNotMatch(out, /Cloudflare/);
  assert.match(out, /The claim is in the faucet's queue and the grant is not sent yet; asking again with the same request in 60 s \(1\/4; it is never paid twice\)/);
  assert.match(out, /The faucet could not send the grant \(nothing was paid\); trying again with a new claim number in 60 s \(2\/4\)/);
  assert.match(out, /Faucet accepted: 10 FLOP \(tx 0xok\)/);
  const claims = claimsOf(w).map((c) => [BigInt(c[1]), c[2]]);
  assert.equal(claims[0][0], claims[1][0], "the queued claim is asked again as it is");
  assert.ok(claims[2][0] > claims[1][0], "a higher nonce after the failed transfer");
  assert.notEqual(claims[2][1], claims[1][1]);
});

test("claim --retry-minutes asks a full faucet with the same request until it takes the claim", async () => {
  const w = world({ faucet: [CAPACITY_FULL, CAPACITY_FULL, CAPACITY_FULL, STILL_PENDING, { success: true, outcome: "accepted", amount: 10, txHash: "0xok" }] });
  const { out } = await run(w, ["claim", "--keystore", keystore, "--retry-minutes", "30"]);
  assert.match(out, /… 1\. deneme: faucet meşgul \(kapasite dolu\); yaklaşık 30 dk daha denenecek/);
  assert.match(out, /… 4\. deneme: talep faucet'in sırasında, hibe henüz gönderilmedi; aynı talep yeniden sorulacak/);
  assert.match(out, /Faucet kabul etti: 10 FLOP/);
  const claims = claimsOf(w);
  assert.equal(claims.length, 5);
  assert.equal(new Set(claims.map((c) => `${c[1]} ${c[2]}`)).size, 1, "the same signed request throughout");
});

test("claim: a faucet busy to the end pays nothing and keeps no nonce", async () => {
  const busy = { success: false, outcome: "unknown", status: 503, error: "Faucet request failed: HTTP 503 - Faucet busy; retry with the same nonce", retryAfterSeconds: 1 };
  const w = world({ faucet: [busy, busy, busy, busy] });
  const { out } = await run(w, ["claim", "--keystore", keystore]);
  assert.match(out, /Faucet şu an meşgul \(Faucet busy; retry with the same nonce\); hiçbir şey ödenmedi\. Birkaç saat sonra claim'i yeniden çalıştır ya da daha uzun denemesi için komutun sonuna --retry-minutes 180 ekle/);
  const nonces = w.calls.filter((c) => c[0] === "claim").map((c) => c[1]);
  assert.equal(nonces.length, 4);
  assert.equal(new Set(nonces).size, 4);
  assert.equal(journalOf().faucet, null, "the next claim signs a new nonce");
});

test("claim --retry-minutes keeps asking a full queue with new nonces until a place opens", async () => {
  const full = { success: false, outcome: "refused", status: 503, reason: "faucet_busy", error: "Faucet request failed: HTTP 503 - The claim queue is full. This attempt did not reach the faucet.", retryAfterSeconds: 1 };
  const w = world({ faucet: [full, full, full, full, full, { success: true, outcome: "accepted", amount: 10, txHash: "0xok" }] });
  const start = w.clock.ms;
  const { out } = await run(w, ["claim", "--keystore", keystore, "--retry-minutes", "6"]);
  assert.match(out, /meşgulse 6 dakika boyunca tekrar denenecek/);
  assert.match(out, /… 1\. deneme: faucet meşgul \(kuyruk dolu\); yaklaşık 6 dk daha denenecek/);
  assert.match(out, /Faucet kabul etti: 10 FLOP \(işlem 0xok\)/);
  const nonces = w.calls.filter((c) => c[0] === "claim").map((c) => BigInt(c[1]));
  assert.equal(nonces.length, 6);
  assert.ok(nonces.every((n, i) => i === 0 || n > nonces[i - 1]), "a new, higher nonce each time");
  assert.equal(w.clock.ms - start, 5 * 60000, "60 s between tries");
  assert.equal(journalOf().faucet, null);
});

test("claim --retry-minutes stops at its deadline, and at once on a long 429", async () => {
  const full = { success: false, outcome: "refused", status: 503, reason: "faucet_busy", error: "Faucet request failed: HTTP 503 - The claim queue is full. This attempt did not reach the faucet.", retryAfterSeconds: 1 };
  const w = world({ faucet: Array(10).fill(full) });
  const { out } = await run(w, ["claim", "--keystore", keystore, "--retry-minutes", "2"]);
  assert.match(out, /3 denemede faucet'te yer açılmadı \(kuyruk dolu\); hiçbir şey ödenmedi/);
  assert.equal(w.calls.filter((c) => c[0] === "claim").length, 3);
  assert.equal(journalOf().faucet, null);
  const limited = { success: false, outcome: "refused", status: 429, error: "Faucet request failed: HTTP 429 - Too Many Requests", retryAfterSeconds: 1200 };
  const w2 = world({ faucet: [full, limited, full] });
  const second = await run(w2, ["claim", "--keystore", keystore, "--retry-minutes", "60"]);
  assert.match(second.out, /Faucet bu internet bağlantısını kısa süreliğine sınırladı \(HTTP 429, çok sık istek\)\. 20 dakika sonra claim'i bir kez çalıştır/);
  assert.equal(w2.calls.filter((c) => c[0] === "claim").length, 2, "no retry into a long rate limit");
  assert.notEqual(journalOf().faucet, null, "the nonce is kept");
  const bad = await run(w2, ["claim", "--keystore", keystore, "--retry-minutes", "0"]);
  assert.match(bad.out, /Hata: --retry-minutes için pozitif bir tam sayı yaz/);
});

test("claim: a nonce below the address's previous one is raised once and retried", async () => {
  const reused = { success: false, outcome: "refused", status: 409, reason: "nonce_reused", error: "Faucet request failed: HTTP 409 - Nonce already used; sign a nonce greater than 9795611691629000000" };
  const w = world({ faucet: [reused, { success: true, outcome: "accepted", amount: 10, txHash: "0xok" }] });
  const { out } = await run(w, ["claim", "--keystore", keystore]);
  assert.match(out, /Faucet daha büyük bir talep numarası istedi/);
  assert.match(out, /Faucet kabul etti: 10 FLOP/);
  const nonces = w.calls.filter((c) => c[0] === "claim").map((c) => c[1]);
  assert.deepEqual(nonces.slice(1), ["9795611691629000001"]);
});

test("an unreachable RPC gets a plain message", async () => {
  const w = world();
  const urls = [];
  w.deps.sdk = { ...w.deps.sdk, FlopClient: { createWithKeypair: async (rpc) => {
    urls.push(rpc);
    throw new Error(`RPC unreachable: could not connect to ${rpc}: RPC unreachable: connection to ${rpc} timed out after 60 seconds`);
  } } };
  const start = w.clock.ms;
  const { code, out } = await run(w, ["status", "--keystore", keystore]);
  assert.equal(code, 1);
  assert.match(out, /Hata: FLOP ağına bağlanılamadı \(testnet\.flop\.network, flop-testnet-rpc\.publicnode\.com, flop-testnet-rpc\.rubynodes\.io\): ağ şu an çok yavaş/);
  assert.equal(process.env.FLOP_RPC_TIMEOUT_MS, "60000");
  // Each round tries the official endpoint, then the two backups; the rounds go again with growing pauses
  // (10, 20, 40, 60, 60, 60 s) for about five minutes before giving up. The backups are named in the first round only.
  assert.equal((out.match(/Ağa bağlanılamadı; \d+ sn sonra tekrar denenecek/g) ?? []).length, 6, out);
  assert.equal((out.match(/yanıt vermedi; yedek uç deneniyor/g) ?? []).length, 2, out);
  assert.equal(urls.length, 21);
  assert.deepEqual(urls.slice(0, 4), ["wss://testnet.flop.network", "wss://flop-testnet-rpc.publicnode.com", "wss://flop-testnet-rpc.rubynodes.io", "wss://testnet.flop.network"]);
  assert.equal(w.clock.ms - start, 250e3);
});

test("a named --rpc is used alone, without the backups", async () => {
  const w = world();
  const urls = [];
  w.deps.sdk = { ...w.deps.sdk, FlopClient: { createWithKeypair: async (rpc) => {
    urls.push(rpc);
    throw new Error(`RPC unreachable: could not connect to ${rpc}: [object ErrorEvent]`);
  } } };
  const { code, out } = await run(w, ["status", "--keystore", keystore, "--rpc", "wss://rpc.example.org"]);
  assert.equal(code, 1);
  assert.match(out, /Hata: FLOP ağına bağlanılamadı \(wss:\/\/rpc\.example\.org\): ağ şu an çok yavaş/);
  assert.doesNotMatch(out, /yedek/);
  assert.equal(urls.length, 7);
  assert.ok(urls.every((u) => u === "wss://rpc.example.org"), urls.join(" "));
});

test("without --rpc, an official endpoint that does not connect falls back to a community one at once", async () => {
  const w = world();
  const create = w.deps.sdk.FlopClient.createWithKeypair;
  const urls = [];
  w.deps.sdk = { ...w.deps.sdk, FlopClient: { createWithKeypair: async (rpc, ...a) => {
    urls.push(rpc);
    if (rpc === "wss://testnet.flop.network") throw new Error("RPC unreachable: could not connect to wss://testnet.flop.network: [object ErrorEvent]");
    return create(rpc, ...a);
  } } };
  const start = w.clock.ms;
  const { code, out } = await run(w, ["status", "--keystore", keystore]);
  assert.equal(code, 0, out);
  assert.deepEqual(urls, ["wss://testnet.flop.network", "wss://flop-testnet-rpc.publicnode.com"]);
  assert.match(out, /Ağa bağlanılıyor: wss:\/\/testnet\.flop\.network/);
  assert.match(out, /testnet\.flop\.network yanıt vermedi; yedek uç deneniyor: wss:\/\/flop-testnet-rpc\.publicnode\.com/);
  assert.match(out, /Yedek RPC ucuna bağlanıldı: wss:\/\/flop-testnet-rpc\.publicnode\.com \(FLOP testnet olduğu doğrulandı/);
  assert.match(out, /Bakiye: 2(\.0+)? FLOP/);
  assert.equal(w.clock.ms - start, 0, "no pause before a backup");
});

test("a backup serving another chain is left out; the next backup is used", async () => {
  const w = world();
  const create = w.deps.sdk.FlopClient.createWithKeypair;
  const urls = [];
  w.deps.sdk = { ...w.deps.sdk, FlopClient: { createWithKeypair: async (rpc, ...a) => {
    urls.push(rpc);
    if (rpc === "wss://testnet.flop.network") throw new Error("RPC unreachable: could not connect to wss://testnet.flop.network: 1006:: Abnormal Closure");
    if (rpc === "wss://flop-testnet-rpc.publicnode.com") {
      throw Object.assign(new Error(`genesis mismatch: ${rpc} serves genesis 0x${"01".repeat(32)}, expected ${TESTNET_GENESIS}`), { code: "GENESIS_MISMATCH" });
    }
    return create(rpc, ...a);
  } } };
  const { code, out } = await run(w, ["status", "--keystore", keystore]);
  assert.equal(code, 0, out);
  assert.deepEqual(urls, ["wss://testnet.flop.network", "wss://flop-testnet-rpc.publicnode.com", "wss://flop-testnet-rpc.rubynodes.io"]);
  assert.match(out, /flop-testnet-rpc\.publicnode\.com başka bir zincir sunuyor; bu çalıştırmada kullanılmayacak/);
  assert.match(out, /Yedek RPC ucuna bağlanıldı: wss:\/\/flop-testnet-rpc\.rubynodes\.io/);
});

test("the official endpoint serving another chain stops at once, without trying the backups", async () => {
  const w = world();
  const urls = [];
  w.deps.sdk = { ...w.deps.sdk, FlopClient: { createWithKeypair: async (rpc) => {
    urls.push(rpc);
    throw Object.assign(new Error(`genesis mismatch: ${rpc} serves genesis 0x${"01".repeat(32)}, expected ${TESTNET_GENESIS}`), { code: "GENESIS_MISMATCH" });
  } } };
  const { code, out } = await run(w, ["status", "--keystore", keystore]);
  assert.equal(code, 1);
  assert.deepEqual(urls, ["wss://testnet.flop.network"]);
  assert.match(out, /genesis mismatch/);
});

test("miners: the read-only connection falls back too", async () => {
  const w = world();
  const connect = w.deps.sdk.connectFlopApi;
  const urls = [];
  w.deps.sdk = { ...w.deps.sdk, connectFlopApi: async (rpc, ...a) => {
    urls.push(rpc);
    if (rpc === "wss://testnet.flop.network") throw new Error("RPC unreachable: could not connect to wss://testnet.flop.network: 503");
    return connect(rpc, ...a);
  } };
  const { code, out } = await run(w, ["miners", "--no-github"]);
  assert.equal(code, 0, out);
  assert.deepEqual(urls, ["wss://testnet.flop.network", "wss://flop-testnet-rpc.publicnode.com"]);
  assert.match(out, /Yedek RPC ucuna bağlanıldı: wss:\/\/flop-testnet-rpc\.publicnode\.com/);
});

test("claim: a rate-limited faucet (429 page) keeps the request for later and prints no HTML", async () => {
  const limited = { success: false, outcome: "refused", status: 429, error: "Faucet request failed: HTTP 429 - <!doctype html>\n<!--[if lt IE 7]> <html class=\"no-js ie6 oldie\" lang=\"en-US\"> <![endif]-->" };
  const w = world({ faucet: [limited] });
  const { out } = await run(w, ["claim", "--keystore", keystore]);
  assert.match(out, /Faucet bu internet bağlantısını kısa süreliğine sınırladı \(HTTP 429/);
  assert.doesNotMatch(out, /doctype|<html/i);
  assert.equal(w.calls.filter((c) => c[0] === "claim").length, 1, "no retry into a rate limit");
  assert.notEqual(journalOf().faucet, null, "the nonce is kept");
});

test("typos and stray words stop with a plain explanation; amounts accept a comma", async () => {
  const w = world();
  const typo = await run(w, ["spend", "--keystore", keystore, "--yes", "--budgte", "5"]);
  assert.equal(typo.code, 2);
  assert.match(typo.out, /Anlaşılmayan seçenek: --budgte\. Yazımı kontrol et/);
  const stray = await run(w, ["spend", "--keystore", keystore, "--yes", "--prompt", "merhaba", "dünya"]);
  assert.equal(stray.code, 2);
  assert.match(stray.out, /Komutta anlaşılmayan kelime var: dünya/);
  const bad = await run(w, ["miners", "--no-github", "--max-per-session", "3FLOP"]);
  assert.equal(bad.code, 1);
  assert.match(bad.out, /Hata: --max-per-session için bir FLOP tutarı yaz, ör\. 3 ya da 0\.9 \(yazılan: "3FLOP"\)/);
  const comma = await run(w, ["miners", "--no-github", "—max-per-session", "1,0"]);
  assert.equal(comma.code, 0, comma.out);
  assert.match(comma.out, /pc2-flop\.a8journey\.com +qwen\/qwen3-8b .* ödeme 0\.9000 FLOP/);
  assert.equal(w.calls.some((c) => c[0] === "session"), false);
});

test("a wrong wallet path or the identity backup stops with a plain explanation", async () => {
  const w = world();
  const dir = mkdtempSync(join(tmpdir(), "kfa-wallet-"));
  const missing = await run(w, ["status", "--keystore", join(dir, "flop-wallet-XXXX.json")]);
  assert.equal(missing.code, 1);
  assert.match(missing.out, /Hata: Cüzdan dosyası bulunamadı: .*flop-wallet-XXXX\.json\. Komuttaki/);
  const backup = join(dir, "technocore-identity-test.json");
  writeFileSync(backup, JSON.stringify({ v: 1, did: "did:key:z6MkTest", ciphertext: "00" }));
  const wrong = await run(w, ["status", "--keystore", backup]);
  assert.equal(wrong.code, 1);
  assert.match(wrong.out, /Hata: Bu dosya bir FLOP cüzdan dosyası değil: .*technocore-identity-test\.json/);
  const notes = join(dir, "notes.txt");
  writeFileSync(notes, "not json");
  const en = await run(w, ["status", "--keystore", notes, "--lang", "en"]);
  assert.equal(en.code, 1);
  assert.match(en.out, /error: This is not a FLOP wallet file: .*notes\.txt/);
  assert.equal(w.calls.length, 0, "nothing is contacted");
});

test("claim --retry-minutes waits out a short 429, a lost connection and an unclear answer", async () => {
  const full = { success: false, outcome: "refused", status: 503, reason: "faucet_busy", error: "Faucet request failed: HTTP 503 - The claim queue is full. This attempt did not reach the faucet.", retryAfterSeconds: 1 };
  const limited = { success: false, outcome: "refused", status: 429, error: "Faucet request failed: HTTP 429 - error code: 1015", retryAfterSeconds: 60 };
  const lost = { success: false, outcome: "refused", error: "TypeError: fetch failed" };
  const unclear = { success: false, outcome: "unknown", error: "Faucet request outcome unknown: TypeError: fetch failed" };
  const w = world({ faucet: [full, limited, lost, unclear, full, { success: true, outcome: "accepted", amount: 10, txHash: "0xok" }] });
  const start = w.clock.ms;
  const { out } = await run(w, ["claim", "--keystore", keystore, "--retry-minutes", "30"]);
  assert.match(out, /Faucet çok sık istek uyarısı verdi \(HTTP 429\); 5 dakika bekleyip aynı talebi yeniden göndereceğim/);
  assert.match(out, /Faucet'e ulaşılamadı \(TypeError: fetch failed\); 60 sn sonra yeniden denenecek/);
  assert.match(out, /Faucet'in cevabı belirsiz \(Faucet request outcome unknown: TypeError: fetch failed\); aynı talep 60 sn sonra yeniden gönderilecek/);
  assert.match(out, /Faucet kabul etti: 10 FLOP \(işlem 0xok\)/);
  assert.doesNotMatch(out, /Faucet vermedi/);
  const nonces = w.calls.filter((c) => c[0] === "claim").map((c) => BigInt(c[1]));
  assert.equal(nonces.length, 6);
  assert.ok(nonces[0] < nonces[1], "a new nonce after a busy answer");
  assert.ok(nonces[1] === nonces[2] && nonces[2] === nonces[3] && nonces[3] === nonces[4], "the same request after a 429, a lost connection and an unclear answer");
  assert.ok(nonces[4] < nonces[5], "a new nonce after the next busy answer");
  assert.equal(w.clock.ms - start, (60 + 300 + 60 + 60 + 60) * 1000);
  assert.equal(journalOf().faucet, null);
});

test("claim: a faucet that cannot be reached is named plainly, and nothing is kept", async () => {
  const lost = { success: false, outcome: "refused", error: "TypeError: fetch failed" };
  const w = world({ faucet: [lost] });
  const { out } = await run(w, ["claim", "--keystore", keystore]);
  assert.match(out, /Faucet'e ulaşılamadı \(TypeError: fetch failed\); talep gitmedi, hiçbir şey ödenmedi/);
  assert.doesNotMatch(out, /Faucet vermedi/);
  assert.equal(w.calls.filter((c) => c[0] === "claim").length, 1);
  assert.equal(journalOf().faucet, null);
});

test("claim --retry-minutes runs at most 720 minutes and keeps the Mac awake; a plain claim does not", async () => {
  const w = world();
  let awake = 0;
  w.deps.keepAwake = () => {
    awake++;
    return true;
  };
  const { out } = await run(w, ["claim", "--keystore", keystore, "--retry-minutes", "999"]);
  assert.match(out, /meşgulse 720 dakika boyunca tekrar denenecek/);
  assert.match(out, /Mac bu deneme bitene kadar uykuya geçmeyecek; kapağı kapatma/);
  assert.match(out, /Faucet kabul etti: 10 FLOP/);
  assert.equal(awake, 1);
  const plain = await run(w, ["claim", "--keystore", keystore]);
  assert.doesNotMatch(plain.out, /uykuya/);
  assert.equal(awake, 1, "a plain claim leaves sleep alone");
});

test("claim finalizes a settling payment first; status and claim name one still in its window", async () => {
  const w = world();
  const ready = u8aToHex(randomBytes(32));
  const later = u8aToHex(randomBytes(32));
  w.chain.channels.set(ready, { state: "Settling", openedAt: 460900n, maxDuration: 1035n, escrow: parseFlop("0.9"), challengeEnd: w.chain.block - 1n });
  w.chain.channels.set(later, { state: "Settling", openedAt: 460900n, maxDuration: 1035n, escrow: parseFlop("0.9"), challengeEnd: w.chain.block + 5000n });
  const entry = (id, channelId) => ({ id, channelId, miner: GOOD.address, endpoint: GOOD.endpoint, model: "qwen/qwen3-8b", escrow: "900000000000000000", status: "settling", createdAt: "2026-12-01T10:00:00.000Z" });
  writeFileSync(join(home, `journal-${agent.address}.json`), JSON.stringify({ version: 1, address: agent.address, faucet: null, channels: [entry("a", ready), entry("b", later)] }));
  const status = await run(w, ["status", "--keystore", keystore]);
  assert.match(status.out, /Kayıt: 0 tamamlanmış oturum/, "a settling payment is not counted as done");
  assert.match(status.out, /Dikkat: 2 oturumun ödemesi henüz kesinleşmedi/);
  const claim = await run(w, ["claim", "--keystore", keystore]);
  assert.match(claim.out, /Ödeme kesinleştirildi: miner'a/);
  assert.match(claim.out, /Dikkat: 1 oturumun ödemesi henüz kesinleşmedi/);
  assert.match(claim.out, /Faucet kabul etti: 10 FLOP/);
  assert.deepEqual(w.calls.filter((c) => c[0] === "finalize" || c[0] === "claim").map((c) => c[0]), ["finalize", "claim"], "finalized before the claim");
  assert.deepEqual(journalOf().channels.map((c) => c.status), ["settled", "settling"]);
});

test("claim: the faucet's own refusals stop at once and say why, even when they come as a 429", async () => {
  const at = "2026-12-02T09:30:00.000Z";
  const local = (iso, locale) => new Date(iso).toLocaleString(locale, { dateStyle: "short", timeStyle: "short" });
  const walletCap = { success: false, outcome: "refused", status: 429, reason: "agent_daily_cap", error: "Faucet request failed: HTTP 429 - This wallet already claimed in the last 24 hours", retryAfterSeconds: 43200, nextEligibleAt: at };
  const w = world({ faucet: [walletCap, walletCap] });
  const one = await run(w, ["claim", "--keystore", keystore, "--retry-minutes", "120"]);
  assert.ok(one.out.includes(`Bu cüzdan faucet'in 24 saatlik hibe sınırına ulaştı. Bir sonraki talep: ${local(at, "tr-TR")}`), one.out);
  assert.doesNotMatch(one.out, /çok sık istek/);
  assert.equal(w.calls.filter((c) => c[0] === "claim").length, 1, "no retry into the wallet's own cap");
  assert.equal(journalOf().faucet, null);

  const shared = { success: false, outcome: "refused", status: 429, reason: "daily_cap", error: "Faucet request failed: HTTP 429 - Daily cap reached", retryAfterSeconds: 3600, nextFreeAt: at };
  const w2 = world({ faucet: [shared] });
  const two = await run(w2, ["claim", "--keystore", keystore]);
  assert.ok(two.out.includes(`Faucet'in herkes için ortak günlük sınırı doldu; hiçbir şey ödenmedi. ${local(at, "tr-TR")} sonrasında`), two.out);
  assert.notEqual(journalOf().faucet, null, "after the shared cap the same request goes again");

  const noSpend = { success: false, outcome: "refused", status: 403, reason: "agent_spend_missing", action: "fix_request", error: "Faucet request failed: HTTP 403 - The previous grant has no settled spend" };
  const w3 = world({ faucet: [noSpend] });
  const three = await run(w3, ["claim", "--keystore", keystore, "--lang", "en"]);
  assert.match(three.out, /No grant: the faucet sees less than 0\.425 FLOP of settled payments to independent miners since your last grant/);
  assert.doesNotMatch(three.out, /Cloudflare/);
  assert.equal(journalOf().faucet, null);
});

test("claim --retry-minutes stops at once when Cloudflare blocks the connection (403)", async () => {
  const blocked = { success: false, outcome: "refused", error: "Error: Faucet chain query failed: HTTP 403" };
  const w = world({ faucet: [blocked, blocked, blocked] });
  const { out } = await run(w, ["claim", "--keystore", keystore, "--retry-minutes", "120"]);
  assert.match(out, /Faucet'in önündeki Cloudflare bu bağlantıyı engelledi \(Error: Faucet chain query failed: HTTP 403\); talep faucet'e ulaşmadı/);
  assert.equal(w.calls.filter((c) => c[0] === "claim").length, 1, "no retry into a block");
  assert.doesNotMatch(out, /ulaşılamadı \(/);
});

const feeProbe = (fees) => ({ system: { remark: () => ({ paymentInfo: async () => ({ partialFee: fees.length > 1 ? fees.shift() : fees[0] }) }) } });

test("spend: shows the network fee; high fees stop an unattended run, --ignore-fees goes ahead, rising fees stop the next session", async () => {
  const high = world();
  high.api.tx = feeProbe([parseFlop("0.02")]);
  const a = await run(high, ["spend", "--keystore", keystore, "--yes", "--no-github", "--budget", "0.1", "--sessions", "2"]);
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /Ağ ücreti şu an: kanal açma ~0\.1000 FLOP \(her oturumda\), oturum olmazsa iade ~0\.1600 FLOP daha \(ödemeye ek\)/);
  assert.match(a.out, /Ağ ücretleri şu an çok yüksek/);
  assert.match(a.out, /--ignore-fees ekle/);
  assert.equal(high.calls.filter((c) => c[0] === "session").length, 0, "nothing is opened while fees are this high");

  const b = await run(high, ["spend", "--keystore", keystore, "--yes", "--no-github", "--budget", "0.1", "--sessions", "2", "--ignore-fees"]);
  assert.equal(b.code, 0, b.out);
  assert.doesNotMatch(b.out, /çok yüksek/);
  assert.equal(high.calls.filter((c) => c[0] === "session").length, 2, b.out);

  const rising = world();
  rising.api.tx = feeProbe([parseFlop("0.001"), parseFlop("0.4")]);
  const c = await run(rising, ["spend", "--keystore", keystore, "--yes", "--no-github", "--budget", "0.2", "--sessions", "3"]);
  assert.equal(c.code, 0, c.out);
  assert.match(c.out, /kanal açma ~0\.0050 FLOP/);
  assert.match(c.out, /Ağ ücretleri yükseldi \(oturum başına ~2\.0000 FLOP\); harcama durduruldu/);
  assert.equal(rising.calls.filter((x) => x[0] === "session").length, 1, c.out);

  const low = world();
  low.api.tx = feeProbe([parseFlop("0.001")]);
  const d = await run(low, ["spend", "--keystore", keystore, "--yes", "--no-github", "--budget", "0.1", "--sessions", "2", "--lang", "en"]);
  assert.match(d.out, /Network fees right now: ~0\.0050 FLOP to open a channel \(every session\), ~0\.0080 FLOP more for the refund if a session fails/);
  assert.match(d.out, /Network fees: ~0\.0168 FLOP\./, "two opens at the world's 0.0084 FLOP each");
  assert.doesNotMatch(d.out, /very high/);
  assert.equal(low.calls.filter((x) => x[0] === "session").length, 2, d.out);
});

test("spend: the SDK's fee ceiling stops the run at once; nothing is paid and no miner is blamed", async () => {
  const w = world({ sessions: ["feeCap", "success", "success"] });
  const { code, out } = await run(w, ["spend", "--keystore", keystore, "--yes", "--no-github", "--budget", "1", "--sessions", "3"]);
  assert.equal(code, 0, out);
  assert.match(out, /Ağ ücreti çarpanı şu an 62\.3x; FLOP'un SDK'sı 50x üstünde yeni oturum açmıyor\. Oturum açılmadı, para gitmedi\./);
  assert.equal(w.calls.filter((c) => c[0] === "session").length, 1, "no other miner is tried");
  assert.doesNotMatch(out, /Oturum olmadı|Üst üste/);
  assert.equal(existsJournal(), false, "nothing was submitted, nothing journaled");
  assert.match(out, /Yine de harcamak istersen komutun sonuna --max-fee-multiplier 100 ekle/);

  const raised = world({ sessions: ["feeCap"] });
  const r = await run(raised, ["spend", "--keystore", keystore, "--yes", "--no-github", "--budget", "1", "--max-fee-multiplier", "60"]);
  assert.match(r.out, /SDK'sı 50x üstünde yeni oturum açmıyor/);
  assert.doesNotMatch(r.out, /--max-fee-multiplier 100 ekle/, "no hint once the user set a ceiling");

  const en = world({ sessions: ["feeCap"] });
  const e = await run(en, ["spend", "--keystore", keystore, "--yes", "--no-github", "--budget", "1", "--lang", "en"]);
  assert.match(e.out, /The network fee multiplier is 62\.3x right now; FLOP's SDK opens no new session above 50x\./);
});

/** The chain's fee multiplier for the test world, one value per read (the last one stays). */
const multiplierProbe = (values) => ({ nextFeeMultiplier: async () => ({ toString: () => String(values.length > 1 ? values.shift() : values[0]) }) });
const X = (n) => BigInt(Math.round(n * 10)) * 10n ** 17n;

test("spend above 50x: an attended run warns with the fee and asks; yes lifts the ceiling to 100x, no stops", async () => {
  const w = world({ sessions: ["success"] });
  w.chain.balance = parseFlop("10");
  w.api.query.transactionPayment = multiplierProbe([X(96.5)]);
  const priced = (fee) => () => ({ paymentInfo: async () => ({ partialFee: parseFlop(fee) }) });
  w.api.tx = { computeChannel: { forceOpen: priced("0.73"), timeout: priced("1.35") }, system: { remark: priced("0.15") } };
  const asked = [];
  w.deps.confirm = async (question) => {
    asked.push(question);
    return true;
  };
  const yes = await run(w, ["spend", "--keystore", keystore, "--no-github", "--sessions", "1", "--per-session", "1", "--max-per-session", "1.1", "--budget", "1"]);
  assert.equal(yes.code, 0, yes.out);
  assert.match(yes.out, /Ağ ücreti şu an: kanal açma ~0\.7300 FLOP \(her oturumda\), oturum olmazsa iade ~1\.3500 FLOP daha/, "priced on the real calls, not the remark");
  assert.match(yes.out, /Ağ ücreti çarpanı şu an 96\.5x\. 50 katın üstünde harcamayı tavsiye etmiyoruz: şu an her oturumda kanal açma ~0\.7300 FLOP, oturum olmazsa iade ~1\.3500 FLOP daha ücret ödenir/);
  assert.match(yes.out, /Özet: 1 oturum tamam, 0 olmadı\. Harcanan: \d+\.\d+ FLOP\. Ağ ücretleri: ~0\.0084 FLOP\./);
  assert.deepEqual(asked.map((q) => q.split(" (")[0].slice(0, 30)), ["Yine de devam edilsin mi?", "Plan: miner'lara en çok 1.0000"]);
  assert.doesNotMatch(yes.out, /Ağ ücretleri şu an çok yüksek/, "one warning, not two");
  assert.deepEqual(w.calls.filter((c) => c[0] === "session").map((c) => c[4]), [100n * 10n ** 18n]);

  const n = world({ sessions: ["success"] });
  n.api.query.transactionPayment = multiplierProbe([X(96.5)]);
  n.api.tx = feeProbe([parseFlop("0.22")]);
  n.deps.confirm = async () => false;
  const no = await run(n, ["spend", "--keystore", keystore, "--no-github", "--sessions", "1"]);
  assert.match(no.out, /Yine de devam edilsin mi|İptal edildi\./);
  assert.match(no.out, /İptal edildi\./);
  assert.equal(n.calls.some((c) => c[0] === "session"), false, "nothing is paid");
});

test("spend above 50x: an unattended run does not go on unless the user set the ceiling; a rise during a run stops it", async () => {
  const w = world({ sessions: ["success", "success"] });
  w.chain.balance = parseFlop("10");
  w.api.query.transactionPayment = multiplierProbe([X(72)]);
  w.api.tx = feeProbe([parseFlop("0.17")]);
  const stopped = await run(w, ["spend", "--keystore", keystore, "--yes", "--no-github", "--sessions", "1"]);
  assert.equal(stopped.code, 0, stopped.out);
  assert.match(stopped.out, /Ağ ücreti çarpanı şu an 72x\. 50 katın üstünde harcamayı tavsiye etmiyoruz/);
  assert.match(stopped.out, /--yes ile çalışırken araç 50 katın üstünde harcamaz\. Yine de harcamak için komutun sonuna --max-fee-multiplier 100 ekle\./);
  assert.equal(w.calls.some((c) => c[0] === "session"), false);

  const set = await run(w, ["spend", "--keystore", keystore, "--yes", "--no-github", "--sessions", "1", "--per-session", "0.5", "--budget", "1", "--max-fee-multiplier", "100"]);
  assert.equal(set.code, 0, set.out);
  assert.doesNotMatch(set.out, /tavsiye etmiyoruz|Ağ ücretleri şu an çok yüksek/, "a ceiling the user set accepts the fees under it");
  assert.deepEqual(w.calls.filter((c) => c[0] === "session").map((c) => c[4]), [100n * 10n ** 18n]);

  const rise = world({ sessions: ["success", "success"] });
  rise.api.query.transactionPayment = multiplierProbe([X(30), X(64)]); // at the start, then before the second session
  rise.api.tx = feeProbe([parseFlop("0.07")]);
  const r = await run(rise, ["spend", "--keystore", keystore, "--yes", "--no-github", "--sessions", "2", "--per-session", "0.5", "--budget", "1", "--ignore-fees"]);
  assert.equal(rise.calls.filter((c) => c[0] === "session").length, 1, r.out);
  assert.match(r.out, /Ağ ücreti çarpanı şu an 64x\. 50 katın üstünde harcamayı tavsiye etmiyoruz/);
  assert.match(r.out, /Özet: 1 oturum tamam/);
});

test("spend --max-fee-multiplier hands the ceiling to the SDK; a bad value stops with a plain message", async () => {
  const w = world({ sessions: ["success", "success", "success"] });
  const plain = await run(w, ["spend", "--keystore", keystore, "--yes", "--no-github", "--sessions", "1"]);
  assert.equal(plain.code, 0, plain.out);
  const hundred = await run(w, ["spend", "--keystore", keystore, "--yes", "--no-github", "--sessions", "1", "--max-fee-multiplier", "100"]);
  assert.equal(hundred.code, 0, hundred.out);
  const comma = await run(w, ["spend", "--keystore", keystore, "--yes", "--no-github", "--sessions", "1", "--max-fee-multiplier", "96,5"]);
  assert.equal(comma.code, 0, comma.out);
  assert.deepEqual(w.calls.filter((c) => c[0] === "session").map((c) => c[4]), [undefined, 100n * 10n ** 18n, 9650n * 10n ** 16n]);
  for (const bad of ["150", "0.5", "çok"]) {
    const b = await run(w, ["spend", "--keystore", keystore, "--yes", "--no-github", "--max-fee-multiplier", bad]);
    assert.equal(b.code, 1);
    assert.match(b.out, /Hata: --max-fee-multiplier için 1 ile 100 arasında bir sayı yaz, ör\. 100/);
  }
  assert.equal(w.calls.filter((c) => c[0] === "session").length, 3, "a bad value pays nothing");
});

test("a dropped connection is waited out; a long outage is named plainly", async () => {
  const w = world();
  const account = w.api.query.system.account;
  let drops = 2;
  w.api.query.system.account = async (...a) => {
    if (drops > 0) {
      drops--;
      throw new Error("WebSocket is not connected");
    }
    return account(...a);
  };
  const short = await run(w, ["status", "--keystore", keystore]);
  assert.equal(short.code, 0, short.out);
  assert.equal((short.out.match(/FLOP ağıyla bağlantı koptu; yeniden bağlanması bekleniyor \(en çok 15 dk\)/g) ?? []).length, 1);
  assert.match(short.out, /Bakiye: 2(\.0+)? FLOP/);

  w.api.query.system.account = async () => {
    throw new Error("No response received from RPC endpoint in 60s");
  };
  const start = w.clock.ms;
  const long = await run(w, ["status", "--keystore", keystore]);
  assert.equal(long.code, 1);
  assert.match(long.out, /Hata: FLOP ağıyla bağlantı uzun süredir yok \(wss:\/\/testnet\.flop\.network\)\. Ağ düzelince komutu yeniden çalıştır/);
  assert.ok(w.clock.ms - start >= 15 * 60e3, "it waited about 15 minutes first");
});

test("claim: a full faucet is asked again no sooner than its 10 s per-IP cooldown", async () => {
  const quick = { ...CAPACITY_FULL, retryAfterSeconds: 3 };
  const w = world({ faucet: [quick, { success: true, outcome: "accepted", amount: 10, txHash: "0xok" }] });
  const { out } = await run(w, ["claim", "--keystore", keystore]);
  assert.match(out, /10 sn sonra aynı talep yeniden gönderiliyor \(1\/4\)/);
  assert.match(out, /Faucet kabul etti: 10 FLOP/);
});

test("a newer version on GitHub is announced after the command, checked at most every 6 hours, and can be turned off", async () => {
  const w = world();
  let asked = 0;
  const base = w.deps.fetch;
  w.deps.fetch = async (url, init) => {
    if (String(url) === "https://api.github.com/repos/kriptolia/flop-agent/contents/package.json?ref=main") {
      asked++;
      assert.equal(init.headers.accept, "application/vnd.github.raw+json");
      return new Response(JSON.stringify({ name: "kriptolia-flop-agent", version: "0.2.0" }), { status: 200 });
    }
    return base(url, init);
  };
  const one = await run(w, ["status", "--keystore", keystore]);
  assert.equal(one.code, 0, one.out);
  assert.ok(one.out.includes(`Yeni sürüm var: 0.2.0 (sende ${VERSION}). Güncellemek için rehberde 9. adım`), one.out);
  const two = await run(w, ["status", "--keystore", keystore, "--lang", "en"]);
  assert.ok(two.out.includes(`A new version is out: 0.2.0 (you have ${VERSION})`), two.out);
  assert.equal(asked, 1, "cached for 6 hours");
  w.clock.ms += 7 * 3600e3;
  await run(w, ["status", "--keystore", keystore]);
  assert.equal(asked, 2, "asked again after 6 hours");
  process.env.KFA_NO_UPDATE_CHECK = "1";
  try {
    w.clock.ms += 7 * 3600e3;
    const off = await run(w, ["status", "--keystore", keystore]);
    assert.doesNotMatch(off.out, /Yeni sürüm/);
    assert.equal(asked, 2);
  } finally {
    delete process.env.KFA_NO_UPDATE_CHECK;
  }
  const quiet = await run(world(), ["status", "--keystore", keystore, "--no-github"]);
  assert.doesNotMatch(quiet.out, /Yeni sürüm/);
});

test("a network runtime this SDK does not know is explained: update the tool", async () => {
  const w = world();
  w.deps.sdk = { ...w.deps.sdk, FlopClient: { createWithKeypair: async () => {
    throw Object.assign(new Error("Unsupported runtime spec version 1014099; qualified spec versions are 1014042, 1014047. Upgrade @flop-labs/sdk to a release supporting this runtime."), { code: "RUNTIME_INCOMPATIBLE" });
  } } };
  const { code, out } = await run(w, ["spend", "--keystore", keystore, "--yes", "--no-github"]);
  assert.equal(code, 1);
  assert.ok(out.includes(`Hata: FLOP ağı güncellendi ve aracın bu sürümü (${VERSION}) yeni ağla çalışamıyor. Aracı güncelle (rehberde 9. adım)`), out);
  assert.match(out, /REHBER\.md#9-güncelleme/);
  assert.equal(w.calls.length, 0);
});

// ---------- 0.1.19 ----------

test("the first connection is tried again with growing pauses until the RPC answers", async () => {
  const w = world();
  const create = w.deps.sdk.FlopClient.createWithKeypair;
  let fails = 2;
  w.deps.sdk = { ...w.deps.sdk, FlopClient: { createWithKeypair: async (...a) => {
    if (fails > 0) {
      fails--;
      throw new Error("RPC unreachable: could not connect to wss://testnet.flop.network: disconnected from wss://testnet.flop.network: 1006:: Abnormal Closure");
    }
    return create(...a);
  } } };
  const start = w.clock.ms;
  // A named endpoint is used alone, so the same endpoint is tried again after each pause.
  const { code, out } = await run(w, ["status", "--keystore", keystore, "--rpc", "wss://testnet.flop.network"]);
  assert.equal(code, 0, out);
  assert.match(out, /Ağa bağlanılamadı; 10 sn sonra tekrar denenecek \(en çok ~5 dk\)/);
  assert.match(out, /Ağa bağlanılamadı; 20 sn sonra tekrar denenecek/);
  assert.match(out, /Bakiye: 2(\.0+)? FLOP/);
  assert.equal(w.clock.ms - start, 30e3);
});

test("spend: --per-session alone sets the session size; a cap below every miner is named at once", async () => {
  const w = world();
  const big = await run(w, ["spend", "--keystore", keystore, "--yes", "--no-github", "--sessions", "1", "--per-session", "0.9", "--budget", "1"]);
  assert.equal(big.code, 0, big.out);
  const sessions = w.calls.filter((c) => c[0] === "session");
  assert.equal(sessions.length, 1, big.out);
  assert.equal(sessions[0][2], parseFlop("0.9"));
  assert.match(big.out, /\[1\] Tamam ✓/);

  const low = await run(w, ["spend", "--keystore", keystore, "--yes", "--no-github", "--sessions", "1", "--per-session", "0.01", "--max-per-session", "0.01"]);
  const hint = low.out.indexOf("Oturum sınırının (0.0100 FLOP) altında uygun miner yok.");
  assert.ok(hint !== -1, low.out);
  assert.ok(hint < low.out.indexOf("Uygun miner yok; 120 sn sonra"), "the cap is named before the first wait");
});

const EMPTY = {
  success: false, outcome: "unknown", status: 503, reason: "low_balance", retryAfterSeconds: 600,
  error: "Faucet request failed: HTTP 503 - The faucet is out of funds: its balance, less grants already reserved, is at its floor. It pays claims again after an operator refills it; retry later. This is not the shared daily limit.",
};

test("claim: an empty faucet keeps the same request; with --retry-minutes it is asked every 10 minutes until refilled", async () => {
  const answers = [EMPTY];
  const w = world({ faucet: answers });
  const plain = await run(w, ["claim", "--keystore", keystore]);
  assert.match(plain.out, /Faucet'in kasası şu an boş; FLOP operatörü doldurunca yeniden hibe veriyor \(bu günlük sınır değil\)/);
  assert.equal(claimsOf(w).length, 1, "a plain claim does not keep asking an empty faucet");
  assert.equal(journalOf().faucet.nonce, claimsOf(w)[0][1], "the request is kept");

  answers.push(EMPTY, EMPTY, EMPTY, { success: true, outcome: "accepted", amount: 30, txHash: "0xok" });
  const start = w.clock.ms;
  const patient = await run(w, ["claim", "--keystore", keystore, "--retry-minutes", "60"]);
  assert.match(patient.out, /Faucet'in kasası boş \(FLOP operatörü dolduracak\); aynı talep 10 dk sonra yeniden gönderilecek, iki kez ödenmez/);
  assert.equal((patient.out.match(/Faucet'in kasası boş \(/g) ?? []).length, 1, "one line per half hour");
  assert.match(patient.out, /Faucet kabul etti: 30 FLOP \(işlem 0xok\)/);
  assert.equal(new Set(claimsOf(w).map((c) => c[1])).size, 1, "the same request every time");
  assert.equal(w.clock.ms - start, 3 * 600e3);
  assert.equal(journalOf().faucet, null);
});

const IP_CAP = { success: false, outcome: "refused", status: 429, reason: "ip_daily_budget", error: "Faucet request failed: HTTP 429 - ip_daily_budget", retryAfterSeconds: 5400 };

test("claim: an IP at its 3 grants a day says when the slot frees; --retry-minutes waits for it with the same request", async () => {
  const answers = [IP_CAP];
  const w = world({ faucet: answers });
  const plain = await run(w, ["claim", "--keystore", keystore]);
  assert.match(plain.out, /Bu internet bağlantısı \(IP\) 24 saatte 3 hibe sınırına ulaştı \(aynı bağlantıdaki tüm cüzdanlar sayılır\)\. İlk hak .+ civarı açılır/);
  assert.doesNotMatch(plain.out, /çok sık istek/);
  assert.equal(claimsOf(w).length, 1);

  answers.push(IP_CAP, { success: true, outcome: "accepted", amount: 12, txHash: "0xok" });
  const start = w.clock.ms;
  const patient = await run(w, ["claim", "--keystore", keystore, "--retry-minutes", "120"]);
  assert.match(patient.out, /ilk hak .+ civarı açılıyor\. O zamana kadar bekleyip aynı talebi göndereceğim/);
  assert.match(patient.out, /Faucet kabul etti: 12 FLOP/);
  assert.equal(w.clock.ms - start, (5400 + 5) * 1000);
  assert.equal(new Set(claimsOf(w).map((c) => c[1])).size, 1);

  answers.push({ ...IP_CAP, retryAfterSeconds: undefined });
  const unknown = await run(w, ["claim", "--keystore", keystore]);
  assert.match(unknown.out, /Birkaç saat sonra claim'i çalıştır ya da --retry-minutes ile bekleyerek dene/);
});

test("spend: a miner that never acknowledged, and its neighbours on the same server, are skipped for 6 hours", async () => {
  const w = world({ sessions: ["refundedBySdk"], github: `Operator: ${THIRD.address} at ${THIRD.endpoint}/` });
  const first = await run(w, ["spend", "--keystore", keystore, "--yes", "--sessions", "1"]);
  assert.match(first.out, /miner08\.95-216-35-23\.sslip\.io kanalı onaylamadı; 6 saat boyunca seçilmeyecek\./);
  assert.match(first.out, /Aynı sunucudaki 1 miner de 6 saat seçilmeyecek\./);
  const miners = () => w.calls.filter((c) => c[0] === "session").map((c) => c[1]);
  assert.deepEqual(miners(), [GOOD.address]);
  const cooling = JSON.parse(readFileSync(join(home, "miner-cooldown.json"), "utf8"));
  assert.ok(GOOD.address in cooling && "server:95-216-35-23" in cooling, JSON.stringify(cooling));

  const second = await run(w, ["spend", "--keystore", keystore, "--yes", "--sessions", "1"]);
  assert.match(second.out, /Son 6 saatte kanal onaylamayan miner'lar ve aynı sunucudakiler: 2 miner atlanıyor\./);
  assert.equal(miners()[1], THIRD.address, "miner02 on the same server is skipped too");
  assert.match(second.out, /\[1\] Tamam ✓/);

  w.clock.ms += 6 * 3600e3 + 1000;
  const third = await run(w, ["spend", "--keystore", keystore, "--yes", "--sessions", "1"]);
  assert.doesNotMatch(third.out, /atlanıyor/);
  assert.equal(miners()[2], GOOD.address);
});

test("spend: an open refunded for another reason does not cool the miner down", async () => {
  const w = world({ sessions: ["refused402"] });
  const { out } = await run(w, ["spend", "--keystore", keystore, "--yes", "--no-github", "--sessions", "1"]);
  assert.doesNotMatch(out, /onaylamadı/);
});

test("spend: a network outage while escrow waits for its refund is waited out, and the refund goes out", async () => {
  const w = world({ sessions: ["stuck"] });
  const getHead = w.api.rpc.chain.getFinalizedHead;
  let outageUntil = null;
  w.api.rpc.chain.getFinalizedHead = async () => {
    if (outageUntil !== null && w.clock.ms < outageUntil) throw new Error("WebSocket is not connected");
    return getHead();
  };
  const runSession = w.deps.sdk.runDirectSession;
  w.deps.sdk = { ...w.deps.sdk, runDirectSession: async (o) => {
    try {
      return await runSession(o);
    } finally {
      outageUntil = w.clock.ms + 40 * 60e3; // 40 minutes without the network, longer than the old 15
    }
  } };
  const { code, out } = await run(w, ["spend", "--keystore", keystore, "--yes", "--no-github", "--sessions", "1"]);
  assert.equal(code, 0, out);
  assert.match(out, /Ağ hatası: WebSocket is not connected \(tekrar denenecek\)/);
  assert.match(out, /İade edildi: 0\.0500 FLOP \(işlem 0xrefund\)/);
  assert.doesNotMatch(out, /İade daha sonra/);
  assert.deepEqual(journalOf().channels.map((c) => c.status), ["refunded"]);
});

test("the polkadot client's connection noise becomes one short note; KFA_DEBUG shows it as it is", async () => {
  const w = world();
  const account = w.api.query.system.account;
  w.api.query.system.account = async (...a) => {
    console.error("2026-12-15 21:25:14", "         API-WS:", "disconnected from wss://testnet.flop.network: 1006:: Abnormal Closure");
    console.error("2026-12-15 21:25:14", "       RPC-CORE:", "getFinalizedHead(): BlockHash:: WebSocket is not connected\nFailed WS Request: {\"method\":\"chain_getFinalizedHead\",\"params\":[]}");
    console.warn("2026-12-15 21:25:16", "         API-WS:", "disconnected from wss://testnet.flop.network: 1006:: Abnormal Closure");
    return account(...a);
  };
  const quiet = await run(w, ["status", "--keystore", keystore]);
  assert.equal(quiet.code, 0, quiet.out);
  assert.doesNotMatch(quiet.out, /API-WS|RPC-CORE|Failed WS Request/);
  assert.equal((quiet.out.match(/FLOP ağıyla bağlantı koptu; araç kendisi yeniden bağlanıyor/g) ?? []).length, 1);
  process.env.KFA_DEBUG = "1";
  try {
    const raw = await run(w, ["status", "--keystore", keystore]);
    assert.match(raw.out, /API-WS: disconnected from/);
  } finally {
    delete process.env.KFA_DEBUG;
  }
});

// ---------- 0.1.20 ----------

test("spend sends a long readings table by default, sized to the miner's rate and the model's context; the screen shows only the question", async () => {
  const w = world();
  // A real-size channel rate (edge-25 reserved 5438 per channel on 17 Dec): the table is then as long as the context allows.
  w.capacities.set(GOOD.address, { block: w.chain.block, cap: 76139n, reserved: 0n, rate: 5438n, free: 76139n, fits: true });
  const seen = [];
  const runDirect = w.deps.sdk.runDirectSession;
  w.deps.sdk = { ...w.deps.sdk, runDirectSession: async (o) => {
    seen.push({ maxTokens: o.maxTokens, prompt: o.prompt });
    return runDirect(o);
  } };
  const { code, out } = await run(w, ["spend", "--keystore", keystore, "--yes", "--no-github", "--sessions", "2", "--budget", "0.1"]);
  assert.equal(code, 0, out);
  assert.equal(seen.length, 2);
  assert.ok(seen.every((x) => x.maxTokens === 1024));
  // No context in the test catalog: the known serving profile of qwen3-8b (40960) leaves room for the whole default.
  const table = 16000;
  for (const x of seen) {
    assert.ok(x.prompt.startsWith("Aşağıda bir hava istasyonunun günlük ölçümleri var"), x.prompt.slice(0, 80));
    assert.match(x.prompt, /\ndate,temp_c,humidity_pct,pressure_hpa,wind_kmh,rain_mm\n\d{4}-\d{2}-\d{2},-?\d+\.\d,\d+,\d+\.\d,\d+\.\d,\d+\.\d\n/);
    assert.ok(x.prompt.length > table && x.prompt.length < table + 600, String(x.prompt.length));
    assert.ok(x.prompt.endsWith(" /no_think"));
  }
  assert.notEqual(seen[0].prompt, seen[1].prompt, "every session gets its own table");
  assert.ok(out.includes(`(+ ~${table} token'lık ölçüm tablosu)`), out);
  assert.doesNotMatch(out, /date,temp_c/);
});

test("the table follows the catalog's context and shrinks for a slow channel rate; a tiny rate or --input-tokens 0 leaves it out", async () => {
  const catalog = new Map([["5Fminer|qwen/qwen3-32b-fp8", { flopPerGn: 20000000000n, gnPerToken: 66n }]]);
  catalog.contexts = new Map([["qwen/qwen3-14b", 40960], ["qwen/qwen3-32b-fp8", 16384]]);
  const s = { inputTokens: 16000, maxTokens: 1024 };
  const big = { block: 1n, cap: 76139n, reserved: 0n, rate: 5438n, free: 76139n, fits: true };
  assert.equal(inputTokensFor({ address: "5Fother", model: "qwen/qwen3-14b", capacity: big }, s, catalog), 16000);
  assert.equal(inputTokensFor({ address: "5Fminer", model: "qwen/qwen3-32b-fp8", capacity: big }, s, catalog), 16384 - 1024 - 1500);
  // 2238 per block × 240 blocks settles ~537k G_n: at 30 G_n a token (× 1.3 for attention) that is ~13.8k tokens, less the reply.
  assert.equal(inputTokensFor({ address: "5Fother", model: "qwen/qwen3-14b", capacity: { ...big, rate: 2238n } }, s, catalog), Math.floor((2238 * 240 * 10) / (30 * 13)) - 1024);
  assert.equal(inputTokensFor({ address: "5Fother", model: "qwen/qwen3-14b", capacity: { ...big, rate: 100n } }, s, catalog), 0);
  assert.equal(inputTokensFor({ address: "5Fother", model: "qwen/qwen3-14b", capacity: big }, { ...s, inputTokens: 0 }, catalog), 0);
  assert.equal(inputTokensFor({ address: "5Fother", model: "qwen/qwen3-14b", capacity: null }, { ...s, inputTokens: 30000 }, catalog), 30000);
});

test("--input-tokens 0 goes back to the rotating detailed questions, --prompt sends only the user's text, and more than 30000 is refused", async () => {
  const w = world();
  w.capacities.set(GOOD.address, { block: w.chain.block, cap: 76139n, reserved: 0n, rate: 5438n, free: 76139n, fits: true });
  const seen = [];
  const runDirect = w.deps.sdk.runDirectSession;
  w.deps.sdk = { ...w.deps.sdk, runDirectSession: async (o) => {
    seen.push(o.prompt);
    return runDirect(o);
  } };
  const plain = await run(w, ["spend", "--keystore", keystore, "--yes", "--no-github", "--sessions", "2", "--budget", "0.1", "--input-tokens", "0"]);
  assert.equal(plain.code, 0, plain.out);
  assert.ok(seen.every((x) => /ayrıntılı/i.test(x) && x.length < 400), JSON.stringify(seen));
  assert.notEqual(seen[0], seen[1], "the questions rotate");
  seen.length = 0;
  const own = await run(w, ["spend", "--keystore", keystore, "--yes", "--no-github", "--sessions", "1", "--budget", "0.05", "--prompt", "Kısa bir şiir yaz"]);
  assert.equal(own.code, 0, own.out);
  assert.deepEqual(seen, ["Kısa bir şiir yaz /no_think"]);
  const tooBig = await run(w, ["spend", "--keystore", keystore, "--yes", "--no-github", "--input-tokens", "40000"]);
  assert.equal(tooBig.code, 1);
  assert.ok(tooBig.out.includes("--input-tokens en çok 30000 olabilir (yazılan: 40000)."), tooBig.out);
});

test("a miner whose capacity filled before the open is skipped with nothing submitted or paid, and the next miner gets the same session", async () => {
  const w = world();
  w.capacities.set(SECOND.address, { block: w.chain.block, cap: 1000n, reserved: 0n, rate: 100n, free: 1000n, fits: true });
  // The first miner read twice (ranking, then just before the open) has filled up in between.
  const readsBy = new Map();
  let gone = null;
  const readCapacity = w.deps.sdk.computeChannel.readMinerCapacity;
  w.deps.sdk = { ...w.deps.sdk, computeChannel: { ...w.deps.sdk.computeChannel, readMinerCapacity: async (api, miner) => {
    const k = (readsBy.get(miner) ?? 0) + 1;
    readsBy.set(miner, k);
    if (k === 2 && gone === null) gone = miner;
    if (miner === gone) return { block: w.chain.block, cap: 1000n, reserved: 1000n, rate: 100n, free: 0n, fits: false, reason: "fully_reserved" };
    return readCapacity(api, miner);
  } } };
  const before = w.chain.balance;
  const { code, out } = await run(w, ["spend", "--keystore", keystore, "--yes", "--no-github", "--sessions", "1", "--budget", "0.1"]);
  assert.equal(code, 0, out);
  assert.match(out, /\S+ kanal açılmadan doldu \(zincirde boş kapasitesi kalmadı\); hiçbir şey ödenmeden sıradaki miner'a geçiliyor\./);
  const sessions = w.calls.filter((c) => c[0] === "session");
  assert.equal(sessions.length, 2, out);
  assert.equal(sessions[0][1], gone);
  assert.notEqual(sessions[1][1], gone);
  assert.match(out, /\[1\] Tamam ✓/);
  assert.doesNotMatch(out, /\[2\]/);
  assert.match(out, /Özet: 1 oturum tamam, 0 olmadı/);
  assert.ok(before - w.chain.balance < parseFlop("0.2"), "only one channel was opened");
});

test("a miner that said it was not ready after the acknowledgement sits out 6 hours like one that never acknowledged", async () => {
  const w = world();
  const runDirect = w.deps.sdk.runDirectSession;
  w.deps.sdk = { ...w.deps.sdk, runDirectSession: async (o) => {
    if (w.calls.filter((c) => c[0] === "session").length > 0) return runDirect(o);
    w.calls.push(["session", o.miner]);
    await o.beforeOpen?.();
    const channelId = u8aToHex(randomBytes(32));
    await o.onPrepared({ version: 1, channelId, sessionSeed: "0xsecretseed", escrow: o.maxFlop.toString(), miner: o.miner, model: o.model });
    w.chain.channels.set(channelId, { state: "Closed", openedAt: w.chain.block, maxDuration: 1035n, escrow: o.maxFlop, ackDeadline: w.chain.block + 120n });
    throw Object.assign(new Error("direct session failed; on-chain recovery failed"), {
      channelId: hexToU8a(channelId),
      cause: new AggregateError([new Error("miner /session/info model identity mismatch or not ready"), new Error("disconnected from wss://testnet.flop.network: 1006:: Abnormal Closure")], "session and recovery errors"),
      diagnostics: { version: 1, failure: { stage: "session", code: "UNCLASSIFIED" }, recovery: { stage: "inspect_finalized", code: "UNCLASSIFIED", outcome: "unknown" } },
    });
  } };
  const first = w.calls.length;
  const { out } = await run(w, ["spend", "--keystore", keystore, "--yes", "--no-github", "--sessions", "1", "--budget", "0.05", "--no-wait"]);
  const miner = w.calls.slice(first).find((c) => c[0] === "session")[1];
  assert.match(out, /\S+ kanalı geç onayladı ya da hazır değildi; 6 saat boyunca seçilmeyecek\./);
  const cooling = JSON.parse(readFileSync(join(home, "miner-cooldown.json"), "utf8"));
  assert.ok(miner in cooling, JSON.stringify(cooling));
});

test("a failed session shows what lay under the SDK's summary: the stage, the session's own error and the recovery's", async () => {
  const w = world({ sessions: ["innerFail"] });
  const runDirect = w.deps.sdk.runDirectSession;
  w.deps.sdk = { ...w.deps.sdk, runDirectSession: async (o) => {
    if (w.calls.filter((c) => c[0] === "session").length > 0) return runDirect(o);
    w.calls.push(["session", o.miner]);
    await o.beforeOpen?.();
    const channelId = u8aToHex(randomBytes(32));
    await o.onPrepared({ version: 1, channelId, sessionSeed: "0xsecretseed", escrow: o.maxFlop.toString(), miner: o.miner, model: o.model });
    w.chain.channels.set(channelId, { state: "Closed", openedAt: w.chain.block, maxDuration: 1035n, escrow: o.maxFlop, ackDeadline: w.chain.block + 120n });
    throw Object.assign(new Error("direct session failed; on-chain recovery failed"), {
      channelId: hexToU8a(channelId),
      cause: new AggregateError([new Error("channel refunded: verified work cannot settle within its calibrated lifetime"), new Error("settle rejected: ZeroCapacity")], "session and recovery errors"),
      diagnostics: { version: 1, failure: { stage: "settlement", code: "UNCLASSIFIED" }, recovery: { stage: "force_settle", code: "TRANSACTION_FINALIZED_FAILED", outcome: "rejected" } },
    });
  } };
  const { out } = await run(w, ["spend", "--keystore", keystore, "--yes", "--no-github", "--sessions", "1", "--budget", "0.05", "--no-wait"]);
  assert.ok(out.includes("Ayrıntı (settlement/UNCLASSIFIED): channel refunded: verified work cannot settle within its calibrated lifetime | settle rejected: ZeroCapacity"), out);
  const journal = JSON.parse(readFileSync(join(home, `journal-${agent.address}.json`), "utf8"));
  assert.ok(journal.channels.some((c) => c.errorDetail?.includes("ZeroCapacity")));
});

test("a second command on the same wallet stops while another one runs; status only reads; a stale lock is taken over", async () => {
  const w = world();
  const lock = join(home, `lock-${agent.address}.json`);
  writeFileSync(lock, JSON.stringify({ pid: process.ppid, command: "claim", at: "2026-12-17T10:00:00Z" }));
  const busy = await run(w, ["spend", "--keystore", keystore, "--yes", "--no-github", "--sessions", "1"]);
  assert.equal(busy.code, 1);
  assert.ok(busy.out.includes(`Hata: Bu cüzdanla başka bir kfa komutu çalışıyor (claim, PID ${process.ppid}).`), busy.out);
  assert.equal(w.calls.some((c) => c[0] === "session"), false);
  const status = await run(w, ["status", "--keystore", keystore]);
  assert.equal(status.code, 0, status.out);
  assert.match(status.out, /Not: bu cüzdanla şu an başka bir komut çalışıyor \(claim, PID \d+\); bilgiler yalnız okunuyor\./);

  writeFileSync(lock, JSON.stringify({ pid: 4194999, command: "claim", at: "2026-12-17T10:00:00Z" }));
  const stale = await run(w, ["spend", "--keystore", keystore, "--yes", "--no-github", "--sessions", "1"]);
  assert.equal(stale.code, 0, stale.out);
  assert.match(stale.out, /\[1\] Tamam ✓/);
  assert.equal(existsSync(lock), false, "the lock goes when the command ends");
});

test("claim: a queued grant that lands while later answers say capacity full is seen in the balance", async () => {
  const w = world({ faucet: [STILL_PENDING, CAPACITY_FULL, CAPACITY_FULL, CAPACITY_FULL] });
  const claim = w.deps.sdk.claimTestnetAgentFunds;
  let n = 0;
  w.deps.sdk = { ...w.deps.sdk, claimTestnetAgentFunds: async (...a) => {
    n++;
    if (n === 2) w.chain.balance += parseFlop("10"); // the faucet pays the queued claim
    return claim(...a);
  } };
  const { code, out } = await run(w, ["claim", "--keystore", keystore, "--retry-minutes", "30"]);
  assert.equal(code, 0, out);
  assert.match(out, /Hibe cüzdana geldi: \+10\.0000 FLOP \(talep sıradaydı/);
  assert.doesNotMatch(out, /Talep faucet'in sırasında; hibe sırası gelince/);
  assert.equal(claimsOf(w).length, 2, "it stops as soon as the grant shows");
  assert.equal(journalOf().faucet, null);
});

test("claim: a saved request already paid in an earlier run makes way for a new request", async () => {
  const w = world({ faucet: [{ success: false, outcome: "unknown", error: "timeout" }] });
  const first = await run(w, ["claim", "--keystore", keystore]);
  assert.match(first.out, /Faucet sonucu belirsiz/);
  const saved = journalOf().faucet.nonce;
  // Meanwhile that request was paid (the balance already holds it): asked again, it answers "accepted" for the old grant.
  const answers = [
    { amount: 54, txHash: "0xold", pays: false },
    { amount: 12, txHash: "0xnew", pays: true },
  ];
  const asked = [];
  w.deps.sdk = {
    ...w.deps.sdk,
    claimTestnetAgentFunds: async (address, cfg) => {
      await cfg.sign(new TextEncoder().encode(`claim ${cfg.nonce}`));
      const r = answers.shift();
      asked.push(cfg.nonce);
      if (r.pays) w.chain.balance += parseFlop(String(r.amount));
      return { success: true, outcome: "accepted", amount: r.amount, txHash: r.txHash, nonce: cfg.nonce };
    },
    waitForAvailableBalance: async (_api, _address, min) => Number(w.chain.balance) / 1e18 >= min,
  };
  const second = await run(w, ["claim", "--keystore", keystore]);
  assert.equal(second.code, 0, second.out);
  assert.match(second.out, /Faucet kabul etti: 54 FLOP \(işlem 0xold\)/);
  assert.match(second.out, /Bu talebin hibesi daha önce gelmiş \(bakiye değişmedi\); son harcama için yeni bir talep gönderiliyor/);
  assert.match(second.out, /Faucet kabul etti: 12 FLOP \(işlem 0xnew\)/);
  assert.equal(asked.length, 2);
  assert.equal(asked[0], saved, "the saved request first");
  assert.notEqual(asked[1], saved, "then a new one");
  assert.equal(journalOf().faucet, null);
});

// ---------- multi-turn sessions (--turns) ----------

const TARIFF = 41335978835n; // testnet unconsentedReservationTariff
function longWorld(long = {}) {
  const w = world({ long });
  w.api.consts.computeChannel.unconsentedReservationTariff = TARIFF;
  w.capacities.set(GOOD.address, { block: w.chain.block, cap: 30000n, reserved: 0n, rate: 20000n, free: 30000n, fits: true });
  return w;
}
const longArgs = (...more) => ["spend", "--keystore", keystore, "--yes", "--no-github", "--turns", "3", "--sessions", "1", "--budget", "1", "--max-per-session", "0.6", ...more];

test("--turns: one bare-opened channel, a short first turn, then the table and follow-ups, paced, and a paid cooperative close", async () => {
  const w = longWorld();
  const start = w.chain.balance;
  const { code, out } = await run(w, longArgs());
  assert.equal(code, 0, out);
  const cfg = w.longState.cfg;
  assert.equal(cfg.miner, GOOD.address);
  assert.equal(cfg.maxTurns, 6, "the warm-up, 3 turns and two spare");
  // 3 turns of ~1.47M G_n at 20000 G_n a block, then the 300-block turn timeout and a 40-block margin.
  assert.ok(cfg.windowSeconds > 500 && cfg.windowSeconds < 620, String(cfg.windowSeconds));
  assert.match(out, /\[1\] miner08\.95-216-35-23\.sslip\.io · qwen\/qwen3-8b · çok turlu: 3 tur planlandı · pencere \d+ blok/);
  assert.match(out, /Kanal açık \(0x[0-9a-f]{64}\)\. Miner yanıt verdi: hazırım/);
  const turns = w.longState.turns;
  assert.equal(turns[0].env.max_tokens, 64);
  assert.ok(turns[0].env.messages[0].content.startsWith("Merhaba!"));
  assert.ok(turns[0].env.messages[0].content.endsWith(" /no_think"));
  assert.equal(turns[1].env.messages.length, 1);
  assert.match(turns[1].env.messages[0].content, /\ndate,temp_c,humidity_pct,pressure_hpa,wind_kmh,rain_mm\n/);
  assert.ok(turns[1].env.messages[0].content.length > 30000);
  // Later turns carry the table turn, its answer (reasoning removed) and the new question.
  const third = turns.at(-1).env.messages;
  assert.equal(third[0].content, turns[1].env.messages[0].content);
  assert.equal(third[1].role, "assistant");
  assert.equal(third[1].content, "Aylık ortalama 12,4 °C; en yağışlı ay Mart.");
  assert.ok(third.at(-1).content.startsWith("Yağışlı günlerle kuru günleri karşılaştır") || third.at(-1).content.startsWith("Tablodan aylık"), third.at(-1).content.slice(0, 40));
  // Long prompts, short replies: 256 tokens by default, and every question asks for a short answer.
  assert.ok(turns.slice(1).every((x) => x.env.max_tokens === 256));
  assert.ok(turns.slice(1).every((x) => x.env.messages.at(-1).content.endsWith("Yanıtını kısa tut: en fazla ~120 kelime. /no_think")));
  assert.ok(turns[2].block > turns[1].block, "the next turn waited for the channel's allowance");
  assert.match(out, /1\. tur ✓ \d+ G_n · toplam \d+ G_n · voucher ≈ 0\.\d{6} · \d+ sn/);
  assert.match(out, /2\. tur için ~\d+ dk bekleniyor/);
  const closed = w.longState.closed;
  assert.ok(closed && closed.turns >= 3, JSON.stringify(closed, (k, v) => (typeof v === "bigint" ? String(v) : v)));
  assert.match(out, new RegExp(`Tamam ✓ çok turlu oturum kapandı: ${closed.turns - 1} tur, işlenen hesaplama ${closed.agg} G_n`), "the warm-up is not counted");
  // The session banks its work after the planned turns.
  assert.equal(closed.turns - 1, 3);
  assert.match(out, /Planlanan turlar tamam; yapılan iş kaybolmasın diye kanal şimdi kapatılıp ödetiliyor\./);
  assert.match(out, new RegExp(`İşlenen hesaplama: ${closed.agg} G_n`));
  const journal = JSON.parse(readFileSync(join(home, `journal-${agent.address}.json`), "utf8"));
  const entry = journal.channels.at(-1);
  assert.equal(entry.kind, "long");
  assert.equal(entry.status, "settled");
  assert.equal(entry.cooperative, true);
  assert.equal(entry.aggregateGn, String(closed.agg));
  assert.equal(entry.escrow, String(closed.escrow));
  assert.equal(entry.turns, closed.turns);
  assert.equal(w.chain.balance, start - closed.escrow - OPEN_FEE);
});

test("--turns: a turn that fails mid-session leaves the channel to its timeout; recover refunds it once the window is over", async () => {
  const w = longWorld({ failAt: 2 });
  const { code, out } = await run(w, longArgs());
  assert.equal(code, 0, out);
  assert.match(out, /2\. tur olmadı: miner stream ended before the terminal receipt/);
  assert.match(out, /miner08\.95-216-35-23\.sslip\.io turu yarıda kesti; 6 saat boyunca seçilmeyecek\./);
  assert.match(out, /\[1\] Kanal kapanışı doğrulanamadı \(turn failed; left for timeout refund or the miner's force settlement\)\. 1 tur, \d+ G_n işlendi/);
  const journal = JSON.parse(readFileSync(join(home, `journal-${agent.address}.json`), "utf8"));
  const entry = journal.channels.at(-1);
  assert.equal(entry.status, "failed");
  assert.ok(entry.channelId);
  const channel = w.chain.channels.get(entry.channelId);
  assert.equal(channel.state, "Open");
  w.chain.block = channel.openedAt + channel.maxDuration + 1n;
  const back = await run(w, ["recover", "--keystore", keystore, "--send"]);
  assert.equal(back.code, 0, back.out);
  assert.deepEqual(w.calls.filter((c) => c[0] === "timeout").map((c) => c[1]), [entry.channelId]);
});

test("--turns: a miner whose session cannot open costs nothing and the next miner gets the session", async () => {
  let opens = 0;
  const w = longWorld({ openError: () => (opens++ === 0 ? new Error("miner registration is not active at finality") : null) });
  w.capacities.set(PRICEY.address, { block: w.chain.block, cap: 30000n, reserved: 0n, rate: 20000n, free: 30000n, fits: true });
  const start = w.chain.balance;
  // PRICEY was paid only for 0.9 FLOP sessions (its minimum), so the cap lets it in.
  const { code, out } = await run(w, longArgs("--max-per-session", "1"));
  assert.equal(code, 0, out);
  assert.match(out, /Kanal açılmadı \(miner registration is not active at finality\); ödeme yapılmadı/);
  const starts = [...out.matchAll(/\[1\] (\S+) · qwen\/qwen3-8b · çok turlu/g)].map((m) => m[1]);
  assert.equal(starts.length, 2);
  assert.notEqual(starts[0], starts[1], "the next miner");
  assert.equal(opens, 2);
  assert.match(out, /Tamam ✓ çok turlu oturum kapandı/);
  assert.equal(w.chain.balance, start - w.longState.closed.escrow - OPEN_FEE, "only the second miner's session was paid");
});

test("--turns: a turn refused before it was served is sent once more, shorter", async () => {
  const w = longWorld({ rejectAt: 1 });
  const { code, out } = await run(w, longArgs());
  assert.equal(code, 0, out);
  assert.match(out, /Miner turu reddetti; geçmiş kısaltılıp bir kez daha deneniyor\./);
  const tables = w.longState.turns.filter((x) => x.env.messages.length === 1 && x.env.max_tokens === 256);
  assert.equal(tables.length, 2);
  assert.ok(tables[1].env.messages[0].content.length < tables[0].env.messages[0].content.length * 0.75);
  assert.match(out, /Tamam ✓ çok turlu oturum kapandı/);
});

test("--turns: the first Ctrl+C stops after the running turn and still closes the channel paid", async () => {
  const w = longWorld({ stopAt: 1 });
  const { code, out } = await run(w, longArgs("--sessions", "3"));
  assert.equal(code, 0, out);
  assert.match(out, /Durduruluyor: süren tur bitince kanal kapatılacak/);
  assert.match(out, /Durdurma istendi; yeni tur yok\./);
  assert.equal(w.longState.closed.turns, 2, "the warm-up and the table turn");
  assert.match(out, /Tamam ✓ çok turlu oturum kapandı: 1 tur/);
  assert.doesNotMatch(out, /\[2\]/, "no further session");
  assert.equal(process.listenerCount("SIGINT"), 0, "the handler is gone after the run");
});

test("--turns: refused with --prompt or --input-tokens 0, or outside 2–40; miners too slow or too dear say why", async () => {
  const w = longWorld();
  let r = await run(w, longArgs("--prompt", "Merhaba"));
  assert.notEqual(r.code, 0);
  assert.match(r.out, /--turns ölçüm tablosuyla çalışır/);
  r = await run(w, longArgs("--input-tokens", "0"));
  assert.match(r.out, /--turns ölçüm tablosuyla çalışır/);
  r = await run(w, ["spend", "--keystore", keystore, "--yes", "--turns", "41"]);
  assert.match(r.out, /--turns için 2 ile 40 arasında bir tam sayı yazın \(yazılan: 41\)/);
  // A cap below two turns' window: the plan says what it would take.
  const slow = longWorld();
  r = await run(slow, ["spend", "--keystore", keystore, "--yes", "--no-github", "--all", "--turns", "3", "--sessions", "1", "--budget", "1", "--max-per-session", "0.1"]);
  assert.match(r.out, /miner08\.95-216-35-23\.sslip\.io: en az 0\.\d{4} FLOP gerekiyor \(oturum sınırının üstünde\)/);
  assert.match(r.out, /pc2-flop\.a8journey\.com: kanal hızı düşük: iki tur bile en uzun oturum süresine sığmıyor/);
});

test("--turns: a miner that does not serve the channel it was opened for leaves it to its timeout, and the run stops after two such", async () => {
  const w = longWorld({ connectError: new Error("miner has no channel authentication challenge") });
  w.capacities.set(PRICEY.address, { block: w.chain.block, cap: 30000n, reserved: 0n, rate: 20000n, free: 30000n, fits: true });
  w.chain.balance = parseFlop("5");
  const { code, out } = await run(w, longArgs("--sessions", "3", "--budget", "3", "--max-per-session", "1"));
  assert.equal(code, 0, out);
  assert.match(out, /Kanal açıldı ama miner hizmet vermedi: miner has no channel authentication challenge/);
  assert.match(out, /\[1\] Miner kanalda hizmet vermedi; ödeme kanalda kilitli ve pencere bitince \(~\d+ dk\) iade edilir/);
  assert.doesNotMatch(out, /Kanal kapatılıyor/, "no cooperative close to wait for");
  assert.match(out, /pc2-flop\.a8journey\.com açılan kanalda hizmet vermedi; 6 saat boyunca seçilmeyecek\.|miner08\.95-216-35-23\.sslip\.io açılan kanalda hizmet vermedi/);
  assert.match(out, /Üst üste 2 oturum olmadı|2 oturum/);
  const journal = JSON.parse(readFileSync(join(home, `journal-${agent.address}.json`), "utf8"));
  const failed = journal.channels.filter((c) => c.kind === "long" && c.status === "failed");
  assert.equal(failed.length, 2, "two channels wait for their refunds");
  assert.ok(failed.every((c) => w.chain.channels.get(c.channelId)?.state === "Open"));
});

test("--turns: a miner that refuses for its minimum is not cooled down; its server keeps the minimum, and the next session pays it", async () => {
  const refusal = 'https://miner08.95-216-35-23.sslip.io/session/open → 402 {"error":"escrow_below_miner_minimum","minEscrowFlop":"1.5","actualEscrowFlop":"0.464","recommendedEscrowFlop":"5.0","feeMultiplier":100,"whaleTier":false}';
  const w = longWorld({ connectError: new Error(refusal) });
  w.chain.balance = parseFlop("10");
  const first = await run(w, longArgs("--max-per-session", "2", "--budget", "4"));
  assert.equal(first.code, 0, first.out);
  assert.match(first.out, /\[1\] Miner bu ödemeyle hizmet vermiyor: kanal başına en az 1\.5000 FLOP istiyor \(bu kanal 0\.\d{4} FLOP/);
  assert.match(first.out, /Bu miner oturum başına en az 1\.5000 FLOP istiyor/);
  assert.match(first.out, /Aynı sunucudaki \d+ miner için de bu asgari tutar hatırlanacak\./);
  assert.doesNotMatch(first.out, /6 saat boyunca seçilmeyecek/, "a minimum is not a fault");
  const minimums = JSON.parse(readFileSync(join(home, "miner-minimums.json"), "utf8"));
  assert.equal(minimums[GOOD.address].min, parseFlop("1.5").toString());
  assert.equal(minimums[SECOND.address].min, parseFlop("1.5").toString(), "the same server's miner");
  // Next run: the minimum is escrowed (above the window's floor), and the window it pays for holds more turns.
  w.longState.connectError = null;
  const second = await run(w, longArgs("--max-per-session", "2", "--budget", "4"));
  assert.equal(second.code, 0, second.out);
  assert.equal(w.longState.cfg.minChannelPlanck, parseFlop("1.5"));
  assert.equal(w.longState.closed.escrow, parseFlop("1.5"));
  // The minimum is paid, but the session still banks its work after the 3 turns asked.
  const planned = Number(/çok turlu: (\d+) tur planlandı/.exec(second.out)[1]);
  assert.equal(planned, 3);
  assert.match(second.out, /ödeme 1\.5000 FLOP/);
  assert.match(second.out, /Tamam ✓ çok turlu oturum kapandı/);
});

test("recover: a refund whose fee is more than the channel holds is not sent", async () => {
  const w = longWorld({ failAt: 1 });
  const { code } = await run(w, longArgs());
  assert.equal(code, 0);
  const journal = JSON.parse(readFileSync(join(home, `journal-${agent.address}.json`), "utf8"));
  const entry = journal.channels.at(-1);
  const channel = w.chain.channels.get(entry.channelId);
  w.chain.block = channel.openedAt + channel.maxDuration + 1n;
  // At 100x a timeout costs more than this small channel holds.
  w.api.tx = { computeChannel: { timeout: () => ({ paymentInfo: async () => ({ partialFee: channel.escrow + 1n }) }) } };
  const back = await run(w, ["recover", "--keystore", keystore, "--send"]);
  assert.equal(back.code, 0, back.out);
  assert.match(back.out, /İade ücreti şu an \(~\d+\.\d{4} FLOP\) kanaldaki tutardan \(\d+\.\d{4} FLOP\) fazla; iade gönderilmedi/);
  assert.match(back.out, /iade ücreti kanaldaki tutardan fazla; ücret düşünce gönderilir/);
  assert.equal(w.calls.filter((c) => c[0] === "timeout").length, 0);
  // Once fees fall it goes out.
  w.api.tx = { computeChannel: { timeout: () => ({ paymentInfo: async () => ({ partialFee: channel.escrow / 10n }) }) } };
  const later = await run(w, ["recover", "--keystore", keystore, "--send"]);
  assert.equal(later.code, 0, later.out);
  assert.equal(w.calls.filter((c) => c[0] === "timeout").length, 1);
});

test("--turns: an open that lands as a failed transaction (capacity filled first) says its fee was paid, and the next miner gets the session", async () => {
  let opens = 0;
  const w = longWorld({ openTxFails: () => (opens++ === 0 ? new Error("computeChannel.MinerCapacityFullyReserved: D-0542: the miner's live capacity reservations leave no room for this channel's rate.") : null) });
  w.capacities.set(PRICEY.address, { block: w.chain.block, cap: 30000n, reserved: 0n, rate: 20000n, free: 30000n, fits: true });
  const { code, out } = await run(w, longArgs("--max-per-session", "1"));
  assert.equal(code, 0, out);
  assert.match(out, /Kanal açılamadı \(computeChannel\.MinerCapacityFullyReserved: D-0542[^)]*\); ödeme yapılmadı ama açma işleminin ücreti ödendi\. Sıradaki miner deneniyor\./);
  assert.doesNotMatch(out, /Kanal açıldı ama miner hizmet vermedi/);
  assert.match(out, /Tamam ✓ çok turlu oturum kapandı/);
});

test("--turns: a turn that kept the miner busy past 150 s ends the session after it, closed and paid", async () => {
  // Turn indexes count the warm-up as 0: the table turn is 1, the next one 2.
  const w = longWorld({ busyMs: { 0: 3000, 1: 140000, 2: 209000 } });
  const { code, out } = await run(w, longArgs("--turns", "6", "--max-per-session", "2", "--budget", "2"));
  assert.equal(code, 0, out);
  assert.match(out, /1\. tur ✓ .* · 14\d sn/, "140 s is under the limit");
  assert.match(out, /Miner yavaşladı \(son tur 209 sn\); yapılan iş kaybolmasın diye kanal şimdi kapatılıyor\./);
  assert.match(out, /miner08\.95-216-35-23\.sslip\.io çok yavaş; sonraki oturumlar başka miner'a gitsin diye 6 saat seçilmeyecek\./);
  assert.doesNotMatch(out, /3\. tur gönderiliyor/);
  assert.equal(w.longState.closed.turns, 3, "the warm-up and two turns, closed cooperatively");
  assert.match(out, /Tamam ✓ çok turlu oturum kapandı: 2 tur/);
});

// ---------- 0.1.24: opens the SDK refused to sign ----------

const STALE = "the RPC node's finalized head is 42.184 s old (limit 16 s, a quarter of the 64-block spend era); the node lags or this machine's clock is off. Refusing to sign a spend";

test("--turns: an open the SDK refused to sign (stale RPC head) says nothing was paid and tries the same miner again", async () => {
  const miners = [];
  const w = longWorld({ openRefused: (cfg) => {
    miners.push(cfg.miner);
    return miners.length === 1 ? new Error(STALE) : null;
  } });
  const start = w.chain.balance;
  const { code, out } = await run(w, longArgs("--max-per-session", "1"));
  assert.equal(code, 0, out);
  assert.match(out, /Kanal açılmadı: bağlanılan RPC ucunun zincir görünümü şu an geride olduğu için FLOP'un SDK'sı işlemi imzalamadı \(the RPC node's finalized head is 42\.184 s old .*Refusing to sign a spend\)\. Hiçbir şey gönderilmedi, ücret ödenmedi; 30 sn sonra yeniden denenecek\./);
  assert.doesNotMatch(out, /açma işleminin ücreti ödendi/);
  assert.doesNotMatch(out, /6 saat/);
  assert.equal(miners.length, 2, out);
  assert.equal(miners[0], miners[1], "the same miner again");
  assert.match(out, /Tamam ✓ çok turlu oturum kapandı/);
  assert.ok(start - w.chain.balance > 0n);
});

test("--turns: five unsigned opens in a row stop the run and name another RPC endpoint", async () => {
  let opens = 0;
  const w = longWorld({ openRefused: () => { opens++; return new Error(STALE); } });
  const start = w.chain.balance;
  const { out } = await run(w, longArgs("--max-per-session", "1"));
  assert.equal(opens, 5, out);
  assert.equal((out.match(/ücret ödenmedi; 30 sn sonra yeniden denenecek/g) ?? []).length, 4, out);
  assert.match(out, /Bağlanılan RPC ucunun zincir görünümü üst üste 5 kez geride kaldı; hiçbir şey ödenmedi\. Birkaç dakika sonra yeniden çalıştır; sürerse başka bir uç için komutun sonuna --rpc wss:\/\/flop-testnet-rpc\.publicnode\.com ekle\./);
  assert.doesNotMatch(out, /Tamam ✓/);
  assert.equal(w.chain.balance, start, "nothing paid, not even a fee");
});

test("an open the SDK refused to sign is no failure: nothing was sent, no refund is awaited, and the session goes to the same miner again", async () => {
  const w = world();
  const runDirect = w.deps.sdk.runDirectSession;
  const miners = [];
  w.deps.sdk = { ...w.deps.sdk, runDirectSession: async (o) => {
    miners.push(o.miner);
    if (miners.length === 1) {
      // Like the SDK: the intent is persisted, then forceOpen's submitter refuses before signing, and the session
      // reports the open's outcome as unknown with the refusal as its cause.
      const id = randomBytes(32);
      await o.onPrepared({ version: 1, channelId: u8aToHex(id), sessionSeed: "0xsecretseed", escrow: o.maxFlop.toString(), miner: o.miner, model: o.model });
      throw Object.assign(new Error("open submission outcome unknown; retain the original intent and reconcile before retrying"), { channelId: id, cause: new Error(STALE) });
    }
    return runDirect(o);
  } };
  const start = w.clock.ms;
  const { code, out } = await run(w, ["spend", "--keystore", keystore, "--yes", "--no-github", "--sessions", "1"]);
  assert.equal(code, 0, out);
  assert.match(out, /Kanal açılmadı: bağlanılan RPC ucunun zincir görünümü şu an geride[^\n]*ücret ödenmedi; 30 sn sonra yeniden denenecek\./);
  assert.doesNotMatch(out, /Oturum başarısız|İade için bekleniyor|Kanal kayıtta/);
  assert.equal(miners.length, 2, out);
  assert.equal(miners[0], miners[1], "the same miner again");
  assert.match(out, /\[1\] Tamam ✓/);
  const statuses = journalOf().channels.map((c) => c.status).sort();
  assert.deepEqual(statuses, ["closed", "settled"]);
  assert.ok(w.clock.ms - start >= 30e3);
});

test("--turns: a miner closed early for a slow turn sits out the rest of the run too, not only later runs", async () => {
  const w = longWorld({ busyMs: { 0: 3000, 1: 209000 } });
  w.capacities.set(PRICEY.address, { block: w.chain.block, cap: 30000n, reserved: 0n, rate: 20000n, free: 30000n, fits: true });
  const { code, out } = await run(w, longArgs("--sessions", "2", "--budget", "2", "--max-per-session", "1"));
  assert.equal(code, 0, out);
  const first = /\[1\] (\S+) ·/.exec(out)?.[1];
  const second = /\[2\] (\S+) ·/.exec(out)?.[1];
  assert.ok(first && second, out);
  assert.ok(out.includes(`${first} çok yavaş; sonraki oturumlar başka miner'a gitsin diye 6 saat seçilmeyecek.`), out);
  assert.notEqual(second, first, "the slow miner is not picked again in the same run");
});

test("--turns: an open whose outcome was not confirmed in time is not held against the miner, and the refund wait shows the real window", async () => {
  const w = longWorld({ openUnconfirmed: () => Object.assign(new Error("Transaction outcome unconfirmed (Timeout, 0x30e0bfd1cc2e04e455f7d365ce4f85414ee4584eac30e3593a2ecfb8df5a3c0f); reconcile finalized state before retrying the original intent"), { code: "TRANSACTION_UNCONFIRMED" }) });
  const { code, out } = await run(w, longArgs());
  assert.equal(code, 0, out);
  assert.match(out, /Kanal açma işlemi gönderildi ama ağ blokları geç kesinleştiği için sonucu zamanında doğrulanamadı \(Transaction outcome unconfirmed \(Timeout, 0x30e0bfd1/);
  assert.match(out, /\[1\] Kanal açılışı doğrulanamadı; miner'ın suçu değil, ağ yavaş\. Kanal açıldıysa ödeme kilitli kalır ve pencere bitince \(~\d+ dk\) iade edilir/);
  const min = Number(/pencere bitince \(~(\d+) dk\)/.exec(out)[1]);
  assert.ok(min >= 5, `the channel's window, not ~1 min: ${min}`);
  assert.doesNotMatch(out, /hizmet vermedi|6 saat/);
  assert.match(out, /Kanal kayıtta: 0x/);
  const saved = journalOf().channels.find((c) => c.kind === "long");
  assert.equal(saved.status, "failed");
  assert.match(String(saved.endBlock), /^\d+$/);
});
