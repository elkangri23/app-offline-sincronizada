import argparse
import csv
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
import http.client
import ipaddress
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import time
import unicodedata
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import Request, urlopen
from uuid import UUID, uuid4

from .modelo import ESTADOS, INCIDENCIAS, guardar, transaccion, validar_cambio, validar_incidencia

ESQUEMA = INCIDENCIAS + """
CREATE TABLE IF NOT EXISTS pendientes (
    orden INTEGER PRIMARY KEY,
    incidencia_id TEXT NOT NULL,
    cambio TEXT NOT NULL,
    conflicto TEXT
);
CREATE TABLE IF NOT EXISTS estado_sincronizacion (
    clave TEXT PRIMARY KEY, valor TEXT NOT NULL
);
"""
ESTADOS_SINCRONIZACION = ("sincronizada", "pendiente", "conflicto", "eliminando")
ETIQUETAS_ESTADO = {"abierta": "Abierta", "en_curso": "En curso", "cerrada": "Cerrada"}
TIEMPO_ESPERA_HTTP = 10
HTTP_REINTENTABLES = frozenset({408, 429, 500, 502, 503, 504})
AYUDA_BUSQUEDA = (
    "Busca en IDs, textos locales y la versión del servidor en conflictos; "
    "ignora mayúsculas y acentos, pero distingue ñ de n."
)


def normalizar_busqueda(texto):
    descompuesto = unicodedata.normalize("NFD", str(texto).casefold())
    caracteres = []
    for caracter in descompuesto:
        if unicodedata.category(caracter) == "Mn":
            if caracter == "\u0303" and caracteres and caracteres[-1] == "n":
                caracteres[-1] = "ñ"
            continue
        caracteres.append(caracter)
    return "".join(caracteres)


def clave_orden_titulo(titulo):
    # En el alfabeto español, ñ va después de n y antes de o.
    return normalizar_busqueda(titulo).replace("ñ", "n~")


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
        validar_cambio(cambio)
        if len(json.dumps(cambio).encode()) > 65536:
            raise ValueError("El cambio supera el límite de 65536 bytes")
        guardar(db, incidencia)
        db.execute("INSERT INTO pendientes (incidencia_id, cambio) VALUES (?, ?)",
                   (incidencia_id, json.dumps(cambio)))
        return incidencia


def clasificar_sincronizacion(incidencia, pendientes):
    if any(fila["conflicto"] for fila in pendientes):
        return "conflicto"
    if (incidencia and incidencia.get("eliminando")) or any(
        fila["cambio"].get("accion") == "eliminar" for fila in pendientes
    ):
        return "eliminando"
    return "pendiente" if pendientes else "sincronizada"


def ordenar_incidencias(incidencias, orden):
    if orden == "titulo":
        return sorted(incidencias, key=lambda item: (clave_orden_titulo(item["titulo"]), item["id"]))
    if orden == "titulo-desc":
        por_id = sorted(incidencias, key=lambda item: item["id"])
        return sorted(por_id, key=lambda item: clave_orden_titulo(item["titulo"]), reverse=True)
    if orden == "estado":
        return sorted(incidencias, key=lambda item: (
            normalizar_busqueda(ETIQUETAS_ESTADO[item["estado"]]),
            clave_orden_titulo(item["titulo"]), item["id"],
        ))
    return sorted(incidencias, key=lambda item: item["id"])


def consultar(ruta, buscar=None, estado=None, sincronizacion=None, orden="id"):
    with transaccion(ruta, ESQUEMA, solo_lectura=True) as db:
        incidencias = [dict(fila) for fila in db.execute("SELECT * FROM incidencias ORDER BY id")]
        pendientes = [
            {
                "cambio": json.loads(fila["cambio"]),
                "conflicto": json.loads(fila["conflicto"]) if fila["conflicto"] else None,
            }
            for fila in db.execute("SELECT * FROM pendientes ORDER BY orden")
        ]

    criterio = normalizar_busqueda(buscar.strip()) if buscar else ""
    if not criterio and estado is None and sincronizacion is None:
        return {"incidencias": ordenar_incidencias(incidencias, orden), "pendientes": pendientes}

    por_id = {incidencia["id"]: incidencia for incidencia in incidencias}
    pendientes_por_id = {}
    for fila in pendientes:
        pendientes_por_id.setdefault(fila["cambio"]["id"], []).append(fila)

    ids = set(por_id) | set(pendientes_por_id)
    seleccionados = set()
    for incidencia_id in ids:
        cambios = pendientes_por_id.get(incidencia_id, [])
        incidencia_local = por_id.get(incidencia_id)
        if incidencia_local is not None:
            candidatos = [incidencia_local]
        elif cambios:
            candidatos = [cambios[-1]["cambio"]]
        else:
            candidatos = []
        candidatos_busqueda = candidatos + [
            fila["conflicto"]["actual"] for fila in cambios
            if fila["conflicto"] and fila["conflicto"].get("actual")
        ]
        if sincronizacion and clasificar_sincronizacion(
            por_id.get(incidencia_id), cambios,
        ) != sincronizacion:
            continue
        coincide_busqueda = not criterio or any(
            criterio in normalizar_busqueda(
                f"{incidencia_id} {item.get('titulo', '')} {item.get('descripcion', '')}"
            )
            for item in candidatos_busqueda
        )
        coincide_estado = estado is None or any(
            item.get("estado") == estado for item in candidatos
        )
        if coincide_busqueda and coincide_estado:
            seleccionados.add(incidencia_id)

    return {
        "incidencias": ordenar_incidencias(
            [item for item in incidencias if item["id"] in seleccionados], orden,
        ),
        "pendientes": [fila for fila in pendientes if fila["cambio"]["id"] in seleccionados],
    }


