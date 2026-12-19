mod menu;
mod reveal;
mod node;
mod updates;

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex, atomic::{AtomicBool, Ordering}};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{DragDropEvent, Manager, RunEvent, WindowEvent};

struct ServerProcess(Mutex<Option<OwnedServer>>);
#[derive(Default)]
struct Closing(AtomicBool);
#[derive(Default)]
struct QuitPending(AtomicBool);
struct StudioOrigin(String);

const SPLASH: &str = r#"
if (location.href === 'about:blank' && document.body) {
    document.body.style.cssText = 'margin:0;display:grid;place-items:center;height:100vh;background:#101310;color:#f4f7f4;font:500 18px system-ui';
    document.body.textContent = 'Opening Vibe Edit…';
}"#;

#[derive(Clone, Default)]
struct OutputTail(Arc<Mutex<std::collections::VecDeque<String>>>);

impl OutputTail {
    fn push(&self, line: &str) {
        let mut lines = self.0.lock().unwrap();
        if lines.len() >= 16 { lines.pop_front(); }
        lines.push_back(line.chars().take(300).collect());
    }

    fn drain(&self, pipe: impl Read + Send + 'static) {
        use std::io::{BufRead, BufReader};
        let tail = self.clone();
        std::thread::spawn(move || {
            for bytes in BufReader::new(pipe).split(b'\n').map_while(Result::ok) {
                tail.push(&String::from_utf8_lossy(&bytes));
            }
        });
    }

    fn recent(&self) -> String {
        self.0.lock().unwrap().iter().cloned().collect::<Vec<_>>().join("\n")
    }

    fn record_failure(&self) {
        // Share only known startup codes with diagnostics. Keep raw paths and messages local to the dialog.
        if let Some(home) = canonical_home() {
            let logs = home.join("logs");
            let _ = std::fs::create_dir_all(&logs);
            let recent = self.recent();
            let mut codes = vec!["Server stopped"];
            for line in recent.lines() {
                if let Some(code) = ["EADDRINUSE", "ENOENT", "EACCES", "EPERM", "ENOSPC", "ERR_MODULE_NOT_FOUND",
                    "MODULE_NOT_FOUND", "SyntaxError", "TypeError", "out of memory", "Startup timed out"]
                    .into_iter().find(|code| line.contains(code)) {
                    codes.push(code);
                }
            }
            let _ = std::fs::write(logs.join("desktop-server.log"), codes.join("\n"));
        }
    }
}

fn retry_delay(attempt: u32) -> Option<Duration> {
    (attempt < 4).then(|| Duration::from_secs(1 << attempt))
}
/// The port of the local server the Studio uses, whether this app started it or attached to it.
struct LocalServer(u16);

/// A server this app started. Its stdin stays open while the app runs; see `shutdown`.
struct OwnedServer {
    child: Child,
    /// Worker groups the server still has running, written by the server (VIBE_EDIT_WORKERS_FILE).
    workers: WorkerList,
}

/// The worker list of one server this app launched. Two windows of the app can run servers for
/// different libraries side by side, so each launch has its own file and token, and the server
/// writes both its pid and the token into the file.
struct WorkerList {
    file: PathBuf,
    token: String,
}

impl WorkerList {
    fn new(data_dir: &Path) -> Self {
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or_default();
        let token = format!("{}-{nanos}", std::process::id());
        Self { file: data_dir.join(format!("server-workers-{token}.json")), token }
    }

    /// The groups listed by `owner` for this launch. None for a list written by any other server or launch.
    fn groups_of(&self, owner: u32) -> Option<Vec<u64>> {
        let info: serde_json::Value = serde_json::from_slice(&std::fs::read(&self.file).ok()?).ok()?;
        if info.get("pid")?.as_u64()? != u64::from(owner) || info.get("token")?.as_str()? != self.token {
            return None;
        }
        Some(info.get("groups")?.as_array()?.iter().filter_map(|g| g.as_u64()).collect())
    }
}

