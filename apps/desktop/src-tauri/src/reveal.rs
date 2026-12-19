use std::path::{Path, PathBuf};

fn finished_file(home: &Path, path: &Path) -> Option<PathBuf> {
    let projects = home.join("projects").canonicalize().ok()?;
    let file = path.canonicalize().ok()?;
    let relative = file.strip_prefix(&projects).ok()?;
    let mut parts = relative.iter();
    let _project = parts.next()?;
    let artifact = parts.as_path();
    if !file.is_file()
        || !(artifact.starts_with("exports") || artifact.starts_with("versions/objects"))
        || artifact
            .iter()
            .any(|part| part.to_string_lossy().starts_with('.'))
    {
        return None;
    }
    Some(file)
}

#[tauri::command]
pub async fn show_in_folder(path: PathBuf) -> Result<(), &'static str> {
    let file = super::canonical_home()
        .and_then(|home| finished_file(&home, &path))
        .ok_or("Choose a finished export or saved version in this library.")?;
    #[cfg(target_os = "macos")]
    let result = std::process::Command::new("/usr/bin/open")
        .arg("-R")
        .arg(file)
        .spawn()
        .map(|mut child| std::thread::spawn(move || child.wait()));
    #[cfg(windows)]
    let result = std::process::Command::new("explorer.exe")
        .arg("/select,")
        .arg(path)
        .spawn()
        .map(|mut child| std::thread::spawn(move || child.wait()));
    #[cfg(not(any(target_os = "macos", windows)))]
    let result = open::that_detached(file.parent().unwrap());
    result
        .map(|_| ())
        .map_err(|_| "Could not open the file manager. Copy the file path instead.")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_reveals_finished_files_in_this_library() {
        let home = std::env::temp_dir().join(format!("vibe-reveal-{}", std::process::id()));
        let project = home.join("projects/demo");
        std::fs::create_dir_all(project.join("exports")).unwrap();
        let export = project.join("exports/cut.mp4");
        let state = project.join("project.json");
        std::fs::write(&export, "test").unwrap();
        std::fs::write(&state, "{}").unwrap();
        assert!(finished_file(&home, &export).is_some());
        assert!(finished_file(&home, &state).is_none());
        assert!(finished_file(&home, &project.join("exports")).is_none());
        #[cfg(unix)]
        {
            let link = project.join("exports/link.mp4");
            std::os::unix::fs::symlink(&state, &link).unwrap();
            assert!(finished_file(&home, &link).is_none());
        }
        std::fs::remove_dir_all(home).unwrap();
    }
}
