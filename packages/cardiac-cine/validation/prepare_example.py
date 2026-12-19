#!/usr/bin/env python3
"""
Deterministic, reproducible preparation of real short-axis cardiac cine MRI
examples for the `cardiac-cine` webapp (hosted on Hugging Face
`neurodeskorg/webapps` under `cardiac-cine/`).

Examples produced:
1. `mouse_9t_cine.nii.gz` + `mouse_9t_mask.nii.gz`
   - Source: mrphys/Open-Source_Pre-Clinical_Segmentation@97252ef6bbb06cf255c438dae1375959ec4972a4
     (`Data/Mouse1.h5`, SHA-256 6eca604800d592e00392d3bf70e04a500da7d2e346633771114c4246aa936028)
   - Paper: Shah et al., JCMR 2026, doi:10.1016/j.jocmr.2026.102706 (PMC13237537)
   - License: GPL-3.0-only (bundled LICENSE-GPL-3.0.txt + PROVENANCE.md)
   - Geometry from Shah et al. 2026 Methods: 0.1 x 0.1 x 1.0 mm, TR = 5.0 ms
     (prospective ECG triggering; no measured HR in HDF5 -> HR left blank).
   - Lossless crop [35:163, 35:163] (128x128x10x20, >=28 px margin around all labels).

2. `human_sunnybrook_cine.nii.gz` + `human_sunnybrook_mask.nii.gz`
   - Source: Sunnybrook Cardiac Data (Cardiac Atlas Project, CC0-1.0),
     subject SCD0004401 (SC-N-11, Normal), pinned DICOM series `CINESAX_9`
     from `SCD_IMAGES_05.zip` + expert manual contours from `scd_manualcontours.zip`.
   - Paper: Radau et al., MIDAS Journal 2009, http://hdl.handle.net/10380/3070
   - License: CC0-1.0 (Public Domain)
   - Winding-invariant exact point-in-polygon rasterization (even-odd ray cast
     + closed-boundary tolerance 1e-9 on integer pixel centers; verified 0-pixel
     difference under vertex reversal). Papillary contours (p1/p2) kept in LV
     blood pool to match ES cavity-only annotation.
   - Endpoint-fitted slice spacing (8.0000 mm along slice normal), fresh
     allowlist NIfTI-1 header (sform_code=1, qform_code=1, xyzt_units=10 mm+s,
     pixdim[4]=0.04475 s from NominalInterval=895 ms / 20 phases, all PHI scrubbed).
   - Lossless crop [79:207, 60:188] (128x128x9x20, >=34 px margin around all contours).
"""
import argparse
import gzip
import hashlib
import io
import json
import os
import re
import sys
import urllib.request
import zipfile

MOUSE1_SHA256 = "6eca604800d592e00392d3bf70e04a500da7d2e346633771114c4246aa936028"
SCD_IMG05_SHA256 = "e65a818fe89c665c344317222a052360e210936c81f89ceb9d36e8e3c6e2d6e9"
SCD_CONTOURS_SHA256 = "93d8e06dfa53fc384e78810aeac86c336b5bdecbff1c9c175ec9254851cc2162"
GPL3_URL = "https://raw.githubusercontent.com/mrphys/Open-Source_Pre-Clinical_Segmentation/97252ef6bbb06cf255c438dae1375959ec4972a4/LICENSE"


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def point_in_polygon_winding_invariant(px, py, poly, eps=1e-9):
    """
    Winding-invariant closed-boundary point-in-polygon test for grid (px, py)
    against polygon vertices `poly` shape (M, 2) in (x, y) order.
    A point is inside if it lies within `eps` of any polygon edge OR has odd
    even-odd ray-crossing parity to +infinity along +x.
    Invariant to clockwise vs counterclockwise vertex ordering.
    """
    import numpy as np

    px = np.asarray(px, dtype=np.float64)
    py = np.asarray(py, dtype=np.float64)
    poly = np.asarray(poly, dtype=np.float64)
    if len(poly) < 3:
        return np.zeros(px.shape, dtype=bool)
    # Remove consecutive duplicate closing vertex if present
    if np.allclose(poly[0], poly[-1], atol=1e-12):
        poly = poly[:-1]
    n = len(poly)
    inside = np.zeros(px.shape, dtype=bool)
    on_edge = np.zeros(px.shape, dtype=bool)
    for i in range(n):
        x1, y1 = poly[i]
        x2, y2 = poly[(i + 1) % n]
        dx = x2 - x1
        dy = y2 - y1
        seg_len2 = dx * dx + dy * dy
        if seg_len2 <= 1e-24:
            dist2 = (px - x1) ** 2 + (py - y1) ** 2
            on_edge |= dist2 <= eps * eps
            continue
        t = np.clip(((px - x1) * dx + (py - y1) * dy) / seg_len2, 0.0, 1.0)
        cx = x1 + t * dx
        cy = y1 + t * dy
        on_edge |= ((px - cx) ** 2 + (py - cy) ** 2) <= eps * eps
        # Half-open y-interval [min, max) makes horizontal vertices winding-invariant
        cond_y = (y1 > py) != (y2 > py)
        if np.any(cond_y):
            x_int = x1 + (py[cond_y] - y1) * dx / dy
            cross = np.zeros(px.shape, dtype=bool)
            cross[cond_y] = px[cond_y] < x_int
            inside ^= cross
    return inside | on_edge


