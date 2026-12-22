#!/usr/bin/env node
// kfa.mjs: Kriptolia FLOP Agent for FLOP Testnet.
// Spends your test FLOP on verified inference from your own wallet: it picks the least busy working
// miner, pays it through a direct compute channel with the official @flop-labs/sdk, journals every
// channel before it is submitted, and refunds (or finalizes) channels that get stuck.
// Commands: miners | status | claim | spend | recover. See README.md.
import { readFileSync, writeFileSync, mkdirSync, renameSync, existsSync, realpathSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { Keyring } from "@polkadot/keyring";
import { cryptoWaitReady, decodeAddress } from "@polkadot/util-crypto";
import { hexToU8a, u8aToHex } from "@polkadot/util";
import * as sdk from "@flop-labs/sdk";
import {
  TESTNET_GENESIS, PROMPTS, DATA_QUESTION, dataPrompt, parseFlop, formatFlop, maxBig, minBig, parseArgs, positiveInt, extractMinerPairs,
  summarizeFlopscan, flopscanGate, rankCandidates, sizeEscrow, recoveryAction, promptFor, cleanReply, makeT, reasonText, summarizeSkipped,
  parseMinimumEscrow, unknownOptions, nextClaimNonce, nonceFloorFrom, chainCachingFetch, newerVersion, multiplierText,
  WARM_UP, FOLLOW_UPS, LONG_BRIEF, planLongSession, attentionPerMillion, turnGnEstimate, turnMessages, historyText, identityFromWire,
} from "./lib.mjs";

export const VERSION = "0.1.24";
const RPC_DEFAULT = "wss://testnet.flop.network";
// Community WebSocket endpoints, tried in this order only when the official one does not connect and no --rpc was
// given (the official one dropped about a third of its connections from 20 December). The SDK refuses any chain but
// the FLOP Testnet, and transactions are signed on this computer, so an endpoint only relays them. flop-fast-index is
// left out: it takes transactions only for sessions with its own miners.
const RPC_BACKUPS = ["wss://flop-testnet-rpc.publicnode.com", "wss://flop-testnet-rpc.rubynodes.io"];
const FLOPSCAN = "https://testnet.flopscan.io";
const GATEWAY = "https://gateway.testnet.flop.network";
const GITHUB_ISSUES = [1884, 1338];
const SESSION_SECONDS = 1200;
const BLOCK_SECONDS = 1.16;
const FEE_RESERVE = parseFlop("0.03");
const YOUNG_MS = 10 * 60e3;
const STALL_BLOCKS = 300n;
const FLOPSCAN_CACHE_MS = 30 * 60e3;
const MINIMUM_MEMORY_MS = 24 * 3600e3;
const FAUCET_ATTEMPTS = 4;
// One faucet try a minute: the claims reported to land on 1 Dec (flop-labs/network#2203) came at this pace, and
// with /chain read once per run it is about one request a minute, far below the edge rate limit (15 s drew a 429).
const CLAIM_SPACING_SECONDS = 60;
const MAX_RETRY_MINUTES = 720; // --retry-minutes: long enough for a night
// "Capacity full" in front of the faucet: the same signed request goes again after the faucet's Retry-After, but not
// sooner than its per-IP cooldown (10 s, /limits) and not later than once a minute.
const IP_COOLDOWN_SECONDS = 10;
// The fee ceiling a user may set with --max-fee-multiplier: the runtime caps the multiplier at 100x (1014049).
const MAX_FEE_CEILING = 100;
const FIXED = 10n ** 18n; // FixedU128 scale of the fee multiplier
// FLOP's SDK opens no new session above 50x by default; we do not recommend spending above it either.
const RECOMMENDED_FEE_CEILING_RAW = 50n * FIXED;
// A dropped connection to the public RPC: the provider reconnects by itself; chain reads wait this long for it.
const RPC_RETRY_MS = 15 * 60e3;
const RPC_RETRY_STEP_MS = 15000;
const TRANSIENT_RPC = /WebSocket is not connected|disconnected from|No response received from RPC|Abnormal Closure|\b1006\b|socket hang up|ECONNRESET|ETIMEDOUT/i;
// The first connection: the SDK makes three quick attempts; when the public RPC drops handshakes (15 Dec: 3 of 8
// opened), the tool tries again with growing pauses for this long before it gives up.
const CONNECT_RETRY_MS = 5 * 60e3;
// While a channel's escrow waits for its refund, an RPC outage is waited out this long (15 Dec: over an hour).
const REFUND_RPC_RETRY_MS = 60 * 60e3;
// A miner that never acknowledged a force-open is skipped by later runs for this long (FLOPScan does not list a
// channel that was never acknowledged, so its refund ratio does not show it).
const MINER_COOLDOWN_MS = 6 * 3600e3;
// A queued claim whose later answers are "capacity full" never says it was paid; a balance this much higher than at the
// start shows the grant arrived (the faucet pays at least 2 FLOP within the daily allowance).
const GRANT_SEEN_RAW = parseFlop("1.9");
// The SDK (0.17.2) sends async claims when the faucet offers them and follows the receipt for at most this long per
// call; a claim still queued after that is asked again with the same signed request (same answer, never paid twice).
const CLAIM_TIMEOUT_MS = 120000;
// The faucet out of funds (HTTP 503 low_balance, Retry-After 600): the same request goes again after its Retry-After,
// up to this long. The IP's 3 grants a day (HTTP 429 ip_daily_budget): waited until the slot frees, or this long.
const EMPTY_WAIT_SECONDS = 600;
const IP_CAP_WAIT_SECONDS = 1800;
// FLOPScan can show a settled channel a little after it leaves the chain; a payment the SDK could not confirm is
// looked up for this long before the run moves on (later runs look again).
const OUTCOME_WAIT_MS = 120e3;
// The SDK (0.17.2) waits up to 255 s for a miner's text reply; longer replies than this can run out of time on slow miners.
const LONG_REPLY_TOKENS = 4096;
// The table each session sends (dataPrompt): its default and largest length in tokens, and the length below which it
// is left out. The pallet settles a channel's compute at no more than its reserved rate per block since it opened, so
// a session's compute is kept within about SETTLE_BLOCKS of that rate: the payment then settles within minutes.
const DEFAULT_INPUT_TOKENS = 16000;
const MAX_INPUT_TOKENS = 30000;
const MIN_INPUT_TOKENS = 2000;
const SETTLE_BLOCKS = 240n;
// Miners acknowledge a force-open within a few minutes; one that took this long and then failed sits out like a
// miner that never acknowledged.
const SLOW_ACK_MS = 8 * 60e3;
// The network is too busy to start when, over the last two hours of the servable miners (at least this many sessions),
// fewer than this share were paid.
const BUSY_MIN_SAMPLE = 40;
const BUSY_MIN_PAID_PCT = 40;
// The context each model's serving profile pins (gateway catalog, 17 Dec), for when the catalog cannot be read.
// Multi-turn sessions (--turns): one bare-opened channel, a short first turn, then the table and follow-up questions.
const MAX_TURNS = 40;
const LONG_TURN_TIMEOUT_SECONDS = 300; // one turn's deadline; the SDK starts no turn in a window's last turn timeout
const LONG_SAFETY_BLOCKS = 40n;
const LONG_MAX_MINUTES = 180; // the longest session we size (wall time)
const LONG_HISTORY_TOKENS = 3500; // room kept in the context for the latest questions and answers
const LONG_CONTEXT_MARGIN = 1500; // chat template and token-count slack
const LONG_WARM_UP_TOKENS = 64;
const LONG_MAX_TOKENS = 256; // --max-tokens default with --turns
// A turn that kept the miner busy longer than this ends the session after it, paid. A failed turn ends a session
// unpaid (the SDK does not co-sign a close after it, and on 20 December the miner did not claim 12 verified turns
// either), and busy miners stop turns at their own inference deadline (~4 min): 209 s passed, the next one did not.
const LONG_SLOW_TURN_SECONDS = 150;
const LONG_FIRST_TURN = 0; // the warm-up turn's number; the table goes in turn 1
const DEFAULT_BLOCK_SECONDS = 1.75; // FLOP Testnet's real block time in December 2026 (the runtime says 1 s)
const LONG_WAIT_STEP_MS = 15000;
const LONG_NOTE_MS = 120e3;

const KNOWN_CONTEXTS = {
  "qwen/qwen3-1.7b": 40960, "qwen/qwen3-4b": 40960, "qwen/qwen3-8b": 40960, "qwen/qwen3-14b": 40960,
  "qwen/qwen3-coder-30b-a3b-instruct-fp8": 40960, "qwen/qwen3-32b-fp8": 16384,
  "qwen/qwen2.5-7b-instruct": 32768, "qwen/qwen2.5-14b-instruct": 32768,
};
const RATE_LIMIT_PAUSE_SECONDS = 300; // --retry-minutes: after a 429, wait at least this long, then send the same request
const MAX_RATE_LIMIT_PAUSE_SECONDS = 900; // a longer 429 ends the run (the request is kept for later)
const CHAIN_CACHE_MS = 30 * 60e3;
const MAX_FINALITY_LAG = 30n;
const PENDING = ["prepared", "failed", "settling"];
const RECOVERY_CALLS = ["timeout", "expireForceOpen", "finalize"];
const DEFAULT_PRICE = { flopPerGn: parseFlop("0.00000002"), gnPerToken: 30n };
// Since runtime 1014057 (17 Dec) an agent earns vouchers for the compute it buys: processed G_n × this fixed price,
// capped at what it paid (seen on chain: 2,809 G_n → 0.00005618 vouchers for a 3 FLOP session).
const VOUCHER_PRICE_PER_GN = DEFAULT_PRICE.flopPerGn;
// New-version notice: the package.json on GitHub main, read at most once every 6 hours (KFA_NO_UPDATE_CHECK=1 or
// --no-github turn it off).
const UPDATE_URL = "https://api.github.com/repos/kriptolia/flop-agent/contents/package.json?ref=main";
const UPDATE_CHECK_MS = 6 * 3600e3;
const UPDATE_WAIT_MS = 3000;
// Network fee probe. The agent pays one channel open per session (the miner submits the cooperative close) and one
// refund when a session fails. Both are priced on the real calls (forceOpen, timeout); if the chain cannot price
// them, a 400-byte remark is scaled by the ratios measured on Testnet on 14 Dec (open ≈ 5×, refund ≈ 8×).
const FEE_SAMPLE_BYTES = 400;
const OPEN_FALLBACK_FACTOR = 5n;
const REFUND_FALLBACK_FACTOR = 8n;
const HERE = dirname(fileURLToPath(import.meta.url));
const UA = `kriptolia-flop-agent/${VERSION}`;

/** Swappable for tests: the SDK, HTTP, clock and sleep. */
export const deps = {
  sdk,
  fetch: (...args) => globalThis.fetch(...args),
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  keepAwake: () => keepMacAwake(),
  confirm: (question) => askYesNo(question),
};

const log = (line = "") => console.log(line);
const hostOf = (url) => String(url).replace(/^https:\/\//, "");
const stateDir = () => process.env.KFA_HOME ?? join(homedir(), ".kriptolia-flop-agent");
const isoNow = () => new Date(deps.now()).toISOString();
const ceilDiv = (a, b) => (a + b - 1n) / b;

/** A chain read that waits out a dropped connection (the provider reconnects by itself), for up to RPC_RETRY_MS. */
async function rpcRetry(fn, t, maxMs = RPC_RETRY_MS) {
  const stopAt = deps.now() + maxMs;
  let noted = false;
  for (;;) {
    try {
      return await fn();
    } catch (error) {
      if (TRANSIENT_RPC.test(String(error?.message ?? error)) === false || deps.now() >= stopAt) throw error;
      if (noted === false) {
        log(t("rpcWait", { min: Math.round(maxMs / 60e3) }));
        noted = true;
      }
      await deps.sleep(RPC_RETRY_STEP_MS);
    }
  }
}

async function getJson(url, timeoutMs = 15000) {
  const res = await deps.fetch(url, { headers: { accept: "application/json", "user-agent": UA }, signal: AbortSignal.timeout(timeoutMs) });
  if (res.ok === false) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
  return res.json();
}

/** Body text up to `limit` bytes, or null when it is larger. */
async function readLimited(res, limit) {
  if (res.body === null || res.body === undefined) return "";
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

// ---------- wallet, connection, journal ----------

async function askHidden(question) {
  if (process.stdin.isTTY !== true) throw new Error("FLOP_KEY_PASSWORD is not set and there is no terminal to ask");
  process.stdout.write(question);
  const stdin = process.stdin;
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding("utf8");
  return new Promise((resolve) => {
    let buf = "";
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n" || ch === "\u0004") {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.removeListener("data", onData);
          process.stdout.write("\n");
          resolve(buf);
          return;
        }
        if (ch === "\u0003") {
          stdin.setRawMode(false);
          process.stdout.write("\n");
          process.exit(130);
        }
        if (ch === "\u007f" || ch === "\b") buf = buf.slice(0, -1);
        else buf += ch;
      }
    };
    stdin.on("data", onData);
  });
}

async function askYesNo(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question(question)).trim().toLowerCase();
  rl.close();
  return ["e", "evet", "y", "yes"].includes(answer);
}

async function loadWallet(keystorePath, t) {
  let pair;
  try {
    pair = new Keyring({ ss58Format: 42 }).addFromJson(JSON.parse(readFileSync(keystorePath, "utf8")));
  } catch (error) {
    if (["ENOENT", "EISDIR", "ENOTDIR"].includes(error?.code)) throw new Error(t("walletMissing", { path: keystorePath }));
    if (error?.code === undefined) throw new Error(t("walletNotKeystore", { path: keystorePath })); // not JSON, or JSON that is not a keystore
    throw error;
  }
  const password = process.env.FLOP_KEY_PASSWORD ?? await askHidden(t("passwordPrompt"));
  try {
    pair.unlock(password);
  } catch {
    throw new Error(t("badPassword"));
  }
  return pair;
}

