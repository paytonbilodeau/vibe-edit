use std::path::Path;
use tauri::{
    menu::{MenuBuilder, MenuItemBuilder, SubmenuBuilder},
    AppHandle, Manager,
};
use tauri_plugin_dialog::DialogExt;

const REPO: &str = "https://github.com/paytonbilodeau/vibe-edit";

pub fn install(app: &tauri::App) -> tauri::Result<()> {
    let menu = MenuBuilder::new(app);
    #[cfg(target_os = "macos")]
    let menu = {
        let app_menu = SubmenuBuilder::new(app, "Vibe Edit")
            .about(None)
            .separator()
            .hide()
            .hide_others()
            .show_all()
            .separator()
            .quit()
            .build()?;
        menu.item(&app_menu)
    };
    let file = SubmenuBuilder::new(app, "File")
        .item(
            &MenuItemBuilder::with_id("open_video", "Open Video…")
                .accelerator("CmdOrCtrl+O")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("new_project", "New Project")
                .accelerator("CmdOrCtrl+N")
                .build(app)?,
        )
        .text("projects", "Open Projects Folder")
        .text("import_notes", "Import Notes…")
        .build()?;
    let edit = SubmenuBuilder::new(app, "Edit")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .build()?;
    let view = SubmenuBuilder::new(app, "View")
        .item(
            &MenuItemBuilder::with_id("view_zoom_in", "Zoom In")
                .accelerator("CmdOrCtrl+=")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("view_zoom_out", "Zoom Out")
                .accelerator("CmdOrCtrl+-")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("view_zoom_reset", "Actual Size")
                .accelerator("CmdOrCtrl+0")
                .build(app)?,
        )
        .build()?;
    let window = SubmenuBuilder::new(app, "Window")
        .minimize()
        .maximize()
        .separator()
        .close_window()
        .build()?;
    let version = format!("Vibe Edit {}", super::updates::version_label(app.handle()));
    let help = SubmenuBuilder::new(app, "Help")
        .text("start", "Getting Started")
        .text("setup", "Setup Guide")
        .text("mac", "Open Anyway on Mac")
        .separator()
        .item(&MenuItemBuilder::new(version).enabled(false).build(app)?)
        .text("updates", "Check for Updates…")
        .text("report", "Report a Problem")
        .build()?;
    app.set_menu(menu.items(&[&file, &edit, &view, &window, &help]).build()?)?;
    Ok(())
}

pub(super) fn dispatch(app: &AppHandle, action: &str, value: &str) {
    if let Some(window) = app.get_webview_window("main") {
        let Some(origin) = app.try_state::<super::StudioOrigin>() else {
            return;
        };
        let origin = serde_json::json!(origin.0);
        let detail = serde_json::json!({ "action": action, "value": value });
        let _ = window.eval(format!(
            "if (location.origin === {origin}) {{
                const detail = {detail};
                if (detail.action === 'open_video' && document.querySelector('.import')) {{
                    window.dispatchEvent(new CustomEvent('vibe:native-drop', {{ detail: {{ path: detail.value }} }}));
                }} else {{
                    window.dispatchEvent(new CustomEvent('vibe:menu', {{ detail }}));
                }}
            }}"
        ));
    }
}

fn notes(path: &Path) -> Option<String> {
    if std::fs::metadata(path).ok()?.len() > 32 * 1024 * 1024 {
        return None;
    }
    std::fs::read_to_string(path).ok()
}

pub fn handle(app: &AppHandle, action: &str) {
    let link = match action {
        "start" => Some("#how-it-works"),
        "setup" => Some("/blob/main/docs/SETUP.md"),
        "mac" => Some("/blob/main/docs/INSTALL-MAC.md"),
        "report" => Some("/issues/new"),
        _ => None,
    };
    if let Some(path) = link {
        if open::that(format!("{REPO}{path}")).is_err() {
            dispatch(
                app,
                "error",
                "Could not open the guide. Check your default browser.",
            );
        }
        return;
    }
    match action {
        "projects" => {
            let result = super::canonical_home()
                .map(|home| home.join("projects"))
                .and_then(|folder| {
                    std::fs::create_dir_all(&folder).ok()?;
                    open::that(folder).ok()
                });
            if result.is_none() {
                dispatch(
                    app,
                    "error",
                    "Could not open Projects. Check folder permissions and try again.",
                );
            }
        }
        "open_video" | "import_notes" => {
            let video = action == "open_video";
            let dialog = app.dialog().file();
            let dialog = if video {
                dialog.add_filter("Video and audio", &super::MEDIA_EXTS)
            } else {
                dialog.add_filter("Notes", &["json"])
            };
            let app = app.clone();
            dialog.pick_file(move |file| {
                let Some(path) = file.and_then(|f| f.into_path().ok()) else {
                    return;
                };
                if video {
                    dispatch(&app, "open_video", &path.to_string_lossy());
                } else if let Some(data) = notes(&path) {
                    dispatch(&app, "import_notes", &data);
                } else {
                    dispatch(
                        &app,
                        "error",
                        "Could not read the notes. Choose a JSON file under 32 MB.",
                    );
                }
            });
        }
        "new_project" | "updates" => dispatch(app, action, ""),
        _ => {}
    }
}
