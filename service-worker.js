const CACHE_NAME = 'drink-timer-v5';
const FILES = ['./','./index.html','./style.css','./script.js','./manifest.json','./icon-192.png','./icon-512.png'];

self.addEventListener('install', evt => {
  evt.waitUntil(caches.open(CACHE_NAME).then(c=>c.addAll(FILES)));
  self.skipWaiting();
});

self.addEventListener('activate', evt=>{
  evt.waitUntil(caches.keys().then(keys=>Promise.all(keys.map(k=>k===CACHE_NAME?null:caches.delete(k)))));
  self.clients.claim();
});

self.addEventListener('fetch', evt=>{
  const req = evt.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
  // Network first so updates arrive; the cache covers offline use.
  evt.respondWith(
    fetch(req).then(res => {
      if (res.ok) {
        const copy = res.clone();
        evt.waitUntil(caches.open(CACHE_NAME).then(c => c.put(req, copy)));
      }
      return res;
    }).catch(() => caches.match(req).then(r => r || Response.error()))
  );
});