const rpcHost = (url) => String(url).replace(/^wss?:\/\//, "").replace(/\/+$/, "");

/** The endpoints a connection tries, in order: the --rpc the user gave alone, else the official one, then the backups. */
function rpcEndpoints(opts) {
  return opts.rpcNamed === true ? [opts.rpc] : [opts.rpc, ...RPC_BACKUPS.filter((url) => url !== opts.rpc)];
}

/**
 * The first connection. Each round tries the endpoints in order (the official one first); when none connects, the
 * round is tried again with growing pauses (10 s, 20 s, 40 s, then a minute) for up to CONNECT_RETRY_MS while the RPC
 * drops handshakes. A runtime this SDK does not know is not retried, nor the first endpoint serving another chain; a
 * backup serving another chain is left out for this run. Connected, opts.rpc names the endpoint in use.
 */
async function connectWithRetry(opts, open, t) {
  const endpoints = rpcEndpoints(opts);
  const wrongChain = new Set();
  opts.rpcTried = endpoints;
  const stopAt = deps.now() + CONNECT_RETRY_MS;
  let pause = 10000;
  for (let round = 0; ; round++) {
    let failure = null;
    const usable = endpoints.filter((url) => wrongChain.has(url) === false);
    for (const [i, url] of usable.entries()) {
      try {
        const connection = await open(url);
        if (url !== endpoints[0]) log(t("rpcBackup", { rpc: url }));
        opts.rpc = url;
        return connection;
      } catch (error) {
        const message = String(error?.message ?? error);
        if (error?.code === "RUNTIME_INCOMPATIBLE") throw error;
        if (error?.code === "GENESIS_MISMATCH") {
          if (url === endpoints[0]) throw error;
          wrongChain.add(url);
          log(t("rpcWrongChain", { rpc: rpcHost(url) }));
        } else if (/RPC unreachable/i.test(message) || TRANSIENT_RPC.test(message)) failure = error;
        else throw error;
        if (round === 0 && i + 1 < usable.length) log(t("rpcTryBackup", { from: rpcHost(url), to: usable[i + 1] }));
      }
    }
    if (deps.now() + pause > stopAt) throw failure;
    log(t("connectRetry", { sec: Math.round(pause / 1000), min: Math.max(1, Math.ceil((stopAt - deps.now()) / 60e3)) }));
    await deps.sleep(pause);
    pause = Math.min(60000, pause * 2);
  }
}

async function connectReadOnly(opts, t) {
  return connectWithRetry(opts, (rpc) => deps.sdk.connectFlopApi(rpc, undefined, { expectedGenesisHash: TESTNET_GENESIS }), t);
}

async function connectSigner(opts, pair, t) {
  return connectWithRetry(opts, (rpc) => deps.sdk.FlopClient.createWithKeypair(rpc, pair, { expectedGenesisHash: TESTNET_GENESIS }), t);
}

/**
 * What a session's own transactions cost right now: opening the channel (every session) and the refund (only when a
 * session fails), priced by the chain on the real calls with this account; null when the chain cannot say.
 */
export async function channelFeesNow(api, address) {
  const price = async (tx) => {
    const info = await tx.paymentInfo(address);
    const fee = BigInt(info.partialFee.toString());
    return fee > 0n ? fee : null;
  };
  try {
    const cc = api.tx.computeChannel;
    const zero = new Uint8Array(32);
    const sla = { max_turns: 1, max_duration: SESSION_SECONDS, reattest_every: 1 };
    const open = await price(cc.forceOpen(address, zero, zero, zero, 0, zero, sla, 10n ** 18n, 1));
    const refund = await price(cc.timeout(zero));
    if (open !== null && refund !== null) return { open, refund };
  } catch {
    // An older runtime or a chain that cannot price the calls: fall back to the remark below.
  }
  const fee = await txFeeNow(api, address);
  return fee === null ? null : { open: fee * OPEN_FALLBACK_FACTOR, refund: fee * REFUND_FALLBACK_FACTOR };
}

/** The chain's fee multiplier now (FixedU128 raw units, 1x = 10^18), or null when the chain cannot say. */
export async function feeMultiplierNow(api) {
  try {
    const raw = await api.query.transactionPayment.nextFeeMultiplier();
    const value = BigInt(raw.toString());
    return value > 0n ? value : null;
  } catch {
    return null;
  }
}

/** Spendable balance: free minus frozen. */
export async function freeBalance(api, address) {
  const acc = await api.query.system.account(address);
  const free = BigInt(acc.data.free.toString());
  const frozen = acc.data.frozen === undefined ? 0n : BigInt(acc.data.frozen.toString());
  return free > frozen ? free - frozen : 0n;
}

/**
 * What one ordinary signed transaction costs on the network right now (a FEE_SAMPLE_BYTES remark from this
 * account, priced by the chain with its current fee multiplier), or null when the chain cannot say.
 */
export async function txFeeNow(api, address) {
  try {
    const info = await api.tx.system.remark(new Uint8Array(FEE_SAMPLE_BYTES)).paymentInfo(address);
    const fee = BigInt(info.partialFee.toString());
    return fee > 0n ? fee : null;
  } catch {
    return null;
  }
}

const updateCacheFile = () => join(stateDir(), "update-check.json");

/** The newest released version on GitHub (cached for UPDATE_CHECK_MS), or null when unknown. Never throws. */
export async function latestVersion() {
  try {
    const cached = JSON.parse(readFileSync(updateCacheFile(), "utf8"));
    if (typeof cached.version === "string" && deps.now() - cached.checkedAt < UPDATE_CHECK_MS) return cached.version;
  } catch {
    // No cache yet, or an unreadable one: ask GitHub.
  }
  try {
    const res = await deps.fetch(UPDATE_URL, {
      headers: { accept: "application/vnd.github.raw+json", "user-agent": UA },
      signal: AbortSignal.timeout(UPDATE_WAIT_MS + 2000),
    });
    if (res.ok === false) return null;
    const version = JSON.parse(await res.text())?.version;
    if (typeof version !== "string" || /^\d+\.\d+\.\d+$/.test(version) === false) return null;
    mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
    writeFileSync(updateCacheFile(), JSON.stringify({ version, checkedAt: deps.now() }));
    return version;
  } catch {
    return null;
  }
}

/** One JSON file per wallet: every channel before its open is submitted, and an unsettled faucet nonce. */
export function openJournal(address) {
  const dir = stateDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `journal-${address}.json`);
  const data = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { version: 1, address, channels: [], faucet: null };
  const save = () => {
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    renameSync(tmp, file);
  };
  const upsert = (entry) => {
    const i = data.channels.findIndex((c) => c.id === entry.id);
    if (i === -1) data.channels.push(entry);
    else data.channels[i] = entry;
    save();
  };
  return { data, save, upsert, file };
}

const pendingEntries = (journal) => journal.data.channels.filter((c) => c.channelId && PENDING.includes(c.status));

// ---------- miner discovery and checks ----------

async function discoverFromGithub() {
  mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  const cacheFile = join(stateDir(), "github-miners.json");
  if (existsSync(cacheFile)) {
    const cache = JSON.parse(readFileSync(cacheFile, "utf8"));
    if (deps.now() - cache.at < 6 * 3600e3) return cache.miners;
  }
  let text = "";
  for (const n of GITHUB_ISSUES) {
    const base = `https://api.github.com/repos/flop-labs/network/issues/${n}`;
    const issue = await getJson(base);
    text += `\n${issue.body ?? ""}`;
    for (let page = 1; page <= 3; page++) {
      const comments = await getJson(`${base}/comments?per_page=100&page=${page}`);
      for (const c of comments) text += `\n${c.body ?? ""}`;
      if (comments.length < 100) break;
    }
  }
  const miners = extractMinerPairs(text);
  writeFileSync(cacheFile, JSON.stringify({ at: deps.now(), miners }), { mode: 0o600 });
  return miners;
}

async function loadCandidates(opts, t) {
  const bundled = JSON.parse(readFileSync(join(HERE, "miners.json"), "utf8")).miners;
  let discovered = [];
  if (opts["no-github"] !== true) {
    try {
      discovered = await discoverFromGithub();
      log(t("githubFound", { count: discovered.length }));
    } catch (error) {
      log(t("githubFail", { error: error.message }));
    }
  }
  const byAddress = new Map();
  for (const m of [...bundled, ...discovered]) {
    if (byAddress.has(m.address) === false) byAddress.set(m.address, { address: m.address, endpoint: m.endpoint.replace(/\/+$/, "") });
  }
  return [...byAddress.values()];
}

/** Per-miner prices from the gateway catalog; missing entries use the testnet default. */
async function loadCatalog() {
  const byMiner = new Map();
  byMiner.contexts = new Map(); // model -> the context length its serving profile pins
  let catalog;
  try {
    catalog = await getJson(`${GATEWAY}/v1/models`, 30000);
  } catch {
    return byMiner;
  }
  for (const model of catalog?.data ?? []) {
    const context = Number(model?.["x-flop"]?.serving_profile?.max_model_len ?? model?.context_length);
    if (Number.isSafeInteger(context) && context > 0) byMiner.contexts.set(model.id, context);
    for (const p of model?.["x-flop"]?.price_sources ?? []) {
      try {
        const gnPerToken = maxBig(BigInt(p.gn_per_completion_token ?? 30), BigInt(p.gn_per_prompt_token ?? 30));
        byMiner.set(`${p.miner_address}|${model.id}`, { flopPerGn: parseFlop(p.flop_per_gn), gnPerToken });
      } catch {
        // This source keeps the default price.
      }
    }
  }
  return byMiner;
}

const flopscanCacheFile = () => join(stateDir(), "flopscan-cache.json");

function loadFlopscanCache() {
  try {
    return JSON.parse(readFileSync(flopscanCacheFile(), "utf8"));
  } catch {
    return {};
  }
}

function saveFlopscanCache(cache) {
  try {
    mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
    const now = deps.now();
    for (const [k, v] of Object.entries(cache)) if (now - v.at > FLOPSCAN_CACHE_MS) delete cache[k];
    writeFileSync(`${flopscanCacheFile()}.tmp`, JSON.stringify(cache), { mode: 0o600 });
    renameSync(`${flopscanCacheFile()}.tmp`, flopscanCacheFile());
  } catch {
    // The cache only helps when FLOPScan is down.
  }
}

/** Only what the ranking reads, so the cache stays small. */
function slimRecord(r) {
  return {
    isActive: r?.isActive, blacklisted: r?.blacklisted, availability: r?.availability,
    calibration: { leaseState: r?.calibration?.leaseState ?? null }, workerBuild: { version: r?.workerBuild?.version ?? null },
    work: {
      settled: r?.work?.settled, inFlight: r?.work?.inFlight,
      recentSessions: (r?.work?.recentSessions ?? []).map((x) => ({
        paymentStatus: x.paymentStatus, status: x.status, escrow: x.escrow, openedAt: x.openedAt, updatedAt: x.updatedAt, agent: x.agent,
        capGflopsPerSec: x.capGflopsPerSec,
      })),
    },
  };
}

/**
 * A miner's FLOPScan summary: live (retried on server errors), else a record cached within the last
 * 30 minutes, else null. After 8 failures in a row the explorer counts as down for this pass.
 */
async function fetchFlopscan(address, now, cache, breaker) {
  if (breaker.down === false) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const record = await getJson(`${FLOPSCAN}/api/miners/${address}`);
        breaker.failures = 0;
        cache[address] = { at: deps.now(), record: slimRecord(record) };
        return summarizeFlopscan(record, now);
      } catch (error) {
        if (error?.status === 404) {
          breaker.failures = 0;
          return null; // FLOPScan does not know this miner
        }
        breaker.failures++;
        if (breaker.failures >= 8) {
          breaker.down = true;
          break;
        }
        if (attempt < 3) await deps.sleep(1500 * attempt);
      }
    }
  }
  const hit = cache[address];
  if (hit && deps.now() - hit.at < FLOPSCAN_CACHE_MS) return { ...summarizeFlopscan(hit.record, now), cached: true };
  return null;
}

const minimumsFile = () => join(stateDir(), "miner-minimums.json");

/** Minimum escrows miners named when they refused a session, kept for 24 hours: address -> base units. */
function loadMinimums() {
  try {
    const raw = JSON.parse(readFileSync(minimumsFile(), "utf8"));
    const out = {};
    for (const [address, v] of Object.entries(raw)) if (deps.now() - v.at < MINIMUM_MEMORY_MS) out[address] = BigInt(v.min);
    return out;
  } catch {
    return {};
  }
}

function rememberMinimum(address, min) {
  let raw = {};
  try {
    raw = JSON.parse(readFileSync(minimumsFile(), "utf8"));
  } catch {
    raw = {};
  }
  raw[address] = { min: min.toString(), at: deps.now() };
  mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  writeFileSync(`${minimumsFile()}.tmp`, JSON.stringify(raw, null, 2), { mode: 0o600 });
  renameSync(`${minimumsFile()}.tmp`, minimumsFile());
}

const cooldownFile = () => join(stateDir(), "miner-cooldown.json");

/** Miners that never acknowledged a force-open, skipped until their time is up: address -> until (ms). */
function loadCooldowns() {
  try {
    const raw = JSON.parse(readFileSync(cooldownFile(), "utf8"));
    const out = new Map();
    for (const [address, until] of Object.entries(raw)) if (Number(until) > deps.now()) out.set(address, Number(until));
    return out;
  } catch {
    return new Map();
  }
}

/**
 * The server behind an endpoint, when its name says it: the IP of an sslip.io / nip.io name, or a bare IP. One
 * operator's miners on one server fail together: a miner there that left a channel unacknowledged, acknowledged late
 * or was not ready puts its neighbours out for the same time. A domain name says nothing of the server (a hosting
 * platform serves many operators under one domain), so it groups nothing.
 */
export function serverOf(endpoint) {
  let host;
  try {
    host = new URL(endpoint).hostname.toLowerCase();
  } catch {
    return null;
  }
  const named = /(\d{1,3}-\d{1,3}-\d{1,3}-\d{1,3})\.(?:sslip|nip)\.io$/.exec(host);
  if (named) return `server:${named[1]}`;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return `server:${host.replaceAll(".", "-")}`;
  return null;
}

function rememberCooldown(address, endpoint) {
  const live = loadCooldowns();
  live.set(address, deps.now() + MINER_COOLDOWN_MS);
  const server = endpoint ? serverOf(endpoint) : null;
  if (server !== null) live.set(server, deps.now() + MINER_COOLDOWN_MS);
  mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  writeFileSync(`${cooldownFile()}.tmp`, JSON.stringify(Object.fromEntries(live), null, 2), { mode: 0o600 });
  renameSync(`${cooldownFile()}.tmp`, cooldownFile());
}

function sameAccount(claimed, miner) {
  try {
    const want = u8aToHex(decodeAddress(miner));
    const s = String(claimed ?? "").trim();
    const got = /^(0x)?[0-9a-fA-F]{64}$/.test(s) ? `0x${s.replace(/^0x/i, "").toLowerCase()}` : u8aToHex(decodeAddress(s));
    return got === want;
  } catch {
    return false;
  }
}

/** POST a fresh challenge to <endpoint>/session/info-proof: right network, right miner, ready, which model. */
export async function probeEndpoint(endpoint, miner) {
  let res;
  try {
    res = await deps.fetch(`${endpoint}/session/info-proof`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(20000),
      headers: { "content-type": "application/json", "user-agent": UA },
      body: JSON.stringify({ challenge: randomBytes(32).toString("hex") }),
    });
  } catch (error) {
    return { ok: false, reason: error?.name === "TimeoutError" ? "timeout" : "unreachable" };
  }
  try {
    if (res.status !== 200) {
      await res.body?.cancel?.().catch(() => {});
      return { ok: false, reason: `proof_http:${res.status}` };
    }
    const text = await readLimited(res, 16384);
    if (text === null) return { ok: false, reason: "proof_too_large" };
    const proof = JSON.parse(text);
    const bare = (h) => String(h ?? "").toLowerCase().replace(/^0x/, "");
    if (bare(proof.genesis_hash) !== bare(TESTNET_GENESIS)) return { ok: false, reason: "wrong_network" };
    if (sameAccount(proof.account_id, miner) === false) return { ok: false, reason: "endpoint_of_another_account" };
    if (proof.ready !== true) return { ok: false, reason: "not_ready" };
    const model = proof.model_identity?.requested_slug;
    if (typeof model !== "string" || model === "") return { ok: false, reason: "no_model" };
    // A multi-turn session binds its bare open to this session key and buys exactly this identity (the SDK checks both again).
    const enclaveKey = /^(?:0x)?[0-9a-fA-F]{64}$/.test(String(proof.enclave_key ?? "")) ? `0x${bare(proof.enclave_key)}` : null;
    return { ok: true, model, worker: proof.image?.version ?? null, enclaveKey, identity: proof.model_identity };
  } catch (error) {
    return { ok: false, reason: error?.name === "TimeoutError" ? "timeout" : "bad_proof" };
  }
}

function chainConstants(api) {
  const cc = api.consts.computeChannel ?? {};
  const big = (v, fallback) => (v === undefined || v === null ? fallback : BigInt(v.toString()));
  const blockMs = big(api.consts.babe?.expectedBlockTime, 1000n);
  const sessionBlocks = (BigInt(SESSION_SECONDS) * 1000n + blockMs - 1n) / blockMs;
  return {
    windowBlocks: minBig(sessionBlocks, big(cc.maxUnconsentedSessionBlocks, sessionBlocks)),
    tariff: big(cc.unconsentedReservationTariff, 0n),
    basePerTurn: big(cc.basePerTurn, 0n),
    blockMs,
    // Multi-turn sessions keep to the network's own bare-open window (3600 blocks, as FLOP's launch lanes and standing
    // offers use), under the runtime's limit.
    maxBareBlocks: minBig(3600n, big(cc.maxUnconsentedSessionBlocks, 3600n)),
    turnBlocks: (BigInt(LONG_TURN_TIMEOUT_SECONDS) * 1000n + blockMs - 1n) / blockMs,
  };
}

/**
 * Check every candidate (FLOPScan record, signed endpoint proof, chain capacity), size its escrow
 * (force-open floor = reservation rate × window × tariff), and rank the usable ones.
 */
