import json
import socket
import subprocess
import sys
import tempfile
import unittest
from contextlib import contextmanager
from pathlib import Path
from threading import Thread

from bitacora.cliente import (
    consultar, editar, eliminar, exportar_respaldo, pedir, restaurar_respaldo, sincronizar,
)
from bitacora.servidor import API, crear_servidor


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
            self.assertEqual(self.cli("sincronizar", "--url", url)["estado"], "sin conexión")
            self.assertEqual(pedir(url + "/incidencias"), [original])
            self.assertEqual(self.cli("listar"), persistido)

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
