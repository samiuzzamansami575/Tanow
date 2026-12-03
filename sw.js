/* Tanow service worker: keeps the app working offline.
   Release rule: every time you upload a new index.html, change CACHE_VERSION below (tanow-v126, tanow-v127 ...). */
const CACHE_VERSION = "tanow-v125";
const SHELL = [
  "./", "./index.html", "./manifest.json", "./firebase-sync.js",
  "./icon-192.png", "./icon-512.png", "./maskable-512.png", "./apple-touch-icon.png", "./favicon-32.png"
];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(CACHE_VERSION).then(c => c.addAll(SHELL)));   // no skipWaiting: the app asks the person first
});

self.addEventListener("activate", e => {
  e.waitUntil(
    caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE_VERSION).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("message", e => { if (e.data === "skip-waiting") self.skipWaiting(); });

self.addEventListener("fetch", e => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;                            // Firebase and fonts go straight to the network

  if (req.mode === "navigate") {                                         // open the page: network first, cached copy when offline
    e.respondWith(
      fetch(req).then(r => { const copy = r.clone(); caches.open(CACHE_VERSION).then(c => c.put("./index.html", copy)); return r; })
        .catch(() => caches.match("./index.html").then(r => r || caches.match("./")))
    );
    return;
  }
  e.respondWith(                                                         // everything else: cached copy now, refresh in the background
    caches.match(req).then(hit => {
      const net = fetch(req).then(r => {
        if (r && r.status === 200) { const copy = r.clone(); caches.open(CACHE_VERSION).then(c => c.put(req, copy)); }
        return r;
      }).catch(() => hit);
      return hit || net;
    })
  );
});
