use std::{
    env, fs,
    path::PathBuf,
    process::{Command, Stdio},
};

fn versions(root: PathBuf, bin: &str) -> Vec<PathBuf> {
    let mut found = Vec::new();
    if let Ok(entries) = fs::read_dir(root) {
        for entry in entries.flatten() {
            if let Ok(v) = entry
                .file_name()
                .to_string_lossy()
                .trim_start_matches('v')
                .parse::<semver::Version>()
            {
                found.push((v, entry.path().join(bin)));
            }
        }
    }
    found.sort_by(|a, b| b.0.cmp(&a.0));
    found.into_iter().map(|(_, path)| path).collect()
}

pub fn enriched_path() -> String {
    let mut dirs = Vec::new();
    #[cfg(target_os = "macos")]
    for prefix in ["/opt/homebrew", "/usr/local"] {
        dirs.push(PathBuf::from(prefix).join("bin"));
        dirs.push(PathBuf::from(prefix).join("sbin"));
        for formula in ["node", "node@26", "node@24", "node@22"] {
            dirs.push(PathBuf::from(prefix).join("opt").join(formula).join("bin"));
        }
    }
    if let Some(home) = env::var_os("HOME").or_else(|| env::var_os("USERPROFILE")) {
        let home = PathBuf::from(home);
        let root = |key: &str, fallback: &str| {
            env::var_os(key)
                .map(PathBuf::from)
                .unwrap_or_else(|| home.join(fallback))
        };
        dirs.extend([home.join(".local/bin"), home.join(".cargo/bin")]);
        let volta = root("VOLTA_HOME", ".volta");
        let asdf = root("ASDF_DATA_DIR", ".asdf");
        let nvm = root("NVM_DIR", ".nvm").join("versions/node");
        dirs.extend([
            volta.join("bin"),
            asdf.join("shims"),
            nvm.join("current/bin"),
        ]);
        dirs.extend(versions(nvm, "bin"));
        dirs.extend(versions(asdf.join("installs/nodejs"), "bin"));
        dirs.extend(versions(volta.join("tools/image/node"), "bin"));
        for base in [
            root("FNM_DIR", ".fnm"),
            home.join("Library/Application Support/fnm"),
            home.join(".local/share/fnm"),
        ] {
            dirs.extend(versions(
                base.join("node-versions"),
                if cfg!(windows) {
                    "installation"
                } else {
                    "installation/bin"
                },
            ));
        }
    }
    if let Some(path) = env::var_os("PATH") {
        dirs.extend(env::split_paths(&path).filter(|p| p.is_absolute()));
    }
    env::join_paths(dirs)
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned()
}

pub fn find_node(path: &str) -> Option<String> {
    let name = if cfg!(windows) { "node.exe" } else { "node" };
    for dir in env::split_paths(path).filter(|p| p.is_absolute()) {
        let candidate = dir.join(name);
        if !candidate.is_file() {
            continue;
        }
        let mut cmd = Command::new(&candidate);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000);
        }
        if let Ok(out) = cmd
            .arg("--version")
            .env("PATH", path)
            .stdin(Stdio::null())
            .output()
        {
            let version = String::from_utf8_lossy(&out.stdout);
            if out.status.success()
                && version
                    .trim()
                    .trim_start_matches('v')
                    .parse::<semver::Version>()
                    .is_ok_and(|v| v >= semver::Version::new(22, 6, 0))
            {
                return Some(candidate.to_string_lossy().into_owned());
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_an_empty_search_path() {
        assert!(find_node("").is_none());
    }

    #[cfg(unix)]
    #[test]
    fn finds_installed_versions_in_numeric_order_and_skips_broken_shims() {
        use std::os::unix::fs::PermissionsExt;
        let base = env::temp_dir().join(format!("vibe-node-{}", std::process::id()));
        fs::create_dir(&base).unwrap();
        for (dir, output) in [
            ("v22.9.0", "v22.9.0"),
            ("v22.10.0", "v22.10.0"),
            ("v23.0.0", "v22.5.9"),
            ("v24.0.0", "v20.0.0"),
            ("v25.0.0", "broken"),
        ] {
            let bin = base.join(dir).join("installation/bin");
            fs::create_dir_all(&bin).unwrap();
            fs::write(bin.join("node"), format!("#!/bin/sh\necho {output}\n")).unwrap();
            fs::set_permissions(bin.join("node"), fs::Permissions::from_mode(0o755)).unwrap();
        }
        let path = env::join_paths(versions(base.clone(), "installation/bin")).unwrap();
        assert!(find_node(path.to_str().unwrap())
            .unwrap()
            .ends_with("/v22.10.0/installation/bin/node"));
        fs::remove_dir_all(base).unwrap();
    }
}
