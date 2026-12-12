#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{
    collections::VecDeque,
    fs,
    io::{ErrorKind, Read, Write},
    net::{Ipv6Addr, SocketAddr, TcpStream},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    thread,
    time::{Duration, Instant},
};

use tauri::{AppHandle, Manager, RunEvent, State};
use tauri_plugin_shell::{
    process::{CommandChild, CommandEvent},
    ShellExt,
};

const VERSION_API: u64 = 1;

struct BackendState {
    configuracion: Mutex<()>,
    url: Mutex<String>,
    procesos: Mutex<Vec<CommandChild>>,
    compartir: Mutex<bool>,
    direcciones_lan: Mutex<Vec<String>>,
    error_inicio: Mutex<Option<String>>,
    datos: PathBuf,
    archivo_configuracion: PathBuf,
    archivo_compartir: PathBuf,
}

struct ErrorInicioServidor {
    mensaje: String,
    proceso: Option<CommandChild>,
}

#[tauri::command]
fn backend_url(backend: State<'_, BackendState>) -> Result<String, String> {
    let _configuracion = backend
        .configuracion
        .lock()
        .map_err(|_| "No se pudo leer la configuración del servidor.".to_string())?;
    backend
        .url
        .lock()
        .map(|url| url.clone())
        .map_err(|_| "No se pudo leer la configuración del servidor.".into())
}

#[tauri::command]
fn backend_startup_error(backend: State<'_, BackendState>) -> Result<Option<String>, String> {
    backend
        .error_inicio
        .lock()
        .map(|error| error.clone())
        .map_err(|_| "No se pudo leer el estado del servidor local.".into())
}

fn validar_url(valor: &str) -> Result<Option<String>, String> {
    let valor = valor.trim();
    let valor = valor.strip_suffix('/').unwrap_or(valor);
    if valor.is_empty() {
        return Ok(None);
    }
    let (esquema, autoridad) = if let Some(host) = valor.strip_prefix("http://") {
        ("http", host)
    } else if let Some(host) = valor.strip_prefix("https://") {
        ("https", host)
    } else {
        return Err("La dirección debe empezar por http:// o https://".into());
    };
    if autoridad.is_empty()
        || autoridad.chars().any(|caracter| {
            caracter.is_whitespace() || caracter.is_control() || "/?#@".contains(caracter)
        })
    {
        return Err("Introduce un servidor válido, sin ruta, usuario ni contraseña.".into());
    }
    validar_autoridad(autoridad)?;
    Ok(Some(format!("{esquema}://{autoridad}")))
}

fn validar_autoridad(autoridad: &str) -> Result<(), String> {
    let error = "Introduce un host válido y un puerto entre 1 y 65535.";
    if let Some(resto) = autoridad.strip_prefix('[') {
        let Some((direccion, sufijo)) = resto.split_once(']') else {
            return Err(error.into());
        };
        direccion.parse::<Ipv6Addr>().map_err(|_| error)?;
        if sufijo.is_empty() {
            return Ok(());
        }
        let Some(puerto) = sufijo.strip_prefix(':') else {
            return Err(error.into());
        };
        validar_puerto(puerto, error)
    } else {
        let mut partes = autoridad.split(':');
        let host = partes.next().unwrap_or_default();
        let puerto = partes.next();
        if partes.next().is_some() || !validar_nombre_host(host) {
            return Err(error.into());
        }
        if let Some(puerto) = puerto {
            validar_puerto(puerto, error)?;
        }
        Ok(())
    }
}

fn validar_nombre_host(host: &str) -> bool {
    let host = host.strip_suffix('.').unwrap_or(host);
    !host.is_empty()
        && host.len() <= 253
        && host.split('.').all(|etiqueta| {
            let bytes = etiqueta.as_bytes();
            (1..=63).contains(&bytes.len())
                && bytes.first().is_some_and(u8::is_ascii_alphanumeric)
                && bytes.last().is_some_and(u8::is_ascii_alphanumeric)
                && bytes
                    .iter()
                    .all(|byte| byte.is_ascii_alphanumeric() || *byte == b'-')
        })
}

fn validar_puerto(puerto: &str, error: &str) -> Result<(), String> {
    match puerto.parse::<u16>() {
        Ok(numero) if numero > 0 => Ok(()),
        _ => Err(error.into()),
    }
}

