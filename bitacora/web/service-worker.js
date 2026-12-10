const CACHE = "bitacora-shell-v10";
const ARCHIVOS = ["/", "/app.js", "/styles.css", "/manifest.webmanifest"];

self.addEventListener("install", (evento) => {
  evento.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(ARCHIVOS)));
  self.skipWaiting();
});

self.addEventListener("activate", (evento) => {
  evento.waitUntil(
    caches.keys().then((nombres) => Promise.all(
      nombres.filter((nombre) => nombre.startsWith("bitacora-shell-") && nombre !== CACHE)
        .map((nombre) => caches.delete(nombre)),
    )),
  );
  self.clients.claim();
});

self.addEventListener("fetch", (evento) => {
  const url = new URL(evento.request.url);
  if (evento.request.method !== "GET" || url.origin !== self.location.origin) return;
  if (url.pathname === "/incidencias" || url.pathname === "/cambios") return;

  if (evento.request.mode === "navigate") {
    evento.respondWith(fetch(evento.request).catch(async () => {
      const cache = await caches.open(CACHE);
      return (await cache.match("/")) || Response.error();
    }));
    return;
  }

  evento.respondWith(caches.match(evento.request).then((guardado) => {
    const red = fetch(evento.request).then((respuesta) => {
      if (respuesta.ok) caches.open(CACHE).then((cache) => cache.put(evento.request, respuesta.clone()));
      return respuesta;
    });
    return guardado || red;
  }));
});
