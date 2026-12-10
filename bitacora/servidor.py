import argparse
import ipaddress
import json
import os
import socket
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from .modelo import INCIDENCIAS, guardar, transaccion, validar_cambio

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
    "/service-worker.js": ("service-worker.js", "text/javascript; charset=utf-8"),
}
ORIGENES_TAURI = {"http://tauri.localhost", "https://tauri.localhost", "tauri://localhost"}
MAX_EVENTOS = 10000


def registrar_evento(db, incidencia_id, incidencia):
    db.execute("INSERT INTO eventos (incidencia_id, incidencia) VALUES (?, ?)",
               (incidencia_id, json.dumps(incidencia) if incidencia else None))
    db.execute("DELETE FROM eventos WHERE cursor <= "
               "(SELECT COALESCE(MAX(cursor), 0) - ? FROM eventos)", (MAX_EVENTOS,))


def aplicar(ruta, cambio):
    validar_cambio(cambio)
    contenido = json.dumps(cambio, sort_keys=True)
    with transaccion(ruta, ESQUEMA) as db:
        anterior = db.execute(
            "SELECT cambio, respuesta FROM operaciones WHERE id = ?", (cambio["operacion"],)
        ).fetchone()
        if anterior:
            if anterior["cambio"] != contenido:
                return 409, {"error": "operacion_reutilizada"}
            return 200, json.loads(anterior["respuesta"])

        actual = db.execute(
            "SELECT * FROM incidencias WHERE id = ?", (cambio["id"],)
        ).fetchone()
        version = actual["version"] if actual else 0
        if version != cambio["version_base"]:
            return 409, {"error": "conflicto_de_version", "actual": dict(actual) if actual else None}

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
        if self.headers.get("Access-Control-Request-Private-Network") == "true":
            self.send_header("Access-Control-Allow-Private-Network", "true")
        return True

    def responder(self, estado, contenido):
        datos = json.dumps(contenido).encode()
        self.send_response(estado)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(datos)))
        self.permitir_origen_tauri()
        self.end_headers()
        self.wfile.write(datos)

    def do_GET(self):
        partes = urlsplit(self.path)
        ruta = partes.path
        if ruta in ARCHIVOS_WEB:
            archivo, tipo = ARCHIVOS_WEB[ruta]
            datos = (WEB / archivo).read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", tipo)
            self.send_header("Content-Length", str(len(datos)))
            self.send_header("Cache-Control", "no-cache")
            self.end_headers()
            self.wfile.write(datos)
            return
        if ruta == "/eventos":
            parametros = parse_qs(partes.query)
            if parametros.get("solo_cursor") == ["1"]:
                with transaccion(self.server.ruta, ESQUEMA) as db:
                    cursor = db.execute("SELECT COALESCE(MAX(cursor), 0) FROM eventos").fetchone()[0]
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
            with transaccion(self.server.ruta, ESQUEMA) as db:
                cursor = db.execute("SELECT COALESCE(MAX(cursor), 0) FROM eventos").fetchone()[0]
                minimo = db.execute("SELECT MIN(cursor) FROM eventos").fetchone()[0]
                if desde > cursor or (minimo is not None and desde < minimo - 1):
                    self.responder(409, {"error": "cursor_fuera_de_rango"})
                    return
                filas = db.execute(
                    "SELECT cursor, incidencia_id, incidencia FROM eventos "
                    "WHERE cursor > ? AND cursor <= ? ORDER BY cursor LIMIT ?",
                    (desde, cursor, limite),
                ).fetchall()
            eventos = [{
                "cursor": fila["cursor"],
                "id": fila["incidencia_id"],
                "incidencia": json.loads(fila["incidencia"]) if fila["incidencia"] else None,
            } for fila in filas]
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
        with transaccion(self.server.ruta, ESQUEMA) as db:
            filas = [dict(fila) for fila in db.execute("SELECT * FROM incidencias ORDER BY id")]
        self.responder(200, filas)

    def do_POST(self):
        if urlsplit(self.path).path != "/cambios":
            self.responder(404, {"error": "ruta_desconocida"})
            return
        try:
            longitud = int(self.headers.get("Content-Length", 0))
            if not 0 < longitud <= 65536:
                raise ValueError("El cuerpo debe ocupar entre 1 y 65536 bytes")
            estado, contenido = aplicar(self.server.ruta, json.loads(self.rfile.read(longitud)))
        except ValueError as error:
            estado, contenido = 400, {"error": str(error)}
        self.responder(estado, contenido)

    def do_OPTIONS(self):
        if urlsplit(self.path).path not in {"/incidencias", "/cambios", "/eventos"}:
            self.responder(404, {"error": "ruta_desconocida"})
            return
        self.send_response(204 if self.headers.get("Origin") in ORIGENES_TAURI else 403)
        permitido = self.permitir_origen_tauri()
        if not permitido:
            self.send_header("Content-Length", "0")
        self.end_headers()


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


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--db", help="Ruta SQLite. Por defecto usa la carpeta de datos de Bitácora.")
    parser.add_argument("--puerto", type=int, default=8000)
    parser.add_argument("--puerto-archivo")
    parser.add_argument(
        "--host", default="127.0.0.1",
        help="Dirección donde escuchar. Usa 0.0.0.0 para permitir acceso desde la red local.",
    )
    args = parser.parse_args()
    ruta_db = Path(args.db) if args.db else directorio_datos() / "servidor.sqlite"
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
