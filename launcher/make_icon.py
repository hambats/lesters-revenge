#!/usr/bin/env python3
"""Generate crisp multi-resolution cyber-FPV Goggles 3 icon (app_icon.ico)."""
from pathlib import Path
from PIL import Image, ImageDraw

OUT_ICO = Path(__file__).resolve().parent / "app_icon.ico"


def render_icon(size: int = 256) -> Image.Image:
    im = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    d = ImageDraw.Draw(im, "RGBA")
    pad = int(size * 0.06)

    # Dark cyber chassis rounded square
    r_bg = int(size * 0.22)
    d.rounded_rectangle([pad, pad, size - pad, size - pad], radius=r_bg, fill=(11, 15, 23, 255), outline=(34, 211, 238, 255), width=max(2, size // 32))

    # Subtle top-right amber FPV accent stripe
    d.rounded_rectangle([int(size * 0.64), int(size * 0.14), int(size * 0.86), int(size * 0.19)], radius=max(1, size // 64), fill=(245, 158, 11, 255))

    # Dual antennas
    ant_w = max(2, int(size * 0.045))
    d.line([(int(size * 0.30), int(size * 0.38)), (int(size * 0.24), int(size * 0.18))], fill=(56, 189, 248, 255), width=ant_w)
    d.line([(int(size * 0.70), int(size * 0.38)), (int(size * 0.76), int(size * 0.18))], fill=(56, 189, 248, 255), width=ant_w)
    tip_r = max(2, int(size * 0.032))
    for tx, ty in ((0.24, 0.18), (0.76, 0.18)):
        cx, cy = int(size * tx), int(size * ty)
        d.ellipse([cx - tip_r, cy - tip_r, cx + tip_r, cy + tip_r], fill=(245, 158, 11, 255))

    # Goggles 3 visor shell
    vx0, vy0, vx1, vy1 = int(size * 0.16), int(size * 0.36), int(size * 0.84), int(size * 0.68)
    d.rounded_rectangle([vx0, vy0, vx1, vy1], radius=int(size * 0.09), fill=(21, 30, 46, 255), outline=(148, 163, 184, 255), width=max(2, size // 42))

    # Nose bridge cutout
    d.polygon(
        [
            (int(size * 0.44), vy1 + 2),
            (int(size * 0.56), vy1 + 2),
            (int(size * 0.50), int(size * 0.58)),
        ],
        fill=(11, 15, 23, 255),
    )

    # Dual glowing stereo OLED lenses (Cyan Left + Amber Right subtle 3D hint)
    for lx0, lx1, col, core in (
        (0.22, 0.46, (34, 211, 238, 255), (165, 243, 252, 255)),
        (0.54, 0.78, (245, 158, 11, 255), (253, 230, 138, 255)),
    ):
        x0, y0, x1, y1 = int(size * lx0), int(size * 0.42), int(size * lx1), int(size * 0.60)
        d.rounded_rectangle([x0, y0, x1, y1], radius=int(size * 0.05), fill=(9, 14, 22, 255), outline=col, width=max(2, size // 36))
        cx, cy = (x0 + x1) // 2, (y0 + y1) // 2
        rw, rh = max(2, (x1 - x0) // 4), max(2, (y1 - y0) // 5)
        d.ellipse([cx - rw, cy - rh, cx + rw, cy + rh], fill=core)

    # Bottom glowing FPV horizon reticle bar
    d.line([(int(size * 0.24), int(size * 0.79)), (int(size * 0.42), int(size * 0.79))], fill=(34, 211, 238, 220), width=max(2, size // 40))
    d.line([(int(size * 0.58), int(size * 0.79)), (int(size * 0.76), int(size * 0.79))], fill=(34, 211, 238, 220), width=max(2, size // 40))
    d.ellipse([int(size * 0.48), int(size * 0.77), int(size * 0.52), int(size * 0.81)], fill=(245, 158, 11, 255))
    return im


def main() -> int:
    hi = render_icon(256)
    hi.save(OUT_ICO, format="ICO", sizes=[(16, 16), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
    print(f"ICON_OK -> {OUT_ICO}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
