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

## Implementación actual

- **Servidor:** API HTTP en Python con SQLite, control optimista de versiones,
  claves idempotentes y un historial acotado de eventos incrementales.
- **Cliente web:** interfaz compartida con IndexedDB, cola local, trabajo sin
  conexión, instalación PWA, reintentos y resolución visible de conflictos.
- **Cliente de escritorio:** aplicación Tauri para Windows que empaqueta la
  misma interfaz y administra un servidor Python local.
- **CLI:** cliente Python con SQLite para crear, consultar, sincronizar,
  resolver conflictos y exportar o restaurar copias.
- **Compatibilidad:** los clientes pueden recuperar una instantánea completa
  cuando el servidor no ofrece eventos incrementales o el cursor ya caducó.

El estado y los pendientes para cerrar el alcance inicial están en
[docs/estado-del-proyecto.md](docs/estado-del-proyecto.md). La guía para repetir
las comprobaciones está en [docs/validacion-manual.md](docs/validacion-manual.md).

## Alcance inicial

- Un usuario de prueba y un espacio compartido.
- Registros con título, descripción y estado.
- Cliente web, cliente de escritorio y servidor local.
- Indicador visible de conexión y cambios pendientes.
- Simulación reproducible de dos clientes que editan el mismo elemento.

## Terminado cuando

Se puede editar la bitácora desde web y escritorio sin conexión, cerrar y abrir el cliente conservando los cambios, reconectar y obtener un estado coherente en ambos clientes y el servidor. Los conflictos quedan visibles y explicados, no se pierden silenciosamente.

## Fuera del primer prototipo

Autenticación de producción, permisos complejos, colaboración en tiempo real tipo documento y despliegue público. La prioridad es comprender y poder observar la sincronización.

## Probar el cliente de terminal

Requiere Python 3.10 o posterior. Usa la biblioteca estándar y archivos SQLite
locales para el servidor y cada cliente. La CLI permite inspeccionar y
reproducir el flujo de sincronización directamente desde dos terminales.

```bash
# Terminal 1
python3 -m bitacora.servidor --db servidor.sqlite

# Terminal 2 (se puede guardar y listar con el servidor apagado)
python3 -m bitacora.cliente --db ana.sqlite guardar "Impresora desconectada" --descripcion "Revisar el cable"
python3 -m bitacora.cliente --db ana.sqlite listar
python3 -m bitacora.cliente --db ana.sqlite listar --buscar cable --estado abierta
python3 -m bitacora.cliente --db ana.sqlite listar --sincronizacion conflicto
python3 -m bitacora.cliente --db ana.sqlite listar --orden titulo
python3 -m bitacora.cliente --db ana.sqlite sincronizar
python3 -m bitacora.cliente --db otro.sqlite sincronizar
python3 -m bitacora.cliente --db otro.sqlite listar
```

### Reproducir un conflicto entre dos clientes

Abre tres terminales. El ejemplo usa bases separadas y el puerto `8100` para
no mezclar los datos con el servidor habitual. En la primera terminal, inicia
un servidor nuevo:

```bash
python3 -m bitacora.servidor --db demo-servidor.sqlite --puerto 8100
```

En la segunda terminal, Ana crea una incidencia y sincroniza. En la tercera,
Beto descarga esa versión:

```bash
python3 -m bitacora.cliente --db ana-demo.sqlite guardar "Revisar conexión de red" --id 11111111-1111-4111-8111-111111111111
python3 -m bitacora.cliente --db ana-demo.sqlite sincronizar --url http://127.0.0.1:8100
python3 -m bitacora.cliente --db beto-demo.sqlite sincronizar --url http://127.0.0.1:8100
```

Ahora ambos clientes editan su copia sin sincronizar. Ana publica primero;
cuando Beto intenta publicar su edición basada en la versión anterior, verá el
conflicto y podrá combinar los cambios:

```bash
python3 -m bitacora.cliente --db ana-demo.sqlite guardar "Revisar cable de red" --id 11111111-1111-4111-8111-111111111111
python3 -m bitacora.cliente --db beto-demo.sqlite guardar "La conexión se corta al mover el portátil" --id 11111111-1111-4111-8111-111111111111
python3 -m bitacora.cliente --db ana-demo.sqlite sincronizar --url http://127.0.0.1:8100
python3 -m bitacora.cliente --db beto-demo.sqlite sincronizar --url http://127.0.0.1:8100
python3 -m bitacora.cliente --db beto-demo.sqlite listar --sincronizacion conflicto
python3 -m bitacora.cliente --db beto-demo.sqlite listar --buscar "Revisar cable" --sincronizacion conflicto
python3 -m bitacora.cliente --db beto-demo.sqlite exportar-csv beto-conflictos.csv --buscar "Revisar cable" --sincronizacion conflicto
python3 -m bitacora.cliente --db beto-demo.sqlite resolver 11111111-1111-4111-8111-111111111111 --usar combinar --titulo "Revisar cable: la conexión se corta al mover el portátil" --estado en_curso
python3 -m bitacora.cliente --db beto-demo.sqlite sincronizar --url http://127.0.0.1:8100
python3 -m bitacora.cliente --db ana-demo.sqlite sincronizar --url http://127.0.0.1:8100
```