fn es_servidor_local(url: &str) -> bool {
    matches!(url, "http://127.0.0.1:8000" | "http://localhost:8000")
}

fn consultar_servidor_local(ruta: &str) -> Option<(u16, String)> {
    let direccion = SocketAddr::from(([127, 0, 0, 1], 8000));
    let Ok(mut conexion) = TcpStream::connect_timeout(&direccion, Duration::from_millis(200))
    else {
        return None;
    };
    let _ = conexion.set_read_timeout(Some(Duration::from_millis(300)));
    if conexion
        .write_all(
            format!("GET {ruta} HTTP/1.0\r\nHost: localhost\r\nConnection: close\r\n\r\n")
                .as_bytes(),
        )
        .is_err()
    {
        return None;
    }
    let mut respuesta = Vec::new();
    if conexion
        .take(64 * 1024)
        .read_to_end(&mut respuesta)
        .is_err()
    {
        return None;
    }
    let respuesta = String::from_utf8_lossy(&respuesta);
    let (cabeceras, cuerpo) = respuesta.split_once("\r\n\r\n")?;
    let codigo = cabeceras
        .lines()
        .next()?
        .split_whitespace()
        .nth(1)?
        .parse()
        .ok()?;
    Some((codigo, cuerpo.to_string()))
}

fn servicio_disponible() -> bool {
    match consultar_servidor_local("/salud") {
        Some((200, cuerpo)) => {
            serde_json::from_str::<serde_json::Value>(&cuerpo).is_ok_and(|salud| {
                salud.get("aplicacion").and_then(serde_json::Value::as_str) == Some("bitacora")
                    && salud.get("estado").and_then(serde_json::Value::as_str) == Some("ok")
                    && salud.get("version").and_then(serde_json::Value::as_u64) == Some(VERSION_API)
            })
        }
        Some((404, _)) => {
            let Some((200, cuerpo)) = consultar_servidor_local("/incidencias") else {
                return false;
            };
            incidencias_legacy_compatibles(&cuerpo)
        }
        _ => false,
    }
}

fn primer_objeto_array(cuerpo: &str) -> Option<&str> {
    let contenido = cuerpo.trim().strip_prefix('[')?.trim_start();
    if contenido == "]" {
        return None;
    }
    let bytes = contenido.as_bytes();
    if bytes.first() != Some(&b'{') {
        return None;
    }
    let mut profundidad = 0usize;
    let mut en_cadena = false;
    let mut escape = false;
    for (indice, byte) in bytes.iter().enumerate() {
        if en_cadena {
            if escape {
                escape = false;
            } else if *byte == b'\\' {
                escape = true;
            } else if *byte == b'"' {
                en_cadena = false;
            }
            continue;
        }
        match *byte {
            b'"' => en_cadena = true,
            b'{' => profundidad += 1,
            b'}' => {
                profundidad -= 1;
                if profundidad == 0 {
                    return Some(&contenido[..=indice]);
                }
            }
            _ => {}
        }
    }
    None
}

fn uuid_canonico(valor: &str) -> bool {
    let bytes = valor.as_bytes();
    bytes.len() == 36
        && bytes.iter().enumerate().all(|(indice, byte)| {
            if matches!(indice, 8 | 13 | 18 | 23) {
                *byte == b'-'
            } else {
                byte.is_ascii_digit() || matches!(*byte, b'a'..=b'f')
            }
        })
}

fn incidencias_legacy_compatibles(cuerpo: &str) -> bool {
    let Some(contenido) = cuerpo.trim().strip_prefix('[') else {
        return false;
    };
    if contenido.trim() == "]" {
        return true;
    }
    let Some(primera) = primer_objeto_array(cuerpo) else {
        return false;
    };
    serde_json::from_str::<serde_json::Value>(primera).is_ok_and(|incidencia| {
        let id = incidencia.get("id").and_then(serde_json::Value::as_str);
        let titulo = incidencia.get("titulo").and_then(serde_json::Value::as_str);
        let descripcion = incidencia
            .get("descripcion")
            .and_then(serde_json::Value::as_str);
        let estado = incidencia.get("estado").and_then(serde_json::Value::as_str);
        id.is_some_and(uuid_canonico)
            && titulo.is_some_and(|valor| !valor.trim().is_empty() && valor.chars().count() <= 160)
            && descripcion.is_some_and(|valor| valor.chars().count() <= 4000)
            && matches!(estado, Some("abierta" | "en_curso" | "cerrada"))
            && incidencia
                .get("version")
                .and_then(serde_json::Value::as_u64)
                .is_some_and(|version| version > 0)
    })
}

