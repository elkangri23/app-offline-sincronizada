# Estado del proyecto

Este documento resume lo que ya ofrece Bitácora y lo que hace falta comprobar o
terminar antes de considerar cerrado el prototipo local-first. Distingue las
funciones que están en el repositorio de las verificaciones pendientes.

## Implementado

- **Servidor Python y SQLite:** incidencias con control de versión, operaciones
  idempotentes, API de salud y flujo de eventos incremental con recuperación
  mediante instantánea cuando el cursor caduca. Se conservan los 10 000 eventos
  más recientes.
- **Cliente web/PWA:** datos y cola en IndexedDB, trabajo sin conexión,
  sincronización automática con reintentos, conflictos editables, eliminación,
  filtros, búsqueda, compartir vistas e incidencias, CSV y copias JSON.
- **Sincronización entre clientes:** clientes web, escritorio y CLI comparten el
  protocolo. La web actualiza su lista entre pestañas; las operaciones repetidas
  reutilizan su identificador idempotente.
- **Cliente de escritorio:** aplicación Tauri para Windows que puede iniciar el
  servidor local, seleccionar otro servidor y compartir el servidor local en la
  red de confianza.
- **CLI:** crear, listar, editar, eliminar, sincronizar y resolver conflictos;
  exportar CSV y copias JSON; crear y restaurar copias SQLite del servidor.
- **Validación y protección de datos:** el servidor comprueba la integridad,
  estructura y contenido de las copias SQLite. Cuando no se solicita
  sobrescribir, las copias se publican sin reemplazar un destino creado
  concurrentemente.
  La web y la CLI rechazan JSON inválido o excesivamente anidado antes de
  reemplazar datos locales.
- **Automatización existente:** GitHub Actions contiene un flujo de pruebas
  Python y otro que construye el instalador MSI de Windows.

## Cambios recientes integrados

Los siguientes cambios están incluidos en el commit `22c7058` de `main`:

- Se endureció la validación del servidor para incidencias, eventos, respuestas
  idempotentes y copias SQLite (tipos de columna, claves primarias, campos
  obligatorios y autoincremento del cursor).
- La publicación de una copia sin sobrescritura ya no tiene una ventana entre
  comprobar y reemplazar el destino.
- La web evita retroceder un cursor al aplicar eventos fuera de orden y asocia
  el cursor al servidor seleccionado. También descarta respuestas tardías de un
  servidor anterior al cambiar la configuración entre pestañas.
- El cliente de escritorio interpreta por separado el puerto y las direcciones
  LAN que publica el servidor.
- Los importadores presentan un error comprensible para JSON excesivamente
  anidado; el service worker quedó en la caché `v132` para entregar esos cambios.

En el commit `26a71ff`, **Pruebas Python #36** y **Build Windows MSI #38**
terminaron correctamente. El artefacto `bitacora-windows-msi` está disponible.
Se extrajo en un directorio temporal con `msiexec /a`, pero queda pendiente
instalarlo y revisar el comportamiento de la aplicación en Windows.

## Comprobaciones manuales realizadas

En una sesión de navegador con dos perfiles aislados y una base SQLite temporal
se comprobó lo siguiente:

- Crear una incidencia sin conexión, conservarla en el cliente y sincronizarla
  automáticamente al recuperar la red.
- Recargar la web sin conexión, conservar una edición y confirmar que al volver
  la red se sincroniza automáticamente.
- Propagar cambios entre dos clientes y detectar una edición concurrente cuando
  el segundo cliente vuelve a conectarse.
- Abrir la resolución manual, combinar ambas versiones y sincronizar la
  incidencia resultante.
- Detectar una eliminación hecha desde una versión antigua del cliente, mostrar
  la versión actual del servidor y resolver el conflicto conservando esa
  versión.
- Exportar una copia de cliente con una operación pendiente y restaurarla en
  otra base; confirmar que se conservan ambos. Un JSON inválido se rechaza sin
  sustituir el estado que ya tenía el cliente.
- Crear una copia SQLite del servidor, restaurarla en una base nueva y arrancar
  el servidor restaurado; su API devolvió la incidencia y versión guardadas.
  También se comprobó que no se sobrescribe un destino existente y que una
  base incompatible no crea el archivo de destino.

La validación también encontró y corrigió una referencia fuera de alcance a
`origenServidorActual`, que impedía iniciar la sincronización. La corrección se
comprobó en el navegador, se integró en `26a71ff` y pasó ambas ejecuciones de
CI; incrementa la caché del service worker a `v133`.

## Pendiente para cerrar el alcance inicial

1. **Completar el flujo de escritorio:** instalar la MSI, crear una incidencia
   sin conexión, cerrar y volver a abrir la aplicación, reconectar y verificar
   convergencia con el servidor.
2. **Completar la matriz de conflictos:** comprobar la resolución local y la
   continuidad de incidencias independientes junto con los casos de edición,
   combinación y borrado ya verificados.
3. **Validar recuperación del historial y selección de servidor:** forzar la
   caducidad del cursor, confirmar la recuperación por instantánea y comprobar
   cambios de servidor mientras hay una sincronización en curso. La carrera de
   respuestas tardías entre pestañas también queda pendiente de una comprobación
   manual específica.
4. **Completar copias desde la interfaz web:** exportar/importar JSON y CSV y
   confirmar que JSON inválido no altera los datos. Las copias del cliente y
   servidor por CLI, los destinos existentes y los respaldos incompatibles ya
   se comprobaron manualmente.
5. **Verificar el MSI en Windows:** instalar el artefacto generado, arrancarlo
   sin conexión, confirmar persistencia en la carpeta de datos y comprobar el
   acceso LAN en una red de confianza.
6. **Completar la validación de interfaz y carreras:** seguir la guía
   [validacion-manual.md](validacion-manual.md). La suite Python actual no
   ejecuta la interfaz web.

## Fuera del prototipo actual

Autenticación de producción, permisos multiusuario, cifrado TLS y despliegue
público. El acceso LAN actual no cifra ni autentica; debe limitarse a redes de
confianza y datos de prueba. Si el proyecto se va a usar fuera del prototipo,
estos requisitos necesitan diseño e implementación antes de abrirlo a Internet.