def save_clean_nifti_gz(data, affine, dt_seconds, out_path):
    """Write deterministic, PHI-scrubbed NIfTI-1 .nii.gz with fresh allowlist header."""
    import nibabel as nib
    import numpy as np

    hdr = nib.Nifti1Header()
    hdr.set_data_dtype(data.dtype)
    hdr.set_data_shape(data.shape)
    hdr.set_xyzt_units(xyz="mm", t="sec")
    hdr.set_sform(affine.astype(np.float64), code=1)
    hdr.set_qform(affine.astype(np.float64), code=1)
    zooms = list(hdr.get_zooms())
    if len(zooms) >= 4:
        zooms[3] = float(dt_seconds)
        hdr.set_zooms(tuple(zooms))
    # Explicitly scrub all free-text fields
    hdr["descrip"] = b""
    hdr["aux_file"] = b""
    hdr["db_name"] = b""
    hdr["intent_name"] = b""
    img = nib.Nifti1Image(data, affine.astype(np.float64), header=hdr)
    raw = img.to_bytes()
    with open(out_path, "wb") as f_raw:
        with gzip.GzipFile(filename="", mode="wb", fileobj=f_raw, mtime=0) as gz:
            gz.write(raw)
    return sha256_file(out_path), os.path.getsize(out_path)


def prepare_mouse(work_dir, out_dir):
    import h5py
    import numpy as np

    h5_path = os.path.join(work_dir, "Mouse1.h5")
    got = sha256_file(h5_path)
    assert got == MOUSE1_SHA256, f"Mouse1.h5 SHA-256 mismatch: {got}"
    with h5py.File(h5_path, "r") as f:
        img = f["Images"][:]
        msk = f["Masks"][:]
        frames = [int(x) for x in f["Frames_with_ROI"][:]]
    assert img.shape == (256, 256, 10, 20), f"Unexpected Mouse1 shape {img.shape}"
    assert int(img.max()) <= 32767, "Mouse1 uint16 exceeds int16 range"

    # Crop [35:163, 35:163] (128x128x10x20): lossless for all labels (>=28 full px margin)
    r0a, r0b = 35, 163
    r1a, r1b = 35, 163
    crop_img = img[r0a:r0b, r1a:r1b, :, :].astype(np.int16)
    crop_msk = msk[r0a:r0b, r1a:r1b, :, :].astype(np.uint8)
    assert int((msk > 0).sum()) == int((crop_msk > 0).sum()), "Crop lost labeled voxels"

    # Spacing from Shah et al. 2026 Methods: 0.1 x 0.1 x 1.0 mm, TR = 5.0 ms
    # Note: HDF5 contains no patient orientation; diagonal spacing-only affine
    affine = np.array([
        [0.1, 0.0, 0.0, r0a * 0.1],
        [0.0, 0.1, 0.0, r1a * 0.1],
        [0.0, 0.0, 1.0, 0.0],
        [0.0, 0.0, 0.0, 1.0],
    ], dtype=np.float64)

    cine_path = os.path.join(out_dir, "mouse_9t_cine.nii.gz")
    mask_path = os.path.join(out_dir, "mouse_9t_mask.nii.gz")
    cine_sha, cine_bytes = save_clean_nifti_gz(crop_img, affine, 0.005, cine_path)
    mask_sha, mask_bytes = save_clean_nifti_gz(crop_msk, affine, 0.005, mask_path)
    return {
        "id": "mouse-9t-cine",
        "sourceSha256": got,
        "framesWithRoi": frames,
        "shape": list(crop_img.shape),
        "crop": [r0a, r0b, r1a, r1b],
        "cine": {"file": "mouse_9t_cine.nii.gz", "sha256": cine_sha, "bytes": cine_bytes},
        "mask": {"file": "mouse_9t_mask.nii.gz", "sha256": mask_sha, "bytes": mask_bytes},
        "edLvVoxels": int((crop_msk[:, :, :, 0] == 2).sum()),
        "edMyoVoxels": int((crop_msk[:, :, :, 0] == 1).sum()),
        "esLvVoxels": int((crop_msk[:, :, :, 8] == 2).sum()),
        "esMyoVoxels": int((crop_msk[:, :, :, 8] == 1).sum()),
    }