fn esperar_puerto(archivo: &Path) -> Option<Vec<String>> {
    let limite = Instant::now() + Duration::from_secs(8);
    while Instant::now() < limite {
        if let Ok(contenido) = fs::read_to_string(archivo) {
            let mut lineas = contenido.lines();
            if let Some(linea_puerto) = lineas.next() {
                let Ok(puerto) = linea_puerto.trim().parse::<u16>() else {
                    thread::sleep(Duration::from_millis(50));
                    continue;
                };
                if puerto == 8000 {
                    let direccion = SocketAddr::from(([127, 0, 0, 1], puerto));
                    if TcpStream::connect_timeout(&direccion, Duration::from_millis(100)).is_ok() {
                        return Some(
                            lineas
                                .map(str::trim)
                                .filter(|ip| !ip.is_empty())
                                .map(|ip| format!("http://{ip}:{puerto}"))
                                .collect(),
                        );
                    }
                }
            }
        }
        thread::sleep(Duration::from_millis(50));
    }
    None
}

fn iniciar_servidor(
    app: &AppHandle,
    datos: &Path,
    host: &str,
) -> Result<(String, Option<CommandChild>, Vec<String>), ErrorInicioServidor> {
    let url = "http://127.0.0.1:8000".to_string();
    let archivo_puerto = datos.join("puerto-servidor.txt");
    let _ = fs::remove_file(&archivo_puerto);
    let base_datos = datos.join("servidor.sqlite");
    let argumentos = [
        "--db".to_string(),
        base_datos.to_string_lossy().into_owned(),
        "--host".to_string(),
        host.to_string(),
        "--puerto".to_string(),
        "8000".to_string(),
        "--puerto-archivo".to_string(),
        archivo_puerto.to_string_lossy().into_owned(),
    ];
    let comando = app
        .shell()
        .sidecar("binaries/bitacora-server")
        .map_err(|error| ErrorInicioServidor {
            mensaje: error.to_string(),
            proceso: None,
        })?;
    let (mut eventos, proceso) = match comando.args(argumentos.clone()).spawn() {
        Ok(proceso) => proceso,
        Err(error_ruta_configurada) => {
            let comando_alternativo = app
                .shell()
                .sidecar("bitacora-server")
                .map_err(|error| ErrorInicioServidor {
                    mensaje: format!(
                        "No se pudo resolver el servidor en las rutas configurada y alternativa: {error_ruta_configurada}; {error}"
                    ),
                    proceso: None,
                })?;
            comando_alternativo
                .args(argumentos)
                .spawn()
                .map_err(|error_ruta_alternativa| ErrorInicioServidor {
                    mensaje: format!(
                        "No se pudo iniciar el servidor integrado. Ruta configurada: {error_ruta_configurada}. Ruta alternativa junto a la aplicación: {error_ruta_alternativa}."
                    ),
                    proceso: None,
                })?
        }
    };

    let salida_reciente = Arc::new(Mutex::new(VecDeque::new()));
    let salida_servidor = Arc::clone(&salida_reciente);
    tauri::async_runtime::spawn(async move {
        while let Some(evento) = eventos.recv().await {
            let (canal, texto) = match evento {
                CommandEvent::Stdout(salida) => {
                    ("salida", String::from_utf8_lossy(&salida).into_owned())
                }
                CommandEvent::Stderr(salida) => {
                    ("error", String::from_utf8_lossy(&salida).into_owned())
                }
                CommandEvent::Error(error) => ("error", error),
                CommandEvent::Terminated(resultado) => {
                    if let Ok(mut lineas) = salida_servidor.lock() {
                        lineas.push_back(format!(
                            "El proceso terminó con código {:?}.",
                            resultado.code
                        ));
                        while lineas.len() > 8 {
                            lineas.pop_front();
                        }
                    }
                    break;
                }
                _ => continue,
            };
            if let Ok(mut lineas) = salida_servidor.lock() {
                for linea in texto
                    .lines()
                    .map(str::trim)
                    .filter(|linea| !linea.is_empty())
                {
                    let linea = linea.chars().take(400).collect::<String>();
                    lineas.push_back(format!("{canal}: {linea}"));
                    while lineas.len() > 8 {
                        lineas.pop_front();
                    }
                }
            }
        }
    });

    let Some(direcciones_lan) = esperar_puerto(&archivo_puerto) else {
        let error_limpieza = detener_servidor_local(proceso).err();
        let mensaje_inicio = if servicio_disponible() {
            "El servidor de Bitácora respondió, pero no publicó el estado de arranque esperado."
        } else if consultar_servidor_local("/salud").is_some() {
            "El puerto 8000 está ocupado por un servicio que no es compatible con Bitácora."
        } else {
            "El servidor local no pudo iniciar en el puerto 8000. Comprueba que el puerto esté libre y vuelve a abrir la app."
        };
        let detalle = salida_reciente
            .lock()
            .ok()
            .map(|lineas| lineas.iter().cloned().collect::<Vec<_>>().join("\n"))
            .unwrap_or_default();
        let mensaje_inicio = if detalle.is_empty() {
            mensaje_inicio.to_string()
        } else {
            format!("{mensaje_inicio}\nSalida reciente del servidor:\n{detalle}")
        };
        let mensaje = error_limpieza.map_or_else(
            || mensaje_inicio.clone(),
            |error| {
                format!(
                    "{mensaje_inicio}\nAdemás, no se pudo detener correctamente el proceso iniciado: {error}"
                )
            },
        );
        return Err(ErrorInicioServidor {
            mensaje,
            proceso: None,
        });
    };
    Ok((url, Some(proceso), direcciones_lan))
}

