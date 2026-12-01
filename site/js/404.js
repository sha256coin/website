    (function () {
      var root = document.documentElement;
      var icon = document.querySelector(".theme-icon");
      function setIcon() { icon.textContent = root.getAttribute("data-theme") === "dark" ? "☀️" : "🌙"; }
      setIcon();
      document.getElementById("theme-toggle").addEventListener("click", function () {
        var next = root.getAttribute("data-theme") === "dark" ? "light" : "dark";
        root.setAttribute("data-theme", next);
        try { localStorage.setItem("theme", next); } catch (e) {}
        setIcon();
      });
      var toggle = document.querySelector(".mobile-menu-toggle");
      var links = document.querySelector(".nav-links");
      toggle.addEventListener("click", function () {
        toggle.classList.toggle("active");
        links.classList.toggle("active");
      });
      document.getElementById("current-year").textContent = new Date().getFullYear();
      // Show the requested address (textContent, so nothing is interpreted as HTML)
      var p = location.pathname + location.search;
      if (p && p !== "/404.html") {
        document.getElementById("nf-path-text").textContent = p.length > 120 ? p.slice(0, 117) + "..." : p;
        document.getElementById("nf-path").hidden = false;
      }
    })();
  