export async function evaluateMiners(api, candidates, p) {
  const now = deps.now();
  const consts = chainConstants(api);
  const promptTokens = p.promptTokens !== undefined ? BigInt(p.promptTokens) : BigInt(Math.ceil(p.promptChars / 2) + 16);
  const wantModel = typeof p.model === "string" ? p.model.toLowerCase() : null;
  const gateOptions = { allowUnproven: p.allowUnproven === true };
  // 1) The miner's own signed proof and its chain capacity: most candidates stop here.
  const checked = await mapLimit(candidates, 8, async (c) => {
    const out = { ...c, flopscan: null, proof: null, capacity: null, floor: 0n, model: null, escrow: null, escrowReason: null };
    out.proof = await probeEndpoint(c.endpoint, c.address);
    if (out.proof.ok === false) return out;
    out.model = out.proof.model;
    if (wantModel !== null && out.model.toLowerCase() !== wantModel) {
      out.proof = { ok: false, reason: `other_model:${out.model}` };
      return out;
    }
    try {
      out.capacity = (await deps.sdk.computeChannel.readMinerCapacity(api, c.address)) ?? null;
    } catch {
      out.capacity = null;
    }
    out.floor = (out.capacity?.rate ?? 0n) * consts.windowBlocks * consts.tariff;
    return out;
  });
  // 2) FLOPScan, gently, only for miners that can serve; one slower pass again if it was down.
  const servable = checked.filter((c) => c.proof?.ok === true && (c.capacity === null || c.capacity.fits !== false));
  const cache = loadFlopscanCache();
  const breaker = { failures: 0, down: false };
  await mapLimit(servable, 3, async (c) => {
    c.flopscan = await fetchFlopscan(c.address, now, cache, breaker);
  });
  if (breaker.down) {
    await deps.sleep(10000);
    Object.assign(breaker, { failures: 0, down: false });
    const missing = servable.filter((c) => c.flopscan === null || c.flopscan.cached);
    await mapLimit(missing, 2, async (c) => {
      const f = await fetchFlopscan(c.address, now, cache, breaker);
      if (f !== null && (c.flopscan === null || f.cached === false)) c.flopscan = f;
    });
  }
  saveFlopscanCache(cache);
  // 3) Escrow: what the user pays, raised to the force-open floor and to what the miner serves.
  const minimums = loadMinimums();
  for (const c of servable) {
    if (flopscanGate(c.flopscan, gateOptions) !== null) continue;
    if (p.turns >= 2) {
      sizeLongSession(c, p, consts, minimums[c.address] ?? c.flopscan?.minPaidEscrow ?? 0n);
      continue;
    }
    const price = p.catalog.get(`${c.address}|${c.model}`) ?? DEFAULT_PRICE;
    const worstTurn = consts.basePerTurn + (promptTokens + BigInt(p.maxTokens)) * price.gnPerToken * price.flopPerGn;
    const minEscrow = minimums[c.address] ?? c.flopscan?.minPaidEscrow ?? 0n;
    const sized = sizeEscrow({
      perSession: p.perSession, floor: c.floor, worstTurn, maxPerSession: p.maxPerSession, remaining: p.remaining, available: p.available, minEscrow,
    });
    c.escrow = sized.escrow;
    if (sized.escrow === null) c.escrowReason = `${sized.reason}:${formatFlop(sized.need, 4)}`;
  }
  // The network's state, from every servable miner's last two hours: paid sessions against refunded and stuck ones.
  const network = { paid: 0, bad: 0 };
  for (const c of servable) {
    if (c.flopscan === null) continue;
    network.paid += c.flopscan.paid2h;
    network.bad += c.flopscan.refunded2h + (c.flopscan.stuck20m ?? 0);
  }
  const ranked = rankCandidates(checked, gateOptions);
  // Multi-turn: the miners that fit the most of the asked turns (in the longest session) first, then the best record.
  if (p.turns >= 2) {
    const roomy = (c) => (c.capacity && c.capacity.free >= 2n * minBig(c.capacity.rate, c.capacity.cap ?? c.capacity.rate) ? 1 : 0);
    ranked.ok.sort((x, y) => roomy(y) - roomy(x) || (y.long?.turns ?? 0) - (x.long?.turns ?? 0) || y.score - x.score);
  }
  return { ...ranked, flopscanDown: breaker.down, network };
}

/**
 * A multi-turn session's plan for miner `c` (c.long, c.escrow), or the reason it cannot have one (c.escrowReason).
 * `minEscrow` is the least the miner takes for a channel: what it named when it refused one, else the smallest escrow
 * FLOPScan saw it paid for. Miners raise it with the network fee (1.5 FLOP at 100x on 20 December).
 */
function sizeLongSession(c, p, consts, minEscrow) {
  c.escrow = null;
  if (c.proof.enclaveKey === null || c.proof.enclaveKey === undefined || identityFromWire(c.proof.identity, hexToU8a) === null) {
    c.escrowReason = "no_identity";
    return;
  }
  if (c.capacity === null || !(c.capacity.rate > 0n)) {
    c.escrowReason = "no_rate";
    return;
  }
  const price = p.catalog.get(`${c.address}|${c.model}`) ?? DEFAULT_PRICE;
  const context = p.catalog?.contexts?.get(c.model) ?? KNOWN_CONTEXTS[String(c.model).toLowerCase()] ?? 16384;
  const table = longTableTokens(context, p.maxTokens, p.inputTokensSet ? p.inputTokens : null);
  const attention = attentionPerMillion(c.model, price.gnPerToken);
  // A typical turn: the table, its question and most of the history room, then a full reply.
  const promptTokens = table + 600 + Math.round(LONG_HISTORY_TOKENS * 0.75);
  const turnGn = turnGnEstimate({ gnPerToken: price.gnPerToken, attention, promptTokens, completionTokens: p.maxTokens });
  const maxEscrow = minBig(p.maxPerSession, p.remaining, p.available);
  const plan = table === 0 ? { reason: "no_rate", need: 0n } : planLongSession({
    rate: c.capacity.rate, cap: c.capacity.cap ?? null, turnGn, turns: p.turns, tariff: consts.tariff,
    maxBlocks: consts.maxBareBlocks, maxWallBlocks: BigInt(Math.floor((LONG_MAX_MINUTES * 60) / p.blockSeconds)),
    turnBlocks: consts.turnBlocks, safetyBlocks: LONG_SAFETY_BLOCKS, maxEscrow, minEscrow, maxTurns: p.turns,
  });
  if (plan.reason !== undefined) {
    if (plan.reason !== "escrow") c.escrowReason = plan.reason;
    else if (plan.need > p.maxPerSession) c.escrowReason = `escrow_above_cap:${formatFlop(plan.need, 4)}`;
    else if (plan.need > p.remaining) c.escrowReason = `over_budget:${formatFlop(plan.need, 4)}`;
    else c.escrowReason = `low_balance:${formatFlop(plan.need, 4)}`;
    return;
  }
  // The channel's turn limit: the warm-up, the planned turns and two more if the estimate ran high.
  const maxTurns = plan.turns + 3;
  c.escrow = plan.escrow;
  c.long = { ...plan, maxTurns, cap: maxEscrow, table, context, attention, gnPerToken: price.gnPerToken, flopPerGn: price.flopPerGn, turnGn };
}

/** The cheapest miner left out only by the per-session cap, to suggest a cap that reaches it. */
function cheapestAboveCap(ranking) {
  let best = null;
  for (const c of ranking.skipped) {
    if (c.reason.startsWith("escrow_above_cap:") === false) continue;
    const need = parseFlop(c.reason.split(":")[1]);
    if (best === null || need < best.need) best = { host: hostOf(c.endpoint), need };
  }
  return best;
}

function printCheapestHint(ranking, t, cap) {
  const best = cheapestAboveCap(ranking);
  if (best !== null) log(t("cheapestHint", { cap: formatFlop(cap, 4), host: best.host, need: formatFlop(best.need, 4) }));
}

function printRanking(ranking, t, limit = 10, all = false) {
  if (ranking.ok.length > 0) {
    log(t("rankHeader"));
    ranking.ok.slice(0, limit).forEach((c, i) => {
      const f = c.flopscan;
      log(t("rankRow", {
        i: i + 1, host: hostOf(c.endpoint), model: c.model, paid: f ? f.paid2h : "?", refunded: f ? f.refunded2h : "?",
        last: f && f.lastPaidMin !== null ? t("minutesAgo", { n: f.lastPaidMin }) : "-",
        inflight: f ? f.inFlight : "?", escrow: formatFlop(c.escrow, 4), score: c.score, note: f?.cached ? t("cachedNote") : "",
      }));
    });
  }
  if (ranking.skipped.length === 0) return;
  if (all) {
    log(t("skippedHeader"));
    for (const c of ranking.skipped) log(t("skippedRow", { host: hostOf(c.endpoint), reason: reasonText(t, c.reason) }));
    return;
  }
  const parts = summarizeSkipped(ranking.skipped).map(([group, n]) => `${n} ${t(`group_${group}`)}`).join(", ");
  log(t("skippedSummary", { n: ranking.skipped.length, parts }));
}

// ---------- channels: inspect, refund, finalize ----------

/** A channel at the finalized head: state, refund deadlines, challenge end. */
export async function inspectChannel(api, channelId, { deadlines = true } = {}) {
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
          && event.data.channelId.toHex() === channelId) ackDeadline = BigInt(event.data.ackDeadline.toString());
      }
    } catch {
      ackDeadline = null; // pruned history: fall back to the channel's end block
    }
  }
  return { block, state, end, ackDeadline, challengeEnd };
}

/** The network fee of a refund call (timeout or expireForceOpen) now; null when the chain cannot price it. */
async function refundFeeNow(api, address, action) {
  try {
    const zero = new Uint8Array(32);
    const call = action === "expireForceOpen" ? api.tx.computeChannel.expireForceOpen(zero) : api.tx.computeChannel.timeout(zero);
    const fee = BigInt((await call.paymentInfo(address)).partialFee.toString());
    return fee > 0n ? fee : null;
  } catch {
    return null;
  }
}

async function submitRecovery(client, channelId, action) {
  const cc = deps.sdk.computeChannel;
  const chain = new cc.ComputeChannelChainClient(new cc.FlopChainSubmitter(client.api, client.signer, true));
  const id = hexToU8a(channelId);
  if (action === "timeout") return chain.timeout(id);
  if (action === "expireForceOpen") return chain.expireForceOpen(id);
  if (action === "finalize") return chain.finalize(id);
  throw new Error(`no recovery call for ${action}`);
}

/** FLOPScan's record of one channel: the channel's own page, else the miner's recent sessions; null when not there. */
async function channelRecord(entry) {
  const closed = (x) => (["PAID", "REFUNDED"].includes(x?.paymentStatus) ? x : null); // LOCKED: not final yet
  try {
    const own = closed(await getJson(`${FLOPSCAN}/api/compute-channels/${entry.channelId}`));
    if (own !== null) return own;
  } catch {
    // Not indexed yet, or the explorer is busy: the miner's page may still have it.
  }
  try {
    const record = await getJson(`${FLOPSCAN}/api/miners/${entry.miner}`);
    return closed((record?.work?.recentSessions ?? []).find((x) => String(x.channelId).toLowerCase() === entry.channelId.toLowerCase()));
  } catch {
    return null;
  }
}

/**
 * How FLOPScan saw a closed channel end: paid to the miner or refunded; null when it cannot tell. The explorer can
 * show a settlement a little after the channel leaves the chain, so it is asked again for up to `waitMs`.
 */
async function channelOutcome(entry, waitMs = 0) {
  const stopAt = deps.now() + waitMs;
  for (;;) {
    const s = await channelRecord(entry);
    if (s !== null) {
      const gn = /^\d+$/.test(String(s.aggregateGn ?? "")) ? BigInt(s.aggregateGn) : null;
      return { paid: s.paymentStatus === "PAID", minerPaid: s.minerPaid ?? null, status: s.paymentStatus, gn };
    }
    if (deps.now() >= stopAt) return null;
    await deps.sleep(Math.min(20000, stopAt - deps.now()));
  }
}

/** The compute a settled channel processed (FLOPScan's record when the SDK could not confirm it): kept and shown. */
function noteCompute(entry, gn, t) {
  if (gn === null || gn === undefined) return;
  entry.aggregateGn = gn.toString();
  const vouchers = minBig(gn * VOUCHER_PRICE_PER_GN, BigInt(entry.escrow ?? 0));
  log(t("computeLanded", { gn: gn.toString(), voucher: formatFlop(vouchers, 6) }));
}

/** Closed channels (up to a week old) whose payment was unclear are looked up again; a settled one counts as done. */
async function recheckUnclear(journal, t) {
  const recent = (c) => deps.now() - Date.parse(c.createdAt ?? "") < 7 * 24 * 3600e3;
  for (const entry of journal.data.channels.filter((c) => c.status === "closed" && c.outcomeUnknown === true && c.channelId && recent(c))) {
    const outcome = await channelOutcome(entry);
    if (outcome === null) continue;
    delete entry.outcomeUnknown;
    if (outcome.paid) {
      entry.status = "settled";
      if (outcome.minerPaid) entry.minerPaid = String(outcome.minerPaid);
      log(t("paymentLandedLater", { channel: `${entry.channelId.slice(0, 10)}…`, paid: outcome.minerPaid ? formatFlop(outcome.minerPaid, 4) : "?" }));
      noteCompute(entry, outcome.gn, t);
    }
    journal.upsert(entry);
  }
}

/** One recovery step for a journaled channel: inspect, and with `send` submit the call that applies. */
export async function recoverOnce(client, journal, entry, send, t, outcomeWaitMs = 0) {
  const info = await inspectChannel(client.api, entry.channelId);
  if (info.state !== null && entry.seenOnChain !== true) {
    entry.seenOnChain = true;
    journal.upsert(entry);
  }
  const young = entry.seenOnChain !== true && deps.now() - Date.parse(entry.createdAt) < YOUNG_MS;
  const plan = recoveryAction({ ...info, young });
  if (plan.action === "done") {
    entry.status = entry.status === "settling" ? "settled" : "closed";
    if (entry.paymentPending === true && entry.status === "closed") {
      const outcome = await channelOutcome(entry, outcomeWaitMs);
      if (outcome?.paid) {
        entry.status = "settled";
        if (outcome.minerPaid) entry.minerPaid = String(outcome.minerPaid);
        log(t("paymentLanded", { paid: outcome.minerPaid ? formatFlop(outcome.minerPaid, 4) : "?" }));
        noteCompute(entry, outcome.gn, t);
      } else if (outcome === null) entry.outcomeUnknown = true;
    }
    entry.closedAt = isoNow();
    delete entry.intent;
    journal.upsert(entry);
  } else if (send && RECOVERY_CALLS.includes(plan.action)) {
    // A refund whose network fee is more than it returns is not sent: the escrow waits in the channel (it does not
    // expire) until fees fall. On 20 December a timeout cost ~0.7–1.4 FLOP at 100x, more than a small channel holds.
    if (plan.action !== "finalize") {
      const fee = await refundFeeNow(client.api, client.signer?.address, plan.action);
      const amount = BigInt(entry.escrow ?? 0);
      if (fee !== null && fee >= amount) {
        log(t("refundUneconomic", { fee: formatFlop(fee, 4), amount: formatFlop(amount, 4) }));
        return { plan: { action: "uneconomic" }, info };
      }
    }
    const r = await submitRecovery(client, entry.channelId, plan.action);
    if (plan.action === "finalize") {
      entry.status = "settled";
      entry.minerPaid = r.minerPaid.toString();
      entry.finalizeTx = String(r.txHash);
      log(t("finalized", { paid: formatFlop(r.minerPaid, 4), tx: entry.finalizeTx }));
    } else {
      entry.status = "refunded";
      entry.refunded = r.refunded.toString();
      entry.refundTx = String(r.txHash);
      log(t("refunded", { amount: formatFlop(r.refunded, 4), tx: entry.refundTx }));
    }
    entry.closedAt = isoNow();
    delete entry.intent;
    journal.upsert(entry);
  }
  return { plan, info };
}

/** Keep checking a stuck channel; submit the refund (or finalize) as soon as the chain allows it. */
export async function waitAndRefund(client, journal, entry, t, maxWaitMs = 45 * 60e3) {
  const stopAt = deps.now() + maxWaitMs;
  let lastNote = -Infinity;
  let failingSince = null;
  let lastError = -Infinity;
  for (;;) {
    let step = null;
    try {
      step = await recoverOnce(client, journal, entry, true, t, OUTCOME_WAIT_MS);
      failingSince = null;
    } catch (error) {
      // A dropped connection is waited out (the provider reconnects), for up to an hour while escrow is locked: the
      // refund goes out as soon as the network is back. A longer outage leaves it for `recover --wait`.
      failingSince ??= deps.now();
      if (deps.now() - lastError >= 120e3) {
        log(t("rpcError", { error: String(error?.message ?? error).split("\n")[0].slice(0, 160) }));
        lastError = deps.now();
      }
      if (deps.now() - failingSince >= REFUND_RPC_RETRY_MS) {
        log(t("refundLater"));
        return entry.status;
      }
    }
    if (step !== null) {
      if (step.plan.action === "done") {
        if (entry.status !== "settled") log(t(entry.outcomeUnknown === true ? "paymentUnclear" : "channelClosed"));
        return entry.status;
      }
      if (PENDING.includes(entry.status) === false) return entry.status;
      if (step.plan.action === "uneconomic") return entry.status;
      if (step.plan.action !== "wait") {
        log(t("refundLater"));
        return entry.status;
      }
      if (deps.now() - lastNote >= 120e3) {
        if (step.plan.until === null) log(t("waitChain"));
        else {
          const left = Number(step.plan.until - step.info.block);
          log(t("waitRefund", { block: step.info.block, until: step.plan.until, min: Math.max(1, Math.ceil((left * BLOCK_SECONDS) / 60)) }));
        }
        lastNote = deps.now();
      }
      // The overall bound applies while the chain answers; an outage is bounded by REFUND_RPC_RETRY_MS above.
      if (deps.now() > stopAt) {
        log(t("refundLater"));
        return entry.status;
      }
    }
    await deps.sleep(30000);
  }
}

/**
 * While a session runs: a progress line every minute, and a stall signal when the channel is
 * past its refund point by STALL_BLOCKS but the SDK has not returned.
 */
