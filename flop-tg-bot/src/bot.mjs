// src/bot.mjs: Entry point for FLOP Agent Telegram Bot (grammY long polling).
// Supports creating & switching wallets directly from Telegram, plus zero-wallet onboarding.
// Uses HTML parse_mode everywhere so underscores (G_n, addresses, hashes) never break messages.
import { Bot, InputFile, InlineKeyboard } from "grammy";
import {
  loadDotEnv,
  createSettingsStore,
  loadActiveWallet,
  loadWalletByFile,
  listWalletFiles,
  createNewWallet,
  getWalletLabel,
  setWalletLabel,
  getStateDir,
} from "./config.mjs";
import { ChainHub, JournalStore } from "./chain.mjs";
import { WorkerManager } from "./workers.mjs";
import { rankLiveMiners } from "./scanner.mjs";
import {
  escHtml,
  renderMainMenu,
  renderNoWalletMenu,
  renderClaimMenu,
  renderSpendMenu,
  renderStatusMenu,
  renderMinersMenu,
  renderRecoverMenu,
  renderWorkersMenu,
  renderBackupMenu,
  renderCreateWalletConfirm,
  renderWalletListMenu,
  renderSettingsMenu,
  nextRpc,
} from "./menus.mjs";

loadDotEnv();
if (process.env.FLOP_RPC_TIMEOUT_MS === undefined) process.env.FLOP_RPC_TIMEOUT_MS = "60000";

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const OWNER_ID = Number.parseInt(process.env.OWNER_TELEGRAM_ID ?? "", 10);

if (!BOT_TOKEN) {
  console.error("ERROR: TELEGRAM_BOT_TOKEN is missing. Set it in environment or .env");
  process.exit(1);
}
if (!Number.isInteger(OWNER_ID) || OWNER_ID <= 0) {
  console.error("ERROR: OWNER_TELEGRAM_ID is missing or invalid. Set your numeric Telegram user ID.");
  process.exit(1);
}

const stateDir = getStateDir();
const settings = createSettingsStore(stateDir);
const bot = new Bot(BOT_TOKEN);

let wallet = await loadActiveWallet(stateDir, settings.get().activeWalletFile);
let chain = null;
let wm = null;
let pendingInputField = null;
const liveMessages = new Map(); // workerId -> { messageId, lastEditAt, timer }

async function sendAlert(text) {
  try {
    await bot.api.sendMessage(OWNER_ID, text, { parse_mode: "HTML" });
  } catch (e) {
    console.error("sendAlert HTML failed:", e?.message ?? e);
    try {
      await bot.api.sendMessage(OWNER_ID, text.replace(/<[^>]+>/g, ""));
    } catch (e2) {
      console.error("sendAlert plain fallback failed:", e2?.message ?? e2);
    }
  }
}

function formatLiveWorker(snap) {
  const lines = [
    `📺 <b>Live Status: ${escHtml(snap.label)}</b>`,
    `State: <b>${snap.running ? "🟢 RUNNING" : "⚪ IDLE"}</b> (${escHtml(snap.status)})`,
    snap.detail ? `Detail: ${escHtml(snap.detail)}` : "",
    "",
    `<pre>${escHtml(snap.logs.length > 0 ? snap.logs.slice(-8).join("\n") : "(belum ada log)")}</pre>`,
    `Update: ${new Date().toISOString().slice(11, 19)} UTC`,
  ].filter((l) => l !== "");
  return lines.join("\n");
}

function scheduleLiveEdit(workerId) {
  if (!wm) return;
  const entry = liveMessages.get(workerId);
  if (!entry || entry.timer) return;
  const elapsed = Date.now() - entry.lastEditAt;
  const delay = Math.max(2500, 4000 - elapsed);
  entry.timer = setTimeout(async () => {
    entry.timer = null;
    const snap = wm?.getWorkerSnapshot(workerId);
    if (!snap) return;
    try {
      await bot.api.editMessageText(OWNER_ID, entry.messageId, formatLiveWorker(snap), {
        parse_mode: "HTML",
        reply_markup: new InlineKeyboard().text("🔄 Refresh", `live:${workerId}`).text("⬅️ Menu", "menu:workers"),
      });
      entry.lastEditAt = Date.now();
    } catch (e) {
      if (/message to edit not found/i.test(String(e?.message ?? ""))) {
        liveMessages.delete(workerId);
      }
    }
  }, delay);
  entry.timer.unref?.();
}

