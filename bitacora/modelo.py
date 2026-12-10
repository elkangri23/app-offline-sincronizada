import sqlite3
from contextlib import contextmanager
from uuid import UUID

ESTADOS = ("abierta", "en_curso", "cerrada")
MAX_TITULO = 160
MAX_DESCRIPCION = 4000


def validar_incidencia(titulo, descripcion, estado):
    if not isinstance(titulo, str) or not titulo.strip():
        raise ValueError("El título es obligatorio")
    if len(titulo) > MAX_TITULO:
        raise ValueError(f"El título no puede superar {MAX_TITULO} caracteres")
    if not isinstance(descripcion, str):
        raise ValueError("La descripción debe ser texto")
    if len(descripcion) > MAX_DESCRIPCION:
        raise ValueError(f"La descripción no puede superar {MAX_DESCRIPCION} caracteres")
    if estado not in ESTADOS:
        raise ValueError("Descripción o estado inválido")


def validar_cambio(cambio):
    campos = {"operacion", "id", "titulo", "descripcion", "estado", "version_base"}
    if not isinstance(cambio, dict) or set(cambio) not in (campos, campos | {"accion"}):
        raise ValueError("Formato de cambio inválido")
    for campo in ("operacion", "id"):
        valor = cambio[campo]
        if not isinstance(valor, str) or str(UUID(valor)) != valor:
            raise ValueError(f"{campo} debe ser un UUID canónico")
    base = cambio["version_base"]
    if type(base) is not int or not 0 <= base < 2**63 - 1:
        raise ValueError("Versión base inválida")
    accion = cambio.get("accion", "guardar")
    if not isinstance(accion, str) or accion not in {"guardar", "eliminar"}:
        raise ValueError("Acción inválida")
    validar_incidencia(cambio["titulo"], cambio["descripcion"], cambio["estado"])


@contextmanager
def transaccion(ruta, esquema):
    db = sqlite3.connect(ruta)
    db.row_factory = sqlite3.Row
    try:
        db.executescript(esquema)
        db.execute("BEGIN IMMEDIATE")
        yield db
        db.commit()
    finally:
        db.close()


INCIDENCIAS = """
CREATE TABLE IF NOT EXISTS incidencias (
    id TEXT PRIMARY KEY,
    titulo TEXT NOT NULL,
    descripcion TEXT NOT NULL,
    estado TEXT NOT NULL,
    version INTEGER NOT NULL
);
"""


def guardar(db, incidencia):
    db.execute("""
        INSERT INTO incidencias VALUES (:id, :titulo, :descripcion, :estado, :version)
        ON CONFLICT(id) DO UPDATE SET titulo=excluded.titulo,
            descripcion=excluded.descripcion, estado=excluded.estado, version=excluded.version
    """, incidencia)