function startHeartbeat(api, entry, t, onStall, everyMs = 60000) {
  const started = deps.now();
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      let state = "unknown";
      let block = "?";
      if (entry.channelId) {
        const info = await inspectChannel(api, entry.channelId, { deadlines: false });
        state = info.state ?? "none";
        block = String(info.block);
        if (info.state !== null) entry.seenOnChain = true;
        if (info.state !== null) entry.lastState = info.state; // PendingAck until the miner acknowledges
        if (info.state === "Open" && entry.openSeenAt === undefined) entry.openSeenAt = isoNow();
        if ((info.state === "Open" || info.state === "PendingAck") && info.block > info.end + STALL_BLOCKS) onStall();
      }
      const minutes = Math.round((deps.now() - started) / 60000);
      if (minutes <= 5 || minutes % 3 === 0) log(t("heartbeat", { min: minutes, state: t(`state_${state}`), block }));
    } catch {
      // Progress lines are best effort.
    } finally {
      busy = false;
    }
  }, everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

/** Best block minus finalized block: how far finality trails the chain. */
export async function finalityLag(api) {
  const [best, finalizedHash] = await Promise.all([api.rpc.chain.getHeader(), api.rpc.chain.getFinalizedHead()]);
  const finalized = await api.rpc.chain.getHeader(finalizedHash);
  return BigInt(best.number.toString()) - BigInt(finalized.number.toString());
}

/**
 * A channel is opened only while finality keeps up: the SDK waits up to two minutes for its open to
 * finalize, and a stall past that leaves a channel nobody uses until its refund point.
 */
async function waitForFinality(api, t, maxWaitMs = 10 * 60e3) {
  const start = deps.now();
  let lastNote = -Infinity;
  for (;;) {
    let lag = null;
    try {
      lag = await finalityLag(api);
    } catch {
      lag = null;
    }
    if (lag !== null && lag <= MAX_FINALITY_LAG) return true;
    if (deps.now() - start >= maxWaitMs) {
      log(t("finalityStuck", { min: Math.round(maxWaitMs / 60000) }));
      return false;
    }
    if (deps.now() - lastNote >= 120e3) {
      log(t("finalityWait", { lag: lag ?? "?" }));
      lastNote = deps.now();
    }
    await deps.sleep(20000);
  }
}

// ---------- faucet ----------

/** What a faucet answer says beyond its outcome: reason, HTTP status, when to retry. HTML pages are not printed. */
function faucetDetail(r) {
  const clean = (x) => (/<!doctype html|<html/i.test(String(x)) ? String(x).replace(/\s*-?\s*<!doctype html[\s\S]*$|\s*-?\s*<html[\s\S]*$/i, " (Cloudflare HTML)") : x);
  const parts = [r.reason, r.error, r.status ? `HTTP ${r.status}` : null,
    r.retryAfterSeconds ? `retry after ${r.retryAfterSeconds} s` : null,
    r.nextEligibleAt ? `next eligible ${r.nextEligibleAt}` : null, r.nextFreeAt ? `next free ${r.nextFreeAt}` : null];
  const text = parts.filter((x) => x !== undefined && x !== null && x !== "").map((x) => String(clean(x))).join(", ");
  return text === "" ? "-" : text.slice(0, 300);
}

const isRateLimited = (r) => r.status === 429 || /HTTP 429/.test(`${r.error ?? ""} ${r.reason ?? ""}`);
const isFaucetBusy = (r) => r.reason === "faucet_busy" || /faucet busy/i.test(String(r.error ?? ""));
/** The faucet's own words for a refusal, short; "queue full" when it says so. */
function busyDetail(t, r) {
  const text = String(r.error ?? r.reason ?? "").replace(/^Faucet request failed: HTTP \d+ - /i, "");
  if (/queue is full/i.test(text)) return t("queueFull");
  if (r.queue === "busy" || /capacity full|not forwarded/i.test(text)) return t("capacityFull");
  return /<html|<!doctype|HTML error page/i.test(text) ? `HTTP ${r.status ?? "?"}` : text.slice(0, 90);
}
const isNonceReused = (r) => r.status === 409 || r.reason === "nonce_reused" || /nonce already used/i.test(String(r.error ?? ""));
/** Refusals the faucet means, whatever their HTTP status (they can come as a 429): retrying does not help. */
const CAP_REASONS = ["agent_daily_cap", "daily_cap", "agent_spend_missing"];
const capReason = (r) => (CAP_REASONS.includes(r.reason) ? r.reason : null);
/** HTTP 403 in front of the faucet (Cloudflare error 1010, "browser_signature_banned"): the claim never got there. */
const isBlocked = (r) => r.success !== true && (r.status === 403 || /HTTP 403\b/.test(String(r.error ?? "")));
/** A faucet time (ISO) on the user's own clock and in their language; else now + Retry-After; else "?". */
function whenText(iso, retryAfterSeconds, t) {
  let d = new Date(String(iso ?? ""));
  if (Number.isNaN(d.getTime()) && Number(retryAfterSeconds) > 0) d = new Date(deps.now() + Number(retryAfterSeconds) * 1000);
  return Number.isNaN(d.getTime()) ? "?" : d.toLocaleString(t("locale"), { dateStyle: "short", timeStyle: "short" });
}
/** No answer came back: the connection failed before the claim was sent. Our own checks do not count. */
const isNoAnswer = (r) => r.success !== true && r.outcome === "refused" && r.status === undefined
  && /nonce must be|signature must be|expected a Testnet faucet/i.test(String(r.error ?? "")) === false;
/** The faucet took the claim (an async receipt) and has not sent the grant yet, or its status could not be read. */
const isQueued = (r) => r.success !== true && r.outcome === "unknown"
  && (r.reason === "grant_pending" || r.status === 202 || /grant still pending/i.test(String(r.error ?? "")));
/** Capacity full in front of the faucet (queue "busy"): the claim was not forwarded; the same signed request goes again. */
const isCapacityFull = (r) => isFaucetBusy(r) && r.queue === "busy";
/** Final and unpaid: the faucet could not send (or prepare) the grant; the next try signs a higher nonce. */
const isTransferFailed = (r) => r.reason === "transfer_failed" || r.reason === "transfer_preparation_failed";
/** The faucet itself is out of funds (HTTP 503 low_balance, 15–16 Dec): it pays again after an operator refills it. */
const isFaucetEmpty = (r) => r.reason === "low_balance" || /faucet is out of funds/i.test(String(r.error ?? ""));
/** This IP used its 3 grants of the last 24 hours (HTTP 429 ip_daily_budget): every wallet on the connection counts. */
const isIpCap = (r) => r.reason === "ip_daily_budget" || /ip_daily_budget/i.test(String(r.error ?? ""));

/**
 * What a claim answer means for the next try (flop.network/llms.txt, "Get Testnet FLOP"): "queued", "full", "empty",
 * "ipCap", "noAnswer" and "unclear" repeat the same signed request; "busy" and "failed" sign a higher nonce; the rest stop.
 */
function claimKind(r) {
  if (r.success === true) return "ok";
  // A receipt outranks how its status read went (a 403 or 429 there says nothing about the reserved grant).
  if (isQueued(r)) return "queued";
  if (capReason(r) !== null) return "cap";
  if (isBlocked(r)) return "blocked";
  if (isIpCap(r)) return "ipCap";
  if (isRateLimited(r)) return "limited";
  if (isTransferFailed(r)) return "failed";
  if (isCapacityFull(r)) return "full";
  if (isFaucetBusy(r)) return "busy";
  if (isFaucetEmpty(r)) return "empty";
  if (isNoAnswer(r)) return "noAnswer";
  if (r.outcome === "unknown") return "unclear";
  return "refused";
}