def exportar_respaldo(ruta, destino):
    with transaccion(ruta, ESQUEMA, solo_lectura=True) as db:
        respaldo = {
            "formato": "bitacora-respaldo",
            "version": 1,
            "generado": datetime.now(timezone.utc).isoformat(),
            "incidencias": [],
            "pendientes": [
                {
                    "orden": fila["orden"],
                    "cambio": json.loads(fila["cambio"]),
                    "conflicto": json.loads(fila["conflicto"]) if fila["conflicto"] else None,
                }
                for fila in db.execute("SELECT * FROM pendientes ORDER BY orden")
            ],
        }
        respaldo["incidencias"] = [dict(fila) for fila in db.execute(
            "SELECT * FROM incidencias ORDER BY id"
        )]
        ids = {incidencia["id"] for incidencia in respaldo["incidencias"]}
        for fila in respaldo["pendientes"]:
            cambio = fila["cambio"]
            if cambio.get("accion") == "eliminar" and cambio["id"] not in ids:
                respaldo["incidencias"].append({
                    "id": cambio["id"],
                    "titulo": cambio["titulo"],
                    "descripcion": cambio["descripcion"],
                    "estado": cambio["estado"],
                    "version": cambio["version_base"] + 1,
                    "eliminando": True,
                })
                ids.add(cambio["id"])

    destino = Path(destino)
    if destino.resolve() == Path(ruta).resolve():
        raise ValueError("El archivo de copia debe ser distinto de la base de datos local")
    destino.parent.mkdir(parents=True, exist_ok=True)
    temporal = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8", newline="\n", dir=destino.parent,
            prefix=f".{destino.name}.", suffix=".tmp", delete=False,
        ) as archivo:
            temporal = Path(archivo.name)
            json.dump(respaldo, archivo, ensure_ascii=False, indent=2)
            archivo.write("\n")
        os.replace(temporal, destino)
    finally:
        if temporal is not None and temporal.exists():
            temporal.unlink()
    return {"archivo": str(destino), "incidencias": len(respaldo["incidencias"]),
            "pendientes": len(respaldo["pendientes"])}


def exportar_csv(ruta, destino, buscar=None, estado=None, sincronizacion=None, orden="id"):
    datos = consultar(ruta, buscar, estado, sincronizacion, orden)
    por_id = {incidencia["id"]: incidencia for incidencia in datos["incidencias"]}
    cambios_por_id = {}
    for fila in datos["pendientes"]:
        cambios_por_id.setdefault(fila["cambio"]["id"], []).append(fila)

    filas = []
    versiones_remotas = {}
    conflictos_por_id = {}
    for incidencia_id in dict.fromkeys([*por_id, *cambios_por_id]):
        incidencia = por_id.get(incidencia_id)
        cambios = cambios_por_id.get(incidencia_id, [])
        conflictos_por_id[incidencia_id] = next((
            fila["conflicto"] for fila in cambios if fila["conflicto"]
        ), None)
        versiones_remotas[incidencia_id] = next((
            fila["conflicto"]["actual"] for fila in cambios
            if fila["conflicto"] and fila["conflicto"].get("actual")
        ), None)
        if incidencia is None:
            cambio = cambios[-1]["cambio"]
            incidencia = {
                "id": incidencia_id,
                "titulo": cambio["titulo"],
                "descripcion": cambio["descripcion"],
                "estado": cambio["estado"],
                "version": cambio["version_base"] + 1,
            }
        estado_sync = {
            "conflicto": "Conflicto",
            "eliminando": "Eliminación pendiente",
            "pendiente": "Pendiente de sincronizar",
            "sincronizada": "Sincronizada",
        }[clasificar_sincronizacion(incidencia, cambios)]
        filas.append((incidencia, estado_sync))

    sincronizacion_por_id = {incidencia["id"]: estado_sync for incidencia, estado_sync in filas}
    filas = [
        (incidencia, sincronizacion_por_id[incidencia["id"]])
        for incidencia in ordenar_incidencias([incidencia for incidencia, _ in filas], orden)
    ]

    destino = Path(destino)
    if destino.resolve() == Path(ruta).resolve():
        raise ValueError("El archivo CSV debe ser distinto de la base de datos local")
    destino.parent.mkdir(parents=True, exist_ok=True)
    temporal = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8-sig", newline="", dir=destino.parent,
            prefix=f".{destino.name}.", suffix=".tmp", delete=False,
        ) as archivo:
            temporal = Path(archivo.name)
            escritor = csv.writer(archivo, lineterminator="\r\n")
            escritor.writerow((
                "ID", "Título", "Descripción", "Estado", "Versión", "Sincronización",
                "Registro en servidor", "Título del servidor", "Descripción del servidor",
                "Estado del servidor", "Versión del servidor",
            ))
            for incidencia, estado_sync in filas:
                remota = versiones_remotas.get(incidencia["id"])
                conflicto = conflictos_por_id.get(incidencia["id"])
                if conflicto is None:
                    registro_remoto = ""
                elif "actual" not in conflicto:
                    registro_remoto = "Desconocido"
                else:
                    registro_remoto = "Disponible" if remota else "Eliminado"
                valores = (
                    incidencia["id"], incidencia["titulo"], incidencia["descripcion"],
                    dict(abierta="Abierta", en_curso="En curso", cerrada="Cerrada")[incidencia["estado"]],
                    incidencia["version"], estado_sync,
                    registro_remoto,
                    remota["titulo"] if remota else "",
                    remota["descripcion"] if remota else "",
                    dict(abierta="Abierta", en_curso="En curso", cerrada="Cerrada")[remota["estado"]]
                    if remota else "",
                    remota["version"] if remota else "",
                )
                escritor.writerow([
                    f"'{valor}" if isinstance(valor, str)
                    and valor.lstrip().startswith(("=", "+", "-", "@")) else valor
                    for valor in valores
                ])
        os.replace(temporal, destino)
    finally:
        if temporal is not None and temporal.exists():
            temporal.unlink()
    conflictos_exportados = sum(
        bool(conflictos_por_id.get(incidencia["id"])) for incidencia, _ in filas
    )
    return {
        "archivo": str(destino),
        "incidencias": len(filas),
        "conflictos": conflictos_exportados,
    }


