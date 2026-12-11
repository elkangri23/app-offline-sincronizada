#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{
    fs,
    io::{ErrorKind, Read, Write},
    net::{Ipv6Addr, SocketAddr, TcpStream},
    path::{Path, PathBuf},
    sync::Mutex,
    thread,
    time::{Duration, Instant},
};

use tauri::{AppHandle, Manager, RunEvent, State};
use tauri_plugin_shell::{process::CommandChild, ShellExt};

struct BackendState {
    configuracion: Mutex<()>,
    url: Mutex<String>,
    proceso: Mutex<Option<CommandChild>>,
    compartir: Mutex<bool>,
    direcciones_lan: Mutex<Vec<String>>,
    error_inicio: Mutex<Option<String>>,
    datos: PathBuf,
    archivo_configuracion: PathBuf,
    archivo_compartir: PathBuf,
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
        if partes.next().is_some()
            || host.is_empty()
            || !host.chars().all(|caracter| {
                caracter.is_ascii_alphanumeric() || matches!(caracter, '.' | '-')
            })
        {
            return Err(error.into());
        }
        if let Some(puerto) = puerto {
            validar_puerto(puerto, error)?;
        }
        Ok(())
    }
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
        .write_all(format!("GET {ruta} HTTP/1.0\r\nHost: localhost\r\nConnection: close\r\n\r\n").as_bytes())
        .is_err()
    {
        return None;
    }
    let mut respuesta = Vec::new();
    if conexion.take(64 * 1024).read_to_end(&mut respuesta).is_err() {
        return None;
    }
    let respuesta = String::from_utf8_lossy(&respuesta);
    let (cabeceras, cuerpo) = respuesta.split_once("\r\n\r\n")?;
    let codigo = cabeceras.lines().next()?.split_whitespace().nth(1)?.parse().ok()?;
    Some((codigo, cuerpo.to_string()))
}

fn servicio_disponible() -> bool {
    match consultar_servidor_local("/salud") {
        Some((200, cuerpo)) => serde_json::from_str::<serde_json::Value>(&cuerpo)
            .is_ok_and(|salud| {
                salud.get("aplicacion").and_then(serde_json::Value::as_str) == Some("bitacora")
                    && salud.get("estado").and_then(serde_json::Value::as_str) == Some("ok")
                    && salud.get("version").and_then(serde_json::Value::as_u64) == Some(1)
            }),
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
        incidencia.get("id").and_then(serde_json::Value::as_str).is_some()
            && incidencia.get("titulo").and_then(serde_json::Value::as_str).is_some()
            && incidencia.get("descripcion").and_then(serde_json::Value::as_str).is_some()
            && incidencia.get("estado").and_then(serde_json::Value::as_str).is_some()
            && incidencia.get("version").and_then(serde_json::Value::as_u64).is_some()
    })
}

