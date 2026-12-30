// .env sits in the project root, next to package.json
require("dotenv").config({ path: require("path").join(__dirname, "..", ".env"), quiet: true });
const express = require("express");
const path = require("path");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const { ipKeyGenerator } = rateLimit;
const cors = require("cors");
const http = require("http");
const { checkScanParams, ScanQueue, scan } = require("./scan");

const app = express();

// Only this folder is served to the public. Server code, config and scripts live
// next to it and cannot be reached by URL.
const SITE_DIR = path.join(__dirname, "..", "site");
const PORT = process.env.PORT || 8080;

// RPC Configuration from environment variables
const RPC_CONFIG = {
  user: process.env.RPC_USER,
  password: process.env.RPC_PASSWORD,
  host: process.env.RPC_HOST || "127.0.0.1",
  port: parseInt(process.env.RPC_PORT) || 25332,
  // How long the node may stay silent before the visitor gets a 504
  timeoutMs: parseInt(process.env.RPC_TIMEOUT_MS) || 30000,
};

// Balance scans run one at a time (see scan.js). The longest a visitor can wait
// is waitMs + busyMs + RPC_CONFIG.timeoutMs, which must stay under nginx's 60 s.
const SCAN_CONFIG = {
  maxAddresses: 500, // per scan
  maxWaiting: 50, // all visitors together; more get a 503
  maxPerClient: 10, // waiting or running, per visitor; more get a 429
  waitMs: parseInt(process.env.SCAN_WAIT_MS) || 10000, // for a turn
  busyMs: parseInt(process.env.SCAN_BUSY_MS) || 10000, // for a scan started outside this proxy
};
const scanQueue = new ScanQueue(SCAN_CONFIG);

// Validate RPC config on startup
if (!RPC_CONFIG.user || !RPC_CONFIG.password) {
  console.warn("⚠️  Warning: RPC credentials not set in environment variables");
  console.warn("   RPC proxy endpoint will not function properly");
  console.warn("   Create a .env file with RPC_USER and RPC_PASSWORD");
}

// Trust proxy - fixes rate limiter when behind nginx/cloudflare
app.set("trust proxy", 1);
// JSON body parser for RPC requests with size limit
app.use(express.json({ limit: "50kb" }));

// Security Middleware - Helmet with enhanced configuration
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        // No inline scripts or handlers: pages load their code from /js/*.js
        scriptSrc: ["'self'", "https://challenges.cloudflare.com"],
        scriptSrcAttr: ["'none'"],
        styleSrc: ["'self'", "'unsafe-inline'", "https://cdnjs.cloudflare.com", "https://fonts.googleapis.com"], // Inline styles needed for dynamic theming  Added cjsjs for Font Awesome CSS
        imgSrc: ["'self'", "data:", "https:"],
        connectSrc: ["'self'", "https://explorer.sha256coin.eu", "https://challenges.cloudflare.com"],
        fontSrc: ["'self'", "https://cdnjs.cloudflare.com", "https://fonts.gstatic.com"],
        objectSrc: ["'none'"],
        mediaSrc: ["'self'"],
        frameSrc: [
          "'self'",
          "https://www.youtube.com",
          "https://*.youtube.com",
          "https://challenges.cloudflare.com", // Turnstile on the faucet page
        ],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
        upgradeInsecureRequests: [],
      },
    },
    crossOriginEmbedderPolicy: false,
    crossOriginOpenerPolicy: { policy: "same-origin" },
    crossOriginResourcePolicy: { policy: "same-origin" },
    referrerPolicy: { policy: "strict-origin-when-cross-origin" },
    hsts: {
      maxAge: 31536000, // 1 year
      includeSubDomains: true,
      preload: true,
    },
    noSniff: true,
    xssFilter: true,
    hidePoweredBy: true,
  }),
);

// Additional security headers not covered by Helmet
app.use((req, res, next) => {
  // Permissions Policy (formerly Feature-Policy)
  res.setHeader(
    "Permissions-Policy",
    "accelerometer=(), camera=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), payment=(), usb=(), interest-cohort=()",
  );

  // Prevent caching of sensitive pages
  if (req.path.includes("/api/") || req.path.includes("/rpc")) {
    res.setHeader(
      "Cache-Control",
      "no-store, no-cache, must-revalidate, proxy-revalidate",
    );
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");
  }

  next();
});

