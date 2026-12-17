use semver::Version;
use serde::{Deserialize, Serialize};
use std::{fs, sync::Mutex, time::Duration};
use tauri::{AppHandle, Manager, Url};
use tauri_plugin_updater::{Config, Update, UpdaterExt};

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Channel {
    Releases,
    Edge,
}

impl Channel {
    // Each channel has exactly one endpoint. Never fall through to edge on a network error.
    fn endpoint(self, endpoints: &[Url]) -> Option<Url> {
        endpoints
            .get(if self == Self::Releases { 0 } else { 1 })
            .cloned()
    }

    fn offers(self, current: &Version, candidate: &Version) -> bool {
        match self {
            Self::Releases => candidate.cmp_precedence(current).is_gt(),
            Self::Edge => candidate != current,
        }
    }
}

#[derive(Deserialize, Serialize)]
pub struct Preferences {
    channel: Channel,
    automatic: bool,
}

impl Default for Preferences {
    fn default() -> Self {
        Self {
            channel: Channel::Releases,
            automatic: true,
        }
    }
}

pub fn version_label(app: &AppHandle) -> String {
    let version = &app.package_info().version;
    if let Some(sha) = option_env!("VIBE_EDIT_COMMIT").filter(|_| version.pre.starts_with("edge."))
    {
        return format!("{version} · {:.7}", sha);
    }
    version.to_string()
}

fn config(app: &AppHandle) -> Option<Config> {
    let value = app.config().plugins.0.get("updater")?;
    serde_json::from_value(value.clone()).ok()
}

struct Download {
    channel: Channel,
    update: Update,
    bytes: Vec<u8>,
}

#[derive(Default)]
pub struct Pending(Mutex<Option<Download>>);

#[derive(Serialize)]
pub struct Settings {
    version: String,
    enabled: bool,
    edge: bool,
    preferences: Preferences,
}

const OFF: &str = "Updates are off in this build";
const SAVE_ERROR: &str = "Could not save update settings. Check folder permissions and try again.";

#[tauri::command]
pub fn update_settings(
    app: AppHandle,
    preferences: Option<Preferences>,
) -> Result<Settings, &'static str> {
    // The Studio can move to a different port. Keep the choice outside origin-scoped browser storage.
    let dir = app.path().app_config_dir().map_err(|_| SAVE_ERROR)?;
    let path = dir.join("updates.json");
    let feeds = config(&app).map(|c| c.endpoints).unwrap_or_default();
    let enabled = !feeds.is_empty();
    let edge = feeds.len() > 1;
    let mut prefs = if let Some(prefs) = preferences {
        if !enabled || (prefs.channel == Channel::Edge && !edge) {
            return Err(OFF);
        }
        fs::create_dir_all(dir).map_err(|_| SAVE_ERROR)?;
        fs::write(path, serde_json::to_vec(&prefs).unwrap()).map_err(|_| SAVE_ERROR)?;
        app.state::<Pending>()
            .0
            .lock()
            .unwrap()
            .take_if(|d| d.channel != prefs.channel);
        prefs
    } else {
        fs::read(path)
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default()
    };
    if !edge {
        prefs.channel = Channel::Releases;
    }
    Ok(Settings {
        version: version_label(&app),
        enabled,
        edge,
        preferences: prefs,
    })
}

#[derive(Serialize)]
pub struct Offer {
    version: String,
    notes: Option<String>,
}

const CHECK_ERROR: &str = "Could not check for updates. Check your connection and try again.";
const INSTALL_ERROR: &str =
    "Could not install the update. Check that you can write to the app folder and try again.";

#[tauri::command]
pub async fn check_update(app: AppHandle) -> Result<Option<Offer>, &'static str> {
    let channel = update_settings(app.clone(), None)?.preferences.channel;
    let endpoint = channel
        .endpoint(&config(&app).ok_or(OFF)?.endpoints)
        .ok_or(OFF)?;
    let updater = app
        .updater_builder()
        .endpoints(vec![endpoint])
        .map_err(|_| CHECK_ERROR)?
        .timeout(Duration::from_secs(30))
        .version_comparator(move |current, release| channel.offers(&current, &release.version));
    #[cfg(windows)]
    let updater = {
        let handle = app.clone();
        updater.on_before_exit(move || {
            super::stop_server(&handle);
            handle.cleanup_before_exit();
        })
    };
    let updater = updater.build().map_err(|_| CHECK_ERROR)?;
    let pending = app.state::<Pending>();
    let Some(mut update) = updater.check().await.map_err(|_| CHECK_ERROR)? else {
        pending.0.lock().unwrap().take();
        return Ok(None);
    };
    let offer = Offer {
        version: update.version.clone(),
        notes: update.body.clone(),
    };
    if pending.0.lock().unwrap().as_ref().is_some_and(|d| {
        d.channel == channel
            && d.update.signature == update.signature
            && d.update.version == update.version
    }) {
        return Ok(Some(offer));
    }
    update.timeout = Some(Duration::from_secs(600));
    // download() checks the signature and signed version. Keep the verified bytes in Rust.
    let bytes = update
        .download(|_, _| {}, || {})
        .await
        .map_err(|_| "Could not download or verify the update. Check for updates again.")?;
    *pending.0.lock().unwrap() = Some(Download {
        channel,
        update,
        bytes,
    });
    Ok(Some(offer))
}

/// Jobs that are running but were not among those the person agreed to interrupt.
fn unconfirmed(running: Vec<String>, confirmed: &[String]) -> Option<Vec<String>> {
    running.iter().any(|id| !confirmed.contains(id)).then_some(running)
}