function initRuntimeForWallet(w) {
  wallet = w;
  chain = new ChainHub(wallet, settings, stateDir);
  chain.acquireLock();
  wm = new WorkerManager(chain, settings);
  wm.on("alert", ({ text }) => sendAlert(text));
  wm.on("status", (workerId) => scheduleLiveEdit(workerId));
  settings.update({ activeWalletFile: wallet.file });

  const s = settings.get();
  if (s.autoScanEnabled) wm.startScannerWorker();
  if (s.autoRecoverEnabled) wm.startRecoverWorker();
}

if (wallet) initRuntimeForWallet(wallet);

// Strict owner-only whitelist middleware: silently drop unauthorized users
bot.use(async (ctx, next) => {
  if (ctx.from?.id !== OWNER_ID) return;
  const tag = ctx.callbackQuery?.data ?? ctx.message?.text?.slice(0, 32) ?? "update";
  console.log(`[TG] ${tag}`);
  return next();
});

bot.catch((err) => {
  console.error("[BOT ERROR]", err.error?.message ?? err.error ?? err);
});

async function safeEdit(ctx, payload) {
  try {
    await ctx.editMessageText(payload.text, {
      parse_mode: "HTML",
      reply_markup: payload.reply_markup,
    });
  } catch (e) {
    if (/message is not modified/i.test(String(e?.message ?? ""))) return;
    console.error("safeEdit failed:", e?.message ?? e);
    try {
      await ctx.reply(payload.text, {
        parse_mode: "HTML",
        reply_markup: payload.reply_markup,
      });
    } catch (e2) {
      console.error("safeEdit reply fallback failed:", e2?.message ?? e2);
      await ctx.reply(payload.text.replace(/<[^>]+>/g, ""), { reply_markup: payload.reply_markup }).catch(() => {});
    }
  }
}

const activeLabelOf = () => (wallet ? getWalletLabel(settings.get(), wallet.file, wallet.short) : null);

async function buildWalletsOverview() {
  const s = settings.get();
  const list = listWalletFiles(stateDir, s);
  const addrs = list.map((w) => w.address).filter(Boolean);
  let balances = new Map();
  try {
    balances = await chain.fetchBalancesForAddresses(addrs);
  } catch {
    for (const a of addrs) balances.set(a, null);
  }
  const journals = new Map();
  for (const w of list) {
    if (!w.address) continue;
    try {
      const store = w.address === wallet.address ? chain.journal : new JournalStore(w.address, stateDir);
      const lastGrant = w.address === wallet.address ? s.lastGrantAt : null;
      journals.set(w.address, store.getSummary(lastGrant));
    } catch { /* ignore */ }
  }
  return renderWalletListMenu(list, wallet.file, balances, journals);
}

function sendMain(ctx, edit = false) {
  const payload = wallet && wm
    ? renderMainMenu(wallet, wm.getAllSnapshots(), chain.journal.getSummary(settings.get().lastGrantAt), activeLabelOf())
    : renderNoWalletMenu();
  if (edit) return safeEdit(ctx, payload);
  return ctx.reply(payload.text, { parse_mode: "HTML", reply_markup: payload.reply_markup });
}

bot.command(["start", "menu"], async (ctx) => {
  pendingInputField = null;
  await sendMain(ctx, false);
});

bot.command("status", async (ctx) => {
  if (!wallet || !wm) return sendMain(ctx, false);
  const payload = await renderStatusMenu(wm, settings.get());
  await ctx.reply(payload.text, { parse_mode: "HTML", reply_markup: payload.reply_markup });
});

