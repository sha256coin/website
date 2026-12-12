// S256 timestamp page.
//
// The file is hashed here, in the browser (Web Crypto); only its SHA-256 is
// ever sent anywhere:
//   - the explorer's /api/stamp/<hash> says whether it is in a block (the proof)
//   - /stamp/lookup/<hash> on this site says whether our stamp service made a
//     stamp that is still waiting for its block
//   - /stamp/create on this site makes a stamp (after the Turnstile check)
// server.js proxies /stamp/* to the stamp service on the server itself.
(function () {
  "use strict";

  var EXPLORER = "https://explorer.sha256coin.eu";
  // Web Crypto hashes a file in one piece; past this size, browsers (phones
  // especially) may run out of memory. Bigger files: hash them yourself and
  // paste the SHA-256.
  var MAX_FILE_BYTES = 1024 * 1024 * 1024;
  var POLL_MS = 30000;
  var STAMP_PREFIX = "5332353601";
  var HASH_RE = /^[0-9a-f]{64}$/;

  var $ = function (id) { return document.getElementById(id); };
  var result = $("ts-result");
  var service = { enabled: false, siteKey: null };
  var current = null; // { hash, name, size } of what is being looked at
  var pollTimer = null;
  var widgetId = null;
  var token = null;

  function el(tag, attrs, children) {
    var n = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) { n.setAttribute(k, attrs[k]); });
    [].concat(children == null ? [] : children).forEach(function (c) {
      n.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
    });
    return n;
  }

  function icon(name) { return el("i", { class: "fa-solid " + name, "aria-hidden": "true" }); }

  function show(kind, nodes) {
    result.className = "ts-result" + (kind ? " is-" + kind : "");
    result.textContent = "";
    nodes.forEach(function (n) { result.appendChild(n); });
  }

  function title(iconName, text) { return el("p", { class: "ts-title" }, [icon(iconName), text]); }

  function fmtSize(bytes) {
    if (bytes < 1024) return bytes + " bytes";
    var units = ["KB", "MB", "GB"], v = bytes / 1024, i = 0;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
    return v.toFixed(v < 10 ? 1 : 0) + " " + units[i];
  }

  function fmtUtc(unix) {
    return new Date(unix * 1000).toISOString().replace("T", " ").slice(0, 19) + " UTC";
  }

  function fmtLocal(unix) {
    return new Date(unix * 1000).toLocaleString(undefined, {
      year: "numeric", month: "long", day: "numeric", hour: "2-digit", minute: "2-digit", timeZoneName: "short"
    });
  }

  function duration(ms) {
    var m = Math.ceil((ms || 0) / 60000), h = Math.floor(m / 60);
    return h > 0 ? h + "h " + (m % 60) + "m" : m + "m";
  }

  function txLink(txid) {
    return el("a", { href: EXPLORER + "/tx/" + encodeURIComponent(txid), target: "_blank", rel: "noopener noreferrer" },
      String(txid).slice(0, 16) + "…");
  }

  function stopPolling() {
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
  }

  // ---------- hashing ----------

  function hex(buffer) {
    return Array.prototype.map.call(new Uint8Array(buffer), function (b) {
      return ("0" + b.toString(16)).slice(-2);
    }).join("");
  }

  function hashFile(file) {
    stopPolling();
    if (!window.crypto || !window.crypto.subtle) {
      show("err", [title("fa-circle-exclamation", "Your browser cannot calculate SHA-256 here."),
        el("p", null, "Open this page over https in an up-to-date browser, or calculate the SHA-256 yourself and paste it below.")]);
      return;
    }
    if (file.size > MAX_FILE_BYTES) {
      show("err", [title("fa-circle-exclamation", "This file is too large to hash in the browser (over 1 GB)."),
        el("p", null, "Calculate its SHA-256 on your computer (see \"Verify a stamp without this website\" below for the command) and paste it under \"I already have the SHA-256\".")]);
      return;
    }
    current = { hash: null, name: file.name, size: file.size };
    showFile();
    show("", [el("p", null, "Calculating the fingerprint of " + file.name + "…")]);
    file.arrayBuffer().then(function (buf) {
      return window.crypto.subtle.digest("SHA-256", buf);
    }).then(function (digest) {
      if (!current || current.name !== file.name) return;
      current.hash = hex(digest);
      showFile();
      check();
    }).catch(function () {
      show("err", [title("fa-circle-exclamation", "The file could not be read."), el("p", null, "Try again, or pick another copy of it.")]);
    });
  }

  function useHash(raw) {
    var hash = String(raw || "").trim().toLowerCase();
    if (!HASH_RE.test(hash)) {
      show("err", [title("fa-circle-exclamation", "That is not a SHA-256."),
        el("p", null, "A SHA-256 is exactly 64 characters, each 0-9 or a-f.")]);
      return;
    }
    stopPolling();
    current = { hash: hash, name: null, size: null };
    showFile();
    check();
  }

  function showFile() {
    var info = $("ts-file-info");
    info.hidden = false;
    var name = $("ts-file-name");
    name.textContent = "";
    if (current.name) {
      name.appendChild(document.createTextNode(current.name + " "));
      name.appendChild(el("span", null, "(" + fmtSize(current.size) + ")"));
    } else {
      name.appendChild(el("span", null, "Fingerprint entered by hand"));
    }
    $("ts-hash").textContent = current.hash || "…";
  }

  // ---------- checking ----------

  function fetchJson(url, init) {
    return fetch(url, init).then(function (r) {
      return r.json().then(function (d) { return { status: r.status, body: d }; });
    });
  }

  function check() {
    var hash = current.hash;
    show("", [el("p", null, "Looking for this fingerprint on the blockchain…")]);
    var onChain = fetchJson(EXPLORER + "/api/stamp/" + hash).then(function (r) {
      if (r.status !== 200 || !r.body) throw new Error("explorer");
      return r.body;
    });
    var ours = fetchJson("/stamp/lookup/" + hash).then(function (r) {
      return r.body && r.body.ok ? r.body.record : null;
    }).catch(function () { return null; });

    Promise.all([onChain, ours]).then(function (both) {
      if (!current || current.hash !== hash) return;
      var chain = both[0], record = both[1];
      if (chain.found) return showStamped(chain);
      if (record) return showPending(record); // ours, not in a block yet
      showNotStamped();
    }).catch(function () {
      if (!current || current.hash !== hash) return;
      var retry = el("button", { type: "button", class: "btn btn-secondary" }, "Try again");
      retry.addEventListener("click", check);
      show("err", [title("fa-circle-exclamation", "The blockchain explorer could not be reached."),
        el("p", null, "Without it this page cannot tell whether the file is stamped. Please try again in a moment."),
        el("div", { class: "ts-actions" }, [retry])]);
    });
  }

  function showStamped(s) {
    stopPolling();
    var rows = [
      ["Block time", fmtUtc(s.blocktime)],
      ["Your time", fmtLocal(s.blocktime)],
      ["Block", "#" + s.blockheight],
      ["Confirmations", s.confirmations == null ? "…" : String(s.confirmations)],
    ];
    var dl = el("dl", { class: "ts-proof" }, rows.map(function (r) {
      return el("div", null, [el("dt", null, r[0]), el("dd", null, r[1])]);
    }));
    dl.appendChild(el("div", null, [el("dt", null, "Transaction"), el("dd", null, [txLink(s.txid)])]));

    var nodes = [
      title("fa-circle-check", "Stamped. This file existed on " + fmtUtc(s.blocktime) + "."),
      el("p", null, current.name
        ? "The fingerprint of " + current.name + " is in S256 block #" + s.blockheight + ". The file has not changed since then."
        : "This fingerprint is in S256 block #" + s.blockheight + ". Drop the file itself to confirm it matches."),
      dl
    ];
    if (s.count > 1) {
      nodes.push(el("p", null, "It was stamped " + s.count + " times; the earliest stamp, shown here, is the one that counts."));
    }
    var receipt = el("button", { type: "button", class: "btn btn-primary" }, [icon("fa-file-arrow-down"), " Download receipt"]);
    receipt.addEventListener("click", function () { downloadReceipt(s); });
    nodes.push(el("div", { class: "ts-actions" }, [receipt]));
    nodes.push(el("p", { class: "faucet-muted faucet-small" },
      "Keep the receipt together with this exact file. Any change to the file, even re-saving it, gives a different fingerprint."));
    show("ok", nodes);
  }

  function showPending(record) {
    var nodes = [
      title("fa-hourglass-half", "Stamp sent, waiting for the next block."),
      el("p", null, [
        "The fingerprint was sent to the network" + (record.createdAt ? " on " + fmtUtc(Math.floor(record.createdAt / 1000)) : "") +
        ". It becomes proof once a block includes it, usually within 20 minutes. This page checks again by itself every 30 seconds; you can also come back later and drop the same file. Transaction: ",
        txLink(record.txid)
      ]),
    ];
    if (!record.txid) nodes[1] = el("p", null, "The stamp is being sent right now. This page checks again by itself.");
    show("wait", nodes);
    stopPolling();
    var hash = current.hash;
    pollTimer = setTimeout(function () {
      if (current && current.hash === hash) check();
    }, POLL_MS);
  }

  function showNotStamped() {
    stopPolling();
    var nodes = [
      title("fa-circle-info", "This file is not stamped yet."),
      el("p", null, current.name
        ? "No stamp of " + current.name + " exists on the S256 blockchain. If you expected one, the file has probably changed since: compare it with the copy you stamped."
        : "No stamp of this fingerprint exists on the S256 blockchain."),
    ];
    if (!service.enabled) {
      nodes.push(el("p", null, "Free stamping is not switched on right now. Please try again later."));
      show("", nodes);
      return;
    }
    nodes.push(el("p", null, "Stamp it now, for free: only the fingerprint goes on the blockchain, the file stays with you."));
    var ts = el("div", { id: "ts-turnstile" });
    var btn = el("button", { type: "button", class: "btn btn-primary" }, [icon("fa-stamp"), " Stamp this file"]);
    btn.disabled = true;
    nodes.push(el("div", { class: "ts-actions" }, [ts]));
    nodes.push(el("div", { class: "ts-actions" }, [btn]));
    show("", nodes);

    token = null;
    whenTurnstile(function () {
      if (!document.body.contains(ts)) return;
      widgetId = window.turnstile.render(ts, {
        sitekey: service.siteKey,
        theme: document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark",
        callback: function (t) { token = t; btn.disabled = false; },
        "expired-callback": function () { token = null; btn.disabled = true; },
        "error-callback": function () { token = null; btn.disabled = true; }
      });
    });
    btn.addEventListener("click", function () { createStamp(btn); });
  }

  function whenTurnstile(cb) {
    if (window.turnstile) return cb();
    var t = setInterval(function () { if (window.turnstile) { clearInterval(t); cb(); } }, 150);
  }

  function createErrorText(reason, retryMs) {
    switch (reason) {
      case "visitor_limit": return "You have used today's free stamps. You can stamp again in " + duration(retryMs) + ".";
      case "total_limit": return "Today's free stamps for everyone are used up. Stamping opens again in " + duration(retryMs) + ".";
      case "rate_limited": return "Slow down a little and try again in a minute.";
      case "busy": return "Many stamps are waiting for the same block. Please try again after the next block, in about 20 minutes.";
      case "stamps_empty": return "The stamp wallet is empty right now. Please try again later.";
      case "in_progress": return "This file is being stamped right now. The page will show it in a moment.";
      case "captcha_failed": return "The anti-bot check failed. Please tick the box again.";
      case "captcha_unavailable": return "The anti-bot check is unavailable right now. Please try again shortly.";
      case "disabled": return "Free stamping is not switched on right now.";
      default: return "Something went wrong while stamping. Please try again shortly.";
    }
  }

  function createStamp(btn) {
    if (!token || !current || !current.hash) return;
    btn.disabled = true;
    var hash = current.hash;
    fetchJson("/stamp/create", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hash: hash, turnstileToken: token })
    }).then(function (r) {
      var d = r.body || {};
      if (!current || current.hash !== hash) return;
      if (d.ok) {
        loadStatus();
        // Made now, or made earlier by someone else: check again so the page
        // shows whatever is true now (in a block already, or still waiting).
        if (d.existing) return check();
        return showPending({ txid: d.txid, createdAt: d.createdAt, status: "sent" });
      }
      if (d.reason === "in_progress") return showPending({ txid: null, status: "pending" });
      var again = result.querySelector(".ts-actions");
      var msg = el("p", { class: "ts-error" }, createErrorText(d.reason, d.retryAfterMs));
      result.className = "ts-result is-err";
      var old = result.querySelector(".ts-error");
      if (old) old.remove();
      result.insertBefore(msg, again);
    }).catch(function () {
      show("err", [title("fa-circle-exclamation", "The stamp service could not be reached."), el("p", null, "Please try again shortly.")]);
    }).then(function () {
      token = null;
      if (window.turnstile && widgetId !== null) { try { window.turnstile.reset(widgetId); } catch (e) { /* widget gone */ } }
    });
  }

  // ---------- receipt ----------

  function downloadReceipt(s) {
    var receipt = {
      type: "S256 timestamp receipt",
      version: 1,
      file: current.name ? { name: current.name, size: current.size } : null,
      sha256: current.hash,
      chain: "S256 (SHA256Coin) mainnet",
      txid: s.txid,
      block: {
        height: s.blockheight,
        hash: s.blockhash,
        time: s.blocktime,
        timeUtc: new Date(s.blocktime * 1000).toISOString()
      },
      outputScript: "6a25" + STAMP_PREFIX + current.hash,
      verify: [
        "1. Hash the file: sha256sum <file> (macOS: shasum -a 256 <file>, Windows: Get-FileHash <file>). It must equal sha256 above.",
        "2. sha256coin-cli getrawtransaction " + s.txid + " true " + s.blockhash + " : one output's scriptPubKey hex must equal outputScript above.",
        "3. sha256coin-cli getblockhash " + s.blockheight + " must print " + s.blockhash + " (the block is in the chain); getblockheader " + s.blockhash + " shows its time.",
        "Or open https://sha256coin.eu/timestamp?hash=" + current.hash + " or " + EXPLORER + "/api/stamp/" + current.hash
      ],
      explorer: EXPLORER + "/tx/" + s.txid,
      createdBy: "https://sha256coin.eu/timestamp"
    };
    var blob = new Blob([JSON.stringify(receipt, null, 2) + "\n"], { type: "application/json" });
    var url = URL.createObjectURL(blob);
    var a = el("a", { href: url, download: "s256-timestamp-" + current.hash.slice(0, 12) + ".json" });
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  // ---------- service status ----------

  function loadStatus() {
    return fetchJson("/stamp/status").then(function (r) {
      var d = r.body;
      if (!d || !d.ok) throw new Error("status");
      service.enabled = !!d.enabled && !!d.turnstileSiteKey;
      service.siteKey = d.turnstileSiteKey;
      $("ts-limit").textContent = d.perVisitorDaily + " stamps per visitor per day";
      if (!service.enabled) {
        $("ts-state").textContent = "checking only, stamping is off";
      } else if (d.balance !== null && Number(d.balance) < 0.0001) {
        $("ts-state").textContent = "stamp wallet empty, checking only";
      } else {
        $("ts-state").textContent = "online";
      }
    }).catch(function () {
      service.enabled = false;
      $("ts-state").textContent = "checking only";
      $("ts-limit").textContent = "unavailable";
    });
  }

  // ---------- wiring ----------

  var input = $("ts-file");
  var drop = $("ts-drop");
  input.addEventListener("change", function () {
    if (input.files && input.files[0]) hashFile(input.files[0]);
    input.value = "";
  });
  ["dragenter", "dragover"].forEach(function (type) {
    drop.addEventListener(type, function (ev) { ev.preventDefault(); drop.classList.add("is-over"); });
  });
  ["dragleave", "dragend"].forEach(function (type) {
    drop.addEventListener(type, function () { drop.classList.remove("is-over"); });
  });
  drop.addEventListener("drop", function (ev) {
    ev.preventDefault();
    drop.classList.remove("is-over");
    var files = ev.dataTransfer && ev.dataTransfer.files;
    if (files && files[0]) hashFile(files[0]);
  });
  // A file dropped next to the box would otherwise be opened by the browser,
  // leaving the page.
  ["dragover", "drop"].forEach(function (type) {
    window.addEventListener(type, function (ev) { if (!drop.contains(ev.target)) ev.preventDefault(); });
  });

  $("ts-paste-form").addEventListener("submit", function (ev) {
    ev.preventDefault();
    useHash($("ts-hash-input").value);
  });

  loadStatus().then(function () {
    // Links from the explorer and receipts: /timestamp?hash=<sha256>
    var q = new URLSearchParams(window.location.search).get("hash");
    if (q) {
      $("ts-paste").open = true;
      $("ts-hash-input").value = q;
      useHash(q);
    }
  });
})();
