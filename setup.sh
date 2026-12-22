#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AGENT_DIR="$ROOT_DIR/flop-agent"
BOT_DIR="$ROOT_DIR/flop-tg-bot"
DATA_DIR="${KFA_HOME:-$HOME/.kriptolia-flop-agent}"

echo "==> FLOP Agent Telegram Bot — Setup VPS"

# 1. Cek Node.js >= 20
if ! command -v node >/dev/null 2>&1; then
  echo "ERROR: Node.js tidak ditemukan. Install Node.js 20 LTS atau lebih baru terlebih dahulu."
  echo "Contoh Ubuntu/Debian:"
  echo "  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs"
  exit 1
fi

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 20 ]; then
  echo "ERROR: Node.js versi $(node -v) terlalu lama. Dibutuhkan Node.js >= 20."
  exit 1
fi
echo "    Node.js $(node -v) OK"

# 2. Siapkan folder data aman (0700)
mkdir -p "$DATA_DIR/logs"
chmod 700 "$DATA_DIR" "$DATA_DIR/logs"
echo "    Folder data: $DATA_DIR (chmod 700)"

# 3. Install dependencies
echo "==> Install dependencies di flop-agent..."
(cd "$AGENT_DIR" && npm ci --omit=dev || npm install --omit=dev)

echo "==> Install dependencies di flop-tg-bot..."
(cd "$BOT_DIR" && npm ci || npm install)

# 4. Jalankan unit test cepat
echo "==> Menjalankan unit test flop-tg-bot..."
(cd "$BOT_DIR" && npm test)

# 5. Siapkan .env (0600)
ENV_FILE="$BOT_DIR/.env"
if [ ! -f "$ENV_FILE" ]; then
  cp "$BOT_DIR/.env.example" "$ENV_FILE"
  chmod 600 "$ENV_FILE"
fi

get_env_val() {
  local key="$1"
  grep -E "^${key}=" "$ENV_FILE" 2>/dev/null | head -n1 | cut -d'=' -f2- || true
}

set_env_val() {
  local key="$1"
  local val="$2"
  local tmp="${ENV_FILE}.tmp"
  if command -v python3 >/dev/null 2>&1; then
    ENV_FILE="$ENV_FILE" ENV_KEY="$key" ENV_VAL="$val" python3 - <<'PY'
import os
from pathlib import Path
p = Path(os.environ["ENV_FILE"])
key, val = os.environ["ENV_KEY"], os.environ["ENV_VAL"]
lines = p.read_text().splitlines()
out, found = [], False
for line in lines:
    if line.startswith(f"{key}="):
        out.append(f"{key}={val}")
        found = True
    else:
        out.append(line)
if not found:
    out.append(f"{key}={val}")
p.write_text("\n".join(out) + "\n")
p.chmod(0o600)
PY
  else
    awk -v k="$key" -v v="$val" '
      BEGIN { found = 0 }
      index($0, k "=") == 1 { print k "=" v; found = 1; next }
      { print }
      END { if (!found) print k "=" v }
    ' "$ENV_FILE" > "$tmp"
    mv "$tmp" "$ENV_FILE"
  fi
  chmod 600 "$ENV_FILE"
}

BOT_TOKEN="$(get_env_val TELEGRAM_BOT_TOKEN)"
OWNER_ID="$(get_env_val OWNER_TELEGRAM_ID)"

if [ -t 0 ]; then
  if [ -z "$BOT_TOKEN" ]; then
    read -r -s -p "Masukkan TELEGRAM_BOT_TOKEN (dari @BotFather, tersembunyi): " BOT_TOKEN
    echo ""
    [ -n "$BOT_TOKEN" ] && set_env_val TELEGRAM_BOT_TOKEN "$BOT_TOKEN"
  fi
  if [ -z "$OWNER_ID" ]; then
    read -r -p "Masukkan OWNER_TELEGRAM_ID (angka ID dari @userinfobot): " OWNER_ID
    [ -n "$OWNER_ID" ] && set_env_val OWNER_TELEGRAM_ID "$OWNER_ID"
  fi
fi

# 6. Validasi wallet & env sebelum start PM2
HAS_WALLET=0
if ls "$DATA_DIR"/flop-wallet-*.json >/dev/null 2>&1; then
  HAS_WALLET=1
fi

BOT_TOKEN="$(get_env_val TELEGRAM_BOT_TOKEN)"
OWNER_ID="$(get_env_val OWNER_TELEGRAM_ID)"

if [ -z "$BOT_TOKEN" ] || [ -z "$OWNER_ID" ]; then
  echo ""
  echo "Setup dependency SELESAI, tapi bot belum dijalankan karena data berikut belum lengkap:"
  [ -z "$BOT_TOKEN" ] && echo "  - TELEGRAM_BOT_TOKEN belum diisi di $ENV_FILE"
  [ -z "$OWNER_ID" ] && echo "  - OWNER_TELEGRAM_ID belum diisi di $ENV_FILE"
  echo ""
  echo "Setelah lengkap, jalankan:"
  echo "  cd \"$BOT_DIR\" && npx pm2 start ecosystem.config.cjs && npx pm2 save"
  exit 0
fi

if [ "$HAS_WALLET" -eq 0 ]; then
  echo "    Belum ada wallet di $DATA_DIR — kamu bisa langsung tekan 'Create New Wallet' dari bot Telegram."
fi

# 7. Jalankan dengan PM2
echo "==> Menjalankan flop-tg-bot via PM2..."
cd "$BOT_DIR"
if npx pm2 describe flop-tg-bot >/dev/null 2>&1; then
  npx pm2 restart ecosystem.config.cjs --update-env
else
  npx pm2 start ecosystem.config.cjs
fi
npx pm2 save
npx pm2 status

echo ""
echo "SELESAI! Bot sudah online di PM2."
echo "Agar otomatis hidup saat VPS reboot, jalankan perintah yang dicetak oleh:"
echo "  cd \"$BOT_DIR\" && npx pm2 startup"
