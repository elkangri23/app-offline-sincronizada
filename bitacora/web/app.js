function leerPreferencia(clave) {
  try {
    return localStorage.getItem(clave);
  } catch {
    return null;
  }
}

function guardarPreferencia(clave, valor) {
  try {
    localStorage.setItem(clave, valor);
    return true;
  } catch {
    // Las preferencias no deben impedir que la base local siga funcionando.
    return false;
  }
}

function borrarPreferencia(clave) {
  try {
    localStorage.removeItem(clave);
    return true;
  } catch {
    // La preferencia puede conservarse si el navegador bloquea localStorage.
    return false;
  }
}

const DB_NAME = "bitacora-local";
const MAX_TIMEOUT_MS = 2_147_000_000;
const VERSION_API = 1;
const DB_VERSION = 2;
const CURSOR_KEY = "cursor-servidor";
const CURSOR_ORIGIN_KEY = "cursor-servidor-origen";
const LAST_SYNC_KEY = "ultimo-contacto";
const MENSAJE_PESTANAS_KEY = "bitacora-mensaje-pestanas";
const SYNC_LOCK_NAME = "bitacora-sincronizacion";
const TIMEOUT_PETICION_MS = 10_000;
const MAX_TITULO_CARACTERES = 160;
const MAX_DESCRIPCION_CARACTERES = 4_000;
const INTERVALO_ACTUALIZACION_REMOTA_MS = 30_000;
const INTERVALO_ACTUALIZACION_LEGACY_MS = 120_000;
let API_BASE = (
  leerPreferencia("bitacora-servidor")
  ?? (window.__TAURI__ || location.hostname === "tauri.localhost" || location.protocol === "tauri:"
    ? "http://127.0.0.1:8000"
    : "")
).replace(/\/$/, "");

function origenServidorActual() {
  return API_BASE || location.origin;
}

const ESTADOS = { abierta: "Abierta", en_curso: "En curso", cerrada: "Cerrada" };

const elementos = {
  connection: document.querySelector("#connection"),
  connectionLabel: document.querySelector("#connection-label"),
  syncTitle: document.querySelector("#sync-title"),
  syncDetail: document.querySelector("#sync-detail"),
  syncDiagnostics: document.querySelector("#sync-diagnostics"),
  syncDiagnosticsText: document.querySelector("#sync-diagnostics-text"),
  copyDiagnosticsButton: document.querySelector("#copy-diagnostics-button"),
  diagnosticsCopyStatus: document.querySelector("#diagnostics-copy-status"),
  retryLocalServerButton: document.querySelector("#retry-local-server-button"),
  syncProgress: document.querySelector("#sync-progress"),
  syncButton: document.querySelector("#sync-button"),
  importButton: document.querySelector("#import-button"),
  importFile: document.querySelector("#import-file"),
  exportButton: document.querySelector("#export-button"),
  installButton: document.querySelector("#install-button"),
  updateNotice: document.querySelector("#update-notice"),
  dismissUpdateButton: document.querySelector("#dismiss-update-button"),
  reloadAppButton: document.querySelector("#reload-app-button"),
  exportStatus: document.querySelector("#export-status"),
  issueList: document.querySelector("#issue-list"),
  issueCount: document.querySelector("#issue-count"),
  stateSummary: document.querySelector("#state-summary"),
  listTools: document.querySelector("#list-tools"),
  searchInput: document.querySelector("#search-input"),
  stateFilter: document.querySelector("#state-filter"),
  syncFilter: document.querySelector("#sync-filter"),
  sortFilter: document.querySelector("#sort-filter"),
  clearFiltersResultsButton: document.querySelector("#clear-filters-results"),
  clearFiltersEmptyButton: document.querySelector("#clear-filters-empty"),
  csvExportButton: document.querySelector("#csv-export-button"),
  loadMoreButton: document.querySelector("#load-more-button"),
  lastSync: document.querySelector("#last-sync"),
  pendingCount: document.querySelector("#pending-count"),
  storageStatus: document.querySelector("#storage-status"),
  storagePersistButton: document.querySelector("#storage-persist-button"),
  emptyState: document.querySelector("#empty-state"),
  filterEmptyState: document.querySelector("#filter-empty-state"),
  dialog: document.querySelector("#issue-dialog"),
  mergeHelp: document.querySelector("#merge-help"),
  form: document.querySelector("#issue-form"),
  dialogTitle: document.querySelector("#dialog-title"),
  titleInput: document.querySelector("#title-input"),
  titleCount: document.querySelector("#title-count"),
  descriptionInput: document.querySelector("#description-input"),
  descriptionCount: document.querySelector("#description-count"),
  stateInput: document.querySelector("#state-input"),
  formError: document.querySelector("#form-error"),
  saveButton: document.querySelector("#save-button"),
  serverDialog: document.querySelector("#server-dialog"),
  serverForm: document.querySelector("#server-form"),
  serverUrlInput: document.querySelector("#server-url-input"),
  testServerButton: document.querySelector("#test-server-button"),
  serverTestStatus: document.querySelector("#server-test-status"),
  serverError: document.querySelector("#server-error"),
  saveServerButton: document.querySelector("#save-server-button"),
  lanShareControl: document.querySelector("#lan-share-control"),
  lanShareInput: document.querySelector("#lan-share-input"),
  lanShareStatus: document.querySelector("#lan-share-status"),
};

let db;
let reiniciarCursorAlIniciar = false;
let limiteIncidenciasVisibles = 50;
let versionDibujo = 0;
let solicitudInstalacion = null;
let canalActualizaciones = null;
function conectarCanalActualizaciones() {
  if (canalActualizaciones || typeof BroadcastChannel !== "function") return;
  try {
    canalActualizaciones = new BroadcastChannel("bitacora-actualizaciones");
    canalActualizaciones.addEventListener("message", (evento) => {
      procesarMensajePestanas(evento.data);
    });
  } catch {
    canalActualizaciones = null;
  }
}
conectarCanalActualizaciones();

function notificarPestanas(tipo, detalles = {}) {
  const mensaje = { tipo, ...detalles };
  if (canalActualizaciones) {
    try {
      canalActualizaciones.postMessage(mensaje);
      return;
    } catch {
      canalActualizaciones = null;
    }
  }
  try {
    localStorage.setItem(MENSAJE_PESTANAS_KEY, JSON.stringify({
      ...mensaje,
      marca: `${Date.now()}-${Math.random()}`,
    }));
  } catch {
    // El almacenamiento puede estar desactivado; cada pestaña seguirá funcionando por separado.
  }
}
let syncInProgress = false;
let sincronizacionEnCola = false;
let sincronizacionPausadaPorError = false;
let incidenciaPausadaPorError = null;
let serverChangeInProgress = false;
let editingId = null;
let fusionActiva = null;
let reintentosFallidos = 0;
let temporizadorReintento = null;
let temporizadorCuentaReintento = null;
let temporizadorActualizacionRemota = null;
let reintentoProgramadoHasta = 0;
let reintentoServidorHasta = 0;
let soporteEventosIncrementales = null;

function crearUuid() {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hexadecimal = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return [
    hexadecimal.slice(0, 8), hexadecimal.slice(8, 12), hexadecimal.slice(12, 16),
    hexadecimal.slice(16, 20), hexadecimal.slice(20),
  ].join("-");
}

function limpiarReintento(reiniciar = false) {
  if (temporizadorReintento !== null) window.clearTimeout(temporizadorReintento);
  if (temporizadorCuentaReintento !== null) window.clearInterval(temporizadorCuentaReintento);
  temporizadorReintento = null;
  temporizadorCuentaReintento = null;
  reintentoProgramadoHasta = 0;
  if (reiniciar) reintentosFallidos = 0;
}

function actualizarCuentaReintento() {
  const segundos = Math.max(0, Math.ceil((reintentoProgramadoHasta - Date.now()) / 1_000));
  elementos.syncDetail.textContent = `Próximo intento automático en ${segundos} ${segundos === 1 ? "segundo" : "segundos"}. Tus cambios siguen guardados en este dispositivo.`;
}

function detenerActualizacionRemota() {
  if (temporizadorActualizacionRemota !== null) {
    window.clearTimeout(temporizadorActualizacionRemota);
  }
  temporizadorActualizacionRemota = null;
}

function programarActualizacionRemota() {
  detenerActualizacionRemota();
  if (servidorLocalPendienteDeInicio() || document.visibilityState !== "visible" || !navigator.onLine
    || sincronizacionPausadaPorError) return;
  const intervalo = soporteEventosIncrementales === false
    ? INTERVALO_ACTUALIZACION_LEGACY_MS
    : INTERVALO_ACTUALIZACION_REMOTA_MS;
  const demora = Math.round(intervalo * (0.8 + Math.random() * 0.4));
  temporizadorActualizacionRemota = window.setTimeout(() => {
    temporizadorActualizacionRemota = null;
    if (navigator.onLine && !syncInProgress && !sincronizacionEnCola
      && !serverChangeInProgress && temporizadorReintento === null) {
      sincronizar();
    }
    programarActualizacionRemota();
  }, demora);
}

function programarReintento(esperaMinima = 0) {
  if (servidorLocalPendienteDeInicio() || !navigator.onLine || temporizadorReintento !== null) return;
  const demoraBase = Math.max(
    esperaMinima,
    Math.min(60_000, 1_000 * (2 ** Math.min(reintentosFallidos, 6))),
  );
  // Desincroniza los clientes que recuperan la red a la vez.
  const demora = Math.min(
    MAX_TIMEOUT_MS,
    Math.max(esperaMinima, Math.round(demoraBase * (0.8 + Math.random() * 0.4))),
  );
  reintentosFallidos += 1;
  reintentoProgramadoHasta = Date.now() + demora;
  actualizarCuentaReintento();
  temporizadorCuentaReintento = window.setInterval(actualizarCuentaReintento, 1_000);
  temporizadorReintento = window.setTimeout(() => {
    temporizadorReintento = null;
    if (temporizadorCuentaReintento !== null) window.clearInterval(temporizadorCuentaReintento);
    temporizadorCuentaReintento = null;
    reintentoProgramadoHasta = 0;
    const esperaServidor = reintentoServidorHasta - Date.now();
    if (esperaServidor > 0) {
      programarReintento(esperaServidor);
    } else {
      sincronizar();
    }
  }, demora);
}

function crearErrorHttp(respuesta, mensaje) {
  const error = new Error(mensaje);
  error.status = respuesta.status;
  const retryAfter = respuesta.headers?.get?.("Retry-After");
  if (retryAfter) {
    const segundos = Number(retryAfter);
    const fecha = Number.isFinite(segundos) ? null : Date.parse(retryAfter);
    const demora = Number.isFinite(segundos) ? segundos * 1_000 : fecha - Date.now();
    if (Number.isFinite(demora) && demora > 0) {
      error.retryAfterMs = Math.min(MAX_TIMEOUT_MS, demora);
    }
  }
  return error;
}

function crearErrorServidorCambiante() {
  return crearErrorHttp(
    { status: 503 },
    "El servidor seleccionado cambió durante la sincronización. Se volverá a intentar.",
  );
}

function sincronizarPorAccion() {
  limpiarReintento(true);
  reintentoServidorHasta = 0;
  sincronizacionPausadaPorError = false;
  incidenciaPausadaPorError = null;
  return sincronizar();
}

function sincronizarTrasCambioLocal(incidenciaId = null, sustituyeTodo = false) {
  if (sincronizacionPausadaPorError && !sustituyeTodo
    && (incidenciaPausadaPorError === null || incidenciaId !== incidenciaPausadaPorError)) {
    return;
  }
  sincronizacionPausadaPorError = false;
  incidenciaPausadaPorError = null;
  return sincronizar();
}

function servidorLocalPendienteDeInicio() {
  return Boolean(window.__TAURI__?.core?.invoke) && API_BASE.endsWith(":0");
}

function sincronizarAutomaticamente() {
  if (servidorLocalPendienteDeInicio() || sincronizacionPausadaPorError) return;
  const esperaServidor = reintentoServidorHasta - Date.now();
  if (esperaServidor > 0) {
    programarReintento(esperaServidor);
    return;
  }
  sincronizar();
}

function abrirBaseDeDatos() {
  return new Promise((resolve, reject) => {
    const solicitud = indexedDB.open(DB_NAME, DB_VERSION);
    let bloqueada = false;
    solicitud.onupgradeneeded = () => {
      const base = solicitud.result;
      if (!base.objectStoreNames.contains("incidencias")) {
        base.createObjectStore("incidencias", { keyPath: "id" });
      }
      if (!base.objectStoreNames.contains("pendientes")) {
        base.createObjectStore("pendientes", { keyPath: "orden", autoIncrement: true });
      }
      if (!base.objectStoreNames.contains("meta")) base.createObjectStore("meta");
    };
    solicitud.onblocked = () => {
      bloqueada = true;
      reject(new Error("Otra pestaña de Bitácora está usando una versión anterior del almacenamiento. Ciérrala y recarga esta pestaña para continuar."));
    };
    solicitud.onsuccess = () => {
      if (bloqueada) {
        solicitud.result.close();
        return;
      }
      const base = solicitud.result;
      base.onversionchange = () => {
        base.close();
        if (db === base) {
          db = null;
          limpiarReintento(true);
          actualizarEstado("error", "Otra pestaña está actualizando el almacenamiento local. Recarga Bitácora cuando termine.");
        }
      };
      resolve(base);
    };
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
    const errorDeTransaccion = () => tx.error?.name === "QuotaExceededError"
      ? new Error("El navegador se ha quedado sin espacio para guardar. Exporta una copia de Bitácora y libera espacio antes de volver a intentarlo.")
      : tx.error || new Error("No se pudo guardar en este dispositivo.");
    tx.onabort = () => reject(errorDeTransaccion());
    tx.onerror = () => reject(errorDeTransaccion());
  });
}

