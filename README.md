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

## Primera iteración ejecutable

Requiere Python 3.10 o posterior. Usa la biblioteca estándar y dos archivos
SQLite, uno por cliente y otro para el servidor. El cliente de terminal permite
probar el flujo antes de incorporar la interfaz web y el empaquetado Tauri.

```bash
# Terminal 1
python3 -m bitacora.servidor --db servidor.sqlite

# Terminal 2 (se puede guardar y listar con el servidor apagado)
python3 -m bitacora.cliente --db ana.sqlite guardar "Impresora desconectada" --descripcion "Revisar el cable"
python3 -m bitacora.cliente --db ana.sqlite listar
python3 -m bitacora.cliente --db ana.sqlite sincronizar
python3 -m bitacora.cliente --db otro.sqlite sincronizar
python3 -m bitacora.cliente --db otro.sqlite listar
```

Para editar, repite `guardar` con `--id UUID` y los valores completos de la
incidencia. Los estados son `abierta`, `en_curso` y `cerrada`.

| Componente | Responsabilidad |
| --- | --- |
| `bitacora/modelo.py` | Modelo de incidencia, validación y transacciones SQLite |
| `bitacora/cliente.py` | Guardado local, cola persistente y sincronización manual |
| `bitacora/servidor.py` | API HTTP en localhost y persistencia de incidencias y operaciones |
| `tests/test_sincronizacion.py` | Pruebas con HTTP real, procesos del cliente y bases temporales |

### Contrato y sincronización

- `GET /incidencias` devuelve una instantánea con `id`, `titulo`, `descripcion`, `estado` y `version`.
- `POST /cambios` recibe `operacion` (UUID estable del envío), `id` (UUID de la incidencia), `titulo`, `descripcion`, `estado` y `version_base` (0 al crear). Devuelve la incidencia confirmada con HTTP 200. Un reenvío idéntico devuelve la confirmación guardada, incluso tras reiniciar el servidor. Una versión base obsoleta devuelve HTTP 409 con la incidencia actual.
- El cliente guarda la incidencia y su operación en una sola transacción. Envía por orden y retira cada operación tras recibir la confirmación. Si se corta la conexión, la siguiente ejecución de `sincronizar` vuelve a usar el mismo UUID.
- `listar` muestra las operaciones pendientes y el detalle de los conflictos. Un conflicto conserva la edición local y pausa los envíos de esa incidencia. Las demás pueden sincronizarse. En esta iteración la resolución queda pendiente y la descarga usa la instantánea completa.

### Prueba reproducible

```bash
python3 -m unittest discover -s tests -v
```

La primera prueba guarda con el servidor inaccesible, relanza el proceso cliente
y comprueba que la incidencia y su operación siguen en SQLite. Tras reconectar,
el servidor aplica el cambio y corta la conexión antes de confirmar. La prueba
reinicia el servidor con el mismo archivo SQLite y reenvía desde el cliente.
El resultado esperado es una sola incidencia en versión 1 y una cola vacía.
La segunda prueba verifica el orden de las ediciones y que un conflicto entre
dos clientes conserva ambas versiones mientras una incidencia independiente se sincroniza.

## Cliente web

El servidor también sirve una interfaz web en `http://127.0.0.1:8000`. Guarda
las incidencias y la cola de cambios en IndexedDB, así que las ediciones se
conservan al cerrar el navegador y se pueden hacer sin conexión. Al volver a
abrir la página o recuperar la conexión, intenta sincronizar automáticamente.
También se puede usar **Sincronizar ahora** para reintentar manualmente.

Si dos dispositivos editan la misma incidencia a partir de versiones distintas,
la interfaz conserva los cambios locales y muestra una opción para elegir la
versión del servidor o volver a publicar la versión local. El resto de las
incidencias puede seguir sincronizándose mientras se resuelve el conflicto.

```bash
python3 -m bitacora.servidor --db servidor.sqlite
```

La primera visita requiere que el servidor esté en marcha. En `localhost`, la
página y sus recursos se guardan en la caché del navegador para volver a abrir
la interfaz sin conexión.

### Usar dos dispositivos en la misma red

Inicia el servidor escuchando en las interfaces de red del equipo anfitrión:

```bash
python3 -m bitacora.servidor --db servidor.sqlite --host 0.0.0.0
```

El servidor mostrará la dirección que debes abrir desde el navegador del otro
dispositivo, por ejemplo `http://192.168.1.20:8000`. Abre esa misma dirección
en ambos dispositivos para que sincronice con la misma instancia del servidor.
Si el cortafuegos del equipo anfitrión lo solicita, permite el acceso al puerto
8000 en la red privada.

El modo de red local no ofrece autenticación ni cifrado TLS: úsalo solo en una
red de confianza y con datos de prueba. En una dirección `http://` de la red,
los navegadores restringen el service worker; IndexedDB conserva las ediciones
locales, pero para volver a abrir la interfaz sin red se requiere `localhost`
o una futura configuración HTTPS.

Al ejecutar el servidor sin `--db`, la base se guarda en la carpeta de datos
de Bitácora. En Windows es `%APPDATA%\es.localfirst.bitacora\servidor.sqlite`;
esta ubicación permite que el cliente de escritorio y el servidor de terminal
compartan el mismo archivo. Si se indica `--db`, se utiliza esa ruta en su
lugar.

## Cliente de escritorio (Tauri)

El proyecto incluye un cliente Tauri para Windows que empaqueta la misma
interfaz web y arranca el servidor Python incluido. El servidor escucha en el
puerto `8000` de este equipo y guarda su base de datos en la carpeta de datos
de Bitácora. Si ya hay un servidor Bitácora válido en ese puerto, la app se
conecta a él y no inicia otro.

```powershell
# Instalar una vez, desde la raíz del repositorio
python -m venv desktop/.venv
.\desktop\.venv\Scripts\python.exe -m pip install -r .\desktop\requirements-build.txt
cd desktop
npm install
npm run desktop:dev
```

El comando de desarrollo empaqueta el servidor como ejecutable auxiliar antes
de abrir Tauri. Para crear el instalador MSI:

```powershell
npm run desktop:build
```

Para conectar el cliente de escritorio a un servidor de otro equipo, pulsa
**Servidor** en la ventana e introduce su dirección, por ejemplo
`http://192.168.1.20:8000`. En el equipo anfitrión, inicia el servidor en modo
de red y no pases `--db` para usar la carpeta de datos de Bitácora. Si el
anfitrión tiene abierta la app de escritorio, ciérrala primero para liberar el
puerto `8000`:

```powershell
python -m bitacora.servidor --host 0.0.0.0
```

También puedes compartir el servidor que inicia la app de escritorio: abre
**Servidor**, activa **Permitir acceso desde la red local** y usa una de las
direcciones que muestra para conectar otros navegadores o clientes Tauri. La
opción queda guardada para el siguiente inicio.

El modo de red local no ofrece autenticación ni cifrado TLS; úsalo solo en una
red de confianza y con datos de prueba. Si el servidor incluido no se puede
iniciar, la ventana sigue permitiendo guardar incidencias localmente y muestra
el estado sin conexión.

### Comprobar los reintentos automáticos

1. Arranca el servidor y abre la interfaz. Crea una incidencia y comprueba que se sincroniza.
2. Detén el servidor, pero deja activa la conexión a Internet del equipo.
3. Edita una incidencia. Quedará guardada en IndexedDB y la pantalla indicará que el servidor no está disponible.
4. Mantén la pestaña abierta. La aplicación volverá a intentarlo con esperas crecientes de 1, 2, 4, 8 segundos y así sucesivamente hasta un máximo de 60 segundos. Al completar una sincronización, vuelve a empezar por 1 segundo.
5. Inicia de nuevo el servidor. El siguiente intento automático enviará la edición pendiente. Comprueba que queda sincronizada y que el servidor mantiene una sola incidencia con la versión esperada.
6. Repite el caso cerrando y abriendo la pestaña mientras el servidor está detenido. Al abrir la app se hace un intento inmediato y se conserva la cola local.

El botón «Sincronizar» y los eventos de reconexión y regreso a la pestaña provocan un intento inmediato. Si el dispositivo se desconecta completamente, el temporizador se pausa y la reconexión vuelve a disparar la sincronización.