/// How long the server gets to cancel jobs and stop their workers before the app ends it.
const SHUTDOWN_GRACE: Duration = Duration::from_secs(10);
/// How long listed worker groups get to stop after a polite request, before they are forced. The
/// setup engine uses this time to stop the installers it started in their own sessions.
const WORKER_GRACE: Duration = Duration::from_secs(6);

static MEDIA_EXTS: std::sync::LazyLock<Vec<&'static str>> = std::sync::LazyLock::new(|| {
    serde_json::from_str(include_str!("../../../../packages/server/src/media-extensions.json"))
        .expect("invalid media extension list")
});

fn is_video_file(p: &Path) -> bool {
    p.extension()
        .and_then(|e| e.to_str())
        .map(|ext| MEDIA_EXTS.contains(&ext.to_ascii_lowercase().as_str()))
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

/// Ids of every job the local server is running, from any client. None if it cannot be asked or does
/// not answer in time, which callers must never read as "no jobs".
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
        .env("VIBE_EDIT_HOME", &home)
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

fn spawn_local_server(app: &tauri::AppHandle, node_bin: &str, path_env: &str, restart: Option<u16>, tail: &OutputTail) -> Option<(u16, Option<OwnedServer>)> {
    // Attach only to a server announced in this library's server.json that reports the same
    // library and version; never to an arbitrary listener on 4173.
    let (root, cli_path) = resolve_server_entry(app)?;

    let home = canonical_home()?;
    std::fs::create_dir_all(&home).ok()?;
    let version = app.package_info().version.to_string();
    if restart.is_none() {
        migrate_old_projects_home(app, node_bin, &cli_path, &root, path_env, &home);
        if let Some(port) = attach_existing_server(&home, &version) {
            return Some((port, None));
        }
    }
    let preferred = std::env::var("VIBE_EDIT_PORT").ok()
        .and_then(|v| v.parse().ok()).filter(|port| *port > 0).unwrap_or(4173);
    let port = restart.unwrap_or_else(|| find_free_port(preferred));
    if restart.is_some() && TcpListener::bind(("127.0.0.1", port)).is_err() {
        tail.push("EADDRINUSE: the Studio port is busy.");
        return None;
    }
    let mut server = Command::new(node_bin);
    let data_dir = app.path().app_local_data_dir().ok()?;
    // GUI launches do not inherit a shell's activated Python environment.
    let interpreter = data_dir.join("python-env")
        .join(if cfg!(windows) { "Scripts/python.exe" } else { "bin/python3" });
    let _ = std::fs::create_dir_all(&data_dir);
    // Never clear another launch's list: it may belong to a server that is still running.
    let workers = WorkerList::new(&data_dir);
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
        .env("VIBE_EDIT_HOME", &home)
        .env("PYTHONDONTWRITEBYTECODE", "1")
        .env("VIBE_EDIT_EXIT_ON_STDIN_CLOSE", "1")
        .env("VIBE_EDIT_WORKERS_FILE", &workers.file)
        .env("VIBE_EDIT_WORKERS_TOKEN", &workers.token)
        .env_remove("VIBE_EDIT_REPO")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| tail.push(&e.to_string())).ok()?;
    if let Some(pipe) = child.stdout.take() { tail.drain(pipe); }
    if let Some(pipe) = child.stderr.take() { tail.drain(pipe); }
    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline {
        if app.state::<Closing>().0.load(Ordering::Acquire) { break; }
        if !matches!(child.try_wait(), Ok(None)) { break; }
        if vibe_edit_health(port).is_some_and(|health| {
            health["version"] == version && health["workspaceRoot"].as_str()
                .is_some_and(|dir| same_path(Path::new(dir), &home))
        }) {
            return Some((port, Some(OwnedServer { child, workers })));
        }
        std::thread::sleep(Duration::from_millis(80));
    }
    if Instant::now() >= deadline { tail.push("Startup timed out"); }
    shutdown(OwnedServer { child, workers }, Duration::ZERO, WORKER_GRACE);
    None
}

