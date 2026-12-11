import json
import sqlite3
import socket
import subprocess
import sys
import tempfile
import unittest
from urllib.error import HTTPError
from uuid import uuid4
from contextlib import contextmanager
from pathlib import Path
from threading import Thread

from bitacora.cliente import (
    consultar, editar, eliminar, exportar_respaldo, pedir, restaurar_respaldo, sincronizar,
)
from bitacora.servidor import API, crear_respaldo, crear_servidor, restaurar_respaldo as restaurar_respaldo_servidor


@contextmanager
def servir(ruta, puerto=0, manejador=API):
    with crear_servidor(ruta, puerto, manejador) as servidor:
        hilo = Thread(target=servidor.serve_forever)
        hilo.start()
        try:
            yield f"http://127.0.0.1:{servidor.server_port}"
        finally:
            servidor.shutdown()
            hilo.join()


class PerderPrimeraConfirmacion(API):
    def responder(self, estado, contenido):
        if self.command == "POST" and estado == 200 and not getattr(self.server, "respuesta_perdida", False):
            self.server.respuesta_perdida = True
            self.close_connection = True
            return
        super().responder(estado, contenido)


class SincronizacionTest(unittest.TestCase):
    def setUp(self):
        temporal = tempfile.TemporaryDirectory()
        self.addCleanup(temporal.cleanup)
        self.ruta = Path(temporal.name)
        self.cliente = self.ruta / "cliente.sqlite"
        self.servidor = self.ruta / "servidor.sqlite"

    def cli(self, *args):
        salida = subprocess.check_output(
            [sys.executable, "-m", "bitacora.cliente", "--db", str(self.cliente), *args],
            text=True,
        )
        return json.loads(salida)

    def test_desconexion_reinicio_y_reenvio_sin_duplicar(self):
        with socket.socket() as desconectado:
            desconectado.bind(("127.0.0.1", 0))
            puerto = desconectado.getsockname()[1]
            url = f"http://127.0.0.1:{puerto}"
            original = self.cli("guardar", "Impresora desconectada")
            self.assertEqual(self.cli("sincronizar", "--url", url)["estado"], "sin conexión")
            persistido = self.cli("listar")
            self.assertEqual(persistido["incidencias"], [original])
            self.assertEqual(len(persistido["pendientes"]), 1)

        with servir(self.servidor, puerto, PerderPrimeraConfirmacion) as url:
            # El primer POST se aplica en el servidor pero se pierde su respuesta.
            # El reintento repite la operación idempotente y confirma la cola local.
            self.assertEqual(self.cli("sincronizar", "--url", url)["estado"], "sincronizado")
            self.assertEqual(pedir(url + "/incidencias"), [original])
            self.assertEqual(self.cli("listar"), {"incidencias": [original], "pendientes": []})

        with servir(self.servidor, puerto) as url:
            for _ in range(2):
                self.assertEqual(self.cli("sincronizar", "--url", url)["estado"], "sincronizado")
            self.assertEqual(self.cli("listar"), {"incidencias": [original], "pendientes": []})
            self.assertEqual(pedir(url + "/incidencias"), [original])

    def test_ediciones_en_cola_y_conflicto_entre_clientes(self):
        otro = self.ruta / "otro.sqlite"
        with servir(self.servidor) as url:
            primera = editar(self.cliente, "Inicial")
            id_incidencia = primera["id"]
            editada = editar(self.cliente, "Editada también sin conexión", incidencia_id=id_incidencia)
            self.assertEqual(sincronizar(self.cliente, url), "sincronizado")
            self.assertEqual(sincronizar(otro, url), "sincronizado")
            self.assertEqual(consultar(otro)["incidencias"], [editada])
            self.assertEqual(editada["version"], 2)

            remota = editar(self.cliente, "Edición A", incidencia_id=id_incidencia)
            local = editar(otro, "Edición B", incidencia_id=id_incidencia)
            independiente = editar(otro, "Otra incidencia")
            self.assertEqual(sincronizar(self.cliente, url), "sincronizado")
            self.assertEqual(sincronizar(otro, url), "conflicto")
            resultado = consultar(otro)
            self.assertIn(local, resultado["incidencias"])
            self.assertEqual(len(resultado["pendientes"]), 1)
            self.assertEqual(resultado["pendientes"][0]["conflicto"]["actual"], remota)
            self.assertCountEqual(pedir(url + "/incidencias"), [remota, independiente])

    def test_eliminacion_offline_llega_al_otro_cliente_como_evento(self):
        otro = self.ruta / "otro.sqlite"
        with servir(self.servidor) as url:
            incidencia = editar(self.cliente, "Se elimina al reconectar")
            self.assertEqual(sincronizar(self.cliente, url), "sincronizado")
            self.assertEqual(sincronizar(otro, url), "sincronizado")

            eliminar(self.cliente, incidencia["id"])
            self.assertEqual(consultar(self.cliente)["incidencias"], [])
            self.assertEqual(sincronizar(self.cliente, url), "sincronizado")
            self.assertEqual(sincronizar(otro, url), "sincronizado")
            self.assertEqual(consultar(otro)["incidencias"], [])

            pagina = pedir(url + "/eventos?desde=0&limite=10")
            self.assertEqual([evento["incidencia"] for evento in pagina["eventos"]],
                             [incidencia | {"version": 1}, None])

    def test_respaldo_restaura_incidencia_y_cola_pendiente(self):
        incidencia = editar(self.cliente, "Pendiente en el respaldo")
        respaldo = self.ruta / "cliente.json"
        restaurado = self.ruta / "restaurado.sqlite"

        exportar_respaldo(self.cliente, respaldo)
        self.assertTrue(restaurar_respaldo(restaurado, respaldo)["restaurado"])
        self.assertEqual(consultar(restaurado)["incidencias"], [incidencia])
        self.assertEqual(len(consultar(restaurado)["pendientes"]), 1)

        with servir(self.servidor) as url:
            self.assertEqual(sincronizar(restaurado, url), "sincronizado")
            self.assertEqual(pedir(url + "/incidencias"), [incidencia | {"version": 1}])

    def test_paginacion_incremental_de_eventos(self):
        with servir(self.servidor) as url:
            self.assertEqual(sincronizar(self.cliente, url), "sincronizado")
            for numero in range(3):
                editar(self.cliente, f"Evento {numero}")
            self.assertEqual(sincronizar(self.cliente, url), "sincronizado")

            primera = pedir(url + "/eventos?desde=0&limite=2")
            segunda = pedir(url + f"/eventos?desde={primera['siguiente']}&limite=2")
            self.assertEqual(len(primera["eventos"]), 2)
            self.assertFalse(primera["completo"])
            self.assertEqual(len(segunda["eventos"]), 1)
            self.assertTrue(segunda["completo"])
            self.assertEqual(segunda["cursor"], 3)

    def test_cursor_expirado_recupera_cliente_con_una_instantanea(self):
        otro = self.ruta / "otro.sqlite"
        with servir(self.servidor) as url:
            self.assertEqual(sincronizar(otro, url), "sincronizado")
            incidencia = editar(self.cliente, "Recuperada desde instantánea")
            self.assertEqual(sincronizar(self.cliente, url), "sincronizado")

            with sqlite3.connect(self.servidor) as db:
                db.executemany(
                    "INSERT INTO eventos (cursor, incidencia_id, incidencia) VALUES (?, ?, NULL)",
                    ((cursor, f"evento-antiguo-{cursor}") for cursor in range(2, 10003)),
                )
                db.execute("DELETE FROM eventos WHERE cursor <= 2")

            self.assertEqual(sincronizar(otro, url), "sincronizado")
            self.assertEqual(consultar(otro)["incidencias"], [incidencia])
            with sqlite3.connect(otro) as db:
                cursor = db.execute(
                    "SELECT valor FROM estado_sincronizacion WHERE clave = 'cursor'"
                ).fetchone()[0]
            self.assertEqual(cursor, "10002")

    def test_respaldo_servidor_se_puede_restaurar_y_consultar(self):
        copia = self.ruta / "copias" / "servidor.sqlite"
        restaurado = self.ruta / "restaurado.sqlite"
        with servir(self.servidor) as url:
            incidencia = editar(self.cliente, "Persistida en servidor")
            self.assertEqual(sincronizar(self.cliente, url), "sincronizado")

            resultado = crear_respaldo(self.servidor, copia)
            self.assertEqual(resultado["integridad"], "ok")
            self.assertGreater(resultado["bytes"], 0)
            with self.assertRaises(ValueError):
                crear_respaldo(self.servidor, copia)

            posterior = editar(self.cliente, "Creada después de la copia")
            self.assertEqual(sincronizar(self.cliente, url), "sincronizado")
            self.assertCountEqual(pedir(url + "/incidencias"), [
                incidencia | {"version": 1}, posterior | {"version": 1},
            ])

        self.assertTrue(restaurar_respaldo_servidor(copia, restaurado)["integridad"] == "ok")
        with servir(restaurado) as url:
            self.assertEqual(pedir(url + "/incidencias"), [incidencia | {"version": 1}])
            self.assertEqual(pedir(url + "/eventos?solo_cursor=1")["cursor"], 1)

    def test_busqueda_y_orden_usan_la_copia_local(self):
        alpha = editar(self.cliente, "Alpha", "Cable del router", "abierta")
        beta = editar(self.cliente, "beta", "Revisar pantalla", "en_curso")

        filtradas = consultar(self.cliente, buscar="CABLE", sincronizacion="pendiente")
        self.assertEqual(filtradas["incidencias"], [alpha])
        self.assertEqual([fila["cambio"]["id"] for fila in filtradas["pendientes"]], [alpha["id"]])
        ordenadas = consultar(self.cliente, orden="titulo")
        self.assertEqual([fila["titulo"] for fila in ordenadas["incidencias"]], ["Alpha", "beta"])
        self.assertEqual(len(consultar(self.cliente, estado="en_curso")["incidencias"]), 1)

    def test_api_identifica_servidor_en_su_endpoint_de_salud(self):
        with servir(self.servidor) as url:
            self.assertEqual(pedir(url + "/salud"), {
                "aplicacion": "bitacora", "estado": "ok", "version": 1,
            })

    def test_reutilizar_clave_idempotente_con_otro_payload_da_conflicto(self):
        cambio = {
            "operacion": str(uuid4()), "id": str(uuid4()), "titulo": "Primera versión",
            "descripcion": "", "estado": "abierta", "version_base": 0,
        }
        with servir(self.servidor) as url:
            confirmacion = pedir(url + "/cambios", cambio)
            self.assertEqual(confirmacion["version"], 1)

            alterado = {**cambio, "titulo": "Mismo UUID, otro contenido"}
            with self.assertRaises(HTTPError) as error:
                pedir(url + "/cambios", alterado)
            with error.exception:
                self.assertEqual(error.exception.code, 409)
                self.assertEqual(json.load(error.exception)["error"], "operacion_reutilizada")

            self.assertEqual(pedir(url + "/incidencias"), [confirmacion])
            self.assertEqual(pedir(url + "/eventos?solo_cursor=1")["cursor"], 1)
