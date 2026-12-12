import argparse
import ipaddress
import json
import os
import sqlite3
import socket
import sys
import tempfile
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit
from uuid import UUID

from .modelo import INCIDENCIAS, guardar, transaccion, validar_cambio, validar_incidencia

ESQUEMA = INCIDENCIAS + """
CREATE TABLE IF NOT EXISTS operaciones (
    id TEXT PRIMARY KEY, cambio TEXT NOT NULL, respuesta TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS eventos (
    cursor INTEGER PRIMARY KEY AUTOINCREMENT,
    incidencia_id TEXT NOT NULL,
    incidencia TEXT
);
"""

WEB = Path(__file__).with_name("web")
ARCHIVOS_WEB = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
    "/styles.css": ("styles.css", "text/css; charset=utf-8"),
    "/manifest.webmanifest": ("manifest.webmanifest", "application/manifest+json; charset=utf-8"),
    "/icon.svg": ("icon.svg", "image/svg+xml"),
    "/icon-192.png": ("icon-192.png", "image/png"),
    "/icon-512.png": ("icon-512.png", "image/png"),
    "/service-worker.js": ("service-worker.js", "text/javascript; charset=utf-8"),
}
ORIGENES_TAURI = {"http://tauri.localhost", "https://tauri.localhost", "tauri://localhost"}
VERSION_API = 1
MAX_EVENTOS = 10000
CSP_WEB = (
    "default-src 'self'; connect-src 'self'; img-src 'self' data:; "
    "style-src 'self'; script-src 'self'; object-src 'none'; "
    "base-uri 'self'; form-action 'self'; frame-ancestors 'none'"
)


def registrar_evento(db, incidencia_id, incidencia):
    db.execute("INSERT INTO eventos (incidencia_id, incidencia) VALUES (?, ?)",
               (incidencia_id, json.dumps(incidencia) if incidencia else None))
    db.execute("DELETE FROM eventos WHERE cursor <= "
               "(SELECT COALESCE(MAX(cursor), 0) - ? FROM eventos)", (MAX_EVENTOS,))


def aplicar(ruta, cambio):
    validar_cambio(cambio)
    contenido = json.dumps(cambio, sort_keys=True)
    with transaccion(ruta, ESQUEMA, timeout=1.0) as db:
        anterior = db.execute(
            "SELECT cambio, respuesta FROM operaciones WHERE id = ?", (cambio["operacion"],)
        ).fetchone()
        if anterior:
            if anterior["cambio"] != contenido:
                return 409, {"error": "operacion_reutilizada"}
            try:
                confirmacion = json.loads(anterior["respuesta"])
                if not isinstance(confirmacion, dict):
                    raise ValueError
                if cambio.get("accion") == "eliminar":
                    if (confirmacion.get("id") != cambio["id"]
                            or type(confirmacion.get("version")) is not int
                            or confirmacion["version"] != cambio["version_base"] + 1
                            or confirmacion.get("eliminada") is not True):
                        raise ValueError
                else:
                    validar_incidencia_persistida(confirmacion)
                    if (confirmacion["id"] != cambio["id"]
                            or confirmacion["version"] != cambio["version_base"] + 1):
                        raise ValueError
            except (RecursionError, json.JSONDecodeError, TypeError, ValueError):
                return 500, {"error": "respuesta_idempotente_invalida"}
            return 200, confirmacion

        actual = db.execute(
            "SELECT * FROM incidencias WHERE id = ?", (cambio["id"],)
        ).fetchone()
        actual = dict(actual) if actual else None
        if actual:
            try:
                validar_incidencia_persistida(actual)
            except ValueError:
                return 500, {"error": "incidencia_invalida"}
        version = actual["version"] if actual else 0
        if version != cambio["version_base"]:
            return 409, {"error": "conflicto_de_version", "actual": actual}

        if cambio.get("accion", "guardar") == "eliminar":
            if actual:
                db.execute("DELETE FROM incidencias WHERE id = ?", (cambio["id"],))
            confirmacion = {"id": cambio["id"], "version": version + 1, "eliminada": True}
            registrar_evento(db, cambio["id"], None)
            db.execute("INSERT INTO operaciones VALUES (?, ?, ?)",
                       (cambio["operacion"], contenido, json.dumps(confirmacion)))
            return 200, confirmacion

        incidencia = {campo: cambio[campo] for campo in ("id", "titulo", "descripcion", "estado")}
        incidencia["version"] = version + 1
        guardar(db, incidencia)
        registrar_evento(db, incidencia["id"], incidencia)
        db.execute("INSERT INTO operaciones VALUES (?, ?, ?)",
                   (cambio["operacion"], contenido, json.dumps(incidencia)))
        return 200, incidencia


