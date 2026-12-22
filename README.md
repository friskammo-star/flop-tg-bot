# flop-tg-bot

Telegram bot control plane for [kriptolia/flop-agent](https://github.com/kriptolia/flop-agent) with:

- **Claim Faucet** — single claim or infinite loop (`20` retries/round, safe nonce/signature reuse, `Retry-After` pacing)
- **Multi-Worker Spend Pool** — parallel inference workers (default `2`, hard cap `5`) with unique miner reservations, serialized TX nonce queue (`AsyncMutex`), and atomic journal store
- **Spend Modes** — quick short prompt, long CSV (`--input-tokens`), and multi-turn (`--turns`)
- **Miner Scanner** — periodic GitHub issue HTML scraper (avoids REST API HTTP 403 rate limits) + live `/session/info-proof`, capacity, and FLOPScan ranking
- **Auto-Recover** — monitors pending/expired channels and submits `timeout` / `expireForceOpen` / `finalize` when fees are economical
- **Auto-Pilot** — automated `recover -> claim -> auto-detect spend -> repeat` cycle with fee/budget/failure guardrails
- **Owner-Only Access & Wallet Management** — single `OWNER_TELEGRAM_ID` whitelist, create new `sr25519` wallets directly in Telegram (even on a fresh VPS with no wallet yet), label/rename wallets, unified `/wallets` overview (live balances, settled/pending counts, `G_n` totals), live wallet switching, encrypted keystore download, 2-step secret export with 60s auto-delete
- **PM2 Ready** — includes `ecosystem.config.cjs` and idempotent `setup.sh`

## Quick Deploy

```bash
git clone https://github.com/friskammo-star/flop-tg-bot.git
cd flop-tg-bot
bash setup.sh
```

See [DEPLOY.md](DEPLOY.md) for full VPS deployment instructions, wallet setup, and PM2 commands.

> Credits: `flop-agent/` is vendored from [kriptolia/flop-agent](https://github.com/kriptolia/flop-agent) (MIT License).