def validar_respaldo_cli(datos):
    if (not isinstance(datos, dict)
            or not isinstance(datos.get("formato"), str)
            or datos["formato"] not in {"bitacora-respaldo", "bitacora-cli-respaldo"}
            or type(datos.get("version")) is not int or datos["version"] != 1
            or not isinstance(datos.get("incidencias"), list)
            or not isinstance(datos.get("pendientes"), list)
            or ("estado_sincronizacion" in datos
                and not isinstance(datos["estado_sincronizacion"], list))):
        raise ValueError("El archivo no es una copia de Bitácora compatible")

    ids = set()
    for incidencia in datos["incidencias"]:
        if not isinstance(incidencia, dict):
            raise ValueError("El respaldo contiene una incidencia inválida")
        try:
            if str(UUID(incidencia.get("id", ""))) != incidencia["id"]:
                raise ValueError
            validar_incidencia(incidencia.get("titulo"), incidencia.get("descripcion"),
                               incidencia.get("estado"))
        except (ValueError, TypeError, KeyError) as error:
            raise ValueError("El respaldo contiene una incidencia inválida") from error
        if (type(incidencia.get("version")) is not int
                or not 0 <= incidencia["version"] < 2**63):
            raise ValueError("El respaldo contiene una versión de incidencia inválida")
        if "eliminando" in incidencia and type(incidencia["eliminando"]) is not bool:
            raise ValueError("El respaldo contiene un indicador de eliminación inválido")
        if incidencia["id"] in ids:
            raise ValueError("El respaldo contiene IDs de incidencia duplicados")
        ids.add(incidencia["id"])

    ordenes, operaciones = set(), set()
    for fila in datos["pendientes"]:
        if (not isinstance(fila, dict) or type(fila.get("orden")) is not int
                or not 1 <= fila["orden"] < 2**63):
            raise ValueError("El respaldo contiene una cola de cambios inválida")
        cambio = fila.get("cambio")
        try:
            validar_cambio(cambio)
        except (ValueError, TypeError, KeyError) as error:
            raise ValueError("El respaldo contiene una operación inválida") from error
        if fila.get("incidencia_id", cambio["id"]) != cambio["id"]:
            raise ValueError("La cola contiene un ID de incidencia incoherente")
        if cambio.get("accion") != "eliminar" and cambio["id"] not in ids:
            raise ValueError("Una operación pendiente no tiene incidencia local")
        if fila["orden"] in ordenes or cambio["operacion"] in operaciones:
            raise ValueError("El respaldo contiene órdenes u operaciones duplicadas")
        ordenes.add(fila["orden"])
        operaciones.add(cambio["operacion"])
        conflicto = fila.get("conflicto")
        if conflicto is not None:
            if (not isinstance(conflicto, dict) or not isinstance(conflicto.get("error"), str)
                    or (conflicto.get("actual") is not None
                        and not isinstance(conflicto["actual"], dict))):
                raise ValueError("El respaldo contiene un conflicto inválido")
            actual = conflicto.get("actual")
            if actual is not None:
                try:
                    if str(UUID(actual.get("id", ""))) != actual["id"]:
                        raise ValueError
                    validar_incidencia(actual.get("titulo"), actual.get("descripcion"),
                                       actual.get("estado"))
                except (ValueError, TypeError, KeyError) as error:
                    raise ValueError("El respaldo contiene una versión remota inválida") from error
                if (type(actual.get("version")) is not int
                        or not 0 <= actual["version"] < 2**63):
                    raise ValueError("El respaldo contiene una versión remota inválida")
                if actual["id"] != cambio["id"]:
                    raise ValueError("El conflicto no corresponde a la incidencia de la operación")

    eliminaciones = {
        fila["cambio"]["id"] for fila in datos["pendientes"]
        if fila["cambio"].get("accion") == "eliminar"
    }
    if any(incidencia.get("eliminando") and incidencia["id"] not in eliminaciones
           for incidencia in datos["incidencias"]):
        raise ValueError("Una incidencia marcada para eliminar no tiene una operación pendiente")

    claves = set()
    for fila in datos.get("estado_sincronizacion", []):
        if (not isinstance(fila, dict) or not isinstance(fila.get("clave"), str)
                or not isinstance(fila.get("valor"), str) or fila["clave"] in claves):
            raise ValueError("El respaldo contiene metadatos de sincronización inválidos")
        claves.add(fila["clave"])
        if fila["clave"] == "cursor":
            try:
                cursor = int(fila["valor"])
            except ValueError as error:
                raise ValueError("El cursor de sincronización del respaldo es inválido") from error
            if not 0 <= cursor < 2**63:
                raise ValueError("El cursor de sincronización del respaldo es inválido")
    return datos