class API(BaseHTTPRequestHandler):
    def setup(self):
        super().setup()
        self.connection.settimeout(10)

    def log_message(self, formato, *argumentos):
        # La aplicación de escritorio ejecuta el servidor sin una consola visible.
        if sys.stderr is not None:
            super().log_message(formato, *argumentos)

    def permitir_origen_tauri(self):
        origen = self.headers.get("Origin")
        if origen not in ORIGENES_TAURI:
            return False
        self.send_header("Access-Control-Allow-Origin", origen)
        self.send_header("Vary", "Origin")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Expose-Headers", "Retry-After")
        if self.headers.get("Access-Control-Request-Private-Network") == "true":
            self.send_header("Access-Control-Allow-Private-Network", "true")
        return True

    def responder(self, estado, contenido, cabeceras=None):
        datos = json.dumps(contenido).encode()
        self.send_response(estado)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(datos)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        for nombre, valor in (cabeceras or {}).items():
            self.send_header(nombre, valor)
        self.permitir_origen_tauri()
        try:
            self.end_headers()
            self.wfile.write(datos)
        except OSError:
            # La operación puede haberse completado aunque el cliente no reciba la respuesta.
            self.close_connection = True

    def do_GET(self):
        try:
            self.procesar_get()
        except sqlite3.Error as error:
            self.responder_error_sqlite(error)

    def procesar_get(self):
        partes = urlsplit(self.path)
        ruta = partes.path
        if ruta in ARCHIVOS_WEB:
            archivo, tipo = ARCHIVOS_WEB[ruta]
            datos = (WEB / archivo).read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", tipo)
            self.send_header("Content-Length", str(len(datos)))
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Content-Security-Policy", CSP_WEB)
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("X-Frame-Options", "DENY")
            self.send_header("Referrer-Policy", "no-referrer")
            try:
                self.end_headers()
                self.wfile.write(datos)
            except OSError:
                self.close_connection = True
            return
        if ruta == "/salud":
            self.responder(200, {
                "aplicacion": "bitacora", "estado": "ok", "version": VERSION_API,
            })
            return
        if ruta == "/eventos":
            parametros = parse_qs(partes.query)
            if parametros.get("solo_cursor") == ["1"]:
                try:
                    with transaccion(
                        self.server.ruta, ESQUEMA, solo_lectura=True, timeout=1.0,
                    ) as db:
                        cursor = db.execute("SELECT COALESCE(MAX(cursor), 0) FROM eventos").fetchone()[0]
                except sqlite3.Error as error:
                    self.responder_error_sqlite(error)
                    return
                if type(cursor) is not int or not 0 <= cursor < 2**63:
                    self.responder(500, {"error": "cursor_invalido"})
                    return
                self.responder(200, {"cursor": cursor})
                return
            try:
                desde = int(parametros.get("desde", ["0"])[0])
                limite = int(parametros.get("limite", ["500"])[0])
                if not 0 <= desde < 2**63 - 1 or not 1 <= limite <= 1000:
                    raise ValueError
            except ValueError:
                self.responder(400, {"error": "cursor_o_limite_invalido"})
                return
            try:
                with transaccion(
                    self.server.ruta, ESQUEMA, solo_lectura=True, timeout=1.0,
                ) as db:
                    cursor = db.execute("SELECT COALESCE(MAX(cursor), 0) FROM eventos").fetchone()[0]
                    minimo = db.execute("SELECT MIN(cursor) FROM eventos").fetchone()[0]
                    if (type(cursor) is not int or not 0 <= cursor < 2**63
                            or (minimo is not None and (type(minimo) is not int
                                                        or not 1 <= minimo <= cursor))):
                        self.responder(500, {"error": "cursor_invalido"})
                        return
                    if desde > cursor or (minimo is not None and desde < minimo - 1):
                        self.responder(409, {"error": "cursor_fuera_de_rango"})
                        return
                    filas = db.execute(
                        "SELECT cursor, incidencia_id, incidencia FROM eventos "
                        "WHERE cursor > ? AND cursor <= ? ORDER BY cursor LIMIT ?",
                        (desde, cursor, limite),
                    ).fetchall()
            except sqlite3.Error as error:
                self.responder_error_sqlite(error)
                return
            try:
                eventos = []
                for fila in filas:
                    cursor_evento = fila["cursor"]
                    incidencia_id = fila["incidencia_id"]
                    if (type(cursor_evento) is not int or not 1 <= cursor_evento <= cursor
                            or not isinstance(incidencia_id, str)
                            or str(UUID(incidencia_id)) != incidencia_id):
                        raise ValueError("El cursor o ID del evento no es válido")
                    incidencia = (
                        None if fila["incidencia"] is None else json.loads(fila["incidencia"])
                    )
                    if (fila["incidencia"] is not None
                            and (not isinstance(incidencia, dict)
                                 or incidencia.get("id") != incidencia_id)):
                        raise ValueError("El evento no coincide con su incidencia")
                    if incidencia is not None:
                        validar_incidencia_persistida(incidencia)
                    eventos.append({
                        "cursor": cursor_evento,
                        "id": incidencia_id,
                        "incidencia": incidencia,
                    })
            except (RecursionError, TypeError, ValueError):
                self.responder(500, {"error": "evento_invalido"})
                return
            siguiente = filas[-1]["cursor"] if filas else desde
            self.responder(200, {
                "eventos": eventos,
                "cursor": cursor,
                "siguiente": siguiente,
                "completo": siguiente >= cursor,
            })
            return
        if ruta != "/incidencias":
            self.responder(404, {"error": "ruta_desconocida"})
            return
        try:
            with transaccion(
                self.server.ruta, ESQUEMA, solo_lectura=True, timeout=1.0,
            ) as db:
                filas = [dict(fila) for fila in db.execute("SELECT * FROM incidencias ORDER BY id")]
        except sqlite3.Error as error:
            self.responder_error_sqlite(error)
            return
        try:
            for incidencia in filas:
                validar_incidencia_persistida(incidencia)
        except ValueError:
            self.responder(500, {"error": "incidencia_invalida"})
            return
        self.responder(200, filas)

    def do_POST(self):
        if urlsplit(self.path).path != "/cambios":
            self.close_connection = True
            self.responder(
                404, {"error": "ruta_desconocida"}, {"Connection": "close"},
            )
            return
        if self.headers.get("Transfer-Encoding"):
            self.close_connection = True
            self.responder(
                400, {"error": "longitud_invalida"}, {"Connection": "close"},
            )
            return
        try:
            longitud = int(self.headers.get("Content-Length", 0))
        except ValueError:
            self.close_connection = True
            self.responder(
                400, {"error": "longitud_invalida"}, {"Connection": "close"},
            )
            return
        if longitud <= 0:
            self.close_connection = True
            self.responder(
                400, {"error": "cuerpo_vacio"}, {"Connection": "close"},
            )
            return
        if longitud > 65536:
            self.close_connection = True
            self.responder(
                413, {"error": "cuerpo_demasiado_grande"}, {"Connection": "close"},
            )
            return
        tipo_contenido = self.headers.get("Content-Type", "").split(";", 1)[0].strip().lower()
        if tipo_contenido != "application/json":
            self.close_connection = True
            self.responder(
                415, {"error": "tipo_contenido_no_admitido"}, {"Connection": "close"},
            )
            return
        try:
            datos = self.rfile.read(longitud)
        except OSError:
            self.close_connection = True
            return
        if len(datos) != longitud:
            self.close_connection = True
            self.responder(
                400, {"error": "cuerpo_incompleto"}, {"Connection": "close"},
            )
            return
        try:
            estado, contenido = aplicar(self.server.ruta, json.loads(datos))
        except RecursionError:
            estado, contenido = 400, {"error": "json_demasiado_anidado"}
        except ValueError as error:
            estado, contenido = 400, {"error": str(error)}
        except sqlite3.Error as error:
            self.responder_error_sqlite(error)
            return
        self.responder(estado, contenido)

    def responder_error_sqlite(self, error):
        codigo = getattr(error, "sqlite_errorcode", None)
        ocupada = (
            isinstance(codigo, int)
            and (codigo & 0xFF) in {sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED}
        ) or any(palabra in str(error).lower() for palabra in ("locked", "busy"))
        if not ocupada:
            self.log_error("Error de SQLite al atender la solicitud: %s", error)
        self.responder(
            503 if ocupada else 500,
            {"error": "base_ocupada" if ocupada else "error_base_datos"},
            {"Retry-After": "1"} if ocupada else None,
        )

    def do_OPTIONS(self):
        if urlsplit(self.path).path not in {"/salud", "/incidencias", "/cambios", "/eventos"}:
            self.responder(404, {"error": "ruta_desconocida"})
            return
        self.send_response(204 if self.headers.get("Origin") in ORIGENES_TAURI else 403)
        permitido = self.permitir_origen_tauri()
        if not permitido:
            self.send_header("Content-Length", "0")
        try:
            self.end_headers()
        except OSError:
            self.close_connection = True


