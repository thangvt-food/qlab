use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::acp::project::ConnKind;
use crate::error::{Error, Result};

pub const LOCAL_HOST_ID: &str = "local";
/// The webview keys every cloud transcript by this id; it is not a real process.
pub const CLOUD_HOST_ID: &str = "cloud";

fn cloud_host() -> HostCfg {
    HostCfg {
        id: CLOUD_HOST_ID.to_string(),
        label: "Qoder Cloud".to_string(),
        kind: ConnKind::Cloud,
        alias: None,
        cwd_default: None,
        remote_cmd: None,
        enabled: true,
    }
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct HostCfg {
    pub id: String,
    pub label: String,
    pub kind: ConnKind,
    /// ssh alias from ~/.ssh/config
    pub alias: Option<String>,
    /// directory offered by default when opening a session on this host
    pub cwd_default: Option<String>,
    /// fixed remote command; defaults to `sh -lc 'exec qoder --acp'`
    pub remote_cmd: Option<String>,
    pub enabled: bool,
}

impl Default for HostCfg {
    fn default() -> Self {
        Self {
            id: LOCAL_HOST_ID.to_string(),
            label: "Máy này".to_string(),
            kind: ConnKind::Local,
            alias: None,
            cwd_default: Some(std::env::var("HOME").unwrap_or_else(|_| "/".into())),
            remote_cmd: None,
            enabled: true,
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Tab {
    pub conn_id: String,
    pub session_id: String,
    pub cwd: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Layout {
    pub open_tabs: Vec<Tab>,
    pub active_tab: Option<String>,
    pub sidebar_width: Option<f64>,
}

/// Everything the app remembers lives here; `~/.qoder` stays owned by the CLI
/// and is never written by qlab.
pub struct ConfigStore {
    root: PathBuf,
}

impl ConfigStore {
    pub fn new(root: PathBuf) -> Result<Self> {
        fs::create_dir_all(&root).map_err(|e| Error::Config(e.to_string()))?;
        Ok(Self { root })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    fn file(&self, name: &str) -> PathBuf {
        self.root.join(name)
    }

    /// Write-then-rename so a crash mid-save cannot truncate the config.
    fn write_json<T: Serialize + ?Sized>(&self, name: &str, value: &T) -> Result<()> {
        let path = self.file(name);
        let tmp = path.with_extension("json.tmp");
        let body = serde_json::to_string_pretty(value)?;
        fs::write(&tmp, body)?;
        fs::rename(&tmp, path)?;
        Ok(())
    }

    fn read_json<T: serde::de::DeserializeOwned>(&self, name: &str) -> Result<Option<T>> {
        let path = self.file(name);
        if !path.exists() {
            return Ok(None);
        }
        let text = fs::read_to_string(path)?;
        match serde_json::from_str::<T>(&text) {
            Ok(v) => Ok(Some(v)),
            Err(e) => {
                log::warn!("{name} hỏng ({e}); dùng giá trị mặc định");
                Ok(None)
            }
        }
    }

    pub fn hosts(&self) -> Result<Vec<HostCfg>> {
        Ok(self
            .read_json::<Vec<HostCfg>>("hosts.json")?
            .unwrap_or_else(|| vec![HostCfg::default(), cloud_host()]))
    }

    pub fn save_hosts(&self, hosts: &[HostCfg]) -> Result<()> {
        self.write_json("hosts.json", hosts)
    }

    pub fn host(&self, id: &str) -> Result<Option<HostCfg>> {
        Ok(self.hosts()?.into_iter().find(|h| h.id == id))
    }

    pub fn upsert_host(&self, host: HostCfg) -> Result<Vec<HostCfg>> {
        let mut hosts = self.hosts()?;
        match hosts.iter_mut().find(|h| h.id == host.id) {
            Some(slot) => *slot = host,
            None => hosts.push(host),
        }
        if hosts.iter().all(|h| h.kind != ConnKind::Local) {
            hosts.insert(0, HostCfg::default());
        }
        if hosts.iter().all(|h| h.kind != ConnKind::Cloud) {
            hosts.push(cloud_host());
        }
        self.save_hosts(&hosts)?;
        Ok(hosts)
    }

    pub fn delete_host(&self, id: &str) -> Result<Vec<HostCfg>> {
        let mut hosts = self.hosts()?;
        if id == LOCAL_HOST_ID {
            return Err(Error::Config("không xoá được host local".into()));
        }
        hosts.retain(|h| h.id != id);
        self.save_hosts(&hosts)?;
        Ok(hosts)
    }

    pub fn layout(&self) -> Result<Layout> {
        Ok(self.read_json::<Layout>("layout.json")?.unwrap_or_default())
    }

    pub fn save_layout(&self, layout: &Layout) -> Result<()> {
        self.write_json("layout.json", layout)
    }
}