// Rate Limiting - General
const generalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  limit: 1200, // Limit each IP to 1200 requests per windowMs
  message: "Too many requests from this IP, please try again later.",
  standardHeaders: true,
  legacyHeaders: false,
  // The RPC proxy has its own limiter (wallets make many calls per action).
  skip: (req) => req.path === "/rpc",
});

// Rate Limiting - API endpoints
const apiLimiter = rateLimit({
  windowMs: 1 * 60 * 1000, // 1 minute
  limit: 60, // 60 requests per minute
  message: { error: "Too many API requests, please slow down." },
  standardHeaders: true,
  legacyHeaders: false,
});

// Rate Limiting - RPC (wallets with many UTXOs make hundreds of calls per send)
const rpcLimiter = rateLimit({
  windowMs: 1 * 60 * 1000, // 1 minute
  limit: 600, // Max 600 RPC requests per minute per IP (same as nginx rpc_req)
  message: { error: "Too many RPC requests, please slow down." },
  standardHeaders: true,
  legacyHeaders: false,
});

// Apply general rate limiting to all routes
app.use(generalLimiter);

// Block access to sensitive files and hidden files
app.use((req, res, next) => {
  const blockedPatterns = [
    ".env",
    ".git",
    "node_modules",
    "package.json",
    "package-lock.json",
    "server.js",
    "deploy.sh",
    ".md",
    ".log",
    ".bak",
    ".sql",
    ".db",
    ".gemini",
    ".gitignore",
    "ecosystem.config.js",
  ];

  const requestedPath = req.path.toLowerCase();

  // Block any hidden file or directory starting with a dot (except .well-known)
  if (
    requestedPath
      .split("/")
      .some((part) => part.startsWith(".") && part !== ".well-known")
  ) {
    return res.status(403).json({ error: "Access denied" });
  }

  const isBlocked = blockedPatterns.some((pattern) =>
    requestedPath.includes(pattern.toLowerCase()),
  );

  if (isBlocked) {
    return res.status(403).json({ error: "Access denied" });
  }
  next();
});

// A page asked for with a trailing slash ("/faucet/") would load, but its
// relative links (css/styles.css) would then resolve under /faucet/ and fail,
// leaving the page unstyled. Send such requests to the same URL without the
// slash. Leading slashes and backslashes are collapsed into one slash, so a
// path like "//example.com/" cannot become a redirect to another site.
app.use((req, res, next) => {
  if ((req.method !== "GET" && req.method !== "HEAD") || req.path === "/" || !req.path.endsWith("/")) {
    return next();
  }
  const queryStart = req.originalUrl.indexOf("?");
  const query = queryStart === -1 ? "" : req.originalUrl.slice(queryStart);
  const target = "/" + req.path.replace(/^[\/\\]+/, "").replace(/\/+$/, "");
  res.redirect(301, target + query);
});

app.use(
  cors({
    origin: function (origin, callback) {
      const allowedOrigins = [
        "https://sha256coin.eu",
        "https://www.sha256coin.eu",
      ];

      // !origin allows native apps (like Android), curl, and postman to pass through safely
      if (!origin || allowedOrigins.indexOf(origin) !== -1) {
        callback(null, true);
      } else {
        callback(new Error("Not allowed by CORS"));
      }
    },
    methods: ["GET", "POST"],
    allowedHeaders: [
      "Content-Type",
      "x-api-key",
      "x-chat-secret",
      "x-admin-key",
    ],
  }),
);

// ============================================
// RPC PROXY ENDPOINT (Secure)
// ============================================

// RPC parameter validation
function validateRpcParams(method, params) {
  if (!Array.isArray(params)) return false;

  // Method-specific validation
  switch (method) {
    case "getblockhash":
      // Block height: a single non-negative integer
      if (params.length !== 1 || !Number.isInteger(params[0]) || params[0] < 0)
        return false;
      break;
    case "getblock":
      // Block hash should be 64 hex chars
      if (params[0] && !/^[a-fA-F0-9]{64}$/.test(params[0])) return false;
      break;
    case "getrawtransaction":
      // Txid should be 64 hex chars
      if (params[0] && !/^[a-fA-F0-9]{64}$/.test(params[0])) return false;
      break;
    case "validateaddress":
      // Address validation (S256 addresses start with S, 8, or s21)
      if (params[0] && !/^(S|8|s21)[a-zA-Z0-9]{25,90}$/.test(params[0]))
        return false;
      break;
    case "sendrawtransaction":
      // Raw tx should be hex
      if (params[0] && !/^[a-fA-F0-9]+$/.test(params[0])) return false;
      break;
  }
  return true;
}