def crear_servidor(ruta, puerto=8000, manejador=API, host="127.0.0.1"):
    servidor = ThreadingHTTPServer((host, puerto), manejador)
    servidor.ruta = ruta
    return servidor


def directorio_datos():
    identificador = "es.localfirst.bitacora"
    if os.name == "nt":
        base = Path(os.environ.get("APPDATA", Path.home() / "AppData" / "Roaming"))
    elif sys.platform == "darwin":
        base = Path.home() / "Library" / "Application Support"
    else:
        base = Path(os.environ.get("XDG_DATA_HOME", Path.home() / ".local" / "share"))
    return base / identificador


def direcciones_lan():
    try:
        return sorted({
            resultado[4][0]
            for resultado in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET)
            if not ipaddress.ip_address(resultado[4][0]).is_loopback
            and not ipaddress.ip_address(resultado[4][0]).is_link_local
        })
    except OSError:
        return []


def crear_respaldo(ruta_db, destino, sobrescribir=False):
    origen = Path(ruta_db)
    destino = Path(destino)
    if not origen.is_file():
        raise ValueError(f"No existe la base de datos del servidor: {origen}")
    if origen.resolve() == destino.resolve():
        raise ValueError("El archivo de respaldo debe ser distinto de la base de datos")
    if destino.exists() and not sobrescribir:
        raise ValueError(f"El archivo de destino ya existe: {destino}; usa --sobrescribir-respaldo para reemplazarlo")

    return copiar_base_sqlite(origen, destino, sobrescribir)


