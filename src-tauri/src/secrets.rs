use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

use crate::error::{Error, Result};

const ENV_PAT: &str = "QODER_PERSONAL_ACCESS_TOKEN";
const TOKEN_FILE: &str = "cloud.token";

/// Cloud PAT storage. Secret Service (keyring) was dropped deliberately: it adds
/// a large dependency tree we cannot compile-test locally, and the box this ships
/// to is a single-user machine. Fallback order: env var, then a 0600 file.
pub struct Secrets {
    dir: PathBuf,
}

impl Secrets {
    pub fn new(dir: PathBuf) -> Self {
        Self { dir }
    }

    fn path(&self) -> PathBuf {
        self.dir.join(TOKEN_FILE)
    }

    pub fn source(&self) -> &'static str {
        if std::env::var(ENV_PAT)
            .ok()
            .filter(|s| !s.trim().is_empty())
            .is_some()
        {
            "env"
        } else if self.path().exists() {
            "file"
        } else {
            "none"
        }
    }

    pub fn pat(&self) -> Option<String> {
        if let Ok(v) = std::env::var(ENV_PAT) {
            let v = v.trim().to_string();
            if !v.is_empty() {
                return Some(v);
            }
        }
        fs::read_to_string(self.path())
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    }

    pub fn set(&self, token: &str) -> Result<()> {
        let token = token.trim();
        if token.is_empty() {
            return Err(Error::Config("token rỗng".into()));
        }
        if token.len() > 256 {
            return Err(Error::Config("token quá dài".into()));
        }
        fs::create_dir_all(&self.dir)?;
        let path = self.path();
        write_private(&path, token)?;
        Ok(())
    }

    pub fn clear(&self) -> Result<()> {
        let path = self.path();
        if path.exists() {
            fs::remove_file(path)?;
        }
        Ok(())
    }

    /// Never hand the raw token to the webview.
    pub fn masked(token: &str) -> String {
        let chars: Vec<char> = token.chars().collect();
        if chars.len() <= 8 {
            return "••••".to_string();
        }
        let head: String = chars.iter().take(3).collect();
        let tail: String = chars
            .iter()
            .rev()
            .take(4)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect();
        format!("{head}…{tail}")
    }
}

#[cfg(unix)]
fn write_private(path: &Path, token: &str) -> Result<()> {
    use std::os::unix::fs::OpenOptionsExt;
    let mut f = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(path)?;
    f.write_all(token.as_bytes())?;
    f.write_all(b"\n")?;
    f.flush()?;
    Ok(())
}

#[cfg(not(unix))]
fn write_private(path: &Path, token: &str) -> Result<()> {
    fs::write(path, format!("{token}\n"))
}
