// src/scanner.mjs: Scrapes GitHub issue HTML (avoids REST API HTTP 403 rate limits),
// probes miner /session/info-proof, checks on-chain capacity & FLOPScan, and ranks miners.
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import * as sdk from "../../flop-agent/node_modules/@flop-labs/sdk/dist/index.js";
import { encodeAddress, decodeAddress } from "../../flop-agent/node_modules/@polkadot/util-crypto/index.js";
import { hexToU8a, u8aToHex } from "../../flop-agent/node_modules/@polkadot/util/index.js";
import {
  TESTNET_GENESIS,
  extractMinerPairs,
  summarizeFlopscan,
  flopscanGate,
  rankCandidates,
  sizeEscrow,
  planLongSession,
  attentionPerMillion,
  turnGnEstimate,
  identityFromWire,
  formatFlop,
  maxBig,
  minBig,
  parseFlop,
} from "../../flop-agent/lib.mjs";
import { FLOP_AGENT_ROOT, getStateDir, writeJsonAtomic } from "./config.mjs";

const FLOPSCAN = "https://testnet.flopscan.io";
const GATEWAY = "https://gateway.testnet.flop.network";
const SESSION_SECONDS = 1200;
const LONG_TURN_TIMEOUT_SECONDS = 300;
const LONG_SAFETY_BLOCKS = 40n;
const LONG_MAX_MINUTES = 180;
const LONG_HISTORY_TOKENS = 3500;
const LONG_CONTEXT_MARGIN = 1500;
const MIN_INPUT_TOKENS = 2000;
const DEFAULT_PRICE = { flopPerGn: parseFlop("0.00000002"), gnPerToken: 30n };
const KNOWN_CONTEXTS = {
  "qwen/qwen3-1.7b": 40960, "qwen/qwen3-4b": 40960, "qwen/qwen3-8b": 40960, "qwen/qwen3-14b": 40960,
  "qwen/qwen3-coder-30b-a3b-instruct-fp8": 40960, "qwen/qwen3-32b-fp8": 16384,
  "qwen/qwen2.5-7b-instruct": 32768, "qwen/qwen2.5-14b-instruct": 32768,
};

const URL_SKIP_RE = /github|flop\.network|flop\.finance|flopscan|githubusercontent|x\.com|twitter|w3\.org|schema\.org|avatars|assets|opengraph|statuspage|discord|t\.me|chatgpt|google|youtube|mozilla|apple|microsoft|cloudflare|npmjs|yarnpkg|rust-lang|polkadot|substrate|medium|reddit|telegram|linkedin|facebook|instagram|stackoverflow|wikipedia|sentry|openai|huggingface|anthropic|nvidia|amd|intel|ubuntu|debian|docker|vercel|netlify|pypi|crates\.io|docs\.|localhost|example\.com|127\.0\.0\.1/;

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

function sameAccount(claimed, miner) {
  try {
    const want = u8aToHex(decodeAddress(miner));
    const s = String(claimed ?? "").trim();
    const got = /^(0x)?[0-9a-fA-F]{64}$/.test(s)
      ? `0x${s.replace(/^0x/i, "").toLowerCase()}`
      : u8aToHex(decodeAddress(s));
    return got === want;
  } catch {
    return false;
  }
}

export function loadKnownMiners(stateDir = getStateDir()) {
  const byAddr = new Map();
  try {
    const bundled = JSON.parse(readFileSync(join(FLOP_AGENT_ROOT, "miners.json"), "utf8")).miners ?? [];
    for (const m of bundled) byAddr.set(m.address, m.endpoint.replace(/\/+$/, ""));
  } catch { /* ignore */ }
  const ghFile = join(stateDir, "github-miners.json");
  if (existsSync(ghFile)) {
    try {
      const cached = JSON.parse(readFileSync(ghFile, "utf8")).miners ?? [];
      for (const m of cached) if (!byAddr.has(m.address)) byAddr.set(m.address, m.endpoint.replace(/\/+$/, ""));
    } catch { /* ignore */ }
  }
  return [...byAddr].map(([address, endpoint]) => ({ address, endpoint }));
}