async function leerTodo(nombre) {
  const tx = db.transaction(nombre, "readonly");
  const terminado = transaccionTerminada(tx);
  const filas = await solicitud(tx.objectStore(nombre).getAll());
  await terminado;
  return filas;
}

async function leerPendiente(orden) {
  const tx = db.transaction("pendientes", "readonly");
  const terminado = transaccionTerminada(tx);
  const fila = await solicitud(tx.objectStore("pendientes").get(orden));
  await terminado;
  return fila;
}

function mismoCambio(primero, segundo) {
  if (!primero || !segundo) return false;
  return ["operacion", "id", "titulo", "descripcion", "estado", "version_base"]
    .every((campo) => primero[campo] === segundo[campo])
    && (primero.accion || "guardar") === (segundo.accion || "guardar");
}

async function leerEstadoLocal() {
  const tx = db.transaction(["incidencias", "pendientes"], "readonly");
  const terminado = transaccionTerminada(tx);
  const incidencias = solicitud(tx.objectStore("incidencias").getAll());
  const pendientes = solicitud(tx.objectStore("pendientes").getAll());
  const [filasIncidencias, filasPendientes] = await Promise.all([incidencias, pendientes]);
  await terminado;
  return { incidencias: filasIncidencias, pendientes: filasPendientes };
}

async function exportarRespaldo() {
  elementos.exportButton.disabled = true;
  try {
    const { incidencias, pendientes } = await leerEstadoLocal();
    const respaldo = {
      formato: "bitacora-respaldo",
      version: 1,
      generado: new Date().toISOString(),
      incidencias,
      pendientes,
    };
    const archivo = new Blob([JSON.stringify(respaldo, null, 2)], {
      type: "application/json;charset=utf-8",
    });
    const url = URL.createObjectURL(archivo);
    const enlace = document.createElement("a");
    enlace.href = url;
    enlace.download = `bitacora-respaldo-${fechaLocalDeArchivo()}.json`;
    document.body.append(enlace);
    enlace.click();
    enlace.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    elementos.exportStatus.textContent = `Copia descargada: ${incidencias.length} incidencias y ${pendientes.length} operaciones pendientes.`;
    elementos.exportStatus.hidden = false;
  } catch (error) {
    elementos.exportStatus.textContent = error.message || "No se pudo crear la copia de seguridad.";
    elementos.exportStatus.hidden = false;
  } finally {
    elementos.exportButton.disabled = false;
  }
}

function validarIncidenciaRespaldo(incidencia, contexto) {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  if (!incidencia || typeof incidencia !== "object" || Array.isArray(incidencia)
    || !uuid.test(incidencia.id || "")
    || typeof incidencia.titulo !== "string" || !incidencia.titulo.trim()
    || Array.from(incidencia.titulo).length > MAX_TITULO_CARACTERES
    || typeof incidencia.descripcion !== "string"
    || Array.from(incidencia.descripcion).length > MAX_DESCRIPCION_CARACTERES
    || !Object.hasOwn(ESTADOS, incidencia.estado)
    || !Number.isSafeInteger(incidencia.version) || incidencia.version < 0
    || (incidencia.actualizada !== undefined && !Number.isFinite(incidencia.actualizada))
    || (incidencia.eliminando !== undefined && typeof incidencia.eliminando !== "boolean")) {
    throw new Error(`${contexto}: formato de incidencia inválido.`);
  }
  return incidencia;
}

function versionSiguiente(version) {
  if (!Number.isSafeInteger(version) || version < 0 || version >= Number.MAX_SAFE_INTEGER) {
    throw new Error("Esta incidencia alcanzó el límite de versiones que puede manejar el navegador.");
  }
  return version + 1;
}

function validarInstantaneaRemota(remotas) {
  if (!Array.isArray(remotas)) {
    throw new Error("El servidor devolvió una instantánea de incidencias inválida.");
  }
  const ids = new Set();
  for (const incidencia of remotas) {
    validarIncidenciaRespaldo(incidencia, "El servidor");
    if (ids.has(incidencia.id)) {
      throw new Error("El servidor devolvió incidencias duplicadas en la instantánea.");
    }
    ids.add(incidencia.id);
  }
  return remotas;
}

function validarConfirmacionRemota(confirmacion, cambio) {
  if (!confirmacion || typeof confirmacion !== "object" || Array.isArray(confirmacion)
    || confirmacion.id !== cambio.id || !Number.isSafeInteger(cambio.version_base)
    || cambio.version_base < 0 || cambio.version_base >= Number.MAX_SAFE_INTEGER
    || !Number.isSafeInteger(confirmacion.version)
    || confirmacion.version !== cambio.version_base + 1) {
    throw new Error("El servidor devolvió una confirmación de cambio inválida.");
  }
  if (cambio.accion === "eliminar") {
    if (confirmacion.eliminada !== true) {
      throw new Error("El servidor devolvió una confirmación de eliminación inválida.");
    }
  } else {
    if (confirmacion.eliminada !== undefined) {
      throw new Error("El servidor devolvió una confirmación de cambio inválida.");
    }
    validarIncidenciaRespaldo(confirmacion, "El servidor");
  }
}

function validarConflictoRemoto(conflicto, id) {
  if (!conflicto || typeof conflicto !== "object" || Array.isArray(conflicto)
    || typeof conflicto.error !== "string") {
    throw new Error("El servidor devolvió un conflicto inválido.");
  }
  if (conflicto.actual !== undefined && conflicto.actual !== null) {
    validarIncidenciaRespaldo(conflicto.actual, "El servidor");
    if (conflicto.actual.id !== id) {
      throw new Error("El conflicto no coincide con la incidencia indicada.");
    }
  }
  return conflicto;
}

function adaptarRespaldoCliAnterior(datos) {
  if (datos?.formato !== "bitacora-cli-respaldo"
    || !Array.isArray(datos.incidencias) || !Array.isArray(datos.pendientes)) return datos;

  const incidencias = [...datos.incidencias];
  const ids = new Set(incidencias.map((incidencia) => incidencia?.id));
  for (const fila of datos.pendientes) {
    const cambio = fila?.cambio;
    if (cambio?.accion !== "eliminar" || ids.has(cambio.id)) continue;
    incidencias.push({
      id: cambio.id,
      titulo: cambio.titulo,
      descripcion: cambio.descripcion,
      estado: cambio.estado,
      version: Number.isSafeInteger(cambio.version_base) ? cambio.version_base + 1 : 0,
      eliminando: true,
    });
    ids.add(cambio.id);
  }
  return { ...datos, formato: "bitacora-respaldo", incidencias };
}

function validarRespaldo(datos) {
  datos = adaptarRespaldoCliAnterior(datos);
  if (!datos || datos.formato !== "bitacora-respaldo" || datos.version !== 1
    || !Array.isArray(datos.incidencias) || !Array.isArray(datos.pendientes)) {
    throw new Error("El archivo no es un respaldo de Bitácora compatible.");
  }
  const ids = new Set();
  for (const incidencia of datos.incidencias) {
    validarIncidenciaRespaldo(incidencia, "Incidencias");
    if (ids.has(incidencia.id)) throw new Error("El respaldo contiene incidencias duplicadas.");
    ids.add(incidencia.id);
  }

  const pendientes = [];
  const ordenes = new Set();
  const operaciones = new Set();
  const camposCambio = new Set([
    "operacion", "id", "titulo", "descripcion", "estado", "version_base", "accion",
  ]);
  const camposRequeridos = ["operacion", "id", "titulo", "descripcion", "estado", "version_base"];
  for (const fila of datos.pendientes) {
    if (!fila || !Number.isSafeInteger(fila.orden) || fila.orden < 1
      || ordenes.has(fila.orden) || !fila.cambio || typeof fila.cambio !== "object"
      || Array.isArray(fila.cambio)
      || !camposRequeridos.every((campo) => Object.hasOwn(fila.cambio, campo))
      || Object.keys(fila.cambio).some((campo) => !camposCambio.has(campo))) {
      throw new Error("El respaldo contiene una cola de cambios inválida.");
    }
    ordenes.add(fila.orden);
    const cambio = fila.cambio;
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
    if (!uuid.test(cambio.id || "") || !uuid.test(cambio.operacion || "")
      || typeof cambio.titulo !== "string" || !cambio.titulo.trim()
      || Array.from(cambio.titulo).length > MAX_TITULO_CARACTERES
      || typeof cambio.descripcion !== "string"
      || Array.from(cambio.descripcion).length > MAX_DESCRIPCION_CARACTERES
      || !Object.hasOwn(ESTADOS, cambio.estado)
      || !Number.isSafeInteger(cambio.version_base) || cambio.version_base < 0
      || cambio.version_base >= Number.MAX_SAFE_INTEGER
      || (cambio.accion !== undefined && !["guardar", "eliminar"].includes(cambio.accion))
      || !ids.has(cambio.id)) {
      throw new Error("El respaldo contiene una operación inválida o sin incidencia local.");
    }
    if (operaciones.has(cambio.operacion)) throw new Error("El respaldo contiene operaciones duplicadas.");
    operaciones.add(cambio.operacion);
    const conflicto = fila.conflicto ?? null;
    if (conflicto !== null) {
      if (!conflicto || typeof conflicto.error !== "string"
        || (conflicto.actual !== null && conflicto.actual !== undefined
          && (typeof conflicto.actual !== "object" || Array.isArray(conflicto.actual)))) {
        throw new Error("El respaldo contiene un conflicto inválido.");
      }
      if (conflicto.actual) {
        validarIncidenciaRespaldo(conflicto.actual, "Conflictos");
        if (conflicto.actual.id !== cambio.id) {
          throw new Error("El conflicto no corresponde a la incidencia de la operación.");
        }
      }
    }
    pendientes.push({ orden: fila.orden, cambio, conflicto });
  }
  pendientes.sort((a, b) => a.orden - b.orden);
  const eliminaciones = new Set(
    pendientes.filter((fila) => fila.cambio.accion === "eliminar").map((fila) => fila.cambio.id),
  );
  if (datos.incidencias.some((incidencia) => incidencia.eliminando
    && !eliminaciones.has(incidencia.id))) {
    throw new Error("Una incidencia marcada para eliminar no tiene una operación pendiente.");
  }
  const incidencias = datos.incidencias.map((incidencia) => eliminaciones.has(incidencia.id)
    ? { ...incidencia, eliminando: true }
    : incidencia);
  return { incidencias, pendientes };
}

async function importarRespaldo(archivo) {
  if (!archivo) return;
  elementos.importButton.disabled = true;
  try {
    let contenido;
    try {
      contenido = JSON.parse(await archivo.text());
    } catch (error) {
      if (error instanceof SyntaxError || error instanceof RangeError) {
        throw new Error("El archivo no contiene JSON válido o está demasiado anidado.");
      }
      throw error;
    }
    const datos = validarRespaldo(contenido);
    if (syncInProgress) throw new Error("Espera a que termine la sincronización antes de restaurar.");
    const aceptar = window.confirm(
      `Se reemplazarán los datos locales por ${datos.incidencias.length} incidencias y ${datos.pendientes.length} operaciones pendientes. La cola se sincronizará con el servidor seleccionado. ¿Continuar?`,
    );
    if (!aceptar) return;
    const reemplazarEstadoLocal = async () => {
      if (syncInProgress) throw new Error("La sincronización comenzó; inténtalo de nuevo cuando termine.");
      const tx = db.transaction(["incidencias", "pendientes", "meta"], "readwrite");
      const terminado = transaccionTerminada(tx);
      const incidencias = tx.objectStore("incidencias");
      const pendientes = tx.objectStore("pendientes");
      tx.objectStore("meta").clear();
      incidencias.clear();
      pendientes.clear();
      for (const incidencia of datos.incidencias) incidencias.put(incidencia);
      for (const fila of datos.pendientes) {
        pendientes.add({ cambio: fila.cambio, conflicto: fila.conflicto });
      }
      await terminado;
    };
    if (navigator.locks?.request) {
      await navigator.locks.request(SYNC_LOCK_NAME, reemplazarEstadoLocal);
    } else {
      await reemplazarEstadoLocal();
    }
    await mostrarUltimoContacto();
    elementos.exportStatus.textContent = `Copia restaurada: ${datos.incidencias.length} incidencias y ${datos.pendientes.length} operaciones.`;
    elementos.exportStatus.hidden = false;
    await dibujar(true, null, true);
    sincronizarTrasCambioLocal(null, true);
  } catch (error) {
    elementos.exportStatus.textContent = error.message || "No se pudo restaurar la copia.";
    elementos.exportStatus.hidden = false;
  } finally {
    elementos.importButton.disabled = false;
    elementos.importFile.value = "";
  }
}