bot.command("wallet", async (ctx) => {
  if (!wallet) return sendMain(ctx, false);
  const payload = renderBackupMenu(wallet, listWalletFiles(stateDir, settings.get()), activeLabelOf());
  await ctx.reply(payload.text, { parse_mode: "HTML", reply_markup: payload.reply_markup });
});

bot.command("wallets", async (ctx) => {
  if (!wallet || !chain) return sendMain(ctx, false);
  const payload = await buildWalletsOverview();
  await ctx.reply(payload.text, { parse_mode: "HTML", reply_markup: payload.reply_markup });
});

bot.on("callback_query:data", async (ctx) => {
  const data = ctx.callbackQuery.data;
  await ctx.answerCallbackQuery().catch(() => {});
  const s = settings.get();

  try {
    // Actions allowed even when no wallet exists yet
    if (data === "menu:main") {
      pendingInputField = null;
      return sendMain(ctx, true);
    }
    if (data === "wallet:create:ask") {
      return safeEdit(ctx, renderCreateWalletConfirm(Boolean(wallet)));
    }
    if (data === "wallet:create:confirm") {
      const created = await createNewWallet(stateDir);
      const wasEmpty = !wallet;
      if (wasEmpty) {
        initRuntimeForWallet(created);
      }

      // Send encrypted keystore JSON immediately
      await ctx.replyWithDocument(new InputFile(created.keystorePath), {
        caption: `🔐 Keystore terenkripsi wallet baru:\n<code>${escHtml(created.address)}</code>`,
        parse_mode: "HTML",
      });

      // Send plaintext mnemonic/password with 60s auto-delete
      const secretMsg = await ctx.reply(
        [
          "🆕 <b>WALLET BARU BERHASIL DIBUAT (hapus otomatis 60s)</b>",
          `Address: <code>${escHtml(created.address)}</code>`,
          `Type: <code>${escHtml(created.type)}</code> (SS58: 42)`,
          `Mnemonic: <code>${escHtml(created.mnemonic)}</code>`,
          `Password: <code>${escHtml(created.password)}</code>`,
          "",
          "<i>Segera catat &amp; simpan mnemonic + password di tempat aman! Pesan ini akan dihapus otomatis dalam 60 detik.</i>",
        ].join("\n"),
        { parse_mode: "HTML" }
      );
      setTimeout(() => {
        bot.api.deleteMessage(OWNER_ID, secretMsg.message_id).catch(() => {});
      }, 60000).unref?.();

      if (wasEmpty) {
        return sendMain(ctx, false);
      }
      const kb = new InlineKeyboard()
        .text("🔀 Jadikan Wallet Aktif", `wallet:switch:${created.short}`)
        .text("👛 Wallet & Backup", "menu:backup");
      return ctx.reply(
        `Wallet baru <code>${escHtml(created.address)}</code> tersimpan. Mau langsung dipakai sebagai wallet aktif?`,
        { parse_mode: "HTML", reply_markup: kb }
      );
    }

    // All remaining actions require an active wallet
    if (!wallet || !chain || !wm) {
      return sendMain(ctx, true);
    }

    if (data === "wallet:list" || data === "wallet:overview") {
      await ctx.editMessageText("📋 Mengambil saldo &amp; journal semua wallet...", { parse_mode: "HTML" }).catch(() => {});
      return safeEdit(ctx, await buildWalletsOverview());
    }
    if (data === "wallet:rename:ask") {
      pendingInputField = { type: "renameWallet", file: wallet.file };
      const curLabel = activeLabelOf();
      return ctx.reply(
        `🏷 Kirim nama/label baru untuk wallet <code>${escHtml(wallet.address)}</code> (saat ini: <b>${escHtml(curLabel)}</b>, maks 24 karakter, kirim <code>-</code> untuk hapus label, atau /menu untuk batal):`,
        { parse_mode: "HTML" }
      );
    }
    if (data.startsWith("wallet:switch:")) {
      const targetShort = data.slice("wallet:switch:".length);
      const nextWallet = await loadWalletByFile(targetShort, stateDir);
      wm.stopAll();
      liveMessages.clear();
      await chain.switchWallet(nextWallet);
      wallet = nextWallet;
      wm.lastRanked = null;
      settings.update({ activeWalletFile: nextWallet.file, lastGrantAt: null });
      const label = activeLabelOf();
      const sum = chain.journal.getSummary(null);
      await ctx.reply(`🔄 Wallet aktif diganti ke <b>${escHtml(label)}</b>:\n<code>${escHtml(wallet.address)}</code>`, { parse_mode: "HTML" });
      return safeEdit(ctx, renderMainMenu(wallet, wm.getAllSnapshots(), sum, label));
    }

    if (data === "menu:claim") return safeEdit(ctx, renderClaimMenu(wm, s));
    if (data === "menu:spend") return safeEdit(ctx, renderSpendMenu(wm, s));
    if (data === "menu:status") return safeEdit(ctx, await renderStatusMenu(wm, s));
    if (data === "menu:miners") return safeEdit(ctx, renderMinersMenu(wm));
    if (data === "menu:recover") return safeEdit(ctx, renderRecoverMenu(wm, s));
    if (data === "menu:workers") return safeEdit(ctx, renderWorkersMenu(wm, s));
    if (data === "menu:backup") return safeEdit(ctx, renderBackupMenu(wallet, listWalletFiles(stateDir, s), activeLabelOf()));
    if (data === "menu:settings") return safeEdit(ctx, renderSettingsMenu(s));

    // Claim actions
    if (data === "claim:single") {
      wm.startClaimWorker({ infinite: false });
      return safeEdit(ctx, renderClaimMenu(wm, s));
    }
    if (data === "claim:infinite") {
      wm.startClaimWorker({ infinite: true });
      return safeEdit(ctx, renderClaimMenu(wm, s));
    }
    if (data === "claim:stop") {
      wm.stopWorker("claim");
      return safeEdit(ctx, renderClaimMenu(wm, s));
    }

    // Spend actions
    if (data.startsWith("spend:")) {
      const [, mode, countStr] = data.split(":");
      if (mode === "stop") wm.stopWorker("spend");
      else wm.startSpendPool({ mode, sessions: Number(countStr) || 1 });
      return safeEdit(ctx, renderSpendMenu(wm, settings.get()));
    }

    // Miners actions
    if (data === "miners:scrape") {
      await ctx.editMessageText("🌐 Scraping GitHub HTML issues...", { parse_mode: "HTML" }).catch(() => {});
      await wm.runScanOnce();
      return safeEdit(ctx, renderMinersMenu(wm));
    }
    if (data === "miners:rank") {
      await ctx.editMessageText("🔍 Checking live miners (proof + capacity + FLOPScan)...", { parse_mode: "HTML" }).catch(() => {});
      const ranked = await rankLiveMiners(chain);
      wm.lastRanked = { at: new Date().toISOString(), ok: ranked.ok, skipped: ranked.skipped };
      return safeEdit(ctx, renderMinersMenu(wm));
    }
    if (data === "miners:toggle") {
      if (wm.workers.scanner.running) {
        wm.stopWorker("scanner");
        settings.update({ autoScanEnabled: false });
      } else {
        wm.startScannerWorker();
        settings.update({ autoScanEnabled: true });
      }
      return safeEdit(ctx, renderMinersMenu(wm));
    }

    // Recover actions
    if (data === "recover:now") {
      await wm.runRecoverOnce({ send: true });
      return safeEdit(ctx, renderRecoverMenu(wm, settings.get()));
    }
    if (data === "recover:toggle") {
      if (wm.workers.recover.running) {
        wm.stopWorker("recover");
        settings.update({ autoRecoverEnabled: false });
      } else {
        wm.startRecoverWorker();
        settings.update({ autoRecoverEnabled: true });
      }
      return safeEdit(ctx, renderRecoverMenu(wm, settings.get()));
    }

    // Workers / Auto-Pilot actions
    if (data === "worker:autopilot") {
      if (wm.workers.autopilot.running) wm.stopWorker("autopilot");
      else wm.startAutopilot();
      return safeEdit(ctx, renderWorkersMenu(wm, settings.get()));
    }
    if (data === "worker:stopall") {
      wm.stopAll();
      return safeEdit(ctx, renderWorkersMenu(wm, settings.get()));
    }
    if (data.startsWith("worker:par:")) {
      const delta = Number(data.split(":")[2]);
      const next = settings.update({ parallelWorkers: s.parallelWorkers + delta });
      return safeEdit(ctx, renderWorkersMenu(wm, next));
    }

    // Live edited status message
    if (data.startsWith("live:")) {
      const workerId = data.split(":")[1];
      const snap = wm.getWorkerSnapshot(workerId);
      if (!snap) return;
      const sent = await ctx.reply(formatLiveWorker(snap), {
        parse_mode: "HTML",
        reply_markup: new InlineKeyboard().text("🔄 Refresh", `live:${workerId}`).text("⬅️ Menu", "menu:workers"),
      });
      liveMessages.set(workerId, { messageId: sent.message_id, lastEditAt: Date.now(), timer: null });
      return;
    }

    // Logs viewer
    if (data.startsWith("log:")) {
      const workerId = data.split(":")[1];
      const snap = wm.getWorkerSnapshot(workerId);
      if (!snap) return;
      const text = snap.logs.length > 0 ? snap.logs.slice(-20).join("\n") : "(kosong)";
      return safeEdit(ctx, {
        text: `📜 <b>Log ${escHtml(snap.label)}</b>\n<pre>${escHtml(text.slice(-3500))}</pre>`,
        reply_markup: new InlineKeyboard().text("🔄 Refresh", `log:${workerId}`).text("⬅️ Workers", "menu:workers"),
      });
    }

    // Backup actions (2-step confirm + 60s auto-delete for mnemonic/password)
    if (data === "backup:keystore") {
      await ctx.replyWithDocument(new InputFile(wallet.keystorePath), {
        caption: `🔐 Keystore terenkripsi untuk <code>${escHtml(wallet.address)}</code> (tanpa password).`,
        parse_mode: "HTML",
      });
      return;
    }
    if (data === "backup:secrets:ask") {
      return safeEdit(ctx, {
        text: "⚠️ <b>Konfirmasi Langkah 2</b>\nKamu akan menampilkan <b>mnemonic &amp; password plaintext</b> di chat ini.\nPesan akan <b>otomatis dihapus dalam 60 detik</b>.\nYakin lanjut?",
        reply_markup: new InlineKeyboard()
          .text("✅ Ya, tampilkan 60s", "backup:secrets:confirm")
          .text("❌ Batal", "menu:backup"),
      });
    }
    if (data === "backup:secrets:confirm") {
      const secrets = wallet.readSecrets();
      if (!secrets) {
        return ctx.reply("File backup mnemonic/password tidak ditemukan di VM ini.");
      }
      const msg = await ctx.reply(
        `🔐 <b>RAHASIA WALLET (hapus otomatis 60s)</b>\nAddress: <code>${escHtml(secrets.address)}</code>\nMnemonic: <code>${escHtml(secrets.mnemonic)}</code>\nPassword: <code>${escHtml(secrets.password)}</code>`,
        { parse_mode: "HTML" }
      );
      setTimeout(() => {
        bot.api.deleteMessage(OWNER_ID, msg.message_id).catch(() => {});
      }, 60000).unref?.();
      return safeEdit(ctx, renderBackupMenu(wallet, listWalletFiles(stateDir, settings.get()), activeLabelOf()));
    }

    // Settings quick toggles
    if (data === "set:toggleFee") {
      const next = settings.update({ maxFeeMultiplier: s.maxFeeMultiplier === 50 ? 100 : 50 });
      return safeEdit(ctx, renderSettingsMenu(next));
    }
    if (data === "set:cycleMode") {
      const order = ["short", "csv", "long"];
      const next = settings.update({ defaultSpendMode: order[(order.indexOf(s.defaultSpendMode) + 1) % order.length] });
      return safeEdit(ctx, renderSettingsMenu(next));
    }
    if (data === "set:cycleRpc") {
      const next = settings.update({ rpc: nextRpc(s.rpc) });
      await chain.disconnect();
      return safeEdit(ctx, renderSettingsMenu(next));
    }
    if (data === "set:toggleUnproven") {
      const next = settings.update({ allowUnproven: !s.allowUnproven });
      return safeEdit(ctx, renderSettingsMenu(next));
    }
    if (data.startsWith("ask:")) {
      pendingInputField = data.split(":")[1];
      await ctx.reply(`Kirim nilai baru untuk <b>${escHtml(pendingInputField)}</b> (atau ketik /menu untuk batal):`, { parse_mode: "HTML" });
    }
  } catch (e) {
    console.error("callback handler error:", e?.message ?? e);
    await ctx.reply(`⚠️ Error: ${escHtml(String(e?.message ?? e).slice(0, 250))}`).catch(() => {});
  }
});

