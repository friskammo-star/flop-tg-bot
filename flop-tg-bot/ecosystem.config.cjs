const path = require("node:path");
const os = require("node:os");
const logDir = path.join(os.homedir(), ".kriptolia-flop-agent", "logs");

module.exports = {
  apps: [
    {
      name: "flop-tg-bot",
      script: "./src/bot.mjs",
      cwd: __dirname,
      instances: 1,
      exec_mode: "fork",
      autorestart: true,
      max_restarts: 20,
      restart_delay: 5000,
      max_memory_restart: "768M",
      out_file: path.join(logDir, "pm2-out.log"),
      error_file: path.join(logDir, "pm2-err.log"),
      merge_logs: true,
      time: true,
      env: {
        NODE_ENV: "production",
        FLOP_RPC_TIMEOUT_MS: "60000",
      },
    },
  ],
};
