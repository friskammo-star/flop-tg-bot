import test from "node:test";
import assert from "node:assert/strict";
import {
  parseFlop, formatFlop, parseArgs, positiveInt, extractMinerPairs, summarizeFlopscan, flopscanGate, exclusionReason, scoreMiner,
  rankCandidates, sizeEscrow, recoveryAction, promptFor, cleanReply, makeT, reasonText, parseMinimumEscrow, unknownOptions, UNIT, summarizeSkipped, nextClaimNonce, nonceFloorFrom, chainCachingFetch, newerVersion, multiplierText, dataPrompt, DATA_QUESTION,
  planLongSession, turnGnEstimate, attentionPerMillion, turnMessages, historyText, identityFromWire, FOLLOW_UPS, WARM_UP,
} from "../lib.mjs";
import { hexToU8a } from "@polkadot/util";

const A = "5FNcP6DJeVoxipbzDsv77sHPQQnB93JcRK4yWnA4857pnJhU";
const B = "5CLZPDADxCbkvpVnYRb4yCQ5KX7VbzCeqnGZyHwruzB4YTjF";

test("parseFlop and formatFlop", () => {
  assert.equal(parseFlop("0.05"), 5n * 10n ** 16n);
  assert.equal(parseFlop("1"), UNIT);
  assert.equal(parseFlop(" 2.5 "), 25n * 10n ** 17n);
  assert.equal(parseFlop("0.00000002"), 2n * 10n ** 10n);
  assert.throws(() => parseFlop("-1"));
  assert.throws(() => parseFlop("1e-8"));
  assert.throws(() => parseFlop("0.0000000000000000001"));
  assert.equal(parseFlop("0,9"), parseFlop("0.9"), "Turkish decimal comma");
  assert.equal(parseFlop("3"), parseFlop("3.0"));
  assert.throws(() => parseFlop("3FLOP"));
  assert.throws(() => parseFlop("1,000.5"));
  assert.equal(formatFlop(5n * 10n ** 16n), "0.050000");
  assert.equal(formatFlop(42500000000000000n, 4), "0.0425");
  assert.equal(formatFlop(-UNIT), "-1.000000");
});

test("parseArgs and positiveInt", () => {
  const r = parseArgs(["spend", "--keystore", "w.json", "--budget=0.3", "--yes", "--no-wait", "--sessions", "4", "extra"]);
  assert.equal(r.command, "spend");
  assert.deepEqual(r.opts, { keystore: "w.json", budget: "0.3", yes: true, "no-wait": true, sessions: "4" });
  assert.deepEqual(r.rest, ["extra"]);
  const typed = parseArgs(["Spend", "—budget", "5", "-sessions", "2", "–max-per-session=3", "--Yes", "--prompt", "Merhaba dünya"]);
  assert.equal(typed.command, "spend");
  assert.deepEqual(typed.opts, { budget: "5", sessions: "2", "max-per-session": "3", yes: true, prompt: "Merhaba dünya" });
  assert.deepEqual(unknownOptions({ budget: "1", budgte: "5", "max-per-sesion": "3" }), ["--budgte", "--max-per-sesion"]);
  assert.equal(positiveInt("4", "sessions", 10), 4);
  assert.equal(positiveInt(undefined, "sessions", 10), 10);
  assert.equal(positiveInt("3.0", "sessions", 10), 3);
  assert.equal(positiveInt("3,0", "sessions", 10), 3);
  assert.equal(positiveInt(" 12 ", "sessions", 10), 12);
  assert.throws(() => positiveInt("3.5", "sessions", 10));
  assert.throws(() => positiveInt("3.", "sessions", 10));
  assert.throws(() => positiveInt("0", "sessions", 10), /--sessions/);
  assert.throws(() => positiveInt("abc", "sessions", 10));
  assert.throws(() => positiveInt(true, "sessions", 10));
});

test("extractMinerPairs reads both orders and drops non-miner links", () => {
  const text = [
    `Miner: ${A} endpoint https://Miner08.example.org/ (qwen3-8b)`,
    `https://m2.example.net:8443 -> ${B}`,
    `see https://github.com/flop-labs/network ${A}`,
    `bad ${A.slice(0, 40)} https://x.example.com`,
    `${B} http://insecure.example.com`,
  ].join("\n");
  assert.deepEqual(extractMinerPairs(text), [
    { address: A, endpoint: "https://miner08.example.org" },
    { address: B, endpoint: "https://m2.example.net:8443" },
  ]);
});