/// Why a restart has to ask the person first.
#[derive(Debug, PartialEq, Serialize)]
pub struct Blocked {
    /// The running jobs, when some were not among those the person agreed to interrupt.
    jobs: Vec<String>,
    /// False when the running work could not be checked at all.
    checked: bool,
}

/// Whether a restart has to ask first. `running` is None when the server could not be asked or
/// did not answer in time: that never counts as "no jobs" unless the person agreed to restart anyway.
fn restart_blocked(running: Option<Vec<String>>, confirmed: &[String], unchecked_ok: bool) -> Option<Blocked> {
    match running {
        Some(ids) => unconfirmed(ids, confirmed).map(|jobs| Blocked { jobs, checked: true }),
        None if unchecked_ok => None,
        None => Some(Blocked { jobs: Vec::new(), checked: false }),
    }
}

/// Installs and restarts. Checks the running work again first and keeps the download ready
/// instead if any job started after the Studio asked, or if the work could not be checked and the
/// person has not agreed to restart without a check: the Studio then asks the person again.
#[tauri::command]
pub async fn install_update(
    app: AppHandle,
    version: String,
    confirmed: Option<Vec<String>>,
    unchecked: Option<bool>,
) -> Result<Option<Blocked>, &'static str> {
    let channel = update_settings(app.clone(), None)?.preferences.channel;
    let running = tauri::async_runtime::spawn_blocking({
        let app = app.clone();
        move || super::running_jobs(&app)
    })
    .await
    .ok()
    .flatten();
    if let Some(blocked) = restart_blocked(running, &confirmed.unwrap_or_default(), unchecked.unwrap_or(false)) {
        return Ok(Some(blocked));
    }
    let pending = app.state::<Pending>();
    let download = pending
        .0
        .lock()
        .unwrap()
        .take_if(|d| d.channel == channel && d.update.version == version)
        .ok_or("This download is no longer ready. Check for updates again.")?;
    tauri::async_runtime::spawn_blocking(move || download.update.install(download.bytes))
        .await
        .map_err(|_| INSTALL_ERROR)?
        .map_err(|_| INSTALL_ERROR)?;
    app.request_restart();
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn channel_endpoints_are_separate() {
        let cfg: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.updates.conf.json")).unwrap();
        let feeds: Config = serde_json::from_value(cfg["plugins"]["updater"].clone()).unwrap();
        assert!(feeds.require_signed_version);
        assert_eq!(
            Channel::Releases
                .endpoint(&feeds.endpoints)
                .unwrap()
                .as_str(),
            "https://github.com/paytonbilodeau/vibe-edit/releases/latest/download/latest.json"
        );
        assert_eq!(
            Channel::Edge.endpoint(&feeds.endpoints).unwrap().as_str(),
            "https://raw.githubusercontent.com/paytonbilodeau/vibe-edit/refs/heads/desktop-edge-feed/latest.json"
        );
        assert!(Channel::Edge.endpoint(&feeds.endpoints[..1]).is_none());
        assert!(Channel::Releases.endpoint(&[]).is_none());
    }

    #[test]
    fn releases_follow_semver_and_edge_accepts_any_other_build() {
        let version = |s: &str| Version::parse(s).unwrap();
        for (from, to, stable, edge) in [
            ("3.1.0", "3.1.1", true, true),
            ("3.1.0", "3.1.0", false, false),
            ("3.1.0", "3.1.0-edge.1", false, true),
            ("3.1.0-edge.1", "3.1.0", true, true),
            ("3.1.0-edge.9", "3.1.0-edge.10", true, true),
            ("3.1.0-edge.10", "3.1.0-edge.9", false, true),
            ("3.1.0-edge.10", "3.1.0-edge.10", false, false),
            ("3.1.0+1", "3.1.0+2", false, true),
        ] {
            assert_eq!(
                Channel::Releases.offers(&version(from), &version(to)),
                stable
            );
            assert_eq!(Channel::Edge.offers(&version(from), &version(to)), edge);
        }
    }

    #[test]
    fn restart_waits_for_work_that_started_after_confirming() {
        let ids = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(unconfirmed(ids(&["a"]), &ids(&["a"])), None);
        assert_eq!(unconfirmed(ids(&[]), &ids(&[])), None);
        assert_eq!(unconfirmed(ids(&["a", "b"]), &ids(&["a"])), Some(ids(&["a", "b"])));
        assert_eq!(unconfirmed(ids(&["a"]), &[]), Some(ids(&["a"])));
    }

    #[test]
    fn a_failed_or_timed_out_check_never_counts_as_no_jobs() {
        let ids = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let unchecked = Some(Blocked { jobs: vec![], checked: false });
        assert_eq!(restart_blocked(None, &[], false), unchecked);
        assert_eq!(restart_blocked(None, &ids(&["a"]), false), unchecked);
        // The person saw "Running work could not be checked" and chose to restart anyway.
        assert_eq!(restart_blocked(None, &[], true), None);
        // A successful check still asks about work the person did not agree to interrupt.
        assert_eq!(restart_blocked(Some(ids(&["a"])), &[], true), Some(Blocked { jobs: ids(&["a"]), checked: true }));
        assert_eq!(restart_blocked(Some(ids(&["a"])), &ids(&["a"]), false), None);
        assert_eq!(restart_blocked(Some(vec![]), &[], false), None);
    }

    #[test]
    fn default_is_automatic_releases() {
        let prefs = Preferences::default();
        assert_eq!(prefs.channel, Channel::Releases);
        assert!(prefs.automatic);
    }
}
