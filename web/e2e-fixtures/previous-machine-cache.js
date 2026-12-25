self.addEventListener('activate', event => event.waitUntil(self.clients.claim()))
self.addEventListener('fetch', event => {
    if (new URL(event.request.url).pathname !== '/api/machines') return
    event.respondWith(caches.match(event.request).then(response => response ?? Response.error()))
})
