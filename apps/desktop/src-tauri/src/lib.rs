use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{DragDropEvent, Manager, RunEvent, WindowEvent};

struct ServerProcess(Mutex<Option<Child>>);

const VIDEO_EXTS: &[&str] = &["mp4", "mov", "m4v", "mkv", "mxf", "webm"];

fn enriched_path() -> String {
    let mut dirs: Vec<String> = Vec::new();
    #[cfg(target_os = "macos")]
    {
        dirs.push("/opt/homebrew/bin".into());
        dirs.push("/opt/homebrew/sbin".into());
        dirs.push("/usr/local/bin".into());
    }
    if let Ok(home) = std::env::var("HOME") {
        dirs.push(format!("{home}/.local/bin"));
        dirs.push(format!("{home}/.cargo/bin"));
        dirs.push(format!("{home}/.nvm/versions/node/current/bin"));
    }
    if let Ok(existing) = std::env::var("PATH") {
        for part in std::env::split_paths(&existing) {
            if let Some(s) = part.to_str() {
                if !s.is_empty() && !dirs.iter().any(|d| d == s) {
                    dirs.push(s.to_string());
                }
            }
        }
    }
    let sep = if cfg!(windows) { ";" } else { ":" };
    dirs.join(sep)
}

fn find_node(path_env: &str) -> String {
    let bin_name = if cfg!(windows) { "node.exe" } else { "node" };
    for dir in std::env::split_paths(path_env) {
        let candidate = dir.join(bin_name);
        if candidate.is_file() {
            return candidate.to_string_lossy().into_owned();
        }
    }
    bin_name.to_string()
}

fn is_video_file(p: &Path) -> bool {
    p.extension()
        .and_then(|e| e.to_str())
        .map(|ext| VIDEO_EXTS.contains(&ext.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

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
    let path_env = enriched_path();
    let node_bin = find_node(&path_env);

    let child = Command::new(&node_bin)
        .arg(&cli_path)
        .arg("serve")
        .arg("--port")
        .arg(port.to_string())
        .arg("--no-open")
        .current_dir(&root)
        .env("PATH", &path_env)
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

#[cfg(target_os = "macos")]
fn install_native_menu(app: &tauri::App) -> tauri::Result<()> {
    use tauri::menu::{MenuBuilder, SubmenuBuilder};
    let app_menu = SubmenuBuilder::new(app, "Vibe Edit")
        .about(None)
        .separator()
        .hide()
        .hide_others()
        .show_all()
        .separator()
        .quit()
        .build()?;
    let edit_menu = SubmenuBuilder::new(app, "Edit")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .build()?;
    let window_menu = SubmenuBuilder::new(app, "Window")
        .minimize()
        .maximize()
        .separator()
        .close_window()
        .build()?;
    let menu = MenuBuilder::new(app)
        .items(&[&app_menu, &edit_menu, &window_menu])
        .build()?;
    app.set_menu(menu)?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .manage(ServerProcess(Mutex::new(None)))
        .setup(|app| {
            #[cfg(target_os = "macos")]
            let _ = install_native_menu(app);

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
        .on_page_load(|window, _| {
            let _ = window.eval(
                "window.__VIBE_DESKTOP__ = true; document.documentElement.dataset.desktop = 'true';",
            );
        })
        .on_window_event(|window, event| {
            if let WindowEvent::DragDrop(DragDropEvent::Drop { paths, .. }) = event {
                if let Some(video_path) = paths.iter().find(|p| is_video_file(p)) {
                    if let Ok(json_path) = serde_json::to_string(&video_path.to_string_lossy()) {
                        if let Some(wv) = window.app_handle().get_webview_window(window.label()) {
                            let script = format!(
                                "window.dispatchEvent(new CustomEvent('vibe:native-drop', {{ detail: {{ path: {json_path} }} }}));"
                            );
                            let _ = wv.eval(&script);
                        }
                    }
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building Vibe Edit desktop shell");

    app.run(|app_handle, event| {
        if matches!(event, RunEvent::Exit | RunEvent::ExitRequested { .. }) {
            // Hide the main window immediately so closing feels instantaneous while child server stops
            if let Some(window) = app_handle.get_webview_window("main") {
                let _ = window.hide();
            }
            if let Ok(mut guard) = app_handle.state::<ServerProcess>().0.lock() {
                if let Some(mut child) = guard.take() {
                    let _ = child.kill();
                    let _ = child.wait();
                }
            }
        }
    });
}
