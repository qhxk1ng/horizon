"""Build the compact runtime textures from the bundled CC0 source scans.

Requires Pillow with WebP support. Run from any directory with Python 3.
"""

import json
from pathlib import Path

from PIL import Image

SURFACES = Path(__file__).resolve().parents[1] / "public/environment/surfaces"
RUNTIME = SURFACES / "runtime"
maps = [
    surface_map
    for asset in json.loads((SURFACES / "manifest.json").read_text())["assets"]
    for surface_map in asset["maps"]
]

RUNTIME.mkdir(exist_ok=True)
source_bytes = runtime_bytes = 0
for surface_map in maps:
    source = SURFACES / surface_map["file"]
    target = RUNTIME / (source.stem.removesuffix("_2k") + "_1k.webp")
    role = surface_map["map"]
    with Image.open(source) as scan:
        mode = "L" if role in {"Rough", "Displacement"} else "RGB"
        pixels = scan.convert(mode).resize((1024, 1024), Image.Resampling.LANCZOS)
        if role == "nor_gl":
            # Avoid block artifacts and preserve independent linear normal channels.
            pixels.save(target, "WEBP", lossless=True, method=6)
        else:
            pixels.save(target, "WEBP", quality=84 if role == "Diffuse" else 87, method=6)
    source_bytes += source.stat().st_size
    runtime_bytes += target.stat().st_size

print(f"{len(maps)} maps: {source_bytes:,} source bytes -> {runtime_bytes:,} runtime bytes")