El último comando de cada cliente deja ambas bases con la versión combinada.
La búsqueda `Revisar cable` encuentra el conflicto por el título de Ana, aunque
la copia local de Beto tenga otro título; el CSV exporta ambas versiones.
Para repetir el ejemplo con el mismo servidor, usa otro UUID.

Para sincronizar con otro servidor, usa `sincronizar --url
https://servidor:8000`. La URL debe ser un origen HTTP o HTTPS, sin credenciales,
ruta, consulta ni fragmento.
La CLI reintenta hasta tres veces ante cortes de conexión o respuestas HTTP
temporales; interpreta `Retry-After` tanto en segundos como en fecha HTTP y
limita cada espera a dos segundos. Si no logra sincronizar, conserva la cola
para la próxima ejecución.

Para editar, repite `guardar` con `--id UUID` y los valores completos de la
incidencia. Para eliminar una incidencia local y poner la operación en cola,
usa `python3 -m bitacora.cliente --db ana.sqlite eliminar UUID`. La eliminación
se replica al servidor en la siguiente sincronización. Los estados son `abierta`,
`en_curso` y `cerrada`.

Si `listar` muestra un conflicto, conserva una de las versiones y reintenta:

```bash
python3 -m bitacora.cliente --db ana.sqlite resolver UUID --usar servidor
python3 -m bitacora.cliente --db ana.sqlite resolver UUID --usar local
python3 -m bitacora.cliente --db ana.sqlite resolver UUID --usar combinar --estado cerrada
python3 -m bitacora.cliente --db ana.sqlite sincronizar
python3 -m bitacora.cliente --db ana.sqlite exportar ana-respaldo.json
python3 -m bitacora.cliente --db ana.sqlite exportar-csv ana.csv --buscar cable --estado abierta --sincronizacion pendiente --orden estado
python3 -m bitacora.cliente --db ana.sqlite restaurar ana-respaldo.json --confirmar
```

La opción `local` vuelve a poner la edición o eliminación en la cola con la
versión actual del servidor como base. `servidor` descarta la cola local de esa
incidencia y conserva lo que hay en el servidor.
`combinar` parte de los campos locales y permite sustituir campos concretos con
`--titulo`, `--descripcion` o `--estado` antes de volver a publicar.
`exportar` guarda incidencias, operaciones pendientes y conflictos en un JSON
compatible con las copias de la web. `restaurar` también acepta las
copias creadas desde el navegador; valida el archivo y reemplaza la base local
dentro de una transacción. El cursor se reinicia para volver a descargar una
instantánea del servidor seleccionado. Exige `--confirmar` porque elimina el
estado actual del cliente antes de cargar el respaldo.
`exportar-csv` genera un CSV que puede abrirse en una hoja de cálculo y admite
los mismos filtros `--buscar`, `--estado` y `--sincronizacion` que `listar`.
En las incidencias en conflicto incluye columnas para comparar la versión local
con el título, descripción, estado y versión actuales del servidor.
La respuesta del comando indica cuántas incidencias y conflictos exportó.
Ambos comandos aceptan `--orden id`, `--orden titulo`, `--orden titulo-desc`
o `--orden estado`; el orden también se aplica a las filas del CSV y funciona
sin conexión. La búsqueda y el orden por título ignoran mayúsculas y acentos,
pero mantienen la diferencia entre `n` y `ñ`.
`exportar`, `exportar-csv` y los respaldos del servidor crean las carpetas de
destino que aún no existan.

Para crear una copia consistente de la base compartida del servidor, indica la
ruta de esa base con `--db` y el destino con `--respaldo`. El servidor puede
seguir activo mientras se genera; la copia incluye incidencias, eventos y
claves de idempotencia. El destino debe ser nuevo salvo que se añada
`--sobrescribir-respaldo`:

```bash
python3 -m bitacora.servidor --db servidor.sqlite --respaldo copias/servidor.sqlite
```

