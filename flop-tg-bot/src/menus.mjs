// src/menus.mjs: Inline keyboards and HTML formatters for all bot menus.
// Uses Telegram HTML parse_mode so underscores (e.g. G_n, channel IDs) never break parsing.
import { InlineKeyboard } from "grammy";
import { formatFlop, minBig, multiplierText } from "../../flop-agent/lib.mjs";
import { RPC_PRESETS, MIN_SETTLED_FOR_FAUCET_UNLOCK, VOUCHER_PRICE_PER_GN } from "./config.mjs";

export const escHtml = (s) =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

const shortAddr = (a) => (a && a.length > 14 ? `${a.slice(0, 6)}…${a.slice(-6)}` : a ?? "-");
const shortTime = (iso) => (iso ? String(iso).slice(11, 19) : "-");

export function mainMenuKeyboard() {
  return new InlineKeyboard()
    .text("🚰 Claim Faucet", "menu:claim")
    .text("⚡ Spend Inference", "menu:spend")
    .row()
    .text("📊 Status", "menu:status")
    .text("⛏ Miners", "menu:miners")
    .row()
    .text("🔄 Recover", "menu:recover")
    .text("🤖 Workers / Auto-Pilot", "menu:workers")
    .row()
    .text("👛 Wallet & Backup", "menu:backup")
    .text("⚙️ Settings", "menu:settings");
}

export function renderNoWalletMenu() {
  const kb = new InlineKeyboard()
    .text("➕ Create New Wallet", "wallet:create:ask");
  return {
    text: [
      "🤖 <b>FLOP Agent Control Bot</b>",
      "",
      "Belum ada file wallet (<code>flop-wallet-*.json</code>) di VPS ini.",
      "Tekan tombol di bawah untuk membuat wallet <code>sr25519</code> baru langsung dari Telegram.",
      "",
      "<i>Catatan: aturan FLOP Testnet menghitung beberapa wallet milik 1 orang sebagai 1 peserta.</i>",
    ].join("\n"),
    reply_markup: kb,
  };
}

export function renderMainMenu(wallet, workers, journalSummary = null, walletLabel = null) {
  if (!wallet) return renderNoWalletMenu();
  const running = workers.filter((w) => w.running).map((w) => w.label);
  const labelText = walletLabel && walletLabel !== wallet.short ? `<b>${escHtml(walletLabel)}</b> ` : "";
  const lines = [
    "🤖 <b>FLOP Agent Control Bot</b>",
    `Wallet: ${labelText}<code>${escHtml(shortAddr(wallet.address))}</code>`,
    `Worker aktif: <b>${escHtml(running.length > 0 ? running.join(", ") : "tidak ada")}</b>`,
  ];
  if (journalSummary) {
    lines.push(`Settled: <b>${journalSummary.settledCount}</b> · Pending: <b>${journalSummary.pendingCount}</b> · Total: <b>${escHtml(formatFlop(journalSummary.totalMinerPaid, 4))} FLOP</b>`);
  }
  lines.push("", "Pilih menu di bawah:");
  return { text: lines.join("\n"), reply_markup: mainMenuKeyboard() };
}

export function renderClaimMenu(wm, settings) {
  const cw = wm.getWorkerSnapshot("claim");
  const journal = wm.chain.journal;
  const summary = journal.getSummary(settings.lastGrantAt);
  const unlocked = summary.paidSinceGrant >= MIN_SETTLED_FOR_FAUCET_UNLOCK;
  const lines = [
    "🚰 <b>Menu Claim Faucet</b>",
    `Status: <b>${cw.running ? "🟢 RUNNING" : "⚪ IDLE"}</b> ${cw.detail ? `(${escHtml(cw.detail)})` : ""}`,
    `Paid sejak grant terakhir: <b>${escHtml(formatFlop(summary.paidSinceGrant, 4))} FLOP</b> ${unlocked ? "✅ Eligible" : "(butuh ≥0.425 FLOP)"}`,
    `Retry config: <b>${settings.claimRetriesPerRound}/round</b> · jeda <b>${settings.claimRoundPauseSec}s</b>`,
    journal.data.faucet ? `Pending nonce: <code>${escHtml(journal.data.faucet.nonce)}</code>` : "Pending nonce: tidak ada",
  ];
  if (cw.logs.length > 0) {
    lines.push("", "Log terakhir:", `<pre>${escHtml(cw.logs.slice(-5).join("\n"))}</pre>`);
  }
  const kb = new InlineKeyboard();
  if (!cw.running) {
    kb.text("▶ Single Claim (4x)", "claim:single").text("♾ Infinite Loop", "claim:infinite").row();
  } else {
    kb.text("⏹ Stop Claim", "claim:stop").text("📺 Live Status", "live:claim").row();
  }
  kb.text("🔄 Refresh", "menu:claim").text("⬅️ Menu", "menu:main");
  return { text: lines.join("\n"), reply_markup: kb };
}