fn esperar_puerto_libre() -> bool {
    let direccion = SocketAddr::from(([127, 0, 0, 1], 8000));
    let limite = Instant::now() + Duration::from_secs(3);
    while Instant::now() < limite {
        match TcpStream::connect_timeout(&direccion, Duration::from_millis(100)) {
            Err(error) if error.kind() == ErrorKind::ConnectionRefused => return true,
            Err(error) if error.kind() == ErrorKind::AddrNotAvailable => return true,
            _ => {}
        }
        thread::sleep(Duration::from_millis(50));
    }
    false
}

fn detener_servidor_local(proceso: CommandChild) -> Result<(), String> {
    let error_detencion = proceso.kill().err();
    if esperar_puerto_libre() {
        return Ok(());
    }
    Err(error_detencion.map_or_else(
        || "El proceso no liberó el puerto 8000 después de detenerse.".to_string(),
        |error| format!("No se pudo detener el proceso: {error}"),
    ))
}

fn detener_procesos(procesos: &mut Vec<CommandChild>) -> Option<String> {
    let errores = procesos
        .drain(..)
        .filter_map(|proceso| proceso.kill().err().map(|error| error.to_string()))
        .collect::<Vec<_>>();
    (!errores.is_empty()).then(|| errores.join("; "))
}

fn estado_compartir(compartir: bool, direcciones: &[String]) -> String {
    format!(
        "{}\n{}",
        if compartir { "1" } else { "0" },
        direcciones.join("\n")
    )
}

fn desactivar_compartir_persistente(archivo: &Path) -> Result<(), std::io::Error> {
    match fs::write(archivo, "0") {
        Ok(()) => Ok(()),
        Err(error) => match fs::remove_file(archivo) {
            Ok(()) => Ok(()),
            Err(error_borrar) if error_borrar.kind() == ErrorKind::NotFound => Ok(()),
            Err(_) => Err(error),
        },
    }
}

fn persistir_estado_compartir(archivo: &Path, activo: bool) -> Result<(), std::io::Error> {
    if activo {
        fs::write(archivo, "1")
    } else {
        desactivar_compartir_persistente(archivo)
    }
}

fn leer_archivo_opcional(archivo: &Path) -> Result<Option<Vec<u8>>, std::io::Error> {
    match fs::read(archivo) {
        Ok(contenido) => Ok(Some(contenido)),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn restaurar_archivo(archivo: &Path, contenido: Option<&[u8]>) -> Result<(), std::io::Error> {
    match contenido {
        Some(contenido) => fs::write(archivo, contenido),
        None => match fs::remove_file(archivo) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error),
        },
    }
}

fn restaurar_configuracion_servidor(
    archivo_configuracion: &Path,
    configuracion_anterior: Option<&[u8]>,
    archivo_compartir: &Path,
    compartir_anterior: Option<&[u8]>,
) -> Vec<String> {
    [
        restaurar_archivo(archivo_configuracion, configuracion_anterior).err(),
        restaurar_archivo(archivo_compartir, compartir_anterior).err(),
    ]
    .into_iter()
    .flatten()
    .map(|error| error.to_string())
    .collect()
}

