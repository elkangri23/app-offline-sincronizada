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

La revisión del commit `b44de00` confirmó **Pruebas Python #35** y
**Build Windows MSI #37** completados correctamente. El artefacto
`bitacora-windows-msi` está disponible. Falta instalarlo y revisar el
comportamiento de la aplicación en un equipo Windows.

## Comprobaciones manuales realizadas

En una sesión de navegador con dos perfiles aislados y una base SQLite temporal
se comprobó lo siguiente:

- Crear una incidencia sin conexión, conservarla en el cliente y sincronizarla
  automáticamente al recuperar la red.
- Propagar cambios entre dos clientes y detectar una edición concurrente cuando
  el segundo cliente vuelve a conectarse.
- Abrir la resolución manual, combinar ambas versiones y sincronizar la
  incidencia resultante.
- Detectar una eliminación hecha desde una versión antigua del cliente, mostrar
  la versión actual del servidor y resolver el conflicto conservando esa
  versión.

La validación también encontró y corrigió una referencia fuera de alcance a
`origenServidorActual`, que impedía iniciar la sincronización. La corrección se
ha comprobado en el navegador. El cambio está pendiente de commit y de volver a
pasar CI; incrementa la caché del service worker a `v133`.

## Pendiente para cerrar el alcance inicial

1. **Completar el flujo extremo a extremo:** cerrar y volver a abrir la web sin
   conexión y verificar la cola persistida. Repetir el ciclo desde el escritorio.
2. **Completar la matriz de conflictos:** comprobar la resolución local y la
   continuidad de incidencias independientes junto con los casos de edición,
   combinación y borrado ya verificados.
3. **Validar recuperación del historial y selección de servidor:** forzar la
   caducidad del cursor, confirmar la recuperación por instantánea y comprobar
   cambios de servidor mientras hay una sincronización en curso. La carrera de
   respuestas tardías entre pestañas también queda pendiente de una comprobación
   manual específica.
4. **Validar copias de principio a fin:** crear, restaurar y volver a abrir
   respaldos del servidor y del cliente, incluyendo destino existente y archivo
   incompatible.
5. **Verificar el MSI en Windows:** instalar el artefacto generado, arrancarlo
   sin conexión, confirmar persistencia en la carpeta de datos y comprobar el
   acceso LAN en una red de confianza.
6. **Formalizar la validación web:** convertir las comprobaciones manuales de
   interfaz y carreras en una guía repetible o automatización; la suite Python
   actual no ejecuta la interfaz web.

## Fuera del prototipo actual

Autenticación de producción, permisos multiusuario, cifrado TLS y despliegue
público. El acceso LAN actual no cifra ni autentica; debe limitarse a redes de
confianza y datos de prueba. Si el proyecto se va a usar fuera del prototipo,
estos requisitos necesitan diseño e implementación antes de abrirlo a Internet.
