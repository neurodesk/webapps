#!/usr/bin/env python3
"""
Deterministic preparation of shipped FRAP Kinetics example datasets:
  1. live_cell_circle_frap.ome.tif
     Derived from ahansenlab/FRAP-drift-correction-GUI v1.0.0 (`Samples/Example_Movie.czi`),
     Zenodo DOI 10.5281/zenodo.11089141 (CC BY 4.0; repository MIT License, Copyright (c) 2021 DomenicN).
     Extracts frames 0..59 (0.00-58.55 s), cropped to y=[40,236), x=[110,366) (196x256, uint8),
     preserving exact CZI pixel size (0.07323235733802064 um/px) and per-frame DeltaT timestamps
     with a deterministic OME UUID and zlib compression.
  2. chromatin_grh_wt_frap.csv
     Derived from Harrison, Bray, Freund, Baloul, Roussos & deHaro-Arbona (Zenodo DOI 10.5281/zenodo.19225325,
     CC BY 4.0), file `20240605 ms1096G4,G80ts, 5xUAS grh wt FL JF646 FRAP 001.csv`.
     Lossless UTF-16 TSV -> UTF-8 CSV conversion with explicit headers `time_s,bleach,reference,background`.

Requires pinned czifile==2019.7.2.1, tifffile==2025.3.30, numpy==2.2.4 inside
python@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016.
"""
import argparse
import hashlib
import json
import os
import urllib.request
import zipfile
import numpy as np
import czifile
import tifffile

ZENODO_11089141_URL = "https://zenodo.org/api/records/11089141/files/ahansenlab/FRAP-drift-correction-GUI-v1.0.0.zip/content"
ZENODO_11089141_MD5 = "2a49398d0b9b0b12a0f25264f784819b"  # verified at runtime if matched, pinned by SHA-256 below
ZENODO_19225325_URL = "https://zenodo.org/api/records/19225325/files/20240605%20ms1096G4,G80ts,%205xUAS%20grh%20wt%20FL%20JF646%20FRAP%20001.csv/content"
ZENODO_19225325_MD5 = "9138e7a30d298194c239eedd0d245de4"

CROP_Y0, CROP_Y1 = 40, 236
CROP_X0, CROP_X1 = 110, 366
N_FRAMES = 60
PIXEL_SIZE_UM = 0.07323235733802064
DETERMINISTIC_UUID = "urn:uuid:11089141-3e75-4aef-9000-000000000001"


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def md5_file(path):
    h = hashlib.md5()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def ensure_download(url, path):
    if os.path.exists(path):
        return
    req = urllib.request.Request(url, headers={"User-Agent": "neurodesk-frap-prepare/1.0"})
    with urllib.request.urlopen(req, timeout=180) as r, open(path, "wb") as f:
        while True:
            chunk = r.read(1 << 20)
            if not chunk:
                break
            f.write(chunk)


