import argparse
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from .modelo import INCIDENCIAS, guardar, transaccion, validar_cambio

ESQUEMA = INCIDENCIAS + """
CREATE TABLE IF NOT EXISTS operaciones (
    id TEXT PRIMARY KEY, cambio TEXT NOT NULL, respuesta TEXT NOT NULL
);
"""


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

        incidencia = {campo: cambio[campo] for campo in ("id", "titulo", "descripcion", "estado")}
        incidencia["version"] = version + 1
        guardar(db, incidencia)
        db.execute("INSERT INTO operaciones VALUES (?, ?, ?)",
                   (cambio["operacion"], contenido, json.dumps(incidencia)))
        return 200, incidencia


class API(BaseHTTPRequestHandler):
    def responder(self, estado, contenido):
        datos = json.dumps(contenido).encode()
        self.send_response(estado)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(datos)))
        self.end_headers()
        self.wfile.write(datos)

    def do_GET(self):
        if self.path != "/incidencias":
            self.responder(404, {"error": "ruta_desconocida"})
            return
        with transaccion(self.server.ruta, ESQUEMA) as db:
            filas = [dict(fila) for fila in db.execute("SELECT * FROM incidencias ORDER BY id")]
        self.responder(200, filas)

    def do_POST(self):
        if self.path != "/cambios":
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


def crear_servidor(ruta, puerto=8000, manejador=API):
    servidor = ThreadingHTTPServer(("127.0.0.1", puerto), manejador)
    servidor.ruta = ruta
    return servidor


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--db", default="servidor.sqlite")
    parser.add_argument("--puerto", type=int, default=8000)
    args = parser.parse_args()
    with crear_servidor(args.db, args.puerto) as servidor:
        print(f"API en http://127.0.0.1:{servidor.server_port}", flush=True)
        try:
            servidor.serve_forever()
        except KeyboardInterrupt:
            pass