app.post("/rpc", rpcLimiter, async (req, res) => {
  //console.log("DEBUG: Proxy received RPC request", JSON.stringify(req.body)); // <-- Add this for debugging incoming requests
  // CORS headers for web wallet (restricted to sha256coin.eu)
  const allowedOrigins = ["https://sha256coin.eu", "https://www.sha256coin.eu"];
  const origin = req.headers.origin;

  if (allowedOrigins.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
  }
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  // Check RPC config
  if (!RPC_CONFIG.user || !RPC_CONFIG.password) {
    return res.status(503).json({ error: "RPC service not configured" });
  }

  // Validate request has required fields
  if (!req.body || typeof req.body.method !== "string") {
    return res.status(400).json({ error: "Invalid request format" });
  }

  // Whitelist allowed RPC methods (security)
  const allowedMethods = [
    "getblockchaininfo",
    "getblockcount",
    "getbestblockhash",
    "getblockhash",
    "getblock",
    "getrawtransaction",
    "gettxout",
    "sendrawtransaction",
    "estimatesmartfee",
    "scantxoutset",
    "validateaddress",
    "getnetworkinfo",
    "getmempoolinfo",
    "getmininginfo",
    "getrawmempool",
  ];

  const method = req.body.method.toLowerCase();
  if (!allowedMethods.includes(method)) {
    return res.status(403).json({ error: "Method not allowed" });
  }

  // Validate parameters
  const params = req.body.params || [];
  if (!validateRpcParams(method, params)) {
    return res.status(400).json({ error: "Invalid parameters" });
  }

  if (method === "scantxoutset") return proxyScan(req, res, params);

  const reply = await callNode(method, params);
  res.status(reply.status).json(reply.body);
});

// Sends one call to the node. Always resolves, exactly once, to the
// { status, body } for the visitor: after a timeout or an oversized answer the
// request is destroyed, which fires "error" as well, and that is ignored.
function callNode(method, params) {
  return new Promise((resolve) => {
    const reply = (status, body) => resolve({ status, body });

    const rpcRequest = JSON.stringify({
      jsonrpc: "1.0",
      id: "S256COIN-RPC-PROXY",
      method: method,
      params: params,
    });
    const auth = Buffer.from(
      `${RPC_CONFIG.user}:${RPC_CONFIG.password}`,
    ).toString("base64");

    const options = {
      hostname: RPC_CONFIG.host,
      port: RPC_CONFIG.port,
      path: "/",
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(rpcRequest),
        Authorization: `Basic ${auth}`,
      },
      timeout: RPC_CONFIG.timeoutMs,
    };

    const rpcReq = http.request(options, (rpcRes) => {
      let data = "";

      rpcRes.on("data", (chunk) => {
        data += chunk;
        // Limit response size to 10MB
        if (data.length > 10000000) {
          reply(500, { error: "Response too large" });
          rpcReq.destroy();
        }
      });

      rpcRes.on("end", () => {
        try {
          reply(200, JSON.parse(data));
        } catch (e) {
          reply(500, { error: "Invalid RPC response" });
        }
      });

      // The node went away in the middle of its answer
      rpcRes.on("error", () => reply(500, { error: "RPC connection failed" }));
    });

    rpcReq.on("error", () => {
      reply(500, { error: "RPC connection failed" });
    });

    rpcReq.on("timeout", () => {
      reply(504, { error: "RPC timeout" });
      rpcReq.destroy();
    });

    rpcReq.write(rpcRequest);
    rpcReq.end();
  });
}

async function proxyScan(req, res, params) {
  const problem = checkScanParams(params, SCAN_CONFIG.maxAddresses);
  if (problem) return res.status(400).json({ error: problem });

  const reply = await scanQueue.run(
    ipKeyGenerator(req.ip),
    () => scan(callNode, params, SCAN_CONFIG),
    (cancel) => res.on("close", cancel),
  );
  if (reply.refused === "gone") return;
  if (reply.refused === "client") {
    return res.status(429).json({ error: "Too many balance checks at once, please slow down." });
  }
  if (reply.refused) {
    return res.status(503).json({ error: "The server is busy, please try again in a moment." });
  }
  res.status(reply.status).json(reply.body);
}

