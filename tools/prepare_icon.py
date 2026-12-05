#!/usr/bin/env python3
"""Rebuild browser extension icons from the approved source artwork.

The source has a near-white margin. This script removes that white matte,
keys the margin to alpha, crops to the navy card, centres by the measured ink
box, then renders each size from a 4x intermediate with LANCZOS. Sizes up to
48px get a light sharpening pass. No text is drawn into the icons.
"""

import os
from collections import deque
from hashlib import sha256
from pathlib import Path

from PIL import Image, ImageFilter

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "assets" / "icon-source.png"
APPROVED_SHA256 = "18f4e8ee99a02567c134ada94d355e9dfd3421e924949c449cef15bc7a61dd98"
SIZES = (16, 32, 48, 128)
WHITE = (254, 254, 254)
NAVY = (11, 29, 51)
INK_ALPHA = 64


def key_background(image):
    """Make the white margin transparent and keep a smooth card edge."""
    width, height = image.size
    pixels = image.load()
    seen = bytearray(width * height)
    queue = deque()

    def is_light(x, y):
        red, green, blue = pixels[x, y]
        return min(red, green, blue) >= 60 and max(red, green, blue) - min(red, green, blue) <= 120

    def add(x, y):
        index = y * width + x
        if not seen[index] and is_light(x, y):
            seen[index] = 1
            queue.append((x, y))

    for x in range(width):
        add(x, 0)
        add(x, height - 1)
    for y in range(height):
        add(0, y)
        add(width - 1, y)

    while queue:
        x, y = queue.popleft()
        for next_x, next_y in ((x + 1, y), (x - 1, y), (x, y + 1), (x, y - 1)):
            if 0 <= next_x < width and 0 <= next_y < height:
                add(next_x, next_y)

    rgba = Image.new("RGBA", image.size)
    output = rgba.load()
    for y in range(height):
        for x in range(width):
            colour = pixels[x, y]
            if not seen[y * width + x]:
                output[x, y] = (*colour, 255)
                continue

            ratios = [
                (WHITE[channel] - colour[channel]) / (WHITE[channel] - NAVY[channel])
                for channel in range(3)
            ]
            alpha = round(sum(ratios) * 255 / 3)
            alpha = min(255, max(0, alpha))
            if alpha < 8:
                output[x, y] = (*NAVY, 0)
            elif alpha == 255:
                output[x, y] = (*colour, 255)
            else:
                fraction = alpha / 255
                unmatte = tuple(
                    min(255, max(0, round((colour[channel] - (1 - fraction) * WHITE[channel]) / fraction)))
                    for channel in range(3)
                )
                output[x, y] = (*unmatte, alpha)
    return rgba


def crop_to_card(image):
    """Crop to the measured card ink and centre it on a square canvas."""
    mask = image.getchannel("A").point(lambda alpha: 255 if alpha >= INK_ALPHA else 0)
    box = mask.getbbox()
    if box is None:
        raise SystemExit("No card found in assets/icon-source.png")
    left, top, right, bottom = box
    centre_x = (left + right) // 2
    centre_y = (top + bottom) // 2
    side = max(right - left, bottom - top)
    half = side // 2
    return image.crop((centre_x - half, centre_y - half, centre_x - half + side, centre_y - half + side)), box


def save_icon(icon, target):
    """Write a complete PNG, then replace the target atomically."""
    temporary = target.with_name(target.name + ".tmp")
    with open(temporary, "wb") as handle:
        icon.save(handle, format="PNG", optimize=True)
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(temporary, target)


def main():
    digest = sha256(SOURCE.read_bytes()).hexdigest()
    if digest != APPROVED_SHA256:
        raise SystemExit(f"Source hash {digest} does not match the approved artwork")

    source = Image.open(SOURCE).convert("RGB")
    card, box = crop_to_card(key_background(source))
    print(f"source {source.width}x{source.height} RGB sha256 {digest}")
    print(f"card ink box {box}, square crop {card.width}x{card.height}")

    for size in SIZES:
        intermediate = size * 4
        render = card.resize((intermediate, intermediate), Image.Resampling.LANCZOS)
        if size <= 48:
            render = render.filter(ImageFilter.UnsharpMask(radius=0.6, percent=110, threshold=2))
        icon = render.resize((size, size), Image.Resampling.LANCZOS)

        target = ROOT / "assets" / f"icon-{size}.png"
        save_icon(icon, target)

        measured = Image.open(target)
        alpha = measured.convert("RGBA").getchannel("A")
        low, high = alpha.getextrema()
        opaque = alpha.histogram()[255]
        print(
            f"{target.name}: {measured.width}x{measured.height} {measured.mode}, "
            f"alpha {low}..{high}, opaque {opaque / (size * size):.1%}"
        )
        if measured.size != (size, size):
            raise SystemExit(f"{target.name} has unexpected dimensions {measured.size}")


if __name__ == "__main__":
    main()