export function renderSpendMenu(wm, settings) {
  const sw = wm.getWorkerSnapshot("spend");
  const settledList = wm.chain.journal.data.channels
    .filter((c) => c.status === "settled")
    .slice(-4)
    .reverse();

  const lines = [
    "⚡ <b>Menu Spend Inference</b>",
    `Status: <b>${sw.running ? "🟢 RUNNING" : "⚪ IDLE"}</b> ${sw.detail ? `(${escHtml(sw.detail)})` : ""}`,
    `Parallel pool: <b>${settings.parallelWorkers}</b> worker (hard cap 5)`,
    `Range: <b>${escHtml(settings.perSession)}–${escHtml(settings.maxPerSession)} FLOP</b> · Budget harian: <b>${escHtml(settings.dailyBudget)} FLOP</b>`,
    `Fee ceiling: <b>${settings.maxFeeMultiplier}x</b> ${settings.maxFeeMultiplier > 50 ? "⚠️" : "✅"}`,
    `Default mode: <b>${escHtml(settings.defaultSpendMode)}</b> (CSV ${settings.inputTokens} tok / Long ${settings.turns} turns)`,
  ];
  if (sw.slots && sw.slots.length > 0) {
    lines.push("", "<b>Active Slots:</b>");
    for (const sl of sw.slots) {
      lines.push(`• <code>${escHtml(sl.id)}</code> ${escHtml(sl.status)} · ${escHtml(sl.miner)} (${escHtml(sl.model)})`);
    }
  }
  if (settledList.length > 0) {
    lines.push("", "<b>Sesi Settled Terbaru:</b>");
    for (const c of settledList) {
      const gn = /^\d+$/.test(String(c.aggregateGn ?? "")) ? BigInt(c.aggregateGn) : 0n;
      const vouch = minBig(gn * VOUCHER_PRICE_PER_GN, BigInt(c.escrow ?? 0));
      lines.push(
        `✅ <code>${escHtml(String(c.channelId).slice(0, 10))}…</code> · ${escHtml(shortTime(c.finishedAt))} UTC · <b>${escHtml(formatFlop(c.minerPaid ?? 0, 4))} FLOP</b> · ${gn.toString()} G_n (≈${escHtml(formatFlop(vouch, 6))})`
      );
    }
  }
  if (sw.logs.length > 0) {
    lines.push("", "Log terakhir:", `<pre>${escHtml(sw.logs.slice(-5).join("\n"))}</pre>`);
  }
  const kb = new InlineKeyboard();
  if (!sw.running) {
    kb.text("⚡ Quick Short (1)", "spend:short:1").text("⚡ Short (2)", "spend:short:2").row()
      .text("📄 Long CSV (1)", "spend:csv:1").text("📄 CSV (2)", "spend:csv:2").row()
      .text(`🔁 Multi-Turn (${settings.turns})`, "spend:long:1").row();
  } else {
    kb.text("⏹ Stop Pool", "spend:stop").text("📺 Live Status", "live:spend").row();
  }
  kb.text("🔄 Refresh", "menu:spend").text("⬅️ Menu", "menu:main");
  return { text: lines.join("\n"), reply_markup: kb };
}