Para restaurarla, detén el servidor y reemplaza su archivo SQLite por el
respaldo. También puedes cargarla en una base nueva para conservar intacto el
archivo actual; la ruta de destino debe ser nueva:

```bash
python3 -m bitacora.servidor --restaurar-respaldo copias/servidor.sqlite --db restaurado.sqlite
python3 -m bitacora.servidor --db restaurado.sqlite
```

Al crear y restaurar una copia, Bitácora comprueba la integridad SQLite, las
tablas, tipos, claves primarias y restricciones necesarias, además del contenido
de incidencias, eventos y confirmaciones idempotentes.

| Componente | Responsabilidad |
| --- | --- |
| `bitacora/modelo.py` | Modelo de incidencia, validación y transacciones SQLite |
| `bitacora/cliente.py` | Guardado local, cola persistente y sincronización manual |
| `bitacora/servidor.py` | API HTTP en localhost y persistencia de incidencias y operaciones |
| `tests/test_sincronizacion.py` | Pruebas con HTTP real, procesos del cliente y bases temporales |

### Contrato y sincronización

- `GET /incidencias` devuelve una instantánea con `id`, `titulo`, `descripcion`, `estado` y `version`.
- `GET /salud` identifica el servicio local con `aplicacion: "bitacora"`; el cliente de escritorio lo usa para evitar conectarse a otro proceso que ocupe el puerto 8000.
- Si SQLite está bloqueado por otra operación, el servidor espera hasta un segundo y responde `503` con `Retry-After: 1`; los clientes conservan sus cambios y reintentan.
- Los títulos admiten hasta 160 caracteres y las descripciones hasta 4 000; el servidor y la CLI aplican los mismos límites que el formulario web.
- `GET /eventos?solo_cursor=1` devuelve el cursor actual. `GET /eventos?desde=N&limite=500` entrega cambios en orden, con el cursor siguiente y el indicador de última página. Los clientes hacen una instantánea al inicializar o si el cursor deja de ser válido; después aplican solo los eventos nuevos, incluidas las eliminaciones.
- El servidor conserva los 10 000 eventos más recientes en SQLite. Si un cliente lleva tanto tiempo desconectado que su cursor ya no está en el historial, recibe una respuesta para tomar una nueva instantánea y continuar desde el cursor actual. Las claves de idempotencia se conservan en la tabla de operaciones para aceptar reintentos tardíos.
- `POST /cambios` recibe `operacion` (UUID estable del envío), `id` (UUID de la incidencia), `titulo`, `descripcion`, `estado` y `version_base` (0 al crear). Devuelve la incidencia confirmada con HTTP 200. Un reenvío idéntico devuelve la confirmación guardada, incluso tras reiniciar el servidor. Una versión base obsoleta devuelve HTTP 409 con la incidencia actual.
- El servidor limita cada cuerpo de cambio a 65 536 bytes; rechaza longitudes
  inválidas, cuerpos vacíos o `Transfer-Encoding` con HTTP 400. Cierra la
  conexión si el cuerpo está incompleto y no procesa ese cambio. Los cuerpos
  mayores reciben HTTP 413.
