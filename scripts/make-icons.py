"""Generates Meetmax's icon set: a graphite squircle with a five-bar waveform, one bar in system blue.

Run from the repo root: python3 scripts/make-icons.py  (writes app/build/*.png, *.ico, *.bmp)
"""
from pathlib import Path
from PIL import Image, ImageDraw

OUT = Path(__file__).resolve().parent.parent / "app" / "build"
S = 1024
BLUE = (10, 132, 255)


def squircle_mask(size: int, inset: int, radius: int, supersample: int = 4) -> Image.Image:
    big = size * supersample
    m = Image.new("L", (big, big), 0)
    d = ImageDraw.Draw(m)
    d.rounded_rectangle(
        [inset * supersample, inset * supersample, (size - inset) * supersample, (size - inset) * supersample],
        radius=radius * supersample,
        fill=255,
    )
    return m.resize((size, size), Image.LANCZOS)


def vertical_gradient(height: int, top: tuple, bottom: tuple, width: int | None = None) -> Image.Image:
    width = width or height
    g = Image.new("RGB", (1, height))
    for y in range(height):
        t = y / (height - 1)
        g.putpixel((0, y), tuple(round(a + (b - a) * t) for a, b in zip(top, bottom)))
    return g.resize((width, height), Image.NEAREST)


def mark(size: int = S, inset: int = 100, radius: int = 186, columns: int = 5) -> Image.Image:
    """The icon at any size. Everything scales from the 1024 grid so 16px stays legible."""
    scale = size / S
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    body = vertical_gradient(size, (44, 44, 50), (18, 18, 21))
    mask = squircle_mask(size, round(inset * scale), round(radius * scale))
    img.paste(body, (0, 0), mask)

    # A hairline of light along the top edge and a soft shadow at the bottom: the material macOS icons have.
    edge = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    ed = ImageDraw.Draw(edge)
    ed.rounded_rectangle(
        [inset * scale, inset * scale, size - inset * scale, size - inset * scale],
        radius=radius * scale,
        outline=(255, 255, 255, 38),
        width=max(1, round(2 * scale)),
    )
    img = Image.alpha_composite(img, Image.composite(edge, Image.new("RGBA", (size, size), (0, 0, 0, 0)), mask))

    d = ImageDraw.Draw(img)
    bar_w = 56 * scale
    gap = 44 * scale
    heights = [0.32, 0.64, 1.0, 0.70, 0.36]
    total = columns * bar_w + (columns - 1) * gap
    x = size / 2 - total / 2
    for i, h in enumerate(heights):
        bh = 470 * scale * h
        y0 = size / 2 - bh / 2
        colour = BLUE if i == 2 else (255, 255, 255, 236)
        d.rounded_rectangle([x, y0, x + bar_w, y0 + bh], radius=bar_w / 2, fill=colour)
        x += bar_w + gap
    return img


def tray(size: int) -> Image.Image:
    """Monochrome on transparent: the tray sits on light and dark taskbars."""
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    heights = [0.5, 0.78, 1.0, 0.82, 0.55]
    bar_w = size * 0.1
    gap = size * 0.08
    total = 5 * bar_w + 4 * gap
    x = size / 2 - total / 2
    for h in heights:
        bh = size * 0.72 * h
        y0 = size / 2 - bh / 2
        d.rounded_rectangle([x, y0, x + bar_w, y0 + bh], radius=bar_w / 2, fill=(255, 255, 255, 255))
        x += bar_w + gap
    return img


def header() -> Image.Image:
    """NSIS welcome/finish header, 150x57, drawn on white so it blends into the wizard's page."""
    img = Image.new("RGB", (150, 57), (255, 255, 255))
    icon = mark(80, inset=14)
    img.paste(icon, (12, -12), icon)
    return img


def sidebar() -> Image.Image:
    """NSIS/Welcome page sidebar, 164x314: the mark on the same graphite gradient as the app."""
    img = vertical_gradient(314, (36, 36, 42), (14, 14, 16), width=164).convert("RGB")
    layer = Image.new("RGBA", (164, 314), (0, 0, 0, 0))
    icon = mark(132, inset=18)
    layer.paste(icon, (16, 92), icon)
    return Image.alpha_composite(img.convert("RGBA"), layer).convert("RGB")


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    master = mark()
    master.save(OUT / "icon-1024.png")
    master.resize((512, 512), Image.LANCZOS).save(OUT / "icon@2x.png")
    master.resize((256, 256), Image.LANCZOS).save(OUT / "icon.png")
    master.save(OUT / "icon.ico", sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
    tray(32).save(OUT / "tray.png")
    tray(16).save(OUT / "tray-16.png")
    header().save(OUT / "installerHeader.bmp")
    side = sidebar()
    side.save(OUT / "installerSidebar.bmp")
    side.save(OUT / "uninstallerSidebar.bmp")
    print("wrote", *sorted(p.name for p in OUT.iterdir() if p.suffix in {".png", ".ico", ".bmp"}))


if __name__ == "__main__":
    main()