fn actualizar_estado_red(
    backend: &BackendState,
    compartir: bool,
    direcciones: Vec<String>,
    url: String,
) -> Result<(), String> {
    let mut compartir_actual = backend
        .compartir
        .lock()
        .map_err(|_| "No se pudo actualizar el estado de red.".to_string())?;
    let mut direcciones_actuales = backend
        .direcciones_lan
        .lock()
        .map_err(|_| "No se pudo actualizar el estado de red.".to_string())?;
    let mut url_actual = backend
        .url
        .lock()
        .map_err(|_| "No se pudo actualizar el servidor.".to_string())?;
    *compartir_actual = compartir;
    *direcciones_actuales = direcciones;
    *url_actual = url;
    Ok(())
}

#[tauri::command]
fn backend_lan_status(backend: State<'_, BackendState>) -> Result<String, String> {
    let _configuracion = backend
        .configuracion
        .lock()
        .map_err(|_| "No se pudo leer el estado de red.".to_string())?;
    let compartir = backend
        .compartir
        .lock()
        .map(|valor| *valor)
        .map_err(|_| "No se pudo leer el estado de red.".to_string())?;
    let direcciones = backend
        .direcciones_lan
        .lock()
        .map(|valor| valor.clone())
        .map_err(|_| "No se pudo leer el estado de red.".to_string())?;
    Ok(estado_compartir(compartir, &direcciones))
}

#[tauri::command]
fn set_lan_sharing(
    enabled: bool,
    app: AppHandle,
    backend: State<'_, BackendState>,
) -> Result<String, String> {
    let _configuracion = backend
        .configuracion
        .lock()
        .map_err(|_| "No se pudo actualizar la configuración del servidor.".to_string())?;
    let url = backend
        .url
        .lock()
        .map_err(|_| "No se pudo leer el servidor seleccionado.".to_string())?
        .clone();
    if !es_servidor_local(&url) {
        return Err("Selecciona el servidor local antes de compartir este equipo.".into());
    }
    let actual = backend
        .compartir
        .lock()
        .map_err(|_| "No se pudo leer el estado de red.".to_string())?;
    if *actual == enabled {
        let direcciones = backend
            .direcciones_lan
            .lock()
            .map_err(|_| "No se pudo leer el estado de red.".to_string())?;
        return Ok(estado_compartir(enabled, &direcciones));
    }
    let estado_anterior = *actual;
    drop(actual);

    let mut procesos = backend
        .procesos
        .lock()
        .map_err(|_| "No se pudo reiniciar el servidor.".to_string())?;
    if procesos.is_empty() {
        return Err("Cierra el servidor externo antes de cambiar su acceso de red.".into());
    }
    if let Err(error) = persistir_estado_compartir(&backend.archivo_compartir, enabled) {
        return Err(error.to_string());
    }

    let error_detencion = detener_procesos(&mut procesos);
    if !esperar_puerto_libre() {
        let detalle_detencion = error_detencion.unwrap_or_else(|| {
            "el proceso no liberó el puerto 8000 tras la solicitud de cierre".to_string()
        });
        let error_persistencia =
            persistir_estado_compartir(&backend.archivo_compartir, estado_anterior).err();
        return Err(error_persistencia.map_or_else(
            || format!("No se pudo detener el servidor para cambiar el acceso LAN: {detalle_detencion}"),
            |persistencia| format!(
                "No se pudo detener el servidor para cambiar el acceso LAN: {detalle_detencion}. Tampoco se pudo restaurar la preferencia anterior: {persistencia}"
            ),
        ));
    }
    procesos.clear();
    drop(procesos);

    let host = if enabled { "0.0.0.0" } else { "127.0.0.1" };
    let (url, proceso, direcciones) = match iniciar_servidor(&app, &backend.datos, host) {
        Ok(resultado) => resultado,
        Err(error) => {
            let error_persistencia =
                desactivar_compartir_persistente(&backend.archivo_compartir).err();
            if let Some(proceso) = error.proceso {
                backend
                    .procesos
                    .lock()
                    .map_err(|_| "No se pudo guardar el proceso del servidor.".to_string())?
                    .push(proceso);
            }
            actualizar_estado_red(&backend, false, Vec::new(), "http://127.0.0.1:0".into())?;
            let mensaje = error_persistencia.map_or(error.mensaje.clone(), |persistencia| {
                format!(
                    "{} No se pudo guardar el acceso LAN como desactivado: {persistencia}",
                    error.mensaje
                )
            });
            return Err(mensaje);
        }
    };

    if let Some(proceso) = proceso {
        backend
            .procesos
            .lock()
            .map_err(|_| "No se pudo guardar el proceso del servidor.".to_string())?
            .push(proceso);
    }
    actualizar_estado_red(&backend, enabled, direcciones.clone(), url)?;
    Ok(estado_compartir(enabled, &direcciones))
}

