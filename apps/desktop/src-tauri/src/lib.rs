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

/// The per-user library shared with the CLI and every MCP client (same rules as paths.ts):
/// macOS ~/Library/Application Support/Vibe Edit, Windows %LOCALAPPDATA%\Vibe Edit,
/// Linux ${XDG_DATA_HOME:-~/.local/share}/vibe-edit. VIBE_EDIT_HOME overrides it.
fn canonical_home() -> Option<PathBuf> {
    let env_dir = |key: &str| std::env::var_os(key).filter(|v| !v.is_empty()).map(PathBuf::from);
    if let Some(dir) = env_dir("VIBE_EDIT_HOME") {
        return Some(dir);
    }
    #[cfg(target_os = "macos")]
    {
        return env_dir("HOME").map(|h| h.join("Library").join("Application Support").join("Vibe Edit"));
    }
    #[cfg(windows)]
    {
        return env_dir("LOCALAPPDATA")
            .or_else(|| env_dir("USERPROFILE").map(|h| h.join("AppData").join("Local")))
            .map(|d| d.join("Vibe Edit"));
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        return env_dir("XDG_DATA_HOME")
            .or_else(|| env_dir("HOME").map(|h| h.join(".local").join("share")))
            .map(|d| d.join("vibe-edit"));
    }
}

fn same_path(a: &Path, b: &Path) -> bool {
    let norm = |p: &Path| std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    norm(a) == norm(b)
}

/// Read /api/health from a local port. Returns the JSON body only for a Vibe Edit server.
fn vibe_edit_health(port: u16) -> Option<serde_json::Value> {
    let addr = format!("127.0.0.1:{port}").parse().ok()?;
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_millis(150)).ok()?;
    let _ = stream.set_read_timeout(Some(Duration::from_millis(300)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(200)));
    let req = format!("GET /api/health HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    stream.write_all(req.as_bytes()).ok()?;
    let mut raw = Vec::new();
    let _ = stream.take(16 * 1024).read_to_end(&mut raw);
    let resp = String::from_utf8_lossy(&raw);
    if !(resp.starts_with("HTTP/1.") && resp.lines().next().unwrap_or("").contains(" 200")) {
        return None;
    }
    let body = resp.split("\r\n\r\n").nth(1)?;
    let json: serde_json::Value = serde_json::from_str(body.trim()).ok()?;
    json.get("workspaceRoot")?.as_str()?;
    Some(json)
}

/// A server the CLI or an AI client already started for this library, at this app's version.
/// Attaching keeps one server per library so AI edits and job progress show live in the window.
fn attach_existing_server(home: &Path) -> Option<u16> {
    let info: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(home.join("server.json")).ok()?).ok()?;
    let port = u16::try_from(info.get("port")?.as_u64()?).ok()?;
    let health = vibe_edit_health(port)?;
    let root = health.get("workspaceRoot")?.as_str()?;
    let version = health.get("version")?.as_str()?;
    (same_path(Path::new(root), home) && version == env!("CARGO_PKG_VERSION")).then_some(port)
}

/// Older desktop builds kept projects in an app-local projects-home. Move them into the shared
/// library once, through the CLI's migrate command, and only when the library has no projects yet.
fn migrate_old_projects_home(app: &tauri::AppHandle, node_bin: &str, cli_path: &Path, root: &Path, path_env: &str, home: &Path) {
    let Ok(old) = app.path().app_local_data_dir().map(|d| d.join("projects-home")) else {
        return;
    };
    let marker = old.join(".migrated");
    let has_projects = std::fs::read_dir(old.join("projects"))
        .map(|mut entries| entries.any(|e| e.map(|e| e.path().join("project.json").is_file()).unwrap_or(false)))
        .unwrap_or(false);
    if !has_projects || marker.exists() || same_path(&old, home) {
        return;
    }
    let output = Command::new(node_bin)
        .arg(cli_path)
        .args(["migrate", "--from"])
        .arg(&old)
        .args(["--if-empty", "--json"])
        .current_dir(root)
        .env("PATH", path_env)
        .env("VIBE_EDIT_HOME", home)
        .stdin(Stdio::null())
        .output();
    match output {
        Ok(out) if out.status.success() => {
            let report = String::from_utf8_lossy(&out.stdout).to_string();
            eprintln!("vibe-edit: projects-home migration: {}", report.trim());
            let _ = std::fs::write(&marker, report);
        }
        Ok(out) => eprintln!("vibe-edit: projects-home migration failed: {}", String::from_utf8_lossy(&out.stderr).trim()),
        Err(err) => eprintln!("vibe-edit: projects-home migration could not run: {err}"),
    }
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
    // Attach only to a server announced in this library's server.json that reports the same
    // library and version; never to an arbitrary listener on 4173.
    let (root, cli_path) = resolve_server_entry(app)?;
    let path_env = enriched_path();
    let node_bin = find_node(&path_env);

    let home = canonical_home()?;
    std::fs::create_dir_all(&home).ok()?;
    migrate_old_projects_home(app, &node_bin, &cli_path, &root, &path_env, &home);
    if let Some(port) = attach_existing_server(&home) {
        return Some((port, None));
    }
    let port = find_free_port(4173);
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
