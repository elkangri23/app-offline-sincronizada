const DB_NAME = "bitacora-local";
const DB_VERSION = 1;
let API_BASE = (
  localStorage.getItem("bitacora-servidor")
  ?? (window.__TAURI__ || location.hostname === "tauri.localhost" || location.protocol === "tauri:"
    ? "http://127.0.0.1:8000"
    : "")
).replace(/\/$/, "");
const ESTADOS = { abierta: "Abierta", en_curso: "En curso", cerrada: "Cerrada" };

const elementos = {
  connection: document.querySelector("#connection"),
  connectionLabel: document.querySelector("#connection-label"),
  syncTitle: document.querySelector("#sync-title"),
  syncDetail: document.querySelector("#sync-detail"),
  syncButton: document.querySelector("#sync-button"),
  issueList: document.querySelector("#issue-list"),
  issueCount: document.querySelector("#issue-count"),
  pendingCount: document.querySelector("#pending-count"),
  emptyState: document.querySelector("#empty-state"),
  dialog: document.querySelector("#issue-dialog"),
  form: document.querySelector("#issue-form"),
  dialogTitle: document.querySelector("#dialog-title"),
  titleInput: document.querySelector("#title-input"),
  descriptionInput: document.querySelector("#description-input"),
  stateInput: document.querySelector("#state-input"),
  formError: document.querySelector("#form-error"),
  saveButton: document.querySelector("#save-button"),
  serverDialog: document.querySelector("#server-dialog"),
  serverForm: document.querySelector("#server-form"),
  serverUrlInput: document.querySelector("#server-url-input"),
  serverError: document.querySelector("#server-error"),
  saveServerButton: document.querySelector("#save-server-button"),
  lanShareControl: document.querySelector("#lan-share-control"),
  lanShareInput: document.querySelector("#lan-share-input"),
  lanShareStatus: document.querySelector("#lan-share-status"),
};

let db;
let syncInProgress = false;
let retryDelay = 1000;
let retryTimer = null;
let editingId = null;

function abrirBaseDeDatos() {
  return new Promise((resolve, reject) => {
    const solicitud = indexedDB.open(DB_NAME, DB_VERSION);
    solicitud.onupgradeneeded = () => {
      const base = solicitud.result;
      base.createObjectStore("incidencias", { keyPath: "id" });
      base.createObjectStore("pendientes", { keyPath: "orden", autoIncrement: true });
    };
    solicitud.onsuccess = () => resolve(solicitud.result);
    solicitud.onerror = () => reject(solicitud.error);
  });
}

function solicitud(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function transaccionTerminada(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error || new Error("No se pudo guardar en este dispositivo."));
    tx.onerror = () => reject(tx.error || new Error("No se pudo guardar en este dispositivo."));
  });
}

async function leerTodo(nombre) {
  const tx = db.transaction(nombre, "readonly");
  const terminado = transaccionTerminada(tx);
  const filas = await solicitud(tx.objectStore(nombre).getAll());
  await terminado;
  return filas;
}

function crear(tag, clase, texto) {
  const nodo = document.createElement(tag);
  if (clase) nodo.className = clase;
  if (texto !== undefined) nodo.textContent = texto;
  return nodo;
}

function obtenerConflicto(pendientes, id) {
  return pendientes.find((fila) => fila.cambio.id === id && fila.conflicto)?.conflicto || null;
}

async function dibujar() {
  const [incidencias, pendientes] = await Promise.all([
    leerTodo("incidencias"),
    leerTodo("pendientes"),
  ]);
  incidencias.sort((a, b) => b.actualizada - a.actualizada || a.titulo.localeCompare(b.titulo, "es"));
  elementos.issueList.replaceChildren();
  elementos.emptyState.hidden = incidencias.length !== 0;
  elementos.issueCount.textContent = `${incidencias.length} ${incidencias.length === 1 ? "incidencia" : "incidencias"}`;

  const conflictos = pendientes.filter((fila) => fila.conflicto).length;
  elementos.pendingCount.textContent = conflictos
    ? `${conflictos} ${conflictos === 1 ? "conflicto" : "conflictos"}`
    : pendientes.length
      ? `${pendientes.length} ${pendientes.length === 1 ? "cambio pendiente" : "cambios pendientes"}`
      : "Todo al día";

  for (const incidencia of incidencias) {
    elementos.issueList.append(crearTarjeta(incidencia, pendientes));
  }
}

