"""Draw the app icons (the three-drop logo on the paper background) into public/icons/.

Run from the repo root after changing the logo: python scripts/make_icons.py
"""

from pathlib import Path

from PIL import Image, ImageChops, ImageDraw

BG = "#f6f2ea"
DROPS = ["#e5484d", "#f2c230", "#2f6fde"]  # Red, Yellow, Blue, as in styles.css
# Logo geometry from .logo in styles.css: 18px blobs inside a 30×28 box, centered at (17, 16).
CENTERS = [(11, 11), (23, 11), (17, 21)]
RADIUS = 9
SPAN = 30  # width of the composition in logo units
SS = 4  # supersampling for smooth edges

OUT = Path(__file__).resolve().parent.parent / "public" / "icons"


def icon(size: int, fill: float) -> Image.Image:
    """`fill` is the share of the icon's width the logo spans."""
    big = size * SS
    unit = big * fill / SPAN
    img = Image.new("RGB", (big, big), BG)
    for color, (cx, cy) in zip(DROPS, CENTERS):
        # Each blob at 90% opacity, multiplied in, like mix-blend-mode: multiply in the CSS logo.
        layer = Image.new("RGB", (big, big), "white")
        tint = Image.blend(Image.new("RGB", (1, 1), "white"), Image.new("RGB", (1, 1), color), 0.9).getpixel((0, 0))
        x = big / 2 + (cx - 17) * unit
        y = big / 2 + (cy - 16) * unit
        r = RADIUS * unit
        ImageDraw.Draw(layer).ellipse((x - r, y - r, x + r, y + r), fill=tint)
        img = ImageChops.multiply(img, layer)
    return img.resize((size, size), Image.LANCZOS)


OUT.mkdir(parents=True, exist_ok=True)
icon(192, 0.62).save(OUT / "icon-192.png", optimize=True)
icon(512, 0.62).save(OUT / "icon-512.png", optimize=True)
# Maskable icons get cropped to a circle or squircle: keep the logo inside the central 80%.
icon(512, 0.5).save(OUT / "maskable-512.png", optimize=True)
icon(180, 0.6).save(OUT / "apple-touch-icon.png", optimize=True)
print("wrote", ", ".join(p.name for p in sorted(OUT.glob("*.png"))))