export async function renderStatusMenu(wm, settings) {
  let balText = "?";
  let multText = "?";
  let openFeeText = "?";
  let refFeeText = "?";
  try {
    const [bal, mult, fees] = await Promise.all([
      wm.chain.freeBalance(),
      wm.chain.feeMultiplierNow(),
      wm.chain.channelFeesNow(),
    ]);
    balText = formatFlop(bal, 6);
    multText = multiplierText(mult);
    openFeeText = fees ? formatFlop(fees.open, 4) : "?";
    refFeeText = fees ? formatFlop(fees.refund, 4) : "?";
  } catch { /* ignore */ }

  const sum = wm.chain.journal.getSummary(settings.lastGrantAt);
  const f = wm.chain.formatSnapshot(sum);
  const activeRpc = wm.chain.activeRpc ?? settings.rpc;
  const settledList = wm.chain.journal.data.channels
    .filter((c) => c.status === "settled")
    .slice(-3)
    .reverse();

  const lines = [
    "📊 <b>Status Wallet &amp; Jaringan</b>",
    `Address: <code>${escHtml(wm.chain.wallet.address)}</code>`,
    `RPC: <code>${escHtml(activeRpc.replace(/^wss:\/\//, ""))}</code>`,
    `Saldo available: <b>${escHtml(balText)} FLOP</b>`,
    `Fee multiplier: <b>${escHtml(multText)}</b> (limit: ${settings.maxFeeMultiplier}x)`,
    `Est. open / refund fee: <b>${escHtml(openFeeText)}</b> / <b>${escHtml(refFeeText)} FLOP</b>`,
    "",
    "<b>Journal &amp; Compute:</b>",
    `• Sesi settled: <b>${sum.settledCount}</b> (settling: ${sum.settlingCount}, pending: ${sum.pendingCount})`,
    `• Total spent: <b>${escHtml(f.totalSpentText)} FLOP</b> (hari ini: <b>${escHtml(f.spentTodayText)}</b> / ${escHtml(settings.dailyBudget)})`,
    `• Total miner paid: <b>${escHtml(f.totalMinerPaidText)} FLOP</b>`,
    `• Paid sejak grant: <b>${escHtml(f.paidSinceGrantText)} FLOP</b> ${sum.paidSinceGrant >= MIN_SETTLED_FOR_FAUCET_UNLOCK ? "✅ Eligible" : "(butuh ≥0.425)"}`,
    `• Compute: <b>${escHtml(sum.totalGn.toString())} G_n</b> (voucher ≈ <b>${escHtml(f.totalVouchersText)}</b>)`,
    `• TX Mutex busy: <b>${wm.chain.txMutex.busy ? `Ya (${wm.chain.txMutex.pendingCount})` : "Tidak"}</b>`,
  ];

  if (settledList.length > 0) {
    lines.push("", "<b>Riwayat Settled Terbaru:</b>");
    for (const c of settledList) {
      const gn = /^\d+$/.test(String(c.aggregateGn ?? "")) ? c.aggregateGn : "?";
      const txShort = c.settleTx ? `${String(c.settleTx).slice(0, 10)}…` : "-";
      lines.push(
        `✅ <code>${escHtml(String(c.channelId).slice(0, 10))}…</code> · <b>${escHtml(formatFlop(c.minerPaid ?? 0, 4))} FLOP</b> · ${escHtml(gn)} G_n · tx <code>${escHtml(txShort)}</code> (${escHtml(shortTime(c.finishedAt))} UTC)`
      );
    }
  }

  const kb = new InlineKeyboard()
    .text("🔄 Refresh", "menu:status")
    .text("⬅️ Menu", "menu:main");
  return { text: lines.join("\n"), reply_markup: kb };
}

