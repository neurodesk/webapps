"""Compare downloaded research-example maps against independent numerical references.

Run with the verified example cache and a directory of browser exports.
See docs/quality/analysis-examples.md for the inputs and limitations.
"""

import argparse
import gzip
import hashlib
import json
from io import StringIO
from pathlib import Path

import nibabel as nib
import numpy as np
from scipy import ndimage, signal

APPS = Path(__file__).resolve().parents[2] / "apps"


def inputs(cache, app):
    example = json.loads((APPS / app / "examples.json").read_text())[0]
    images = {}
    for item in example["files"]:
        path = cache / hashlib.sha256(item["url"].encode()).hexdigest()
        data = path.read_bytes()
        if hashlib.sha256(data).hexdigest() != item["sha256"]:
            raise ValueError(f"Checksum mismatch for {item['name']}")
        if item["name"].endswith(".nii.gz"):
            images[item["role"]] = nib.Nifti1Image.from_bytes(gzip.decompress(data))
        elif item["role"] == "affine":
            images["affine"] = np.loadtxt(StringIO(data.decode()))
    return images


def compare(directory, app, grid, **maps):
    for role, expected in maps.items():
        path = directory / f"{app}_{role}.nii"
        actual = nib.load(path)
        if actual.header.get_xyzt_units()[0] != "mm":
            raise ValueError(f"{path.name}: expected millimetres")
        np.testing.assert_allclose(actual.affine, grid.affine, atol=1e-5, rtol=0, err_msg=path.name)
        values = actual.get_fdata()
        if expected.dtype.kind in "biu":
            np.testing.assert_array_equal(values, expected, err_msg=path.name)
        else:
            # The worker exports Float32 maps. The reference uses double precision.
            np.testing.assert_allclose(values, expected, atol=1e-4, rtol=5e-6, equal_nan=False, err_msg=path.name)
        print(f"PASS {path.name} ({values.size} voxels)")


def verify(cache, directory):
    app = "mask-compare"
    files = inputs(cache, app)
    first = files["reference"].get_fdata()
    second = files["candidate"].get_fdata()
    changes = np.select([first == second, second == 0, first == 0], [0, 1, 2], default=3)
    compare(directory, app, files["reference"], differences=changes)

    app = "transform-studio"
    files = inputs(cache, app)
    moving, fixed = files["moving"], files["fixed"]
    # This study's small translation keeps all samples within the half-voxel boundary.
    pull = np.linalg.solve(files["affine"] @ moving.affine, fixed.affine)
    result = ndimage.affine_transform(moving.get_fdata(), pull, output_shape=fixed.shape, order=1, mode="nearest")
    compare(directory, app, fixed, resampled=result)

    app = "pet-suvr"
    files = inputs(cache, app)
    uptake = files["image"].get_fdata()
    reference = files["labels"].get_fdata() == 6
    compare(directory, app, files["image"], suvr=uptake / uptake[reference].mean())

    app = "connectome-studio"
    files = inputs(cache, app)
    bold = files["bold"].get_fdata()
    region = files["labels"].get_fdata() == 1
    seed = signal.detrend(bold[region].mean(axis=0))
    residuals = signal.detrend(bold, axis=-1)
    scale = np.linalg.norm(residuals, axis=-1) * np.linalg.norm(seed)
    correlation = np.divide(residuals @ seed, scale, out=np.zeros_like(scale), where=scale > 0)
    compare(directory, app, files["bold"], seed=correlation)

    app = "asl-perfusion"
    files = inputs(cache, app)
    difference = files["control"].get_fdata() - files["label"].get_fdata()
    m0 = files["m0"].get_fdata()
    valid = m0 > 500
    # Integrate the decay over the labelled bolus, with all times in seconds.
    integral = 1.65 * (np.exp(-1.5 / 1.65) - np.exp(-3.1 / 1.65))
    flow = np.zeros_like(m0)
    flow[valid] = 6000 * 0.9 * difference[valid] / (2 * 0.72 * m0[valid] * integral)
    compare(directory, app, files["control"], cbf=flow, valid=valid)

    app = "t2-mapping"
    t2_example = json.loads((APPS / app / "examples.json").read_text())[0]
    t2_params = t2_example.get("automation", {}).get("parameters", {})
    echoes = inputs(cache, app)["echoes"]
    signal_data = echoes.get_fdata()
    times = np.array([float(v) for v in str(t2_params["times"]).split(",")])
    floor = float(t2_params.get("floor", 0))
    min_r2 = float(t2_params.get("minR2", 0.90))
    above_floor = signal_data.min(axis=-1) > floor
    logs = np.log(signal_data[above_floor].T)
    slope, intercept = np.polyfit(times, logs, 1)
    residuals = logs - intercept - times[:, None] * slope
    r2 = 1 - np.sum(residuals**2, axis=0) / np.sum((logs - logs.mean(axis=0)) ** 2, axis=0)
    passed = (slope < 0) & (r2 >= min_r2)
    valid = np.zeros_like(above_floor)
    valid[above_floor] = passed

    def masked(values):
        result = np.zeros(valid.shape)
        result[valid] = values
        return result

    compare(directory, app, echoes, valid=valid, t2=masked(-1 / slope[passed]),
            s0=masked(np.exp(intercept[passed])), fit=masked(r2[passed]))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("cache", type=Path)
    parser.add_argument("exports", type=Path)
    args = parser.parse_args()
    verify(args.cache, args.exports)