def prepare_sunnybrook(work_dir, out_dir):
    import numpy as np
    import pydicom

    img_zip = os.path.join(work_dir, "sunnybrook", "SCD_IMAGES_05.zip")
    con_zip = os.path.join(work_dir, "sunnybrook", "id61.bin")
    sha_img = sha256_file(img_zip)
    sha_con = sha256_file(con_zip)
    assert sha_img == SCD_IMG05_SHA256, f"SCD_IMAGES_05.zip mismatch: {sha_img}"
    assert sha_con == SCD_CONTOURS_SHA256, f"scd_manualcontours.zip mismatch: {sha_con}"

    z_img = zipfile.ZipFile(img_zip)
    z_con = zipfile.ZipFile(con_zip)
    # Pin exact DICOM series CINESAX_9 (avoids unnamed_13 duplicate series)
    sax_files = sorted([
        n for n in z_img.namelist()
        if n.startswith("SCD0004401/CINESAX_9/") and n.endswith(".dcm")
    ])
    assert len(sax_files) == 180, f"Expected 180 DICOMs in CINESAX_9, got {len(sax_files)}"
    con_files = sorted([
        n for n in z_con.namelist()
        if "/SC-N-11/" in n and n.endswith(".txt")
    ])

    dcms = []
    for fn in sax_files:
        ds = pydicom.dcmread(io.BytesIO(z_img.read(fn)))
        ipp = np.array([float(x) for x in ds.ImagePositionPatient], dtype=np.float64)
        iop = np.array([float(x) for x in ds.ImageOrientationPatient], dtype=np.float64)
        r_vec, c_vec = iop[:3], iop[3:]
        n_vec = np.cross(r_vec, c_vec)
        dcms.append((int(ds.InstanceNumber), float(np.dot(ipp, n_vec)), float(ds.TriggerTime), ds, ipp, r_vec, c_vec))

    sl_keys = sorted({round(x[1], 1) for x in dcms})
    assert len(sl_keys) == 9
    by_sl = {k: sorted([x for x in dcms if round(x[1], 1) == k], key=lambda x: x[2]) for k in sl_keys}
    H, W = dcms[0][3].Rows, dcms[0][3].Columns
    S, T = len(sl_keys), len(by_sl[sl_keys[0]])
    assert (W, H, S, T) == (256, 256, 9, 20)

    vol = np.zeros((W, H, S, T), dtype=np.int16)
    inst_map = {}
    for si, k in enumerate(sl_keys):
        for ti, item in enumerate(by_sl[k]):
            inst_map[item[0]] = (si, ti)
            vol[:, :, si, ti] = item[3].pixel_array.T

    # Endpoint-fitted exact slice vector in DICOM LPS -> NIfTI RAS
    ds0 = by_sl[sl_keys[0]][0][3]
    ipp_first = by_sl[sl_keys[0]][0][4]
    ipp_last = by_sl[sl_keys[-1]][0][4]
    dz_vec = (ipp_last - ipp_first) / float(S - 1)
    r_vec = by_sl[sl_keys[0]][0][5]
    c_vec = by_sl[sl_keys[0]][0][6]
    dx, dy = float(ds0.PixelSpacing[1]), float(ds0.PixelSpacing[0])
    lps2ras = np.diag([-1.0, -1.0, 1.0, 1.0])
    aff_lps = np.eye(4, dtype=np.float64)
    aff_lps[:3, 0] = r_vec * dx
    aff_lps[:3, 1] = c_vec * dy
    aff_lps[:3, 2] = dz_vec
    aff_lps[:3, 3] = ipp_first
    aff_ras = lps2ras @ aff_lps

    # Winding-invariant rasterization on integer pixel centers (x=col, y=row)
    xx, yy = np.meshgrid(np.arange(W, dtype=np.float64), np.arange(H, dtype=np.float64), indexing="ij")
    endo_sf, epi_sf = {}, {}
    for cf in con_files:
        m = re.match(r"IM-\d+-(\d+)-([io]contour)-manual\.txt", os.path.basename(cf))
        if not m:
            continue
        inst, kind = int(m.group(1)), m.group(2)
        if inst not in inst_map:
            continue
        si, ti = inst_map[inst]
        coords = np.array([
            [float(p) for p in line.split()]
            for line in z_con.read(cf).decode("utf-8", "ignore").strip().splitlines()
            if line.strip()
        ], dtype=np.float64)
        filled = point_in_polygon_winding_invariant(xx, yy, coords)
        filled_rev = point_in_polygon_winding_invariant(xx, yy, coords[::-1])
        assert np.array_equal(filled, filled_rev), f"Winding invariance failed on {cf}"
        if kind == "icontour":
            endo_sf[(si, ti)] = filled
        else:
            epi_sf[(si, ti)] = filled

    mask = np.zeros((W, H, S, T), dtype=np.uint8)
    for si, ti in sorted(set(endo_sf) | set(epi_sf)):
        e = endo_sf.get((si, ti), np.zeros((W, H), dtype=bool))
        o = epi_sf.get((si, ti), np.zeros((W, H), dtype=bool))
        mask[:, :, si, ti][o & (~e)] = 1
        mask[:, :, si, ti][e] = 2

    # Crop [79:207, 60:188] (128x128x9x20, >=34 full px margin around all contours)
    xa, xb = 79, 207
    ya, yb = 60, 188
    crop_vol = vol[xa:xb, ya:yb, :, :]
    crop_msk = mask[xa:xb, ya:yb, :, :]
    assert int((mask > 0).sum()) == int((crop_msk > 0).sum()), "Crop lost labeled voxels"

    aff_crop = aff_ras.copy()
    aff_crop[:3, 3] = (aff_ras @ np.array([xa, ya, 0.0, 1.0]))[:3]
    nominal_interval_ms = float(ds0.NominalInterval)
    dt_seconds = (nominal_interval_ms / float(T)) / 1000.0

    cine_path = os.path.join(out_dir, "human_sunnybrook_cine.nii.gz")
    mask_path = os.path.join(out_dir, "human_sunnybrook_mask.nii.gz")
    cine_sha, cine_bytes = save_clean_nifti_gz(crop_vol, aff_crop, dt_seconds, cine_path)
    mask_sha, mask_bytes = save_clean_nifti_gz(crop_msk, aff_crop, dt_seconds, mask_path)
    return {
        "id": "human-sunnybrook-cine",
        "sourceImagesSha256": sha_img,
        "sourceContoursSha256": sha_con,
        "dicomSeries": "SCD0004401/CINESAX_9",
        "heartRateBpm": float(ds0.HeartRate),
        "nominalIntervalMs": nominal_interval_ms,
        "dtSeconds": dt_seconds,
        "shape": list(crop_vol.shape),
        "crop": [xa, xb, ya, yb],
        "cine": {"file": "human_sunnybrook_cine.nii.gz", "sha256": cine_sha, "bytes": cine_bytes},
        "mask": {"file": "human_sunnybrook_mask.nii.gz", "sha256": mask_sha, "bytes": mask_bytes},
        "edLvVoxels": int((crop_msk[:, :, :, 19] == 2).sum()),
        "edMyoVoxels": int((crop_msk[:, :, :, 19] == 1).sum()),
        "esLvVoxels": int((crop_msk[:, :, :, 7] == 2).sum()),
        "esMyoVoxels": int((crop_msk[:, :, :, 7] == 1).sum()),
    }


