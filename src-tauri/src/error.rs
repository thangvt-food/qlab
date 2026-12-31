use std::fmt;

#[derive(Debug, Clone, thiserror::Error)]
pub enum Error {
    #[error("ACP: {0}")]
    Acp(String),
    #[error("yêu cầu JSON-RPC thất bại: {0}")]
    Rpc(String),
    #[error("chưa kết nối — hãy kết nối host trước")]
    NotConnected,
    #[error("đã hủy")]
    Cancelled,
    #[error("hết thời gian chờ")]
    Timeout,
    #[error("cấu hình: {0}")]
    Config(String),
    #[error("cloud API: {0}")]
    Http(String),
    #[error(transparent)]
    Io(#[from] std::io::Error),
    #[error(transparent)]
    Json(#[from] serde_json::Error),
    #[error("{0}")]
    Other(String),
}

impl Error {
    /// Commands return `Result<T, String>`; keeping the code short and the
    /// webview-facing shape identical for every failure.
    pub fn msg(self) -> String {
        self.to_string()
    }
}

impl From<reqwest::Error> for Error {
    fn from(e: reqwest::Error) -> Self {
        Error::Http(e.to_string())
    }
}

pub type Result<T> = std::result::Result<T, Error>;
