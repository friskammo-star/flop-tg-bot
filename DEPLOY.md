# Deploy FLOP Agent Telegram Bot di VPS (24/7)

Paket ini berisi `flop-agent`, `flop-tg-bot`, dan `setup.sh` — **tidak menyertakan** `.env`, token bot, maupun file wallet demi keamanan.

## 1. Ekstrak di VPS Linux (Ubuntu 22.04 / 24.04, Node.js ≥ 20)

Jika Node.js belum terpasang:
```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs
```

Ekstrak arsip:
```bash
tar -xzf flop-tg-bot-deploy.tar.gz
cd flop-tg-bot-deploy
```

## 2. Pindahkan Wallet & Journal (Opsional, jika pakai wallet yang sama)

Salin file berikut secara terpisah ke `~/.kriptolia-flop-agent/` di VPS (lalu pastikan permission aman):
- `flop-wallet-XXXX.json`
- `wallet-backup-XXXX.json` *(atau set `FLOP_KEY_PASSWORD` di `.env`)*
- `journal-<alamat-wallet>.json` *(agar riwayat `settled` & channel pending tetap terbaca)*
- `bot-settings.json` *(pengaturan terakhir)*
- `github-miners.json` *(opsional, bisa discan ulang otomatis oleh bot)*

```bash
mkdir -p ~/.kriptolia-flop-agent
chmod 700 ~/.kriptolia-flop-agent
chmod 600 ~/.kriptolia-flop-agent/*.json
```

> **Penting:** Sebelum menyalakan bot di VPS, **matikan dulu** instance bot yang berjalan di VM/mesin lama supaya tidak terjadi bentrok polling Telegram (`409 Conflict`) atau tabrakan nonce wallet.

## 3. Bot Token

1. Buat bot baru atau rotasi token via `@BotFather` di Telegram (`/newbot` atau `/revoke`).
2. Gunakan token tersebut saat mengisi `.env` di VPS.

## 4. Jalankan Setup & Start PM2

```bash
chmod +x setup.sh
bash setup.sh
```

Script `setup.sh` akan:
1. Mengecek versi Node.js (`>= 20`).
2. Menjalankan `npm ci` / `npm install` di `flop-agent` dan `flop-tg-bot`.
3. Menjalankan unit test (`npm test`).
4. Membuat `flop-tg-bot/.env` (`chmod 600`) dan meminta input `TELEGRAM_BOT_TOKEN` (tersembunyi) serta `OWNER_TELEGRAM_ID`.
5. Menyalakan `flop-tg-bot` via PM2 dan menjalankan `pm2 save`.

Agar otomatis aktif kembali setelah VPS reboot:
```bash
cd flop-tg-bot
npx pm2 startup
# jalankan perintah sudo env PATH=... yang ditampilkan oleh PM2
```

## 5. Perintah Pengelolaan PM2

Jalankan dari folder `flop-tg-bot/`:
```bash
npm run pm2:status   # cek status bot
npm run pm2:logs     # lihat log live
npm run pm2:restart  # restart bot
npm run pm2:stop     # hentikan bot
```

Log tersimpan di `~/.kriptolia-flop-agent/logs/pm2-out.log` dan `pm2-err.log`.
