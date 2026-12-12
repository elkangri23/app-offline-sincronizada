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

En `e0b220b`, **Pruebas Python #39** y **Build Windows MSI #41** terminaron
correctamente. La primera instalación de prueba del MSI #41 abrió la interfaz,
pero mostró un error al arrancar el servidor integrado. La investigación
confirmó que el ejecutable auxiliar funciona de forma independiente y que la
instalación deja ese archivo junto a la aplicación. El cliente intentaba
resolverlo únicamente bajo `binaries/`; el código ahora prueba también la ruta
junto al ejecutable. Hay que generar y abrir un nuevo MSI para validar la
corrección.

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
- Conservar la edición local tras un conflicto, sincronizarla como nueva versión
  y comprobar que una incidencia independiente no cambia.
- Caducar un cursor de eventos en una base temporal: la web recibió el `409`,
  tomó una instantánea completa y guardó el cursor `10002` sin perder la
  incidencia.
- Exportar JSON y CSV desde la interfaz web. Restaurar JSON con una operación
  pendiente mientras la app está offline, reconectar y confirmar su envío;
  probar JSON inválido y comprobar que mantiene la incidencia y la cola.
- Cambiar de servidor con una petición de eventos atrasada: al liberar la
  respuesta de A después del cambio, no se aplicó su incidencia. El cliente
  quedó con el cursor `1` y la única incidencia de la instantánea del servidor B.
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

1. **Revalidar el escritorio Windows:** generar el MSI con el ajuste de ruta,
   confirmar que inicia su servidor local y comprobar la persistencia tras
   reiniciar. La primera prueba del MSI #41 quedó incompleta: la ventana mostró
   “No se pudo iniciar el servidor local”. El binario de servidor instalado sí
   respondió `/salud` con estado `ok`, versión `1`, y `/incidencias` con una
   lista vacía al ejecutarlo directamente con base y puerto temporales.
2. **Completar la sesión manual de Windows:** crear una incidencia de prueba,
   cerrar y abrir la aplicación, reconectar y validar sincronización. La
   automatización de esta sesión no pudo enviar acciones al escritorio de
   Windows, así que esos pasos siguen pendientes.
3. **Probar LAN con un segundo cliente** en una red de confianza. La suite
   Python no ejecuta la interfaz web ni valida el cliente Windows; seguir
   [validacion-manual.md](validacion-manual.md).

## Fuera del prototipo actual

Autenticación de producción, permisos multiusuario, cifrado TLS y despliegue
público. El acceso LAN actual no cifra ni autentica; debe limitarse a redes de
confianza y datos de prueba. Si el proyecto se va a usar fuera del prototipo,
estos requisitos necesitan diseño e implementación antes de abrirlo a Internet.
