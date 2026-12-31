#!/usr/bin/env python3
"""Gom bundle + chữ ký .sig thành `latest.json` cho Tauri updater.

Tên tệp trên release không trùng tên tại máy build: GitHub thay khoảng trắng
("qlab_0.1.0_amd64.AppImage") thành dấu chấm, nên URL phải lấy từ danh sách
asset thật (`--assets`, xuất ra từ API release) chứ không suy từ tên tại chỗ.
Updater chỉ cài được các định dạng resolve() nhận ra; gói khác vẫn tải tay.
"""

import argparse
import datetime
import json
import os
import re
import sys
import urllib.parse


def resolve(names):
    """Ánh mỗi nền tảng tới đúng tên gói, bỏ ngoài sổ các AppImage công cụ."""
    names = [f for f in names if "linuxdeploy" not in f]
    out = {}
    appimage = [f for f in names if f.endswith(".AppImage")]
    msi = [f for f in names if f.endswith(".msi")]
    setup = [f for f in names if f.endswith("-setup.exe")]
    packs = [f for f in names if f.endswith(".app.tar.gz")]
    arm = [f for f in packs if re.search(r"(aarch64|arm64)", f)]
    intel = [f for f in packs if re.search(r"(x86_64|x64|amd64)", f)]
    if appimage:
        out["linux-x86_64"] = appimage[0]
    if msi:
        out["windows-x86_64"] = msi[0]
    elif setup:
        out["windows-x86_64"] = setup[0]
    if arm:
        out["darwin-aarch64"] = arm[0]
    if intel:
        out["darwin-x86_64"] = intel[0]
    # Runner macos-latest là arm64 và tên gói không kèm kiến trúc: gọi đúng darwin-aarch64.
    if len(packs) == 1 and "darwin-aarch64" not in out and "darwin-x86_64" not in out:
        out["darwin-aarch64"] = packs[0]
    return out


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dir", required=True, help="Thư mục chứa bundle và *.sig")
    ap.add_argument("--assets", help="Tệp lists tên asset trên release, mỗi dòng một tên")
    ap.add_argument("--config", required=True, help="Đường dẫn tauri.conf.json")
    ap.add_argument("--tag", required=True)
    ap.add_argument("--repo", required=True, help="owner/name")
    ap.add_argument("--notes", default="")
    ap.add_argument("--out", required=True)
    args = ap.parse_args()

    with open(args.config, encoding="utf-8") as handle:
        version = json.load(handle)["version"]

    if args.assets:
        with open(args.assets, encoding="utf-8") as handle:
            names = [line.strip() for line in handle if line.strip()]
    else:
        names = sorted(os.listdir(args.dir))

    platforms = {}
    for platform, name in resolve(names).items():
        signature = f"{name}.sig"
        path = os.path.join(args.dir, signature)
        if not os.path.exists(path):
            print(
                f"::error file={name}::thiếu chữ ký {signature} — build chưa có TAURI_SIGNING_PRIVATE_KEY?",
                file=sys.stderr,
            )
            return 1
        with open(path, encoding="utf-8") as handle:
            platforms[platform] = {
                "signature": handle.read().strip(),
                "url": "https://github.com/{}/releases/download/{}/{}".format(
                    args.repo, args.tag, urllib.parse.quote(name)
                ),
            }

    if not platforms:
        print("::error::không có bundle nào cập nhật được", file=sys.stderr)
        return 1

    manifest = {
        "version": version,
        "notes": args.notes or f"qlab {version}",
        "pub_date": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "platforms": platforms,
    }
    with open(args.out, "w", encoding="utf-8") as handle:
        json.dump(manifest, handle, ensure_ascii=False, indent=2)
        handle.write("\n")
    print("latest.json:", ", ".join(sorted(platforms)))
    return 0


if __name__ == "__main__":
    sys.exit(main())
