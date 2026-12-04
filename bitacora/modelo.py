import sqlite3
from contextlib import contextmanager
from uuid import UUID

ESTADOS = ("abierta", "en_curso", "cerrada")


def validar_incidencia(titulo, descripcion, estado):
    if not isinstance(titulo, str) or not titulo.strip():
        raise ValueError("El título es obligatorio")
    if not isinstance(descripcion, str) or estado not in ESTADOS:
        raise ValueError("Descripción o estado inválido")


def validar_cambio(cambio):
    if not isinstance(cambio, dict) or set(cambio) != {
        "operacion", "id", "titulo", "descripcion", "estado", "version_base"
    }:
        raise ValueError("Formato de cambio inválido")
    for campo in ("operacion", "id"):
        valor = cambio[campo]
        if not isinstance(valor, str) or str(UUID(valor)) != valor:
            raise ValueError(f"{campo} debe ser un UUID canónico")
    base = cambio["version_base"]
    if type(base) is not int or not 0 <= base < 2**63 - 1:
        raise ValueError("Versión base inválida")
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