const NOW = 1796039805894;
const record = (over = {}) => ({
  isActive: true, blacklisted: false, availability: "available", calibration: { leaseState: "active" },
  workerBuild: { version: "0.1.544" },
  work: {
    settled: 18, inFlight: 3,
    recentSessions: [
      { paymentStatus: "LOCKED", status: "open", escrow: "16599507779799726", openedAt: NOW - 60e3, updatedAt: NOW - 60e3 },
      { paymentStatus: "PAID", status: "settled", escrow: "50000000000000000", openedAt: NOW - 18 * 60e3, updatedAt: NOW - 15 * 60e3, agent: "a1" },
      { paymentStatus: "PAID", status: "settled", escrow: "16510022562657948", openedAt: NOW - 25 * 60e3, updatedAt: NOW - 22 * 60e3, agent: "a2" },
      { paymentStatus: "REFUNDED", status: "timedout", escrow: "20000000000000000", openedAt: NOW - 70 * 60e3, updatedAt: NOW - 45 * 60e3, agent: "a3" },
      { paymentStatus: "REFUNDED", status: "timedout", escrow: "1", openedAt: NOW - 75 * 60e3, updatedAt: NOW - 50 * 60e3, agent: "a4" },
      { paymentStatus: "REFUNDED", status: "timedout", escrow: "1", openedAt: NOW - 4 * 3600e3, updatedAt: NOW - 3 * 3600e3, agent: "a3" },
      { paymentStatus: "PAID", status: "settled", escrow: "900000000000000", openedAt: NOW - 3 * 3600e3, updatedAt: NOW - 3 * 3600e3 },
      { paymentStatus: "LOCKED", status: "open", escrow: "1", openedAt: NOW - 45 * 60e3, updatedAt: NOW - 45 * 60e3 },
    ],
  },
  ...over,
});

test("summarizeFlopscan on the live record shape", () => {
  const s = summarizeFlopscan(record(), NOW);
  assert.equal(s.active, true);
  assert.equal(s.lease, "active");
  assert.equal(s.paid2h, 2);
  assert.equal(s.refunded2h, 1, "only refunds within 2 hours, at or above the smallest paid escrow, count");
  assert.equal(s.agents2h, 2);
  assert.equal(s.cached, false);
  assert.equal(s.lastPaidMin, 15);
  assert.equal(s.minPaidEscrow, 16510022562657948n);
  assert.equal(s.stuck30m, 1);
  assert.equal(s.inFlight, 3);
  assert.equal(s.worker, "0.1.544");
  const empty = summarizeFlopscan({}, NOW);
  assert.equal(empty.active, false);
  assert.equal(empty.paid2h, 0);
  assert.equal(empty.refunded2h, 0);
  assert.equal(empty.lastPaidMin, null);
});

const goodCandidate = (over = {}) => ({
  address: A, endpoint: "https://a.example", flopscan: summarizeFlopscan(record(), NOW), proof: { ok: true, model: "qwen/qwen3-8b" },
  capacity: { cap: 100n, free: 50n, rate: 10n, fits: true }, escrow: 5n * 10n ** 16n, escrowReason: null, ...over,
});

test("exclusionReason covers every gate", () => {
  assert.equal(exclusionReason(goodCandidate()), null);
  const f = goodCandidate().flopscan;
  assert.equal(exclusionReason(goodCandidate({ flopscan: { ...f, active: false } })), "inactive");
  assert.equal(exclusionReason(goodCandidate({ flopscan: { ...f, blacklisted: true } })), "blacklisted");
  assert.equal(exclusionReason(goodCandidate({ flopscan: { ...f, lease: "expired" } })), "no_calibration");
  assert.equal(exclusionReason(goodCandidate({ flopscan: { ...f, availability: "unavailable" } })), "unavailable");
  assert.equal(exclusionReason(goodCandidate({ proof: { ok: false, reason: "timeout" } })), "timeout");
  assert.equal(exclusionReason(goodCandidate({ proof: null })), "no_proof");
  assert.equal(exclusionReason(goodCandidate({ capacity: { cap: 1n, free: 0n, fits: false, reason: "fully_reserved" } })), "fully_reserved");
  assert.equal(exclusionReason(goodCandidate({ escrow: null, escrowReason: "over_budget:0.0500" })), "over_budget:0.0500");
  assert.equal(exclusionReason(goodCandidate({ flopscan: { ...f, paid2h: 0, refunded2h: 0 } })), "no_recent_paid");
  assert.equal(exclusionReason(goodCandidate({ flopscan: { ...f, paid2h: 0, refunded2h: 0 } }), { allowUnproven: true }), null);
  assert.equal(exclusionReason(goodCandidate({ flopscan: null })), "no_flopscan", "no evidence, no payment");
  assert.equal(exclusionReason(goodCandidate({ flopscan: null }), { allowUnproven: true }), null);
  assert.equal(exclusionReason(goodCandidate({ flopscan: null, proof: null }), { allowUnproven: true }), "no_proof");
  assert.equal(exclusionReason(goodCandidate({ flopscan: { ...f, paid2h: 3, refunded2h: 5 } })), "mostly_refunded:3/5");
  assert.equal(exclusionReason(goodCandidate({ flopscan: { ...f, paid2h: 2, refunded2h: 2 } }), { allowUnproven: true }), "mostly_refunded:2/2");
  assert.equal(flopscanGate({ ...f, paid2h: 0, refunded2h: 1 }), "mostly_refunded:0/1");
  assert.equal(flopscanGate({ ...f, paid2h: 4, refunded2h: 3 }), null);
});