// Handle OPTIONS preflight for CORS
app.options("/rpc", (req, res) => {
  const allowedOrigins = ["https://sha256coin.eu", "https://www.sha256coin.eu"];
  const origin = req.headers.origin;

  if (allowedOrigins.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
  }
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.status(204).send();
});

// Faucet: the page is faucet.html; these two routes pass the page's calls on
// to the faucet service, which listens on this machine only. The visitor's
// address is set (not appended) so it cannot be spoofed, the faucet keys its
// per-visitor limits on it.
const FAUCET_URL = process.env.FAUCET_URL || "http://127.0.0.1:3100";
const faucetClaimLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 10,
  message: { ok: false, reason: "rate_limited", retryAfterMs: 60000 },
  standardHeaders: true,
  legacyHeaders: false,
});

async function faucetProxy(req, res, path, init) {
  try {
    const upstream = await fetch(FAUCET_URL + path, {
      ...init,
      headers: { ...(init.headers || {}), "x-forwarded-for": req.ip },
      signal: AbortSignal.timeout(20000),
    });
    const body = await upstream.text();
    res.status(upstream.status).type("application/json").set("Cache-Control", "no-store").send(body);
  } catch (err) {
    res.status(502).json({ ok: false, reason: "faucet_unavailable" });
  }
}

app.get("/faucet/status", apiLimiter, (req, res) => faucetProxy(req, res, "/faucet/status", { method: "GET" }));

app.post("/faucet/claim", faucetClaimLimiter, (req, res) =>
  faucetProxy(req, res, "/faucet/claim", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ address: req.body && req.body.address, turnstileToken: req.body && req.body.turnstileToken }),
  }),
);

// Timestamps: the page is timestamp.html; the stamp API lives in the same
// faucet service (its own wallet), so these go through the same proxy. Only
// the hash and the captcha token are passed on, never anything else the
// visitor sends.
const stampCreateLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 10,
  message: { ok: false, reason: "rate_limited", retryAfterMs: 60000 },
  standardHeaders: true,
  legacyHeaders: false,
});

app.get("/stamp/status", apiLimiter, (req, res) => faucetProxy(req, res, "/stamp/status", { method: "GET" }));

app.get("/stamp/lookup/:hash", apiLimiter, (req, res) => {
  if (!/^[0-9a-fA-F]{64}$/.test(req.params.hash)) {
    return res.status(400).json({ ok: false, reason: "invalid_hash" });
  }
  faucetProxy(req, res, "/stamp/lookup/" + req.params.hash.toLowerCase(), { method: "GET" });
});

app.post("/stamp/create", stampCreateLimiter, (req, res) =>
  faucetProxy(req, res, "/stamp/create", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ hash: req.body && req.body.hash, turnstileToken: req.body && req.body.turnstileToken }),
  }),
);

// Clean URL for the timestamp page (express.static also answers /timestamp,
// this keeps it explicit like the faucet's)
app.get("/timestamp", (req, res) => {
  res.sendFile(path.join(SITE_DIR, "timestamp.html"));
});

// The stylesheets and scripts used to sit at the site root. Keep those URLs
// working for pages that are already open or cached.
const LEGACY_ASSETS = {
  "/styles.css": "css/styles.css",
  "/theme.css": "css/theme.css",
  "/script.js": "js/script.js",
  "/easter-egg.js": "js/easter-egg.js",
  // used by external links (the Discord bot embeds it)
  "/s256_logo.png": "img/s256_logo.png",
  // crawler files (robots, llms, sitemap) live in static/ but are requested from the root
  "/robots.txt": "static/robots.txt",
  "/llms.txt": "static/llms.txt",
  "/sitemap.xml": "static/sitemap.xml",
};
Object.keys(LEGACY_ASSETS).forEach((url) => {
  app.get(url, (req, res) => res.sendFile(path.join(SITE_DIR, LEGACY_ASSETS[url])));
});

