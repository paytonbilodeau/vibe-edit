use std::io::{Read, Write};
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

/// Verify an already-listening local server is actually Vibe Edit (not an unrelated dev server on 4173).
fn is_vibe_edit_server(port: u16) -> bool {
    let Ok(addr) = format!("127.0.0.1:{port}").parse() else {
        return false;
    };
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(150)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(200)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(200)));
    let req = format!("GET /api/health HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut buf = [0u8; 1024];
    let mut n = 0;
    while n < buf.len() {
        match stream.read(&mut buf[n..]) {
            Ok(0) => break,
            Ok(count) => n += count,
            Err(_) => return false,
        }
        if String::from_utf8_lossy(&buf[..n]).contains("\"workspaceRoot\"") { break; }
    }
    let resp = String::from_utf8_lossy(&buf[..n]);
    resp.starts_with("HTTP/1.") && resp.contains("200") && resp.contains("\"workspaceRoot\"")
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
    // Only debug builds may execute server code from the source checkout.
    let root = if cfg!(debug_assertions) {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../..")
    } else {
        app.path().resource_dir().ok()?.join("runtime")
    };
    let cli = root.join("packages/server/dist/cli.js");
    cli.is_file().then_some((root, cli))
}

fn spawn_local_server(app: &tauri::AppHandle) -> Option<(u16, Option<Child>)> {
    // Never attach a desktop window or forward dropped paths to a pre-existing listener.
    let (root, cli_path) = resolve_server_entry(app)?;
    let port = find_free_port(4173);
    let path_env = enriched_path();
    let node_bin = find_node(&path_env);

    let home = app.path().app_local_data_dir().ok()?.join("projects-home");
    std::fs::create_dir_all(&home).ok()?;
    let mut server = Command::new(&node_bin);
    // GUI launches do not inherit a shell's activated Python environment.
    let interpreter = app.path().app_local_data_dir().ok()?.join("python-env")
        .join(if cfg!(windows) { "Scripts/python.exe" } else { "bin/python3" });
    if std::env::var_os("VIBE_EDIT_PYTHON").is_none() && interpreter.is_file() {
        server.env("VIBE_EDIT_PYTHON", interpreter);
    }
    let mut child = server
        .arg(&cli_path)
        .arg("serve")
        .arg("--port")
        .arg(port.to_string())
        .arg("--no-open")
        .current_dir(&root)
        .env("PATH", &path_env)
        .env("VIBE_EDIT_HOME", home)
        .env("PYTHONDONTWRITEBYTECODE", "1")
        .env_remove("VIBE_EDIT_REPO")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;

    let deadline = Instant::now() + Duration::from_secs(6);
    while Instant::now() < deadline {
        if child.try_wait().ok()?.is_some() { return None; }
        if is_vibe_edit_server(port) {
            return Some((port, Some(child)));
        }
        std::thread::sleep(Duration::from_millis(80));
    }

    let _ = child.kill();
    let _ = child.wait();
    None
}

#[cfg(target_os = "macos")]
fn install_native_menu(app: &tauri::App) -> tauri::Result<()> {
    use tauri::menu::{MenuBuilder, MenuItemBuilder, SubmenuBuilder};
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
    let zoom_in = MenuItemBuilder::with_id("view_zoom_in", "Zoom In")
        .accelerator("CmdOrCtrl+=")
        .build(app)?;
    let zoom_out = MenuItemBuilder::with_id("view_zoom_out", "Zoom Out")
        .accelerator("CmdOrCtrl+-")
        .build(app)?;
    let zoom_reset = MenuItemBuilder::with_id("view_zoom_reset", "Actual Size")
        .accelerator("CmdOrCtrl+0")
        .build(app)?;
    let view_menu = SubmenuBuilder::new(app, "View")
        .items(&[&zoom_in, &zoom_out, &zoom_reset])
        .build()?;
    let window_menu = SubmenuBuilder::new(app, "Window")
        .minimize()
        .maximize()
        .separator()
        .close_window()
        .build()?;
    let menu = MenuBuilder::new(app)
        .items(&[&app_menu, &edit_menu, &view_menu, &window_menu])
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
            } else if !cfg!(debug_assertions) {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.eval(r#"const explain = () => { document.body.textContent = 'Vibe Edit could not start its local server. Check that Node.js 20 or newer is on your PATH, then reopen the app. Video editing also needs Python 3, FFmpeg and ffprobe.'; document.body.style.padding='60px 32px'; }; document.readyState === 'loading' ? document.addEventListener('DOMContentLoaded',explain) : explain();"#);
                }
            }
            Ok(())
        })
        .on_page_load(|window, _| {
            let _ = window.eval(
                "window.__VIBE_DESKTOP__ = true; document.documentElement.dataset.desktop = 'true';",
            );
        })
        .on_menu_event(|app_handle, event| {
            let action = match event.id().as_ref() {
                "view_zoom_in" => Some("in"),
                "view_zoom_out" => Some("out"),
                "view_zoom_reset" => Some("reset"),
                _ => None,
            };
            if let (Some(act), Some(wv)) = (action, app_handle.get_webview_window("main")) {
                let script = format!(
                    "window.dispatchEvent(new CustomEvent('vibe:zoom', {{ detail: {{ action: '{act}' }} }}));"
                );
                let _ = wv.eval(&script);
            }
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