function crearTarjeta(incidencia, pendientes) {
  const tarjeta = crear("article", "issue-card");
  const filaSuperior = crear("div", "issue-top");
  const estado = crear("span", `state ${incidencia.estado}`, ESTADOS[incidencia.estado] || incidencia.estado);
  const editar = crear("button", "text-button", "Editar");
  editar.type = "button";
  editar.addEventListener("click", () => abrirFormulario(incidencia));
  filaSuperior.append(estado, editar);

  const titulo = crear("h3", "", incidencia.titulo);
  const descripcion = crear("p", "issue-description", incidencia.descripcion || "Sin descripción.");
  const pie = crear("div", "issue-bottom");
  const cambios = pendientes.filter((fila) => fila.cambio.id === incidencia.id);
  const conflicto = obtenerConflicto(pendientes, incidencia.id);
  const marca = crear("span", `sync-state ${conflicto ? "conflict" : cambios.length ? "pending" : ""}`,
    conflicto ? "● Conflicto" : cambios.length ? "◷ Pendiente de sincronizar" : "✓ Sincronizada");
  pie.append(marca, crear("span", "sync-state", `v${incidencia.version || 0}`));
  tarjeta.append(filaSuperior, titulo, descripcion, pie);

  if (conflicto) tarjeta.append(crearPanelConflicto(incidencia, conflicto));
  return tarjeta;
}

function crearPanelConflicto(incidencia, conflicto) {
  const panel = crear("div", "conflict-box");
  panel.append(crear("strong", "", "Esta incidencia también cambió en otro dispositivo"));
  const actual = conflicto.actual;
  panel.append(crear("p", "", actual
    ? `La versión del servidor (v${actual.version}) tiene el título «${actual.titulo}». Elige qué versión conservar.`
    : "El servidor ya no tiene esta incidencia. Puedes volver a publicar tu versión."));
  const acciones = crear("div", "conflict-actions");
  if (actual) {
    const usarServidor = crear("button", "text-button", "Usar versión del servidor");
    usarServidor.type = "button";
    usarServidor.addEventListener("click", () => resolverConflicto(incidencia.id, "servidor", conflicto));
    acciones.append(usarServidor);
  }
  const conservarLocal = crear("button", "text-button keep", "Conservar mi versión");
  conservarLocal.type = "button";
  conservarLocal.addEventListener("click", () => resolverConflicto(incidencia.id, "local", conflicto));
  acciones.append(conservarLocal);
  panel.append(acciones);
  return panel;
}

async function abrirFormulario(incidencia = null) {
  editingId = incidencia?.id || null;
  elementos.dialogTitle.textContent = incidencia ? "Editar incidencia" : "Nueva incidencia";
  elementos.saveButton.textContent = incidencia ? "Guardar cambios" : "Guardar incidencia";
  elementos.titleInput.value = incidencia?.titulo || "";
  elementos.descriptionInput.value = incidencia?.descripcion || "";
  elementos.stateInput.value = incidencia?.estado || "abierta";
  elementos.formError.hidden = true;
  elementos.dialog.showModal();
  elementos.titleInput.focus();
}

function abrirConfiguracionServidor() {
  elementos.serverUrlInput.value = API_BASE;
  elementos.serverError.hidden = true;
  elementos.serverDialog.showModal();
  elementos.serverUrlInput.focus();
  refrescarCompartirRed();
}

function interpretarEstadoRed(valor) {
  const [activo, ...direcciones] = valor.split("\n");
  return { activo: activo === "1", direcciones: direcciones.filter(Boolean) };
}

function mostrarEstadoRed(estado) {
  elementos.lanShareInput.checked = estado.activo;
  const servidorLocal = ["http://127.0.0.1:8000", "http://localhost:8000"].includes(API_BASE);
  elementos.lanShareInput.disabled = !servidorLocal;
  if (!servidorLocal) {
    elementos.lanShareStatus.textContent = "Selecciona el servidor local para compartir este equipo.";
  } else if (estado.activo && estado.direcciones.length) {
    elementos.lanShareStatus.textContent = `Otros equipos pueden abrir: ${estado.direcciones.join(", ")}`;
  } else if (estado.activo) {
    elementos.lanShareStatus.textContent = "Servidor compartido; no se detectó una dirección de red automáticamente.";
  } else {
    elementos.lanShareStatus.textContent = "El acceso desde otros equipos está desactivado.";
  }
}

async function refrescarCompartirRed() {
  if (!window.__TAURI__?.core?.invoke) {
    elementos.lanShareControl.hidden = true;
    return;
  }
  elementos.lanShareControl.hidden = false;
  try {
    const estado = await window.__TAURI__.core.invoke("backend_lan_status");
    mostrarEstadoRed(interpretarEstadoRed(estado));
  } catch (error) {
    elementos.lanShareStatus.textContent = error.message || "No se pudo leer el estado de red.";
  }
}

