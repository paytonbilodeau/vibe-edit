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

struct ServerProcess(Mutex<Option<OwnedServer>>);
struct StudioOrigin(String);
/// The port of the local server the Studio uses, whether this app started it or attached to it.
struct LocalServer(u16);

/// A server this app started. Its stdin stays open while the app runs; see `shutdown`.
struct OwnedServer {
    child: Child,
    /// Worker groups the server still has running, written by the server (VIBE_EDIT_WORKERS_FILE).
    workers: PathBuf,
}

/// How long the server gets to cancel jobs and stop their workers before the app ends it.
const SHUTDOWN_GRACE: Duration = Duration::from_secs(10);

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

/// GET a JSON body from a local port. None unless it answers 200 with JSON.
fn local_json(port: u16, path: &str, limit: u64, read_timeout: Duration) -> Option<serde_json::Value> {
    let addr = format!("127.0.0.1:{port}").parse().ok()?;
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_millis(150)).ok()?;
    let _ = stream.set_read_timeout(Some(read_timeout));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(200)));
    let req = format!("GET {path} HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    stream.write_all(req.as_bytes()).ok()?;
    let mut raw = Vec::new();
    let _ = stream.take(limit).read_to_end(&mut raw);
    let resp = String::from_utf8_lossy(&raw);
    if !(resp.starts_with("HTTP/1.") && resp.lines().next().unwrap_or("").contains(" 200")) {
        return None;
    }
    serde_json::from_str(resp.split_once("\r\n\r\n")?.1.trim()).ok()
}

/// Read /api/health from a local port. Returns the JSON body only for a Vibe Edit server.
fn vibe_edit_health(port: u16) -> Option<serde_json::Value> {
    let json = local_json(port, "/api/health", 16 * 1024, Duration::from_millis(300))?;
    json.get("workspaceRoot")?.as_str()?;
    Some(json)
}

fn active_job_ids(body: &serde_json::Value) -> Option<Vec<String>> {
    let jobs = body.get("jobs")?.as_array()?;
    Some(jobs.iter()
        .filter(|j| matches!(j.get("status").and_then(|s| s.as_str()), Some("running" | "queued")))
        .filter_map(|j| Some(j.get("id")?.as_str()?.to_string()))
        .collect())
}

/// Ids of every job the local server is running, from any client. None if it cannot be asked.
pub(crate) fn running_jobs(app: &tauri::AppHandle) -> Option<Vec<String>> {
    let port = app.try_state::<LocalServer>()?.0;
    active_job_ids(&local_json(port, "/api/jobs?active=1", 4 << 20, Duration::from_secs(3))?)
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

fn spawn_local_server(app: &tauri::AppHandle, node_bin: &str, path_env: &str) -> Option<(u16, Option<OwnedServer>)> {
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
    let data_dir = app.path().app_local_data_dir().ok()?;
    // GUI launches do not inherit a shell's activated Python environment.
    let interpreter = data_dir.join("python-env")
        .join(if cfg!(windows) { "Scripts/python.exe" } else { "bin/python3" });
    let _ = std::fs::create_dir_all(&data_dir);
    let workers = data_dir.join("server-workers.json");
    let _ = std::fs::remove_file(&workers);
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
        .env("VIBE_EDIT_EXIT_ON_STDIN_CLOSE", "1")
        .env("VIBE_EDIT_WORKERS_FILE", &workers)
        .env_remove("VIBE_EDIT_REPO")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;

    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline {
        if child.try_wait().ok()?.is_some() { return None; }
        if is_vibe_edit_server(port) {
            return Some((port, Some(OwnedServer { child, workers })));
        }
        std::thread::sleep(Duration::from_millis(80));
    }

    let _ = child.kill();
    let _ = child.wait();
    None
}

/// End the worker groups a server listed, for a server that did not shut down by itself.
fn stop_worker_groups(file: &Path) {
    let groups = std::fs::read(file)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
        .and_then(|info| info.get("groups")?.as_array().cloned())
        .unwrap_or_default();
    // Never 0 or 1: as process groups those mean this app's own group and every process.
    for id in groups.iter().filter_map(|g| g.as_u64()).filter(|id| *id > 1 && *id <= i32::MAX as u64) {
        #[cfg(unix)]
        let mut kill = {
            let mut kill = Command::new("/bin/kill");
            kill.args(["-KILL", "--", &format!("-{id}")]);
            kill
        };
        #[cfg(windows)]
        let mut kill = {
            use std::os::windows::process::CommandExt;
            let mut kill = Command::new("taskkill");
            kill.args(["/T", "/F", "/PID", &id.to_string()]).creation_flags(0x0800_0000);
            kill
        };
        let _ = kill.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status();
    }
    let _ = std::fs::remove_file(file);
}

/// Closing the server's stdin starts the same shutdown as Ctrl-C: it cancels jobs and stops their
/// workers. If it is still running after `grace`, end it and any worker groups it listed.
fn shutdown(mut server: OwnedServer, grace: Duration) -> Option<std::process::ExitStatus> {
    drop(server.child.stdin.take());
    let deadline = Instant::now() + grace;
    while matches!(server.child.try_wait(), Ok(None)) && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(50));
    }
    if matches!(server.child.try_wait(), Ok(None)) {
        let _ = server.child.kill();
    }
    let status = server.child.wait().ok();
    stop_worker_groups(&server.workers);
    status
}

