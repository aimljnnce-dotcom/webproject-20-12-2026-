const CACHE_NAME = "findhope-static-v1";
const SAFE_STATIC_ASSETS = [
  "/",
  "/index.html",
  "/style.css",
  "/case-status.css",
  "/chatbot.css",
  "/script.js",
  "/js/api.js",
  "/js/validation.js",
  "/js/auth-ui.js",
  "/js/datetime-picker.js",
  "/js/poster.js",
  "/js/map.js",
  "/js/pwa.js",
  "/js/community.js",
  "/js/citizen.js",
  "/js/police.js",
  "/js/intelligence.js",
  "/js/chatbot.js",
  "/manifest.webmanifest",
  "/icons/icon-192.svg",
  "/icons/icon-512.svg"
];

self.addEventListener("install", event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(SAFE_STATIC_ASSETS))
      .then(() => self.skipWaiting())
      .catch(() => {})
  );
});

self.addEventListener("activate", event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(key => key !== CACHE_NAME).map(key => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", event => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.origin !== self.location.origin) return;

  // STRICT PRIVACY: never cache API responses, private case records, evidence downloads, or auth routes
  if (url.pathname.startsWith("/api/")) {
    event.respondWith(
      fetch(event.request).catch(() => new Response(
        JSON.stringify({ error: "You are offline. Live case data and secure actions require an internet connection." }),
        { status: 503, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } }
      ))
    );
    return;
  }

  if (!SAFE_STATIC_ASSETS.includes(url.pathname)) return;

  event.respondWith(
    fetch(event.request)
      .then(networkResponse => {
        if (networkResponse && networkResponse.ok) {
          const clone = networkResponse.clone();
          caches.open(CACHE_NAME).then(cache => cache.put(event.request, clone)).catch(() => {});
        }
        return networkResponse;
      })
      .catch(() => caches.match(event.request).then(cached => cached || caches.match("/index.html")))
  );
});
