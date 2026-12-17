#!/usr/bin/env python3
"""
Prepare the CC BY 3.0 real human 4D DCE-MRI example for dce-mri from TCIA PROSTATEx
(ProstateX-0000, doi:10.7937/K9TCIA.2017.MURS5CL):
  - 45 consecutive dynamic 3D TurboFLASH volumes (series #10..#54, tfl_dyn_fast_tra_1.5x1.5_t3.5sec,
    3 T Siemens, 128x128x16, 1.5x1.5x3.0 mm nominal interpolated slice thickness, FA 14 deg).
  - Stacks volumes strictly by verified DICOM AcquisitionTime (frame start timestamps, dt ~3.383 s,
    total duration 148.910 s), excluding PD reference series #9.
  - Crops to the central 96x104x16 pelvic FOV (matching SeedSeg's PROSTATEx crop) while preserving
    exact RAS world coordinates (sform/qform code=1) and stripping all DICOM patient metadata.
  - Creates a derived tissue foreground mask (label 1 = baseline mean signal > 25 inside central FOV;
    no clinical lesion or organ boundary annotations are claimed).
  - Writes full CC BY 3.0 attribution notice (README.md) alongside the NIfTI and CSV outputs.
"""
import csv
import hashlib
import io
import json
import os
import urllib.request
import zipfile
from pathlib import Path

import nibabel as nib
import numpy as np
import pydicom

# All 45 dynamic SeriesInstanceUIDs for ProstateX-0000 (series #10..#54), ordered by AcquisitionTime
TCIA_BASE = "https://services.cancerimagingarchive.net/nbia-api/services/v1"
COLLECTION = "PROSTATEx"
PATIENT_ID = "ProstateX-0000"
DYNAMIC_DESC = "tfl_dyn_fast_tra_1.5x1.5_t3.5sec"


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def parse_dicom_time_s(tstr: str) -> float:
    s = str(tstr).strip()
    hh = int(s[0:2])
    mm = int(s[2:4])
    ss = float(s[4:])
    return hh * 3600.0 + mm * 60.0 + ss


def fetch_series_list() -> list[dict]:
    url = f"{TCIA_BASE}/getSeries?Collection={COLLECTION}&PatientID={PATIENT_ID}&format=json"
    with urllib.request.urlopen(url, timeout=30) as r:
        series = json.loads(r.read())
    dyn = [s for s in series if s.get("SeriesDescription") == DYNAMIC_DESC]
    dyn.sort(key=lambda s: int(s["SeriesNumber"]))
    assert len(dyn) == 45, f"Expected 45 dynamic series, found {len(dyn)}"
    return dyn


def download_series_dicoms(uid: str, cache_dir: Path) -> list[bytes]:
    series_dir = cache_dir / uid
    if series_dir.exists():
        files = sorted(series_dir.glob("*.dcm"))
        if len(files) == 16:
            return [p.read_bytes() for p in files]
    series_dir.mkdir(parents=True, exist_ok=True)
    url = f"{TCIA_BASE}/getImage?SeriesInstanceUID={uid}"
    raw_zip = urllib.request.urlopen(url, timeout=60).read()
    out = []
    with zipfile.ZipFile(io.BytesIO(raw_zip)) as zf:
        dcm_names = sorted(n for n in zf.namelist() if n.endswith(".dcm"))
        assert len(dcm_names) == 16, f"Expected 16 slices in {uid}, got {len(dcm_names)}"
        for i, name in enumerate(dcm_names):
            b = zf.read(name)
            (series_dir / f"{i:03d}.dcm").write_bytes(b)
            out.append(b)
    return out