export async function scrapeGithubMinersHtml(stateDir = getStateDir(), onLog = () => {}) {
  const searchUrls = [
    "https://github.com/flop-labs/network/issues?q=is%3Aissue+sort%3Aupdated-desc+sslip.io+OR+devtunnels.ms+OR+session%2Finfo-proof",
    "https://github.com/flop-labs/network/issues?q=is%3Aissue+sort%3Aupdated-desc+miner+endpoint+https",
  ];
  const issueSet = new Set([
    "/flop-labs/network/issues/1884",
    "/flop-labs/network/issues/1338",
    "/flop-labs/network/issues/2793",
  ]);
  for (const su of searchUrls) {
    try {
      const res = await fetch(su, { headers: { "user-agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(15000) });
      if (!res.ok) continue;
      const html = await res.text();
      for (const m of html.matchAll(/\/flop-labs\/network\/issues\/(\d+)/g)) {
        if (Number(m[1]) > 100) issueSet.add(`/flop-labs/network/issues/${m[1]}`);
      }
    } catch { /* ignore */ }
  }

  const issues = [...issueSet].slice(0, 30);
  onLog(`Scanning ${issues.length} GitHub issue pages (HTML)...`);

  const allPairs = new Map();
  const extraUrls = new Set();
  await mapLimit(issues, 6, async (path) => {
    try {
      const res = await fetch(`https://github.com${path}`, {
        headers: { "user-agent": "Mozilla/5.0" },
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) return;
      const html = await res.text();
      const text = html.replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&quot;/g, '"');
      for (const p of extractMinerPairs(text)) {
        if (!allPairs.has(p.address)) allPairs.set(p.address, p.endpoint);
      }
      for (const m of html.matchAll(/https:\/\/[A-Za-z0-9.-]+(?::\d+)?/g)) {
        const clean = m[0].toLowerCase().replace(/\.$/, "");
        if (!URL_SKIP_RE.test(clean)) extraUrls.add(clean);
      }
    } catch { /* ignore */ }
  });

  // Merge existing cached miners so temporary HTML glitches don't wipe known working miners
  for (const m of loadKnownMiners(stateDir)) {
    if (!allPairs.has(m.address)) allPairs.set(m.address, m.endpoint);
  }

  const knownUrls = new Set([...allPairs.values()]);
  const toProbe = [...extraUrls].filter((u) => !knownUrls.has(u)).slice(0, 80);
  let probedReady = 0;
  await mapLimit(toProbe, 8, async (ep) => {
    try {
      const res = await fetch(`${ep}/session/info-proof`, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(6000),
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ challenge: randomBytes(32).toString("hex") }),
      });
      if (!res.ok) return;
      const proof = await res.json();
      let addr = proof.account_id;
      if (typeof addr === "string" && /^(0x)?[0-9a-fA-F]{64}$/.test(addr)) {
        addr = encodeAddress(hexToU8a(addr.startsWith("0x") ? addr : `0x${addr}`), 42);
      }
      if (typeof addr === "string" && addr.startsWith("5") && proof.ready === true) {
        if (!allPairs.has(addr)) {
          allPairs.set(addr, ep);
          probedReady++;
        }
      }
    } catch { /* ignore */ }
  });

  const miners = [...allPairs].map(([address, endpoint]) => ({ address, endpoint }));
  writeJsonAtomic(join(stateDir, "github-miners.json"), { at: Date.now(), miners });
  onLog(`Saved ${miners.length} miners (+${probedReady} newly probed ready)`);
  return { count: miners.length, probedReady, issuesScanned: issues.length };
}

