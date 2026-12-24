"""Draws build/icon.ico and icon.png from the same geometry as Mark in Eyes.tsx."""
import math, os
from PIL import Image, ImageDraw

HERE = os.path.dirname(os.path.abspath(__file__))

def draw(size: int) -> Image.Image:
    s = size * 4
    im = Image.new('RGBA', (s, s), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    d.rounded_rectangle((0, 0, s - 1, s - 1), radius=int(s * 0.22), fill='#161b22')
    k = s / 50  # 44 units of mark plus a margin
    ox, oy = 3 * k, s / 2 - 12 * k
    dot = lambda cx, cy, r, c: d.ellipse((ox + (cx - r) * k, oy + (cy - r) * k, ox + (cx + r) * k, oy + (cy + r) * k), fill=c)
    dot(11, 12, 10.4, '#e6edf3')
    dot(13.4, 11, 4.2, '#0d1117')
    dot(33, 12, 10.4, '#f21a03')
    # Below 32px the spiral is mush, so the wild eye gets fewer, fatter turns.
    turns, width = (2.25, 2.1) if size >= 32 else (1.3, 3.0)
    for i in range(1200):
        t = i / 1199
        a, r = t * turns * 2 * math.pi, t * 7.6
        dot(33 + r * math.cos(a), 12 + r * math.sin(a), width / 2, '#0d1117')
    return im.resize((size, size), Image.LANCZOS)

sizes = [16, 20, 24, 32, 40, 48, 64, 128, 256]
imgs = [draw(n) for n in sizes]
imgs[-1].save(os.path.join(HERE, 'icon.ico'), sizes=[(n, n) for n in sizes], append_images=imgs[:-1])
draw(512).save(os.path.join(HERE, 'icon.png'))