def restaurar_respaldo(ruta, origen):
    ruta = Path(ruta)
    origen = Path(origen)
    misma_ruta = ruta.resolve() == origen.resolve()
    mismo_archivo = ruta.exists() and origen.exists() and os.path.samefile(ruta, origen)
    if misma_ruta or mismo_archivo:
        raise ValueError("El archivo de respaldo debe ser distinto de la base de datos local")
    try:
        datos = validar_respaldo_cli(json.loads(origen.read_text(encoding="utf-8")))
    except RecursionError as error:
        raise ValueError("El archivo de respaldo tiene una estructura demasiado anidada") from error
    except (json.JSONDecodeError, UnicodeDecodeError) as error:
        raise ValueError("El archivo no contiene UTF-8 con JSON válido") from error

    with transaccion(ruta, ESQUEMA) as db:
        db.execute("DELETE FROM incidencias")
        db.execute("DELETE FROM pendientes")
        db.execute("DELETE FROM estado_sincronizacion")
        eliminaciones = {
            fila["cambio"]["id"] for fila in datos["pendientes"]
            if fila["cambio"].get("accion") == "eliminar"
        }
        for incidencia in datos["incidencias"]:
            if not incidencia.get("eliminando") and incidencia["id"] not in eliminaciones:
                guardar(db, incidencia)
        for fila in datos["pendientes"]:
            db.execute(
                "INSERT INTO pendientes (orden, incidencia_id, cambio, conflicto) VALUES (?, ?, ?, ?)",
                (fila["orden"], fila.get("incidencia_id", fila["cambio"]["id"]),
                 json.dumps(fila["cambio"]),
                 json.dumps(fila["conflicto"]) if fila.get("conflicto") is not None else None),
            )
    return {"restaurado": True, "incidencias": len(datos["incidencias"]),
            "pendientes": len(datos["pendientes"])}


def eliminar(ruta, incidencia_id):
    with transaccion(ruta, ESQUEMA) as db:
        fila = db.execute("SELECT * FROM incidencias WHERE id = ?", (incidencia_id,)).fetchone()
        if fila is None:
            raise ValueError("Incidencia desconocida en este cliente")
        incidencia = dict(fila)
        cambio = {campo: incidencia[campo] for campo in ("id", "titulo", "descripcion", "estado")}
        cambio.update(operacion=str(uuid4()), version_base=incidencia["version"], accion="eliminar")
        validar_cambio(cambio)
        if len(json.dumps(cambio).encode()) > 65536:
            raise ValueError("El cambio supera el límite de 65536 bytes")
        db.execute("DELETE FROM incidencias WHERE id = ?", (incidencia_id,))
        db.execute("INSERT INTO pendientes (incidencia_id, cambio) VALUES (?, ?)",
                   (incidencia_id, json.dumps(cambio)))
        return {"id": incidencia_id, "eliminada": True}