// Profile photo, served from the root but linked from nowhere and kept out of
// search results. The file is not in git (see .gitignore and deploy.yml); it is
// copied to the VPS by hand.
app.get("/janos_profile.jpg", (req, res) => {
  res.setHeader("X-Robots-Tag", "noindex, noimageindex");
  res.sendFile(path.join(SITE_DIR, "img/janos_profile.jpg"));
});

// Serve static files
app.use(
  express.static(SITE_DIR, {
    dotfiles: "deny",
    index: ["index.html"],
    // Every page also answers without ".html" (/media_kit -> media_kit.html).
    extensions: ["html"],
    // No "/css" -> "/css/" redirect: the trailing-slash redirect above would
    // send it straight back, a loop. A folder without an index is a 404.
    redirect: false,
    maxAge: "1d", // Cache static assets
    etag: true,
    // Pages are always revalidated (a cheap 304 when unchanged), so a new
    // ?v= on the CSS/JS links reaches visitors on their next visit
    setHeaders: (res, filePath) => {
      if (filePath.endsWith(".html") || filePath.endsWith(".xml")) {
        res.setHeader("Cache-Control", "no-cache");
      }
    },
  }),
);

// Serve main page
app.get("/", (req, res) => {
  res.sendFile(path.join(SITE_DIR, "index.html"));
});

// Serve whitepaper page
app.get("/whitepaper.html", (req, res) => {
  res.sendFile(path.join(SITE_DIR, "whitepaper.html"));
});

// Serve partners page
app.get("/partners.html", (req, res) => {
  res.sendFile(path.join(SITE_DIR, "partners.html"));
});

// Serve media page
app.get("/media.html", (req, res) => {
  res.sendFile(path.join(SITE_DIR, "media.html"));
});

// Serve media kit page
app.get("/media_kit.html", (req, res) => {
  res.sendFile(path.join(SITE_DIR, "media_kit.html"));
});

// Clean URL for the faucet page
app.get("/faucet", (req, res) => {
  res.sendFile(path.join(SITE_DIR, "faucet.html"));
});

// Serve mining page
app.get("/mining.html", (req, res) => {
  res.sendFile(path.join(SITE_DIR, "mining.html"));
});

// Clean URL for mining page
app.get("/mining", (req, res) => {
  res.sendFile(path.join(SITE_DIR, "mining.html"));
});

// Serve privacy policy page
app.get("/privacy.html", (req, res) => {
  res.sendFile(path.join(SITE_DIR, "privacy.html"));
});

// Clean URL for privacy policy
app.get("/privacy", (req, res) => {
  res.sendFile(path.join(SITE_DIR, "privacy.html"));
});

// Serve terms page
app.get("/terms.html", (req, res) => {
  res.sendFile(path.join(SITE_DIR, "terms.html"));
});

// Clean URL for terms page
app.get("/terms", (req, res) => {
  res.sendFile(path.join(SITE_DIR, "terms.html"));
});

// Serve risk disclosure page
app.get("/risk-disclosure.html", (req, res) => {
  res.sendFile(path.join(SITE_DIR, "risk-disclosure.html"));
});

// Clean URL for risk disclosure page
app.get("/risk-disclosure", (req, res) => {
  res.sendFile(path.join(SITE_DIR, "risk-disclosure.html"));
});

// Handle 404 - return proper 404, not index
app.use((req, res) => {
  res.status(404).json({ error: "Not found" });
});

// Global error handler. Errors caused by the request itself (a body that is
// too large or not valid JSON) carry a 4xx status: answer with it instead of
// reporting a server error.
app.use((err, req, res, next) => {
  if (err.status >= 400 && err.status < 500) {
    return res.status(err.status).json({ error: err.expose ? err.message : "Bad request" });
  }
  console.error("Server error:", err.message);
  res.status(500).json({ error: "Internal server error" });
});

// Start server
// Only nginx talks to this server, so listen on the loopback address only.
app.listen(PORT, "127.0.0.1", () => {
  console.log(`S256 Website running on http://127.0.0.1:${PORT}`);
  console.log("Security enabled: Helmet + Rate Limiting + Input Validation");
  console.log("RPC Proxy available at /rpc (180 req/min per IP)");
  if (!RPC_CONFIG.user) {
    console.log("Note: Set RPC_USER and RPC_PASSWORD in .env for RPC proxy");
  }
});
