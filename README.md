# App offline sincronizada

## De qué va

Una pequeña bitácora compartida de incidencias que se puede usar desde una web o una aplicación de escritorio. Debe seguir funcionando cuando el dispositivo pierde Internet: los cambios se guardan localmente y se envían al servidor cuando vuelve la conexión.

La idea sirve para estudiar una dificultad real de las aplicaciones distribuidas: una misma información puede cambiar en varios dispositivos, incluso sin que estos puedan comunicarse entre sí.

## Objetivo

Construir una demo local-first que permita crear y editar incidencias desde dos clientes, trabajar sin conexión y converger después con el servidor y con el resto de clientes.

## Qué queremos aprender

- Diseñar una aplicación *offline-first/local-first* y distinguir qué datos son locales y cuáles se comparten.
- Persistir información en el dispositivo y mantener una cola de cambios pendientes.
- Definir un protocolo de sincronización incremental, con reintentos e identificadores idempotentes.
- Detectar ediciones concurrentes y decidir cómo resolver conflictos de forma comprensible.
- Observar estados como «pendiente», «sincronizando», «sin conexión» y «conflicto».
- Comparar una resolución sencilla por versión/última escritura con una estrategia avanzada, por ejemplo CRDT.
- Compartir lógica y experiencia entre cliente web, escritorio y servidor sin ocultar las diferencias entre plataformas.

## Concepto que probaremos

La aplicación no esperará al servidor para confirmar una edición. Cada dispositivo guarda primero el cambio en su base de datos local y lo añade a una bandeja de salida. Un proceso de sincronización envía los cambios cuando puede; el servidor los valida y los distribuye. El sistema debe tolerar que una operación se reenvíe y que la conexión se corte a mitad de una sincronización.

## Cómo la desarrollaríamos

1. **Modelo y flujo en línea.** Crear un espacio de trabajo y registros con título, descripción y estado. Implementar API y persistencia central.
2. **Cliente web local.** Guardar una copia local, permitir ediciones sin red y mostrar su estado de sincronización.
3. **Sincronización.** Añadir cambios pendientes, cursor o marcas de versión, reintentos e idempotencia. Probar desconexiones intencionadas.
4. **Aplicación de escritorio.** Empaquetar la experiencia con Tauri y usar almacenamiento local apropiado para escritorio.
5. **Conflictos.** Editar el mismo registro desde dos dispositivos desconectados. Empezar con una política explícita y luego probar una alternativa basada en CRDT.
6. **Pruebas de aprendizaje.** Documentar qué sucede con duplicados, borrados, reinicios, relojes distintos y reconexiones.

## Alcance inicial

- Un usuario de prueba y un espacio compartido.
- Registros con título, descripción y estado.
- Cliente web, cliente de escritorio y servidor local.
- Indicador visible de conexión y cambios pendientes.
- Simulación reproducible de dos clientes que editan el mismo elemento.

## Tecnologías candidatas

Tauri para escritorio y una interfaz web compartida; SQLite en escritorio, IndexedDB en navegador y un servidor HTTP con base de datos relacional. Las elegiremos al iniciar según el objetivo de aprendizaje; no son decisiones cerradas.

## Terminado cuando

Se puede editar la bitácora desde web y escritorio sin conexión, cerrar y abrir el cliente conservando los cambios, reconectar y obtener un estado coherente en ambos clientes y el servidor. Los conflictos quedan visibles y explicados, no se pierden silenciosamente.

## Fuera del primer prototipo

Autenticación de producción, permisos complejos, colaboración en tiempo real tipo documento y despliegue público. La prioridad es comprender y poder observar la sincronización.