def resolver(ruta, incidencia_id, opcion, titulo=None, descripcion=None, estado=None):
    if opcion not in {"servidor", "local", "combinar"}:
        raise ValueError("La resolución debe ser 'servidor', 'local' o 'combinar'")
    if opcion != "combinar" and any(valor is not None for valor in (titulo, descripcion, estado)):
        raise ValueError("Los campos solo se pueden cambiar con --usar combinar")
    with transaccion(ruta, ESQUEMA) as db:
        filas = db.execute(
            "SELECT * FROM pendientes WHERE incidencia_id = ? ORDER BY orden", (incidencia_id,)
        ).fetchall()
        fila_conflicto = next((fila for fila in filas if fila["conflicto"]), None)
        if fila_conflicto is None:
            raise ValueError("Esta incidencia no tiene un conflicto pendiente")
        conflicto = json.loads(fila_conflicto["conflicto"])
        remoto = conflicto.get("actual")
        local_fila = db.execute(
            "SELECT * FROM incidencias WHERE id = ?", (incidencia_id,)
        ).fetchone()
        cambios = [json.loads(fila["cambio"]) for fila in filas]
        es_eliminacion = any(cambio.get("accion") == "eliminar" for cambio in cambios)

        if opcion == "combinar":
            if es_eliminacion:
                raise ValueError("No se pueden combinar campos de una eliminación pendiente")
            if local_fila is None:
                raise ValueError("No existe una versión local que se pueda combinar")
            combinada = dict(local_fila)
            combinada["titulo"] = titulo if titulo is not None else combinada["titulo"]
            combinada["descripcion"] = descripcion if descripcion is not None else combinada["descripcion"]
            combinada["estado"] = estado if estado is not None else combinada["estado"]
            validar_incidencia(combinada["titulo"], combinada["descripcion"], combinada["estado"])

        db.execute("DELETE FROM pendientes WHERE incidencia_id = ?", (incidencia_id,))
        if opcion == "servidor":
            if remoto:
                guardar(db, remoto)
            else:
                db.execute("DELETE FROM incidencias WHERE id = ?", (incidencia_id,))
            return {"id": incidencia_id, "resolucion": "servidor"}

        if es_eliminacion:
            db.execute("DELETE FROM incidencias WHERE id = ?", (incidencia_id,))
            if remoto is None:
                return {"id": incidencia_id, "resolucion": "local", "estado": "ya_eliminada"}
            plantilla = next(cambio for cambio in reversed(cambios)
                             if cambio.get("accion") == "eliminar")
            nueva = {campo: plantilla[campo] for campo in ("id", "titulo", "descripcion", "estado")}
            nueva.update(operacion=str(uuid4()), version_base=remoto["version"], accion="eliminar")
            validar_cambio(nueva)
            db.execute("INSERT INTO pendientes (incidencia_id, cambio) VALUES (?, ?)",
                       (incidencia_id, json.dumps(nueva)))
            return {"id": incidencia_id, "resolucion": "local", "pendiente": "eliminar"}

        if local_fila is None:
            raise ValueError("No existe una versión local que se pueda conservar")
        local = combinada if opcion == "combinar" else dict(local_fila)
        version = remoto["version"] if remoto else 0
        nueva = {campo: local[campo] for campo in ("id", "titulo", "descripcion", "estado")}
        nueva.update(operacion=str(uuid4()), version_base=version)
        validar_cambio(nueva)
        local["version"] = version + 1
        guardar(db, local)
        db.execute("INSERT INTO pendientes (incidencia_id, cambio) VALUES (?, ?)",
                   (incidencia_id, json.dumps(nueva)))
        return {"id": incidencia_id, "resolucion": opcion, "pendiente": "publicar"}


def leer_respuesta_json(respuesta):
    try:
        return json.load(respuesta)
    except (json.JSONDecodeError, UnicodeDecodeError) as error:
        codigo = getattr(respuesta, "status", getattr(respuesta, "code", None))
        contexto = f" HTTP {codigo}" if codigo is not None else ""
        raise ValueError(f"El servidor devolvió una respuesta JSON inválida{contexto}.") from error


def espera_reintento_http(valor, intento):
    espera_predeterminada = 0.25 * (2 ** intento)
    try:
        espera = float(valor)
    except (TypeError, ValueError):
        try:
            fecha = parsedate_to_datetime(valor)
            if fecha.tzinfo is None:
                fecha = fecha.replace(tzinfo=timezone.utc)
            espera = (fecha - datetime.now(timezone.utc)).total_seconds()
        except (TypeError, ValueError, OverflowError):
            espera = espera_predeterminada
    return max(0.1, min(2, espera))


def pedir(url, cambio=None):
    datos = json.dumps(cambio).encode() if cambio is not None else None
    solicitud = Request(url, datos, {"Content-Type": "application/json"})
    for intento in range(3):
        try:
            with urlopen(solicitud, timeout=TIEMPO_ESPERA_HTTP) as respuesta:
                return leer_respuesta_json(respuesta)
        except HTTPError as error:
            if error.code not in HTTP_REINTENTABLES or intento == 2:
                raise
            espera = espera_reintento_http(error.headers.get("Retry-After"), intento)
            error.close()
            time.sleep(espera)
        except (URLError, OSError, http.client.HTTPException):
            if intento == 2:
                raise
            time.sleep(0.25 * (2 ** intento))


def mensaje_error_http(codigo):
    if codigo in HTTP_REINTENTABLES:
        return (
            f"No se pudo completar la sincronización (HTTP {codigo}); "
            "los datos locales se conservan. Vuelve a intentarlo."
        )
    return f"error HTTP {codigo}"


