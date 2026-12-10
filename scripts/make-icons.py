"""Generates Meetmax's icon set: a graphite squircle with a five-bar waveform, one bar in system blue.

Run from the repo root: python3 scripts/make-icons.py  (writes app/build/*.png, *.ico, *.bmp)
"""
from pathlib import Path
from PIL import Image, ImageDraw

OUT = Path(__file__).resolve().parent.parent / "app" / "build"
S = 1024
# Brand mark, taken from the showcase site's favicon (meetmax-showcase.vercel.app/favicon.svg):
# an acid-lime stroked M on a near-black field.
LIME = (214, 255, 63)
BG = (10, 10, 11)
# The favicon's path, normalised to the 0..1 box of its own mark:
# M6 24 V8 l10 10 L26 8 v24  ->  (0,1) (0,0) (.5,.625) (1,0) (1,1)
M_POINTS = [(0.0, 1.0), (0.0, 0.0), (0.5, 0.625), (1.0, 0.0), (1.0, 1.0)]
# stroke 2.5 in the favicon's 20-unit mark width
M_STROKE = 2.5 / 20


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


def draw_m(size: int, box: float, colour: tuple, ss: int = 4, weight: float = 1.0) -> Image.Image:
    """The brand M, drawn as one stroked polyline with round caps and joins.

    `box` is the mark's width as a fraction of `size`; the stroke scales with it and is
    multiplied by `weight`. Small raster sizes get a heavier weight because the favicon's
    proportion (2.5/20) drops below two device pixels at 16-24px and the joins go soft.
    """
    big = size * ss
    layer = Image.new("RGBA", (big, big), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    w = max(round(2 * ss * (1 if size <= 24 else 0.75)), round(big * box * M_STROKE * weight))
    span = big * box
    x0 = (big - span) / 2
    y0 = (big - span * 0.8) / 2  # the favicon mark is wider than tall (16 vs 20 units)
    pts = [(x0 + px * span, y0 + py * span * 0.8) for px, py in M_POINTS]
    d.line(pts, fill=colour, width=w, joint="curve")
    # Round caps: ImageDraw.line leaves square ends.
    r = w / 2
    for px, py in (pts[0], pts[-1]):
        d.ellipse([px - r, py - r, px + r, py + r], fill=colour)
    return layer.resize((size, size), Image.LANCZOS)


def mark(size: int = S, inset: int = 100, radius: int = 186, columns: int = 5) -> Image.Image:
    """The app icon at any size: the brand M on a near-black squircle."""
    scale = size / S
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    body = Image.new("RGB", (size, size), BG)
    mask = squircle_mask(size, round(inset * scale), round(radius * scale))
    img.paste(body, (0, 0), mask)

    # A hairline of light along the edge, so the black plate still reads as a tile on a black taskbar.
    edge = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    ed = ImageDraw.Draw(edge)
    ed.rounded_rectangle(
        [inset * scale, inset * scale, size - inset * scale, size - inset * scale],
        radius=radius * scale,
        outline=(255, 255, 255, 30),
        width=max(1, round(2 * scale)),
    )
    img = Image.alpha_composite(img, Image.composite(edge, Image.new("RGBA", (size, size), (0, 0, 0, 0)), mask))

    glyph = draw_m(size, 0.52, LIME + (255,))
    return Image.alpha_composite(img, glyph).convert("RGBA")


def tray(size: int) -> Image.Image:
    """Monochrome mark on transparent: the tray sits on light and dark taskbars."""
    return draw_m(size, 0.84, (255, 255, 255, 255), ss=8)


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