/// Windows: `taskkill /T` ends a process and every process it started. Exit 0 means stopped and 128
/// means nothing was left to stop. A polite request that fails is repeated with /F. Returns a plain
/// warning when the forced request fails too. `run` gives taskkill's exit code, None if it could not start.
#[cfg_attr(not(windows), allow(dead_code))]
fn taskkill_tree(id: u64, force: bool, mut run: impl FnMut(&[String]) -> Option<i32>) -> Result<(), String> {
    let args = |force: bool| {
        let mut args = vec!["/PID".to_string(), id.to_string(), "/T".to_string()];
        if force {
            args.push("/F".to_string());
        }
        args
    };
    let done = |code: Option<i32>| matches!(code, Some(0 | 128));
    let mut code = run(&args(force));
    if !done(code) && !force {
        code = run(&args(true));
    }
    if done(code) {
        return Ok(());
    }
    let outcome = code.map_or("did not start".to_string(), |c| format!("exited {c}"));
    Err(format!("Could not stop process {id} and the processes it started (taskkill {outcome}). If they keep running, end them in Task Manager."))
}

/// End the worker groups a server listed, for a server that did not shut down by itself. Only the
/// list this launch's own server wrote is used and removed; another instance's list is left alone.
fn stop_worker_groups(list: &WorkerList, owner: u32, grace: Duration) {
    let Some(groups) = list.groups_of(owner) else {
        return;
    };
    // Never 0 or 1: as process groups those mean this app's own group and every process.
    let groups: Vec<u64> = groups.into_iter().filter(|id| *id > 1 && *id <= i32::MAX as u64).collect();
    #[cfg(unix)]
    {
        // Ask first: the setup engine stops the installers it started when it gets TERM.
        for id in &groups {
            signal_group(*id, "-TERM");
        }
        let deadline = Instant::now() + grace;
        while Instant::now() < deadline && groups.iter().any(|id| signal_group(*id, "-0")) {
            std::thread::sleep(Duration::from_millis(100));
        }
        for id in &groups {
            if signal_group(*id, "-0") {
                signal_group(*id, "-KILL");
            }
        }
    }
    // Windows: windowless engines refuse a polite taskkill, so each listed tree is ended at once.
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = grace;
        for id in groups {
            let result = taskkill_tree(id, true, |args| {
                Command::new("taskkill")
                    .args(args)
                    .creation_flags(0x0800_0000)
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status()
                    .ok()
                    .and_then(|status| status.code())
            });
            if let Err(warning) = result {
                eprintln!("vibe-edit: {warning}");
            }
        }
    }
    let _ = std::fs::remove_file(&list.file);
}

/// Send `signal` (such as -TERM, or -0 to test) to process group `id`. True when the group exists.
#[cfg(unix)]
fn signal_group(id: u64, signal: &str) -> bool {
    Command::new("/bin/kill")
        .args([signal, "--", &format!("-{id}")])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|status| status.success())
        .unwrap_or(false)
}

/// Closing the server's stdin starts the same shutdown as Ctrl-C: it cancels jobs and stops their
/// workers. If it is still running after `grace`, end it and any worker groups it listed.
fn shutdown(mut server: OwnedServer, grace: Duration, worker_grace: Duration) -> Option<std::process::ExitStatus> {
    let owner = server.child.id();
    drop(server.child.stdin.take());
    let deadline = Instant::now() + grace;
    while matches!(server.child.try_wait(), Ok(None)) && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(50));
    }
    if matches!(server.child.try_wait(), Ok(None)) {
        let _ = server.child.kill();
    }
    let status = server.child.wait().ok();
    stop_worker_groups(&server.workers, owner, worker_grace);
    status
}

/// Used on quit and before an update restarts the app.
fn stop_server(app: &tauri::AppHandle) {
    app.state::<Closing>().0.store(true, Ordering::Release);
    let server = app.state::<ServerProcess>().0.lock().ok().and_then(|mut guard| guard.take());
    if let Some(server) = server {
        shutdown(server, SHUTDOWN_GRACE, WORKER_GRACE);
    }
}