- `POST /cambios` requiere `Content-Type: application/json` (se admite un parámetro de codificación); otros tipos reciben HTTP 415.
- Si el cliente se desconecta después de que el servidor guarde un cambio, el servidor cierra la respuesta fallida y la siguiente petición con el mismo UUID recupera la confirmación guardada sin repetir el cambio.
- Para eliminar, el mismo contrato acepta `accion: "eliminar"`. El servidor elimina la incidencia solo si coincide `version_base`, y guarda la confirmación idempotente para tolerar reenvíos. Las ediciones concurrentes devuelven HTTP 409 y quedan visibles para resolverlas desde el cliente web.
- El cliente guarda la incidencia y su operación en una sola transacción. Envía por orden y retira cada operación tras recibir la confirmación. Si se corta la conexión, la siguiente ejecución de `sincronizar` vuelve a usar el mismo UUID. Cada cliente conserva su cursor de descarga localmente y no vuelve a pedir la instantánea completa en cada sincronización.
- `listar` muestra las operaciones pendientes y el detalle de los conflictos. Un conflicto conserva la edición local y pausa los envíos de esa incidencia. La web y la CLI actualizan la versión remota del conflicto al recibir eventos o una instantánea completa del servidor. La CLI permite elegir el servidor, conservar la versión local o combinar campos; la web ofrece esas opciones desde la tarjeta y un formulario de combinación.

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
Mientras la página está visible, comprueba aproximadamente cada 30 segundos si
otros dispositivos han enviado cambios nuevos; usa el cursor incremental para
evitar descargar toda la lista. En servidores antiguos sin cursor incremental,
reduce estas consultas a una cada dos minutos.
También se puede usar **Sincronizar ahora** para reintentar manualmente.
El formulario muestra el recuento de caracteres del título y la descripción
mientras escribes; cuenta caracteres Unicode y usa los mismos límites que la
API: 160 para el título y 4 000 para la descripción.
Si el servidor no responde, la app reintenta automáticamente cada vez más
espaciado, hasta un minuto entre intentos. Los errores que requieren corregir
un cambio pendiente quedan pausados hasta corregir esa incidencia (también desde
otra pestaña) o pulsar **Sincronizar ahora**.
La tarjeta de sincronización muestra el tiempo programado hasta el siguiente
reintento automático. En errores temporales, volver a la pestaña adelanta el
intervalo de espera local; si el servidor indica un plazo con `Retry-After`, se
conserva en los reintentos automáticos. **Sincronizar ahora** permite hacer un
intento manual antes de ese plazo.
Al enviar una cola de cambios, la tarjeta también muestra su progreso.
Al procesar una cola, la tarjeta de sincronización indica el cambio que está revisando.
El pie de la página muestra cuándo fue el último contacto correcto con el
servidor y conserva esa hora al reiniciar el navegador.
La web y `listar --buscar` permiten buscar por ID, título o descripción sin
distinguir mayúsculas ni acentos; `n` y `ñ` se consideran letras distintas.
Cuando hay un conflicto, la búsqueda también incluye el título y la descripción
de la versión del servidor. También se puede filtrar por estado;
todos los filtros funcionan sobre los datos locales y siguen disponibles sin conexión.
En la web, la búsqueda, los filtros de estado y sincronización y el orden se
guardan en la dirección de la página; puedes guardar o compartir esa vista y
recorrer los cambios con Atrás y Adelante.
El botón **Compartir vista** abre el menú nativo del dispositivo cuando está
disponible y conserva la copia del enlace como alternativa; en escritorio usa
la dirección de red del servidor local si está activado el acceso desde otros
equipos.
También se puede filtrar por sincronización para ver conflictos, cambios
pendientes, eliminaciones pendientes o incidencias ya sincronizadas.
La lista y el CSV se pueden ordenar por actualización reciente, título o estado;
la preferencia se guarda en el dispositivo.
En la web, `/` enfoca la búsqueda y `N` abre el formulario de una incidencia;
los atajos no actúan mientras se escribe en un campo o un diálogo está abierto.
La web muestra hasta 50 incidencias a la vez y permite cargar más; los filtros
buscan en toda la lista y el CSV exporta todos los resultados filtrados.
Si se abre la bitácora en varias pestañas del mismo navegador, cada una refresca
su lista cuando otra cambia los datos locales; en navegadores sin canal entre
pestañas, la app usa los eventos del almacenamiento local como alternativa.
Un resumen muestra los totales por estado; sus contadores aplican el filtro con
un clic.
Con filtros activos, **Limpiar filtros** aparece junto a los controles o en el
estado vacío y restablece búsqueda y estado; el orden seleccionado se conserva.
**Exportar CSV** descarga las incidencias visibles con sus versiones y estado
de sincronización, siguiendo los filtros activos. En conflictos añade columnas
con la presencia del registro y el título, descripción, estado y versión del
servidor para comparar ambas copias. Los nombres de las copias JSON y CSV usan
la fecha local del dispositivo.
Cada tarjeta permite compartir un enlace que abre la bitácora con la incidencia
buscada por su ID; en dispositivos compatibles abre el menú nativo y, si no
está disponible, copia el enlace o muestra un cuadro para copiarlo manualmente.
También se puede duplicar una incidencia: abre un formulario nuevo con sus
campos precargados y crea un ID independiente al guardar.
**Exportar copia** descarga un JSON con las incidencias, los cambios pendientes
y los conflictos guardados en este dispositivo; se puede generar sin conexión.
**Restaurar copia** valida ese JSON y reemplaza el estado local tras confirmarlo.
Si el navegador rechaza una escritura porque se ha agotado la cuota, la web
indica que exportes una copia y liberes espacio antes de volver a intentarlo.
El pie de página indica si el navegador puede limpiar el almacenamiento local;
cuando es compatible, **Proteger datos locales** solicita que lo conserve al
liberar espacio y muestra una estimación del uso del sitio. Si no concede esa
protección, exporta copias con regularidad.
La cola restaurada se reanuda contra el servidor que esté seleccionado. El
formato también se comparte con los comandos de copia del cliente de terminal.
La web también acepta copias CLI creadas con la versión anterior del formato.
En la configuración del servidor, **Probar conexión** consulta el endpoint de
salud para confirmar que la dirección corresponde a una instancia de Bitácora;
si el servidor antiguo no ofrece ese endpoint, valida el formato de su lista de
incidencias. La comprobación es opcional: se puede guardar una dirección aunque
el servidor esté temporalmente offline y sincronizar más tarde.