def normalizar_url_servidor(url):
    error = "La URL debe ser un origen HTTP o HTTPS válido, sin credenciales, ruta, consulta ni fragmento"
    if not isinstance(url, str):
        raise ValueError(error)
    url = url.strip()
    if not url or any(caracter.isspace() or ord(caracter) < 32 for caracter in url):
        raise ValueError(error)
    try:
        destino = urlsplit(url)
        puerto = destino.port
    except ValueError as causa:
        raise ValueError(error) from causa
    if (destino.scheme not in {"http", "https"} or not destino.hostname
            or not validar_nombre_host_url(destino.hostname)
            or destino.username is not None or destino.password is not None
            or "@" in destino.netloc or destino.netloc.endswith(":")
            or "\\" in destino.netloc or "%" in destino.netloc
            or destino.path not in {"", "/"} or destino.query or destino.fragment
            or "?" in url or "#" in url
            or (puerto is not None and not 1 <= puerto <= 65535)):
        raise ValueError(error)
    host = destino.hostname
    if ":" in host:
        host = f"[{ipaddress.IPv6Address(host)}]"
    else:
        punto_final = host.endswith(".")
        nombre = host[:-1] if punto_final else host
        host = nombre.encode("idna").decode("ascii").lower()
        if punto_final:
            host += "."
    puerto_normalizado = destino.port
    if puerto_normalizado in ({80} if destino.scheme == "http" else {443}):
        puerto_normalizado = None
    autoridad = host if puerto_normalizado is None else f"{host}:{puerto_normalizado}"
    return f"{destino.scheme}://{autoridad}"


def validar_nombre_host_url(host):
    if ":" in host:
        if "%" in host:
            return False
        try:
            ipaddress.IPv6Address(host)
        except ValueError:
            return False
        return True
    nombre = host[:-1] if host.endswith(".") else host
    if not nombre:
        return False
    try:
        ascii_host = nombre.encode("idna").decode("ascii")
    except UnicodeError:
        return False
    if len(ascii_host) > 253:
        return False
    for etiqueta in ascii_host.split("."):
        if (not 1 <= len(etiqueta) <= 63
                or not etiqueta[0].isalnum() or not etiqueta[-1].isalnum()
                or not all(caracter.isascii() and (caracter.isalnum() or caracter == "-")
                           for caracter in etiqueta)):
            return False
    return True


def validar_incidencia_remota(incidencia):
    if not isinstance(incidencia, dict):
        raise ValueError("El servidor devolvió una incidencia inválida")
    try:
        if str(UUID(incidencia.get("id", ""))) != incidencia["id"]:
            raise ValueError
        validar_incidencia(incidencia["titulo"], incidencia["descripcion"], incidencia["estado"])
    except (ValueError, TypeError, KeyError) as error:
        raise ValueError("El servidor devolvió una incidencia inválida") from error
    version = incidencia.get("version")
    if type(version) is not int or not 0 <= version < 2**63:
        raise ValueError("El servidor devolvió una versión de incidencia inválida")


def validar_confirmacion_cambio(confirmacion, cambio):
    validar_cambio(cambio)
    if (not isinstance(confirmacion, dict) or confirmacion.get("id") != cambio["id"]
            or type(confirmacion.get("version")) is not int
            or confirmacion["version"] != cambio["version_base"] + 1):
        raise ValueError("El servidor devolvió una confirmación de cambio inválida")
    if cambio.get("accion") == "eliminar":
        if confirmacion.get("eliminada") is not True:
            raise ValueError("El servidor devolvió una confirmación de eliminación inválida")
    else:
        validar_incidencia_remota(confirmacion)


def validar_conflicto_remoto(conflicto, incidencia_id):
    if not isinstance(conflicto, dict) or not isinstance(conflicto.get("error"), str):
        raise ValueError("El servidor devolvió un conflicto inválido")
    actual = conflicto.get("actual")
    if actual is not None:
        validar_incidencia_remota(actual)
        if actual["id"] != incidencia_id:
            raise ValueError("El conflicto no coincide con la incidencia indicada")
    return conflicto


def guardar_instantanea(db, remotas):
    if not isinstance(remotas, list):
        raise ValueError("El servidor devolvió una instantánea de incidencias inválida")
    ids = set()
    for remota in remotas:
        validar_incidencia_remota(remota)
        if remota["id"] in ids:
            raise ValueError("El servidor devolvió incidencias duplicadas en la instantánea")
        ids.add(remota["id"])
    cola = db.execute("SELECT orden, incidencia_id, conflicto FROM pendientes").fetchall()
    ids_pendientes = {fila["incidencia_id"] for fila in cola}
    remotas_por_id = {fila["id"]: fila for fila in remotas}
    ids_remotos = set(remotas_por_id)
    for pendiente in cola:
        if pendiente["conflicto"] is None:
            continue
        conflicto = json.loads(pendiente["conflicto"])
        conflicto["actual"] = remotas_por_id.get(pendiente["incidencia_id"])
        db.execute("UPDATE pendientes SET conflicto = ? WHERE orden = ?",
                   (json.dumps(conflicto), pendiente["orden"]))
    locales = db.execute("SELECT id FROM incidencias").fetchall()
    for local in locales:
        if local["id"] not in ids_remotos and local["id"] not in ids_pendientes:
            db.execute("DELETE FROM incidencias WHERE id = ?", (local["id"],))
    for remota in remotas:
        if remota["id"] not in ids_pendientes:
            guardar(db, remota)


