use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{Manager, RunEvent};

struct ServerProcess(Mutex<Option<Child>>);

fn port_listening(port: u16) -> bool {
    TcpStream::connect_timeout(
        &format!("127.0.0.1:{port}").parse().unwrap(),
        Duration::from_millis(120),
    )
    .is_ok()
}

fn find_free_port(preferred: u16) -> u16 {
    if TcpListener::bind(("127.0.0.1", preferred)).is_ok() {
        return preferred;
    }
    TcpListener::bind(("127.0.0.1", 0))
        .and_then(|l| l.local_addr())
        .map(|addr| addr.port())
        .unwrap_or(preferred)
}

fn resolve_server_entry(app: &tauri::AppHandle) -> Option<(PathBuf, PathBuf)> {
    let mut candidates: Vec<PathBuf> = Vec::new();

    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.clone());
        if let Some(p1) = cwd.parent() {
            candidates.push(p1.to_path_buf());
            if let Some(p2) = p1.parent() {
                candidates.push(p2.to_path_buf());
                if let Some(p3) = p2.parent() {
                    candidates.push(p3.to_path_buf());
                }
            }
        }
    }

    if let Ok(res_dir) = app.path().resource_dir() {
        candidates.push(res_dir);
    }

    for root in candidates {
        let cli = root.join("packages/server/dist/cli.js");
        if cli.exists() {
            return Some((root, cli));
        }
    }
    None
}

fn spawn_local_server(app: &tauri::AppHandle) -> Option<(u16, Option<Child>)> {
    // Reuse an already running Vibe Edit server on default port 4173 if available
    if port_listening(4173) {
        return Some((4173, None));
    }

    let (root, cli_path) = resolve_server_entry(app)?;
    let port = find_free_port(4173);

    let child = Command::new("node")
        .arg(&cli_path)
        .arg("--port")
        .arg(port.to_string())
        .arg("--no-open")
        .current_dir(&root)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;

    let deadline = Instant::now() + Duration::from_secs(6);
    while Instant::now() < deadline {
        if port_listening(port) {
            return Some((port, Some(child)));
        }
        std::thread::sleep(Duration::from_millis(80));
    }

    Some((port, Some(child)))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .manage(ServerProcess(Mutex::new(None)))
        .setup(|app| {
            let handle = app.handle().clone();
            if let Some((port, maybe_child)) = spawn_local_server(&handle) {
                if let Some(child) = maybe_child {
                    if let Ok(mut guard) = app.state::<ServerProcess>().0.lock() {
                        *guard = Some(child);
                    }
                }
                // In release builds, point the window at the same-origin local studio server
                // so /api/*, byte-range /media/*, and /ws work identically to browser Studio.
                if !cfg!(debug_assertions) {
                    if let Some(window) = app.get_webview_window("main") {
                        let url = format!("http://127.0.0.1:{port}");
                        if let Ok(parsed) = url.parse() {
                            let _ = window.navigate(parsed);
                        }
                    }
                }
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Vibe Edit desktop shell");

    app.run(|app_handle, event| {
        if matches!(event, RunEvent::Exit | RunEvent::ExitRequested { .. }) {
            if let Ok(mut guard) = app_handle.state::<ServerProcess>().0.lock() {
                if let Some(mut child) = guard.take() {
                    let _ = child.kill();
                    let _ = child.wait();
                }
            }
        }
    });
}
