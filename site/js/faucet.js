// S256 faucet page. Talks to /faucet/status and /faucet/claim on this same site
// (server.js proxies them to the faucet service on the server itself).
(function () {
  "use strict";

  var $ = function (id) { return document.getElementById(id); };
  var area = $("faucet-claim-area");
  var claimState = { enabled: false, siteKey: null };
  var widgetId = null;
  var token = null;

  function el(tag, attrs, text) {
    var n = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) { n.setAttribute(k, attrs[k]); });
    if (text != null) n.textContent = text;
    return n;
  }

  function fmtAmount(n) {
    return Number(n).toLocaleString("en-US", { maximumFractionDigits: 8 });
  }

  function duration(ms) {
    var m = Math.ceil((ms || 0) / 60000), h = Math.floor(m / 60);
    return h > 0 ? h + "h " + (m % 60) + "m" : m + "m";
  }

  var cooldownHours = 24; // replaced by the faucet's own value in loadStatus()

  function errorText(reason, retryMs, blockedBy) {
    switch (reason) {
      case "cooldown":
        if (blockedBy === "address") return "That address already received coins in the last " + cooldownHours + " hours. Try again in " + duration(retryMs) + ".";
        if (blockedBy === "claimer") return "Your internet connection already claimed in the last " + cooldownHours + " hours (maybe from another device or with another address). Try again in " + duration(retryMs) + ".";
        return "You, or that address, already claimed recently. Try again in " + duration(retryMs) + ".";
      case "rate_limited": return "Slow down a little. Try again in " + Math.ceil((retryMs || 0) / 1000) + "s.";
      case "placeholder_detected": return "That looks like example text. Enter your real wallet address, without < > symbols.";
      case "invalid_address": return "That is not a valid S256 address. Check that you copied your own address.";
      case "faucet_empty": return "The faucet is empty right now. Please check back later.";
      case "captcha_failed": return "The check failed. Please tick the box again.";
      case "captcha_unavailable": return "The check service is unavailable right now. Please try again shortly.";
      case "web_claims_disabled": return "Claiming on this page is not switched on yet. Use /faucet in the S256 Discord for now.";
      default: return "Something went wrong sending the coins. Please try again shortly.";
    }
  }

  function setMessage(box, kind, nodes) {
    box.className = "faucet-result " + kind;
    box.textContent = "";
    nodes.forEach(function (n) { box.appendChild(typeof n === "string" ? document.createTextNode(n) : n); });
  }

  function turnstileTheme() {
    return document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark";
  }

  function whenTurnstile(cb) {
    if (window.turnstile) return cb();
    var t = setInterval(function () { if (window.turnstile) { clearInterval(t); cb(); } }, 150);
  }

  function buildForm() {
    area.textContent = "";
    var form = el("form", { id: "faucet-form", class: "faucet-form", novalidate: "" });
    var input = el("input", {
      type: "text", id: "faucet-address", class: "faucet-input", placeholder: "Your S256 address",
      autocomplete: "off", spellcheck: "false", required: "", maxlength: "120", "aria-label": "Your S256 address"
    });
    var ts = el("div", { id: "faucet-turnstile" });
    var btn = el("button", { type: "submit", id: "faucet-submit", class: "btn btn-primary" }, "Claim S256");
    btn.disabled = true;
    var result = el("div", { id: "faucet-result", class: "faucet-result", role: "status", "aria-live": "polite" });
    form.appendChild(input); form.appendChild(ts); form.appendChild(btn);
    area.appendChild(form); area.appendChild(result);

    whenTurnstile(function () {
      widgetId = window.turnstile.render("#faucet-turnstile", {
        sitekey: claimState.siteKey,
        theme: turnstileTheme(),
        callback: function (t) { token = t; btn.disabled = false; },
        "expired-callback": function () { token = null; btn.disabled = true; },
        "error-callback": function () { token = null; btn.disabled = true; }
      });
    });

    form.addEventListener("submit", function (ev) {
      ev.preventDefault();
      if (!token) return;
      var address = input.value.trim();
      if (!address) return;
      btn.disabled = true;
      setMessage(result, "", ["Sending…"]);
      fetch("/faucet/claim", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ address: address, turnstileToken: token })
      }).then(function (r) { return r.json(); }).then(function (d) {
        if (d && d.ok) {
          var explorer = "https://explorer.sha256coin.eu/tx/" + encodeURIComponent(String(d.txid));
          var link = el("a", { href: explorer, target: "_blank", rel: "noopener noreferrer" }, String(d.txid));
          setMessage(result, "ok", [
            "Sent ", el("strong", null, fmtAmount(d.amount) + " S256"), " to ",
            el("code", null, String(d.address)), ". It confirms in the next block, about 20 minutes at most. Transaction: ", link
          ]);
          form.reset();
          loadStatus();
        } else {
          setMessage(result, "err", [errorText(d && d.reason, d && d.retryAfterMs, d && d.blockedBy)]);
        }
      }).catch(function () {
        setMessage(result, "err", ["Something went wrong. Please try again."]);
      }).then(function () {
        token = null;
        btn.disabled = true;
        if (window.turnstile && widgetId !== null) window.turnstile.reset(widgetId);
      });
    });
  }

  function renderArea(offlineText) {
    if (offlineText) {
      area.textContent = "";
      area.appendChild(el("p", { class: "faucet-muted" }, offlineText));
      return;
    }
    if (!claimState.enabled) {
      area.textContent = "";
      area.appendChild(el("p", { class: "faucet-muted" },
        "Claiming on this page is not switched on yet. In the meantime, use /faucet in the S256 Discord."));
      return;
    }
    if (!$("faucet-form")) buildForm();
  }

  function loadStatus() {
    return fetch("/faucet/status").then(function (r) { return r.json(); }).then(function (d) {
      if (!d || !d.ok) throw new Error("bad status");
      claimState.enabled = !!d.webClaimEnabled && !!d.turnstileSiteKey;
      claimState.siteKey = d.turnstileSiteKey;
      var empty = d.balance === null || Number(d.balance) < Number(d.maxAmount);
      $("faucet-amount").textContent = fmtAmount(d.minAmount) + " to " + fmtAmount(d.maxAmount) + " S256";
      cooldownHours = d.cooldownHours;
      $("faucet-limit").textContent = "1 per address and per connection, every " + d.cooldownHours + "h";
      $("faucet-balance").textContent = d.balance === null ? "unavailable" : fmtAmount(d.balance) + " S256";
      $("faucet-state").textContent = empty ? "running low" : "online";
      if (d.topupAddress) {
        $("faucet-topup").textContent = d.topupAddress;
        $("faucet-refill").hidden = false;
      }
      renderArea();
    }).catch(function () {
      $("faucet-state").textContent = "offline";
      $("faucet-amount").textContent = "unavailable";
      $("faucet-limit").textContent = "unavailable";
      $("faucet-balance").textContent = "unavailable";
      renderArea("The faucet is not reachable right now. Please try again later.");
    });
  }

  // Copy the refill address
  var copyBtn = $("faucet-copy");
  if (copyBtn) {
    copyBtn.addEventListener("click", function () {
      var text = $("faucet-topup").textContent;
      var label = copyBtn.querySelector("span");
      function done(ok) {
        label.textContent = ok ? "Copied" : "Press Ctrl+C";
        setTimeout(function () { label.textContent = "Copy"; }, 2000);
      }
      function fallback() {
        var range = document.createRange();
        range.selectNodeContents($("faucet-topup"));
        var sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        var ok = false;
        try { ok = document.execCommand("copy"); } catch (e) { /* selected, user can copy by hand */ }
        done(ok);
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function () { done(true); }, fallback);
      } else {
        fallback();
      }
    });
  }

  loadStatus();
  setInterval(function () { if (!$("faucet-form") || !token) loadStatus(); }, 60000);
})();