function crear(tag, clase, texto) {
  const nodo = document.createElement(tag);
  if (clase) nodo.className = clase;
  if (texto !== undefined) nodo.textContent = texto;
  return nodo;
}

function agruparPendientes(pendientes) {
  const grupos = new Map();
  for (const fila of pendientes) {
    const id = fila.cambio.id;
    if (!grupos.has(id)) grupos.set(id, []);
    grupos.get(id).push(fila);
  }
  return grupos;
}

function obtenerConflicto(cambios) {
  return cambios.find((fila) => fila.conflicto)?.conflicto || null;
}

function clasificarSincronizacion(incidencia, cambios) {
  if (cambios.some((fila) => fila.conflicto)) return "conflicto";
  if (incidencia.eliminando || cambios.some((fila) => fila.cambio.accion === "eliminar")) {
    return "eliminando";
  }
  return cambios.length ? "pendiente" : "sincronizada";
}

function contarIncidenciasEnConflicto(pendientes) {
  return new Set(pendientes
    .filter((fila) => fila.conflicto)
    .map((fila) => fila.cambio.id)).size;
}

const ETIQUETAS_SINCRONIZACION = {
  sincronizada: "Sincronizada",
  pendiente: "Pendiente de sincronizar",
  conflicto: "Conflicto",
  eliminando: "Eliminación pendiente",
};

function ordenarIncidencias(incidencias) {
  const ordenadas = [...incidencias];
  const porId = (a, b) => a.id.localeCompare(b.id);
  const porTitulo = (a, b) => a.titulo.localeCompare(b.titulo, "es", { sensitivity: "base" })
    || porId(a, b);
  if (elementos.sortFilter.value === "titulo_asc") return ordenadas.sort(porTitulo);
  if (elementos.sortFilter.value === "titulo_desc") {
    return ordenadas.sort((a, b) => b.titulo.localeCompare(a.titulo, "es", { sensitivity: "base" })
      || porId(a, b));
  }
  if (elementos.sortFilter.value === "estado") {
    return ordenadas.sort((a, b) => ESTADOS[a.estado].localeCompare(ESTADOS[b.estado], "es")
      || porTitulo(a, b));
  }
  return ordenadas.sort((a, b) => (b.actualizada || 0) - (a.actualizada || 0) || porTitulo(a, b));
}

function normalizarTextoBusqueda(texto) {
  return String(texto).toLocaleLowerCase("es").normalize("NFD")
    .replace(/n\u0303/g, "ñ").replace(/[\u0300-\u036f]/g, "");
}

function filtrarIncidencias(incidencias, pendientesPorId) {
  const consulta = normalizarTextoBusqueda(elementos.searchInput.value.trim());
  const estadoSeleccionado = elementos.stateFilter.value;
  const sincronizacionSeleccionada = elementos.syncFilter.value;
  return incidencias.filter((incidencia) => {
    const cambios = pendientesPorId.get(incidencia.id) || [];
    const remota = cambios.find((fila) => fila.conflicto?.actual)?.conflicto.actual;
    const texto = normalizarTextoBusqueda(
      `${incidencia.id}\n${incidencia.titulo}\n${incidencia.descripcion || ""}`
      + `${remota ? `\n${remota.titulo}\n${remota.descripcion || ""}` : ""}`,
    );
    return (!consulta || texto.includes(consulta))
      && (!estadoSeleccionado || incidencia.estado === estadoSeleccionado)
      && (!sincronizacionSeleccionada
        || clasificarSincronizacion(incidencia, cambios)
          === sincronizacionSeleccionada);
  });
}

async function obtenerBaseCompartible() {
  const base = new URL(API_BASE || location.origin);
  const host = base.hostname.replace(/^\[|\]$/g, "");
  if (window.__TAURI__?.core?.invoke && ["127.0.0.1", "localhost", "::1"].includes(host)) {
    if (!esServidorLocalIntegrado(API_BASE)) {
      throw new Error("El servidor seleccionado solo usa una dirección local y no se puede compartir por red.");
    }
    const estado = interpretarEstadoRed(
      await window.__TAURI__.core.invoke("backend_lan_status"),
    );
    if (!estado.activo || !estado.direcciones.length) {
      throw new Error("Activa el acceso desde la red local en Servidor para compartir enlaces.");
    }
    base.hostname = estado.direcciones[0];
  }
  return base;
}

async function compartirEnlaceIncidencia(id) {
  elementos.exportStatus.hidden = true;
  let base;
  try {
    base = await obtenerBaseCompartible();
  } catch (error) {
    elementos.exportStatus.textContent = error.message || "No se pudo preparar el enlace compartido.";
    elementos.exportStatus.hidden = false;
    return;
  }
  const enlace = new URL("/", base);
  enlace.searchParams.set("buscar", id);
  const textoEnlace = enlace.toString();
  if (navigator.share) {
    try {
      await navigator.share({
        title: "Bitácora",
        text: "Incidencia de Bitácora",
        url: textoEnlace,
      });
      elementos.exportStatus.textContent = "Incidencia compartida.";
      elementos.exportStatus.hidden = false;
      return;
    } catch (error) {
      if (error.name === "AbortError") {
        elementos.exportStatus.textContent = "No se compartió el enlace.";
        elementos.exportStatus.hidden = false;
        return;
      }
    }
  }
  try {
    if (!navigator.clipboard?.writeText) throw new Error("El portapapeles no está disponible.");
    await navigator.clipboard.writeText(textoEnlace);
    elementos.exportStatus.textContent = "Enlace a la incidencia copiado.";
    elementos.exportStatus.hidden = false;
  } catch {
    if (window.prompt("Copia el enlace a la incidencia:", textoEnlace) !== null) {
      elementos.exportStatus.textContent = "Enlace a la incidencia listo para compartir.";
      elementos.exportStatus.hidden = false;
    }
  }
}

async function compartirVista() {
  elementos.exportStatus.hidden = true;
  try {
    const enlace = new URL("/", await obtenerBaseCompartible());
    enlace.search = location.search;
    const textoEnlace = enlace.toString();
    if (navigator.share) {
      try {
        await navigator.share({
          title: "Bitácora",
          text: "Vista filtrada de Bitácora",
          url: textoEnlace,
        });
        elementos.exportStatus.textContent = "Vista compartida.";
        elementos.exportStatus.hidden = false;
        return;
      } catch (error) {
        if (error.name === "AbortError") {
          elementos.exportStatus.textContent = "No se compartió el enlace.";
          elementos.exportStatus.hidden = false;
          return;
        }
      }
    }
    try {
      if (!navigator.clipboard?.writeText) throw new Error("El portapapeles no está disponible.");
      await navigator.clipboard.writeText(textoEnlace);
      elementos.exportStatus.textContent = "Enlace a la vista copiado.";
      elementos.exportStatus.hidden = false;
    } catch {
      if (window.prompt("Copia el enlace a esta vista:", textoEnlace) !== null) {
        elementos.exportStatus.textContent = "Enlace a la vista listo para compartir.";
        elementos.exportStatus.hidden = false;
      }
    }
  } catch (error) {
    elementos.exportStatus.textContent = error.message || "No se pudo preparar el enlace a la vista.";
    elementos.exportStatus.hidden = false;
  }
}

async function copiarDiagnosticoArranque() {
  const diagnostico = elementos.syncDiagnosticsText.textContent;
  try {
    if (!navigator.clipboard?.writeText) throw new Error("El portapapeles no está disponible.");
    await navigator.clipboard.writeText(diagnostico);
    elementos.diagnosticsCopyStatus.textContent = "Diagnóstico copiado.";
  } catch {
    if (window.prompt("Copia el diagnóstico técnico:", diagnostico) !== null) {
      elementos.diagnosticsCopyStatus.textContent = "Diagnóstico listo para copiar.";
    }
  }
}

async function reintentarServidorLocal() {
  if (!window.__TAURI__?.core?.invoke) return;
  if (syncInProgress || sincronizacionEnCola || serverChangeInProgress) {
    elementos.syncDetail.textContent = "Espera a que termine la operación actual antes de reintentar.";
    return;
  }
  elementos.retryLocalServerButton.disabled = true;
  elementos.syncButton.disabled = true;
  serverChangeInProgress = true;
  actualizarEstado("syncing", "Intentando iniciar el servidor local…");
  try {
    const iniciarServidor = () => window.__TAURI__.core.invoke("set_backend_url", { url: "" });
    const baseAnterior = API_BASE;
    API_BASE = "http://127.0.0.1:8000";
    try {
      if (db) await reiniciarCursorServidor();
      API_BASE = navigator.locks?.request
        ? await navigator.locks.request(SYNC_LOCK_NAME, iniciarServidor)
        : await iniciarServidor();
    } catch (error) {
      API_BASE = baseAnterior;
      if (db) {
        try {
          await reiniciarCursorServidor();
        } catch {
          // Conserva el error original del reinicio del servidor.
        }
      }
      throw error;
    }
    serverChangeInProgress = false;
    elementos.syncDiagnostics.hidden = true;
    await refrescarCompartirRed();
    await sincronizarPorAccion();
  } catch (error) {
    elementos.syncDiagnosticsText.textContent = error.message || "No se pudo iniciar el servidor local.";
    elementos.syncDiagnostics.hidden = false;
    elementos.retryLocalServerButton.hidden = false;
    actualizarEstado("startup-error", "No se pudo iniciar el servidor local. Consulta los detalles técnicos.");
  } finally {
    serverChangeInProgress = false;
    elementos.retryLocalServerButton.disabled = false;
    if (!syncInProgress) elementos.syncButton.disabled = servidorLocalPendienteDeInicio();
  }
}

function actualizarFiltrosEnUrl(guardarEnHistorial = false) {
  const url = new URL(location.href);
  const filtros = [
    ["buscar", elementos.searchInput.value.trim()],
    ["estado", elementos.stateFilter.value],
    ["sincronizacion", elementos.syncFilter.value],
    ["orden", elementos.sortFilter.value],
  ];
  for (const [parametro, valor] of filtros) {
    if (valor) url.searchParams.set(parametro, valor);
    else url.searchParams.delete(parametro);
  }
  if (url.href === location.href) return;
  if (guardarEnHistorial) history.pushState(null, "", url);
  else history.replaceState(null, "", url);
}

function restaurarFiltrosDesdeUrl(usarPreferenciaOrden = false) {
  const parametros = new URLSearchParams(location.search);
  elementos.searchInput.value = parametros.get("buscar") || "";
  const estado = parametros.get("estado");
  elementos.stateFilter.value = Object.prototype.hasOwnProperty.call(ESTADOS, estado) ? estado : "";
  const sincronizacion = parametros.get("sincronizacion");
  elementos.syncFilter.value = ["sincronizada", "pendiente", "conflicto", "eliminando"]
    .includes(sincronizacion) ? sincronizacion : "";
  const ordenes = ["recientes", "titulo_asc", "titulo_desc", "estado"];
  const orden = parametros.get("orden");
  if (ordenes.includes(orden)) {
    elementos.sortFilter.value = orden;
  } else if (usarPreferenciaOrden) {
    const guardado = leerPreferencia("bitacora-orden");
    elementos.sortFilter.value = ordenes.includes(guardado) ? guardado : "recientes";
  } else {
    elementos.sortFilter.value = "recientes";
  }
}

function fechaLocalDeArchivo(fecha = new Date()) {
  const anio = fecha.getFullYear();
  const mes = String(fecha.getMonth() + 1).padStart(2, "0");
  const dia = String(fecha.getDate()).padStart(2, "0");
  return `${anio}-${mes}-${dia}`;
}

function actualizarContadorCaracteres(entrada, contador, maximo) {
  const cantidad = Array.from(entrada.value.trim()).length;
  contador.textContent = `${cantidad.toLocaleString("es-ES")} / ${maximo.toLocaleString("es-ES")}`;
  contador.classList.toggle("is-over-limit", cantidad > maximo);
}

function actualizarContadoresFormulario() {
  actualizarContadorCaracteres(elementos.titleInput, elementos.titleCount, MAX_TITULO_CARACTERES);
  actualizarContadorCaracteres(
    elementos.descriptionInput, elementos.descriptionCount, MAX_DESCRIPCION_CARACTERES,
  );
}

function normalizarBaseServidor(valor) {
  const direccion = valor || (window.__TAURI__ ? "http://127.0.0.1:8000" : location.origin);
  let destino;
  try {
    destino = new URL(direccion, location.origin);
  } catch {
    return `invalido:${direccion}`;
  }
  const host = destino.hostname.replace(/^\[|\]$/g, "");
  if (["localhost", "127.0.0.1"].includes(host)) {
    return `${destino.protocol}//127.0.0.1:${destino.port || (destino.protocol === "https:" ? "443" : "80")}`;
  }
  return destino.origin;
}

function esServidorLocalIntegrado(valor) {
  const direccion = valor || (window.__TAURI__ ? "http://127.0.0.1:8000" : location.origin);
  let destino;
  try {
    destino = new URL(direccion, location.origin);
  } catch {
    return false;
  }
  const host = destino.hostname.replace(/^\[|\]$/g, "");
  return destino.protocol === "http:" && ["localhost", "127.0.0.1"].includes(host)
    && destino.port === "8000";
}