fn quit_warning(body: Option<&serde_json::Value>) -> Option<String> {
    let Some(jobs) = body.and_then(|b| b["jobs"].as_array()) else {
        return Some("Vibe Edit could not check running jobs. Quitting may stop unfinished work.".into());
    };
    let names: Vec<_> = jobs.iter()
        .filter(|j| matches!(j["status"].as_str(), Some("running" | "queued")))
        .map(|j| match j["kind"].as_str() {
            Some("master_audio_color") => "locking and mastering the cut".into(),
            Some("render_plan") => "rendering the edit".into(),
            Some("export_nle") => "exporting a file".into(),
            Some("first_cut") => "making the first cut".into(),
            _ => j["kind"].as_str().unwrap_or("a job").replace('_', " "),
        }).collect();
    if names.is_empty() { return None; }
    Some(format!("Quitting will stop {}. Keep Vibe Edit open to let the work finish.", names.join(", ")))
}

fn request_quit(app: &tauri::AppHandle) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
    if app.state::<QuitPending>().0.swap(true, Ordering::AcqRel) { return; }
    let handle = app.clone();
    std::thread::spawn(move || {
        // An attached server belongs to another process and stays running after this app closes.
        let owned = handle.state::<ServerProcess>().0.lock().unwrap().is_some();
        if owned {
            let body = handle.try_state::<LocalServer>().and_then(|port|
                local_json(port.0, "/api/jobs?active=1", 4 << 20, Duration::from_secs(3)));
            if let Some(warning) = quit_warning(body.as_ref()) {
                let confirmed = handle.dialog().message(warning).title("Quit Vibe Edit?")
                    .buttons(MessageDialogButtons::OkCancelCustom("Stop and quit".into(), "Keep open".into()))
                    .blocking_show();
                if !confirmed {
                    handle.state::<QuitPending>().0.store(false, Ordering::Release);
                    return;
                }
            }
        }
        handle.state::<Closing>().0.store(true, Ordering::Release);
        handle.exit(0);
    });
}

fn startup_error(app: &tauri::AppHandle, message: &str) {
    use tauri_plugin_dialog::DialogExt;
    let handle = app.clone();
    app.dialog().message(message).title("Vibe Edit").show(move |_| handle.exit(1));
}