#[tauri::command]
fn set_backend_url(
    url: String,
    app: AppHandle,
    backend: State<'_, BackendState>,
) -> Result<String, String> {
    let seleccionada = validar_url(&url)?;
    let _configuracion = backend
        .configuracion
        .lock()
        .map_err(|_| "No se pudo actualizar la configuración del servidor.".to_string())?;
    if let Some(url) = seleccionada.filter(|url| !es_servidor_local(url)) {
        let mut procesos_locales = backend
            .procesos
            .lock()
            .map_err(|_| "No se pudo actualizar el servidor.".to_string())?;
        let configuracion_anterior = leer_archivo_opcional(&backend.archivo_configuracion)
            .map_err(|error| error.to_string())?;
        let compartir_anterior =
            leer_archivo_opcional(&backend.archivo_compartir).map_err(|error| error.to_string())?;
        if let Err(error) = fs::write(&backend.archivo_configuracion, &url) {
            let error_restauracion = restaurar_archivo(
                &backend.archivo_configuracion,
                configuracion_anterior.as_deref(),
            )
            .err();
            return Err(error_restauracion.map_or_else(
                || error.to_string(),
                |restauracion| {
                    format!(
                        "{error}. No se pudo restaurar la configuración anterior: {restauracion}"
                    )
                },
            ));
        }
        if let Err(error) = persistir_estado_compartir(&backend.archivo_compartir, false) {
            let errores_restauracion = restaurar_configuracion_servidor(
                &backend.archivo_configuracion,
                configuracion_anterior.as_deref(),
                &backend.archivo_compartir,
                compartir_anterior.as_deref(),
            );
            return Err(if errores_restauracion.is_empty() {
                error.to_string()
            } else {
                format!(
                    "{error}. Falló la restauración de la configuración: {}",
                    errores_restauracion.join("; ")
                )
            });
        }
        if !procesos_locales.is_empty() {
            let error_detencion = detener_procesos(&mut procesos_locales);
            if !esperar_puerto_libre() {
                let detalle_detencion = error_detencion.unwrap_or_else(|| {
                    "el proceso no liberó el puerto 8000 tras la solicitud de cierre".to_string()
                });
                let errores_restauracion = restaurar_configuracion_servidor(
                    &backend.archivo_configuracion,
                    configuracion_anterior.as_deref(),
                    &backend.archivo_compartir,
                    compartir_anterior.as_deref(),
                );
                return Err(if errores_restauracion.is_empty() {
                    format!("No se pudo detener el servidor local: {detalle_detencion}")
                } else {
                    format!(
                        "No se pudo detener el servidor local: {detalle_detencion}. Falló la restauración: {}",
                        errores_restauracion.join("; ")
                    )
                });
            }
            procesos_locales.clear();
        }
        drop(procesos_locales);
        actualizar_estado_red(&backend, false, Vec::new(), url.clone())?;
        return Ok(url);
    }

    let mut proceso = backend
        .procesos
        .lock()
        .map_err(|_| "No se pudo actualizar el servidor.".to_string())?;
    let servidor_disponible = servicio_disponible();
    if !servidor_disponible && !proceso.is_empty() {
        let error_detencion = detener_procesos(&mut proceso);
        if !esperar_puerto_libre() {
            let detalle = error_detencion.map_or_else(
                || "el proceso anterior no liberó el puerto 8000".to_string(),
                |error| format!("no se pudo detener el proceso anterior: {error}"),
            );
            return Err(format!(
                "No se puede reintentar el servidor local: {detalle}."
            ));
        }
        proceso.clear();
    }
    let (url, mut nuevos_procesos, direcciones) = if servidor_disponible {
        ("http://127.0.0.1:8000".into(), None, Vec::new())
    } else {
        match iniciar_servidor(&app, &backend.datos, "127.0.0.1") {
            Ok(resultado) => resultado,
            Err(mut error) => {
                if let Some(nuevo) = error.proceso.take() {
                    proceso.push(nuevo);
                }
                return Err(error.mensaje);
            }
        }
    };
    if proceso.is_empty() {
        if let Err(error) = fs::write(&backend.archivo_compartir, "0") {
            let error_limpieza = nuevos_procesos
                .take()
                .and_then(|nuevo| detener_servidor_local(nuevo).err());
            return Err(error_limpieza.map_or_else(
                || error.to_string(),
                |limpieza| format!("{error}. No se pudo limpiar el servidor iniciado: {limpieza}"),
            ));
        }
    }
    if backend.archivo_configuracion.exists() {
        if let Err(error) = fs::remove_file(&backend.archivo_configuracion) {
            let error_limpieza = nuevos_procesos
                .take()
                .and_then(|nuevo| detener_servidor_local(nuevo).err());
            return Err(error_limpieza.map_or_else(
                || error.to_string(),
                |limpieza| format!("{error}. No se pudo limpiar el servidor iniciado: {limpieza}"),
            ));
        }
    }
    if let Some(nuevo) = nuevos_procesos {
        proceso.push(nuevo);
    }
    let (compartir, direcciones) = if proceso.is_empty() {
        (false, Vec::new())
    } else if !direcciones.is_empty() {
        (true, direcciones)
    } else {
        let compartir = *backend
            .compartir
            .lock()
            .map_err(|_| "No se pudo actualizar el estado de red.".to_string())?;
        let direcciones_actuales = backend
            .direcciones_lan
            .lock()
            .map_err(|_| "No se pudo actualizar el estado de red.".to_string())?
            .clone();
        (compartir, direcciones_actuales)
    };
    actualizar_estado_red(&backend, compartir, direcciones, url.clone())?;
    Ok(url)
}