def write_license_and_provenance(out_dir, summary):
    # Fetch exact GPL-3.0 license text from pinned upstream commit
    lic_path = os.path.join(out_dir, "LICENSE-GPL-3.0.txt")
    if not os.path.exists(lic_path):
        txt = urllib.request.urlopen(GPL3_URL, timeout=20).read().decode("utf-8")
        with open(lic_path, "w", encoding="utf-8") as f:
            f.write(txt)

    prov = f"""# Cardiac Cine Example Datasets — Provenance & Licensing

Generated deterministically by `packages/cardiac-cine/validation/prepare_example.py`.

## 1. Preclinical 9.4 T Mouse Short-Axis Cine (`mouse_9t_cine.nii.gz`, `mouse_9t_mask.nii.gz`)
- **Upstream source:** `https://github.com/mrphys/Open-Source_Pre-Clinical_Segmentation` commit `97252ef6bbb06cf255c438dae1375959ec4972a4`, `Data/Mouse1.h5` (SHA-256 `{MOUSE1_SHA256}`).
- **Publication:** Shah W, Stuckey DJ, Yao T, Wrobel M, Deniszczyc E, Feng Z, Anderson S, Campbell R, Muthurangu V, Steeden J. *Open-source pre-clinical image segmentation: mouse cardiac magnetic resonance imaging datasets with a deep learning segmentation framework.* Journal of Cardiovascular Magnetic Resonance (2026), DOI `10.1016/j.jocmr.2026.102706`.
- **License:** `GPL-3.0-only` (full license text included in `LICENSE-GPL-3.0.txt`).
- **Modifications (2026-12-19):** Converted HDF5 `Images` (int16) and `Masks` (uint8: 1 = LV myocardium, 2 = LV blood pool) to NIfTI-1 `.nii.gz`; cropped in-plane to `[35:163, 35:163]` (128x128x10x20, >=28-pixel margin around all labeled voxels; zero labeled voxels altered); applied published acquisition spacing `0.1 x 0.1 x 1.0 mm` and `TR = 5.0 ms` from Shah et al. (2026) Methods to a fresh allowlist NIfTI-1 header (`xyzt_units = 10` mm+s).

## 2. Clinical 1.5 T Human Short-Axis Cine (`human_sunnybrook_cine.nii.gz`, `human_sunnybrook_mask.nii.gz`)
- **Upstream source:** Sunnybrook Cardiac Data (Cardiac Atlas Project), subject `SCD0004401` (`SC-N-11`, Normal), DICOM series `CINESAX_9` (`SCD_IMAGES_05.zip`, SHA-256 `{SCD_IMG05_SHA256}`) and expert manual contours (`scd_manualcontours.zip`, SHA-256 `{SCD_CONTOURS_SHA256}`).
- **Publication:** Radau P, Lu Y, Connelly K, Paul G, Dick AJ, Wright GA. *Evaluation Framework for Algorithms Segmenting Short Axis Cardiac MRI.* The MIDAS Journal (2009), `http://hdl.handle.net/10380/3070`.
- **License:** `CC0-1.0` (Public Domain, `http://creativecommons.org/publicdomain/zero/1.0/`).
- **Modifications (2026-12-19):** Assembled 4D stack (9 contiguous 8.0 mm slices x 20 cardiac phases) with endpoint-fitted DICOM LPS-to-RAS affine (`1.3672 x 1.3672 x 8.0000 mm`, `NominalInterval = 895 ms`, `HeartRate = 67 bpm`); rasterized expert `icontour` (ED frame 19 & ES frame 7) and `ocontour` (ED frame 19) using a winding-invariant closed-boundary even-odd point-in-polygon rule on pixel centers (papillary contours kept in LV blood pool to match ES cavity-only annotation); cropped in-plane to `[79:207, 60:188]` (128x128x9x20, >=34-pixel margin); scrubbed all DICOM/NIfTI free-text metadata into a fresh allowlist NIfTI-1 header.
"""
    with open(os.path.join(out_dir, "PROVENANCE.md"), "w", encoding="utf-8") as f:
        f.write(prov)
    with open(os.path.join(out_dir, "manifest.json"), "w", encoding="utf-8") as f:
        json.dump(summary, f, indent=2)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--work-dir", required=True)
    ap.add_argument("--out-dir", required=True)
    args = ap.parse_args()
    os.makedirs(args.out_dir, exist_ok=True)
    summary = {
        "mouse": prepare_mouse(args.work_dir, args.out_dir),
        "sunnybrook": prepare_sunnybrook(args.work_dir, args.out_dir),
    }
    write_license_and_provenance(args.out_dir, summary)
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
