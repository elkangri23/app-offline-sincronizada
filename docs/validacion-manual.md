# Guía de validación manual de Bitácora

Esta guía sirve para cerrar la validación del prototipo local-first y anotar
resultados reproducibles. Usa datos de prueba y bases temporales. No valida
autenticación de producción, TLS ni despliegue público.

## Preparación

- Usa Python 3.10 o posterior para el servidor y la CLI.
- Para web, abre la aplicación en dos perfiles de navegador aislados contra el
  mismo servidor de prueba.
- Para escritorio, descarga el artefacto `bitacora-windows-msi` de la ejecución
  [Build Windows MSI #42](https://github.com/elkangri23/app-offline-sincronizada/actions/runs/48995758276).
- Anota sistema operativo, versión/commit, navegador, acciones realizadas y
  resultado observado. Usa incidencias ficticias.

## Resultado de la prueba de escritorio MSI #42

- Instalación por usuario en una carpeta temporal: correcta.
- MSI #41: la ventana abrió, pero el servidor integrado no arrancó porque el
  empaquetado dejó el sidecar junto al ejecutable y el cliente lo buscaba bajo
  `binaries/`.
- MSI #42: tras añadir la ruta alternativa, el proceso de la app lanzó su
  propio `bitacora-server.exe`; `/salud` devolvió estado `ok`, versión `1`, e
  `/incidencias` una lista vacía.
- La interfaz y los datos de Tauri usan la carpeta de usuario de Windows, aun
  cuando la instalación se dirige a `%TEMP%`. No se creó una incidencia en esta
  sesión. La lectura automatizada de la interfaz y el envío de eventos de
  entrada fallaron; por tanto la persistencia tras reiniciar, la cola offline y
  la sincronización desde la UI siguen sin probarse en el MSI.
- La instalación temporal se desinstaló al terminar. La carpeta de datos
  creada durante la prueba permanece en el perfil local, sin incidencias de
  prueba.

## Web y sincronización

- [ ] Crear y editar una incidencia offline; confirmar estado pendiente.
- [ ] Recargar la página sin conexión; confirmar que incidencia y cola siguen
  disponibles.
- [ ] Reconectar; confirmar que desaparece el pendiente y el servidor devuelve
  la misma incidencia/version.
- [ ] Repetir con dos perfiles: editar la misma versión en ambos y sincronizar
  uno primero. Confirmar que el otro presenta el conflicto y preserva su copia.
- [ ] Probar las resoluciones servidor, local y combinación; confirmar que
  ambos clientes convergen y que otra incidencia no cambia.
- [ ] Borrar una incidencia antigua mientras el servidor la edita; confirmar
  que se detecta el conflicto y que ambas decisiones (conservar servidor o
  confirmar eliminación) terminan sin operación pendiente.
- [ ] Mantener un cursor por detrás de la retención del servidor y confirmar
  que se recupera mediante instantánea, sin perder incidencias.
- [ ] En dos pestañas, cambiar el servidor durante una sincronización lenta;
  confirmar que una respuesta tardía no modifica la lista del servidor nuevo.
- [ ] Exportar/importar una copia JSON y CSV. Probar JSON inválido y confirmar
  que no reemplaza los datos locales.

## CLI y copias del servidor

- [ ] Con `bitacora.cliente`, exportar una copia con una operación pendiente y
  restaurarla en una base vacía; verificar incidencia, cola y conflicto.
- [ ] Intentar restaurar JSON inválido sobre una base existente y confirmar que
  el contenido original permanece.
- [ ] Crear una copia del servidor con `--respaldo`, restaurarla a una base
  nueva con `--restaurar-respaldo` y consultar `/salud` y `/incidencias`.
- [ ] Repetir con un destino existente y con una base incompatible. Confirmar
  que el destino existente no cambia y la restauración inválida no crea la base.

## Cliente de escritorio Windows

- [ ] Instalar la MSI y abrir Bitácora sin conexión a Internet.
- [ ] Crear una incidencia, cerrar y abrir la aplicación; confirmar que sigue
  disponible y que la cola se sincroniza al recuperar el servidor.
- [ ] Confirmar que los archivos de datos se guardan en la carpeta de datos de
  usuario esperada.
- [ ] En una red de confianza, habilitar el servidor LAN y conectar un segundo
  cliente; confirmar sincronización en ambas direcciones.
- [ ] Desinstalar la aplicación y confirmar qué datos conserva o elimina el
  desinstalador antes de usarlo con datos reales.

## Resultado de cada sesión

Registra cada punto como `correcto`, `fallido` o `no ejecutado`. Si falla,
incluye el paso para reproducirlo, el estado observado y los registros
pertinentes. No uses la LAN en redes públicas: el prototipo no autentica ni
cifra el tráfico.