def tomar_instantanea_base(db, url):
    try:
        estado = pedir(url + "/eventos?solo_cursor=1")
    except HTTPError as error:
        with error:
            if error.code == 404:
                return None
            raise
    if (not isinstance(estado, dict) or type(estado.get("cursor")) is not int
            or not 0 <= estado["cursor"] < 2**63):
        raise ValueError("El servidor devolvió un cursor de sincronización inválido")
    remotas = pedir(url + "/incidencias")
    guardar_instantanea(db, remotas)
    cursor = estado["cursor"]
    db.execute("INSERT INTO estado_sincronizacion VALUES ('cursor', ?) "
               "ON CONFLICT(clave) DO UPDATE SET valor=excluded.valor", (str(cursor),))
    return cursor


def sincronizar_eventos(db, url, cursor):
    reiniciado = False
    while True:
        try:
            pagina = pedir(url + f"/eventos?desde={cursor}&limite=500")
        except HTTPError as error:
            with error:
                if error.code == 404:
                    return None
                if error.code == 409:
                    detalle = leer_respuesta_json(error)
                    if isinstance(detalle, dict) and detalle.get("error") == "cursor_fuera_de_rango":
                        nuevo_cursor = tomar_instantanea_base(db, url)
                        if nuevo_cursor is None:
                            return None
                        if reiniciado:
                            return nuevo_cursor
                        cursor = nuevo_cursor
                        reiniciado = True
                        continue
                raise

        if (not isinstance(pagina, dict)
                or not isinstance(pagina.get("eventos"), list)
                or type(pagina.get("siguiente")) is not int
                or type(pagina.get("cursor")) is not int
                or type(pagina.get("completo")) is not bool
                or not 0 <= pagina["siguiente"] < 2**63
                or not 0 <= pagina["cursor"] < 2**63
                or pagina["siguiente"] < cursor
                or pagina["siguiente"] > pagina["cursor"]
                or pagina["completo"] != (pagina["siguiente"] >= pagina["cursor"])
                or (not pagina["eventos"] and pagina["siguiente"] != cursor)
                or (pagina["siguiente"] == cursor and not pagina["completo"])):
            raise ValueError("El servidor devolvió una página de eventos inválida")
        cursor_evento = cursor
        for evento in pagina["eventos"]:
            if (not isinstance(evento, dict) or "incidencia" not in evento
                    or type(evento.get("cursor")) is not int
                    or not 0 <= evento["cursor"] < 2**63
                    or evento["cursor"] <= cursor_evento or evento["cursor"] > pagina["siguiente"]):
                raise ValueError("El servidor devolvió un evento inválido")
            try:
                if str(UUID(evento.get("id", ""))) != evento["id"]:
                    raise ValueError
            except (ValueError, TypeError, KeyError) as error:
                raise ValueError("El servidor devolvió un evento inválido") from error
            if evento.get("incidencia") is not None:
                validar_incidencia_remota(evento["incidencia"])
                if evento["incidencia"]["id"] != evento["id"]:
                    raise ValueError("El evento no coincide con la incidencia indicada")
            cursor_evento = evento["cursor"]
        if pagina["eventos"] and pagina["eventos"][-1]["cursor"] != pagina["siguiente"]:
            raise ValueError("El servidor devolvió un cursor de eventos incoherente")
        for evento in pagina["eventos"]:
            pendientes = db.execute(
                "SELECT orden, conflicto FROM pendientes WHERE incidencia_id = ?",
                (evento["id"],),
            ).fetchall()
            if pendientes:
                for pendiente in pendientes:
                    if pendiente["conflicto"] is None:
                        continue
                    conflicto = json.loads(pendiente["conflicto"])
                    conflicto["actual"] = evento["incidencia"]
                    db.execute(
                        "UPDATE pendientes SET conflicto = ? WHERE orden = ?",
                        (json.dumps(conflicto), pendiente["orden"]),
                    )
                continue
            if evento["incidencia"]:
                guardar(db, evento["incidencia"])
            else:
                db.execute("DELETE FROM incidencias WHERE id = ?", (evento["id"],))
        cursor = pagina["siguiente"]
        db.execute("INSERT INTO estado_sincronizacion VALUES ('cursor', ?) "
                   "ON CONFLICT(clave) DO UPDATE SET valor=excluded.valor", (str(cursor),))
        if pagina["completo"]:
            return cursor