Si dos dispositivos editan la misma incidencia a partir de versiones distintas,
la interfaz conserva los cambios locales y muestra una opción para elegir la
versión del servidor o volver a publicar la versión local. La tarjeta de
conflicto muestra estado, título y descripción de la versión remota para
compararla con la local; también permite abrir un formulario de combinación
manual que empieza con los campos locales y publica el resultado contra la
versión remota observada. El resto de las
incidencias puede seguir sincronizándose mientras se resuelve el conflicto.
Las incidencias también se pueden eliminar sin conexión. Si otro dispositivo
las edita antes de que llegue la eliminación, la app muestra el conflicto y
permite conservar la versión del servidor o confirmar la eliminación.

```bash
python3 -m bitacora.servidor --db servidor.sqlite
```

La primera visita requiere que el servidor esté en marcha. En `localhost`, la
página, los iconos de instalación y sus recursos se guardan en la caché del
navegador para volver a abrir la interfaz sin conexión.
Al actualizar esos recursos, se incrementa la versión de caché del service
worker para que las instalaciones existentes reciban los archivos nuevos. Si
una app abierta recibe una versión nueva, ofrece recargarla cuando el usuario
esté listo.
Las pestañas de Bitácora cierran su conexión cuando otra inicia una migración
de IndexedDB. Si una pestaña antigua no la libera, Bitácora indica que la cierres
y recargues la pestaña actual.
En navegadores compatibles aparecerá **Instalar app**; en los demás se puede
usar la opción de instalación propia del navegador.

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
Si el servidor auxiliar no arranca, la app informa si el puerto está ocupado y
muestra las últimas líneas de salida disponibles para facilitar el diagnóstico;
el panel técnico permite copiarlas para compartir el error y reintentar el
servidor local sin cerrar la app.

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

El workflow **Build Windows MSI** también genera el instalador en GitHub Actions
al abrir un pull request hacia `main`, subir cambios a `main` o ejecutarse
manualmente. Descarga el archivo `bitacora-windows-msi` desde los artefactos de
la ejecución; se conserva durante 14 días.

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
Al compartir un enlace de incidencia desde el escritorio, la app usa esa
dirección de red; activa el acceso local antes de compartirlo.
Al cambiar el servidor, Bitácora reinicia el cursor para descargar una
instantánea completa. Si hay operaciones pendientes, pide confirmación porque
se intentarán enviar al servidor seleccionado.

El modo de red local no ofrece autenticación ni cifrado TLS; úsalo solo en una
red de confianza y con datos de prueba. Si el servidor incluido no se puede
iniciar, la ventana sigue permitiendo guardar incidencias localmente y muestra
el motivo del fallo junto al estado sin conexión.

### Comprobar los reintentos automáticos

1. Arranca el servidor y abre la interfaz. Crea una incidencia y comprueba que se sincroniza.
2. Detén el servidor, pero deja activa la conexión a Internet del equipo.
3. Edita una incidencia. Quedará guardada en IndexedDB y la pantalla indicará que el servidor no está disponible.
4. Mantén la pestaña abierta. La aplicación volverá a intentarlo con esperas crecientes alrededor de 1, 2, 4, 8 segundos y así sucesivamente, con una variación aleatoria del 20 % para repartir las peticiones de varios dispositivos. El máximo sigue siendo 60 segundos. Al completar una sincronización, vuelve a empezar por alrededor de 1 segundo.
5. Inicia de nuevo el servidor. El siguiente intento automático enviará la edición pendiente. Comprueba que queda sincronizada y que el servidor mantiene una sola incidencia con la versión esperada.
6. Repite el caso cerrando y abriendo la pestaña mientras el servidor está detenido. Al abrir la app se hace un intento inmediato y se conserva la cola local.

El botón «Sincronizar» y los eventos de reconexión y regreso a la pestaña provocan un intento inmediato. Si el dispositivo se desconecta completamente, el temporizador se pausa y la reconexión vuelve a disparar la sincronización.
Cada petición HTTP de la interfaz tiene un límite de espera de 10 segundos. Si
la conexión queda bloqueada sin responder, se cancela la petición y se trata
como un fallo temporal para que la cola local siga intacta y se programe otro
intento.