async function cambiarCompartirRed() {
  const nuevoEstado = elementos.lanShareInput.checked;
  elementos.lanShareInput.disabled = true;
  try {
    const estado = await window.__TAURI__.core.invoke("set_lan_sharing", { enabled: nuevoEstado });
    mostrarEstadoRed(interpretarEstadoRed(estado));
  } catch (error) {
    elementos.lanShareInput.checked = !nuevoEstado;
    elementos.serverError.textContent = error.message || "No se pudo cambiar el acceso a la red local.";
    elementos.serverError.hidden = false;
  } finally {
    await refrescarCompartirRed();
  }
}

async function guardarConfiguracionServidor(evento) {
  evento.preventDefault();
  const entrada = elementos.serverUrlInput.value.trim();
  let url = "";
  if (entrada) {
    try {
      const destino = new URL(entrada);
      if (!['http:', 'https:'].includes(destino.protocol)
        || destino.username || destino.password || destino.search || destino.hash
        || (destino.pathname !== "/" && destino.pathname !== "")) {
        throw new Error("Introduce una dirección HTTP o HTTPS sin ruta adicional.");
      }
      url = destino.origin;
    } catch (error) {
      elementos.serverError.textContent = error.message || "La dirección del servidor no es válida.";
      elementos.serverError.hidden = false;
      return;
    }
  }
  if (!window.__TAURI__?.core?.invoke && url && url !== location.origin) {
    elementos.serverError.textContent = "En el navegador, abre Bitácora desde la dirección del servidor que quieras usar.";
    elementos.serverError.hidden = false;
    return;
  }

  elementos.saveServerButton.disabled = true;
  try {
    if (window.__TAURI__?.core?.invoke) {
      API_BASE = await window.__TAURI__.core.invoke("set_backend_url", { url });
    } else {
      const mismaPagina = !url || url === location.origin;
      if (mismaPagina) localStorage.removeItem("bitacora-servidor");
      else localStorage.setItem("bitacora-servidor", url);
      API_BASE = mismaPagina ? "" : url;
    }
    elementos.serverDialog.close();
    await refrescarCompartirRed();
    await sincronizar();
  } catch (error) {
    elementos.serverError.textContent = error.message || "No se pudo guardar la dirección del servidor.";
    elementos.serverError.hidden = false;
  } finally {
    elementos.saveServerButton.disabled = false;
  }
}

async function guardarFormulario(evento) {
  evento.preventDefault();
  const titulo = elementos.titleInput.value.trim();
  if (!titulo) {
    elementos.formError.textContent = "Escribe un título para la incidencia.";
    elementos.formError.hidden = false;
    elementos.titleInput.focus();
    return;
  }

  elementos.saveButton.disabled = true;
  try {
    const tx = db.transaction(["incidencias", "pendientes"], "readwrite");
    const terminado = transaccionTerminada(tx);
    const incidencias = tx.objectStore("incidencias");
    const pendientes = tx.objectStore("pendientes");
    const id = editingId || crypto.randomUUID();
    const actual = editingId ? await solicitud(incidencias.get(id)) : null;
    if (editingId && !actual) throw new Error("No encontramos esta incidencia en el dispositivo.");

    const versionBase = actual?.version || 0;
    const cambio = {
      operacion: crypto.randomUUID(),
      id,
      titulo,
      descripcion: elementos.descriptionInput.value.trim(),
      estado: elementos.stateInput.value,
      version_base: versionBase,
    };
    const nueva = {
      id,
      titulo: cambio.titulo,
      descripcion: cambio.descripcion,
      estado: cambio.estado,
      version: versionBase + 1,
      actualizada: Date.now(),
    };
    incidencias.put(nueva);
    pendientes.add({ cambio, conflicto: null });
    await terminado;
    elementos.dialog.close();
    await dibujar();
    sincronizar();
  } catch (error) {
    elementos.formError.textContent = error.message || "No se pudo guardar la incidencia.";
    elementos.formError.hidden = false;
  } finally {
    elementos.saveButton.disabled = false;
  }
}