test("ranking prefers a working, least busy miner", () => {
  const f = { ...goodCandidate().flopscan, refunded2h: 0 };
  const busyVeteran = goodCandidate({ address: "busy", flopscan: { ...f, paid2h: 40, inFlight: 60 } });
  const idleWorker = goodCandidate({ address: "idle", flopscan: { ...f, paid2h: 3, inFlight: 0, lastPaidMin: 10 } });
  const stuck = goodCandidate({ address: "stuck", flopscan: { ...f, paid2h: 5, inFlight: 2, stuck30m: 4 } });
  const unknown = goodCandidate({ address: "unknown", flopscan: null });
  const dead = goodCandidate({ address: "dead", flopscan: { ...f, paid2h: 0, inFlight: 0, lastPaidMin: null } });
  const r = rankCandidates([busyVeteran, stuck, unknown, idleWorker, dead]);
  // idle 12+10+0-5+5=22, stuck 20+10-4-20+5=11, busy 20+10-120-5+5=-90; no FLOPScan data is no evidence
  assert.deepEqual(r.ok.map((c) => [c.address, c.score]), [["idle", 22], ["stuck", 11], ["busy", -90]]);
  assert.deepEqual(r.skipped.map((c) => [c.address, c.reason]), [["unknown", "no_flopscan"], ["dead", "no_recent_paid"]]);
  const loose = rankCandidates([unknown, dead], { allowUnproven: true });
  assert.deepEqual(loose.ok.map((c) => [c.address, c.score]), [["dead", 0], ["unknown", -5]]);
  assert.ok(scoreMiner(idleWorker) > scoreMiner(busyVeteran));
  const steady = goodCandidate({ flopscan: { ...f, paid2h: 10 } });
  assert.equal(scoreMiner(goodCandidate({ flopscan: { ...f, paid2h: 10, refunded2h: 2 } })), scoreMiner(steady) - 5, "2 refunds in 12 cost round(30*2/12)");
  assert.equal(scoreMiner(goodCandidate({ flopscan: { ...f, paid2h: 10, cached: true } })), scoreMiner(steady) - 5, "cached data counts a little less");
});

test("sizeEscrow raises to the floor and refuses above the caps", () => {
  const base = { perSession: parseFlop("0.05"), floor: 0n, worstTurn: parseFlop("0.0001"), maxPerSession: parseFlop("0.5"), remaining: parseFlop("1"), available: parseFlop("5") };
  assert.equal(sizeEscrow(base).escrow, parseFlop("0.05"));
  assert.equal(sizeEscrow({ ...base, floor: parseFlop("0.1") }).escrow, parseFlop("0.102"));
  assert.equal(sizeEscrow({ ...base, worstTurn: parseFlop("0.04") }).escrow, parseFlop("0.08"));
  assert.equal(sizeEscrow({ ...base, floor: parseFlop("1") }).reason, "escrow_above_cap");
  assert.equal(sizeEscrow({ ...base, remaining: parseFlop("0.01") }).reason, "over_budget");
  assert.equal(sizeEscrow({ ...base, available: parseFlop("0.01") }).reason, "low_balance");
  assert.equal(sizeEscrow({ ...base, minEscrow: parseFlop("0.3") }).escrow, parseFlop("0.3"), "the miner's own minimum wins");
  const tooDear = sizeEscrow({ ...base, minEscrow: parseFlop("0.9") });
  assert.equal(tooDear.reason, "escrow_above_cap");
  assert.equal(tooDear.need, parseFlop("0.9"));
});

test("recoveryAction follows the pallet's refund rules", () => {
  assert.deepEqual(recoveryAction({ state: null, block: 10n, end: 0n }), { action: "done" });
  assert.deepEqual(recoveryAction({ state: null, block: 10n, end: 0n, young: true }), { action: "wait", until: null });
  assert.deepEqual(recoveryAction({ state: "Closed", block: 10n, end: 5n }), { action: "done" });
  assert.deepEqual(recoveryAction({ state: "Open", block: 100n, end: 100n }), { action: "wait", until: 101n });
  assert.deepEqual(recoveryAction({ state: "Open", block: 101n, end: 100n }), { action: "timeout" });
  assert.deepEqual(recoveryAction({ state: "PendingAck", block: 50n, end: 100n, ackDeadline: 60n }), { action: "wait", until: 61n });
  assert.deepEqual(recoveryAction({ state: "PendingAck", block: 61n, end: 100n, ackDeadline: 60n }), { action: "expireForceOpen" });
  assert.deepEqual(recoveryAction({ state: "PendingAck", block: 61n, end: 100n, ackDeadline: null }), { action: "wait", until: 101n });
  assert.deepEqual(recoveryAction({ state: "PendingAck", block: 101n, end: 100n, ackDeadline: null }), { action: "expireForceOpen" });
  assert.deepEqual(recoveryAction({ state: "Settling", block: 10n, end: 100n, challengeEnd: 20n }), { action: "wait", until: 20n });
  assert.deepEqual(recoveryAction({ state: "Settling", block: 20n, end: 100n, challengeEnd: 20n }), { action: "finalize" });
  assert.deepEqual(recoveryAction({ state: "Settling", block: 20n, end: 100n }), { action: "unknown" });
  assert.deepEqual(recoveryAction({ state: "Disputed", block: 20n, end: 100n }), { action: "unknown" });
});

