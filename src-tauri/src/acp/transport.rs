use std::path::Path;
use std::process::Stdio;

use tokio::process::{Child, ChildStdin, ChildStdout, Command};

use crate::error::{Error, Result};

pub const REMOTE_CMD_DEFAULT: &str = "sh -lc 'exec qoder --acp'";

pub struct ChildIo {
    pub stdin: ChildStdin,
    pub stdout: ChildStdout,
    pub child: Child,
}

/// Reject anything that ssh could read as an option (e.g. `-oProxyCommand=...`)
/// or as a host-list injection. Aliases come from the user's own config file but
/// are still passed to a process, so validate at the boundary.
pub fn check_ssh_alias(alias: &str) -> Result<()> {
    let ok = !alias.is_empty()
        && alias.len() <= 64
        && !alias.starts_with('-')
        && !alias.contains("--")
        && alias
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'));
    if ok {
        Ok(())
    } else {
        Err(Error::Config(format!("ssh alias không hợp lệ: {alias:?}")))
    }
}

fn check_remote_cmd(cmd: &str) -> Result<&str> {
    let cmd = cmd.trim();
    if cmd.is_empty() || cmd.len() > 512 {
        return Err(Error::Config("lệnh remote rỗng hoặc quá dài".into()));
    }
    Ok(cmd)
}

/// argv only — never a shell string we assemble ourselves.
pub async fn spawn_local(qoder: &Path, cwd: Option<&Path>) -> Result<ChildIo> {
    if !qoder.exists() {
        return Err(Error::Config(format!(
            "không tìm thấy qodercli tại {}",
            qoder.display()
        )));
    }
    let mut cmd = Command::new(qoder);
    cmd.arg("--acp");
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }
    spawn(cmd).await
}

pub async fn spawn_ssh(alias: &str, remote_cmd: &str, control_dir: &Path) -> Result<ChildIo> {
    check_ssh_alias(alias)?;
    let remote = check_remote_cmd(remote_cmd)?.to_string();
    std::fs::create_dir_all(control_dir).ok();

    let control_path = format!(
        "{}/cm-%C",
        control_dir.display().to_string().replace(' ', "")
    );

    let mut cmd = Command::new("ssh");
    cmd.arg("-T")
        .arg("-o")
        .arg("BatchMode=yes")
        .arg("-o")
        .arg("ControlMaster=auto")
        .arg("-o")
        .arg(format!("ControlPath={control_path}"))
        .arg("-o")
        .arg("ServerAliveInterval=30")
        .arg("-o")
        .arg("ServerAliveCountMax=3")
        .arg("--")
        .arg(alias)
        // One argv element: ssh hands it to the remote shell, nothing is built locally.
        .arg(remote);
    spawn(cmd).await
}

async fn spawn(mut cmd: Command) -> Result<ChildIo> {
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let mut child = cmd
        .spawn()
        .map_err(|e| Error::Config(format!("không khởi động được tiến trình: {e}")))?;
    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| Error::Acp("stdin biến mất".into()))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| Error::Acp("stdout biến mất".into()))?;
    Ok(ChildIo {
        stdin,
        stdout,
        child,
    })
}