async function resolverConflicto(id, opcion, conflicto) {
  const tx = db.transaction(["incidencias", "pendientes"], "readwrite");
  const terminado = transaccionTerminada(tx);
  const incidencias = tx.objectStore("incidencias");
  const pendientes = tx.objectStore("pendientes");
  const [local, cola] = await Promise.all([solicitud(incidencias.get(id)), solicitud(pendientes.getAll())]);
  const relacionadas = cola.filter((fila) => fila.cambio.id === id).sort((a, b) => a.orden - b.orden);
  for (const fila of relacionadas) pendientes.delete(fila.orden);

  if (opcion === "servidor") {
    if (conflicto.actual) incidencias.put({ ...conflicto.actual, actualizada: Date.now() });
    else incidencias.delete(id);
  } else {
    const remoto = conflicto.actual;
    const version = remoto?.version || 0;
    const cambio = {
      operacion: crypto.randomUUID(), id, titulo: local.titulo,
      descripcion: local.descripcion, estado: local.estado, version_base: version,
    };
    incidencias.put({ ...local, version: version + 1, actualizada: Date.now() });
    pendientes.add({ cambio, conflicto: null });
  }

  await terminado;
  await dibujar();
  sincronizar();
}

async function pedirJson(url, opciones = {}) {
  const respuesta = await fetch(url, { cache: "no-store", ...opciones });
  const cuerpo = await respuesta.json();
  return { respuesta, cuerpo };
}

async function guardarConfirmacion(confirmada, operacion) {
  const tx = db.transaction(["incidencias", "pendientes"], "readwrite");
  const terminado = transaccionTerminada(tx);
  const incidencias = tx.objectStore("incidencias");
  const pendientes = tx.objectStore("pendientes");
  const actual = await solicitud(incidencias.get(confirmada.id));
  pendientes.delete(operacion);
  const colaRestante = (await solicitud(pendientes.getAll()))
    .filter((fila) => fila.cambio.id === confirmada.id && fila.cambio.operacion !== operacion);
  if (colaRestante.length && actual) {
    incidencias.put({ ...actual, version: confirmada.version + colaRestante.length });
  } else {
    incidencias.put({ ...confirmada, actualizada: actual?.actualizada || Date.now() });
  }
  await terminado;
}

async function guardarInstantanea(remotas) {
  const tx = db.transaction(["incidencias", "pendientes"], "readwrite");
  const terminado = transaccionTerminada(tx);
  const incidencias = tx.objectStore("incidencias");
  const pendientes = tx.objectStore("pendientes");
  const [cola, locales] = await Promise.all([solicitud(pendientes.getAll()), solicitud(incidencias.getAll())]);
  const idsConCambios = new Set(cola.map((fila) => fila.cambio.id));
  const idsRemotos = new Set(remotas.map((fila) => fila.id));
  for (const local of locales) {
    if (!idsRemotos.has(local.id) && !idsConCambios.has(local.id)) incidencias.delete(local.id);
  }
  for (const remota of remotas) {
    if (!idsConCambios.has(remota.id)) incidencias.put({ ...remota, actualizada: Date.now() });
  }
  await terminado;
}

function actualizarEstado(estado, detalle = "") {
  elementos.connection.classList.remove("online", "offline");
  if (estado === "online") {
    elementos.connection.classList.add("online");
    elementos.connectionLabel.textContent = "Servidor conectado";
    elementos.syncTitle.textContent = "Todo está sincronizado";
    elementos.syncDetail.textContent = detalle || "Las incidencias de este dispositivo están al día.";
  } else if (estado === "syncing") {
    elementos.connectionLabel.textContent = "Sincronizando";
    elementos.syncTitle.textContent = "Sincronizando cambios…";
    elementos.syncDetail.textContent = detalle || "Tus incidencias siguen disponibles en este dispositivo.";
  } else if (estado === "conflict") {
    elementos.connection.classList.add("online");
    elementos.connectionLabel.textContent = "Requiere atención";
    elementos.syncTitle.textContent = "Hay cambios que necesitan una decisión";
    elementos.syncDetail.textContent = detalle || "Elige qué versión conservar en cada incidencia en conflicto.";
  } else {
    elementos.connection.classList.add("offline");
    elementos.connectionLabel.textContent = navigator.onLine ? "Servidor no disponible" : "Sin conexión";
    elementos.syncTitle.textContent = "Cambios guardados en este dispositivo";
    elementos.syncDetail.textContent = detalle || "Se enviarán al servidor cuando vuelva la conexión.";
  }
}

