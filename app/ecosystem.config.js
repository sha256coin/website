// pm2 start app/ecosystem.config.js   (run from anywhere; the app uses the project root as its folder)
const path = require("path");
const root = path.join(__dirname, "..");

module.exports = {
  apps: [
    {
      // The website: serves site/ on :8080 and proxies the faucet and the RPC calls
      name: "s256-website",
      script: "app/server.js",
      cwd: root,
      exec_mode: "cluster",
      instances: 1,
      autorestart: true,
      watch: false,
      max_memory_restart: "200M",
      env: { NODE_ENV: "production", PORT: 8080 },
      error_file: "logs/error.log",
      out_file: "logs/out.log",
      time: true,
    },
  ],
};