export async function probeMiner(endpoint, miner) {
  try {
    const res = await fetch(`${endpoint}/session/info-proof`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(12000),
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ challenge: randomBytes(32).toString("hex") }),
    });
    if (res.status !== 200) return { ok: false, reason: `proof_http:${res.status}` };
    const proof = await res.json();
    const bare = (h) => String(h ?? "").toLowerCase().replace(/^0x/, "");
    if (bare(proof.genesis_hash) !== bare(TESTNET_GENESIS)) return { ok: false, reason: "wrong_network" };
    if (!sameAccount(proof.account_id, miner)) return { ok: false, reason: "endpoint_of_another_account" };
    if (proof.ready !== true) return { ok: false, reason: "not_ready" };
    const model = proof.model_identity?.requested_slug;
    if (typeof model !== "string" || !model) return { ok: false, reason: "no_model" };
    const enclaveKey = /^(?:0x)?[0-9a-fA-F]{64}$/.test(String(proof.enclave_key ?? "")) ? `0x${bare(proof.enclave_key)}` : null;
    return { ok: true, model, enclaveKey, identity: proof.model_identity };
  } catch (e) {
    return { ok: false, reason: e?.name === "TimeoutError" ? "timeout" : "unreachable" };
  }
}

export async function loadGatewayCatalog() {
  const byMiner = new Map();
  byMiner.contexts = new Map();
  try {
    const res = await fetch(`${GATEWAY}/v1/models`, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) return byMiner;
    const catalog = await res.json();
    for (const model of catalog?.data ?? []) {
      const ctx = Number(model?.["x-flop"]?.serving_profile?.max_model_len ?? model?.context_length);
      if (Number.isSafeInteger(ctx) && ctx > 0) byMiner.contexts.set(model.id, ctx);
      for (const p of model?.["x-flop"]?.price_sources ?? []) {
        try {
          const gnPerToken = maxBig(BigInt(p.gn_per_completion_token ?? 30), BigInt(p.gn_per_prompt_token ?? 30));
          byMiner.set(`${p.miner_address}|${model.id}`, { flopPerGn: parseFlop(p.flop_per_gn), gnPerToken });
        } catch { /* ignore */ }
      }
    }
  } catch { /* ignore */ }
  return byMiner;
}

export function chainConstants(api) {
  const cc = api.consts.computeChannel ?? {};
  const big = (v, fb) => (v === undefined || v === null ? fb : BigInt(v.toString()));
  const blockMs = big(api.consts.babe?.expectedBlockTime, 1000n);
  const sessionBlocks = (BigInt(SESSION_SECONDS) * 1000n + blockMs - 1n) / blockMs;
  return {
    windowBlocks: minBig(sessionBlocks, big(cc.maxUnconsentedSessionBlocks, sessionBlocks)),
    tariff: big(cc.unconsentedReservationTariff, 0n),
    basePerTurn: big(cc.basePerTurn, 0n),
    blockMs,
    maxBareBlocks: minBig(3600n, big(cc.maxUnconsentedSessionBlocks, 3600n)),
    turnBlocks: (BigInt(LONG_TURN_TIMEOUT_SECONDS) * 1000n + blockMs - 1n) / blockMs,
  };
}