def dicom_volume_from_bytes(dcm_blobs: list[bytes]):
    """Sort 16 DICOM slices along slice normal and return (vol_xyz, ras_affine, acq_time_s, dicom_sha256)."""
    datasets = []
    for b in dcm_blobs:
        ds = pydicom.dcmread(io.BytesIO(b))
        datasets.append((ds, sha256_bytes(b)))
    iop = np.array([float(x) for x in datasets[0][0].ImageOrientationPatient], dtype=np.float64)
    row_dir = iop[0:3]  # along columns (+x in LPS)
    col_dir = iop[3:6]  # along rows (+y in LPS)
    slice_normal = np.cross(row_dir, col_dir)

    datasets.sort(key=lambda pair: float(np.dot(np.array([float(x) for x in pair[0].ImagePositionPatient]), slice_normal)))
    # Hash sorted DICOM slices (deterministic, unlike TCIA zip containers)
    h_series = hashlib.sha256()
    for _, sh in datasets:
        h_series.update(sh.encode("ascii"))

    ds0 = datasets[0][0]
    ds1 = datasets[1][0]
    ps = [float(x) for x in ds0.PixelSpacing]  # [row_spacing, col_spacing]
    ipp0 = np.array([float(x) for x in ds0.ImagePositionPatient], dtype=np.float64)
    ipp1 = np.array([float(x) for x in ds1.ImagePositionPatient], dtype=np.float64)
    step_z = ipp1 - ipp0

    # LPS -> RAS affine: flip X and Y signs
    # NIfTI axis 0 = DICOM column (row_dir * col_spacing), axis 1 = DICOM row (col_dir * row_spacing), axis 2 = slice
    lps_to_ras = np.diag([-1.0, -1.0, 1.0, 1.0])
    aff_lps = np.eye(4, dtype=np.float64)
    aff_lps[:3, 0] = row_dir * ps[1]
    aff_lps[:3, 1] = col_dir * ps[0]
    aff_lps[:3, 2] = step_z
    aff_lps[:3, 3] = ipp0
    aff_ras = lps_to_ras @ aff_lps

    # Verify single AcquisitionTime per volume
    acq_times = {str(ds.AcquisitionTime).strip() for ds, _ in datasets}
    assert len(acq_times) == 1, f"Multiple AcquisitionTimes in volume: {acq_times}"
    acq_s = parse_dicom_time_s(next(iter(acq_times)))

    rows, cols = int(ds0.Rows), int(ds0.Columns)
    vol = np.empty((cols, rows, len(datasets)), dtype=np.int16)
    for k, (ds, _) in enumerate(datasets):
        arr = ds.pixel_array.astype(np.float64)
        slope = float(getattr(ds, "RescaleSlope", 1.0))
        inter = float(getattr(ds, "RescaleIntercept", 0.0))
        scaled = np.rint(arr * slope + inter).astype(np.int16)
        vol[:, :, k] = scaled.T  # transpose (row, col) -> (x=col, y=row)
    return vol, aff_ras, acq_s, h_series.hexdigest()


