(function () {
  const CONTRAST_KEY = "findhope_contrast";
  const TEXT_SCALE_KEY = "findhope_text_scale";
  let deferredInstallPrompt = null;

  function applyContrast(mode, persist = true) {
    const clean = mode === "high" ? "high" : "standard";
    document.documentElement.dataset.contrast = clean;
    if (persist) {
      try { localStorage.setItem(CONTRAST_KEY, clean); } catch {}
    }
    const btn = document.getElementById("contrastToggleBtn");
    if (btn) {
      btn.setAttribute("aria-pressed", String(clean === "high"));
      btn.classList.toggle("active", clean === "high");
      btn.textContent = clean === "high" ? "Contrast: High" : "Contrast";
    }
  }

  function applyTextScale(scale, persist = true) {
    const valid = ["normal", "large", "xl"].includes(scale) ? scale : "normal";
    document.documentElement.dataset.textScale = valid;
    if (persist) {
      try { localStorage.setItem(TEXT_SCALE_KEY, valid); } catch {}
    }
    document.querySelectorAll("[data-text-scale-btn]").forEach(btn => {
      const selected = btn.dataset.textScaleBtn === valid;
      btn.classList.toggle("active", selected);
      btn.setAttribute("aria-pressed", String(selected));
    });
  }

  function updateOnlineBanner() {
    const banner = document.getElementById("connectionStatusBanner");
    if (!banner) return;
    const online = navigator.onLine !== false;
    banner.classList.toggle("offline", !online);
    banner.classList.toggle("hidden", online);
    banner.textContent = online
      ? ""
      : "Offline Mode — Static navigation is available. Private case records and submissions require reconnection.";
  }

  function initAccessibilityAndPwa() {
    try {
      applyContrast(localStorage.getItem(CONTRAST_KEY) || "standard", false);
      applyTextScale(localStorage.getItem(TEXT_SCALE_KEY) || "normal", false);
    } catch {}

    updateOnlineBanner();
    window.addEventListener("online", updateOnlineBanner);
    window.addEventListener("offline", updateOnlineBanner);

    window.addEventListener("beforeinstallprompt", event => {
      event.preventDefault();
      deferredInstallPrompt = event;
      document.getElementById("pwaInstallBtn")?.classList.remove("hidden");
    });

    if ("serviceWorker" in navigator && (window.location.protocol === "https:" || window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1")) {
      navigator.serviceWorker.register("/sw.js").catch(() => {});
    }
  }

  async function installPwaApp() {
    if (!deferredInstallPrompt) return;
    deferredInstallPrompt.prompt();
    try {
      await deferredInstallPrompt.userChoice;
    } catch {}
    deferredInstallPrompt = null;
    document.getElementById("pwaInstallBtn")?.classList.add("hidden");
  }

  function toggleHighContrast() {
    const isHigh = document.documentElement.dataset.contrast === "high";
    applyContrast(isHigh ? "standard" : "high", true);
  }

  window.FindHopePwa = {
    applyContrast,
    applyTextScale,
    initAccessibilityAndPwa,
    installPwaApp,
    toggleHighContrast
  };
})();
