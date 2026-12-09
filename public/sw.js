const C = "planner-v1";
const ASSETS = ["/", "/manifest.json", "/icon-192.png", "/icon-512.png"];
self.addEventListener("install", e => {
  self.skipWaiting();
  e.waitUntil(caches.open(C).then(c => Promise.all(ASSETS.map(a => c.add(a).catch(() => {})))));
});
self.addEventListener("activate", e => e.waitUntil(
  caches.keys().then(ks => Promise.all(ks.filter(k => k !== C).map(k => caches.delete(k)))).then(() => self.clients.claim())
));
// Primero la red (para recibir las actualizaciones); si no hay conexión o tarda más de 3 s, usa la copia guardada.
self.addEventListener("fetch", e => {
  const r = e.request, u = new URL(r.url);
  if (r.method !== "GET" || u.origin !== location.origin || u.pathname.startsWith("/api/")) return;
  e.respondWith(new Promise(res => {
    let done = false;
    const cached = () => caches.match(r).then(m => m || caches.match("/"));
    const t = setTimeout(() => cached().then(m => { if (m && !done) { done = true; res(m); } }), 3000);
    fetch(r).then(x => {
      clearTimeout(t);
      if (x.ok) { const cp = x.clone(); caches.open(C).then(c => c.put(r, cp)); }
      if (!done) { done = true; res(x); }
    }).catch(() => {
      clearTimeout(t);
      cached().then(m => { if (!done) { done = true; res(m || Response.error()); } });
    });
  }));
});
self.addEventListener("push", e => {
  let d = { title: "⏰ Planner de Mati", body: "Tenés un aviso" };
  try { d = e.data.json(); } catch (x) {}
  e.waitUntil(self.registration.showNotification(d.title, {
    body: d.body, icon: "/icon-192.png", badge: "/icon-192.png",
    vibrate: [300, 150, 300, 150, 300], requireInteraction: true, tag: d.title + d.body
  }));
});
self.addEventListener("notificationclick", e => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(l => {
    for (const c of l) { if ("focus" in c) return c.focus(); }
    return self.clients.openWindow("/");
  }));
});
