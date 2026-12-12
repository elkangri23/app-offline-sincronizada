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
  anidado; el service worker está en la caché `v132` para entregar esos cambios.

La suite Python de GitHub Actions pasó para ese commit. El flujo de build MSI
está en curso; hasta que termine, la generación del instalador no se considera
verificada.

## Pendiente para cerrar el alcance inicial

1. **Verificar el flujo extremo a extremo:** trabajar sin conexión desde web y
   escritorio, cerrar y volver a abrir, reconectar y confirmar que cliente y
   servidor convergen sin perder la cola.
2. **Comprobar conflictos con varios clientes:** edición simultánea, eliminación
   concurrente, resolución local/remota/combinada y continuidad de incidencias
   independientes.
3. **Validar recuperación del historial:** dejar caducar un cursor y confirmar
   que la instantánea recupera el estado; repetir con varias pestañas y al
   cambiar de servidor durante una sincronización.
4. **Validar copias de principio a fin:** crear, restaurar y volver a abrir
   respaldos del servidor y del cliente, incluyendo destino existente y archivo
   incompatible.
5. **Verificar el MSI en Windows:** instalarlo, arrancarlo sin conexión,
   confirmar persistencia en la carpeta de datos y comprobar el acceso LAN en
   una red de confianza. El flujo de CI construye el instalador, pero hace falta
   validar el paquete generado en un equipo Windows.
6. **Completar la validación automatizada:** confirmar el resultado del build
   MSI de CI y ampliar la cobertura de interfaz web y carreras entre pestañas;
   el flujo Python actual no cubre directamente esos casos.

## Fuera del prototipo actual

Autenticación de producción, permisos multiusuario, cifrado TLS y despliegue
público. El acceso LAN actual no cifra ni autentica; debe limitarse a redes de
confianza y datos de prueba. Si el proyecto se va a usar fuera del prototipo,
estos requisitos necesitan diseño e implementación antes de abrirlo a Internet.