function campoCsv(valor) {
  const texto = String(valor ?? "");
  const seguro = /^\s*[=+\-@]/.test(texto) ? `'${texto}` : texto;
  return `"${seguro.replaceAll('"', '""')}"`;
}

async function exportarCsv() {
  elementos.csvExportButton.disabled = true;
  try {
    const { incidencias: filasIncidencias, pendientes } = await leerEstadoLocal();
    const pendientesPorId = agruparPendientes(pendientes);
    const visibles = filtrarIncidencias(ordenarIncidencias(filasIncidencias), pendientesPorId);
    const filas = visibles.map((incidencia) => {
      const cambios = pendientesPorId.get(incidencia.id) || [];
      const conflicto = cambios.find((fila) => fila.conflicto)?.conflicto;
      const remota = conflicto?.actual;
      const registroRemoto = !conflicto ? ""
        : conflicto.actual === undefined ? "Desconocido"
          : remota ? "Disponible" : "Eliminado";
      return [
        incidencia.id,
        incidencia.titulo,
        incidencia.descripcion,
        ESTADOS[incidencia.estado] || incidencia.estado,
        incidencia.version,
        ETIQUETAS_SINCRONIZACION[clasificarSincronizacion(incidencia, cambios)],
        registroRemoto,
        remota?.titulo || "",
        remota?.descripcion || "",
        remota ? ESTADOS[remota.estado] || remota.estado : "",
        remota?.version ?? "",
      ];
    });
    const contenido = [
      [
        "ID", "Título", "Descripción", "Estado", "Versión", "Sincronización",
        "Registro en servidor", "Título del servidor", "Descripción del servidor",
        "Estado del servidor", "Versión del servidor",
      ],
      ...filas,
    ].map((fila) => fila.map(campoCsv).join(",")).join("\r\n");
    const archivo = new Blob(["\uFEFF", contenido], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(archivo);
    const enlace = document.createElement("a");
    enlace.href = url;
    enlace.download = `bitacora-incidencias-${fechaLocalDeArchivo()}.csv`;
    document.body.append(enlace);
    enlace.click();
    enlace.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    const conflictosExportados = visibles.filter((incidencia) =>
      (pendientesPorId.get(incidencia.id) || []).some((fila) => fila.conflicto),
    ).length;
    const detalleIncidencias = `${visibles.length} ${visibles.length === 1 ? "incidencia" : "incidencias"}`;
    const detalleConflictos = conflictosExportados
      ? ` Incluye ${conflictosExportados} ${conflictosExportados === 1 ? "conflicto" : "conflictos"}.`
      : "";
    elementos.exportStatus.textContent = `CSV descargado: ${detalleIncidencias}.${detalleConflictos}`;
    elementos.exportStatus.hidden = false;
  } catch (error) {
    elementos.exportStatus.textContent = error.message || "No se pudo exportar el CSV.";
    elementos.exportStatus.hidden = false;
  } finally {
    elementos.csvExportButton.disabled = false;
  }
}

async function dibujar(notificarOtrasPestanas = false, incidenciaId = null, sustituyeTodo = false) {
  const versionActual = ++versionDibujo;
  if (notificarOtrasPestanas) {
    notificarPestanas("actualizar", { incidenciaId, sustituyeTodo });
  }
  const [filasIncidencias, pendientes] = await Promise.all([
    leerTodo("incidencias"),
    leerTodo("pendientes"),
  ]);
  if (versionActual !== versionDibujo) return;
  const pendientesPorId = agruparPendientes(pendientes);
  const incidencias = ordenarIncidencias(filasIncidencias);
  const consulta = elementos.searchInput.value.trim();
  const estadoSeleccionado = elementos.stateFilter.value;
  const syncSeleccionada = elementos.syncFilter.value;
  const visibles = filtrarIncidencias(incidencias, pendientesPorId);
  elementos.issueList.replaceChildren();
  elementos.stateSummary.hidden = incidencias.length === 0;
  const conteosEstado = incidencias.reduce((conteos, incidencia) => {
    conteos[incidencia.estado] = (conteos[incidencia.estado] || 0) + 1;
    return conteos;
  }, {});
  for (const boton of elementos.stateSummary.querySelectorAll("button[data-state]")) {
    const estado = boton.dataset.state;
    const seleccionado = estado === estadoSeleccionado;
    boton.querySelector("strong").textContent = estado
      ? conteosEstado[estado] || 0
      : incidencias.length;
    boton.classList.toggle("is-active", seleccionado);
    boton.setAttribute("aria-pressed", String(seleccionado));
  }
  elementos.listTools.hidden = incidencias.length === 0;
  elementos.emptyState.hidden = incidencias.length !== 0;
  elementos.filterEmptyState.hidden = incidencias.length === 0 || visibles.length !== 0;
  const mostradas = Math.min(visibles.length, limiteIncidenciasVisibles);
  const hayFiltros = Boolean(consulta || estadoSeleccionado || syncSeleccionada);
  elementos.clearFiltersResultsButton.hidden = !hayFiltros;
  elementos.clearFiltersEmptyButton.hidden = !hayFiltros;
  elementos.issueCount.textContent = mostradas < visibles.length
    ? `Mostrando ${mostradas} de ${visibles.length} ${hayFiltros ? "resultados" : "incidencias"}`
    : hayFiltros
      ? `${visibles.length} de ${incidencias.length} ${incidencias.length === 1 ? "incidencia" : "incidencias"}`
      : `${incidencias.length} ${incidencias.length === 1 ? "incidencia" : "incidencias"}`;
  elementos.csvExportButton.disabled = visibles.length === 0;
  elementos.loadMoreButton.hidden = visibles.length <= mostradas;
  if (!elementos.loadMoreButton.hidden) {
    elementos.loadMoreButton.textContent = `Mostrar ${Math.min(50, visibles.length - mostradas)} más`;
  }

  const conflictos = contarIncidenciasEnConflicto(pendientes);
  const cambiosSinConflicto = pendientes.filter((fila) => !fila.conflicto).length;
  const resumenPendientes = [];
  if (conflictos) {
    resumenPendientes.push(`${conflictos} ${conflictos === 1 ? "conflicto" : "conflictos"}`);
  }
  if (cambiosSinConflicto) {
    resumenPendientes.push(`${cambiosSinConflicto} ${cambiosSinConflicto === 1 ? "cambio pendiente" : "cambios pendientes"}`);
  }
  elementos.pendingCount.textContent = resumenPendientes.join(" · ") || "Todo al día";

  for (const incidencia of visibles.slice(0, limiteIncidenciasVisibles)) {
    elementos.issueList.append(crearTarjeta(incidencia, pendientesPorId.get(incidencia.id) || []));
  }
  if (!syncInProgress && !sincronizacionEnCola && !serverChangeInProgress
    && !sincronizacionPausadaPorError && navigator.onLine
    && ["Requiere atención", "Servidor conectado"].includes(elementos.connectionLabel.textContent)) {
    actualizarEstadoConPendientes(pendientes);
  }
}

function crearTarjeta(incidencia, cambios) {
  const tarjeta = crear("article", "issue-card");
  const filaSuperior = crear("div", "issue-top");
  const estado = crear("span", `state ${incidencia.estado}`, ESTADOS[incidencia.estado] || incidencia.estado);
  const conflicto = obtenerConflicto(cambios);
  const eliminando = incidencia.eliminando || cambios.some((fila) => fila.cambio.accion === "eliminar");
  tarjeta.classList.toggle("deleting", Boolean(eliminando));
  const acciones = crear("div", "issue-actions");
  if (!eliminando && !conflicto) {
    const editar = crear("button", "text-button", "Editar");
    editar.type = "button";
    editar.addEventListener("click", () => abrirFormulario(incidencia));
    const eliminar = crear("button", "text-button destructive", "Eliminar");
    eliminar.type = "button";
    eliminar.addEventListener("click", () => eliminarIncidencia(incidencia));
    acciones.append(editar, eliminar);
  }
  if (!eliminando) {
    const duplicar = crear("button", "text-button", "Duplicar");
    duplicar.type = "button";
    duplicar.addEventListener("click", () => abrirFormulario(incidencia, true));
    acciones.append(duplicar);
  }
  const compartir = crear("button", "text-button", "Compartir enlace");
  compartir.type = "button";
  compartir.addEventListener("click", () => compartirEnlaceIncidencia(incidencia.id));
  acciones.append(compartir);
  filaSuperior.append(estado, acciones);

  const titulo = crear("h3", "", incidencia.titulo);
  const descripcion = crear("p", "issue-description", incidencia.descripcion || "Sin descripción.");
  const pie = crear("div", "issue-bottom");
  const marca = crear("span", `sync-state ${conflicto ? "conflict" : cambios.length ? "pending" : ""}`,
    conflicto ? "● Conflicto" : eliminando ? "◷ Eliminación pendiente" : cambios.length ? "◷ Pendiente de sincronizar" : "✓ Sincronizada");
  pie.append(marca, crear("span", "sync-state", `v${incidencia.version || 0}`));
  tarjeta.append(filaSuperior, titulo, descripcion, pie);

  if (conflicto) tarjeta.append(crearPanelConflicto(incidencia, conflicto));
  return tarjeta;
}

function crearPanelConflicto(incidencia, conflicto) {
  const panel = crear("div", "conflict-box");
  const esEliminacion = incidencia.eliminando;
  const consulta = normalizarTextoBusqueda(elementos.searchInput.value.trim());
  if (consulta && conflicto.actual) {
    const textoLocal = normalizarTextoBusqueda(
      `${incidencia.id} ${incidencia.titulo} ${incidencia.descripcion || ""}`,
    );
    const textoServidor = normalizarTextoBusqueda(
      `${conflicto.actual.titulo} ${conflicto.actual.descripcion || ""}`,
    );
    if (!textoLocal.includes(consulta) && textoServidor.includes(consulta)) {
      panel.append(crear(
        "p", "conflict-search-match", "La búsqueda coincide con la versión del servidor mostrada abajo.",
      ));
    }
  }
  panel.append(crear("strong", "", esEliminacion
    ? "La incidencia cambió en otro dispositivo mientras se eliminaba"
    : "Esta incidencia también cambió en otro dispositivo"));
  const actual = conflicto.actual;
  if (actual) {
    panel.append(crear("p", "", "Compara la versión actual del servidor con la que aparece en esta tarjeta."));
    const remota = crear("div", "conflict-remote");
    const cabecera = crear("div", "conflict-remote-top");
    cabecera.append(
      crear("strong", "conflict-remote-label", `Servidor · v${actual.version}`),
      crear("span", `state ${actual.estado}`, ESTADOS[actual.estado] || actual.estado),
    );
    remota.append(cabecera);
    remota.append(crear("h4", "", actual.titulo));
    remota.append(crear("p", "", actual.descripcion || "Sin descripción."));
    panel.append(remota);
  } else {
    panel.append(crear("p", "", esEliminacion
      ? "El servidor ya no tiene esta incidencia. Puedes aceptar la eliminación."
      : "El servidor ya no tiene esta incidencia. Puedes volver a publicar tu versión."));
  }
  const acciones = crear("div", "conflict-actions");
  const usarServidor = crear("button", "text-button", esEliminacion && !actual
    ? "Aceptar eliminación" : "Usar versión del servidor");
  usarServidor.type = "button";
  usarServidor.addEventListener("click", () => resolverConflicto(incidencia.id, "servidor")
    .catch((error) => actualizarEstado("error", error.message || "No se pudo resolver el conflicto.")));
  acciones.append(usarServidor);
  if (actual || !esEliminacion) {
    const conservarLocal = crear("button", "text-button keep", esEliminacion
      ? "Mantener eliminación" : "Conservar mi versión");
    conservarLocal.type = "button";
    conservarLocal.addEventListener("click", () => resolverConflicto(incidencia.id, "local")
      .catch((error) => actualizarEstado("error", error.message || "No se pudo resolver el conflicto.")));
    acciones.append(conservarLocal);
  }
  if (!esEliminacion) {
    const combinar = crear("button", "text-button keep", "Combinar versiones");
    combinar.type = "button";
    combinar.addEventListener("click", () => abrirFusion(incidencia, conflicto));
    acciones.append(combinar);
  }
  panel.append(acciones);
  return panel;
}

async function eliminarIncidencia(incidencia) {
  if (!window.confirm(`¿Eliminar «${incidencia.titulo}»? La eliminación se sincronizará cuando haya conexión.`)) return;
  try {
    const tx = db.transaction(["incidencias", "pendientes"], "readwrite");
    const terminado = transaccionTerminada(tx);
    const incidencias = tx.objectStore("incidencias");
    const pendientes = tx.objectStore("pendientes");
    const [actual, cola] = await Promise.all([
      solicitud(incidencias.get(incidencia.id)), solicitud(pendientes.getAll()),
    ]);
    if (!actual) throw new Error("No encontramos esta incidencia en el dispositivo.");
    if (cola.some((fila) => fila.cambio.id === incidencia.id && fila.conflicto)) {
      throw new Error("Resuelve el conflicto antes de eliminar esta incidencia.");
    }
    const cambio = {
      operacion: crearUuid(), id: actual.id, titulo: actual.titulo,
      descripcion: actual.descripcion, estado: actual.estado,
      version_base: actual.version || 0, accion: "eliminar",
    };
    incidencias.put({ ...actual, eliminando: true, version: versionSiguiente(cambio.version_base), actualizada: Date.now() });
    pendientes.add({ cambio, conflicto: null });
    await terminado;
    await dibujar(true, incidencia.id);
    sincronizarTrasCambioLocal(incidencia.id);
  } catch (error) {
    actualizarEstado("offline", error.message || "No se pudo preparar la eliminación.");
  }
}

async function abrirFormulario(incidencia = null, duplicar = false) {
  fusionActiva = null;
  elementos.mergeHelp.hidden = true;
  editingId = duplicar ? null : incidencia?.id || null;
  elementos.dialogTitle.textContent = duplicar
    ? "Duplicar incidencia"
    : incidencia ? "Editar incidencia" : "Nueva incidencia";
  elementos.saveButton.textContent = duplicar
    ? "Crear duplicado"
    : incidencia ? "Guardar cambios" : "Guardar incidencia";
  elementos.titleInput.value = incidencia?.titulo || "";
  elementos.descriptionInput.value = incidencia?.descripcion || "";
  actualizarContadoresFormulario();
  elementos.stateInput.value = incidencia?.estado || "abierta";
  elementos.formError.hidden = true;
  elementos.dialog.showModal();
  elementos.titleInput.focus();
}

async function abrirFusion(incidencia, conflicto) {
  await abrirFormulario(incidencia);
  fusionActiva = conflicto;
  elementos.dialogTitle.textContent = "Combinar versiones";
  elementos.saveButton.textContent = "Guardar combinación";
  const actual = conflicto.actual;
  elementos.mergeHelp.replaceChildren();
  const ayuda = crear("p", "", actual
    ? `El formulario empieza con tus campos locales. Puedes sustituir campos concretos por la versión del servidor (v${actual.version}).`
    : "El servidor ya no conserva esta incidencia. Al guardar, se volverá a publicar con los campos que elijas.");
  elementos.mergeHelp.append(ayuda);
  if (actual) {
    const acciones = crear("div", "merge-field-actions");
    const opciones = [
      ["Usar título del servidor", () => { elementos.titleInput.value = actual.titulo; }],
      ["Usar descripción del servidor", () => { elementos.descriptionInput.value = actual.descripcion || ""; }],
      ["Usar estado del servidor", () => { elementos.stateInput.value = actual.estado; }],
    ];
    for (const [etiqueta, aplicar] of opciones) {
      const boton = crear("button", "text-button", etiqueta);
      boton.type = "button";
      boton.addEventListener("click", () => {
        aplicar();
        actualizarContadoresFormulario();
      });
      acciones.append(boton);
    }
    elementos.mergeHelp.append(acciones);
  }
  elementos.mergeHelp.hidden = false;
  elementos.titleInput.focus();
}

function abrirConfiguracionServidor() {
  elementos.serverUrlInput.value = API_BASE.endsWith(":0") ? "" : API_BASE;
  elementos.serverError.hidden = true;
  elementos.serverTestStatus.hidden = true;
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
  const servidorLocal = esServidorLocalIntegrado(API_BASE);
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

function normalizarUrlServidor(entrada) {
  if (!entrada) return "";
  let destino;
  try {
    destino = new URL(entrada);
  } catch {
    throw new Error("Introduce una dirección HTTP o HTTPS válida.");
  }
  if (!['http:', 'https:'].includes(destino.protocol)
    || destino.username || destino.password || destino.search || destino.hash
    || (destino.pathname !== "/" && destino.pathname !== "")) {
    throw new Error("Introduce una dirección HTTP o HTTPS sin ruta adicional.");
  }
  const host = destino.hostname.replace(/^\[|\]$/g, "");
  const nombreHost = host.endsWith(".") ? host.slice(0, -1) : host;
  const etiquetasHost = nombreHost.split(".");
  const nombreHostValido = nombreHost.length <= 253 && etiquetasHost.every((etiqueta) =>
    etiqueta.length >= 1 && etiqueta.length <= 63
    && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(etiqueta));
  if (!host.includes(":") && !nombreHostValido) {
    throw new Error("Introduce un nombre de host válido, sin espacios ni caracteres especiales.");
  }
  if (destino.port === "0") {
    throw new Error("El puerto debe estar entre 1 y 65535.");
  }
  return destino.origin;
}

async function probarConexionServidor() {
  elementos.serverTestStatus.hidden = false;
  elementos.serverTestStatus.textContent = "Comprobando conexión…";
  elementos.testServerButton.disabled = true;
  try {
    let url;
    try {
      url = normalizarUrlServidor(elementos.serverUrlInput.value.trim());
    } catch (error) {
      elementos.serverTestStatus.textContent = error.message || "La dirección del servidor no es válida.";
      return;
    }
    const tauri = Boolean(window.__TAURI__?.core?.invoke);
    if (!tauri && url && url !== location.origin) {
      elementos.serverTestStatus.textContent = "En el navegador, abre Bitácora desde la dirección del servidor que quieras comprobar.";
      return;
    }
    const base = url || (tauri ? "http://127.0.0.1:8000" : location.origin);
    const { respuesta, cuerpo } = await pedirJson(`${base}/salud`);
    if (respuesta.status === 404) {
      const { respuesta: respuestaLegacy, cuerpo: incidencias } = await pedirJson(`${base}/incidencias`);
      if (!respuestaLegacy.ok) {
        elementos.serverTestStatus.textContent = "El servidor responde, pero no ofrece los endpoints compatibles de Bitácora.";
        return;
      }
      try {
        validarInstantaneaRemota(incidencias);
      } catch {
        elementos.serverTestStatus.textContent = "El servidor responde, pero la lista no tiene el formato esperado por Bitácora.";
        return;
      }
      elementos.serverTestStatus.textContent = `Conexión correcta con Bitácora (API anterior, ${incidencias.length} incidencias). La lista se consultará cada dos minutos.`;
      return;
    }
    if (!respuesta.ok || cuerpo?.aplicacion !== "bitacora" || cuerpo?.estado !== "ok"
      || !Number.isSafeInteger(cuerpo?.version)) {
      elementos.serverTestStatus.textContent = `La dirección respondió, pero no se identificó un servidor de Bitácora (HTTP ${respuesta.status}).`;
      return;
    }
    if (cuerpo.version !== VERSION_API) {
      elementos.serverTestStatus.textContent = `El servidor usa la API v${cuerpo.version}, incompatible con esta versión de Bitácora (v${VERSION_API}).`;
      return;
    }
    elementos.serverTestStatus.textContent = `Conexión correcta con Bitácora (API v${cuerpo.version}).`;
  } catch {
    elementos.serverTestStatus.textContent = "No se pudo contactar con Bitácora. Puedes guardar la dirección igualmente y sincronizar cuando esté disponible.";
  } finally {
    elementos.testServerButton.disabled = false;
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
  try {
    url = normalizarUrlServidor(entrada);
  } catch (error) {
    elementos.serverError.textContent = error.message || "La dirección del servidor no es válida.";
    elementos.serverError.hidden = false;
    return;
  }
  if (!window.__TAURI__?.core?.invoke && url && url !== location.origin) {
    elementos.serverError.textContent = "En el navegador, abre Bitácora desde la dirección del servidor que quieras usar.";
    elementos.serverError.hidden = false;
    return;
  }

  elementos.saveServerButton.disabled = true;
  try {
    const guardarServidor = async () => {
      if (syncInProgress || serverChangeInProgress) {
        throw new Error("Espera a que termine la sincronización o el cambio de servidor.");
      }
      serverChangeInProgress = true;
      try {
        const baseActual = window.__TAURI__?.core?.invoke
          ? await window.__TAURI__.core.invoke("backend_url")
          : (leerPreferencia("bitacora-servidor") || "").replace(/\/$/, "");
        API_BASE = baseActual;
        const servidorCambia = normalizarBaseServidor(baseActual) !== normalizarBaseServidor(url);
        if (servidorCambia && db) {
          const pendientes = await leerTodo("pendientes");
          if (pendientes.length && !window.confirm(
            `Hay ${pendientes.length} operaciones pendientes. Si cambias de servidor, se intentarán enviar allí y podrían quedar en conflicto. ¿Continuar?`,
          )) return { cancelado: true };
        }

        let preferenciaGuardada = true;
        if (servidorCambia) {
          const esEscritorio = Boolean(window.__TAURI__?.core?.invoke);
          API_BASE = esEscritorio
            ? (url || "http://127.0.0.1:8000")
            : (url && url !== location.origin ? url : "");
          try {
            if (db) await reiniciarCursorServidor();
            else reiniciarCursorAlIniciar = true;
            if (esEscritorio) {
              API_BASE = await window.__TAURI__.core.invoke("set_backend_url", { url });
            } else {
              const mismaPagina = !url || url === location.origin;
              preferenciaGuardada = mismaPagina
                ? borrarPreferencia("bitacora-servidor")
                : guardarPreferencia("bitacora-servidor", url);
              API_BASE = mismaPagina ? "" : url;
            }
          } catch (error) {
            API_BASE = baseActual;
            if (db) {
              try {
                await reiniciarCursorServidor();
              } catch {
                // Conserva el error original del cambio de servidor.
              }
            } else {
              reiniciarCursorAlIniciar = false;
            }
            throw error;
          }
          notificarPestanas("servidor-cambio");
        } else if (window.__TAURI__?.core?.invoke) {
          API_BASE = await window.__TAURI__.core.invoke("set_backend_url", { url });
        } else {
          const mismaPagina = !url || url === location.origin;
          preferenciaGuardada = mismaPagina
            ? borrarPreferencia("bitacora-servidor")
            : guardarPreferencia("bitacora-servidor", url);
          API_BASE = mismaPagina ? "" : url;
        }
        return { cancelado: false, preferenciaGuardada };
      } finally {
        serverChangeInProgress = false;
      }
    };
    const resultado = navigator.locks?.request
      ? await navigator.locks.request(SYNC_LOCK_NAME, guardarServidor)
      : await guardarServidor();
    if (resultado.cancelado) return;
    elementos.serverDialog.close();
    await refrescarCompartirRed();
    await sincronizarPorAccion();
    if (!resultado.preferenciaGuardada) {
      elementos.exportStatus.textContent = "El servidor queda seleccionado en esta sesión; el navegador no permitió guardar la preferencia.";
      elementos.exportStatus.hidden = false;
    }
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
  const descripcion = elementos.descriptionInput.value.trim();
  if (!titulo) {
    elementos.formError.textContent = "Escribe un título para la incidencia.";
    elementos.formError.hidden = false;
    elementos.titleInput.focus();
    return;
  }
  if (Array.from(titulo).length > MAX_TITULO_CARACTERES) {
    elementos.formError.textContent = `El título no puede superar ${MAX_TITULO_CARACTERES} caracteres.`;
    elementos.formError.hidden = false;
    elementos.titleInput.focus();
    return;
  }
  if (Array.from(descripcion).length > MAX_DESCRIPCION_CARACTERES) {
    elementos.formError.textContent = `La descripción no puede superar ${MAX_DESCRIPCION_CARACTERES.toLocaleString("es-ES")} caracteres.`;
    elementos.formError.hidden = false;
    elementos.descriptionInput.focus();
    return;
  }

  elementos.saveButton.disabled = true;
  try {
    if (fusionActiva) {
      await guardarFusion(titulo);
      return;
    }
    const tx = db.transaction(["incidencias", "pendientes"], "readwrite");
    const terminado = transaccionTerminada(tx);
    const incidencias = tx.objectStore("incidencias");
    const pendientes = tx.objectStore("pendientes");
    const id = editingId || crearUuid();
    const actual = editingId ? await solicitud(incidencias.get(id)) : null;
    if (editingId && !actual) throw new Error("No encontramos esta incidencia en el dispositivo.");

    const versionBase = actual?.version || 0;
    const cambio = {
      operacion: crearUuid(),
      id,
      titulo,
      descripcion,
      estado: elementos.stateInput.value,
      version_base: versionBase,
    };
    const nueva = {
      id,
      titulo: cambio.titulo,
      descripcion: cambio.descripcion,
      estado: cambio.estado,
      version: versionSiguiente(versionBase),
      actualizada: Date.now(),
    };
    incidencias.put(nueva);
    pendientes.add({ cambio, conflicto: null });
    await terminado;
    elementos.dialog.close();
    await dibujar(true, id);
    sincronizarTrasCambioLocal(id);
  } catch (error) {
    elementos.formError.textContent = error.message || "No se pudo guardar la incidencia.";
    elementos.formError.hidden = false;
  } finally {
    elementos.saveButton.disabled = false;
  }
}

async function guardarFusion(titulo) {
  const tx = db.transaction(["incidencias", "pendientes"], "readwrite");
  const terminado = transaccionTerminada(tx);
  const incidencias = tx.objectStore("incidencias");
  const pendientes = tx.objectStore("pendientes");
  const [local, cola] = await Promise.all([
    solicitud(incidencias.get(editingId)), solicitud(pendientes.getAll()),
  ]);
  if (!local) {
    await terminado;
    throw new Error("No encontramos la versión local que quieres combinar.");
  }
  const relacionadas = cola.filter((fila) => fila.cambio.id === editingId);
  const conflicto = relacionadas.find((fila) => fila.conflicto)?.conflicto;
  if (!fusionActiva || !conflicto) {
    await terminado;
    throw new Error("El conflicto cambió en otra pestaña. Actualiza la lista antes de combinar.");
  }
  const versionOriginal = fusionActiva.actual === undefined
    ? "desconocida" : fusionActiva.actual?.version ?? null;
  const versionVigente = conflicto.actual === undefined
    ? "desconocida" : conflicto.actual?.version ?? null;
  if (versionOriginal !== versionVigente) {
    await terminado;
    throw new Error("La versión del servidor cambió durante la combinación. Cierra y vuelve a abrirla.");
  }

  const cambio = {
    operacion: crearUuid(),
    id: editingId,
    titulo,
    descripcion: elementos.descriptionInput.value.trim(),
    estado: elementos.stateInput.value,
    version_base: conflicto.actual?.version || 0,
  };
  const nuevaVersion = versionSiguiente(cambio.version_base);
  for (const fila of relacionadas) pendientes.delete(fila.orden);
  incidencias.put({
    ...local,
    titulo: cambio.titulo,
    descripcion: cambio.descripcion,
    estado: cambio.estado,
    version: nuevaVersion,
    actualizada: Date.now(),
    eliminando: false,
  });
  pendientes.add({ cambio, conflicto: null });
  await terminado;
  fusionActiva = null;
  elementos.mergeHelp.hidden = true;
  elementos.dialog.close();
  await dibujar(true, editingId);
  sincronizarTrasCambioLocal(editingId);
}

async function resolverConflicto(id, opcion) {
  const tx = db.transaction(["incidencias", "pendientes"], "readwrite");
  const terminado = transaccionTerminada(tx);
  const incidencias = tx.objectStore("incidencias");
  const pendientes = tx.objectStore("pendientes");
  const [local, cola] = await Promise.all([solicitud(incidencias.get(id)), solicitud(pendientes.getAll())]);
  const relacionadas = cola.filter((fila) => fila.cambio.id === id).sort((a, b) => a.orden - b.orden);
  const conflicto = relacionadas.find((fila) => fila.conflicto)?.conflicto;
  if (!conflicto) {
    await terminado;
    throw new Error("El conflicto ya no está pendiente. Actualiza la lista para ver el estado actual.");
  }

  if (opcion === "servidor") {
    for (const fila of relacionadas) pendientes.delete(fila.orden);
    if (conflicto.actual) incidencias.put({ ...conflicto.actual, actualizada: Date.now() });
    else incidencias.delete(id);
  } else {
    const remoto = conflicto.actual;
    const version = remoto?.version || 0;
    const esEliminacion = local?.eliminando || relacionadas.some((fila) => fila.cambio.accion === "eliminar");
    if (esEliminacion && !remoto) {
      for (const fila of relacionadas) pendientes.delete(fila.orden);
      incidencias.delete(id);
      await terminado;
      await dibujar(true, id);
      sincronizarTrasCambioLocal(id);
      return;
    }
    if (!local) {
      await terminado;
      throw new Error("No existe una versión local que se pueda conservar.");
    }
    const cambio = {
      operacion: crearUuid(), id, titulo: local.titulo,
      descripcion: local.descripcion, estado: local.estado, version_base: version,
    };
    if (esEliminacion) cambio.accion = "eliminar";
    const nuevaVersion = versionSiguiente(version);
    for (const fila of relacionadas) pendientes.delete(fila.orden);
    incidencias.put({ ...local, eliminando: esEliminacion, version: nuevaVersion, actualizada: Date.now() });
    pendientes.add({ cambio, conflicto: null });
  }

  await terminado;
  await dibujar(true, id);
  sincronizarTrasCambioLocal(id);
}

async function pedirJson(url, opciones = {}) {
  const controlador = new AbortController();
  const temporizador = window.setTimeout(() => controlador.abort(), TIMEOUT_PETICION_MS);
  try {
    const respuesta = await fetch(url, {
      cache: "no-store",
      ...opciones,
      signal: controlador.signal,
    });
    let cuerpo;
    try {
      cuerpo = await respuesta.json();
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      throw crearErrorHttp(
        respuesta,
        `El servidor devolvió una respuesta JSON inválida (HTTP ${respuesta.status}).`,
      );
    }
    return { respuesta, cuerpo };
  } finally {
    window.clearTimeout(temporizador);
  }
}

async function guardarConfirmacion(confirmada, filaEnviada, origen = origenServidorActual()) {
  const tx = db.transaction(["incidencias", "pendientes", "meta"], "readwrite");
  const terminado = transaccionTerminada(tx);
  const incidencias = tx.objectStore("incidencias");
  const pendientes = tx.objectStore("pendientes");
  const meta = tx.objectStore("meta");
  const origenActual = await solicitud(meta.get(CURSOR_ORIGIN_KEY));
  if (origenActual && origenActual !== origen) {
    await terminado;
    throw crearErrorServidorCambiante();
  }
  const pendienteActual = await solicitud(pendientes.get(filaEnviada.orden));
  if (!pendienteActual || !mismoCambio(pendienteActual.cambio, filaEnviada.cambio)) {
    await terminado;
    return false;
  }
  const actual = await solicitud(incidencias.get(confirmada.id));
  pendientes.delete(filaEnviada.orden);
  if (confirmada.eliminada) {
    incidencias.delete(confirmada.id);
    await terminado;
    notificarPestanas("actualizar", { incidenciaId: confirmada.id });
    return true;
  }
  const colaRestante = (await solicitud(pendientes.getAll()))
    .filter((fila) => fila.cambio.id === confirmada.id
      && fila.cambio.operacion !== filaEnviada.cambio.operacion);
  if (colaRestante.length && actual) {
    incidencias.put({ ...actual, version: confirmada.version + colaRestante.length });
  } else {
    incidencias.put({ ...confirmada, actualizada: actual?.actualizada || Date.now() });
  }
  await terminado;
  notificarPestanas("actualizar", { incidenciaId: confirmada.id });
  return true;
}

async function guardarInstantanea(remotas, cursor = null, origen = origenServidorActual()) {
  validarInstantaneaRemota(remotas);
  const tx = db.transaction(["incidencias", "pendientes", "meta"], "readwrite");
  const terminado = transaccionTerminada(tx);
  const incidencias = tx.objectStore("incidencias");
  const pendientes = tx.objectStore("pendientes");
  const meta = tx.objectStore("meta");
  const [cola, locales, cursorActual, origenActual] = await Promise.all([
    solicitud(pendientes.getAll()), solicitud(incidencias.getAll()),
    solicitud(meta.get(CURSOR_KEY)), solicitud(meta.get(CURSOR_ORIGIN_KEY)),
  ]);
  if (origenActual && origenActual !== origen) {
    await terminado;
    throw crearErrorServidorCambiante();
  }
  if (Number.isSafeInteger(cursor) && Number.isSafeInteger(cursorActual) && cursorActual > cursor) {
    await terminado;
    return cursorActual;
  }
  const idsConCambios = new Set(cola.map((fila) => fila.cambio.id));
  const remotasPorId = new Map(remotas.map((fila) => [fila.id, fila]));
  const idsRemotos = new Set(remotasPorId.keys());
  for (const fila of cola) {
    if (!fila.conflicto) continue;
    pendientes.put({
      ...fila,
      conflicto: { ...fila.conflicto, actual: remotasPorId.get(fila.cambio.id) || null },
    });
  }
  for (const local of locales) {
    if (!idsRemotos.has(local.id) && !idsConCambios.has(local.id)) incidencias.delete(local.id);
  }
  for (const remota of remotas) {
    if (!idsConCambios.has(remota.id)) incidencias.put({ ...remota, actualizada: Date.now() });
  }
  if (Number.isSafeInteger(cursor)) {
    meta.put(cursor, CURSOR_KEY);
    meta.put(origen, CURSOR_ORIGIN_KEY);
  }
  await terminado;
  return Number.isSafeInteger(cursor) ? cursor : null;
}

async function leerCursor() {
  const tx = db.transaction("meta", "readwrite");
  const terminado = transaccionTerminada(tx);
  const meta = tx.objectStore("meta");
  const [cursor, origen] = await Promise.all([
    solicitud(meta.get(CURSOR_KEY)), solicitud(meta.get(CURSOR_ORIGIN_KEY)),
  ]);
  if (origen !== origenServidorActual()) {
    meta.delete(CURSOR_KEY);
    meta.put(origenServidorActual(), CURSOR_ORIGIN_KEY);
    await terminado;
    return null;
  }
  await terminado;
  return Number.isSafeInteger(cursor) && cursor >= 0 ? cursor : null;
}

async function comprobarOrigenServidor(origen) {
  const tx = db.transaction("meta", "readonly");
  const terminado = transaccionTerminada(tx);
  const actual = await solicitud(tx.objectStore("meta").get(CURSOR_ORIGIN_KEY));
  await terminado;
  if (actual && actual !== origen) throw crearErrorServidorCambiante();
}

async function reiniciarCursorServidor() {
  soporteEventosIncrementales = null;
  const tx = db.transaction("meta", "readwrite");
  const terminado = transaccionTerminada(tx);
  const meta = tx.objectStore("meta");
  meta.delete(CURSOR_KEY);
  meta.put(origenServidorActual(), CURSOR_ORIGIN_KEY);
  meta.delete(LAST_SYNC_KEY);
  await terminado;
  await mostrarUltimoContacto();
}

async function actualizarServidorSeleccionado() {
  const nuevoBase = window.__TAURI__?.core?.invoke
    ? await window.__TAURI__.core.invoke("backend_url")
    : (leerPreferencia("bitacora-servidor") || "").replace(/\/$/, "");
  if (nuevoBase === API_BASE) return;
  API_BASE = nuevoBase;
  if (db) await reiniciarCursorServidor();
  else reiniciarCursorAlIniciar = true;
}

async function mostrarUltimoContacto(marca = null) {
  if (marca === null) {
    const tx = db.transaction("meta", "readonly");
    const terminado = transaccionTerminada(tx);
    marca = await solicitud(tx.objectStore("meta").get(LAST_SYNC_KEY));
    await terminado;
  }
  elementos.lastSync.textContent = Number.isFinite(marca)
    ? `Último contacto correcto: ${new Intl.DateTimeFormat("es-ES", {
      dateStyle: "short", timeStyle: "short",
    }).format(new Date(marca))}`
    : "Último contacto correcto: aún no realizado";
}

async function guardarUltimoContacto() {
  const marca = Date.now();
  const tx = db.transaction("meta", "readwrite");
  const terminado = transaccionTerminada(tx);
  tx.objectStore("meta").put(marca, LAST_SYNC_KEY);
  await terminado;
  await mostrarUltimoContacto(marca);
}

async function tomarInstantaneaBase(origen = origenServidorActual(), base = API_BASE) {
  const { respuesta: respuestaCursor, cuerpo: estado } = await pedirJson(`${base}/eventos?solo_cursor=1`);
  await comprobarOrigenServidor(origen);
  if (respuestaCursor.status === 404) {
    soporteEventosIncrementales = false;
    return null;
  }
  if (!respuestaCursor.ok) {
    throw crearErrorHttp(respuestaCursor, estado?.error || "No se pudo leer el cursor de sincronización.");
  }
  if (!estado || !Number.isSafeInteger(estado.cursor) || estado.cursor < 0) {
    throw new Error("El servidor devolvió un cursor de sincronización inválido.");
  }
  soporteEventosIncrementales = true;
  const { respuesta, cuerpo } = await pedirJson(`${base}/incidencias`);
  await comprobarOrigenServidor(origen);
  if (!respuesta.ok) throw crearErrorHttp(respuesta, "No se pudo consultar el servidor.");
  return guardarInstantanea(cuerpo, estado.cursor, origen);
}

async function guardarEventos(eventos, cursor, origen = origenServidorActual()) {
  const tx = db.transaction(["incidencias", "pendientes", "meta"], "readwrite");
  const terminado = transaccionTerminada(tx);
  const incidencias = tx.objectStore("incidencias");
  const pendientes = tx.objectStore("pendientes");
  const meta = tx.objectStore("meta");
  const [cola, cursorActual, origenActual] = await Promise.all([
    solicitud(pendientes.getAll()), solicitud(meta.get(CURSOR_KEY)),
    solicitud(meta.get(CURSOR_ORIGIN_KEY)),
  ]);
  if (origenActual && origenActual !== origen) {
    await terminado;
    throw crearErrorServidorCambiante();
  }
  if (Number.isSafeInteger(cursorActual) && cursorActual > cursor) {
    await terminado;
    return cursorActual;
  }
  const idsConCambios = new Set(cola.map((fila) => fila.cambio.id));
  let marcaActualizacion = Date.now();
  for (const evento of eventos) {
    const actualizada = marcaActualizacion;
    marcaActualizacion += 1;
    if (idsConCambios.has(evento.id)) {
      for (const fila of cola) {
        if (fila.cambio.id !== evento.id || !fila.conflicto) continue;
        pendientes.put({
          ...fila,
          conflicto: { ...fila.conflicto, actual: evento.incidencia },
        });
      }
      continue;
    }
    if (evento.incidencia) {
      incidencias.put({ ...evento.incidencia, actualizada });
    } else {
      incidencias.delete(evento.id);
    }
  }
  meta.put(cursor, CURSOR_KEY);
  meta.put(origen, CURSOR_ORIGIN_KEY);
  await terminado;
  return cursor;
}

async function sincronizarEventos(cursor, origen = origenServidorActual(), base = API_BASE) {
  let desde = cursor;
  let reiniciado = false;
  while (true) {
    const { respuesta, cuerpo } = await pedirJson(`${base}/eventos?desde=${desde}&limite=500`);
    await comprobarOrigenServidor(origen);
    if (respuesta.status === 404) {
      soporteEventosIncrementales = false;
      return null;
    }
    soporteEventosIncrementales = true;
    if (respuesta.status === 409 && cuerpo?.error === "cursor_fuera_de_rango") {
      if (!reiniciado) {
        const baseRecuperada = await tomarInstantaneaBase(origen, base);
        if (baseRecuperada === null) return null;
        desde = baseRecuperada;
        reiniciado = true;
        continue;
      }
      const error = crearErrorHttp(
        { status: 503 },
        "El historial cambió durante la recuperación. Se volverá a intentar automáticamente.",
      );
      error.recuperandoCursor = true;
      throw error;
    }
    if (!respuesta.ok || !cuerpo || typeof cuerpo !== "object" || Array.isArray(cuerpo)
      || !Array.isArray(cuerpo.eventos)
      || !Number.isSafeInteger(cuerpo.siguiente) || !Number.isSafeInteger(cuerpo.cursor)
      || typeof cuerpo.completo !== "boolean") {
      throw crearErrorHttp(respuesta, cuerpo?.error || "No se pudo descargar los cambios del servidor.");
    }
    if (cuerpo.siguiente < desde || cuerpo.siguiente > cuerpo.cursor
      || cuerpo.completo !== (cuerpo.siguiente >= cuerpo.cursor)
      || (!cuerpo.eventos.length && cuerpo.siguiente !== desde)
      || (cuerpo.siguiente === desde && !cuerpo.completo)) {
      throw new Error("El servidor devolvió un cursor de sincronización inválido.");
    }
    let cursorEvento = desde;
    for (const evento of cuerpo.eventos) {
      if (!evento || typeof evento !== "object" || Array.isArray(evento)
        || !Object.hasOwn(evento, "incidencia") || !Number.isSafeInteger(evento.cursor)
        || evento.cursor <= cursorEvento || evento.cursor > cuerpo.siguiente
        || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(evento.id || "")) {
        throw new Error("El servidor devolvió un evento de sincronización inválido.");
      }
      if (evento.incidencia !== null) {
        validarIncidenciaRespaldo(evento.incidencia, "El servidor");
        if (evento.incidencia.id !== evento.id) {
          throw new Error("El evento no coincide con la incidencia indicada.");
        }
      }
      cursorEvento = evento.cursor;
    }
    if (cuerpo.eventos.length
      && cuerpo.eventos[cuerpo.eventos.length - 1].cursor !== cuerpo.siguiente) {
      throw new Error("El servidor devolvió un cursor de eventos incoherente.");
    }
    desde = await guardarEventos(cuerpo.eventos, cuerpo.siguiente, origen);
    if (cuerpo.completo) return desde;
  }
}

function actualizarEstado(estado, detalle = "") {
  if (estado !== "startup-error") elementos.syncDiagnostics.hidden = true;
  elementos.connection.classList.remove("online", "offline", "error");
  if (estado === "startup-error") {
    elementos.syncButton.disabled = true;
    elementos.connection.classList.add("error");
    elementos.connectionLabel.textContent = "Error del servidor local";
    elementos.syncTitle.textContent = "No se pudo iniciar el servidor local";
    elementos.syncDetail.textContent = detalle || "Revisa los detalles técnicos o selecciona otro servidor.";
  } else if (estado === "online") {
    elementos.connection.classList.add("online");
    elementos.connectionLabel.textContent = "Servidor conectado";
    elementos.syncTitle.textContent = "Todo está sincronizado";
    elementos.syncDetail.textContent = detalle || "Las incidencias de este dispositivo están al día.";
  } else if (estado === "pending") {
    elementos.connection.classList.add("online");
    elementos.connectionLabel.textContent = "Servidor conectado";
    elementos.syncTitle.textContent = "Quedan cambios por sincronizar";
    elementos.syncDetail.textContent = detalle || "Tus cambios siguen guardados aquí y se enviarán automáticamente.";
  } else if (estado === "syncing") {
    elementos.connectionLabel.textContent = "Sincronizando";
    elementos.syncTitle.textContent = "Sincronizando cambios…";
    elementos.syncDetail.textContent = detalle || "Tus incidencias siguen disponibles en este dispositivo.";
  } else if (estado === "waiting") {
    elementos.connectionLabel.textContent = "Esperando sincronización";
    elementos.syncTitle.textContent = "Esperando a otra pestaña…";
    elementos.syncDetail.textContent = detalle || "La sincronización empezará cuando se libere el turno.";
  } else if (estado === "recovering") {
    elementos.connection.classList.add("online");
    elementos.connectionLabel.textContent = "Recuperando cambios";
    elementos.syncTitle.textContent = "Recuperando cambios…";
    elementos.syncDetail.textContent = detalle || "El historial cambió; volveremos a sincronizar automáticamente.";
  } else if (estado === "conflict") {
    elementos.connection.classList.add("online");
    elementos.connectionLabel.textContent = "Requiere atención";
    elementos.syncTitle.textContent = "Hay cambios que necesitan una decisión";
    elementos.syncDetail.textContent = detalle || "Elige qué versión conservar en cada incidencia en conflicto.";
  } else if (estado === "error") {
    elementos.connection.classList.add("error");
    elementos.connectionLabel.textContent = "Error de sincronización";
    elementos.syncTitle.textContent = "No se pudo completar la sincronización";
    elementos.syncDetail.textContent = detalle || "Revisa el detalle y vuelve a intentarlo.";
  } else {
    elementos.connection.classList.add("offline");
    elementos.connectionLabel.textContent = navigator.onLine ? "Servidor no disponible" : "Sin conexión";
    elementos.syncTitle.textContent = "Cambios guardados en este dispositivo";
    elementos.syncDetail.textContent = detalle || "Se enviarán al servidor cuando vuelva la conexión.";
  }
}

function actualizarEstadoConPendientes(pendientes) {
  const conflictos = contarIncidenciasEnConflicto(pendientes);
  if (conflictos) {
    const detalle = conflictos === 1
      ? "1 incidencia necesita una decisión. Tus cambios locales siguen guardados."
      : `${conflictos} incidencias necesitan una decisión. Tus cambios locales siguen guardados.`;
    actualizarEstado("conflict", detalle);
  } else if (pendientes.length) {
    const detalle = pendientes.length === 1
      ? "1 cambio pendiente sigue guardado en este dispositivo; se volverá a enviar automáticamente."
      : `${pendientes.length} cambios pendientes siguen guardados en este dispositivo; se volverán a enviar automáticamente.`;
    actualizarEstado("pending", detalle);
  } else {
    actualizarEstado("online");
  }
}

function formatearEspacio(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  const unidades = ["B", "KB", "MB", "GB"];
  let cantidad = bytes;
  let indice = 0;
  while (cantidad >= 1024 && indice < unidades.length - 1) {
    cantidad /= 1024;
    indice += 1;
  }
  return `${cantidad.toLocaleString("es-ES", { maximumFractionDigits: cantidad < 10 ? 1 : 0 })} ${unidades[indice]}`;
}

async function detalleUsoAlmacenamiento(almacenamiento) {
  if (!almacenamiento?.estimate) return "";
  try {
    const estimacion = await almacenamiento.estimate();
    const cantidad = formatearEspacio(estimacion.usage);
    return cantidad ? ` · uso aproximado del sitio: ${cantidad}` : "";
  } catch {
    return "";
  }
}

async function actualizarProteccionAlmacenamiento() {
  const almacenamiento = navigator.storage;
  const detalleUso = await detalleUsoAlmacenamiento(almacenamiento);
  if (!almacenamiento?.persisted || !almacenamiento?.persist) {
    elementos.storageStatus.textContent = `La protección contra limpieza automática no está disponible.${detalleUso}`;
    elementos.storagePersistButton.hidden = true;
    return;
  }
  try {
    if (await almacenamiento.persisted()) {
      elementos.storageStatus.textContent = `Protección activada.${detalleUso}`;
      elementos.storagePersistButton.hidden = true;
    } else {
      elementos.storageStatus.textContent = `El navegador podría borrar estos datos si necesita espacio.${detalleUso}`;
      elementos.storagePersistButton.hidden = false;
    }
  } catch {
    elementos.storageStatus.textContent = `No se pudo consultar la protección del almacenamiento.${detalleUso}`;
    elementos.storagePersistButton.hidden = false;
  }
}

async function protegerAlmacenamiento() {
  elementos.storagePersistButton.disabled = true;
  try {
    const concedida = await navigator.storage.persist();
    if (concedida || await navigator.storage.persisted()) {
      await actualizarProteccionAlmacenamiento();
    } else {
      const detalleUso = await detalleUsoAlmacenamiento(navigator.storage);
      elementos.storageStatus.textContent = `No se concedió la protección.${detalleUso} Exporta una copia para conservar tus datos.`;
    }
  } catch {
    const detalleUso = await detalleUsoAlmacenamiento(navigator.storage);
    elementos.storageStatus.textContent = `No se pudo activar la protección.${detalleUso} Exporta una copia para conservar tus datos.`;
  } finally {
    elementos.storagePersistButton.disabled = false;
  }
}

async function ejecutarSincronizacion() {
  if (!db || syncInProgress || serverChangeInProgress) return;
  limpiarReintento();
  syncInProgress = true;
  elementos.syncButton.disabled = true;
  actualizarEstado("syncing");
  let reintentoAutomatico = false;
  let falloPermanente = false;
  let esperaMinimaReintento = 0;
  let instantaneaTomada = false;
  let huboCambiosEnviados = false;
  let incidenciaEnCurso = null;
  try {
    await actualizarServidorSeleccionado();
    const baseServidor = API_BASE;
    const origenServidor = origenServidorActual();
    let cursor = await leerCursor();
    if (cursor === null) {
      cursor = await tomarInstantaneaBase(origenServidor, baseServidor);
      instantaneaTomada = cursor !== null;
    } else {
      cursor = await sincronizarEventos(cursor, origenServidor, baseServidor);
    }
    if (cursor === null && !instantaneaTomada) {
      const { respuesta, cuerpo } = await pedirJson(`${baseServidor}/incidencias`);
      await comprobarOrigenServidor(origenServidor);
      if (!respuesta.ok) throw crearErrorHttp(respuesta, "No se pudo consultar el servidor.");
      await guardarInstantanea(cuerpo, null, origenServidor);
      instantaneaTomada = true;
    }

    const cola = (await leerTodo("pendientes")).sort((a, b) => a.orden - b.orden);
    const bloqueadas = new Set();
    for (const [indice, fila] of cola.entries()) {
      const pendienteActual = await leerPendiente(fila.orden);
      if (!pendienteActual || !mismoCambio(pendienteActual.cambio, fila.cambio)) continue;
      actualizarEstado("syncing", `Revisando cambio ${indice + 1} de ${cola.length}…`);
      elementos.syncProgress.max = cola.length;
      elementos.syncProgress.value = indice + 1;
      elementos.syncProgress.hidden = false;
      const id = fila.cambio.id;
      if (fila.conflicto) {
        bloqueadas.add(id);
        continue;
      }
      if (bloqueadas.has(id)) continue;

      incidenciaEnCurso = id;
      const { respuesta, cuerpo } = await pedirJson(`${baseServidor}/cambios`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(fila.cambio),
      });
      await comprobarOrigenServidor(origenServidor);
      if (respuesta.status === 409) {
        const conflicto = validarConflictoRemoto(cuerpo, id);
        const tx = db.transaction(["pendientes", "meta"], "readwrite");
        const terminado = transaccionTerminada(tx);
        const almacen = tx.objectStore("pendientes");
        const meta = tx.objectStore("meta");
        const origenActual = await solicitud(meta.get(CURSOR_ORIGIN_KEY));
        if (origenActual && origenActual !== origenServidor) {
          await terminado;
          throw crearErrorServidorCambiante();
        }
        const actual = await solicitud(almacen.get(fila.orden));
        if (actual && mismoCambio(actual.cambio, fila.cambio)) {
          almacen.put({ ...actual, conflicto });
          bloqueadas.add(id);
        }
        await terminado;
        incidenciaEnCurso = null;
      } else if (!respuesta.ok) {
        throw crearErrorHttp(respuesta, cuerpo?.error || `El servidor respondió ${respuesta.status}.`);
      } else {
        validarConfirmacionRemota(cuerpo, fila.cambio);
        await guardarConfirmacion(cuerpo, fila, origenServidor);
        huboCambiosEnviados = true;
        incidenciaEnCurso = null;
      }
    }

    if (cursor !== null && huboCambiosEnviados) {
      cursor = await sincronizarEventos(cursor, origenServidor, baseServidor);
    }
    if (cursor === null && !instantaneaTomada) {
      const { respuesta, cuerpo } = await pedirJson(`${baseServidor}/incidencias`);
      await comprobarOrigenServidor(origenServidor);
      if (!respuesta.ok) throw crearErrorHttp(respuesta, "No se pudo actualizar la bitácora.");
      await guardarInstantanea(cuerpo, null, origenServidor);
      instantaneaTomada = true;
    }
    await guardarUltimoContacto();
    reintentosFallidos = 0;
    reintentoServidorHasta = 0;
    sincronizacionPausadaPorError = false;
    incidenciaPausadaPorError = null;
  } catch (error) {
    const codigoHttp = Number.isInteger(error?.status) ? error.status : 0;
    reintentoAutomatico = error instanceof TypeError || error?.name === "AbortError"
      || codigoHttp === 408 || codigoHttp === 429 || codigoHttp >= 500;
    falloPermanente = !reintentoAutomatico;
    sincronizacionPausadaPorError = falloPermanente;
    incidenciaPausadaPorError = falloPermanente ? incidenciaEnCurso : null;
    esperaMinimaReintento = reintentoAutomatico ? error.retryAfterMs || 0 : 0;
    reintentoServidorHasta = esperaMinimaReintento
      ? Date.now() + esperaMinimaReintento
      : 0;
    actualizarEstado(error.recuperandoCursor ? "recovering" : falloPermanente ? "error" : "offline",
      error.recuperandoCursor
        ? error.message
        : reintentoAutomatico ? "Se reintentará cuando el servidor esté disponible." : error.message);
  } finally {
    syncInProgress = false;
    elementos.syncButton.disabled = false;
    elementos.syncProgress.hidden = true;
    try {
      await dibujar(true);
      const restantes = await leerTodo("pendientes");
      const hayConflicto = restantes.some((fila) => fila.conflicto);
      if (!falloPermanente && !reintentoAutomatico) {
        actualizarEstadoConPendientes(restantes);
      }
      if (reintentoAutomatico && navigator.onLine) {
        programarReintento(esperaMinimaReintento);
      } else if (!falloPermanente && restantes.length && !hayConflicto) {
        reintentosFallidos = 0;
        programarReintento();
      } else if (!restantes.length && !hayConflicto) {
        limpiarReintento(true);
      }
    } catch (error) {
      actualizarEstado("error", error.message || "No se pudo actualizar la lista local tras sincronizar.");
    } finally {
      programarActualizacionRemota();
    }
  }
}

function sincronizar() {
  if (servidorLocalPendienteDeInicio() || sincronizacionPausadaPorError) return;
  const esperaServidor = reintentoServidorHasta - Date.now();
  if (esperaServidor > 0) {
    programarReintento(esperaServidor);
    return;
  }
  if (syncInProgress || sincronizacionEnCola) return;
  limpiarReintento();
  if (navigator.locks?.request) {
    sincronizacionEnCola = true;
    if (db) {
      actualizarEstado("waiting");
      elementos.syncButton.disabled = true;
    }
    return navigator.locks.request(SYNC_LOCK_NAME, () => {
      sincronizacionEnCola = false;
      return ejecutarSincronizacion().finally(() => {
        elementos.syncButton.disabled = false;
      });
    }).catch((error) => {
      sincronizacionEnCola = false;
      elementos.syncButton.disabled = false;
      actualizarEstado("error", error.message || "No se pudo iniciar la sincronización.");
      programarActualizacionRemota();
    });
  }
  return ejecutarSincronizacion();
}

document.querySelector("#new-button").addEventListener("click", () => abrirFormulario());
document.querySelector("#empty-new-button").addEventListener("click", () => abrirFormulario());
document.addEventListener("keydown", (evento) => {
  if (evento.altKey || evento.ctrlKey || evento.metaKey || evento.shiftKey
    || elementos.dialog.open || elementos.serverDialog.open) return;
  const objetivo = evento.target;
  if (objetivo instanceof HTMLElement
    && (objetivo.isContentEditable || objetivo.matches("input, textarea, select"))) return;
  if (evento.key === "/") {
    evento.preventDefault();
    elementos.searchInput.focus();
    elementos.searchInput.select();
  } else if (evento.key.toLowerCase() === "n") {
    evento.preventDefault();
    abrirFormulario();
  }
});
document.querySelector("#sync-button").addEventListener("click", sincronizarPorAccion);
elementos.importButton.addEventListener("click", () => elementos.importFile.click());
elementos.importFile.addEventListener("change", () => importarRespaldo(elementos.importFile.files[0]));
elementos.exportButton.addEventListener("click", exportarRespaldo);
elementos.installButton.addEventListener("click", async () => {
  if (!solicitudInstalacion) return;
  const solicitud = solicitudInstalacion;
  solicitudInstalacion = null;
  elementos.installButton.disabled = true;
  try {
    await solicitud.prompt();
    const eleccion = await solicitud.userChoice;
    elementos.exportStatus.textContent = eleccion.outcome === "accepted"
      ? "Instalación de Bitácora iniciada."
      : "Instalación cancelada; puedes seguir usando la aplicación en el navegador.";
  } catch (error) {
    elementos.exportStatus.textContent = error.message || "No se pudo iniciar la instalación.";
  } finally {
    elementos.exportStatus.hidden = false;
    elementos.installButton.disabled = false;
    elementos.installButton.hidden = true;
  }
});
window.addEventListener("beforeinstallprompt", (evento) => {
  if (window.__TAURI__) return;
  evento.preventDefault();
  solicitudInstalacion = evento;
  elementos.installButton.hidden = false;
});
window.addEventListener("appinstalled", () => {
  solicitudInstalacion = null;
  elementos.installButton.hidden = true;
  elementos.exportStatus.textContent = "Bitácora está instalada.";
  elementos.exportStatus.hidden = false;
});
elementos.csvExportButton.addEventListener("click", exportarCsv);
document.querySelector("#share-view-button").addEventListener("click", compartirVista);
elementos.loadMoreButton.addEventListener("click", () => {
  limiteIncidenciasVisibles += 50;
  dibujar();
});
elementos.searchInput.addEventListener("input", () => {
  limiteIncidenciasVisibles = 50;
  actualizarFiltrosEnUrl();
  dibujar();
});
elementos.stateFilter.addEventListener("change", () => {
  limiteIncidenciasVisibles = 50;
  actualizarFiltrosEnUrl(true);
  dibujar();
});
elementos.syncFilter.addEventListener("change", () => {
  limiteIncidenciasVisibles = 50;
  actualizarFiltrosEnUrl(true);
  dibujar();
});
elementos.sortFilter.addEventListener("change", () => {
  limiteIncidenciasVisibles = 50;
  guardarPreferencia("bitacora-orden", elementos.sortFilter.value);
  actualizarFiltrosEnUrl(true);
  dibujar();
});
elementos.stateSummary.addEventListener("click", (evento) => {
  const boton = evento.target.closest("button[data-state]");
  if (!boton) return;
  elementos.stateFilter.value = boton.dataset.state;
  limiteIncidenciasVisibles = 50;
  actualizarFiltrosEnUrl(true);
  dibujar();
});
window.addEventListener("popstate", () => {
  restaurarFiltrosDesdeUrl();
  limiteIncidenciasVisibles = 50;
  dibujar().catch((error) => actualizarEstado("error", error.message));
});
async function limpiarFiltros() {
  limiteIncidenciasVisibles = 50;
  elementos.searchInput.value = "";
  elementos.stateFilter.value = "";
  elementos.syncFilter.value = "";
  actualizarFiltrosEnUrl(true);
  await dibujar();
  if (elementos.listTools.hidden) document.querySelector("#empty-new-button").focus();
  else elementos.searchInput.focus();
}
elementos.clearFiltersResultsButton.addEventListener("click", limpiarFiltros);
elementos.clearFiltersEmptyButton.addEventListener("click", limpiarFiltros);
document.querySelector("#server-settings-button").addEventListener("click", abrirConfiguracionServidor);
elementos.dismissUpdateButton.addEventListener("click", () => {
  elementos.updateNotice.hidden = true;
});
elementos.reloadAppButton.addEventListener("click", recargarAplicacionActualizada);
elementos.copyDiagnosticsButton.addEventListener("click", copiarDiagnosticoArranque);
elementos.retryLocalServerButton.addEventListener("click", reintentarServidorLocal);
elementos.testServerButton.addEventListener("click", probarConexionServidor);
elementos.serverUrlInput.addEventListener("input", () => {
  elementos.serverTestStatus.hidden = true;
});
elementos.storagePersistButton.addEventListener("click", protegerAlmacenamiento);
document.querySelector("#close-dialog").addEventListener("click", () => elementos.dialog.close());
document.querySelector("#cancel-dialog").addEventListener("click", () => elementos.dialog.close());
document.querySelector("#close-server-dialog").addEventListener("click", () => elementos.serverDialog.close());
document.querySelector("#cancel-server-dialog").addEventListener("click", () => elementos.serverDialog.close());
elementos.form.addEventListener("submit", guardarFormulario);
elementos.titleInput.addEventListener("input", actualizarContadoresFormulario);
elementos.descriptionInput.addEventListener("input", actualizarContadoresFormulario);
elementos.serverForm.addEventListener("submit", guardarConfiguracionServidor);
elementos.lanShareInput.addEventListener("change", cambiarCompartirRed);
window.addEventListener("online", sincronizarAutomaticamente);
window.addEventListener("offline", () => {
  limpiarReintento();
  detenerActualizacionRemota();
  actualizarEstado("offline");
});
window.addEventListener("focus", sincronizarAutomaticamente);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    sincronizarAutomaticamente();
    programarActualizacionRemota();
  } else {
    detenerActualizacionRemota();
  }
});
function recargarAplicacionActualizada() {
  if ((elementos.dialog.open || elementos.serverDialog.open)
    && !window.confirm("Hay un formulario abierto. Si recargas ahora, perderás los datos que aún no hayas guardado. ¿Continuar?")) {
    return;
  }
  location.reload();
}