fn launch_studio(app: tauri::AppHandle) {
    let path = node::enriched_path();
    let Some(node) = node::find_node(&path) else {
        startup_error(&app, "Vibe Edit needs Node.js 22.6 or newer. Install Node.js 22 LTS from nodejs.org, then reopen Vibe Edit.");
        return;
    };
    let path = std::env::join_paths(Path::new(&node).parent().into_iter().map(Path::to_path_buf)
        .chain(std::env::split_paths(&path)))
        .map(|p| p.to_string_lossy().into_owned()).unwrap_or(path);
    let tail = OutputTail::default();
    let mut restart = None;
    let mut attempt = 0;
    let closing = app.state::<Closing>();
    let process = app.state::<ServerProcess>();
    while !closing.0.load(Ordering::Acquire) {
        if restart.is_some() {
            let Some(delay) = retry_delay(attempt) else { break; };
            std::thread::sleep(delay);
            if closing.0.load(Ordering::Acquire) { return; }
            attempt += 1;
        }
        let Some((port, child)) = spawn_local_server(&app, &node, &path, restart, &tail) else {
            if restart.is_none() { break; }
            continue;
        };
        let owned = child.is_some();
        {
            let mut guard = process.0.lock().unwrap();
            if closing.0.load(Ordering::Acquire) {
                drop(guard);
                if let Some(server) = child { shutdown(server, SHUTDOWN_GRACE, WORKER_GRACE); }
                return;
            }
            *guard = child;
        }
        if restart.is_none() {
            let url = if cfg!(debug_assertions) {
                app.config().build.dev_url.clone().unwrap()
            } else {
                format!("http://127.0.0.1:{port}").parse().unwrap()
            };
            app.manage(StudioOrigin(url.origin().ascii_serialization()));
            app.manage(LocalServer(port));
            let capability = tauri::ipc::CapabilityBuilder::new("running-studio")
                .window("main").local(cfg!(debug_assertions))
                .remote(format!("http://127.0.0.1:{port}/*"))
                .permission("studio-updates")
                .permission("studio-reveal")
                .permission("core:window:allow-start-dragging");
            if app.add_capability(capability).is_err()
                || !app.get_webview_window("main").is_some_and(|w| w.navigate(url).is_ok()) {
                startup_error(&app, "Could not open the Studio window. Reopen Vibe Edit.");
                return;
            }
        }
        if !owned { return; }
        // Keep the current document and its local edits. Studio reconnects to this same port.
        restart = Some(port);
        let started = Instant::now();
        loop {
            std::thread::sleep(Duration::from_millis(500));
            let mut guard = process.0.lock().unwrap();
            let Some(server) = guard.as_mut() else { return; };
            if matches!(server.child.try_wait(), Ok(None)) { continue; }
            let crashed = guard.take().unwrap();
            drop(guard);
            shutdown(crashed, Duration::ZERO, WORKER_GRACE);
            tail.record_failure();
            if started.elapsed() > Duration::from_secs(60) { attempt = 0; }
            break;
        }
    }
    if !closing.0.load(Ordering::Acquire) {
        tail.record_failure();
        startup_error(&app, &format!("The local server stopped. Reopen Vibe Edit. If this continues, run vibe-edit diagnose.\n\n{}", tail.recent()));
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(updates::Pending::default())
        .invoke_handler(tauri::generate_handler![
            reveal::show_in_folder, updates::update_settings, updates::check_update, updates::install_update
        ])
        .manage(ServerProcess(Mutex::new(None)))
        .manage(Closing::default())
        .manage(QuitPending::default())
        .setup(|app| {
            menu::install(app)?;
            let handle = app.handle().clone();
            if app.config().plugins.0.contains_key("updater") {
                handle.plugin(tauri_plugin_updater::Builder::new().build())?;
            }
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.eval(SPLASH);
            }
            std::thread::spawn(move || launch_studio(handle));
            Ok(())
        })
        .on_page_load(|window, _| {
            let _ = window.eval(SPLASH);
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
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" && !window.state::<Closing>().0.load(Ordering::Acquire) {
                    api.prevent_close();
                    request_quit(window.app_handle());
                }
            }
            if let WindowEvent::DragDrop(DragDropEvent::Drop { paths, .. }) = event {
                if let Some(video_path) = paths.iter().find(|p| is_video_file(p)) {
                    menu::dispatch(window.app_handle(), "open_video", &video_path.to_string_lossy());
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building Vibe Edit desktop shell");

    app.run(|app_handle, event| {
        if let RunEvent::ExitRequested { api, code, .. } = &event {
            if *code != Some(tauri::RESTART_EXIT_CODE) && *code != Some(1)
                && !app_handle.state::<Closing>().0.load(Ordering::Acquire) {
                api.prevent_exit();
                request_quit(app_handle);
                return;
            }
        }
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

    #[test]
    fn quit_names_only_unfinished_work_and_handles_an_unreachable_server() {
        let body = serde_json::json!({"jobs": [
            {"kind":"first_cut", "status":"queued"}, {"kind":"export_nle", "status":"running"},
            {"kind":"analysis", "status":"succeeded"}
        ]});
        let warning = quit_warning(Some(&body)).unwrap();
        assert!(warning.contains("first cut") && warning.contains("exporting"));
        assert!(!warning.contains("analysis"));
        assert!(quit_warning(None).is_some());
        assert!(quit_warning(Some(&serde_json::json!({"jobs": []}))).is_none());
    }

    #[test]
    fn drops_accept_video_and_audio_but_not_documents() {
        for name in ["clip.MTS", "clip.avi", "clip.mxf", "sound.FLAC", "sound.opus"] {
            assert!(is_video_file(Path::new(name)));
        }
        assert!(!is_video_file(Path::new("notes.json")));
    }

    #[test]
    fn startup_tail_and_retries_are_bounded() {
        let tail = OutputTail::default();
        for i in 0..20 { tail.push(&format!("line {i}")); }
        assert_eq!(tail.recent().lines().next(), Some("line 4"));
        assert_eq!(tail.recent().lines().last(), Some("line 19"));
        assert_eq!((0..6).filter_map(retry_delay).map(|d| d.as_secs()).collect::<Vec<_>>(), [1, 2, 4, 8]);
    }

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("vibe-shutdown-{}-{name}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn server(script: &str, data_dir: &Path) -> OwnedServer {
        let child = Command::new("/bin/sh").args(["-c", script]).stdin(Stdio::piped()).spawn().unwrap();
        OwnedServer { child, workers: WorkerList::new(data_dir) }
    }

    /// What the server writes: its pid, the launch token and its running worker groups.
    fn write_list(list: &WorkerList, pid: u32, token: &str, groups: &[u32]) {
        std::fs::write(&list.file, serde_json::json!({ "pid": pid, "token": token, "groups": groups }).to_string()).unwrap();
    }

    fn worker() -> Child {
        Command::new("/bin/sleep").arg("30").process_group(0).spawn().unwrap()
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
        let dir = scratch("graceful");
        let started = Instant::now();
        // Like the server: finish when stdin closes, with a status a kill could not produce.
        let server = server("cat >/dev/null; exit 3", &dir);
        write_list(&server.workers, server.child.id(), &server.workers.token.clone(), &[]);
        let file = server.workers.file.clone();
        let status = shutdown(server, Duration::from_secs(10), Duration::from_millis(500)).unwrap();
        assert_eq!(status.code(), Some(3));
        assert!(started.elapsed() < Duration::from_secs(5));
        assert!(!file.exists());
        let _ = std::fs::remove_dir(&dir);
    }

    #[test]
    fn shutdown_ends_a_stuck_server_and_the_worker_groups_it_listed() {
        let dir = scratch("stuck");
        let mut worker = worker();
        let mut unlisted = self::worker();
        let server = server("trap '' TERM; while :; do sleep 1; done", &dir);
        write_list(&server.workers, server.child.id(), &server.workers.token.clone(), &[worker.id()]);
        let file = server.workers.file.clone();
        let status = shutdown(server, Duration::from_millis(300), Duration::from_millis(500)).unwrap();
        assert_eq!(status.signal(), Some(9));
        let ended = wait_for(&mut worker, Duration::from_secs(5)).expect("the listed worker group kept running");
        assert_eq!(ended.signal(), Some(15), "a listed worker gets a polite stop first");
        assert!(unlisted.try_wait().unwrap().is_none(), "a group the server did not list was stopped");
        let _ = unlisted.kill();
        let _ = unlisted.wait();
        assert!(!file.exists());
        let _ = std::fs::remove_dir(&dir);
    }

    #[test]
    fn a_worker_group_that_ignores_the_polite_stop_is_forced_after_the_grace() {
        let dir = scratch("stubborn");
        let mut stubborn = Command::new("/bin/sh")
            .args(["-c", "trap '' TERM; exec /bin/sleep 30"])
            .process_group(0)
            .spawn()
            .unwrap();
        std::thread::sleep(Duration::from_millis(200));
        let server = server("cat >/dev/null; exit 0", &dir);
        write_list(&server.workers, server.child.id(), &server.workers.token.clone(), &[stubborn.id()]);
        let started = Instant::now();
        shutdown(server, Duration::from_secs(10), Duration::from_millis(400)).unwrap();
        assert!(started.elapsed() >= Duration::from_millis(400), "the group was forced before its grace ran out");
        let ended = wait_for(&mut stubborn, Duration::from_secs(5)).expect("the group that ignored TERM kept running");
        assert_eq!(ended.signal(), Some(9));
        let _ = std::fs::remove_dir(&dir);
    }

    #[test]
    fn closing_one_instance_leaves_another_instances_workers_alone() {
        // Two app instances on different libraries share one app data folder.
        let dir = scratch("two-instances");
        let mut worker_a = worker();
        let mut worker_b = worker();
        let a = server("cat >/dev/null; exit 0", &dir);
        let b = server("cat >/dev/null; exit 0", &dir);
        assert_ne!(a.workers.file, b.workers.file, "two launches share one worker list");
        assert_ne!(a.workers.token, b.workers.token);
        write_list(&a.workers, a.child.id(), &a.workers.token.clone(), &[worker_a.id()]);
        // B writes its list last.
        write_list(&b.workers, b.child.id(), &b.workers.token.clone(), &[worker_b.id()]);
        let b_file = b.workers.file.clone();
        let b_list = std::fs::read(&b_file).unwrap();

        shutdown(a, Duration::from_secs(10), Duration::from_millis(500)).unwrap();
        assert!(wait_for(&mut worker_a, Duration::from_secs(5)).is_some(), "A's own worker kept running");
        std::thread::sleep(Duration::from_millis(200));
        assert!(worker_b.try_wait().unwrap().is_none(), "closing A stopped B's worker");
        assert_eq!(std::fs::read(&b_file).unwrap(), b_list, "closing A changed B's worker list");

        shutdown(b, Duration::from_secs(10), Duration::from_millis(500)).unwrap();
        assert!(wait_for(&mut worker_b, Duration::from_secs(5)).is_some(), "B's own worker kept running");
        assert!(!b_file.exists());
        let _ = std::fs::remove_dir(&dir);
    }

    #[test]
    fn a_list_written_by_another_server_or_launch_is_left_alone() {
        let dir = scratch("foreign");
        let mut worker = worker();
        // First a list naming another running process as its server, then one from another launch.
        for (pid, token) in [(std::process::id(), None), (0, Some("another-launch"))] {
            let server = server("trap '' TERM; while :; do sleep 1; done", &dir);
            let token = token.map(str::to_string).unwrap_or_else(|| server.workers.token.clone());
            let pid = if pid == 0 { server.child.id() } else { pid };
            write_list(&server.workers, pid, &token, &[worker.id()]);
            let file = server.workers.file.clone();
            shutdown(server, Duration::from_millis(200), Duration::from_millis(500)).unwrap();
            std::thread::sleep(Duration::from_millis(200));
            assert!(worker.try_wait().unwrap().is_none(), "a group listed by another server or launch was stopped");
            assert!(file.exists(), "another server's worker list was removed");
            let _ = std::fs::remove_file(&file);
        }
        let _ = worker.kill();
        let _ = worker.wait();
        let _ = std::fs::remove_dir(&dir);
    }
}

#[cfg(test)]
mod taskkill_tests {
    use super::taskkill_tree;

    #[test]
    fn a_failed_taskkill_is_forced_and_a_forced_failure_is_reported() {
        let record = std::cell::RefCell::new(Vec::<Vec<String>>::new());
        let run = |codes: Vec<Option<i32>>| {
            let mut codes = codes.into_iter();
            let record = &record;
            move |args: &[String]| {
                record.borrow_mut().push(args.to_vec());
                codes.next().unwrap_or(Some(0))
            }
        };
        let taken = || std::mem::take(&mut *record.borrow_mut());
        let polite = vec!["/PID", "42", "/T"];
        let forced = vec!["/PID", "42", "/T", "/F"];

        assert!(taskkill_tree(42, false, run(vec![Some(0)])).is_ok());
        assert_eq!(taken(), [polite.clone()]);
        // A polite request taskkill refuses is sent again with /F.
        assert!(taskkill_tree(42, false, run(vec![Some(1), Some(0)])).is_ok());
        assert_eq!(taken(), [polite.clone(), forced.clone()]);
        // Nothing left to stop is not a failure.
        assert!(taskkill_tree(42, true, run(vec![Some(128)])).is_ok());
        assert_eq!(taken(), [forced.clone()]);
        // A forced failure, or taskkill not starting, comes back as a warning.
        let warning = taskkill_tree(42, true, run(vec![Some(1)])).unwrap_err();
        assert!(warning.contains("Could not stop process 42") && warning.contains("exited 1"), "{warning}");
        assert_eq!(taken(), [forced.clone()]);
        let warning = taskkill_tree(42, false, run(vec![Some(1), None])).unwrap_err();
        assert!(warning.contains("did not start"), "{warning}");
        assert_eq!(taken(), [polite, forced]);
    }
}