fn esperar_puerto(archivo: &Path) -> Option<Vec<String>> {
    let limite = Instant::now() + Duration::from_secs(8);
    while Instant::now() < limite {
        if let Ok(contenido) = fs::read_to_string(archivo) {
            if let Ok(puerto) = contenido.trim().parse::<u16>() {
                if puerto == 8000 {
                    let direccion = SocketAddr::from(([127, 0, 0, 1], puerto));
                    if TcpStream::connect_timeout(&direccion, Duration::from_millis(100)).is_ok() {
                        return Some(
                            contenido
                                .lines()
                                .skip(1)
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
) -> Result<(String, Option<CommandChild>, Vec<String>), String> {
    let url = "http://127.0.0.1:8000".to_string();
    let archivo_puerto = datos.join("puerto-servidor.txt");
    let _ = fs::remove_file(&archivo_puerto);
    let base_datos = datos.join("servidor.sqlite");
    let comando = app
        .shell()
        .sidecar("binaries/bitacora-server")
        .map_err(|error| error.to_string())?;
    let (mut eventos, proceso) = comando
        .arg("--db")
        .arg(base_datos.to_string_lossy().to_string())
        .arg("--host")
        .arg(host)
        .arg("--puerto")
        .arg("8000")
        .arg("--puerto-archivo")
        .arg(archivo_puerto.to_string_lossy().to_string())
        .spawn()
        .map_err(|error| error.to_string())?;

    let Some(direcciones_lan) = esperar_puerto(&archivo_puerto) else {
        let _ = proceso.kill();
        return Err("El servidor local no pudo iniciar en el puerto 8000.".into());
    };
    tauri::async_runtime::spawn(async move { while eventos.recv().await.is_some() {} });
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

fn estado_compartir(compartir: bool, direcciones: &[String]) -> String {
    format!(
        "{}\n{}",
        if compartir { "1" } else { "0" },
        direcciones.join("\n")
    )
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
        .unwrap_or(false);
    let direcciones = backend
        .direcciones_lan
        .lock()
        .map(|valor| valor.clone())
        .unwrap_or_default();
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
    drop(actual);

    let mut procesos = backend
        .proceso
        .lock()
        .map_err(|_| "No se pudo reiniciar el servidor.".to_string())?;
    let Some(proceso) = procesos.take() else {
        return Err("Cierra el servidor externo antes de cambiar su acceso de red.".into());
    };
    let persistencia = if enabled {
        fs::write(&backend.archivo_compartir, "1")
    } else if backend.archivo_compartir.exists() {
        fs::remove_file(&backend.archivo_compartir)
    } else {
        Ok(())
    };
    if let Err(error) = persistencia {
        *procesos = Some(proceso);
        return Err(error.to_string());
    }
    drop(procesos);
    let _ = proceso.kill();
    if !esperar_puerto_libre() {
        *backend.compartir.lock().unwrap() = false;
        backend.direcciones_lan.lock().unwrap().clear();
        *backend.url.lock().unwrap() = "http://127.0.0.1:0".into();
        return Err("No se pudo liberar el puerto 8000 para reiniciar el servidor.".into());
    }

    let host = if enabled { "0.0.0.0" } else { "127.0.0.1" };
    let (url, proceso, direcciones) = match iniciar_servidor(&app, &backend.datos, host) {
        Ok(resultado) => resultado,
        Err(error) => {
            *backend.compartir.lock().unwrap() = false;
            backend.direcciones_lan.lock().unwrap().clear();
            *backend.url.lock().unwrap() = "http://127.0.0.1:0".into();
            return Err(error);
        }
    };

    *backend.proceso.lock().unwrap() = proceso;
    *backend.compartir.lock().unwrap() = enabled;
    *backend.direcciones_lan.lock().unwrap() = direcciones.clone();
    *backend.url.lock().unwrap() = url;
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
        let mut proceso_local = backend
            .proceso
            .lock()
            .map_err(|_| "No se pudo actualizar el servidor.".to_string())?;
        fs::write(&backend.archivo_configuracion, &url).map_err(|error| error.to_string())?;
        if let Some(mut proceso) = proceso_local.take() {
            let _ = proceso.kill();
            let _ = esperar_puerto_libre();
        }
        drop(proceso_local);
        let _ = fs::remove_file(&backend.archivo_compartir);
        *backend
            .compartir
            .lock()
            .map_err(|_| "No se pudo actualizar el estado de red.".to_string())? = false;
        backend
            .direcciones_lan
            .lock()
            .map_err(|_| "No se pudo actualizar el estado de red.".to_string())?
            .clear();
        *backend
            .url
            .lock()
            .map_err(|_| "No se pudo actualizar el servidor.".to_string())? = url.clone();
        return Ok(url);
    }

    let mut proceso = backend
        .proceso
        .lock()
        .map_err(|_| "No se pudo actualizar el servidor.".to_string())?;
    let (url, mut nuevo_proceso, direcciones) = if servicio_disponible() {
        ("http://127.0.0.1:8000".into(), None, Vec::new())
    } else {
        iniciar_servidor(&app, &backend.datos, "127.0.0.1")?
    };
    if backend.archivo_configuracion.exists() {
        if let Err(error) = fs::remove_file(&backend.archivo_configuracion) {
            if let Some(mut nuevo) = nuevo_proceso.take() {
                let _ = nuevo.kill();
                let _ = esperar_puerto_libre();
            }
            return Err(error.to_string());
        }
    }
    if let Some(nuevo) = nuevo_proceso {
        if let Some(anterior) = proceso.replace(nuevo) {
            let _ = anterior.kill();
        }
    }
    if proceso.is_none() {
        *backend.compartir.lock().unwrap() = false;
        backend.direcciones_lan.lock().unwrap().clear();
        let _ = fs::remove_file(&backend.archivo_compartir);
    } else if !direcciones.is_empty() {
        *backend.compartir.lock().unwrap() = true;
        *backend.direcciones_lan.lock().unwrap() = direcciones;
    }
    *backend
        .url
        .lock()
        .map_err(|_| "No se pudo actualizar el servidor.".to_string())? = url.clone();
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
                None if servicio_disponible() => {
                    ("http://127.0.0.1:8000".into(), None, false, Vec::new(), None)
                }
                None => {
                    let host = if solicitado_compartir {
                        "0.0.0.0"
                    } else {
                        "127.0.0.1"
                    };
                    match iniciar_servidor(app.handle(), &datos, host) {
                        Ok((url, proceso, ips)) => {
                            (url, proceso, solicitado_compartir, ips, None)
                        }
                        Err(error) => (
                            "http://127.0.0.1:0".into(),
                            None,
                            false,
                            Vec::new(),
                            Some(error),
                        ),
                    }
                }
            };
            app.manage(BackendState {
                configuracion: Mutex::new(()),
                url: Mutex::new(url),
                proceso: Mutex::new(proceso),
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
                if let Ok(mut proceso) = backend.proceso.lock() {
                    if let Some(hijo) = proceso.take() {
                        let _ = hijo.kill();
                    }
                }
            }
        }
    });
}
