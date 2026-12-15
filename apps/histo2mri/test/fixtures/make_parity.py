"""Write parity.json: what histo2mri.io does to small synthetic inputs.

The browser ports the section-mounting geometry of histo2mri.io (MRI reorientation to the viewer
frame, the histology's rotate-then-flip). This script runs the Python package on tiny synthetic
volumes and slides and records its outputs, so test/geometry.test.js can compare the port with
the reference without Python. Rerun it after a change to histo2mri.io:

    python make_parity.py parity.json

It needs histo2mri (https://github.com/spittayapong/histo2mri) and SimpleITK importable.
"""
import argparse
import base64
import json
import math
import os
import tempfile

import numpy as np
import SimpleITK as sitk

import histo2mri
from histo2mri import io

# Each MRI is a 7 x 6 x 5 volume whose voxel values are their linear index + 1, so every voxel is
# its own marker. Directions are sitk (LPS) direction columns, one per index axis.
MRI_SIZE = (7, 6, 5)
MRI_SPACING = (1.0, 1.25, 1.5)
MRI_CASES = {
    # NIfTI RAS+: +i Right, +j Anterior, +k Superior.
    "RAS": ((-1, 0, 0), (0, -1, 0), (0, 0, 1)),
    # +i Left, +j Anterior, +k Inferior (occurs in the lab's data).
    "LAI": ((1, 0, 0), (0, -1, 0), (0, 0, -1)),
    # Permuted axes: +i Posterior, +j Inferior, +k Right.
    "PIR": ((0, 1, 0), (0, 0, -1), (-1, 0, 0)),
}
OBLIQUE_DEGREES = 12.0

HISTO_SIZE = (9, 6)            # width, height: not square, so a swapped axis shows
ROTATIONS = (0.0, 30.0, 90.0, -45.0)
FLIPS = ("", "x", "y", "xy")
ORIENTATIONS = ("axial", "coronal", "sagittal")


def mri_image(columns):
    data = np.arange(1, np.prod(MRI_SIZE) + 1, dtype=np.float32).reshape(MRI_SIZE[::-1])
    image = sitk.GetImageFromArray(data)
    image.SetSpacing(MRI_SPACING)
    image.SetOrigin((10.0, -20.0, 30.0))
    image.SetDirection(tuple(float(v) for v in np.array(columns, dtype=float).T.ravel()))
    return image


def oblique(columns, degrees):
    theta = math.radians(degrees)
    rz = np.array([[math.cos(theta), -math.sin(theta), 0], [math.sin(theta), math.cos(theta), 0], [0, 0, 1]])
    return [tuple(rz @ np.array(c, dtype=float)) for c in columns]


def write_slide(path, array):
    sitk.WriteImage(sitk.GetImageFromArray(array), path)


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("output", help="parity.json to write")
    out_path = parser.parse_args().output

    cases = dict(MRI_CASES)
    cases["RAS-oblique12"] = oblique(MRI_CASES["RAS"], OBLIQUE_DEGREES)

    result = {"histo2mri": histo2mri.__version__, "simpleitk": sitk.Version.VersionString(),
              "viewAxes": {k: list(v) for k, v in io.VIEW_AXES.items()}, "mri": [], "histology": []}
    with tempfile.TemporaryDirectory() as tmp:
        width, height = HISTO_SIZE
        histo = (np.arange(width * height, dtype=np.uint8).reshape(height, width) + 1)
        histo_path = os.path.join(tmp, "histo.tif")
        mask_path = os.path.join(tmp, "mask.tif")
        write_slide(histo_path, histo)
        write_slide(mask_path, (histo > 0).astype(np.uint8) * 255)

        for name, columns in cases.items():
            mri_path = os.path.join(tmp, f"mri_{name}.nii")
            sitk.WriteImage(mri_image(columns), mri_path)
            with open(mri_path, "rb") as f:
                nifti = base64.b64encode(f.read()).decode("ascii")
            entry = {"name": name, "nifti": nifti, "orientations": {}}
            for orientation in ORIENTATIONS:
                vols = io.load_files(histo_path, mask_path, mri_path, mri_path,
                                     orientation=orientation, pixel_size_mm=0.004)
                volume = sitk.GetArrayFromImage(io.load_mri(mri_path, orientation))   # (z, y, x)
                z = volume.shape[0] // 2
                entry["orientations"][orientation] = {
                    "viewAxes": list(vols["mri_view_axes"]),
                    "viewFlip": [bool(v) for v in vols["mri_view_flip"]],
                    "permute": list(vols["mri_permute"]),
                    "size": list(vols["Im"].GetSize()),
                    "spacing": list(vols["Im"].GetSpacing()),
                    "slice": z,
                    "values": volume[z].astype(int).ravel().tolist(),
                }
            result["mri"].append(entry)

        cases_histo = [((0.004, 0.004), r, f) for r in ROTATIONS for f in FLIPS]
        cases_histo += [((0.004, 0.005), r, f) for r in (30.0, 90.0) for f in ("", "x")]
        mri_path = os.path.join(tmp, "mri_RAS.nii")
        for spacing, rotation, flip in cases_histo:
            vols = io.load_files(histo_path, mask_path, mri_path, mri_path, orientation="coronal",
                                 pixel_size_mm=spacing, rotation=rotation, flip=flip)
            result["histology"].append({
                "width": width, "height": height, "spacingMm": list(spacing),
                "rotation": rotation, "flip": flip,
                "size": list(vols["Ih_hr"].GetSize()[:2]),
                "hrToTif": np.asarray(vols["A_hr_to_tif"]).tolist(),
            })

    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(result, f, indent=1)
        f.write("\n")


if __name__ == "__main__":
    main()