function procesarMensajePestanas(entrada) {
  const mensaje = typeof entrada === "string" ? { tipo: entrada } : entrada;
  if (!mensaje || typeof mensaje !== "object") return;
  if (mensaje.tipo === "actualizar") {
    dibujar(false).catch(() => {});
    mostrarUltimoContacto().catch(() => {});
    const mismaIncidenciaCorregida = mensaje.incidenciaId !== null
      && mensaje.incidenciaId === incidenciaPausadaPorError;
    if (sincronizacionPausadaPorError
      && (mensaje.sustituyeTodo === true || mismaIncidenciaCorregida)) {
      sincronizacionPausadaPorError = false;
      incidenciaPausadaPorError = null;
      sincronizarAutomaticamente();
    }
  } else if (mensaje.tipo === "servidor-cambio") {
    mostrarUltimoContacto().catch(() => {});
    sincronizarPorAccion();
  }
}

window.addEventListener("storage", (evento) => {
  if (evento.key !== MENSAJE_PESTANAS_KEY || !evento.newValue) return;
  try {
    procesarMensajePestanas(JSON.parse(evento.newValue));
  } catch {
    // Ignora notificaciones incompletas o ajenas a esta versión.
  }
});
window.addEventListener("pagehide", () => {
  detenerActualizacionRemota();
  canalActualizaciones?.close();
  canalActualizaciones = null;
});
window.addEventListener("pageshow", () => {
  conectarCanalActualizaciones();
  sincronizarAutomaticamente();
  programarActualizacionRemota();
});