fn main() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .setup(|app| {
            let datos = app.path().app_data_dir()?;
            fs::create_dir_all(&datos)?;
            let archivo_configuracion = datos.join("servidor-remoto.txt");
            let archivo_compartir = datos.join("compartir-red.txt");
            let solicitado_compartir =
                fs::read_to_string(&archivo_compartir).is_ok_and(|valor| valor.trim() == "1");
            let remoto = fs::read_to_string(&archivo_configuracion)
                .ok()
                .and_then(|valor| validar_url(&valor).ok().flatten())
                .filter(|url| !es_servidor_local(url));
            let (url, proceso, compartir, direcciones_lan, error_inicio) = match remoto {
                Some(url) => (url, None, false, Vec::new(), None),
                None if servicio_disponible() => (
                    "http://127.0.0.1:8000".into(),
                    None,
                    false,
                    Vec::new(),
                    None,
                ),
                None => {
                    let host = if solicitado_compartir {
                        "0.0.0.0"
                    } else {
                        "127.0.0.1"
                    };
                    match iniciar_servidor(app.handle(), &datos, host) {
                        Ok((url, proceso, ips)) => (url, proceso, solicitado_compartir, ips, None),
                        Err(error) => (
                            "http://127.0.0.1:0".into(),
                            error.proceso,
                            false,
                            Vec::new(),
                            Some(error.mensaje),
                        ),
                    }
                }
            };
            app.manage(BackendState {
                configuracion: Mutex::new(()),
                url: Mutex::new(url),
                procesos: Mutex::new(proceso.into_iter().collect()),
                compartir: Mutex::new(compartir),
                direcciones_lan: Mutex::new(direcciones_lan),
                error_inicio: Mutex::new(error_inicio),
                datos,
                archivo_configuracion,
                archivo_compartir,
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            backend_url,
            backend_startup_error,
            set_backend_url,
            backend_lan_status,
            set_lan_sharing
        ])
        .build(tauri::generate_context!())
        .expect("No se pudo preparar Bitácora");

    app.run(|app, evento| {
        if let RunEvent::Exit = evento {
            if let Some(backend) = app.try_state::<BackendState>() {
                if let Ok(mut procesos) = backend.procesos.lock() {
                    for hijo in procesos.drain(..) {
                        let _ = hijo.kill();
                    }
                }
            }
        }
    });
}