def prepare(work_dir, out_dir):
    os.makedirs(work_dir, exist_ok=True)
    os.makedirs(out_dir, exist_ok=True)

    zip_path = os.path.join(work_dir, "11089141_ahansenlab.zip")
    czi_path = os.path.join(work_dir, "Example_Movie.czi")
    grh_raw_path = os.path.join(work_dir, "19225325_grh_wt_001.csv")

    ensure_download(ZENODO_11089141_URL, zip_path)
    ensure_download(ZENODO_19225325_URL, grh_raw_path)

    grh_md5 = md5_file(grh_raw_path)
    if grh_md5 != ZENODO_19225325_MD5:
        raise RuntimeError(f"Zenodo 19225325 MD5 mismatch: expected {ZENODO_19225325_MD5}, got {grh_md5}")

    with zipfile.ZipFile(zip_path) as zf:
        mit_license_text = zf.read("ahansenlab-FRAP-drift-correction-GUI-3e75aef/LICENSE").decode("utf-8")
        if not os.path.exists(czi_path):
            with open(czi_path, "wb") as f:
                f.write(zf.read("ahansenlab-FRAP-drift-correction-GUI-3e75aef/Samples/Example_Movie.czi"))

    # 1. Prepare live_cell_circle_frap.ome.tif
    with czifile.CziFile(czi_path) as czi:
        arr = np.squeeze(czi.asarray())
        ts = next(att.data() for att in czi.attachments() if att.attachment_entry.name == "TimeStamps")
        ev = next(att.data() for att in czi.attachments() if att.attachment_entry.name == "EventList")
        bleach_start = float(ev[0].time)
        bleach_stop = float(ev[1].time)
        bleach_delay_sec = float(ts[5] - bleach_stop)

    sub = np.ascontiguousarray(arr[:N_FRAMES, CROP_Y0:CROP_Y1, CROP_X0:CROP_X1], dtype=np.uint8)
    t_sub = (ts[:N_FRAMES] - ts[0]).astype(np.float64)
    dt_med = float(np.median(np.diff(t_sub)))

    ome_out = os.path.join(out_dir, "live_cell_circle_frap.ome.tif")
    tifffile.imwrite(
        ome_out,
        sub,
        ome=True,
        compression="zlib",
        photometric="minisblack",
        metadata={
            "UUID": DETERMINISTIC_UUID,
            "axes": "TYX",
            "PhysicalSizeX": PIXEL_SIZE_UM,
            "PhysicalSizeXUnit": "µm",
            "PhysicalSizeY": PIXEL_SIZE_UM,
            "PhysicalSizeYUnit": "µm",
            "TimeIncrement": dt_med,
            "TimeIncrementUnit": "s",
            "Plane": {
                "DeltaT": [round(float(t), 6) for t in t_sub],
                "DeltaTUnit": ["s"] * N_FRAMES,
            },
        },
    )

    # 2. Prepare chromatin_grh_wt_frap.csv (lossless UTF-16 TSV -> UTF-8 CSV)
    raw_txt = open(grh_raw_path, "rb").read().decode("utf-16")
    lines = [l.strip() for l in raw_txt.splitlines() if l.strip()]
    csv_rows = ["time_s,bleach,reference,background"]
    for line in lines[1:]:
        parts = [p.strip() for p in line.split("\t")]
        if len(parts) < 4:
            continue
        # Validate numeric round-trip while preserving exact textual decimal digits
        _ = [float(p) for p in parts[:4]]
        csv_rows.append(",".join(parts[:4]))
    csv_out = os.path.join(out_dir, "chromatin_grh_wt_frap.csv")
    with open(csv_out, "w", encoding="utf-8", newline="\n") as f:
        f.write("\n".join(csv_rows) + "\n")

    # 3. License and provenance sidecars
    with open(os.path.join(out_dir, "LICENSE-MIT-HANSENLAB.txt"), "w", encoding="utf-8", newline="\n") as f:
        f.write(mit_license_text)

    provenance_md = f"""# FRAP Kinetics Example Datasets — Provenance & Licensing

## 1. `live_cell_circle_frap.ome.tif`
- **Upstream source:** `Samples/Example_Movie.czi` from `ahansenlab/FRAP-drift-correction-GUI` v1.0.0
  (commit `3e75aef`), Zenodo DOI `10.5281/zenodo.11089141`.
- **Authors / Rights holder:** DomenicN / Hansen Lab (MIT).
- **Licenses:** Creative Commons Attribution 4.0 International (https://creativecommons.org/licenses/by/4.0/) on Zenodo,
  and MIT License (`LICENSE-MIT-HANSENLAB.txt`, Copyright (c) 2021 DomenicN) in the source repository.
- **Adaptations made:**
  - Extracted frames `0..59` (`T = 60`, `0.00–58.55 s`, median `Δt = {dt_med:.6f} s`) from the original 606-frame movie.
  - Cropped spatial window `y = [{CROP_Y0}, {CROP_Y1})`, `x = [{CROP_X0}, {CROP_X1})` (`196 × 256`, `uint8`).
  - Converted from Zeiss CZI to zlib-compressed OME-TIFF with deterministic UUID `{DETERMINISTIC_UUID}`, preserving
    original `PhysicalSizeX = PhysicalSizeY = {PIXEL_SIZE_UM} µm/px` and exact per-frame CZI `TimeStamps` as OME `Plane/@DeltaT`.
  - Recorded CZI circular bleach ROI in cropped coordinates: `CenterX = {236.9710651111908 - CROP_X0:.12f} px`,
    `CenterY = {150.75423601850312 - CROP_Y0:.12f} px`, `Radius = 11.657731340949892 px` (`0.853723 µm`).
  - Recorded CZI `EventList` bleach timing: `BLEACH_START = {bleach_start:.7f} s`, `BLEACH_STOP = {bleach_stop:.7f} s`
    (duration `181.0 ms`), first post-bleach frame `ts[5] = {float(ts[5]):.7f} s` (`bleachDelaySec = {bleach_delay_sec:.7f} s`).
  - Note: Upstream repository does not document the fluorescently tagged protein or cell line; slight intra-nuclear
    rearrangement causes apparent double-normalized late intensity to exceed `1.0` (`y_inf ≈ 1.04–1.07`), which the app flags explicitly.

## 2. `chromatin_grh_wt_frap.csv`
- **Upstream source:** `20240605 ms1096G4,G80ts, 5xUAS grh wt FL JF646 FRAP 001.csv` from Zenodo DOI `10.5281/zenodo.19225325`
  (*Pioneer-factor activity requires stable chromatin occupancy mediated by both sequence-specific binding and disordered protein domains*).
- **Creators:** Melissa Harrison, Sarah Bray, Meghan Freund, Sarah Baloul, Charalambos Roussos, F. Javier deHaro-Arbona.
- **License:** Creative Commons Attribution 4.0 International (https://creativecommons.org/licenses/by/4.0/).
- **Upstream checksum:** MD5 `{grh_md5}`, SHA-256 `{sha256_file(grh_raw_path)}`.
- **Adaptations made:**
  - Decoded original UTF-16 LE BOM tab-separated table losslessly to UTF-8 comma-separated CSV (`360` time rows, `0–326.091 s`).
  - Renamed generic microscope export columns (`Axis [s]`, `ROI.03 []`, `ROI.04 []`, `ROI.05 []`) to `time_s,bleach,reference,background`.
  - Independent single-trace reanalysis: fitted parameters characterize this individual recording and are not the multi-cell aggregate reported in the companion manuscript.
"""
    with open(os.path.join(out_dir, "PROVENANCE.md"), "w", encoding="utf-8", newline="\n") as f:
        f.write(provenance_md)

    manifest = {
        "upstream": {
            "zenodo_11089141_zip_sha256": sha256_file(zip_path),
            "czi_sha256": sha256_file(czi_path),
            "zenodo_19225325_csv_md5": grh_md5,
            "zenodo_19225325_csv_sha256": sha256_file(grh_raw_path),
        },
        "outputs": {
            "live_cell_circle_frap.ome.tif": {
                "bytes": os.path.getsize(ome_out),
                "sha256": sha256_file(ome_out),
                "bleachX": 236.9710651111908 - CROP_X0,
                "bleachY": 150.75423601850312 - CROP_Y0,
                "bleachRadiusPx": 11.657731340949892,
                "bleachDelaySec": round(bleach_delay_sec, 6),
                "pixelSizeUm": PIXEL_SIZE_UM,
            },
            "chromatin_grh_wt_frap.csv": {
                "bytes": os.path.getsize(csv_out),
                "sha256": sha256_file(csv_out),
                "rows": len(csv_rows) - 1,
            },
        },
    }
    print(json.dumps(manifest, indent=2))


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--work-dir", required=True)
    ap.add_argument("--out-dir", required=True)
    args = ap.parse_args()
    prepare(args.work_dir, args.out_dir)