bot.on("message:text", async (ctx) => {
  if (!pendingInputField) return;
  const field = pendingInputField;
  pendingInputField = null;
  const val = ctx.message.text.trim();

  if (field && typeof field === "object" && field.type === "renameWallet") {
    const newLabel = val === "-" ? "" : val;
    const nextSettings = setWalletLabel(settings, field.file, newLabel);
    const savedLabel = getWalletLabel(nextSettings, field.file, wallet?.short);
    const payload = renderBackupMenu(wallet, listWalletFiles(stateDir, nextSettings), savedLabel);
    return ctx.reply(`✅ Label wallet diperbarui menjadi <b>${escHtml(savedLabel)}</b>.\n\n${payload.text}`, {
      parse_mode: "HTML",
      reply_markup: payload.reply_markup,
    });
  }

  const patch = {};
  if (["perSession", "maxPerSession", "dailyBudget"].includes(field)) {
    if (!/^\d+(?:[.,]\d{1,6})?$/.test(val)) return ctx.reply("Masukkan angka FLOP valid, contoh: 0.6 atau 20");
    patch[field] = val.replace(",", ".");
  } else {
    const n = Number.parseInt(val, 10);
    if (!Number.isInteger(n) || n <= 0) return ctx.reply("Masukkan bilangan bulat positif.");
    patch[field] = n;
  }
  const next = settings.update(patch);
  const payload = renderSettingsMenu(next);
  await ctx.reply(`✅ <b>${escHtml(field)}</b> diperbarui.\n\n${payload.text}`, {
    parse_mode: "HTML",
    reply_markup: payload.reply_markup,
  });
});

const shutdown = async (sig) => {
  console.log(`Received ${sig}, shutting down cleanly...`);
  wm?.stopAll();
  bot.stop();
  await chain?.disconnect().catch(() => {});
  chain?.releaseLock();
  process.exit(0);
};
process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));

const bootSettings = settings.get();
if (wallet) {
  console.log(`FLOP Telegram Bot started for wallet ${wallet.address} (owner ${OWNER_ID})`);
  await sendAlert(`🟢 <b>FLOP Agent Bot Online</b>\nWallet: <code>${escHtml(wallet.address)}</code>\nAuto-Scan: <b>${bootSettings.autoScanEnabled ? "ON" : "OFF"}</b> | Auto-Recover: <b>${bootSettings.autoRecoverEnabled ? "ON" : "OFF"}</b>`);
} else {
  console.log(`FLOP Telegram Bot started with NO wallet yet (owner ${OWNER_ID})`);
  await sendAlert("🟢 <b>FLOP Agent Bot Online</b>\nBelum ada wallet ditemukan — kirim /start lalu tekan <b>➕ Create New Wallet</b>.");
}
await bot.start();