def main() -> None:
    tmp = Path(os.environ.get("TMPDIR", "/storage/home/ubuntu/.tmp"))
    work = tmp / "dce-mri-example"
    raw_dir = work / "raw"
    out_dir = work / "prepared"
    out_dir.mkdir(parents=True, exist_ok=True)

    series_list = fetch_series_list()
    volumes = []
    ref_aff = None
    series_manifest = []
    for s in series_list:
        uid = s["SeriesInstanceUID"]
        blobs = download_series_dicoms(uid, raw_dir)
        vol, aff, acq_s, sh = dicom_volume_from_bytes(blobs)
        if ref_aff is None:
            ref_aff = aff
        else:
            assert np.allclose(aff, ref_aff, atol=1e-4), f"Affine mismatch in {uid}"
        volumes.append((acq_s, int(s["SeriesNumber"]), uid, vol, sh))

    volumes.sort(key=lambda item: item[0])
    t0 = volumes[0][0]
    times_s = [round(item[0] - t0, 4) for item in volumes]
    for i in range(1, len(times_s)):
        assert times_s[i] > times_s[i - 1], f"Non-increasing time at frame {i}"

    # Stack 4D (128, 128, 16, 45) and crop to central 96x104x16 pelvic FOV (matching SeedSeg)
    full_4d = np.stack([item[3] for item in volumes], axis=3)
    x0, x1 = 16, 112  # 96
    y0, y1 = 12, 116  # 104
    crop_4d = np.ascontiguousarray(full_4d[x0:x1, y0:y1, :, :], dtype=np.int16)

    crop_aff = ref_aff.copy()
    crop_aff[:3, 3] = (ref_aff @ np.array([x0, y0, 0.0, 1.0]))[:3]

    # Derived foreground tissue mask (label 1): mean baseline frames 1..6 > 25 and post-bolus finite enhancement
    # Explicitly a baseline-thresholded tissue foreground mask (no clinical lesion or organ boundary annotations)
    baseline_mean = crop_4d[:, :, :, 1:7].mean(axis=3)
    mask_3d = (baseline_mean > 25.0).astype(np.int16)
    print(f"Cropped 4D shape: {crop_4d.shape}, duration: {times_s[-1]:.3f} s, foreground voxels: {int(mask_3d.sum())}/{mask_3d.size}")

    # Save 4D DCE NIfTI
    dce_hdr = nib.Nifti1Header()
    dce_hdr.set_data_dtype(np.int16)
    dce_hdr.set_xyzt_units(xyz="mm", t="sec")
    dce_nii = nib.Nifti1Image(crop_4d, crop_aff, header=dce_hdr)
    dce_nii.set_sform(crop_aff, code=1)
    dce_nii.set_qform(crop_aff, code=1)
    dce_path = out_dir / "prostatex0000_dce_4d.nii.gz"
    nib.save(dce_nii, str(dce_path))

    # Save foreground mask NIfTI
    mask_hdr = nib.Nifti1Header()
    mask_hdr.set_data_dtype(np.int16)
    mask_hdr.set_xyzt_units(xyz="mm")
    mask_nii = nib.Nifti1Image(mask_3d, crop_aff, header=mask_hdr)
    mask_nii.set_sform(crop_aff, code=1)
    mask_nii.set_qform(crop_aff, code=1)
    mask_path = out_dir / "prostatex0000_mask.nii.gz"
    nib.save(mask_nii, str(mask_path))

    # Save exact DICOM AcquisitionTime CSV (frame start times in seconds relative to frame 1)
    timing_path = out_dir / "prostatex0000_timing.csv"
    with timing_path.open("w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["time_s"])
        for t in times_s:
            w.writerow([f"{t:.4f}"])

    # Write full CC BY 3.0 attribution notice (README.md)
    readme_text = """# PROSTATEx-0000 Dynamic 4D DCE-MRI Example

## Source and Attribution

- **Dataset:** Litjens G, Debats O, Barentsz J, Karssemeijer N, Huisman H (2017). *SPIE-AAPM PROSTATEx Challenge Data (Version 2)*. The Cancer Imaging Archive (TCIA). https://doi.org/10.7937/K9TCIA.2017.MURS5CL
- **Primary Publication:** Litjens G, Debats O, Barentsz J, Karssemeijer N, Huisman H (2014). *Computer-Aided Detection of Prostate Cancer in MRI*. IEEE Transactions on Medical Imaging 33(5):1083-1092. https://doi.org/10.1109/TMI.2014.2303821
- **Archive Citation:** Clark K, Vendt B, Smith K, et al. (2013). *The Cancer Imaging Archive (TCIA): Maintaining and Operating a Public Information Repository*. Journal of Digital Imaging 26(6):1045-1057. https://doi.org/10.1007/s10278-013-9622-7
- **License:** Creative Commons Attribution 3.0 Unported (CC BY 3.0) — https://creativecommons.org/licenses/by/3.0/

## Derivative Changes

Prepared from `ProstateX-0000` dynamic TurboFLASH series `#10` through `#54` (`tfl_dyn_fast_tra_1.5x1.5_t3.5sec`, 3 T Siemens, 16 slices per volume, nominal 1.5 x 1.5 x 3.0 mm interpolated slice thickness, flip angle 14 deg) by `packages/dce-mri/validation/prepare_example.py`:

1. Excluded the proton-density reference series (`#9`).
2. Ordered all 45 dynamic volumes strictly by verified DICOM `AcquisitionTime` (frame start timestamps, 3.3825–3.3850 s spacing, 148.910 s total span) and recorded relative timestamps in `prostatex0000_timing.csv`.
3. Cropped in-plane to the central `96 x 104 x 16` pelvic field of view while updating the NIfTI RAS `sform`/`qform` origin (`code = 1`) and stripping DICOM patient metadata.
4. Generated `prostatex0000_mask.nii.gz` as a simple baseline-intensity foreground mask (`mean(frames 2..7) > 25`, label `1`). This mask contains no clinical organ or lesion annotations.
5. Because public DICOM headers strip the Siemens CSA protocol, the segmented `*tfl3d1_16` RF excitation spacing is not declared in DICOM `RepetitionTime` (36 ms is the partition-train period). The bundled example therefore defaults to dimensionless relative enhancement (`relative`) and model-free `iAUC` rather than claiming calibrated quantitative `Ktrans`.
"""
    readme_path = out_dir / "README.md"
    readme_path.write_text(readme_text)

    for acq_s, sn, uid, _, sh in volumes:
        series_manifest.append({"seriesNumber": sn, "uid": uid, "relTimeS": round(acq_s - t0, 4), "dicomSlicesSha256": sh})

    meta = {
        "source": "TCIA PROSTATEx ProstateX-0000 (doi:10.7937/K9TCIA.2017.MURS5CL, CC BY 3.0)",
        "shape": list(crop_4d.shape),
        "durationS": times_s[-1],
        "foregroundVoxels": int(mask_3d.sum()),
        "files": {
            "dce": {"name": dce_path.name, "bytes": dce_path.stat().st_size, "sha256": sha256_file(dce_path)},
            "mask": {"name": mask_path.name, "bytes": mask_path.stat().st_size, "sha256": sha256_file(mask_path)},
            "timing": {"name": timing_path.name, "bytes": timing_path.stat().st_size, "sha256": sha256_file(timing_path)},
            "readme": {"name": readme_path.name, "bytes": readme_path.stat().st_size, "sha256": sha256_file(readme_path)},
        },
        "series": series_manifest,
    }
    (out_dir / "prepared_meta.json").write_text(json.dumps(meta, indent=2) + "\n")
    print(json.dumps(meta["files"], indent=2))


if __name__ == "__main__":
    main()
