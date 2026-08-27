const CACHE_NAME = 'tactiprint-v12'; // Google auth + Pro tier + Lemon Squeezy monetization
const urlsToCache = ['/', '/index.html', '/css/styles.css', '/js/app.js', '/manifest.json'];
self.addEventListener('install', event => { event.waitUntil(caches.open(CACHE_NAME).then(cache => cache.addAll(urlsToCache))); });
self.addEventListener('activate', event => { event.waitUntil(caches.keys().then(cacheNames => Promise.all(cacheNames.map(cacheName => { if (cacheName !== CACHE_NAME) return caches.delete(cacheName); })))); });
self.addEventListener('fetch', event => {
  if (event.request.url.includes('supabase.co') || event.request.url.includes('lemonsqueezy.com')) return;
  if (event.request.method !== 'GET') return;
  const isAppFile = event.request.url.includes(self.location.origin) || event.request.url.includes('cdn.jsdelivr.net') || event.request.url.includes('fonts.googleapis.com') || event.request.url.includes('fonts.gstatic.com');
  if (!isAppFile) return;
  event.respondWith(fetch(event.request).then(response => { if (response && (response.status === 200 || response.type === 'opaque')) { const clone = response.clone(); caches.open(CACHE_NAME).then(cache => cache.put(event.request, clone)); } return response; }).catch(() => caches.match(event.request)));
});