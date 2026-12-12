// Incrementa esta versión cuando cambie alguno de los recursos de ARCHIVOS.
const CACHE = "bitacora-shell-v133";
const ARCHIVOS = [
  "/", "/app.js", "/styles.css", "/manifest.webmanifest",
  "/icon.svg", "/icon-192.png", "/icon-512.png",
];
const RUTAS_CACHEABLES = new Set(ARCHIVOS);
const RUTAS_API = new Set(["/salud", "/incidencias", "/cambios", "/eventos"]);

async function responderShellOffline() {
  const cache = await caches.open(CACHE);
  return (await cache.match("/")) || Response.error();
}

self.addEventListener("install", (evento) => {
  evento.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(ARCHIVOS))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (evento) => {
  evento.waitUntil(
    Promise.all([
      caches.keys().then((nombres) => Promise.all(
        nombres.filter((nombre) => nombre.startsWith("bitacora-shell-") && nombre !== CACHE)
          .map((nombre) => caches.delete(nombre)),
      )),
      self.clients.claim(),
    ]),
  );
});

self.addEventListener("fetch", (evento) => {
  const url = new URL(evento.request.url);
  if (evento.request.method !== "GET" || url.origin !== self.location.origin) return;
  if (RUTAS_API.has(url.pathname)) return;
  if (evento.request.mode !== "navigate"
    && (url.search || !RUTAS_CACHEABLES.has(url.pathname))) return;

  if (evento.request.mode === "navigate") {
    evento.respondWith(fetch(evento.request).then((respuesta) =>
      respuesta.status >= 500 ? responderShellOffline() : respuesta,
    ).catch(responderShellOffline));
    return;
  }

  evento.respondWith(caches.open(CACHE).then((cache) =>
    cache.match(evento.request).then((guardado) => {
      const red = fetch(evento.request).then(async (respuesta) => {
        if (respuesta.ok) {
          try {
            await cache.put(evento.request, respuesta.clone());
          } catch {
            // Un fallo de caché no debe descartar una respuesta válida de la red.
          }
        }
        return respuesta;
      }).catch(() => guardado || Response.error());
      return guardado || red;
    }),
  ));
});