/** macOS: keep the computer awake while a long claim runs; caffeinate exits together with this process. */
function keepMacAwake() {
  if (process.platform !== "darwin") return false;
  try {
    const child = spawn("/usr/bin/caffeinate", ["-i", "-w", String(process.pid)], { stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/** Seconds before the next try: "capacity full" follows the faucet's Retry-After (10–60 s); the rest waits at least a minute. */
function claimPace(kind, r) {
  const after = Number(r.retryAfterSeconds);
  if (kind === "full") return Number.isFinite(after) && after > 0 ? Math.min(CLAIM_SPACING_SECONDS, Math.max(IP_COOLDOWN_SECONDS, after)) : CLAIM_SPACING_SECONDS;
  return Math.max(CLAIM_SPACING_SECONDS, Number.isFinite(after) ? after : 0);
}

async function claimGrant(pair, journal, t, retryMinutes = 0, balanceProbe = null) {
  // A saved nonce belongs to a claim with no final answer yet (unknown, or queued at the faucet): it is repeated as it
  // is, with its saved signature, and the faucet answers it again without paying twice.
  // A new nonce is always above the last one this wallet sent (the faucet wants each claim's nonce above the previous).
  const lastSent = /^\d+$/.test(String(journal.data.lastClaimNonce ?? "")) ? BigInt(journal.data.lastClaimNonce) : 0n;
  let nonce = journal.data.faucet?.nonce ?? nextClaimNonce(deps.now(), lastSent);
  let raised = false;
  let queued = false; // the faucet took this nonce: it stays until a final answer
  let attempt = 1;
  let r;
  let kind;
  const patient = retryMinutes > 0;
  const deadline = deps.now() + retryMinutes * 60e3;
  let noted = -Infinity;
  let emptyNoted = -Infinity;
  // A request the faucet may already hold (queued now, or saved by an earlier run) can be paid while its later answers
  // only say "capacity full": the balance shows it.
  const startedWithSaved = journal.data.faucet !== null && journal.data.faucet !== undefined;
  const startBalance = balanceProbe === null ? null : await balanceProbe();
  let landed = null;
  log(patient ? t("claimingPatient", { min: retryMinutes }) : t("claiming"));
  if (patient && deps.keepAwake() === true) log(t("keepAwake"));
  // One signature per nonce, kept with it in the journal: a repeat sends the same signed bytes.
  const sign = (message) => {
    const saved = journal.data.faucet;
    if (typeof saved?.signature === "string") return saved.signature;
    const signature = u8aToHex(pair.sign(message));
    journal.data.faucet = { ...saved, signature };
    journal.save();
    return signature;
  };
  // The SDK reads the faucet's /chain before every claim; within one run a single read is enough.
  const realFetch = globalThis.fetch;
  globalThis.fetch = chainCachingFetch(realFetch, CHAIN_CACHE_MS, deps.now);
  try {
    for (;;) {
      const kept = journal.data.faucet;
      journal.data.faucet = { nonce, at: isoNow(), ...(kept?.nonce === nonce && typeof kept.signature === "string" ? { signature: kept.signature } : {}) };
      journal.save();
      r = await deps.sdk.claimTestnetAgentFunds(pair.address, { nonce, sign, timeout: CLAIM_TIMEOUT_MS, retryBusy: true });
      kind = claimKind(r);
      if (kind === "ok") break;
      if (kind === "queued") queued = true;
      if ((queued || startedWithSaved) && startBalance !== null) {
        const now = await balanceProbe();
        if (now !== null && now - startBalance >= GRANT_SEEN_RAW) {
          landed = now - startBalance;
          break;
        }
      }
      if (kind === "failed") queued = false; // the queued claim's final answer: unpaid
      if (isNonceReused(r) && raised === false && queued === false) {
        // The faucet wants a nonce above the address's previous one (DID Studio signs nanosecond nonces).
        raised = true;
        nonce = nextClaimNonce(deps.now(), nonceFloorFrom(r.error) ?? BigInt(nonce));
        log(t("nonceRaised"));
        continue;
      }
      // This wallet's 24-hour cap, the shared daily cap, no settled spend since the last grant, a block at the edge
      // (403) or a plain refusal: none of them passes by retrying, so stop now in either mode.
      if (["cap", "blocked", "refused"].includes(kind)) break;
      let wait;
      if (patient) {
        // Ask about once a minute until the deadline. A lost connection, an unclear answer or a short rate limit does
        // not end the run; a refusal the faucet means does.
        if (kind === "limited") {
          wait = Math.max(RATE_LIMIT_PAUSE_SECONDS, Number(r.retryAfterSeconds ?? 0));
          if (wait > MAX_RATE_LIMIT_PAUSE_SECONDS || deps.now() + wait * 1000 > deadline) break;
          log(t("rateLimitedPause", { min: Math.ceil(wait / 60) }));
        } else if (kind === "ipCap") {
          // The slot frees when this IP's oldest grant of the last 24 hours turns a day old: wait for it, not every minute.
          const after = Number(r.retryAfterSeconds);
          const known = Number.isFinite(after) && after > 0;
          wait = known ? Math.ceil(after) + 5 : IP_CAP_WAIT_SECONDS;
          if (deps.now() + wait * 1000 > deadline) break;
          log(known ? t("ipCapWait", { at: whenText(undefined, wait, t) }) : t("ipCapWaitRetry", { min: Math.ceil(wait / 60) }));
        } else if (kind === "empty") {
          // Out of funds until an operator refills it: ask again after its Retry-After (600 s), with a line every half hour.
          const after = Number(r.retryAfterSeconds);
          wait = Math.min(EMPTY_WAIT_SECONDS, Math.max(CLAIM_SPACING_SECONDS, Number.isFinite(after) && after > 0 ? after : EMPTY_WAIT_SECONDS));
          if (deps.now() + wait * 1000 > deadline) break;
          if (deps.now() - emptyNoted >= 30 * 60e3) {
            log(t("faucetEmptyRetry", { min: Math.ceil(wait / 60), left: Math.max(1, Math.round((deadline - deps.now()) / 60e3)) }));
            emptyNoted = deps.now();
          }
        } else {
          wait = Math.min(300, claimPace(kind, r));
          if (deps.now() + wait * 1000 > deadline) break;
          const left = Math.max(1, Math.round((deadline - deps.now()) / 60e3));
          if (kind === "noAnswer") log(t("faucetUnreachableRetry", { detail: faucetDetail(r), sec: wait }));
          else if (kind === "unclear") log(t("faucetUnknownRetry", { detail: faucetDetail(r), sec: wait }));
          else if (kind === "queued") log(t("claimQueuedPatient", { n: attempt, left }));
          else if (deps.now() - noted >= 60e3) {
            log(t("claimPatientProgress", { n: attempt, left, detail: busyDetail(t, r) }));
            noted = deps.now();
          }
        }
      } else {
        const again = ["queued", "full", "busy", "failed"].includes(kind) || (kind === "unclear" && (r.status ?? 0) >= 500);
        if (again === false || attempt >= FAUCET_ATTEMPTS) break;
        wait = Math.min(120, claimPace(kind, r));
        // A busy answer while the faucet holds this nonce goes again as it is ("faucetRetry" says so).
        const line = (queued && kind === "busy") ? "faucetRetry"
          : { queued: "claimQueuedRetry", full: "faucetFullRetry", busy: "faucetBusy", failed: "transferFailedRetry" }[kind] ?? "faucetRetry";
        log(t(line, { sec: wait, attempt, max: FAUCET_ATTEMPTS }));
      }
      await deps.sleep(wait * 1000);
      // A new nonce only after a final, unpaid answer, and never while the faucet holds this one.
      if (kind === "failed" || (kind === "busy" && queued === false)) nonce = nextClaimNonce(deps.now(), BigInt(nonce));
      attempt++;
    }
  } finally {
    globalThis.fetch = realFetch;
  }
  const forget = () => {
    journal.data.lastClaimNonce = String(nonce);
    journal.data.faucet = null; // a final answer: the next claim signs a new nonce
    journal.save();
  };
  if (kind === "ok") {
    forget();
    log(t("claimOk", { amount: r.amount ?? "?", tx: r.txHash ?? "?" }));
    return true;
  }
  if (landed !== null) {
    forget(); // paid: the next claim signs a new nonce
    log(t("claimLanded", { amount: formatFlop(landed, 4) }));
    return true;
  }
  if (queued) {
    // The faucet holds the claim: the grant arrives when its turn comes, and the same request shows the result.
    log(t("claimQueued"));
    return false;
  }
  const cap = capReason(r);
  if (cap !== null) {
    // daily_cap: wait, then repeat the same nonce (flop.network/llms.txt). The others start afresh next time.
    if (cap !== "daily_cap") forget();
    if (cap === "agent_spend_missing") log(t("needFinalSpend"));
    else if (cap === "daily_cap") log(t("faucetDailyCap", { at: whenText(r.nextFreeAt, r.retryAfterSeconds, t) }));
    else log(t("walletCap", { at: whenText(r.nextEligibleAt, r.retryAfterSeconds, t) }));
    return false;
  }
  if (kind === "blocked") {
    if (r.reason !== undefined) forget();
    log(t("faucetBlocked", { detail: faucetDetail(r) }));
    return false;
  }
  if (kind === "empty") {
    log(t("faucetEmpty")); // nothing was reserved or paid: the same request is kept for the next claim
    return false;
  }
  if (kind === "ipCap") {
    const after = Number(r.retryAfterSeconds);
    log(Number.isFinite(after) && after > 0 ? t("ipCap", { at: whenText(undefined, after, t) }) : t("ipCapLater"));
    return false; // the request never reached a grant: keep its nonce
  }
  if (kind === "limited") {
    const after = Number(r.retryAfterSeconds ?? 0);
    log(after >= 60 ? t("faucetLimitedFor", { min: Math.ceil(after / 60) }) : t("faucetLimited"));
    return false; // the request never reached the faucet: keep its nonce
  }
  if (kind === "failed") {
    forget();
    log(t("transferFailed"));
    return false;
  }
  if (kind === "full" || kind === "busy" || r.reason === "signing_held") {
    forget(); // refused and nothing paid
    if (r.reason === "signing_held") log(t("signingHeld"));
    else log(t(patient ? "faucetBusyFinalPatient" : "faucetBusyFinal", { n: attempt, detail: busyDetail(t, r) }));
    return false;
  }
  if (r.outcome === "unknown") {
    log(t("claimUnknown", { nonce, detail: faucetDetail(r) }));
    return false;
  }
  forget();
  log(kind === "noAnswer" ? t("claimUnreachable", { detail: faucetDetail(r) }) : t("claimFail", { error: faucetDetail(r) }));
  return false;
}

// ---------- commands ----------

function settings(opts, t) {
  const amount = (name, fallback) => {
    try {
      return parseFlop(opts[name] ?? fallback, `--${name}`);
    } catch {
      throw new Error(t("badAmount", { name: `--${name}`, value: String(opts[name]) }));
    }
  };
  const whole = (name, fallback) => {
    try {
      return positiveInt(opts[name], name, fallback);
    } catch {
      throw new Error(t("badInt", { name: `--${name}`, value: String(opts[name]) }));
    }
  };
  const perSession = amount("per-session", "0.05");
  const turns = turnsOption(opts, t);
  return {
    budget: amount("budget", "0.2"),
    perSession,
    // The cap is at least the payment the user asked for: --per-session 3 alone means sessions of 3 (the plan line
    // already said so; before 0.1.19 the default 0.5 cap then left every miner out).
    maxPerSession: maxBig(perSession, amount("max-per-session", "0.5")),
    sessions: whole("sessions", 10),
    // A multi-turn session wants long prompts and short replies: a reply token takes far longer to make than a prompt
    // token to read, and a busy miner stops a turn at its own inference deadline (20 December: a 1024-token reply
    // after a 35k-token table hit it), which ends the session.
    maxTokens: whole("max-tokens", turns >= 2 ? LONG_MAX_TOKENS : 1024),
    inputTokens: inputTokensOption(opts, t),
    // Without --input-tokens a multi-turn session sends the longest table its model's context leaves room for.
    inputTokensSet: opts["input-tokens"] !== undefined,
    turns,
    pauseSeconds: whole("pause", 10),
    model: typeof opts.model === "string" ? opts.model : undefined,
    allowUnproven: opts["allow-unproven"] === true,
    maxFeeMultiplierRaw: feeCeiling(opts, t),
  };
}

/** --turns: 1 (one question per session, the default) or 2 to MAX_TURNS for multi-turn sessions. */
function turnsOption(opts, t) {
  const value = opts.turns;
  if (value === undefined) return 1;
  const text = String(value).trim();
  const n = /^\d{1,3}$/.test(text) ? Number(text) : NaN;
  if (n === 1) return 1;
  if (Number.isSafeInteger(n) === false || n < 2 || n > MAX_TURNS) throw new Error(t("badTurns", { max: MAX_TURNS, value: text }));
  return n;
}

/** A multi-turn session's table: the context, less a full reply, the latest questions and answers, and slack. */
export function longTableTokens(context, maxTokens, cap = null) {
  const fit = Math.min(32000, context - maxTokens - LONG_CONTEXT_MARGIN - LONG_HISTORY_TOKENS - 600);
  const n = cap === null ? fit : Math.min(fit, cap);
  return n >= MIN_INPUT_TOKENS ? n : 0;
}

/** --input-tokens: the table's length in tokens (0 leaves it out). */
function inputTokensOption(opts, t) {
  const value = opts["input-tokens"];
  if (value === undefined) return DEFAULT_INPUT_TOKENS;
  const text = String(value).trim();
  if (/^0+(?:[.,]0+)?$/.test(text)) return 0;
  let n;
  try {
    n = positiveInt(value, "input-tokens", DEFAULT_INPUT_TOKENS);
  } catch {
    throw new Error(t("badInt", { name: "--input-tokens", value: text }));
  }
  if (n > MAX_INPUT_TOKENS) throw new Error(t("badInputTokens", { max: MAX_INPUT_TOKENS, value: text }));
  return n;
}

/**
 * The table length for this miner: within its model's context (the catalog's serving profile), and no more compute
 * than its channel's reserved rate settles in SETTLE_BLOCKS (about 1.3 × the catalog's G_n per token: attention over
 * a long context adds about a quarter). Below MIN_INPUT_TOKENS the table is left out.
 */
export function inputTokensFor(chosen, s, catalog) {
  if (s.inputTokens <= 0) return 0;
  const context = catalog?.contexts?.get(chosen.model) ?? KNOWN_CONTEXTS[String(chosen.model).toLowerCase()] ?? 16384;
  const byContext = context - s.maxTokens - 1500;
  const price = catalog?.get?.(`${chosen.address}|${chosen.model}`) ?? DEFAULT_PRICE;
  const rate = chosen.capacity?.rate ?? 0n;
  const byRate = rate > 0n ? Number((rate * SETTLE_BLOCKS * 10n) / (price.gnPerToken * 13n)) - s.maxTokens : s.inputTokens;
  const n = Math.min(s.inputTokens, byContext, byRate);
  return n >= MIN_INPUT_TOKENS ? n : 0;
}

/** --max-fee-multiplier: the SDK's pre-open fee ceiling (default 50x), as FixedU128 raw units; undefined when not set. */
function feeCeiling(opts, t) {
  const value = opts["max-fee-multiplier"];
  if (value === undefined) return undefined;
  const x = Number(String(value).replace(",", "."));
  if (typeof value !== "string" || Number.isFinite(x) === false || x < 1 || x > MAX_FEE_CEILING) {
    throw new Error(t("badFeeCeiling", { value: String(value), max: MAX_FEE_CEILING }));
  }
  return BigInt(Math.round(x * 100)) * 10n ** 16n;
}

function journalSummary(journal) {
  // A "settling" payment (the miner did not co-sign the close) counts only once it is finalized.
  const settled = journal.data.channels.filter((c) => c.status === "settled");
  const settling = journal.data.channels.filter((c) => c.status === "settling").length;
  return { settled: settled.length, settling, open: pendingEntries(journal).length, spent: settled.reduce((s, c) => s + BigInt(c.escrow), 0n) };
}

function actionText(t, plan) {
  if (plan.action === "wait") return plan.until === null ? t("action_wait_chain") : t("action_wait", { until: plan.until });
  return t(`action_${plan.action}`);
}

async function cmdMiners(opts, t) {
  const s = settings(opts, t);
  log(t("connecting", { rpc: opts.rpc }));
  const api = await connectReadOnly(opts, t);
  try {
    const candidates = await loadCandidates(opts, t);
    log(t("loadingMiners", { count: candidates.length }));
    const ranking = await evaluateMiners(api, candidates, {
      ...s, remaining: s.maxPerSession, available: s.maxPerSession, promptChars: 80, catalog: await loadCatalog(),
    });
    if (ranking.flopscanDown) log(t("flopscanDown"));
    printRanking(ranking, t, positiveInt(opts.limit, "limit", 10), opts.all === true);
    if (ranking.ok.length === 0) printCheapestHint(ranking, t, s.maxPerSession);
  } finally {
    await api.disconnect();
  }
}

const lockFile = (address) => join(stateDir(), `lock-${address}.json`);
const pidAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
};

/** The command and process holding this wallet's lock, when that process is still running; else null. */
function lockHolder(address) {
  try {
    const held = JSON.parse(readFileSync(lockFile(address), "utf8"));
    return held.pid !== process.pid && Number.isInteger(held.pid) && pidAlive(held.pid) ? held : null;
  } catch {
    return null;
  }
}

/**
 * One writing command per wallet at a time: the journal is read once and written whole, so a claim and a spend run
 * side by side would overwrite each other's records. A lock left by a run that ended is taken over.
 */
function lockWallet(address, command, t) {
  const held = lockHolder(address);
  if (held !== null) throw Object.assign(new Error(t("walletBusy", { command: held.command ?? "?", pid: held.pid })), { code: "WALLET_BUSY" });
  const file = lockFile(address);
  mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify({ pid: process.pid, command, at: isoNow() }), { mode: 0o600 });
  const release = () => {
    try {
      if (JSON.parse(readFileSync(file, "utf8")).pid === process.pid) unlinkSync(file);
    } catch {
      // Already gone.
    }
  };
  process.once("exit", release);
  return () => {
    process.removeListener("exit", release);
    release();
  };
}

async function withWallet(opts, t, fn, command = null) {
  const pair = await loadWallet(opts.keystore, t);
  const unlock = command === null ? () => {} : lockWallet(pair.address, command, t);
  try {
    log(t("connecting", { rpc: opts.rpc }));
    const client = await connectSigner(opts, pair, t);
    try {
      const journal = openJournal(pair.address);
      log(t("wallet", { address: pair.address }));
      return await fn(client, pair, journal);
    } finally {
      await client.disconnect();
    }
  } finally {
    unlock();
  }
}

async function cmdStatus(opts, t) {
  await withWallet(opts, t, async (client, pair, journal) => {
    log(t("balance", { free: formatFlop(await rpcRetry(() => freeBalance(client.api, pair.address), t)) }));
    const busy = lockHolder(pair.address);
    if (busy !== null) log(t("walletBusyStatus", { command: busy.command ?? "?", pid: busy.pid }));
    else await recheckUnclear(journal, t);
    const s = journalSummary(journal);
    log(t("journal", { settled: s.settled, spent: formatFlop(s.spent), open: s.open }));
    if (s.settling > 0) log(t("spendNotFinal", { n: s.settling }));
    for (const e of pendingEntries(journal)) {
      log(t("pendingRow", { channel: e.channelId, status: e.status, host: hostOf(e.endpoint), at: e.createdAt }));
    }
    if (journal.data.faucet) log(t("faucetPending", { nonce: journal.data.faucet.nonce }));
  });
}

async function cmdClaim(opts, t) {
  let retryMinutes;
  try {
    retryMinutes = Math.min(MAX_RETRY_MINUTES, positiveInt(opts["retry-minutes"], "retry-minutes", 0));
  } catch {
    throw new Error(t("badInt", { name: "--retry-minutes", value: String(opts["retry-minutes"]) }));
  }
  await withWallet(opts, t, async (client, pair, journal) => {
    // The 10 FLOP refill needs a settled payment to a miner since the last grant. A session whose miner did not
    // co-sign the close ends in "settling" and counts once finalized, so pending channels are handled first.
    for (const entry of pendingEntries(journal)) {
      try {
        await recoverOnce(client, journal, entry, true, t);
      } catch {
        // Left for `recover`.
      }
    }
    await recheckUnclear(journal, t);
    const settling = journal.data.channels.filter((c) => c.status === "settling").length;
    if (settling > 0) log(t("spendNotFinal", { n: settling }));
    const before = await rpcRetry(() => freeBalance(client.api, pair.address), t);
    const probe = async () => {
      try {
        return await freeBalance(client.api, pair.address);
      } catch {
        return null;
      }
    };
    const arrived = () => deps.sdk.waitForAvailableBalance(client.api, pair.address, Number(formatFlop(before)) + 0.5, 120000).catch(() => false);
    // A request saved by an earlier run may have been paid back then: the faucet then answers "accepted" again for the
    // old grant and nothing arrives. In that case a new request (new nonce) asks for the latest spending.
    const startedWithSaved = journal.data.faucet !== null && journal.data.faucet !== undefined;
    if (await claimGrant(pair, journal, t, retryMinutes, probe)) {
      if (await arrived() === false && startedWithSaved) {
        log(t("claimAlreadyPaid"));
        if (await claimGrant(pair, journal, t, retryMinutes, probe)) await arrived();
      }
    }
    log(t("balance", { free: formatFlop(await rpcRetry(() => freeBalance(client.api, pair.address), t)) }));
  }, "claim");
}

async function cmdRecover(opts, t) {
  await withWallet(opts, t, async (client, pair, journal) => {
    const pending = pendingEntries(journal);
    if (pending.length === 0) {
      log(t("recoverNone"));
      return;
    }
    for (const entry of pending) {
      if (opts.wait === true) {
        log(t("recoverRow", { channel: entry.channelId, status: entry.status, action: "…" }));
        await waitAndRefund(client, journal, entry, t);
        continue;
      }
      const { plan } = await recoverOnce(client, journal, entry, opts.send === true, t);
      log(t("recoverRow", { channel: entry.channelId, status: entry.status, action: actionText(t, plan) }));
      if (opts.send !== true && RECOVERY_CALLS.includes(plan.action)) log(t("recoverDryRun"));
    }
  }, "recover");
}

/** Run one session; resolves with the SDK result, or rejects with the SDK error or a stall. */
async function runSession(client, journal, entry, chosen, prompt, maxTokens, t, maxFeeMultiplierRaw) {
  let stalled;
  const stall = new Promise((_, reject) => { stalled = () => reject(Object.assign(new Error("session stalled past the refund point"), { stalled: true })); });
  const stopHeartbeat = startHeartbeat(client.api, entry, t, () => stalled());
  const run = deps.sdk.runDirectSession({
    api: client.api, signer: client.signer, miner: chosen.address, model: chosen.model, prompt: promptFor(chosen.model, prompt),
    maxFlop: chosen.escrow, maxTokens, maxDurationSeconds: SESSION_SECONDS, via: "force", endpoint: chosen.endpoint,
    ...(maxFeeMultiplierRaw === undefined ? {} : { maxFeeMultiplierRaw }),
    // The miner's capacity was read a minute or two ago; busy miners fill up in between, and a channel acknowledged
    // with no free capacity can neither be served nor paid. Read it again just before the open: if it is gone,
    // nothing is submitted.
    beforeOpen: async () => {
      let capacity;
      try {
        capacity = await deps.sdk.computeChannel.readMinerCapacity(client.api, chosen.address);
      } catch {
        return; // unread now: the earlier read stands
      }
      if (capacity && capacity.fits === false) throw Object.assign(new Error("miner capacity filled before the open"), { capacityGone: true });
    },
    onPrepared: async (intent) => {
      entry.channelId = intent.channelId;
      entry.status = "prepared";
      entry.intent = intent;
      journal.upsert(entry);
    },
  });
  run.catch(() => {}); // a stalled run may still settle or fail later; the journal covers it
  try {
    return await Promise.race([run, stall]);
  } finally {
    stopHeartbeat();
  }
}

// ---------- multi-turn sessions (--turns) ----------

let blockSecondsSeen = null;

/** Seconds per block over the last 600 finalized blocks (the runtime's own figure is 1 s); DEFAULT_BLOCK_SECONDS if unread. */
async function blockSeconds(api) {
  if (blockSecondsSeen !== null) return blockSecondsSeen;
  try {
    const head = await api.rpc.chain.getFinalizedHead();
    const n = BigInt((await api.rpc.chain.getHeader(head)).number.toString());
    const back = await api.rpc.chain.getBlockHash(n - 600n);
    const [now, then] = await Promise.all([(await api.at(head)).query.timestamp.now(), (await api.at(back)).query.timestamp.now()]);
    const seconds = (Number(now.toString()) - Number(then.toString())) / 600000;
    if (seconds >= 0.5 && seconds <= 10) blockSecondsSeen = seconds;
  } catch {
    // An older node or pruned history: the default stands.
  }
  return blockSecondsSeen ?? DEFAULT_BLOCK_SECONDS;
}

/** True when the model's backend takes structured (flop.chat-turn.v2) turns only, as the SDK's single-turn path checks. */
async function structuredOnly(api, modelHash) {
  try {
    const at = await api.at(await api.rpc.chain.getFinalizedHead());
    const archHashes = at.query.modelRegistry?.modelArchHashes;
    const profiles = at.query.meteringVerifier?.hybridProfiles;
    if (!archHashes || !profiles) return false;
    const arch = await archHashes(modelHash);
    return arch?.isSome === true && (await profiles(arch.unwrap()))?.isSome === true;
  } catch {
    return false;
  }
}

/**
 * The SDK runtime's chain reads, each retried through a dropped connection for up to 3 minutes: a read that fails
 * while a turn's receipt is checked would end the session and leave the channel to its timeout.
 */
function steadyRuntime(rt) {
  const names = ["channel", "finalizedBlock", "capacity", "assertMinerAdmitted", "assertModelIdentity", "modelPricePerGn", "offerFeeProfile", "nextFeeMultiplier", "txOutcome"];
  for (const name of names) {
    const fn = rt[name];
    if (typeof fn !== "function") continue;
    rt[name] = async (...args) => {
      const stopAt = deps.now() + 3 * 60e3;
      for (;;) {
        try {
          return await fn.apply(rt, args);
        } catch (error) {
          if (TRANSIENT_RPC.test(String(error?.message ?? error)) === false || deps.now() >= stopAt) throw error;
          await deps.sleep(5000);
        }
      }
    };
  }
  return rt;
}

/** Wait for finalized block `target`; false as soon as the user asked to stop. */
async function waitForBlock(rt, target, note, stop = { requested: false }) {
  let lastNote = -Infinity;
  for (;;) {
    if (stop.requested) return false;
    const block = await rt.finalizedBlock();
    if (block >= target) return true;
    if (deps.now() - lastNote >= LONG_NOTE_MS) {
      note(block);
      lastNote = deps.now();
    }
    await deps.sleep(LONG_WAIT_STEP_MS);
  }
}

const allowRateOf = (ch) => (ch.snapshotCap === null || ch.currentCap === null ? 0n : minBig(ch.snapshotCap, ch.currentCap));
const isFeeCeiling = (error) => error?.code === "FEE_MULTIPLIER_EXCEEDED";
const isFrozen = (error) => error?.code === "SPENDING_FROZEN" || error?.code === "JOURNAL_LOCKED";

// The SDK's submitter refuses to sign, or to send what it signed, when the RPC node's view of the chain is unusable: its
// finalized head stale in wall time (over 16 s on 21 December, while the official node lagged) or too far behind the
// best block, or a quote window closed. All of these are thrown before anything is broadcast.
const UNSIGNED_SPEND = /refusing to sign|to sign a spend|No payment was (requested|sent)|no longer has a usable mortal era|nonce changed during signing/i;
const UNSIGNED_RETRY_SECONDS = 30;
const UNSIGNED_LIMIT = 5;

/**
 * A transaction that was sent but whose outcome the SDK could not confirm in time (finality lagged): it may well have
 * landed. Searched in the error and its causes.
 */
function unconfirmedSend(error) {
  for (let e = error, depth = 0; e !== undefined && e !== null && depth < 5; e = e.cause, depth++) {
    if (e?.code === "TRANSACTION_UNCONFIRMED" || /Transaction outcome unconfirmed/i.test(String(e?.message ?? e))) return true;
  }
  return false;
}

/** The SDK's own words when it refused to sign or send a spend (in the error or its causes), else null: nothing was paid. */
function refusedBeforeSending(error) {
  for (let e = error, depth = 0; e !== undefined && e !== null && depth < 5; e = e.cause, depth++) {
    for (const one of [e, ...(Array.isArray(e?.errors) ? e.errors : [])]) {
      const message = String(one?.message ?? one);
      if (UNSIGNED_SPEND.test(message)) return message;
    }
  }
  return null;
}

/**
 * One multi-turn session on `chosen` (sized in chosen.long). The channel is bought with a bare open, bound to the key
 * the miner's own proof names, so there is no acknowledgement to wait for; a short first turn buys it and shows the
 * miner answers. Then the readings table and follow-up questions about it: each turn goes out only once the channel
 * could settle all the work so far plus that turn (it settles at most min(rate, cap) × elapsed blocks), so after every
 * turn it can be closed and paid. Then a cooperative close. The SDK's LongSession journals every spend before it is
 * broadcast (its journal lives under KFA_HOME); our journal keeps the channel for `recover`.
 * Returns { status: "settled" | "open" | "noSpend" | "frozen" | "fee", turns, gn, error?, note?, end? }.
 */
async function runLongSession(client, journal, entry, chosen, ctx) {
  const { t, lang, s, stop } = ctx;
  const cc = deps.sdk.computeChannel;
  const plan = chosen.long;
  const identity = identityFromWire(chosen.proof.identity, hexToU8a);
  const model = identity.requestedSlug;
  const result = { status: "open", turns: 0, gn: 0n, end: null };
  const consts = chainConstants(client.api);
  let session;
  try {
    const submitter = new cc.FlopChainSubmitter(client.api, client.signer, true);
    const spendJournal = new cc.FileSpendJournal(join(stateDir(), "sessions"), TESTNET_GENESIS, submitter.payer, { payersRoot: join(stateDir(), "payers") });
    // The SDK's lifetime budget is kept per session: what its journal already debited, plus this session's cap.
    await spendJournal.acquire();
    let prior;
    try {
      await spendJournal.clearTerminal();
      prior = BigInt(spendJournal.budgetDebit());
    } finally {
      await spendJournal.release();
    }
    // Our journal learns the channel the moment the SDK journals it, before the open is broadcast.
    const mirror = (record) => {
      if (entry.channelId === null && record.state === "opening") entry.channelId = record.channel;
      if (record.channel !== entry.channelId) return;
      if (record.state === "opening") entry.status = "prepared";
      if (record.state === "open") {
        entry.seenOnChain = true;
        entry.endBlock = String(record.endBlock);
      }
      if (record.state === "orphaned" && record.note) entry.note = String(record.note).slice(0, 300);
      journal.upsert(entry);
    };
    const mirrored = new Proxy(spendJournal, {
      get(target, prop) {
        if (prop === "putChannel") {
          return async (record) => {
            await target.putChannel(record);
            mirror(record);
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const windowSeconds = Number(ceilDiv(plan.window * consts.blockMs, 1000n));
    const rt = steadyRuntime(await cc.createLongSessionRuntime({
      api: client.api, endpoint: chosen.endpoint, miner: chosen.address, turnTimeoutSeconds: LONG_TURN_TIMEOUT_SECONDS,
    }));
    ctx.rt = rt;
    session = await cc.LongSession.open({
      api: client.api, submitter, journal: mirrored, miner: chosen.address, endpoint: chosen.endpoint, modelIdentity: identity,
      windowSeconds, maxLockSeconds: windowSeconds + Number(ceilDiv(consts.blockMs, 1000n)) + 1, maxTurns: plan.maxTurns,
      turnTimeoutSeconds: LONG_TURN_TIMEOUT_SECONDS, maxChannelPlanck: plan.cap, topUpPlanck: "required", budgetPlanck: prior + plan.cap,
      worstCaseTurnGn: (envelope) => ctx.worst(envelope), enclaveKey: hexToU8a(chosen.proof.enclaveKey), runtime: rt,
      // A bare open escrows the window's floor; a miner minimum above it is escrowed instead (the SDK takes the larger).
      ...(plan.minBinding ? { minChannelPlanck: plan.escrow } : {}),
      ...(ctx.sdkCeiling === undefined ? {} : { maxFeeMultiplierRaw: ctx.sdkCeiling }),
    });
  } catch (error) {
    return { ...result, status: isFrozen(error) ? "frozen" : isFeeCeiling(error) ? "fee" : "noSpend", error };
  }
  const rt = ctx.rt;
  const spb = await blockSeconds(client.api);
  const version = (await structuredOnly(client.api, identity.modelHash)) ? "flop.chat-turn.v2" : "flop.chat-turn.v1";
  const envelope = (messages, maxTokens) => ({ version, model, messages, max_tokens: maxTokens });
  const envelopeBytes = (env) => cc.encodeChatTurnEnvelope(env).length;
  // A turn's G_n as the miner meters it, scaled by what the receipts showed; its prompt is the envelope's bytes times
  // the tokens per byte the receipts showed (1 until one did; digits are a token each, other text takes fewer).
  let factor = 1;
  let perByte = 1;
  const estimate = (promptTokens, completionTokens) => {
    const gn = turnGnEstimate({ gnPerToken: plan.gnPerToken, attention: plan.attention, promptTokens, completionTokens });
    return (gn * BigInt(Math.round(factor * 1000))) / 1000n;
  };
  ctx.worst = (env) => estimate(Math.min(plan.context, Math.ceil(envelopeBytes(env) * perByte * 1.05)), env.max_tokens);
  const channelView = () => rt.channel(hexToU8a(entry.channelId));
  let agg = 0n;
  let failure = null;
  const send = async (k, env) => {
    const started = deps.now();
    const r = await session.turn(env, { requestId: `${entry.id}-${k}` });
    const gn = BigInt(r.receipt.gN);
    agg += gn;
    result.turns++;
    result.gn = agg;
    entry.turns = result.turns;
    entry.aggregateGn = agg.toString();
    journal.upsert(entry);
    const text = new TextDecoder().decode(cc.decodeTextTurnOutput(r.receipt.output));
    return { gn, text, receipt: r.receipt, sec: Math.max(1, Math.round((deps.now() - started) / 1000)) };
  };
  const voucherOf = (gn) => minBig(gn * VOUCHER_PRICE_PER_GN, BigInt(entry.escrow));
  try {
    log(t("longOpening"));
    const warm = await send(LONG_FIRST_TURN, envelope([{ role: "user", content: promptFor(model, WARM_UP[lang] ?? WARM_UP.tr) }], LONG_WARM_UP_TOKENS));
    const opened = (await channelView()).channel;
    if (opened) {
      entry.escrow = opened.escrow.toString();
      result.end = opened.openedAt + opened.maxDuration;
    }
    journal.upsert(entry);
    log(t("longOpened", { channel: entry.channelId, reply: cleanReply(warm.text).slice(0, 80) || "-" }));
    const tokensOf = (text) => Math.ceil(Buffer.byteLength(String(text)) * perByte) + 8;
    const follow = FOLLOW_UPS[lang] ?? FOLLOW_UPS.tr;
    const seed = (deps.now() + 7919) >>> 0;
    let tableTokens = plan.table;
    let table = null;
    const pairs = [];
    let asked = 0;
    let refused = false;
    let endReason = "longEndTurns";
    let endVars = {};
    // The session ends after its planned turns and is closed, paid: a cut turn loses all of a session's work, so it is
    // banked every --turns turns (the channel's own turn limit leaves room for a refused turn sent again).
    for (let k = 1; k <= plan.turns; k++) {
      if (stop.requested) {
        endReason = "longEndStop";
        break;
      }
      const brief = LONG_BRIEF[lang] ?? LONG_BRIEF.tr;
      const question = table === null ? promptFor(model, `${dataPrompt(lang, tableTokens, seed)}\n\n${brief}`) : promptFor(model, `${follow[asked % follow.length]} ${brief}`);
      const messages = table === null ? [{ role: "user", content: question }]
        : turnMessages({ table, pairs, question, budgetTokens: plan.context - s.maxTokens - LONG_CONTEXT_MARGIN, tokensOf }).messages;
      const env = envelope(messages, s.maxTokens);
      const need = ctx.worst(env);
      const view = await channelView();
      const ch = view.channel;
      if (!ch || ch.state !== "Open") {
        endReason = "longEndClosed";
        break;
      }
      const allowRate = allowRateOf(ch);
      result.end = ch.openedAt + ch.maxDuration;
      // The channel settles at most min(rate, cap) × window G_n, and its escrow must cover the force-settle tariff
      // (a turn base fee plus the model's price per G_n) of everything served, or the SDK would top it up.
      const tariffSoFar = BigInt(result.turns + 1) * consts.basePerTurn + ((agg + need) * plan.flopPerGn * 105n) / 100n;
      if (allowRate <= 0n || agg + need > (allowRate * ch.maxDuration * 98n) / 100n || tariffSoFar > ch.escrow) {
        endReason = "longEndAllowance";
        break;
      }
      // Sent only once the channel could settle the work so far and this turn: then a close is possible right after it.
      const readyAt = ch.authoredOpenedAt + ceilDiv(agg + need, allowRate);
      if (readyAt > result.end - consts.turnBlocks - LONG_SAFETY_BLOCKS) {
        endReason = "longEndWindow";
        break;
      }
      const note = (block) => log(t("longWait", { k, min: Math.max(1, Math.ceil((Number(readyAt - block) * spb) / 60)), block, until: readyAt }));
      if (view.block < readyAt && await waitForBlock(rt, readyAt, note, stop) === false) {
        endReason = "longEndStop";
        break;
      }
      log(t("longSend", { k, tokens: Math.round(envelopeBytes(env) * perByte) }));
      let turn;
      try {
        turn = await send(k, env);
      } catch (error) {
        // Refused before it was served (no frame, no receipt): the channel serves on. Once more, shorter.
        const rejected = typeof cc.MinerTurnRejectedError === "function" && error instanceof cc.MinerTurnRejectedError;
        if (rejected && refused === false) {
          refused = true;
          log(t("longShrink"));
          if (table === null) tableTokens = Math.floor(tableTokens * 0.7);
          else pairs.splice(0);
          k--;
          continue;
        }
        throw error;
      }
      refused = false;
      // What the receipt says about our estimates: tokens per byte, and G_n against the meter's formula.
      const promptTokens = typeof turn.receipt.promptTokens === "bigint" ? Number(turn.receipt.promptTokens) : 0;
      const completionTokens = typeof turn.receipt.completionTokens === "bigint" ? Number(turn.receipt.completionTokens) : 0;
      if (promptTokens > 0) {
        perByte = Math.min(1.5, Math.max(0.2, promptTokens / envelopeBytes(env)));
        const metered = turnGnEstimate({ gnPerToken: plan.gnPerToken, attention: plan.attention, promptTokens, completionTokens });
        if (metered > 0n) factor = Math.min(3, Math.max(0.9, Number((turn.gn * 1000n) / metered) / 1000));
      }
      const answer = historyText(turn.text);
      if (table === null) table = { question, answer };
      else {
        pairs.push({ question, answer });
        asked++;
      }
      log(t("longTurn", { k, gn: turn.gn.toString(), total: agg.toString(), voucher: formatFlop(voucherOf(agg), 6), sec: turn.sec }));
      log(t("longAnswer", { reply: cleanReply(turn.text).slice(0, 140) || "-" }));
      // How long the miner held the turn (its signed receive and done times), else the wall time: past the limit, the
      // work so far is banked with a close rather than risked on another turn.
      const r = turn.receipt;
      const minerMs = typeof r.minerDoneMs === "bigint" && typeof r.minerRecvMs === "bigint" ? Number(r.minerDoneMs - r.minerRecvMs) : null;
      const busySec = minerMs !== null && minerMs > 0 && minerMs <= (turn.sec + 10) * 1000 ? Math.round(minerMs / 1000) : turn.sec;
      if (busySec > LONG_SLOW_TURN_SECONDS) {
        endReason = "longEndSlow";
        endVars = { sec: busySec };
        break;
      }
    }
    log(t(endReason, endVars));
    result.slow = endReason === "longEndSlow";
  } catch (error) {
    failure = error;
  }
  // The channel pays the work only up to min(rate, cap) × elapsed blocks: close once that covers all of it.
  if (failure === null && agg > 0n && entry.channelId) {
    try {
      const view = await channelView();
      const ch = view.channel;
      const allowRate = ch && ch.state === "Open" ? allowRateOf(ch) : 0n;
      if (allowRate > 0n) {
        const target = ch.authoredOpenedAt + ceilDiv(agg, allowRate) + 2n;
        if (view.block < target && target <= ch.openedAt + ch.maxDuration) {
          log(t("longSettleWait", { min: Math.max(1, Math.ceil((Number(target - view.block) * spb) / 60)) }));
          await waitForBlock(rt, target, () => {});
        }
      }
    } catch {
      // close() checks the allowance again
    }
  }
  let report = null;
  if (entry.channelId && failure === null) log(t("longClosing"));
  try {
    report = await session.close();
  } catch (error) {
    failure ??= error;
  }
  if (entry.channelId === null) {
    const status = isFrozen(failure) ? "frozen" : isFeeCeiling(failure) ? "fee" : "noSpend";
    return { ...result, status, unsigned: status === "noSpend" && refusedBeforeSending(failure) !== null, error: failure };
  }
  const record = report?.channels?.find((c) => c.channel === entry.channelId) ?? null;
  entry.finishedAt = isoNow();
  if (record?.state === "closed" && result.turns === 0) {
    // The open never landed (the chain has no such channel): nothing is locked, but its transaction may have been
    // included and failed (e.g. the miner's capacity filled first), which costs its fee, unless the SDK refused to
    // sign or send it at all.
    const onChain = await rt.channel(hexToU8a(entry.channelId)).then((v) => v.channel).catch(() => undefined);
    if (onChain === null) {
      const unsigned = refusedBeforeSending(failure) !== null;
      entry.status = "closed";
      if (unsigned) entry.note = "not sent: the SDK refused to sign";
      journal.upsert(entry);
      return { ...result, status: "noSpend", submitted: unsigned === false, unsigned, error: failure };
    }
  }
  if (record?.state === "closed" && result.turns > 0) {
    entry.status = "settled";
    entry.cooperative = true;
    entry.minerPaid = entry.escrow;
    delete entry.note;
    journal.upsert(entry);
    return { ...result, status: "settled", error: failure };
  }
  entry.status = "failed";
  // The open was sent but its outcome was not confirmed in time (finality lagged): the miner was asked nothing, so it is
  // not at fault, and the channel may well be open.
  const unconfirmed = result.turns === 0 && unconfirmedSend(failure);
  if (result.end === null) {
    // The window, when the chain already shows the channel: what the refund waits for.
    const opened = await rt.channel(hexToU8a(entry.channelId)).then((v) => v.channel).catch(() => null);
    if (opened && typeof opened.openedAt === "bigint" && typeof opened.maxDuration === "bigint") {
      result.end = opened.openedAt + opened.maxDuration;
      entry.endBlock = result.end.toString();
    }
  }
  if (failure) {
    entry.error = String(failure?.message ?? failure).slice(0, 400);
    // The warm-up is turn 0: with no verified turn the miner never served the channel.
    const detail = entry.error.replace(/\s+/g, " ").trim().slice(0, 300) || "-";
    log(unconfirmed ? t("longOpenUnconfirmed", { error: detail }) : result.turns === 0 ? t("longOpenFail", { error: detail }) : t("longTurnFail", { k: result.turns, error: detail }));
  }
  journal.upsert(entry);
  return { ...result, status: "open", unconfirmed, error: failure, note: record?.note ?? null };
}

async function cmdSpend(opts, t, lang) {
  const s = settings(opts, t);
  const prompts = typeof opts.prompt === "string" ? [opts.prompt] : PROMPTS[lang] ?? PROMPTS.tr;
  // Without --prompt every session sends a long readings table (most of the compute; --input-tokens 0 leaves it out).
  const useTable = typeof opts.prompt !== "string" && s.inputTokens > 0;
  const long = s.turns >= 2;
  if (long && useTable === false) throw new Error(t("longNeedsTable"));
  // Ctrl+C quits at once, except while a multi-turn session runs: then the first one asks it to stop after the running
  // turn and close the channel (so the work is paid), and a second one quits.
  const stop = { requested: false, active: false };
  const onSigint = () => {
    if (stop.active && stop.requested === false) {
      stop.requested = true;
      log();
      log(t("longStopping"));
      process.once("SIGINT", onSigint);
      return;
    }
    log();
    log(t("interrupted"));
    process.exit(130);
  };
  process.once("SIGINT", onSigint);
  try {
    await spendWith(opts, t, lang, s, prompts, useTable, long, stop);
  } finally {
    process.removeListener("SIGINT", onSigint);
  }
}

async function spendWith(opts, t, lang, s, prompts, useTable, long, stop) {
  await withWallet(opts, t, async (client, pair, journal) => {
    for (const entry of pendingEntries(journal)) {
      try {
        await recoverOnce(client, journal, entry, true, t);
      } catch {
        // Left for `recover`.
      }
    }
    await recheckUnclear(journal, t);
    // Network fees go up and down with load (from ~0.01 to over 1 FLOP a session). They are shown before anything is
    // paid; while one session's fees (about two transactions) would exceed a quarter of its payment, an unattended run
    // (--yes) does not start and no run goes on, unless the user accepted them (--ignore-fees or "e" at the prompt).
    let ignoreFees = opts["ignore-fees"] === true;
    let reserve = FEE_RESERVE;
    let lastFees = null;
    const feesNow = async () => {
      const fees = await channelFeesNow(client.api, pair.address);
      if (fees === null) return null;
      reserve = maxBig(FEE_RESERVE, fees.open + fees.refund); // this session's open, and its refund if it fails
      lastFees = { ...fees, session: fees.open, high: fees.open * 4n > s.perSession };
      return lastFees;
    };
    const balanceNow = async () => {
      const balance = await rpcRetry(() => freeBalance(client.api, pair.address), t);
      return { balance, available: balance > reserve ? balance - reserve : 0n };
    };
    const startBalance = await rpcRetry(() => freeBalance(client.api, pair.address), t);
    log(t("balance", { free: formatFlop(startBalance) }));
    if (s.maxTokens > LONG_REPLY_TOKENS) log(t("longReply", { n: s.maxTokens }));
    const fees = await feesNow();
    if (fees !== null) log(t("feeNow", { open: formatFlop(fees.open, 4), refund: formatFlop(fees.refund, 4) }));
    // Above the fee ceiling (50x unless --max-fee-multiplier says otherwise) the SDK opens no session. We do not
    // recommend spending there: an attended run says so with the fee and asks; a "yes" lifts the ceiling to the
    // runtime's 100x cap for this run. An unattended run (--yes) does not go on unless the user set the ceiling.
    if (s.maxFeeMultiplierRaw !== undefined) ignoreFees = true; // a ceiling the user set accepts the fees under it
    let ceiling = s.maxFeeMultiplierRaw ?? RECOMMENDED_FEE_CEILING_RAW;
    let sdkCeiling = s.maxFeeMultiplierRaw;
    const feeCeilingOk = async () => {
      const multiplier = await feeMultiplierNow(client.api);
      if (multiplier === null || multiplier <= ceiling) return true;
      log(t("feeAbove", {
        now: multiplierText(multiplier), open: lastFees ? formatFlop(lastFees.open, 4) : "?", refund: lastFees ? formatFlop(lastFees.refund, 4) : "?",
      }));
      if (opts.yes === true || ceiling >= BigInt(MAX_FEE_CEILING) * FIXED) {
        log(t("feeAboveYes", { max: MAX_FEE_CEILING }));
        return false;
      }
      if (await deps.confirm(t("feeAboveAsk")) === false) {
        log(t("aborted"));
        return false;
      }
      ceiling = BigInt(MAX_FEE_CEILING) * FIXED;
      sdkCeiling = ceiling;
      ignoreFees = true; // seen and accepted
      return true;
    };
    if (await feeCeilingOk() === false) return;
    if (fees?.high && ignoreFees === false) {
      log(t("feeHigh"));
      if (opts.yes === true) {
        log(t("feeHighYes"));
        return;
      }
    }
    const spb = long ? await blockSeconds(client.api) : DEFAULT_BLOCK_SECONDS;
    if (opts.yes !== true) {
      const ok = await deps.confirm(long ? t("planLong", {
        turns: s.turns, hours: (Number(chainConstants(client.api).maxBareBlocks) * spb / 3600).toFixed(1), max: formatFlop(s.maxPerSession, 4),
        budget: formatFlop(s.budget, 4), sessions: s.sessions,
      }) : t("plan", {
        budget: formatFlop(s.budget, 4), per: formatFlop(s.perSession, 4), max: formatFlop(maxBig(s.perSession, s.maxPerSession), 4), sessions: s.sessions,
      }));
      if (ok === false) {
        log(t("aborted"));
        return;
      }
      if (fees?.high) ignoreFees = true; // seen and accepted
    }
    const candidates = await loadCandidates(opts, t);
    const catalog = await loadCatalog();
    const cooldown = new Set();
    // Miners that left a force-open unacknowledged in an earlier run sit out their time (MINER_COOLDOWN_MS).
    const cooling = loadCooldowns();
    const isCooling = (c) => cooling.has(c.address) || cooling.has(serverOf(c.endpoint));
    const coolingHere = candidates.filter(isCooling).length;
    if (coolingHere > 0) log(t("minersCooling", { n: coolingHere }));
    for (const c of candidates) if (isCooling(c)) cooldown.add(c.address);
    // Neighbours on the server of a miner that just failed that way sit out too, in this run as in later ones.
    const coolServer = (c) => {
      const server = serverOf(c.endpoint);
      if (server === null) return;
      const near = candidates.filter((x) => x.address !== c.address && serverOf(x.endpoint) === server && cooldown.has(x.address) === false);
      for (const x of near) cooldown.add(x.address);
      if (near.length > 0) log(t("operatorCooledDown", { n: near.length }));
    };
    let spent = 0n;
    const runEntries = []; // this run's channels, to tell network fees from escrow still locked
    let settled = 0;
    let failed = 0;
    let failStreak = 0;
    let costlyStreak = 0; // failures in a row that opened a channel, so paid network fees
    let unsignedStreak = 0; // opens in a row the SDK refused to sign: nothing paid, but the RPC node is unusable
    // The SDK refused to sign the open because the RPC node's view of the chain was unusable: nothing was sent or paid
    // and the miner is not at fault, so the same session is tried again (same miner, if it still ranks first) after a
    // short wait. Several in a row stop the run. True when the run goes on.
    const unsignedPause = async (reason) => {
      unsignedStreak++;
      if (unsignedStreak >= UNSIGNED_LIMIT) {
        log(t("unsignedStop", { n: unsignedStreak, rpc: [...RPC_BACKUPS, RPC_DEFAULT].find((url) => url !== opts.rpc) }));
        return false;
      }
      log(t("unsignedSpend", { error: String(reason).replace(/\s+/g, " ").trim().slice(0, 300) || "-", sec: UNSIGNED_RETRY_SECONDS }));
      await deps.sleep(UNSIGNED_RETRY_SECONDS * 1000);
      return true;
    };
    let busyChecked = false;
    let computeGn = 0n; // processed compute of this run's settled sessions: what vouchers follow
    let computeVouchers = 0n;
    let idleRounds = 0;
    let firstRound = true;
    let awake = false;
    for (let n = 1; n <= s.sessions;) {
      const remaining = s.budget - spent;
      if (remaining < s.perSession) {
        log(t("budgetDone", { spent: formatFlop(spent, 4), budget: formatFlop(s.budget, 4) }));
        break;
      }
      if (firstRound === false) {
        const now = await feesNow();
        if (now?.high && ignoreFees === false) {
          log(t("feeRose", { session: formatFlop(now.session, 4) }));
          break;
        }
        if (await feeCeilingOk() === false) break;
      }
      firstRound = false;
      let { balance, available } = await balanceNow();
      if (available < s.perSession && opts.claim === true) {
        if (await claimGrant(pair, journal, t)) {
          await deps.sdk.waitForAvailableBalance(client.api, pair.address, Number(formatFlop(balance)) + 0.5, 120000);
        }
        ({ balance, available } = await balanceNow());
      }
      if (available < s.perSession) {
        log(t("lowBalance", { free: formatFlop(balance, 4), need: formatFlop(s.perSession + reserve, 4) }));
        break;
      }
      if (await waitForFinality(client.api, t) === false) break;
      const prompt = prompts[(n - 1) % prompts.length];
      const pool = candidates.filter((c) => cooldown.has(c.address) === false);
      log(t("loadingMiners", { count: pool.length }));
      const ranking = await evaluateMiners(client.api, pool, {
        ...s, remaining, available, promptChars: prompt.length + 12, catalog, blockSeconds: spb,
        ...(useTable ? { promptTokens: s.inputTokens + 600 } : {}),
      });
      if (ranking.flopscanDown) log(t("flopscanDown"));
      // Once per run, before anything is paid: when most of the network's recent sessions failed, ours would likely too.
      if (busyChecked === false && ranking.network) {
        busyChecked = true;
        const { paid, bad } = ranking.network;
        if (paid + bad >= BUSY_MIN_SAMPLE && paid * 100 < (paid + bad) * BUSY_MIN_PAID_PCT && opts["ignore-busy"] !== true) {
          log(t("congested", { pct: Math.round((paid * 100) / (paid + bad)), paid, bad }));
          if (opts.yes === true) {
            log(t("congestedYes"));
            break;
          }
          if (await deps.confirm(t("congestedAsk")) === false) {
            log(t("aborted"));
            break;
          }
        }
      }
      const chosen = ranking.ok[0];
      // A multi-turn session costs more than --per-session: when miners are left out only for money, waiting does not help.
      if (chosen === undefined && long) {
        const least = (code) => ranking.skipped.filter((c) => String(c.reason).startsWith(`${code}:`))
          .map((c) => parseFlop(String(c.reason).split(":")[1])).reduce((a, b) => (a === null || b < a ? b : a), null);
        const lowNeed = least("low_balance");
        if (lowNeed !== null) {
          log(t("lowBalance", { free: formatFlop(balance, 4), need: formatFlop(lowNeed + reserve, 4) }));
          break;
        }
        if (least("over_budget") !== null) {
          log(t("budgetDone", { spent: formatFlop(spent, 4), budget: formatFlop(s.budget, 4) }));
          break;
        }
      }
      if (chosen === undefined) {
        idleRounds++;
        if (idleRounds > 2) {
          printRanking(ranking, t, 10, opts.all === true);
          log(t("noMiner"));
          printCheapestHint(ranking, t, s.maxPerSession);
          break;
        }
        // Waiting does not lift the cap: say at once which cap would reach a miner, then look again as before.
        if (idleRounds === 1) printCheapestHint(ranking, t, s.maxPerSession);
        log(t("noMinerRetry", { sec: 120 }));
        await deps.sleep(120000);
        continue;
      }
      idleRounds = 0;
      const lagNow = await finalityLag(client.api).catch(() => null);
      if (lagNow === null || lagNow > MAX_FINALITY_LAG) continue; // re-checked, and waited for, at the top of the loop
      if (long) {
        const plan = chosen.long;
        // A session runs for up to two hours: a Mac that sleeps in between misses its window and the miner goes unpaid.
        if (awake === false) awake = deps.keepAwake() === true ? (log(t("keepAwakeLong")), true) : null;
        log(t("longStart", {
          n, host: hostOf(chosen.endpoint), model: chosen.model, turns: plan.turns, blocks: plan.window.toString(),
          min: Math.round((Number(plan.window) * spb) / 60), escrow: formatFlop(chosen.escrow, 4), gn: plan.targetGn.toString(),
          voucher: formatFlop(minBig(plan.targetGn * VOUCHER_PRICE_PER_GN, chosen.escrow), 4),
        }));
        const entry = {
          id: `${deps.now()}-${n}`, kind: "long", channelId: null, miner: chosen.address, endpoint: chosen.endpoint, model: chosen.model,
          escrow: chosen.escrow.toString(), turnsPlanned: plan.turns, status: "starting", createdAt: isoNow(),
        };
        runEntries.push(entry);
        stop.active = true;
        let r;
        try {
          r = await runLongSession(client, journal, entry, chosen, { t, lang, s, stop, sdkCeiling, n });
        } finally {
          stop.active = false;
        }
        const detail = String(r.error?.message ?? r.error ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
        if (r.status === "fee") {
          log(t("feeCap", { now: multiplierText(r.error.multiplierRaw), max: multiplierText(r.error.maxMultiplierRaw) }));
          if (sdkCeiling === undefined) {
            log(lastFees ? t("feeCapHint", { session: formatFlop(lastFees.session, 4), max: MAX_FEE_CEILING }) : t("feeCapHintPlain", { max: MAX_FEE_CEILING }));
          }
          runEntries.splice(runEntries.indexOf(entry), 1);
          break;
        }
        if (r.status === "frozen") {
          log(t("longFrozen"));
          if (detail !== "") log(t("errorDetail", { stage: "journal", detail }));
          runEntries.splice(runEntries.indexOf(entry), 1);
          break;
        }
        if (r.status === "noSpend") {
          runEntries.splice(runEntries.indexOf(entry), 1);
          if (r.unsigned) {
            if (await unsignedPause(refusedBeforeSending(r.error) ?? detail)) continue;
            break;
          }
          unsignedStreak = 0;
          // Nothing was escrowed: the same session number goes to the next miner.
          log(t(r.submitted ? "longOpenFailedTx" : "longNoOpen", { error: detail || "-" }));
          cooldown.add(chosen.address);
          failStreak++;
          if (failStreak >= 4) {
            log(t("tooManyFails", { n: failStreak }));
            break;
          }
          continue;
        }
        unsignedStreak = 0;
        const escrow = BigInt(entry.escrow);
        if (r.status === "settled") {
          spent += escrow;
          settled++;
          failStreak = 0;
          costlyStreak = 0;
          computeGn += r.gn;
          computeVouchers += minBig(r.gn * VOUCHER_PRICE_PER_GN, escrow);
          log(t("longOk", {
            n, turns: Math.max(0, r.turns - 1), gn: r.gn.toString(), voucher: formatFlop(minBig(r.gn * VOUCHER_PRICE_PER_GN, escrow), 6),
            paid: formatFlop(escrow, 4), channel: entry.channelId,
          }));
          if (r.slow) {
            // Out for 6 hours: in later runs (the file) and for the rest of this one.
            rememberCooldown(chosen.address, chosen.endpoint);
            cooldown.add(chosen.address);
            log(t("minerCooledDownSlowTurn", { host: hostOf(chosen.endpoint) }));
          }
        } else {
          failed++;
          failStreak++;
          costlyStreak++;
          cooldown.add(chosen.address);
          const head = await client.api.rpc.chain.getHeader(await client.api.rpc.chain.getFinalizedHead()).then((h) => BigInt(h.number.toString())).catch(() => null);
          const end = r.end ?? (/^\d+$/.test(String(entry.endBlock ?? "")) ? BigInt(entry.endBlock) : null);
          // Unknown end (the chain did not show the channel yet): it opened just now, so about the planned window is left.
          const left = end !== null && head !== null && end > head ? Number(end - head) : end === null ? Number(plan.window) : 0;
          const min = Math.max(1, Math.ceil((left * spb) / 60));
          // A miner that refused for a minimum above this channel's escrow (402 escrow_below_miner_minimum) is not
          // broken: the minimum is kept for it and its server's neighbours (one operator, one setting), and later
          // sessions pay it or skip them. Any other refusal puts the miner and its neighbours out for 6 hours.
          const named = parseMinimumEscrow(detail);
          const belowMinimum = named !== null && named > escrow;
          if (r.unconfirmed) {
            log(t("longUnconfirmed", { n, min }));
          } else if (r.turns === 0) {
            log(belowMinimum ? t("longBelowMinimum", { n, min: formatFlop(named, 4), paid: formatFlop(escrow, 4), left: min }) : t("longUnserved", { n, min }));
          } else {
            log(t("longOrphaned", {
              n, note: String(r.note ?? detail ?? "-").slice(0, 160) || "-", turns: Math.max(0, r.turns - 1), gn: r.gn.toString(), min,
            }));
          }
          if (named !== null) {
            const server = serverOf(chosen.endpoint);
            const near = server === null ? [] : candidates.filter((x) => x.address !== chosen.address && serverOf(x.endpoint) === server);
            for (const x of [chosen, ...near]) rememberMinimum(x.address, named);
            log(t("minLearned", { min: formatFlop(named, 4) }));
            if (near.length > 0) log(t("minLearnedServer", { n: near.length }));
          }
          if (r.unconfirmed) {
            // Not the miner's doing: it sits out only the rest of this run.
          } else if (r.turns === 0 && belowMinimum === false) {
            rememberCooldown(chosen.address, chosen.endpoint);
            log(t("minerCooledDownUnserved", { host: hostOf(chosen.endpoint) }));
            coolServer(chosen);
          } else if (r.turns > 0) {
            rememberCooldown(chosen.address, chosen.endpoint);
            log(t("minerCooledDownCut", { host: hostOf(chosen.endpoint) }));
          }
          log(t("channelSaved", { channel: entry.channelId }));
          if (costlyStreak >= 2 || failStreak >= 4) {
            log(t("tooManyFails", { n: failStreak }));
            break;
          }
        }
        if (stop.requested) break;
        n++;
        if (n <= s.sessions) await deps.sleep(s.pauseSeconds * 1000);
        continue;
      }
      const tableTokens = useTable ? inputTokensFor(chosen, s, catalog) : 0;
      const sessionPrompt = tableTokens > 0 ? dataPrompt(lang, tableTokens, (deps.now() + n) >>> 0) : prompt;
      const shown = tableTokens > 0 ? t("promptData", { question: DATA_QUESTION[lang] ?? DATA_QUESTION.tr, tokens: tableTokens }) : prompt;
      log(t("sessionStart", { n, host: hostOf(chosen.endpoint), model: chosen.model, escrow: formatFlop(chosen.escrow, 4), prompt: shown }));
      const entry = {
        id: `${deps.now()}-${n}`, channelId: null, miner: chosen.address, endpoint: chosen.endpoint, model: chosen.model,
        escrow: chosen.escrow.toString(), status: "starting", createdAt: isoNow(),
      };
      runEntries.push(entry);
      try {
        const result = await runSession(client, journal, entry, chosen, sessionPrompt, s.maxTokens, t, sdkCeiling);
        entry.channelId ??= u8aToHex(result.channelId);
        entry.seenOnChain = true;
        entry.settleTx = result.settleTx;
        entry.reply = cleanReply(result.reply).slice(0, 400);
        entry.finishedAt = isoNow();
        spent += chosen.escrow;
        settled++;
        failStreak = 0;
        costlyStreak = 0;
        unsignedStreak = 0;
        if ("minerPaid" in result.settlement) {
          entry.status = "settled";
          entry.minerPaid = result.settlement.minerPaid.toString();
          entry.cooperative = result.settlement.cooperative === true;
          const gn = typeof result.settlement.aggregateGn === "bigint" ? result.settlement.aggregateGn : null;
          const vouchers = gn === null ? null : minBig(gn * VOUCHER_PRICE_PER_GN, chosen.escrow);
          if (gn !== null) {
            entry.aggregateGn = gn.toString();
            computeGn += gn;
            computeVouchers += vouchers;
          }
          delete entry.intent;
          journal.upsert(entry);
          log(t("sessionOk", {
            n, paid: formatFlop(result.settlement.minerPaid, 4), channel: entry.channelId,
            gn: gn === null ? "?" : gn.toString(), voucher: vouchers === null ? "?" : formatFlop(vouchers, 6),
          }));
        } else {
          entry.status = "settling";
          entry.challengeEnd = result.settlement.challengeEnd.toString();
          journal.upsert(entry);
          log(t("sessionPosted", { n, until: entry.challengeEnd }));
        }
        log(t("reply", { reply: entry.reply.slice(0, 160) || "-" }));
      } catch (error) {
        if (error?.code === "FEE_MULTIPLIER_EXCEEDED") {
          // The SDK (0.16.0+) refuses a new channel above its fee ceiling before anything is submitted:
          // nothing was paid and the miner is not at fault, so stop the run instead of trying others.
          log(t("feeCap", { now: multiplierText(error.multiplierRaw), max: multiplierText(error.maxMultiplierRaw) }));
          if (sdkCeiling === undefined) {
            log(lastFees ? t("feeCapHint", { session: formatFlop(lastFees.session, 4), max: MAX_FEE_CEILING }) : t("feeCapHintPlain", { max: MAX_FEE_CEILING }));
          }
          break;
        }
        if (error?.capacityGone === true) {
          // Nothing was submitted or paid: the same session number goes to the next miner.
          log(t("capacityGone", { host: hostOf(chosen.endpoint) }));
          cooldown.add(chosen.address);
          runEntries.splice(runEntries.indexOf(entry), 1);
          continue;
        }
        const unsignedReason = refusedBeforeSending(error);
        if (unsignedReason !== null) {
          // Nothing was signed or sent: the intent journaled before the open is void.
          runEntries.splice(runEntries.indexOf(entry), 1);
          if (entry.channelId) {
            entry.status = "closed";
            entry.note = "not sent: the SDK refused to sign";
            delete entry.intent;
            journal.upsert(entry);
          }
          if (await unsignedPause(unsignedReason)) continue;
          break;
        }
        unsignedStreak = 0;
        failed++;
        failStreak++;
        cooldown.add(chosen.address);
        if (error?.channelId instanceof Uint8Array || entry.channelId) costlyStreak++;
        const message = String(error?.message ?? error);
        log(t("sessionFail", { n, error: message.slice(0, 300) }));
        const diag = error?.stalled ? undefined : deps.sdk.getDirectSessionDiagnostics?.(error);
        if (diag?.recovery) log(t("sdkRecovery", { code: diag.recovery.code, outcome: diag.recovery.outcome }));
        // What lay under the SDK's summary (the session's own failure, then the recovery's), for the record and the user.
        const inner = (Array.isArray(error?.cause?.errors) ? error.cause.errors : error?.cause ? [error.cause] : [])
          .map((e) => String(e?.message ?? e).replace(/\s+/g, " ").trim()).filter((m) => m !== "" && m !== message);
        const detail = inner.join(" | ").slice(0, 400);
        if (detail !== "" || diag?.failure) {
          log(t("errorDetail", { stage: diag?.failure ? `${diag.failure.stage}/${diag.failure.code}` : "-", detail: detail.slice(0, 300) || "-" }));
        }
        // The miner never acknowledged the force-open (the SDK says so, or the channel was still PendingAck when the
        // session gave up at least 15 minutes in; acknowledgements come within ~6): later runs skip it for a while too.
        const waitedLong = deps.now() - Date.parse(entry.createdAt) >= 15 * 60e3;
        const neverAcked = /acknowledg\w* timed out/i.test(message) || diag?.failure?.code === "ACK_TIMEOUT"
          || diag?.recovery?.code === "FORCE_OPEN_EXPIRED" || (entry.lastState === "PendingAck" && waitedLong);
        // A miner that acknowledged only after many minutes, or then said it was not ready, failed the session
        // without being asked anything: later runs skip it for a while too.
        // A settlement whose outcome is unknown usually lands (FLOPScan confirms it below): never held against the miner.
        const payPending = diag?.recovery?.code === "RECONCILIATION_UNKNOWN" || message.includes("cooperative settlement outcome unknown");
        const notReady = !payPending && /model identity mismatch or not ready|enclave key or miner mismatch/i.test(`${message} ${detail}`);
        const slowAck = !payPending && typeof entry.openSeenAt === "string" && Date.parse(entry.openSeenAt) - Date.parse(entry.createdAt) >= SLOW_ACK_MS;
        if (neverAcked) {
          rememberCooldown(chosen.address, chosen.endpoint);
          log(t("minerCooledDown", { host: hostOf(chosen.endpoint) }));
          coolServer(chosen);
        } else if (notReady || slowAck) {
          rememberCooldown(chosen.address, chosen.endpoint);
          log(t("minerCooledDownSlow", { host: hostOf(chosen.endpoint) }));
          coolServer(chosen);
        }
        if (message.includes("open submission outcome unknown")) log(t("openUnknown"));
        const causes = [message, error?.cause?.message, ...(Array.isArray(error?.cause?.errors) ? error.cause.errors.map((e) => e?.message) : [])];
        const named = parseMinimumEscrow(causes.join(" "));
        if (named !== null) {
          rememberMinimum(chosen.address, named);
          log(t("minLearned", { min: formatFlop(named, 4) }));
        }
        const channelId = error?.channelId instanceof Uint8Array ? u8aToHex(error.channelId) : entry.channelId;
        if (channelId) {
          entry.channelId = channelId;
          entry.error = message.slice(0, 400);
          if (detail !== "") entry.errorDetail = detail;
          if (diag) entry.seenOnChain = true;
          const refundedBySdk = diag?.recovery?.outcome === "confirmed"
            && ["TIMED_OUT_REFUNDED", "FORCE_OPEN_EXPIRED"].includes(diag.recovery.code);
          entry.status = refundedBySdk ? "refunded" : "failed";
          if (refundedBySdk) delete entry.intent;
          if (diag?.recovery?.code === "RECONCILIATION_UNKNOWN" || message.includes("cooperative settlement outcome unknown")) {
            entry.paymentPending = true;
            log(t("paymentPending"));
          }
          journal.upsert(entry);
          log(t("channelSaved", { channel: channelId }));
          if (refundedBySdk) log(t("channelClosed"));
          else if (opts["no-wait"] === true) log(t("refundLater"));
          else await waitAndRefund(client, journal, entry, t);
          if (entry.status === "settled") {
            failed--;
            settled++;
            failStreak = 0;
            costlyStreak = 0;
            spent += chosen.escrow;
            if (/^\d+$/.test(String(entry.aggregateGn ?? ""))) {
              const gn = BigInt(entry.aggregateGn);
              computeGn += gn;
              computeVouchers += minBig(gn * VOUCHER_PRICE_PER_GN, chosen.escrow);
            }
          }
        }
        // Two failures in a row that each paid a channel open stop the run (four, when nothing was submitted).
        if (costlyStreak >= 2 || failStreak >= 4) {
          log(t("tooManyFails", { n: failStreak }));
          break;
        }
      }
      n++;
      if (n <= s.sessions) await deps.sleep(s.pauseSeconds * 1000);
    }
    const endBalance = await rpcRetry(() => freeBalance(client.api, pair.address), t);
    // Network fees this run paid: what left the wallet, less the payments to miners and any escrow still locked.
    const locked = runEntries.filter((e) => e.channelId && ["prepared", "failed"].includes(e.status)).reduce((sum, e) => sum + BigInt(e.escrow), 0n);
    const feesPaid = maxBig(0n, startBalance - endBalance - spent - locked);
    log(t("summary", {
      ok: settled, fail: failed, spent: formatFlop(spent, 4), fees: formatFlop(feesPaid, 4), before: formatFlop(startBalance, 4), after: formatFlop(endBalance, 4),
    }));
    if (computeGn > 0n) log(t("summaryCompute", { gn: computeGn.toString(), voucher: formatFlop(computeVouchers, 6) }));
    const settling = journal.data.channels.filter((c) => c.status === "settling").length;
    if (settling > 0) log(t("spendNotFinal", { n: settling }));
  }, "spend");
}

// ---------- main ----------

/**
 * The polkadot client logs every dropped connection and failed request ("API-WS: disconnected …", "RPC-CORE: … Failed
 * WS Request"); the tool already waits those out and says so. They become one short note at most every 5 minutes.
 * KFA_DEBUG=1 shows them as they are. Returns a function that puts the console back.
 */
function quietRpcNoise(t) {
  if (process.env.KFA_DEBUG !== undefined) return () => {};
  const kept = { error: console.error, warn: console.warn };
  const isNoise = (args) => args.length >= 2 && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(String(args[0]))
    && /^\s*(API-WS|RPC-CORE):$/.test(String(args[1]));
  let lastNote = -Infinity;
  for (const name of ["error", "warn"]) {
    const original = kept[name];
    console[name] = (...args) => {
      if (isNoise(args) === false) return original(...args);
      if (deps.now() - lastNote >= 5 * 60e3) {
        lastNote = deps.now();
        log(t("rpcNoise"));
      }
      return undefined;
    };
  }
  return () => Object.assign(console, kept);
}

export async function main(argv) {
  // The public RPC can be slow to answer; the SDK's own connect timeout is 10 s.
  if (process.env.FLOP_RPC_TIMEOUT_MS === undefined) process.env.FLOP_RPC_TIMEOUT_MS = "60000";
  const { command, opts, rest } = parseArgs(argv);
  const lang = opts.lang === "en" ? "en" : "tr";
  const t = makeT(lang);
  const restoreConsole = quietRpcNoise(t);
  try {
    return await mainWith(command, opts, rest, t, lang);
  } finally {
    restoreConsole();
  }
}

async function mainWith(command, opts, rest, t, lang) {
  const unknown = unknownOptions(opts);
  if (unknown.length > 0) {
    log(t("badOption", { names: unknown.join(", ") }));
    return 2;
  }
  if (rest.length > 0) {
    log(t("badExtra", { words: rest.join(" ") }));
    return 2;
  }
  // An --rpc the user gave is used alone; without one the official endpoint is tried first, then the backups.
  opts.rpcNamed = typeof opts.rpc === "string";
  opts.rpc = opts.rpcNamed ? opts.rpc : RPC_DEFAULT;
  // Asked in the background while the command runs; said at the end, also after an error.
  const checkUpdate = ["miners", "status", "claim", "spend", "recover"].includes(command) && opts.help !== true && opts.version !== true
    && opts["no-github"] !== true && process.env.KFA_NO_UPDATE_CHECK === undefined;
  const update = checkUpdate ? latestVersion() : Promise.resolve(null);
  const code = await runCommand(command, opts, t, lang);
  const latest = await Promise.race([update, new Promise((resolve) => setTimeout(() => resolve(null), UPDATE_WAIT_MS).unref())]);
  if (latest !== null && newerVersion(latest, VERSION)) {
    log();
    log(t("updateAvailable", { latest, current: VERSION }));
  }
  return code;
}

async function runCommand(command, opts, t, lang) {
  try {
    await cryptoWaitReady();
    if (opts.version === true || command === "version") log(VERSION);
    else if (command === undefined || opts.help === true || command === "help") log(t("usage", { version: VERSION }));
    else if (["status", "claim", "spend", "recover"].includes(command) && typeof opts.keystore !== "string") {
      log(t("needKeystore"));
      return 2;
    } else if (command === "miners") await cmdMiners(opts, t);
    else if (command === "status") await cmdStatus(opts, t);
    else if (command === "claim") await cmdClaim(opts, t);
    else if (command === "recover") await cmdRecover(opts, t);
    else if (command === "spend") await cmdSpend(opts, t, lang);
    else {
      log(t("usage", { version: VERSION }));
      return 2;
    }
    return 0;
  } catch (error) {
    const message = String(error?.message ?? error);
    let text = message;
    // FLOP upgraded the network and this SDK does not know the new runtime: only a newer tool helps.
    if (error?.code === "RUNTIME_INCOMPATIBLE" || /Unsupported runtime spec version/i.test(message)) text = t("runtimeIncompatible", { version: VERSION });
    else if (/RPC unreachable/i.test(message)) {
      const tried = opts.rpcTried ?? [opts.rpc];
      text = t("rpcUnreachable", { rpc: tried.length === 1 ? tried[0] : tried.map(rpcHost).join(", ") });
    }
    else if (TRANSIENT_RPC.test(message)) text = t("rpcLost", { rpc: opts.rpc });
    console.error(`${t("errorPrefix")}${text}`);
    return 1;
  }
}

const invoked = process.argv[1] ? realpathSync(process.argv[1]) : "";
if (invoked === fileURLToPath(import.meta.url)) {
  const code = await main(process.argv.slice(2));
  process.exit(code);
}
