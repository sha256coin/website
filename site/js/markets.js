    (async function () {
      var card = document.getElementById("live-card");
      if (!card) return;
      function num(v) { v = Number(v); return v === null || v === undefined || v === "" || !isFinite(v) ? null : v; }
      function usd(v) {
        if (v === null) return "n/a";
        if (v >= 1e9) return "$" + (v / 1e9).toFixed(2) + "B";
        if (v >= 1e6) return "$" + (v / 1e6).toFixed(2) + "M";
        if (v >= 1e3) return "$" + (v / 1e3).toFixed(1) + "K";
        return "$" + v.toFixed(2);
      }
      function set(id, t) { document.getElementById(id).textContent = t; }
      async function load() {
        try {
          var r = await fetch("https://explorer.sha256coin.eu/api/price");
          var d = await r.json();
          var price = d && num(d.price), live = !!(d && num(d.volume) > 0);
          if (!(price > 0)) throw new Error("no price");
          set("live-price", "$" + price.toFixed(price < 0.01 ? 6 : price < 1 ? 4 : 2));
          set("live-vol", live ? usd(num(d.volume)) : "n/a");
          set("live-cap", live ? usd(num(d.cap)) : "n/a");
          set("live-liq", live ? usd(num(d.liquidity)) : "n/a");
          var chg = live ? num(d.change24h) : null, el = document.getElementById("live-chg");
          el.textContent = chg === null ? "n/a" : (chg > 0 ? "+" : "") + chg.toFixed(2) + "%";
          el.style.color = chg === null ? "" : chg >= 0 ? "#2fbf71" : "#e5484d";
          var lt = num(d.lastTraded);
          set("live-note", lt && !live ? "last traded " + new Date(lt).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }) : "via LiveCoinWatch");
          card.hidden = false;
        } catch (e) { /* keep the card hidden or the last values */ }
      }
      load();
      setInterval(load, 60000);
    })();
  