def validar_esquema_respaldo(db):
    esquemas = {
        "incidencias": (
            ("id", "TEXT"), ("titulo", "TEXT"), ("descripcion", "TEXT"),
            ("estado", "TEXT"), ("version", "INTEGER"),
        ),
        "operaciones": (("id", "TEXT"), ("cambio", "TEXT"), ("respuesta", "TEXT")),
        "eventos": (("cursor", "INTEGER"), ("incidencia_id", "TEXT"), ("incidencia", "TEXT")),
    }
    tablas = {
        fila[0] for fila in db.execute("SELECT name FROM sqlite_master WHERE type = 'table'")
    }
    if not set(esquemas).issubset(tablas):
        raise ValueError("El archivo no es un respaldo íntegro y compatible de Bitácora")

    informacion = {
        tabla: list(db.execute(f"PRAGMA table_info({tabla})"))
        for tabla in esquemas
    }
    if any(tuple((columna[1], columna[2].upper()) for columna in informacion[tabla]) != esquema
           for tabla, esquema in esquemas.items()):
        raise ValueError("El archivo no es un respaldo íntegro y compatible de Bitácora")

    claves_primarias = {
        "incidencias": ("id",),
        "operaciones": ("id",),
        "eventos": ("cursor",),
    }
    for tabla, esperadas in claves_primarias.items():
        actuales = tuple(
            columna[1] for columna in sorted(informacion[tabla], key=lambda columna: columna[5])
            if columna[5]
        )
        if actuales != esperadas:
            raise ValueError("El archivo no es un respaldo íntegro y compatible de Bitácora")

    no_nulas = {
        "incidencias": ("titulo", "descripcion", "estado", "version"),
        "operaciones": ("cambio", "respuesta"),
        "eventos": ("incidencia_id",),
    }
    for tabla, nombres in no_nulas.items():
        columnas = {columna[1]: columna for columna in informacion[tabla]}
        if any(columnas[nombre][3] != 1 for nombre in nombres):
            raise ValueError("El archivo no es un respaldo íntegro y compatible de Bitácora")

    sql_eventos = db.execute(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'eventos'"
    ).fetchone()
    if not sql_eventos or not sql_eventos[0] or "AUTOINCREMENT" not in sql_eventos[0].upper():
        raise ValueError("El archivo no es un respaldo íntegro y compatible de Bitácora")