async function ejecutarSincronizacion() {
  if (syncInProgress) return;
  syncInProgress = true;
  elementos.syncButton.disabled = true;
  actualizarEstado("syncing");
  try {
    const { respuesta: respuestaInicial, cuerpo: instantaneaInicial } = await pedirJson(`${API_BASE}/incidencias`);
    if (!respuestaInicial.ok) throw new Error("No se pudo consultar el servidor.");
    await guardarInstantanea(instantaneaInicial);

    const cola = (await leerTodo("pendientes")).sort((a, b) => a.orden - b.orden);
    const bloqueadas = new Set();
    let hayConflicto = false;
    for (const fila of cola) {
      const id = fila.cambio.id;
      if (fila.conflicto) {
        bloqueadas.add(id);
        hayConflicto = true;
        continue;
      }
      if (bloqueadas.has(id)) continue;

      const { respuesta, cuerpo } = await pedirJson(`${API_BASE}/cambios`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(fila.cambio),
      });
      if (respuesta.status === 409) {
        const tx = db.transaction("pendientes", "readwrite");
        const terminado = transaccionTerminada(tx);
        const almacen = tx.objectStore("pendientes");
        const actual = await solicitud(almacen.get(fila.orden));
        if (actual) almacen.put({ ...actual, conflicto: cuerpo });
        await terminado;
        bloqueadas.add(id);
        hayConflicto = true;
      } else if (!respuesta.ok) {
        throw new Error(cuerpo.error || `El servidor respondió ${respuesta.status}.`);
      } else {
        await guardarConfirmacion(cuerpo, fila.orden);
      }
    }

    const { respuesta, cuerpo } = await pedirJson(`${API_BASE}/incidencias`);
    if (!respuesta.ok) throw new Error("No se pudo actualizar la bitácora.");
    await guardarInstantanea(cuerpo);
    const restantes = await leerTodo("pendientes");
    hayConflicto = hayConflicto || restantes.some((fila) => fila.conflicto);
    retryDelay = 1000;
    actualizarEstado(hayConflicto ? "conflict" : "online");
  } catch (error) {
    actualizarEstado("offline", error instanceof TypeError ? "Se reintentará cuando el servidor esté disponible." : error.message);
    programarReintento();
  } finally {
    syncInProgress = false;
    elementos.syncButton.disabled = false;
    await dibujar();
  }
}

function programarReintento() {
  if (retryTimer !== null || !navigator.onLine) return;
  retryTimer = window.setTimeout(() => {
    retryTimer = null;
    sincronizar();
  }, retryDelay);
  retryDelay = Math.min(retryDelay * 2, 60000);
}

function sincronizar() {
  if (retryTimer !== null) {
    window.clearTimeout(retryTimer);
    retryTimer = null;
  }
  if (navigator.locks?.request) {
    return navigator.locks.request("bitacora-sincronizacion", ejecutarSincronizacion);
  }
  return ejecutarSincronizacion();
}

document.querySelector("#new-button").addEventListener("click", () => abrirFormulario());
document.querySelector("#empty-new-button").addEventListener("click", () => abrirFormulario());
document.querySelector("#sync-button").addEventListener("click", sincronizar);
document.querySelector("#server-settings-button").addEventListener("click", abrirConfiguracionServidor);
document.querySelector("#close-dialog").addEventListener("click", () => elementos.dialog.close());
document.querySelector("#cancel-dialog").addEventListener("click", () => elementos.dialog.close());
document.querySelector("#close-server-dialog").addEventListener("click", () => elementos.serverDialog.close());
document.querySelector("#cancel-server-dialog").addEventListener("click", () => elementos.serverDialog.close());
elementos.form.addEventListener("submit", guardarFormulario);
elementos.serverForm.addEventListener("submit", guardarConfiguracionServidor);
elementos.lanShareInput.addEventListener("change", cambiarCompartirRed);
window.addEventListener("online", sincronizar);
window.addEventListener("offline", () => {
  if (retryTimer !== null) window.clearTimeout(retryTimer);
  retryTimer = null;
  actualizarEstado("offline");
});
window.addEventListener("focus", sincronizar);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") sincronizar();
});

async function iniciar() {
  try {
    db = await abrirBaseDeDatos();
    if (window.__TAURI__?.core?.invoke) {
      try {
        API_BASE = await window.__TAURI__.core.invoke("backend_url");
      } catch {
        API_BASE = "http://127.0.0.1:0";
      }
    }
    await refrescarCompartirRed();
    await dibujar();
    if ("serviceWorker" in navigator) navigator.serviceWorker.register("/service-worker.js").catch(() => {});
    await sincronizar();
  } catch (error) {
    actualizarEstado("offline", error.message || "Este navegador no permite el almacenamiento local necesario.");
  }
}

iniciar();
