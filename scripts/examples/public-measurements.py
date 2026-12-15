"""Reproduce the public examples. See docs/quality/public-measurements.md for sources.

Pass a directory containing penguins.csv, casts.zip, bitewings.zip, film.zip, thigh-inputs.nii.gz
and a separate output directory. Requires NumPy, Pillow and NiBabel.
"""
import hashlib
import sys
from io import BytesIO
from pathlib import Path
from zipfile import ZipFile

import nibabel as nib
import numpy as np
from PIL import Image

source, output = map(Path, sys.argv[1:])
output.mkdir(parents=True, exist_ok=True)


def checked(data, digest):
    if hashlib.sha256(data).hexdigest() != digest:
        raise ValueError("Source checksum mismatch")
    return data


(output / "penguins.csv").write_bytes(checked(
    (source / "penguins.csv").read_bytes(),
    "f204db2c753b0937caac3cb35258562c14f073e4bbc76be24b4c51ce22767a93",
))

# Same proper rotation for every cast, preserving articulation, scale and pose
# differences. Move the scanner's vertical Y axis to viewer Z. Remove STL headers.
casts = {
    (1992, "Lower"): "6899a3fce7bd677c497f8872371860ccf09cf2d9cfe5091707ca8599e0bfbe4e",
    (1992, "Upper"): "eaab95af5ee3cd70c9a88ef964b5db242f82778d820724a18f52e15ad35c4adf",
    (1994, "Lower"): "fc1ce18da23aafdbd66e917ba820dbdf36ada32c40dea8d74ee696c717f6afd7",
}
with ZipFile(source / "casts.zip") as archive:
    for (year, arch), sha in casts.items():
        name = f"Serial 3D Dental Models/Patient01-{year}/{arch} jaw.stl"
        data = checked(archive.read(name), sha)
        faces = np.frombuffer(data, offset=84, dtype=[("xyz", "<f4", (4, 3)), ("attr", "<u2")]).copy()
        if len(faces) != int.from_bytes(data[80:84], "little") or not np.isfinite(faces["xyz"]).all():
            raise ValueError(name)
        xyz = faces["xyz"]
        xyz[..., 1], xyz[..., 2] = -xyz[..., 2], xyz[..., 1].copy()
        faces["attr"] = 0
        (output / f"{arch.lower()}-{year}.stl").write_bytes(bytes(80) + data[80:84] + faces.tobytes())

# Two intersecting slabs on the original acquisition grid, with no interpolation.
thigh = source / "thigh-inputs.nii.gz"
checked(thigh.read_bytes(), "f07af39475fae6fc52aae37a9cdf5cb78943f22ce4c4ac13daa3f992077f31ea")
image = nib.load(thigh)
for start, end in [(0, 20), (14, 34)]:
    slab = image.slicer[:, :, start:end]
    nib.save(slab, output / f"thigh-anatomy-{start:02d}.nii.gz")

with ZipFile(source / "bitewings.zip") as archive:
    package = checked(
        archive.read("Dental caries in bitewing radiographs/dental_rtg_test.zip"),
        "3bbe54645aab48252edd53f32729df6e8e6509c20781fd30cabdfb3e6ec9ca78",
    )

    with ZipFile(BytesIO(package)) as images:
        (output / "bitewing-27.png").write_bytes(images.read("dental_rtg_test/images/27.png"))

# Only the radiograph pixels. Discard camera metadata, preserve the aspect ratio
# and place crowns at the bottom. No pixel spacing is assigned.
with ZipFile(source / "film.zip") as archive:
    raw = checked(
        archive.read("1. Rx Canon/1.101.JPG"),
        "076bbda0e20026c7101cbebdbc8badc02f146f713e82727ff40e2f4ce151f8ec",
    )
    film = Image.open(BytesIO(raw)).convert("L").transpose(Image.Transpose.ROTATE_90)
    film.thumbnail((1400, 1400), Image.Resampling.LANCZOS)
    film.info.clear()
    film.save(output / "periapical-101.png")
