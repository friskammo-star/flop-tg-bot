// src/config.mjs: Environment loader, persistent bot settings (0600), and wallet keystore loader.
import { readFileSync, writeFileSync, mkdirSync, renameSync, existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Keyring } from "../../flop-agent/node_modules/@polkadot/keyring/index.js";
import { cryptoWaitReady } from "../../flop-agent/node_modules/@polkadot/util-crypto/index.js";

const HERE = dirname(fileURLToPath(import.meta.url));
export const BOT_ROOT = resolve(HERE, "..");
export const FLOP_AGENT_ROOT = resolve(BOT_ROOT, "..", "flop-agent");

export const RPC_PRESETS = [
  "wss://flop-testnet-rpc.publicnode.com",
  "wss://flop-testnet-rpc.rubynodes.io",
  "wss://testnet.flop.network",
];

export const DEFAULT_SETTINGS = {
  rpc: RPC_PRESETS[0],
  maxFeeMultiplier: 50,         // Safe default 50x; toggleable to 100x in Settings
  perSession: "0.6",            // FLOP
  maxPerSession: "2.5",         // FLOP
  dailyBudget: "20",            // FLOP max spend per UTC day
  defaultSpendMode: "csv",      // "short" | "csv" | "long" (after faucet unlock)
  inputTokens: 16000,           // For csv mode
  maxTokens: 1024,              // For csv mode (short uses 128, long uses 256)
  turns: 5,                     // For long multi-turn mode (2..40)
  parallelWorkers: 2,           // Default 2, hard cap 5
  claimRetriesPerRound: 20,     // Default 20 retries/round
  claimRoundPauseSec: 60,       // Pause between rounds
  scanIntervalMin: 30,          // GitHub HTML miner scan interval
  recoverIntervalMin: 5,        // Auto-recover check interval
  autoRecoverEnabled: true,     // Background recover loop enabled by default
  autoScanEnabled: true,        // Background scanner loop enabled by default
  promptShort: "Reply with one short sentence explaining what a blockchain is.",
  allowUnproven: false,
  lang: "en",
  lastGrantAt: null,            // ISO timestamp of last faucet grant (for auto-detect unlock)
};

export const HARD_MAX_PARALLEL = 5;
export const HARD_MAX_FEE_MULTIPLIER = 100;
export const HARD_MAX_INPUT_TOKENS = 30000;
export const HARD_MAX_TURNS = 40;
export const MIN_SETTLED_FOR_FAUCET_UNLOCK = 425000000000000000n; // 0.425 FLOP to miner
export const VOUCHER_PRICE_PER_GN = 20000000000n; // 0.00000002 FLOP/G_n (18 decimals)

export function loadDotEnv(file = join(BOT_ROOT, ".env")) {
  if (!existsSync(file)) return;
  const lines = readFileSync(file, "utf8").split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = val;
  }
}

export function getStateDir() {
  const dir = process.env.KFA_HOME ?? join(homedir(), ".kriptolia-flop-agent");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  mkdirSync(join(dir, "logs"), { recursive: true, mode: 0o700 });
  return dir;
}

export function writeJsonAtomic(file, obj) {
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode: 0o600 });
  renameSync(tmp, file);
}

export function createSettingsStore(stateDir = getStateDir()) {
  const file = join(stateDir, "bot-settings.json");
  let data = { ...DEFAULT_SETTINGS };
  if (existsSync(file)) {
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      data = { ...DEFAULT_SETTINGS, ...parsed };
    } catch {
      data = { ...DEFAULT_SETTINGS };
    }
  }
  const save = () => writeJsonAtomic(file, data);
  const get = () => ({ ...data });
  const update = (patch) => {
    data = { ...data, ...patch };
    // Clamp numeric guardrails
    data.maxFeeMultiplier = Math.min(HARD_MAX_FEE_MULTIPLIER, Math.max(1, Math.round(Number(data.maxFeeMultiplier) || 50)));
    data.parallelWorkers = Math.min(HARD_MAX_PARALLEL, Math.max(1, Math.round(Number(data.parallelWorkers) || 2)));
    data.claimRetriesPerRound = Math.min(100, Math.max(1, Math.round(Number(data.claimRetriesPerRound) || 20)));
    data.claimRoundPauseSec = Math.min(600, Math.max(10, Math.round(Number(data.claimRoundPauseSec) || 60)));
    data.scanIntervalMin = Math.min(360, Math.max(5, Math.round(Number(data.scanIntervalMin) || 30)));
    data.recoverIntervalMin = Math.min(60, Math.max(1, Math.round(Number(data.recoverIntervalMin) || 5)));
    data.inputTokens = Math.min(HARD_MAX_INPUT_TOKENS, Math.max(0, Math.round(Number(data.inputTokens) || 0)));
    data.turns = Math.min(HARD_MAX_TURNS, Math.max(2, Math.round(Number(data.turns) || 5)));
    if (!["short", "csv", "long"].includes(data.defaultSpendMode)) data.defaultSpendMode = "csv";
    save();
    return get();
  };
  save();
  return { file, get, update, save };
}

export function discoverWalletFiles(stateDir = getStateDir()) {
  if (process.env.FLOP_KEYSTORE && existsSync(process.env.FLOP_KEYSTORE)) {
    const ks = resolve(process.env.FLOP_KEYSTORE);
    const short = ks.match(/flop-wallet-([A-Za-z0-9]+)\.json$/)?.[1];
    const backup = short ? join(stateDir, `wallet-backup-${short}.json`) : null;
    return { keystorePath: ks, backupPath: backup && existsSync(backup) ? backup : null };
  }
  const files = readdirSync(stateDir).filter((f) => /^flop-wallet-.*\.json$/.test(f)).sort();
  if (files.length === 0) throw new Error(`No flop-wallet-*.json found in ${stateDir}`);
  const keystorePath = join(stateDir, files[0]);
  const short = files[0].replace(/^flop-wallet-/, "").replace(/\.json$/, "");
  const backupCandidate = join(stateDir, `wallet-backup-${short}.json`);
  const backupPath = existsSync(backupCandidate) ? backupCandidate : null;
  return { keystorePath, backupPath };
}

export async function loadActiveWallet(stateDir = getStateDir()) {
  await cryptoWaitReady();
  const { keystorePath, backupPath } = discoverWalletFiles(stateDir);
  const keystoreJson = JSON.parse(readFileSync(keystorePath, "utf8"));
  let password = process.env.FLOP_KEY_PASSWORD ?? null;
  let backupMeta = null;
  if (backupPath) {
    try {
      backupMeta = JSON.parse(readFileSync(backupPath, "utf8"));
      if (!password && typeof backupMeta.password === "string") password = backupMeta.password;
    } catch {
      backupMeta = null;
    }
  }
  if (!password) throw new Error("FLOP_KEY_PASSWORD is not set and no wallet-backup-*.json password found");
  const pair = new Keyring({ ss58Format: 42 }).addFromJson(keystoreJson);
  pair.unlock(password);
  return {
    pair,
    address: pair.address,
    type: pair.type,
    keystorePath,
    backupPath,
    hasBackupSecrets: Boolean(backupMeta?.mnemonic && backupMeta?.password),
    readSecrets: () => {
      if (!backupPath || !existsSync(backupPath)) return null;
      const b = JSON.parse(readFileSync(backupPath, "utf8"));
      return { address: b.address, mnemonic: b.mnemonic ?? null, password: b.password ?? null };
    },
  };
}