export function renderMinersMenu(wm) {
  const sc = wm.getWorkerSnapshot("scanner");
  const lines = [
    "⛏ <b>Menu Miners</b>",
    `Scanner: <b>${sc.running ? "🟢 AUTO" : "⚪ MANUAL"}</b> ${sc.detail ? `(${escHtml(sc.detail)})` : ""}`,
  ];
  if (wm.lastScanSummary) {
    lines.push(`Cache terakhir: <b>${wm.lastScanSummary.count} miner</b> (+${wm.lastScanSummary.probedReady} baru)`);
  }
  if (wm.lastRanked) {
    lines.push("", `<b>Top Usable (${wm.lastRanked.ok.length} OK / ${wm.lastRanked.skipped.length} skip):</b>`);
    for (const [i, m] of wm.lastRanked.ok.slice(0, 6).entries()) {
      const host = m.endpoint.replace(/^https:\/\//, "");
      lines.push(`${i + 1}. <code>${escHtml(host)}</code> (${escHtml(m.model)}) · ${escHtml(formatFlop(m.escrow, 2))} FLOP · p:${m.flopscan?.paid2h ?? "?"}/r:${m.flopscan?.refunded2h ?? "?"}`);
    }
    if (wm.lastRanked.ok.length === 0) lines.push("<i>(Belum ada miner usable pada hasil scan terakhir)</i>");
  } else {
    lines.push("", "Tekan <b>Scan &amp; Rank</b> untuk cek miner live sekarang.");
  }
  const kb = new InlineKeyboard()
    .text("🔍 Scan & Rank Live", "miners:rank")
    .text("🌐 Scrape GitHub HTML", "miners:scrape")
    .row()
    .text(sc.running ? "⏹ Stop Auto-Scan" : "▶ Start Auto-Scan", "miners:toggle")
    .text("⬅️ Menu", "menu:main");
  return { text: lines.join("\n"), reply_markup: kb };
}

export function renderRecoverMenu(wm, settings) {
  const rw = wm.getWorkerSnapshot("recover");
  const pending = wm.chain.journal.getPending();
  const lines = [
    "🔄 <b>Menu Recover</b>",
    `Auto-Recover: <b>${rw.running ? "🟢 ON" : "⚪ OFF"}</b> (tiap ${settings.recoverIntervalMin}m)`,
    `Channel pending: <b>${pending.length}</b>`,
  ];
  for (const c of pending.slice(0, 8)) {
    const note = c.lastRecoverNote ? ` — ${escHtml(c.lastRecoverNote)}` : "";
    lines.push(`• <code>${escHtml(String(c.channelId).slice(0, 12))}…</code> · ${escHtml(c.status)} · ${escHtml(formatFlop(c.escrow ?? 0, 2))} FLOP${note}`);
  }
  if (rw.logs.length > 0) {
    lines.push("", "Log terakhir:", `<pre>${escHtml(rw.logs.slice(-5).join("\n"))}</pre>`);
  }
  const kb = new InlineKeyboard()
    .text("▶️ Check & Refund Now", "recover:now")
    .text(rw.running ? "⏹ Stop Auto" : "▶ Start Auto", "recover:toggle")
    .row()
    .text("🔄 Refresh", "menu:recover")
    .text("⬅️ Menu", "menu:main");
  return { text: lines.join("\n"), reply_markup: kb };
}

export function renderWorkersMenu(wm, settings) {
  const snaps = wm.getAllSnapshots();
  const lines = [
    "🤖 <b>Menu Multi-Worker &amp; Auto-Pilot</b>",
    `Parallel inference pool: <b>${settings.parallelWorkers}</b> worker (max 5)`,
    `TX Mutex: <b>${wm.chain.txMutex.busy ? "BUSY" : "READY"}</b> · Miner locks: <b>${wm.minerLocks.size}</b>`,
    "",
  ];
  for (const w of snaps) {
    lines.push(`${w.running ? "🟢" : "⚪"} <b>${escHtml(w.label)}</b>: ${escHtml(w.status)} ${w.detail ? `— ${escHtml(w.detail)}` : ""}`);
  }
  const ap = wm.workers.autopilot.running;
  const kb = new InlineKeyboard()
    .text(ap ? "⏹ Stop Auto-Pilot" : "🚀 Start Auto-Pilot", "worker:autopilot")
    .text("🛑 Stop ALL", "worker:stopall")
    .row()
    .text("➖ Parallel", "worker:par:-1")
    .text(`Parallel: ${settings.parallelWorkers}`, "menu:workers")
    .text("➕ Parallel", "worker:par:+1")
    .row()
    .text("📜 Log Claim", "log:claim")
    .text("📜 Log Spend", "log:spend")
    .text("📜 Log Auto", "log:autopilot")
    .row()
    .text("🔄 Refresh", "menu:workers")
    .text("⬅️ Menu", "menu:main");
  return { text: lines.join("\n"), reply_markup: kb };
}

export function renderBackupMenu(wallet, walletList = [], activeLabel = null) {
  const displayLabel = activeLabel && activeLabel !== wallet.short ? `<b>${escHtml(activeLabel)}</b> · ` : "";
  const lines = [
    "👛 <b>Menu Wallet &amp; Backup</b>",
    `Wallet aktif: ${displayLabel}<code>${escHtml(wallet.address)}</code>`,
    `Total wallet tersimpan: <b>${Math.max(1, walletList.length)}</b>`,
    "",
    "• <b>Overview Semua Wallet:</b> lihat saldo, status settled/pending, dan compute semua wallet dalam 1 layar.",
    "• <b>Rename Wallet:</b> beri nama/label agar mudah dibedakan.",
    "• <b>Create New Wallet:</b> buat wallet <code>sr25519</code> baru (mnemonic 12 kata + password acak kuat, disimpan <code>0600</code>).",
    "• <b>Kirim Keystore JSON:</b> file terenkripsi (aman, tanpa password).",
    "• <b>Export Mnemonic &amp; Password:</b> butuh konfirmasi 2 langkah, pesan otomatis <b>dihapus dalam 60 detik</b>.",
  ];
  const kb = new InlineKeyboard()
    .text(`📋 Overview (${Math.max(1, walletList.length)})`, "wallet:overview")
    .text("🏷 Rename Active", "wallet:rename:ask")
    .row()
    .text("➕ Create New Wallet", "wallet:create:ask");
  if (walletList.length > 1) {
    kb.text(`🔄 Switch (${walletList.length})`, "wallet:list");
  }
  kb.row()
    .text("📦 Kirim Keystore JSON", "backup:keystore")
    .row()
    .text("⚠️ Export Mnemonic/Password", "backup:secrets:ask")
    .row()
    .text("⬅️ Menu", "menu:main");
  return { text: lines.join("\n"), reply_markup: kb };
}

export function renderCreateWalletConfirm(hasExistingWallet = true) {
  const lines = [
    "➕ <b>Konfirmasi Buat Wallet Baru</b>",
    "",
    "Bot akan membuat wallet <code>sr25519</code> (SS58 format 42) baru dengan:",
    "• Mnemonic 12 kata &amp; password acak kuat",
    "• Disimpan aman di <code>~/.kriptolia-flop-agent/</code> (<code>chmod 600</code>)",
    "• File keystore JSON dikirim langsung + mnemonic/password tampil sementara (<b>auto-delete 60 detik</b>)",
    "",
    "<i>Catatan: aturan FLOP Testnet menghitung beberapa wallet milik 1 orang sebagai 1 peserta.</i>",
  ];
  const kb = new InlineKeyboard()
    .text("✅ Ya, buat wallet baru", "wallet:create:confirm")
    .text("❌ Batal", hasExistingWallet ? "menu:backup" : "menu:main");
  return { text: lines.join("\n"), reply_markup: kb };
}

export function renderWalletListMenu(walletList, activeFile, balancesByAddr = null, journalsByAddr = null) {
  const lines = [
    "📋 <b>Ringkasan &amp; Pilih Wallet Aktif</b>",
    "",
  ];
  let totalBalance = 0n;
  let hasAnyBalance = false;
  let totalSettled = 0;
  let totalPending = 0;
  let totalGn = 0n;

  const kb = new InlineKeyboard();
  for (const w of walletList) {
    const isActive = w.file === activeFile;
    const badge = isActive ? "✅" : "⚪";
    const bal = w.address && balancesByAddr?.has(w.address) ? balancesByAddr.get(w.address) : undefined;
    const balText = typeof bal === "bigint" ? `${formatFlop(bal, 4)} FLOP` : bal === null ? "?" : "…";
    if (typeof bal === "bigint") {
      totalBalance += bal;
      hasAnyBalance = true;
    }
    const j = w.address && journalsByAddr?.has(w.address) ? journalsByAddr.get(w.address) : null;
    if (j) {
      totalSettled += j.settledCount;
      totalPending += j.pendingCount;
      totalGn += j.totalGn;
    }
    const unlockBadge = j && j.paidSinceGrant >= MIN_SETTLED_FOR_FAUCET_UNLOCK ? " · 🚰OK" : "";
    const jText = j ? `settled <b>${j.settledCount}</b> · pend <b>${j.pendingCount}</b> · ${escHtml(j.totalGn.toString())} G_n${unlockBadge}` : "belum ada journal";
    lines.push(
      `${badge} <b>${escHtml(w.label ?? w.short)}</b> · <code>${escHtml(shortAddr(w.address ?? w.file))}</code>`,
      `   Saldo: <b>${escHtml(balText)}</b> | ${jText}`
    );
    kb.text(`${badge} ${w.label && w.label !== w.short ? w.label : shortAddr(w.address ?? w.short)}`, isActive ? "menu:backup" : `wallet:switch:${w.short}`).row();
  }

  lines.push(
    "",
    "<b>Total Semua Wallet:</b>",
    `• Wallet: <b>${walletList.length}</b> | Saldo: <b>${hasAnyBalance ? `${escHtml(formatFlop(totalBalance, 4))} FLOP` : "?"}</b>`,
    `• Settled: <b>${totalSettled}</b> | Pending: <b>${totalPending}</b> | Compute: <b>${escHtml(totalGn.toString())} G_n</b>`,
    "",
    "<i>Beralih wallet akan menghentikan worker yang sedang berjalan dan memutus koneksi RPC lama dengan aman.</i>"
  );

  kb.text("🔄 Refresh", "wallet:overview").text("🏷 Rename Active", "wallet:rename:ask").row();
  kb.text("➕ Create New Wallet", "wallet:create:ask").text("⬅️ Back", "menu:backup");
  return { text: lines.join("\n"), reply_markup: kb };
}

export function renderSettingsMenu(settings) {
  const lines = [
    "⚙️ <b>Menu Settings</b>",
    `• RPC: <code>${escHtml(settings.rpc.replace(/^wss:\/\//, ""))}</code>`,
    `• Max Fee Multiplier: <b>${settings.maxFeeMultiplier}x</b> ${settings.maxFeeMultiplier > 50 ? "⚠️" : "✅"}`,
    `• Per-Session: <b>${escHtml(settings.perSession)} FLOP</b> · Max: <b>${escHtml(settings.maxPerSession)} FLOP</b>`,
    `• Daily Budget: <b>${escHtml(settings.dailyBudget)} FLOP</b>`,
    `• Default Spend Mode: <b>${escHtml(settings.defaultSpendMode)}</b>`,
    `• CSV Input Tokens: <b>${settings.inputTokens}</b> · Multi-Turn: <b>${settings.turns} turns</b>`,
    `• Claim Retries/Round: <b>${settings.claimRetriesPerRound}</b>`,
    `• Scan Interval: <b>${settings.scanIntervalMin}m</b> · Recover: <b>${settings.recoverIntervalMin}m</b>`,
    `• Allow Unproven: <b>${settings.allowUnproven ? "ON" : "OFF"}</b>`,
  ];
  const kb = new InlineKeyboard()
    .text(`Fee: ${settings.maxFeeMultiplier === 50 ? "50x → 100x" : "100x → 50x"}`, "set:toggleFee")
    .text(`Mode: ${settings.defaultSpendMode}`, "set:cycleMode")
    .row()
    .text("Ganti RPC", "set:cycleRpc")
    .text(`Unproven: ${settings.allowUnproven ? "ON" : "OFF"}`, "set:toggleUnproven")
    .row()
    .text("✏️ Per-Session", "ask:perSession")
    .text("✏️ Max-Session", "ask:maxPerSession")
    .text("✏️ Budget", "ask:dailyBudget")
    .row()
    .text("✏️ CSV Tokens", "ask:inputTokens")
    .text("✏️ Turns", "ask:turns")
    .text("✏️ Retries/Rnd", "ask:claimRetriesPerRound")
    .row()
    .text("✏️ Scan (m)", "ask:scanIntervalMin")
    .text("✏️ Recover (m)", "ask:recoverIntervalMin")
    .text("⬅️ Menu", "menu:main");
  return { text: lines.join("\n"), reply_markup: kb };
}

export function nextRpc(current) {
  const idx = RPC_PRESETS.indexOf(current);
  return RPC_PRESETS[(idx + 1) % RPC_PRESETS.length];
}
