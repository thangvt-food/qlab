//! Cầu nối debug để lái UI từ bên ngoài: `POST /eval` đưa JavaScript vào webview,
//! JS trả kết quả qua lệnh `debug_out`, driver đọc lại bằng `GET /out`. Chỉ bật khi
//! `QLAB_DEBUG=1` và chỉ bind loopback, nên không có đường nào từ máy khác vào đây.

use std::collections::VecDeque;
use std::sync::{Mutex, OnceLock};

use serde_json::{json, Value};
use tauri::{AppHandle, Manager};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

const DEFAULT_PORT: u16 = 47_711;
const OUT_CAP: usize = 200;
const MSG_CAP: usize = 4000;
const HEAD_CAP: usize = 64 * 1024;

static OUT: OnceLock<Mutex<VecDeque<String>>> = OnceLock::new();

fn out() -> &'static Mutex<VecDeque<String>> {
    OUT.get_or_init(|| Mutex::new(VecDeque::with_capacity(OUT_CAP)))
}

pub fn enabled() -> bool {
    std::env::var("QLAB_DEBUG").is_ok_and(|v| v == "1")
}

#[tauri::command]
pub fn debug_enabled() -> bool {
    enabled()
}

#[tauri::command]
pub fn debug_out(msg: String) {
    let mut queue = out().lock().unwrap_or_else(|e| e.into_inner());
    if queue.len() >= OUT_CAP {
        queue.pop_front();
    }
    let text: String = msg.chars().take(MSG_CAP).collect();
    queue.push_back(text);
}

fn drain_out() -> Vec<String> {
    let mut queue = out().lock().unwrap_or_else(|e| e.into_inner());
    queue.drain(..).collect()
}

pub fn start(app: AppHandle) {
    if !enabled() {
        return;
    }
    let port = std::env::var("QLAB_DEBUG_PORT")
        .ok()
        .and_then(|p| p.parse::<u16>().ok())
        .unwrap_or(DEFAULT_PORT);
    tauri::async_runtime::spawn(async move {
        let listener = match TcpListener::bind(("127.0.0.1", port)).await {
            Ok(l) => l,
            Err(e) => {
                log::warn!("cầu nối debug không bind được 127.0.0.1:{port}: {e}");
                return;
            }
        };
        log::warn!("cầu nối debug đang lắng nghe http://127.0.0.1:{port}");
        loop {
            match listener.accept().await {
                Ok((sock, _)) => {
                    let app = app.clone();
                    tauri::async_runtime::spawn(async move {
                        let _ = serve(sock, app).await;
                    });
                }
                Err(e) => log::warn!("cầu nối debug accept thất bại: {e}"),
            }
        }
    });
}

async fn serve(mut sock: TcpStream, app: AppHandle) -> std::io::Result<()> {
    let mut buf: Vec<u8> = Vec::new();
    let mut chunk = [0u8; 2048];
    let head_end = loop {
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos;
        }
        if buf.len() > HEAD_CAP {
            return respond(&mut sock, 400, r#"{"ok":false,"error":"phần đầu quá dài"}"#).await;
        }
        let n = sock.read(&mut chunk).await?;
        if n == 0 {
            return Ok(());
        }
        buf.extend_from_slice(&chunk[..n]);
    };
    let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
    let mut body: Vec<u8> = buf[head_end + 4..].to_vec();
    let want = content_length(&head);
    while body.len() < want {
        let n = sock.read(&mut chunk).await?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&chunk[..n]);
    }
    let body = String::from_utf8_lossy(&body).to_string();
    let (method, path) = request_line(&head);
    handle(&mut sock, &app, &method, &path, &body).await
}

fn request_line(head: &str) -> (String, String) {
    let mut parts = head.lines().next().unwrap_or_default().split_whitespace();
    (
        parts.next().unwrap_or_default().to_string(),
        parts.next().unwrap_or_default().to_string(),
    )
}

fn content_length(head: &str) -> usize {
    head.lines()
        .find_map(|l| {
            let (k, v) = l.split_once(':')?;
            if k.trim().eq_ignore_ascii_case("content-length") {
                v.trim().parse::<usize>().ok()
            } else {
                None
            }
        })
        .unwrap_or(0)
}

async fn handle(
    sock: &mut TcpStream,
    app: &AppHandle,
    method: &str,
    path: &str,
    body: &str,
) -> std::io::Result<()> {
    match (method, path) {
        ("GET", "/ping") => {
            let reply = json!({
                "ok": true,
                "debug": true,
                "version": app.package_info().version.to_string(),
            });
            respond(sock, 200, &reply.to_string()).await
        }
        ("GET", "/out") => {
            respond(
                sock,
                200,
                &json!({ "ok": true, "lines": drain_out() }).to_string(),
            )
            .await
        }
        ("POST", "/eval") => eval(sock, app, body).await,
        _ => respond(sock, 404, r#"{"ok":false,"error":"không có route"}"#).await,
    }
}

async fn eval(sock: &mut TcpStream, app: &AppHandle, body: &str) -> std::io::Result<()> {
    let parsed: Value = match serde_json::from_str(body) {
        Ok(v) => v,
        Err(e) => {
            return respond(
                sock,
                400,
                &json!({ "ok": false, "error": e.to_string() }).to_string(),
            )
            .await;
        }
    };
    let Some(js) = parsed.get("js").and_then(Value::as_str) else {
        return respond(sock, 400, r#"{"ok":false,"error":"thiếu trường js"}"#).await;
    };
    let Some(win) = app.get_webview_window("main") else {
        return respond(sock, 503, r#"{"ok":false,"error":"không có cửa sổ main"}"#).await;
    };
    match win.eval(js) {
        Ok(()) => respond(sock, 200, r#"{"ok":true}"#).await,
        Err(e) => {
            respond(
                sock,
                500,
                &json!({ "ok": false, "error": e.to_string() }).to_string(),
            )
            .await
        }
    }
}

async fn respond(sock: &mut TcpStream, code: u16, body: &str) -> std::io::Result<()> {
    let status = match code {
        200 => "OK",
        400 => "Bad Request",
        404 => "Not Found",
        503 => "Service Unavailable",
        _ => "Internal Server Error",
    };
    let head = format!(
        "HTTP/1.1 {code} {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
        body.len()
    );
    sock.write_all(head.as_bytes()).await?;
    sock.write_all(body.as_bytes()).await
}