def copiar_base_sqlite(origen, destino, sobrescribir):
    destino.parent.mkdir(parents=True, exist_ok=True)
    temporal = None
    try:
        with tempfile.NamedTemporaryFile(
            dir=destino.parent, prefix=f".{destino.name}.", suffix=".tmp", delete=False,
        ) as archivo:
            temporal = Path(archivo.name)
        with closing(sqlite3.connect(origen)) as db_origen, closing(sqlite3.connect(temporal)) as db_destino:
            db_origen.backup(db_destino)
            db_destino.row_factory = sqlite3.Row
            integridad = db_destino.execute("PRAGMA integrity_check").fetchone()[0]
            if integridad != "ok":
                raise sqlite3.DatabaseError(f"La copia no pasó la comprobación de integridad: {integridad}")
            validar_esquema_respaldo(db_destino)
            validar_contenido_respaldo(db_destino)
        if destino.exists() and not sobrescribir:
            raise ValueError(f"La base de destino ya existe: {destino}")
        if sobrescribir:
            os.replace(temporal, destino)
        else:
            try:
                os.link(temporal, destino)
            except FileExistsError as error:
                raise ValueError(f"La base de destino ya existe: {destino}") from error
            temporal.unlink()
        temporal = None
        return {"archivo": str(destino), "bytes": destino.stat().st_size, "integridad": "ok"}
    finally:
        if temporal is not None and temporal.exists():
            temporal.unlink()


def validar_incidencia_persistida(incidencia):
    if not isinstance(incidencia, dict):
        raise ValueError("El respaldo contiene una incidencia inválida")
    try:
        incidencia_id = incidencia.get("id")
        if not isinstance(incidencia_id, str) or str(UUID(incidencia_id)) != incidencia_id:
            raise ValueError
        validar_incidencia(incidencia.get("titulo"), incidencia.get("descripcion"),
                           incidencia.get("estado"))
    except (ValueError, TypeError, KeyError) as error:
        raise ValueError("El respaldo contiene una incidencia inválida") from error
    if type(incidencia.get("version")) is not int or not 0 <= incidencia["version"] < 2**63:
        raise ValueError("El respaldo contiene una versión de incidencia inválida")


def validar_contenido_respaldo(db):
    incidencias_actuales = {
        incidencia["id"]: dict(incidencia)
        for incidencia in db.execute("SELECT * FROM incidencias")
    }
    for incidencia in incidencias_actuales.values():
        validar_incidencia_persistida(incidencia)

    for operacion in db.execute("SELECT * FROM operaciones"):
        try:
            cambio = json.loads(operacion["cambio"])
            respuesta = json.loads(operacion["respuesta"])
            validar_cambio(cambio)
        except (RecursionError, json.JSONDecodeError, TypeError, ValueError) as error:
            raise ValueError("El respaldo contiene una operación inválida") from error
        if operacion["id"] != cambio["operacion"] or not isinstance(respuesta, dict):
            raise ValueError("El respaldo contiene una operación inválida")
        if cambio.get("accion") == "eliminar":
            if (respuesta.get("id") != cambio["id"]
                    or type(respuesta.get("version")) is not int
                    or respuesta["version"] != cambio["version_base"] + 1
                    or respuesta.get("eliminada") is not True):
                raise ValueError("El respaldo contiene una confirmación inválida")
        else:
            validar_incidencia_persistida(respuesta)
            if (respuesta["id"] != cambio["id"]
                    or respuesta["version"] != cambio["version_base"] + 1):
                raise ValueError("El respaldo contiene una confirmación inválida")

    ultimos_eventos = {}
    for evento in db.execute("SELECT * FROM eventos ORDER BY cursor"):
        try:
            incidencia_id = evento["incidencia_id"]
            if (not isinstance(incidencia_id, str)
                    or str(UUID(incidencia_id)) != incidencia_id):
                raise ValueError
            incidencia = (
                None if evento["incidencia"] is None else json.loads(evento["incidencia"])
            )
        except (RecursionError, json.JSONDecodeError, TypeError, ValueError) as error:
            raise ValueError("El respaldo contiene un evento inválido") from error
        if type(evento["cursor"]) is not int or evento["cursor"] < 1:
            raise ValueError("El respaldo contiene un cursor de eventos inválido")
        if evento["incidencia"] is not None:
            if not isinstance(incidencia, dict):
                raise ValueError("El respaldo contiene un evento inválido")
            validar_incidencia_persistida(incidencia)
            if incidencia["id"] != evento["incidencia_id"]:
                raise ValueError("El evento no coincide con la incidencia indicada")
        ultimos_eventos[incidencia_id] = incidencia

    campos = ("id", "titulo", "descripcion", "estado", "version")
    for incidencia_id, evento in ultimos_eventos.items():
        actual = incidencias_actuales.get(incidencia_id)
        if evento is None:
            if actual is not None:
                raise ValueError("Los eventos no coinciden con el estado actual de incidencias")
        elif actual is None or any(actual[campo] != evento[campo] for campo in campos):
            raise ValueError("Los eventos no coinciden con el estado actual de incidencias")


