import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createSettingsStore,
  createNewWallet,
  listWalletFiles,
  loadActiveWallet,
  loadWalletByFile,
  sanitizeWalletLabel,
  getWalletLabel,
  setWalletLabel,
  HARD_MAX_PARALLEL,
  HARD_MAX_FEE_MULTIPLIER,
} from "../src/config.mjs";
import { AsyncMutex, JournalStore } from "../src/chain.mjs";
import { MinerReservationSet } from "../src/workers.mjs";
import {
  mainMenuKeyboard,
  renderNoWalletMenu,
  renderCreateWalletConfirm,
  renderWalletListMenu,
  renderBackupMenu,
  renderSettingsMenu,
  nextRpc,
} from "../src/menus.mjs";

test("settings store persists and clamps guardrails", () => {
  const dir = mkdtempSync(join(tmpdir(), "flop-bot-test-"));
  try {
    const store = createSettingsStore(dir);
    assert.equal(store.get().maxFeeMultiplier, 50);
    assert.equal(store.get().parallelWorkers, 2);
    assert.equal(store.get().claimRetriesPerRound, 20);

    const updated = store.update({
      parallelWorkers: 99,
      maxFeeMultiplier: 500,
      defaultSpendMode: "invalid",
      dailyBudget: "15",
    });
    assert.equal(updated.parallelWorkers, HARD_MAX_PARALLEL);
    assert.equal(updated.maxFeeMultiplier, HARD_MAX_FEE_MULTIPLIER);
    assert.equal(updated.defaultSpendMode, "csv");
    assert.equal(updated.dailyBudget, "15");

    // Reload from disk confirms persistence
    const reloaded = createSettingsStore(dir);
    assert.equal(reloaded.get().dailyBudget, "15");
    assert.equal(reloaded.get().parallelWorkers, HARD_MAX_PARALLEL);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AsyncMutex serializes concurrent tasks strictly in FIFO order", async () => {
  const mutex = new AsyncMutex();
  const order = [];
  await Promise.all([
    mutex.run(async () => {
      order.push("1-start");
      await new Promise((r) => setTimeout(r, 30));
      order.push("1-end");
    }),
    mutex.run(async () => {
      order.push("2-start");
      await new Promise((r) => setTimeout(r, 10));
      order.push("2-end");
    }),
    mutex.run(async () => {
      order.push("3-start");
      order.push("3-end");
    }),
  ]);
  assert.deepEqual(order, ["1-start", "1-end", "2-start", "2-end", "3-start", "3-end"]);
  assert.equal(mutex.busy, false);
});

test("JournalStore tracks settled, pending, today spend, and paidSinceGrant", () => {
  const dir = mkdtempSync(join(tmpdir(), "flop-bot-j-"));
  try {
    const j = new JournalStore("5TestAddr", dir);
    const nowIso = new Date().toISOString();
    j.upsertChannel({
      id: "c1",
      channelId: "0x1111",
      status: "settled",
      escrow: "600000000000000000",
      minerPaid: "510000000000000000",
      aggregateGn: "2500",
      createdAt: nowIso,
      finishedAt: nowIso,
    });
    j.upsertChannel({
      id: "c2",
      channelId: "0x2222",
      status: "prepared",
      escrow: "600000000000000000",
      createdAt: nowIso,
    });
    const sum = j.getSummary(null);
    assert.equal(sum.settledCount, 1);
    assert.equal(sum.pendingCount, 1);
    assert.equal(sum.totalMinerPaid, 510000000000000000n);
    assert.equal(sum.spentToday, 600000000000000000n);
    assert.equal(sum.totalGn, 2500n);
    assert.equal(sum.paidSinceGrant, 510000000000000000n);

    // After a newer grant timestamp, paidSinceGrant resets to 0
    const future = new Date(Date.now() + 60000).toISOString();
    assert.equal(j.getSummary(future).paidSinceGrant, 0n);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MinerReservationSet prevents two parallel workers picking the same miner", () => {
  const set = new MinerReservationSet();
  assert.equal(set.reserve("minerA", "W1"), true);
  assert.equal(set.reserve("minerA", "W2"), false);
  assert.equal(set.reserve("minerB", "W2"), true);
  assert.equal(set.size, 2);
  set.release("minerA", "W2"); // wrong owner cannot release
  assert.equal(set.size, 2);
  set.release("minerA", "W1");
  assert.equal(set.reserve("minerA", "W2"), true);
});

test("menus build keyboards and rotate RPC presets", () => {
  const kb = mainMenuKeyboard();
  assert.ok(kb.inline_keyboard.length === 4);
  const view = renderSettingsMenu({
    rpc: "wss://flop-testnet-rpc.publicnode.com",
    maxFeeMultiplier: 50,
    perSession: "0.6",
    maxPerSession: "2.5",
    dailyBudget: "20",
    defaultSpendMode: "csv",
    inputTokens: 16000,
    turns: 5,
    claimRetriesPerRound: 20,
    scanIntervalMin: 30,
    recoverIntervalMin: 5,
    allowUnproven: false,
  });
  assert.match(view.text, /50x/);
  assert.equal(nextRpc("wss://flop-testnet-rpc.publicnode.com"), "wss://flop-testnet-rpc.rubynodes.io");
  assert.match(renderNoWalletMenu().text, /Belum ada file wallet/);
  assert.match(renderCreateWalletConfirm(false).text, /sr25519/);
});

test("createNewWallet creates, persists, lists, loads, and switches sr25519 wallets", async () => {
  const dir = mkdtempSync(join(tmpdir(), "flop-bot-w-"));
  try {
    // Empty dir returns null instead of throwing
    assert.equal(await loadActiveWallet(dir), null);

    const w1 = await createNewWallet(dir);
    assert.equal(w1.type, "sr25519");
    assert.match(w1.address, /^5[1-9A-HJ-NP-Za-km-z]{47}$/);
    assert.equal(w1.mnemonic.split(" ").length, 12);
    assert.equal(w1.hasBackupSecrets, true);

    const w2 = await createNewWallet(dir);
    assert.notEqual(w1.address, w2.address);

    const list = listWalletFiles(dir);
    assert.equal(list.length, 2);

    const store = createSettingsStore(dir);
    assert.equal(sanitizeWalletLabel("  Wallet\nSatu  "), "Wallet Satu");
    assert.equal(sanitizeWalletLabel("A".repeat(40)).length, 24);
    const s1 = setWalletLabel(store, w1.file, "Utama");
    const s2 = setWalletLabel(store, w2.file, "Cadangan");
    assert.equal(getWalletLabel(s1, w1.file), "Utama");
    assert.equal(getWalletLabel(s2, w2.file), "Cadangan");

    const labeledList = listWalletFiles(dir, s2);
    assert.equal(labeledList.find((w) => w.file === w1.file).label, "Utama");
    assert.equal(labeledList.find((w) => w.file === w2.file).label, "Cadangan");
    assert.ok(labeledList.every((w) => typeof w.createdAt === "string"));

    const loaded = await loadWalletByFile(w2.short, dir);
    assert.equal(loaded.address, w2.address);

    const preferred = await loadActiveWallet(dir, w2.file);
    assert.equal(preferred.address, w2.address);

    const backupMenu = renderBackupMenu(w1, labeledList, "Utama");
    assert.match(backupMenu.text, /Utama/);
    assert.match(backupMenu.text, /Create New Wallet/);

    const balances = new Map([
      [w1.address, 12000000000000000000n],
      [w2.address, 3500000000000000000n],
    ]);
    const journals = new Map([
      [w1.address, { settledCount: 2, pendingCount: 1, totalGn: 4696n, paidSinceGrant: 510000000000000000n }],
      [w2.address, { settledCount: 0, pendingCount: 0, totalGn: 0n, paidSinceGrant: 0n }],
    ]);
    const switchMenu = renderWalletListMenu(labeledList, w1.file, balances, journals);
    assert.match(switchMenu.text, /Ringkasan/);
    assert.match(switchMenu.text, /Utama/);
    assert.match(switchMenu.text, /Cadangan/);
    assert.match(switchMenu.text, /15\.5000 FLOP/);
    assert.match(switchMenu.text, /4696 G_n/);
    assert.match(switchMenu.text, /🚰OK/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