export async function rankLiveMiners(chainHub, opts = {}) {
  const s = chainHub.settings.get();
  const mode = opts.mode ?? s.defaultSpendMode;
  const perSession = parseFlop(opts.perSession ?? s.perSession);
  const maxPerSession = maxBig(perSession, parseFlop(opts.maxPerSession ?? s.maxPerSession));
  const remaining = opts.remaining ?? maxPerSession;
  const available = opts.available ?? maxPerSession;
  const maxTokens = mode === "short" ? 128 : mode === "long" ? 256 : s.maxTokens;
  const inputTokens = mode === "short" ? 0 : s.inputTokens;
  const turns = mode === "long" ? s.turns : 1;
  const exclude = opts.excludeAddresses ?? new Set();

  const client = await chainHub.ensureClient();
  const api = client.api;
  const consts = chainConstants(api);
  const cooldowns = chainHub.loadCooldowns();
  const minimums = chainHub.loadMinimums();
  const catalog = await loadGatewayCatalog();
  const now = Date.now();

  const allCandidates = loadKnownMiners(chainHub.stateDir).filter(
    (c) => !exclude.has(c.address) && !cooldowns.has(c.address)
  );

  // 1. Probe proof + on-chain capacity
  const checked = await mapLimit(allCandidates, 10, async (c) => {
    const out = { ...c, proof: null, capacity: null, flopscan: null, floor: 0n, model: null, escrow: null, escrowReason: null };
    out.proof = await probeMiner(c.endpoint, c.address);
    if (!out.proof.ok) return out;
    out.model = out.proof.model;
    try {
      out.capacity = (await sdk.computeChannel.readMinerCapacity(api, c.address)) ?? null;
    } catch {
      out.capacity = null;
    }
    out.floor = (out.capacity?.rate ?? 0n) * consts.windowBlocks * consts.tariff;
    return out;
  });

  // 2. FLOPScan for servable miners
  const servable = checked.filter((c) => c.proof?.ok && (c.capacity === null || c.capacity.fits !== false));
  await mapLimit(servable, 4, async (c) => {
    try {
      const res = await fetch(`${FLOPSCAN}/api/miners/${c.address}`, { signal: AbortSignal.timeout(10000) });
      if (!res.ok) return;
      c.flopscan = summarizeFlopscan(await res.json(), now);
    } catch { /* ignore */ }
  });

  // 3. Size escrow per mode
  const gateOpts = { allowUnproven: s.allowUnproven === true };
  for (const c of servable) {
    if (flopscanGate(c.flopscan, gateOpts) !== null) continue;
    const minEscrow = minimums[c.address] ?? c.flopscan?.minPaidEscrow ?? 0n;
    const price = catalog.get(`${c.address}|${c.model}`) ?? DEFAULT_PRICE;
    if (turns >= 2) {
      if (!c.proof.enclaveKey || identityFromWire(c.proof.identity, hexToU8a) === null) {
        c.escrowReason = "no_identity";
        continue;
      }
      if (!c.capacity || !(c.capacity.rate > 0n)) {
        c.escrowReason = "no_rate";
        continue;
      }
      const context = catalog.contexts.get(c.model) ?? KNOWN_CONTEXTS[String(c.model).toLowerCase()] ?? 16384;
      const fitTable = Math.min(32000, context - maxTokens - LONG_CONTEXT_MARGIN - LONG_HISTORY_TOKENS - 600);
      const table = inputTokens > 0 ? Math.min(fitTable, inputTokens) : fitTable;
      if (table < MIN_INPUT_TOKENS) { c.escrowReason = "no_rate"; continue; }
      const attention = attentionPerMillion(c.model, price.gnPerToken);
      const turnGn = turnGnEstimate({ gnPerToken: price.gnPerToken, attention, promptTokens: table + 600 + 2625, completionTokens: maxTokens });
      const maxEsc = minBig(maxPerSession, remaining, available);
      const plan = planLongSession({
        rate: c.capacity.rate, cap: c.capacity.cap ?? null, turnGn, turns, tariff: consts.tariff,
        maxBlocks: consts.maxBareBlocks, maxWallBlocks: BigInt(Math.floor((LONG_MAX_MINUTES * 60) / 1.75)),
        turnBlocks: consts.turnBlocks, safetyBlocks: LONG_SAFETY_BLOCKS, maxEscrow: maxEsc, minEscrow, maxTurns: turns,
      });
      if (plan.reason !== undefined) {
        c.escrowReason = plan.reason === "escrow" ? `escrow_above_cap:${formatFlop(plan.need, 4)}` : plan.reason;
        continue;
      }
      c.escrow = plan.escrow;
      c.long = { ...plan, maxTurns: plan.turns + 3, cap: maxEsc, table, context, attention, gnPerToken: price.gnPerToken, flopPerGn: price.flopPerGn, turnGn };
    } else {
      const promptTokens = BigInt(inputTokens > 0 ? inputTokens + 600 : 64);
      const worstTurn = consts.basePerTurn + (promptTokens + BigInt(maxTokens)) * price.gnPerToken * price.flopPerGn;
      const sized = sizeEscrow({ perSession, floor: c.floor, worstTurn, maxPerSession, remaining, available, minEscrow });
      c.escrow = sized.escrow;
      if (sized.escrow === null) c.escrowReason = `${sized.reason}:${formatFlop(sized.need, 4)}`;
    }
  }

  const ranked = rankCandidates(checked, gateOpts);
  if (turns >= 2) {
    ranked.ok.sort((x, y) => (y.long?.turns ?? 0) - (x.long?.turns ?? 0) || y.score - x.score);
  }
  return { ...ranked, checkedCount: allCandidates.length, catalog };
}