test("parseMinimumEscrow reads a miner's 402 refusal", () => {
  const text = 'https://edge-12.f.tensormesh.app/session/open → 402 {"error":"this miner serves sessions with an escrow of at least 0.9 FLOP per turn (0.9 FLOP for 1 turn(s)); this channel holds 0.05 FLOP.';
  assert.equal(parseMinimumEscrow(text), parseFlop("0.9"));
  assert.equal(parseMinimumEscrow("escrow of at least 2.5 FLOP per turn"), parseFlop("2.5"));
  assert.equal(parseMinimumEscrow("miner acknowledgement timed out"), null);
});

test("prompt and reply helpers", () => {
  assert.equal(promptFor("qwen/qwen3-8b", "Merhaba"), "Merhaba /no_think");
  assert.equal(promptFor("qwen/qwen3-8b", "Merhaba /no_think"), "Merhaba /no_think");
  assert.equal(promptFor("qwen/qwen2.5-7b-instruct", "Merhaba"), "Merhaba");
  assert.equal(cleanReply("<think>\nhmm\n</think>\n\nBlokzincir  bir defterdir."), "Blokzincir bir defterdir.");
  assert.equal(cleanReply("Kısa cevap. <think>yarım kalan düşünce"), "Kısa cevap.");
  assert.equal(cleanReply("<think>sadece düşünce"), "");
  assert.equal(cleanReply("/yes /yes Blokzincir, bir defterdir."), "Blokzincir, bir defterdir.");
  assert.equal(cleanReply("Yanıt 1/2 oranında"), "Yanıt 1/2 oranında");
  // A leaked chat-template role line goes; a sentence that merely starts with the word stays.
  assert.equal(cleanReply("assistant\nBlokzincir bir defterdir."), "Blokzincir bir defterdir.");
  assert.equal(cleanReply("<think></think>\n\nAssistant: Blokzincir bir defterdir."), "Blokzincir bir defterdir.");
  assert.equal(cleanReply("<|im_start|>assistant\nKısa cevap."), "Kısa cevap.");
  assert.equal(cleanReply("Assistant professors teach."), "Assistant professors teach.");
});