/// Used on quit and before an update restarts the app.
fn stop_server(app: &tauri::AppHandle) {
    let server = app.state::<ServerProcess>().0.lock().ok().and_then(|mut guard| guard.take());
    if let Some(server) = server {
        shutdown(server, SHUTDOWN_GRACE);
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
                app.manage(LocalServer(port));
                // Grant only our update commands to this Studio, never to arbitrary localhost pages.
                app.add_capability(tauri::ipc::CapabilityBuilder::new("running-studio")
                    .window("main").local(cfg!(debug_assertions))
                    .remote(format!("http://127.0.0.1:{port}/*"))
                    .permission("studio-updates")
                    .permission("core:window:allow-start-dragging"))?;
                if let Some(server) = maybe_child {
                    if let Ok(mut guard) = app.state::<ServerProcess>().0.lock() {
                        *guard = Some(server);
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

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::process::{CommandExt, ExitStatusExt};

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("vibe-shutdown-{}-{name}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn server(script: &str, workers: PathBuf) -> OwnedServer {
        let child = Command::new("/bin/sh").args(["-c", script]).stdin(Stdio::piped()).spawn().unwrap();
        OwnedServer { child, workers }
    }

    fn wait_for(child: &mut Child, limit: Duration) -> Option<std::process::ExitStatus> {
        let deadline = Instant::now() + limit;
        while Instant::now() < deadline {
            if let Ok(Some(status)) = child.try_wait() {
                return Some(status);
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        let _ = child.kill();
        let _ = child.wait();
        None
    }

    #[test]
    fn running_jobs_come_from_the_server_listing() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0u8; 512];
            let n = stream.read(&mut request).unwrap();
            let body = r#"{"jobs":[{"id":"a","status":"running"},{"id":"b","status":"queued"},{"id":"c","status":"succeeded"}]}"#;
            write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{body}").unwrap();
            String::from_utf8_lossy(&request[..n]).into_owned()
        });
        let body = local_json(port, "/api/jobs?active=1", 4096, Duration::from_secs(2)).unwrap();
        assert!(server.join().unwrap().starts_with("GET /api/jobs?active=1 HTTP/1.0\r\n"));
        assert_eq!(active_job_ids(&body).unwrap(), ["a", "b"]);
        assert!(active_job_ids(&serde_json::json!({"error": "not found"})).is_none());
    }

    #[test]
    fn shutdown_lets_the_server_stop_on_its_own() {
        let workers = scratch("graceful").join("workers.json");
        std::fs::write(&workers, r#"{"pid":1,"groups":[]}"#).unwrap();
        let started = Instant::now();
        // Like the server: finish when stdin closes, with a status a kill could not produce.
        let status = shutdown(server("cat >/dev/null; exit 3", workers.clone()), Duration::from_secs(10)).unwrap();
        assert_eq!(status.code(), Some(3));
        assert!(started.elapsed() < Duration::from_secs(5));
        assert!(!workers.exists());
        let _ = std::fs::remove_dir(workers.parent().unwrap());
    }

    #[test]
    fn shutdown_ends_a_stuck_server_and_the_worker_groups_it_listed() {
        let workers = scratch("stuck").join("workers.json");
        let mut worker = Command::new("/bin/sleep").arg("30").process_group(0).spawn().unwrap();
        let mut unlisted = Command::new("/bin/sleep").arg("30").process_group(0).spawn().unwrap();
        std::fs::write(&workers, format!(r#"{{"pid":1,"groups":[{}]}}"#, worker.id())).unwrap();
        let status = shutdown(server("trap '' TERM; while :; do sleep 1; done", workers.clone()), Duration::from_millis(300)).unwrap();
        assert_eq!(status.signal(), Some(9));
        let ended = wait_for(&mut worker, Duration::from_secs(5)).expect("the listed worker group kept running");
        assert_eq!(ended.signal(), Some(9));
        assert!(unlisted.try_wait().unwrap().is_none(), "a group the server did not list was stopped");
        let _ = unlisted.kill();
        let _ = unlisted.wait();
        assert!(!workers.exists());
        let _ = std::fs::remove_dir(workers.parent().unwrap());
    }
}
