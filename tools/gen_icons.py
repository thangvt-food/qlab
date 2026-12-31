#!/usr/bin/env python3
"""Render the qlab application icons (CI never regenerates them).

Run:  python3 -I tools/gen_icons.py
"""

from pathlib import Path

from PIL import Image, ImageDraw

OUT = Path(__file__).resolve().parent.parent / "src-tauri" / "icons"
SIZE = 1024

BG_TOP = (16, 22, 30, 255)
BG_BOTTOM = (10, 15, 21, 255)
PROMPT = (110, 231, 183, 255)
BAR = (86, 156, 255, 255)
DIM = (120, 138, 155, 255)


def rounded_mask(size: int, radius: int) -> Image.Image:
    m = Image.new("L", (size, size), 0)
    ImageDraw.Draw(m).rounded_rectangle([0, 0, size - 1, size - 1], radius=radius, fill=255)
    return m


def render(size: int) -> Image.Image:
    s = SIZE
    img = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    layer = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)

    # vertical gradient body
    for y in range(s):
        t = y / (s - 1)
        c = tuple(round(BG_TOP[i] + (BG_BOTTOM[i] - BG_TOP[i]) * t) for i in range(3))
        d.line([(0, y), (s, y)], fill=c + (255,))

    u = s / 1024  # unit

    # three stacked session rows: the top one is the waiting-for-approval one
    rows = [(232, BAR), (452, DIM), (672, DIM)]
    for y, color in rows:
        d.rounded_rectangle([176 * u, y * u, 300 * u, (y + 120) * u], radius=26 * u, fill=color[:3] + (90,))

    # prompt chevron
    w = 62 * u
    d.line([(250 * u, 380 * u), (390 * u, 512 * u)], fill=PROMPT[:3] + (255,), width=int(w), joint="curve")
    d.line([(390 * u, 512 * u), (250 * u, 644 * u)], fill=PROMPT[:3] + (255,), width=int(w), joint="curve")

    # cursor block
    d.rounded_rectangle([450 * u, 570 * u, 700 * u, 648 * u], radius=14 * u, fill=PROMPT[:3] + (230,))

    img = Image.alpha_composite(img, layer)
    img.putalpha(rounded_mask(s, int(220 * u)))

    # 1px hairline so the tile stays readable on a dark dock
    edge = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    de = ImageDraw.Draw(edge)
    de.rounded_rectangle([0, 0, s - 1, s - 1], radius=int(220 * u), outline=(255, 255, 255, 26), width=int(10 * u))
    img = Image.alpha_composite(img, edge)

    return img.resize((size, size), Image.LANCZOS)


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    targets = {
        "32x32.png": 32,
        "128x128.png": 128,
        "128x128@2x.png": 256,
        "icon.png": 512,
    }
    for name, size in targets.items():
        render(size).save(OUT / name, optimize=True)
        print(f"wrote {OUT / name} ({size}x{size})")


if __name__ == "__main__":
    main()