def sincronizar(ruta, url):
    url = normalizar_url_servidor(url)
    cursor_preparado = False
    instantanea_tomada = False
    cursor = None
    try:
        while True:
            # Serializa los envíos incluso si hay dos procesos usando el mismo archivo local.
            with transaccion(ruta, ESQUEMA) as db:
                if not cursor_preparado:
                    guardado = db.execute(
                        "SELECT valor FROM estado_sincronizacion WHERE clave = 'cursor'"
                    ).fetchone()
                    try:
                        cursor = int(guardado["valor"]) if guardado else None
                    except ValueError:
                        cursor = None
                    if cursor is not None and not 0 <= cursor < 2**63:
                        cursor = None
                    if cursor is None:
                        cursor = tomar_instantanea_base(db, url)
                        instantanea_tomada = cursor is not None
                    cursor_preparado = True
                if cursor is None:
                    if not instantanea_tomada:
                        guardar_instantanea(db, pedir(url + "/incidencias"))
                        instantanea_tomada = True
                else:
                    cursor = sincronizar_eventos(db, url, cursor)
                    if cursor is None and not instantanea_tomada:
                        guardar_instantanea(db, pedir(url + "/incidencias"))
                        instantanea_tomada = True
                fila = db.execute("""
                    SELECT p.* FROM pendientes p
                    WHERE NOT EXISTS (
                        SELECT 1 FROM pendientes c
                        WHERE c.incidencia_id = p.incidencia_id AND c.conflicto IS NOT NULL
                    )
                    ORDER BY p.orden LIMIT 1
                """).fetchone()
                if fila is None:
                    return ("conflicto" if db.execute("SELECT 1 FROM pendientes LIMIT 1").fetchone()
                            else "sincronizado")

                try:
                    cambio = json.loads(fila["cambio"])
                    confirmacion = pedir(url + "/cambios", cambio)
                    validar_confirmacion_cambio(confirmacion, cambio)
                except HTTPError as error:
                    with error:
                        if error.code == 409:
                            conflicto = validar_conflicto_remoto(
                                leer_respuesta_json(error), cambio["id"],
                            )
                            db.execute("UPDATE pendientes SET conflicto = ? WHERE orden = ?",
                                       (json.dumps(conflicto), fila["orden"]))
                            continue
                        return mensaje_error_http(error.code)
                db.execute("DELETE FROM pendientes WHERE orden = ?", (fila["orden"],))
    except HTTPError as error:
        with error:
            return mensaje_error_http(error.code)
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
    borrador = comandos.add_parser("eliminar")
    borrador.add_argument("id")
    resolutor = comandos.add_parser("resolver")
    resolutor.add_argument("id")
    resolutor.add_argument("--usar", choices=("servidor", "local", "combinar"), required=True)
    resolutor.add_argument("--titulo")
    resolutor.add_argument("--descripcion")
    resolutor.add_argument("--estado", choices=ESTADOS)
    listado = comandos.add_parser("listar")
    listado.add_argument("--buscar", help=AYUDA_BUSQUEDA)
    listado.add_argument("--estado", choices=ESTADOS, help="filtra por estado local")
    listado.add_argument("--sincronizacion", choices=ESTADOS_SINCRONIZACION,
                         help="filtra por estado de sincronización")
    listado.add_argument("--orden", choices=("id", "titulo", "titulo-desc", "estado"), default="id",
                         help="ordena las incidencias por ID, título o estado")
    exportar = comandos.add_parser("exportar")
    exportar.add_argument("archivo")
    exportar_csv_parser = comandos.add_parser("exportar-csv")
    exportar_csv_parser.add_argument("archivo")
    exportar_csv_parser.add_argument("--buscar", help=AYUDA_BUSQUEDA)
    exportar_csv_parser.add_argument("--estado", choices=ESTADOS, help="filtra por estado local")
    exportar_csv_parser.add_argument("--sincronizacion", choices=ESTADOS_SINCRONIZACION,
                                     help="filtra por estado de sincronización")
    exportar_csv_parser.add_argument("--orden", choices=("id", "titulo", "titulo-desc", "estado"), default="id",
                                     help="ordena las filas por ID, título o estado")
    restaurar = comandos.add_parser("restaurar")
    restaurar.add_argument("archivo")
    restaurar.add_argument("--confirmar", action="store_true", required=True,
                            help="confirma que se reemplazarán los datos locales")
    sync = comandos.add_parser("sincronizar")
    sync.add_argument("--url", default="http://127.0.0.1:8000",
                      help="origen HTTP o HTTPS, sin credenciales ni ruta")
    args = parser.parse_args()
    try:
        if args.comando == "guardar":
            resultado = editar(args.db, args.titulo, args.descripcion, args.estado, args.id)
        elif args.comando == "listar":
            resultado = consultar(args.db, args.buscar, args.estado, args.sincronizacion, args.orden)
        elif args.comando == "eliminar":
            resultado = eliminar(args.db, args.id)
        elif args.comando == "resolver":
            resultado = resolver(args.db, args.id, args.usar, args.titulo, args.descripcion, args.estado)
        elif args.comando == "exportar":
            resultado = exportar_respaldo(args.db, args.archivo)
        elif args.comando == "exportar-csv":
            resultado = exportar_csv(
                args.db, args.archivo, args.buscar, args.estado, args.sincronizacion, args.orden,
            )
        elif args.comando == "restaurar":
            resultado = restaurar_respaldo(args.db, args.archivo)
        else:
            resultado = {"estado": sincronizar(args.db, args.url)}
        print(json.dumps(resultado, ensure_ascii=False, indent=2))
    except (ValueError, OSError, sqlite3.Error) as error:
        parser.error(str(error))


if __name__ == "__main__":
    main()
