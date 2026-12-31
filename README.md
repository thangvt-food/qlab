# qlab

Bảng điều khiển tập trung cho các session Qoder agent: một cửa sổ native thay vì
nhiều terminal + tab web. Gửi prompt, duyệt tool call, đổi mode/model, xem
transcript của session đang chạy ở máy khác (SSH) và trên Qoder Cloud.

## Kiến trúc

```
webview (React)  ──invoke/event──  Rust core (Tauri 2)
                                      ├── host local   : qoder --acp     (stdio JSON-RPC)
                                      ├── host ssh     : ssh → qoder --acp
                                      └── cloud        : REST + SSE /api/v1/cloud
```

- **ACP** (`qoder --acp`) là đường có tài liệu: NDJSON, một message một dòng.
  Mọi projection (transcript, tool card, diff, usage) nằm bên Rust; webview chỉ
  nhận item đã dựng sẵn nên `session_snapshot` và event luôn cùng một hình.
- Cloud dùng surface **có tài liệu** (Qoder Cloud Agents). Endpoint nội bộ mà web
  console dùng và thư mục `~/.qoder/remote-control` **không** được đụng tới.
- `~/.qoder` thuộc về CLI. qlab chỉ đọc, không ghi; cấu hình của riêng nó nằm ở
  app config dir (`hosts.json`, `layout.json`).

## Build

Không build trên máy dev. Mọi bản nhị phân do GitHub Actions sinh ra:

| workflow | chạy khi | kết quả |
| --- | --- | --- |
| `check.yml` | push/PR | `tsc --noEmit`, `cargo check`, `clippy -D warnings` |
| `release.yml` | tag `v*`, hoặc chạy tay | AppImage (+ `.sig`, `latest.json` nếu có khoá) |

```bash
git tag v0.1.0 && git push origin v0.1.0     # publish + bật auto-update
gh workflow run release.yml                  # chỉ build để tải artifact về thử
```

## Thiết lập một lần

1. Khoá ký updater:
   ```bash
   npx @tauri-apps/cli signer generate -w ~/.tauri/qlab.key
   ```
   Dán public key (dòng `Public signature`) vào `src-tauri/tauri.conf.json`
   thay cho `REPLACE_WITH_OUTPUT_OF_tauri_signer_generate`. Private key **không**
   bao giờ commit.
2. Tạo repo và đẩy:
   ```bash
   git remote add origin https://github.com/<owner>/qlab.git
   git push -u origin main
   ```
3. Bí mật:
   ```bash
   gh secret set TAURI_SIGNING_PRIVATE_KEY < ~/.tauri/qlab.key
   gh secret set TAURI_SIGNING_PRIVATE_KEY_PASSWORD   # mật khẩu của key, nếu có
   ```
   Thiếu khoá hoặc chưa thay pubkey thì workflow vẫn build AppImage nhưng tắt
   `createUpdaterArtifacts` — app chạy bình thường, chỉ không tự cập nhật.
4. Cloud: lấy PAT từ <https://qoder.com/account/integrations> (`pt-…`), dán vào
   Settings trong app. Ưu tiên biến môi trường `QODER_PERSONAL_ACCESS_TOKEN` nếu
   muốn; nếu lưu qua app thì token nằm trong file `cloud.token` quyền 0600 và
   không bao giờ được đưa xuống webview (chỉ hiện dạng che mask).

## Dùng

- Sidebar: host (local / ssh / cloud) → session. `+` để mở thư mục mới.
- Transcript: message, thought, tool card (diff + output), plan, usage.
- Composer: Enter gửi, Shift+Enter xuống dòng, `/` gợi ý slash command từ server.
- Dropdown mode/model lấy thẳng từ `configOptions` của session, không hardcode.
- Hàng đợi duyệt tool call hiện ở trên cùng; quá hạn 10 phút thì tự cancel phía
  agent chứ không treo mãi.
- AppImage đã ký sẽ tự tải bản mới khi Actions build xong (kiểm tra mỗi 6 giờ,
  hoặc bấm "Cập nhật" trong Settings).

## Ghi chú

- `session/list` của ACP không trả `cwd`, nên qlab giữ bảng session→(host, cwd)
  của riêng nó; session mở từ máy khác có thể hiện thiếu đường dẫn tới khi load.
- `session/load` báo lỗi `already open` nếu chính tiến trình đó đang giữ session —
  qlab coi đó là phiên đã mở và trả metadata đang có.
- Icon: `python3 -I tools/gen_icons.py`.
- Probe giao thức (dùng khi cần soi lại wire format): `python3 -I
  tools/acp_probe.py --capabilities`, fixtures vào `tools/fixtures/` (gitignore).
