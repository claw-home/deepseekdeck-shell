#!/usr/bin/env python3
"""Render DeepSeekDeck app icons from the official DeepSeek whale SVG.

Pure Python + PIL + numpy (no ImageMagick). Emits:
  assets/icon.png            1024x1024 app icon (white squircle + blue whale)
  assets/trayTemplate.png    22px monochrome whale (menu-bar template)
  assets/trayTemplate@2x.png 44px monochrome whale
The .icns / .iconset are built afterwards by build-icons.sh via sips+iconutil.

The whale path supports the SVG syntax used by the official logo (M/C/Z),
rasterized with the nonzero winding rule and supersampled for antialiasing.
"""
import re
from pathlib import Path

from PIL import Image, ImageDraw

HERE = Path(__file__).resolve().parent
ASSETS = HERE.parent / "assets"
WHALE_SVG = ASSETS / "whale.svg"
ICON_PNG = ASSETS / "icon.png"
TRAY = ASSETS / "trayTemplate.png"
TRAY2X = ASSETS / "trayTemplate@2x.png"

DEEPSEEK_BLUE = (77, 107, 254, 255)  # official #4D6BFE

# --------------------------------------------------------------------------
# SVG path parsing (subset: M / C / Z, implicit repeats)
# --------------------------------------------------------------------------

TOKEN_RE = re.compile(r"[MCLCZmlcz]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?")


def tokenize(d):
    return TOKEN_RE.findall(d)


def parse_path(d):
    toks = tokenize(d)
    subpaths = []
    cur = None
    i, n = 0, len(toks)
    while i < n:
        t = toks[i]
        if t in "MCLCZmlcz":
            cmd = t.upper()
            i += 1
            if cmd == "M":
                if cur is not None:
                    subpaths.append(cur)
                cur = [("M", float(toks[i]), float(toks[i + 1]))]
                i += 2
            elif cmd == "C":
                cur.append(("C", [float(x) for x in toks[i:i + 6]]))
                i += 6
            elif cmd == "Z":
                cur.append(("Z",))
        else:
            cmd = cur[-1][0] if cur else "M"
            if cmd == "M":
                cmd = "L"
            if cmd == "C":
                cur.append(("C", [float(x) for x in toks[i:i + 6]]))
                i += 6
            else:
                raise ValueError(f"unexpected token {t!r}")
    if cur is not None:
        subpaths.append(cur)
    return subpaths


def flatten_subpath(sp, steps=48):
    pts = []
    cur = start = None
    for item in sp:
        cmd = item[0]
        if cmd == "M":
            cur = start = (item[1], item[2])
            pts.append(cur)
        elif cmd == "C":
            x0, y0 = cur
            x1, y1, x2, y2, x3, y3 = item[1]
            for k in range(1, steps + 1):
                t = k / steps
                mt = 1 - t
                x = mt**3 * x0 + 3 * mt**2 * t * x1 + 3 * mt * t**2 * x2 + t**3 * x3
                y = mt**3 * y0 + 3 * mt**2 * t * y1 + 3 * mt * t**2 * y2 + t**3 * y3
                pts.append((x, y))
            cur = (x3, y3)
        elif cmd == "Z":
            if start is not None and cur != start:
                pts.append(start)
    return pts


def load_whale_subpaths():
    import xml.etree.ElementTree as ET
    tree = ET.parse(WHALE_SVG)
    root = tree.getroot()
    viewbox = [float(v) for v in root.get("viewBox").split()]
    d = root.find(".//{http://www.w3.org/2000/svg}path").get("d")
    return parse_path(d), viewbox


# --------------------------------------------------------------------------
# Nonzero-winding scanline rasterizer (vectorized over x with numpy)
# --------------------------------------------------------------------------

def rasterize_mask(subpaths, viewbox, width, height, ss=4):
    import numpy as np
    vx0, vy0, vx1, vy1 = viewbox
    vw, vh = vx1 - vx0, vy1 - vy0
    polys = [flatten_subpath(sp) for sp in subpaths]

    W, H = width * ss, height * ss
    xs = np.arange(W) + 0.5  # pixel centers in pixel units

    mask = np.zeros((H, W), dtype=np.float32)
    for row in range(H):
        yy = vy0 + ((row + 0.5) / H) * vh
        wind = np.zeros(W, dtype=np.float32)
        for poly in polys:
            n = len(poly)
            for i in range(n):
                x1, y1 = poly[i]
                x2, y2 = poly[(i + 1) % n]
                if (y1 <= yy < y2) or (y2 <= yy < y1):
                    t = (yy - y1) / (y2 - y1)
                    xc = x1 + t * (x2 - x1)
                    px = (xc - vx0) / vw * W
                    d = 1.0 if y1 < y2 else -1.0
                    wind[px >= xs] += d
        mask[row] = np.abs(wind) > 0.5
    mask = mask.reshape(height, ss, width, ss).mean(axis=(1, 3))
    return mask


# --------------------------------------------------------------------------
# Composition
# --------------------------------------------------------------------------

def draw_squircle(size, radius_ratio, fill, ss=4):
    """Anti-aliased rounded square occupying the full canvas (macOS style)."""
    big = size * ss
    img = Image.new("RGBA", (big, big), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    r = int(big * radius_ratio)
    d.rounded_rectangle([0, 0, big - 1, big - 1], radius=r, fill=fill)
    return img.resize((size, size), Image.LANCZOS)


def whale_layer(subpaths, viewbox, canvas, target_w, center_offset=(0, 0),
                color=DEEPSEEK_BLUE, ss=4):
    """Return a (canvas x canvas) RGBA image with the whale drawn at target_w."""
    aspect = (viewbox[2] - viewbox[0]) / (viewbox[3] - viewbox[1])
    w = target_w
    h = int(round(w / aspect))
    ox, oy = center_offset
    x0 = (canvas - w) // 2 + ox
    y0 = (canvas - h) // 2 + oy
    m = rasterize_mask(subpaths, viewbox, w, h, ss=ss)
    a = (m * 255).astype("uint8")
    img = Image.new("RGBA", (canvas, canvas), (0, 0, 0, 0))
    whale = Image.fromarray(a).resize((w, h), Image.LANCZOS)
    img.paste(Image.new("RGBA", (w, h), color), (x0, y0), whale)
    return img


def build_icon(subpaths, viewbox):
    size = 1024
    squircle = draw_squircle(size, 0.223, (255, 255, 255, 255), ss=4)
    whale = whale_layer(subpaths, viewbox, size, 540, center_offset=(0, 6))
    icon = Image.alpha_composite(squircle, whale)
    icon.save(ICON_PNG)
    print(f"wrote {ICON_PNG.name} {icon.size}")


def build_tray(subpaths, viewbox):
    for path, px in ((TRAY, 22), (TRAY2X, 44)):
        m = rasterize_mask(subpaths, viewbox, px, px, ss=8)
        a = (m * 255).astype("uint8")
        img = Image.new("RGBA", (px, px), (0, 0, 0, 0))
        whale = Image.fromarray(a)
        img.paste((0, 0, 0, 255), (0, 0), whale)
        img.save(path)
        print(f"wrote {path.name} {img.size}")


def main():
    ASSETS.mkdir(parents=True, exist_ok=True)
    subpaths, viewbox = load_whale_subpaths()
    build_icon(subpaths, viewbox)
    build_tray(subpaths, viewbox)


if __name__ == "__main__":
    main()