async function iniciar() {
  try {
    await actualizarProteccionAlmacenamiento();
    restaurarFiltrosDesdeUrl(true);
    actualizarFiltrosEnUrl();
    db = await abrirBaseDeDatos();
    if (reiniciarCursorAlIniciar) {
      await reiniciarCursorServidor();
      reiniciarCursorAlIniciar = false;
    }
    await mostrarUltimoContacto();
    let errorInicio = null;
    if (window.__TAURI__?.core?.invoke) {
      try {
        API_BASE = await window.__TAURI__.core.invoke("backend_url");
        errorInicio = await window.__TAURI__.core.invoke("backend_startup_error");
      } catch {
        API_BASE = "http://127.0.0.1:0";
      }
    }
    await refrescarCompartirRed();
    await dibujar();
    if ("serviceWorker" in navigator) {
      let controladorYaDisponible = Boolean(navigator.serviceWorker.controller);
      navigator.serviceWorker.addEventListener("controllerchange", () => {
        if (!controladorYaDisponible) {
          controladorYaDisponible = true;
          return;
        }
        elementos.updateNotice.hidden = false;
      });
      navigator.serviceWorker.register("/service-worker.js").catch(() => {});
    }
    if (errorInicio) {
      elementos.syncDiagnosticsText.textContent = errorInicio;
      elementos.syncDiagnostics.hidden = false;
      elementos.retryLocalServerButton.hidden = !window.__TAURI__?.core?.invoke;
      actualizarEstado("startup-error", "Revisa los detalles técnicos o selecciona otro servidor.");
      return;
    }
    await sincronizar();
  } catch (error) {
    actualizarEstado("offline", error.message || "Este navegador no permite el almacenamiento local necesario.");
  }
}

iniciar();
