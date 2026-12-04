import argparse
import http.client
import json
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen
from uuid import uuid4

from .modelo import ESTADOS, INCIDENCIAS, guardar, transaccion, validar_incidencia

ESQUEMA = INCIDENCIAS + """
CREATE TABLE IF NOT EXISTS pendientes (
    orden INTEGER PRIMARY KEY,
    incidencia_id TEXT NOT NULL,
    cambio TEXT NOT NULL,
    conflicto TEXT
);
"""


def editar(ruta, titulo, descripcion="", estado="abierta", incidencia_id=None):
    validar_incidencia(titulo, descripcion, estado)
    with transaccion(ruta, ESQUEMA) as db:
        version = 0
        if incidencia_id:
            fila = db.execute("SELECT version FROM incidencias WHERE id = ?", (incidencia_id,)).fetchone()
            if fila is None:
                raise ValueError("Incidencia desconocida en este cliente")
            version = fila["version"]
        else:
            incidencia_id = str(uuid4())

        incidencia = dict(id=incidencia_id, titulo=titulo, descripcion=descripcion,
                          estado=estado, version=version + 1)
        cambio = {campo: valor for campo, valor in incidencia.items() if campo != "version"}
        cambio.update(operacion=str(uuid4()), version_base=version)
        if len(json.dumps(cambio).encode()) > 65536:
            raise ValueError("El cambio supera el límite de 65536 bytes")
        guardar(db, incidencia)
        db.execute("INSERT INTO pendientes (incidencia_id, cambio) VALUES (?, ?)",
                   (incidencia_id, json.dumps(cambio)))
        return incidencia


def consultar(ruta):
    with transaccion(ruta, ESQUEMA) as db:
        return {
            "incidencias": [dict(fila) for fila in db.execute("SELECT * FROM incidencias ORDER BY id")],
            "pendientes": [
                {"cambio": json.loads(fila["cambio"]),
                 "conflicto": json.loads(fila["conflicto"]) if fila["conflicto"] else None}
                for fila in db.execute("SELECT * FROM pendientes ORDER BY orden")
            ],
        }


def pedir(url, cambio=None):
    datos = json.dumps(cambio).encode() if cambio is not None else None
    solicitud = Request(url, datos, {"Content-Type": "application/json"})
    with urlopen(solicitud, timeout=2) as respuesta:
        return json.load(respuesta)


def sincronizar(ruta, url):
    url = url.rstrip("/")
    try:
        while True:
            # Serializa los envíos incluso si hay dos procesos usando el mismo archivo local.
            with transaccion(ruta, ESQUEMA) as db:
                fila = db.execute("""
                    SELECT p.* FROM pendientes p
                    WHERE NOT EXISTS (
                        SELECT 1 FROM pendientes c
                        WHERE c.incidencia_id = p.incidencia_id AND c.conflicto IS NOT NULL
                    )
                    ORDER BY p.orden LIMIT 1
                """).fetchone()
                if fila is None:
                    for remota in pedir(url + "/incidencias"):
                        pendiente = db.execute(
                            "SELECT 1 FROM pendientes WHERE incidencia_id = ?", (remota["id"],)
                        ).fetchone()
                        if pendiente is None:
                            guardar(db, remota)
                    return ("conflicto" if db.execute("SELECT 1 FROM pendientes LIMIT 1").fetchone()
                            else "sincronizado")

                try:
                    pedir(url + "/cambios", json.loads(fila["cambio"]))
                except HTTPError as error:
                    with error:
                        if error.code == 409:
                            db.execute("UPDATE pendientes SET conflicto = ? WHERE orden = ?",
                                       (json.dumps(json.load(error)), fila["orden"]))
                            continue
                        return f"error HTTP {error.code}"
                db.execute("DELETE FROM pendientes WHERE orden = ?", (fila["orden"],))
    except HTTPError as error:
        with error:
            return f"error HTTP {error.code}"
    except (URLError, OSError, http.client.HTTPException):
        return "sin conexión"


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--db", default="cliente.sqlite")
    comandos = parser.add_subparsers(dest="comando", required=True)
    editor = comandos.add_parser("guardar")
    editor.add_argument("titulo")
    editor.add_argument("--id")
    editor.add_argument("--descripcion", default="")
    editor.add_argument("--estado", choices=ESTADOS, default="abierta")
    comandos.add_parser("listar")
    sync = comandos.add_parser("sincronizar")
    sync.add_argument("--url", default="http://127.0.0.1:8000")
    args = parser.parse_args()
    try:
        if args.comando == "guardar":
            resultado = editar(args.db, args.titulo, args.descripcion, args.estado, args.id)
        elif args.comando == "listar":
            resultado = consultar(args.db)
        else:
            resultado = {"estado": sincronizar(args.db, args.url)}
        print(json.dumps(resultado, ensure_ascii=False, indent=2))
    except ValueError as error:
        parser.error(str(error))


if __name__ == "__main__":
    main()
