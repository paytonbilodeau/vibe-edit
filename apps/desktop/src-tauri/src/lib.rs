mod menu;
mod node;
mod updates;

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{DragDropEvent, Manager, RunEvent, WindowEvent};

struct ServerProcess(Mutex<Option<Child>>);
struct StudioOrigin(String);

const VIDEO_EXTS: &[&str] = &["mp4", "mov", "m4v", "mkv", "mxf", "webm"];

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
fn attach_existing_server(home: &Path, app_version: &str) -> Option<u16> {
    let info: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(home.join("server.json")).ok()?).ok()?;
    let port = u16::try_from(info.get("port")?.as_u64()?).ok()?;
    let health = vibe_edit_health(port)?;
    let root = health.get("workspaceRoot")?.as_str()?;
    let version = health.get("version")?.as_str()?;
    (same_path(Path::new(root), home) && version == app_version).then_some(port)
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
    vibe_edit_health(port).is_some()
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

fn spawn_local_server(app: &tauri::AppHandle, node_bin: &str, path_env: &str) -> Option<(u16, Option<Child>)> {
    // Attach only to a server announced in this library's server.json that reports the same
    // library and version; never to an arbitrary listener on 4173.
    let (root, cli_path) = resolve_server_entry(app)?;

    let home = canonical_home()?;
    std::fs::create_dir_all(&home).ok()?;
    migrate_old_projects_home(app, node_bin, &cli_path, &root, path_env, &home);
    if let Some(port) = attach_existing_server(&home, &app.package_info().version.to_string()) {
        return Some((port, None));
    }
    let preferred = std::env::var("VIBE_EDIT_PORT").ok()
        .and_then(|v| v.parse().ok()).filter(|port| *port > 0).unwrap_or(4173);
    let port = find_free_port(preferred);
    let mut server = Command::new(node_bin);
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
        .env("PATH", path_env)
        .env("VIBE_EDIT_HOME", home)
        .env("PYTHONDONTWRITEBYTECODE", "1")
        .env_remove("VIBE_EDIT_REPO")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;

    let deadline = Instant::now() + Duration::from_secs(10);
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

fn stop_server(app: &tauri::AppHandle) {
    if let Ok(mut guard) = app.state::<ServerProcess>().0.lock() {
        if let Some(mut child) = guard.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

fn startup_error(app: &tauri::AppHandle, message: &'static str) {
    use tauri_plugin_dialog::DialogExt;
    let handle = app.clone();
    app.dialog().message(message).title("Vibe Edit").show(move |_| handle.exit(1));
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(updates::Pending::default())
        .invoke_handler(tauri::generate_handler![
            updates::update_settings, updates::check_update, updates::install_update
        ])
        .manage(ServerProcess(Mutex::new(None)))
        .setup(|app| {
            menu::install(app)?;
            let handle = app.handle().clone();
            if app.config().plugins.0.contains_key("updater") {
                handle.plugin(tauri_plugin_updater::Builder::new().build())?;
            }
            let path = node::enriched_path();
            let Some(node) = node::find_node(&path) else {
                startup_error(&handle, "Vibe Edit needs Node.js 22.6 or newer. Install Node.js 22 LTS from nodejs.org, then reopen Vibe Edit.");
                return Ok(());
            };
            // Doctor and the engine should find the same Node as the launcher.
            let path = std::env::join_paths(Path::new(&node).parent().into_iter().map(Path::to_path_buf)
                .chain(std::env::split_paths(&path)))
                .map(|p| p.to_string_lossy().into_owned()).unwrap_or(path);
            if let Some((port, maybe_child)) = spawn_local_server(&handle, &node, &path) {
                let origin = if cfg!(debug_assertions) {
                    app.config().build.dev_url.as_ref().unwrap().origin().ascii_serialization()
                } else {
                    format!("http://127.0.0.1:{port}")
                };
                app.manage(StudioOrigin(origin));
                // Grant only our update commands to this Studio, never to arbitrary localhost pages.
                app.add_capability(tauri::ipc::CapabilityBuilder::new("running-studio")
                    .window("main").local(cfg!(debug_assertions))
                    .remote(format!("http://127.0.0.1:{port}/*"))
                    .permission("studio-updates")
                    .permission("core:window:allow-start-dragging"))?;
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
                startup_error(&handle, "Vibe Edit could not start its local server. Reopen the app. If this continues, reinstall Vibe Edit.");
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
                _ => {
                    menu::handle(app_handle, event.id().as_ref());
                    None
                }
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
            stop_server(app_handle);
        }
    });
}