def restaurar_respaldo(origen, destino):
    origen = Path(origen)
    destino = Path(destino)
    if not origen.is_file():
        raise ValueError(f"No existe el archivo de respaldo: {origen}")
    if origen.resolve() == destino.resolve():
        raise ValueError("La ruta restaurada debe ser distinta del archivo de respaldo")
    if destino.exists():
        raise ValueError(f"La base de destino ya existe: {destino}; elige una ruta nueva")
    with closing(sqlite3.connect(origen)) as db:
        integridad = db.execute("PRAGMA integrity_check").fetchone()[0]
        if integridad != "ok":
            raise ValueError("El archivo no es un respaldo íntegro y compatible de Bitácora")
        validar_esquema_respaldo(db)
    with closing(sqlite3.connect(origen)) as db:
        db.row_factory = sqlite3.Row
        validar_contenido_respaldo(db)
    copia = copiar_base_sqlite(origen, destino, sobrescribir=False)
    copia["restaurado_desde"] = str(origen)
    return copia


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--db", help="Ruta SQLite. Por defecto usa la carpeta de datos de Bitácora.")
    parser.add_argument("--respaldo", metavar="ARCHIVO", help="Crea una copia SQLite de la base del servidor y termina.")
    parser.add_argument("--sobrescribir-respaldo", action="store_true", help="Permite reemplazar el archivo indicado en --respaldo.")
    parser.add_argument("--restaurar-respaldo", metavar="ARCHIVO", help="Restaura una copia en una base nueva indicada con --db.")
    parser.add_argument("--puerto", type=int, default=8000)
    parser.add_argument("--puerto-archivo")
    parser.add_argument(
        "--host", default="127.0.0.1",
        help="Dirección donde escuchar. Usa 0.0.0.0 para permitir acceso desde la red local.",
    )
    args = parser.parse_args()
    ruta_db = Path(args.db) if args.db else directorio_datos() / "servidor.sqlite"
    if args.sobrescribir_respaldo and not args.respaldo:
        parser.error("--sobrescribir-respaldo requiere --respaldo")
    if args.respaldo and args.restaurar_respaldo:
        parser.error("--respaldo y --restaurar-respaldo son excluyentes")
    if args.restaurar_respaldo and not args.db:
        parser.error("--restaurar-respaldo requiere indicar una ruta de destino con --db")
    if args.respaldo:
        try:
            print(json.dumps(crear_respaldo(ruta_db, args.respaldo, args.sobrescribir_respaldo), ensure_ascii=False, indent=2))
        except (OSError, sqlite3.Error, ValueError) as error:
            parser.error(str(error))
        return
    if args.restaurar_respaldo:
        try:
            print(json.dumps(restaurar_respaldo(args.restaurar_respaldo, ruta_db), ensure_ascii=False, indent=2))
        except (OSError, sqlite3.Error, ValueError) as error:
            parser.error(str(error))
        return
    ruta_db.parent.mkdir(parents=True, exist_ok=True)
    with crear_servidor(str(ruta_db), args.puerto, host=args.host) as servidor:
        puerto = servidor.server_port
        ips_lan = direcciones_lan() if args.host == "0.0.0.0" else []
        if args.puerto_archivo:
            contenido_puerto = "\n".join([str(puerto), *ips_lan])
            Path(args.puerto_archivo).write_text(contenido_puerto, encoding="ascii")
        if sys.stdout is not None:
            print(f"Bitácora en http://127.0.0.1:{puerto}", flush=True)
        if args.host == "0.0.0.0":
            if sys.stdout is not None:
                if ips_lan:
                    for direccion in ips_lan:
                        print(f"Acceso en la red local: http://{direccion}:{puerto}", flush=True)
                else:
                    print("Busca la dirección IPv4 de este equipo para abrirlo desde otro dispositivo.", flush=True)
                print("Aviso: este modo no tiene autenticación; úsalo solo en una red de confianza.", flush=True)
        try:
            servidor.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