test("messages: both languages, placeholders, reasons", () => {
  const tr = makeT("tr");
  const en = makeT("en");
  assert.match(tr("balance", { free: "1.000000" }), /Bakiye: 1\.000000 FLOP/);
  assert.match(en("balance", { free: "1.000000" }), /Balance: 1\.000000 FLOP/);
  assert.equal(tr("missing_key"), "missing_key");
  assert.equal(reasonText(tr, "proof_http:503"), "uç nokta HTTP 503 döndü");
  assert.equal(reasonText(en, "other_model:qwen/qwen3-14b"), "serves another model (qwen/qwen3-14b)");
  assert.equal(reasonText(tr, "something_new"), "something_new");
  assert.equal(reasonText(tr, "mostly_refunded:3/5"), "son 2 saatte ödenen/olmayan oturum 3/5");
  assert.equal(reasonText(en, "no_flopscan"), "no FLOPScan data");
  assert.equal(tr("state_Open"), "açık");
  assert.match(tr("plan", { budget: "2.0000", per: "0.9000", max: "1.0000", sessions: 2 }), /oturum başı 0\.9000–1\.0000 FLOP \(miner'ın istediği kadar\)/);
  assert.match(tr("usage", { version: "0.1.0" }), /Kriptolia FLOP Agent 0\.1\.0/);
});

test("summarizeSkipped groups reasons, most common first", () => {
  const skipped = ["escrow_above_cap:3.5", "escrow_above_cap:1.2", "not_ready", "timeout", "proof_http:502", "unreachable",
    "mostly_refunded:1/1", "blacklisted", "no_flopscan"].map((reason) => ({ reason }));
  assert.deepEqual(summarizeSkipped(skipped), [["unreachable", 3], ["cap", 2], ["record", 1], ["not_ready", 1], ["no_data", 1], ["other", 1]]);
  assert.deepEqual(summarizeSkipped([]), []);
});

test("nextClaimNonce signs nanoseconds above the floor; nonceFloorFrom reads the 409 answer", () => {
  assert.equal(nextClaimNonce(1796113892508), "1796113892508000000");
  assert.equal(nextClaimNonce(1796113892508, 1796113892508000000n), "1796113892508000001");
  assert.equal(nextClaimNonce(1796113892508, 1796054247993n), "1796113892508000000", "a millisecond floor is far below");
  assert.equal(nonceFloorFrom("Faucet request failed: HTTP 409 - Nonce already used; sign a nonce greater than 1795611691629000000"), 1795611691629000000n);
  assert.equal(nonceFloorFrom("Faucet busy"), null);
});

test("chainCachingFetch answers repeated faucet /chain reads once per TTL; everything else passes through", async () => {
  const calls = [];
  let clock = 0;
  let chainStatus = 503;
  const inner = async (input, init) => {
    calls.push(`${init?.method ?? "GET"} ${input}`);
    if (String(input).endsWith("/chain")) return new Response(JSON.stringify({ network: "testnet", genesisHash: "0x918a" }), { status: chainStatus });
    return new Response("{}", { status: 200 });
  };
  const f = chainCachingFetch(inner, 60e3, () => clock);
  const chain = "https://faucet.flop.network/chain";
  assert.equal((await f(chain)).status, 503);
  chainStatus = 200;
  assert.deepEqual(await (await f(chain)).json(), { network: "testnet", genesisHash: "0x918a" }, "a failed read is not kept");
  assert.deepEqual(await (await f(chain, { signal: AbortSignal.timeout(5000) })).json(), { network: "testnet", genesisHash: "0x918a" });
  assert.equal(calls.filter((c) => c === `GET ${chain}`).length, 2, "the third read came from the cache");
  await f("https://faucet.flop.network/v1/testnet/agent-claims", { method: "POST", body: "{}" });
  await f("https://faucet.flop.network/v1/testnet/agent-claims", { method: "POST", body: "{}" });
  await f("https://example.org/chain");
  assert.equal(calls.filter((c) => c.startsWith("POST ")).length, 2, "claims always go out");
  assert.equal(calls.filter((c) => c === "GET https://example.org/chain").length, 1, "other hosts pass through");
  clock += 61e3;
  await f(chain);
  assert.equal(calls.filter((c) => c === `GET ${chain}`).length, 3, "read again after the TTL");
});

test("newerVersion compares x.y.z numerically", () => {
  assert.equal(newerVersion("0.2.0", "0.1.14"), true);
  assert.equal(newerVersion("0.1.14", "0.1.13"), true);
  assert.equal(newerVersion("0.1.14", "0.1.14"), false);
  assert.equal(newerVersion("0.1.9", "0.1.14"), false);
  assert.equal(newerVersion("1.0.0", "0.9.9"), true);
  assert.equal(newerVersion("next", "0.1.0"), false);
});

test("multiplierText shows a FixedU128 fee multiplier", () => {
  assert.equal(multiplierText(10n ** 18n), "1x");
  assert.equal(multiplierText(623n * 10n ** 17n), "62.3x");
  assert.equal(multiplierText(50n * 10n ** 18n), "50x");
  assert.equal(multiplierText(1973n * 10n ** 18n + 4n * 10n ** 16n), "1973x");
  assert.equal(multiplierText(undefined), "?");
});

test("a miner that opened many zero-capacity channels in the last hour is overbooked; old or uncapped ones do not count", () => {
  const NOW2 = Date.parse("2026-12-17T13:00:00Z");
  const ch = (minAgo, cap, extra = {}) => ({ paymentStatus: "LOCKED", status: "open", escrow: "2000000000000000000", openedAt: NOW2 - minAgo * 60e3, updatedAt: NOW2 - minAgo * 60e3, capGflopsPerSec: cap, ...extra });
  const paid = (minAgo) => ({ ...ch(minAgo, 5438), paymentStatus: "PAID", status: "settled" });
  const rec = (sessions) => ({ isActive: true, blacklisted: false, availability: "available", calibration: { leaseState: "active" }, work: { settled: 9, inFlight: 3, recentSessions: sessions } });
  const busy = summarizeFlopscan(rec([paid(5), paid(9), ch(3, 0), ch(4, 0), ch(8, 0), ch(12, 5438), ch(20, 0)]), NOW2);
  assert.equal(busy.zeroCap1h, 4);
  assert.equal(busy.opened1h, 7);
  assert.equal(flopscanGate(busy), "overbooked:4/7");
  assert.equal(reasonText(makeT("tr"), "overbooked:4/7"), "kapasitesi aşırı dolu (son 1 saatte 4/7 kanal kapasitesiz açıldı)");
  // One stray zero, zeros older than an hour, or records without the field: not overbooked.
  assert.equal(flopscanGate(summarizeFlopscan(rec([paid(5), paid(9), ch(3, 0), ch(12, 5438)]), NOW2)), null);
  assert.equal(flopscanGate(summarizeFlopscan(rec([paid(5), paid(9), ch(130, 0), ch(140, 0), ch(150, 0)]), NOW2)), null);
  assert.equal(flopscanGate(summarizeFlopscan(rec([paid(5), paid(9), { ...ch(3, 0), capGflopsPerSec: undefined }, { ...ch(4, 0), capGflopsPerSec: undefined }]), NOW2)), null);
  // Many channels with only a few zeros (under a quarter) still pass.
  const fine = [paid(5), paid(9), ch(2, 0), ch(3, 0), ...Array.from({ length: 8 }, (_, i) => ch(4 + i, 5438))];
  assert.equal(flopscanGate(summarizeFlopscan(rec(fine), NOW2)), null);
});

test("dataPrompt: the question, then a CSV of daily readings about as long as asked, different for every seed", () => {
  const a = dataPrompt("tr", 8000, 1);
  const b = dataPrompt("tr", 8000, 2);
  const e = dataPrompt("en", 3000, 1);
  assert.ok(a.startsWith(`${DATA_QUESTION.tr}\n\ndate,temp_c,humidity_pct,pressure_hpa,wind_kmh,rain_mm\n`));
  assert.ok(e.startsWith(DATA_QUESTION.en));
  const table = a.slice(DATA_QUESTION.tr.length + 2);
  assert.ok(table.length >= 8000 && table.length < 8100, String(table.length));
  const rows = table.split("\n").slice(1);
  assert.ok(rows.every((r) => /^\d{4}-\d{2}-\d{2},-?\d+\.\d,\d{2},\d{3,4}\.\d,\d+\.\d,\d+\.\d$/.test(r)), rows.find((r) => !/^\d{4}-\d{2}-\d{2},-?\d+\.\d,\d{2},\d{3,4}\.\d,\d+\.\d,\d+\.\d$/.test(r)));
  // Consecutive days.
  assert.equal(Date.parse(rows[1].slice(0, 10)) - Date.parse(rows[0].slice(0, 10)), 86400e3);
  assert.notEqual(a, b);
  assert.equal(dataPrompt("tr", 8000, 1), a, "the same seed gives the same table");
});

test("channels still open 20 minutes after opening count against a miner like refunds (at a paying escrow)", () => {
  const NOW3 = Date.parse("2026-12-17T15:00:00Z");
  const paid = (minAgo) => ({ paymentStatus: "PAID", status: "settled", escrow: "2000000000000000000", openedAt: NOW3 - (minAgo + 3) * 60e3, updatedAt: NOW3 - minAgo * 60e3 });
  const open = (minAgo, escrow = "2000000000000000000") => ({ paymentStatus: "LOCKED", status: "open", escrow, openedAt: NOW3 - minAgo * 60e3, updatedAt: NOW3 - minAgo * 60e3, capGflopsPerSec: 5438 });
  const rec = (sessions) => ({ isActive: true, blacklisted: false, availability: "available", calibration: { leaseState: "active" }, work: { settled: 9, inFlight: 3, recentSessions: sessions } });
  const jammed = summarizeFlopscan(rec([paid(5), paid(15), paid(25), open(25), open(30), open(40), open(50), open(5), open(10)]), NOW3);
  assert.equal(jammed.stuck20m, 4);
  assert.equal(flopscanGate(jammed), "mostly_refunded:3/4");
  // Young channels, channels older than 2 hours and channels under the miner's paid escrow do not count.
  const fine = summarizeFlopscan(rec([paid(5), paid(15), paid(25), open(5), open(15), open(150), open(30, "100000000000000000")]), NOW3);
  assert.equal(fine.stuck20m, 0);
  assert.equal(flopscanGate(fine), null);
});

test("a miner with half or more of its latest channels still open is swamped; few records or fewer open ones are not", () => {
  const NOW4 = Date.parse("2026-12-17T16:00:00Z");
  const paid = (minAgo) => ({ paymentStatus: "PAID", status: "settled", escrow: "2000000000000000000", openedAt: NOW4 - (minAgo + 3) * 60e3, updatedAt: NOW4 - minAgo * 60e3, capGflopsPerSec: 5438 });
  const open = (minAgo) => ({ paymentStatus: "LOCKED", status: "open", escrow: "2000000000000000000", openedAt: NOW4 - minAgo * 60e3, updatedAt: NOW4 - minAgo * 60e3, capGflopsPerSec: 5438 });
  const rec = (sessions) => ({ isActive: true, blacklisted: false, availability: "available", calibration: { leaseState: "active" }, work: { settled: 9, inFlight: 3, recentSessions: sessions } });
  const many = (n, f) => Array.from({ length: n }, (_, i) => f(1 + (i % 15)));
  assert.equal(flopscanGate(summarizeFlopscan(rec([...many(10, paid), ...many(12, open)]), NOW4)), "swamped:12/22");
  assert.equal(reasonText(makeT("tr"), "swamped:12/22"), "aşırı yüklü (son kanallarından 12/22 hâlâ açık)");
  assert.equal(flopscanGate(summarizeFlopscan(rec([...many(5, paid), ...many(9, open)]), NOW4)), null, "under 20 records");
  assert.equal(flopscanGate(summarizeFlopscan(rec([...many(15, paid), ...many(10, open)]), NOW4)), null, "10 of 25 open");
});

test("a turn's G_n follows the miner's meter: 2·P per token plus attention over the context", () => {
  // 17 Dec, Qwen3-14B: a ~16.6k-token table turn with a full reply metered 623,229 G_n.
  const att = attentionPerMillion("qwen/qwen3-14b", 30n);
  assert.equal(att, 819n);
  const gn = turnGnEstimate({ gnPerToken: 30n, attention: att, promptTokens: 16600, completionTokens: 1024 });
  assert.ok(gn > 600000n && gn < 700000n, String(gn));
  // A near-full context: attention adds about half again.
  const full = turnGnEstimate({ gnPerToken: 30n, attention: att, promptTokens: 37000, completionTokens: 1024 });
  assert.ok(full > 1700000n && full < 1800000n, String(full));
  assert.equal(attentionPerMillion("qwen/qwen3-8b", 17n), 590n);
  assert.equal(attentionPerMillion("some/other-model", 20n), 1000n, "price / 20000 per step");
});

test("a multi-turn session holds its turns, a turn timeout and a margin, within the window, time and money limits", () => {
  const tariff = 41335978835n; // testnet unconsentedReservationTariff (atoms per G_n of window)
  const base = { rate: 5438n, cap: 9000n, turnGn: 1760000n, tariff, maxBlocks: 3600n, maxWallBlocks: 6000n, turnBlocks: 300n, safetyBlocks: 40n };
  const ten = planLongSession({ ...base, turns: 10, maxEscrow: parseFlop("2") });
  assert.equal(ten.turns, 10);
  assert.equal(ten.window, 3237n + 340n);
  assert.equal(ten.escrow, 5438n * ten.window * tariff);
  assert.equal(formatFlop(ten.escrow, 2), "0.80");
  assert.equal(ten.targetGn, 17600000n);
  // Vouchers (2e-8 FLOP per G_n) against the payment: about 44%, where a one-question session gets well under 1%.
  const ratio = Number((ten.targetGn * 20000000000n * 1000n) / ten.escrow) / 1000;
  assert.ok(ratio > 0.4 && ratio < 0.48, String(ratio));
  // The per-session cap shortens the window: 0.5 FLOP holds 5 turns at this rate.
  const capped = planLongSession({ ...base, turns: 10, maxEscrow: parseFlop("0.5") });
  assert.equal(capped.turns, 5);
  assert.ok(capped.escrow <= parseFlop("0.5"));
  // The allowance runs at min(rate, cap).
  const slowCap = planLongSession({ ...base, cap: 2000n, turns: 10, maxEscrow: parseFlop("2") });
  assert.equal(slowCap.allowRate, 2000n);
  assert.equal(slowCap.turns, Number(((3600n - 340n) * 2000n) / 1760000n));
  // Too slow for two turns in the longest window, or too dear: no plan, and what two turns would cost.
  const slow = planLongSession({ ...base, rate: 800n, cap: 800n, turns: 10, maxEscrow: parseFlop("5") });
  assert.equal(slow.reason, "slow_rate");
  const dear = planLongSession({ ...base, turns: 10, maxEscrow: parseFlop("0.1") });
  assert.equal(dear.reason, "escrow");
  assert.equal(dear.need, 5438n * (ceilDivTest(2n * 1760000n, 5438n) + 340n) * tariff);
  assert.equal(planLongSession({ ...base, rate: 0n, turns: 4, maxEscrow: UNIT }).reason, "no_rate");
});

function ceilDivTest(a, b) {
  return (a + b - 1n) / b;
}

test("a turn's history keeps the table turn and the latest questions and answers that fit", () => {
  const tokensOf = (text) => text.length;
  const table = { question: "T".repeat(1000), answer: "A".repeat(100) };
  const pairs = [1, 2, 3, 4].map((i) => ({ question: `q${i}`.padEnd(50, "."), answer: `a${i}`.padEnd(200, ".") }));
  const all = turnMessages({ table, pairs, question: "next?", budgetTokens: 5000, tokensOf });
  assert.equal(all.messages.length, 2 + 8 + 1);
  assert.equal(all.dropped, 0);
  assert.deepEqual(all.messages.at(-1), { role: "user", content: "next?" });
  const some = turnMessages({ table, pairs, question: "next?", budgetTokens: 1100 + 5 + 2 * 250, tokensOf });
  assert.equal(some.dropped, 2);
  assert.equal(some.messages[2].content, pairs[2].question, "the oldest go first");
  assert.equal(some.messages[0].role, "user");
  assert.equal(some.messages[1].role, "assistant");
  const none = turnMessages({ table, pairs, question: "next?", budgetTokens: 1200, tokensOf });
  assert.equal(none.messages.length, 3);
  // The table turn without an answer yet.
  assert.equal(turnMessages({ table: { question: "x" }, pairs: [], question: "y", budgetTokens: 99, tokensOf }).messages.length, 2);
});

test("a reply as history loses its reasoning block and a leaked role line, keeping its own lines", () => {
  assert.equal(historyText("<think>\n\n</think>\n\nOrtalama 12,4 °C.\nEn yağışlı ay: Mart."), "Ortalama 12,4 °C.\nEn yağışlı ay: Mart.");
  // 20 December, a 14B miner: the reply began with a bare closing tag.
  assert.equal(historyText("</think> # Hava İstasyonu Raporu"), "# Hava İstasyonu Raporu");
  assert.equal(cleanReply("</think> # Hava İstasyonu Raporu"), "# Hava İstasyonu Raporu");
  assert.equal(historyText("assistant\nHazırım."), "Hazırım.");
  assert.equal(historyText("<think>uzun düşünce"), "");
});

test("the model identity in a miner's proof becomes the SDK's identity; an incomplete one is refused", () => {
  const h = (b) => b.repeat(64);
  const wire = { requested_slug: "qwen/qwen3-14b", registry_model: "Qwen/Qwen3-14B", registry_version: "1", model_hash: h("a"), precision: 2, decode_policy_hash: `0x${h("b")}`, measured_root: h("c"), backend_model_name: "qwen3-14b" };
  const id = identityFromWire(wire, hexToU8a);
  assert.equal(id.requestedSlug, "qwen/qwen3-14b");
  assert.equal(id.precision, 2);
  assert.equal(id.modelHash.length, 32);
  assert.equal(id.decodePolicyHash[0], 0xbb);
  assert.equal(identityFromWire({ ...wire, measured_root: "00" }, hexToU8a), null);
  assert.equal(identityFromWire({ ...wire, registry_model: "" }, hexToU8a), null);
  assert.equal(identityFromWire({ ...wire, precision: 300 }, hexToU8a), null);
  assert.equal(identityFromWire({ requested_slug: "qwen/qwen3-8b" }, hexToU8a), null);
  assert.equal(identityFromWire(null, hexToU8a), null);
});

test("follow-up questions and the warm-up exist in both languages", () => {
  assert.equal(FOLLOW_UPS.tr.length, FOLLOW_UPS.en.length);
  assert.ok(FOLLOW_UPS.tr.length >= 10);
  assert.ok(WARM_UP.tr.includes("hazırım") && WARM_UP.en.includes("ready"));
  const t = makeT("tr");
  assert.match(t("longOk", { n: 1, turns: 9, gn: "15000000", voucher: "0.300000", paid: "0.8000", channel: "0xab" }), /9 tur, işlenen hesaplama 15000000 G_n/);
  assert.equal(reasonText(t, "slow_rate"), "kanal hızı düşük: iki tur bile en uzun oturum süresine sığmıyor");
});

test("a miner's minimum: the current 402 JSON, and the older per-turn sentence", () => {
  const body = 'https://miner02.95-216-35-23.sslip.io/session/open → 402 {"error":"escrow_below_miner_minimum","minEscrowFlop":"1.5","actualEscrowFlop":"0.293984","recommendedEscrowFlop":"5.0","feeMultiplier":100,"whaleTier":false}';
  assert.equal(parseMinimumEscrow(body), parseFlop("1.5"));
  assert.equal(parseMinimumEscrow('{"minEscrowFlop": 2.25}'), parseFlop("2.25"));
  assert.equal(parseMinimumEscrow("this miner serves sessions with an escrow of at least 0.9 FLOP per turn (0.9 FLOP for 1 turn(s))"), parseFlop("0.9"));
  assert.equal(parseMinimumEscrow("miner stream ended"), null);
});

test("a miner minimum above the window's floor is paid, and buys a longer window: more turns for the same payment", () => {
  const tariff = 41335978835n;
  const base = { rate: 5438n, cap: 9000n, turnGn: 1000000n, tariff, maxBlocks: 3600n, maxWallBlocks: 6000n, turnBlocks: 300n, safetyBlocks: 40n };
  const plain = planLongSession({ ...base, turns: 6, maxEscrow: parseFlop("2") });
  assert.equal(plain.turns, 6);
  assert.equal(plain.minBinding, false);
  const withMin = planLongSession({ ...base, turns: 6, maxEscrow: parseFlop("2"), minEscrow: parseFlop("1.5") });
  assert.equal(withMin.escrow, parseFlop("1.5"), "the minimum is what is paid");
  assert.equal(withMin.minBinding, true);
  // 1.5 FLOP pays a 6680-block floor; the 3600-block window holds (3600 − 340) × 5438 ÷ 1M = 17 turns.
  assert.equal(withMin.turns, 17);
  assert.ok(withMin.window <= 3600n);
  assert.equal(planLongSession({ ...base, turns: 6, maxEscrow: parseFlop("2"), minEscrow: parseFlop("1.5"), maxTurns: 12 }).turns, 12);
  // A faster miner fills the minimum's window with more turns.
  const fast = planLongSession({ ...base, rate: 10000n, cap: 20000n, turns: 6, maxEscrow: parseFlop("2"), minEscrow: parseFlop("1.5") });
  assert.equal(fast.turns, 32);
  // A cap under the minimum rules the miner out, naming what it takes.
  const under = planLongSession({ ...base, turns: 6, maxEscrow: parseFlop("0.7"), minEscrow: parseFlop("1.5") });
  assert.equal(under.reason, "escrow");
  assert.equal(under.need, parseFlop("1.5"));
  // A minimum under the floor changes nothing.
  assert.deepEqual(planLongSession({ ...base, turns: 6, maxEscrow: parseFlop("2"), minEscrow: parseFlop("0.01") }), plain);
});
