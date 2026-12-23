#!/usr/bin/env python3
"""Prepare a compact CC-BY-4.0 lower-limb Dixon MRI (In-Phase + Fat + Water) example for musclemap.

Replaces the 16.1 MB CC BY-NC-SA 2.0 TotalSegmentator s0175 body MRI (which lacked Dixon
fat/water companion volumes and carried a non-commercial license) with a ~1.5-2.5 MB CC-BY-4.0
3T Siemens Prisma fit TSE Dixon knee/distal-thigh/proximal-calf scan from Rossi et al. (2023)
SPARCQ (Zenodo 10.5281/zenodo.7789414, healthy volunteer V1):
- sub-V1_knee_T1w.nii.gz (T1 Dixon In-Phase, auto-classified as `anatomical` by MuscleMapInputSet)
- sub-V1_knee_dixon-fat.nii.gz (T1 Dixon Fat-only, auto-classified as `dixon_fat`)
- sub-V1_knee_dixon-water.nii.gz (T1 Dixon Water-only, auto-classified as `dixon_water`)

Fetches only the V1/Dixon Series-77 (in-phase), Series-78 (fat), and Series-79 (water) DICOM
members (~15 MB compressed) directly via HTTP Range requests against Zenodo 7789414 V1.zip,
reconstructs exact RAS 3D NIfTI volumes preserving DICOM world coordinates, and stages a
verified CC-BY-4.0 bundle ready for fast segmentation and Dixon IMF quantification.
"""

from __future__ import annotations

import argparse
import io
import struct
import sys
import urllib.request
import zlib
from pathlib import Path

import numpy as np
import pydicom

REPO_ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(REPO_ROOT / "scripts" / "examples" / "wave2"))

import common

APP_ID = "musclemap"
EXAMPLE_ID = "rossi-v1-dixon"
REPLACES_BYTES = 16_134_253

ZENODO_V1_URL = "https://zenodo.org/api/records/7789414/files/V1.zip/content"
SERIES_MAP = {
    "Series-77": ("sub-V1_knee_T1w.nii.gz", "T1 TSE Dixon In-Phase"),
    "Series-78": ("sub-V1_knee_dixon-fat.nii.gz", "T1 TSE Dixon Fat"),
    "Series-79": ("sub-V1_knee_dixon-water.nii.gz", "T1 TSE Dixon Water"),
}


def read_remote_zip_index(url: str) -> tuple[str, list[tuple[str, int, int, int, int, int]]]:
    """Return (final_url, [(filename, method, crc, csize, usize, lhoff), ...])."""
    req = urllib.request.Request(url, method="HEAD", headers={"User-Agent": common.USER_AGENT})
    with urllib.request.urlopen(req, timeout=60) as r:
        final_url = r.geturl()
        size = int(r.headers["Content-Length"])

    tail_len = min(size, 262_144)
    req2 = urllib.request.Request(
        final_url,
        headers={"User-Agent": common.USER_AGENT, "Range": f"bytes={size - tail_len}-{size - 1}"},
    )
    with urllib.request.urlopen(req2, timeout=60) as r2:
        tail = r2.read()

    eocd = tail.rfind(b"PK\x05\x06")
    if eocd < 0:
        raise RuntimeError("Could not locate ZIP End-of-Central-Directory record")
    cd_size, cd_off = struct.unpack_from("<II", tail, eocd + 12)
    req3 = urllib.request.Request(
        final_url,
        headers={"User-Agent": common.USER_AGENT, "Range": f"bytes={cd_off}-{cd_off + cd_size - 1}"},
    )
    with urllib.request.urlopen(req3, timeout=120) as r3:
        cd = r3.read()

    pos = 0
    entries: list[tuple[str, int, int, int, int, int]] = []
    while pos + 46 <= len(cd) and cd[pos : pos + 4] == b"PK\x01\x02":
        _, _, _, _, method, _, _, crc, csize, usize, fnlen, exlen, cmlen, _, _, _, lhoff = struct.unpack_from(
            "<4sHHHHHHIIIHHHHHII", cd, pos
        )
        fname = cd[pos + 46 : pos + 46 + fnlen].decode("utf-8", "replace")
        entries.append((fname, method, crc, csize, usize, lhoff))
        pos += 46 + fnlen + exlen + cmlen
    return final_url, entries


def fetch_contiguous_zip_members(
    final_url: str,
    members: list[tuple[str, int, int, int, int, int]],
    cache_path: Path,
) -> tuple[dict[str, bytes], str]:
    """Fetch a contiguous span of ZIP members in one HTTP Range request and cache decompressed blobs."""
    if not members:
        raise ValueError("No ZIP members requested")
    ordered = sorted(members, key=lambda m: m[5])
    span_start = ordered[0][5]
    last = ordered[-1]
    span_end = last[5] + 256 + last[3]

    if cache_path.is_file() and cache_path.stat().st_size > 0:
        span_buf = cache_path.read_bytes()
    else:
        req = urllib.request.Request(
            final_url,
            headers={"User-Agent": common.USER_AGENT, "Range": f"bytes={span_start}-{span_end}"},
        )
        with urllib.request.urlopen(req, timeout=300) as resp:
            span_buf = resp.read()
        cache_path.parent.mkdir(parents=True, exist_ok=True)
        cache_path.write_bytes(span_buf)

    span_sha = common.sha256_bytes(span_buf)
    extracted: dict[str, bytes] = {}
    for fname, method, crc, csize, usize, lhoff in ordered:
        rel = lhoff - span_start
        sig, _, _, _, _, _, _, _, _, fnlen, exlen = struct.unpack_from("<4sHHHHHIIIHH", span_buf, rel)
        if sig != b"PK\x03\x04":
            raise RuntimeError(f"Bad local header for {fname}")
        comp = span_buf[rel + 30 + fnlen + exlen : rel + 30 + fnlen + exlen + csize]
        raw = zlib.decompress(comp, -15) if method == 8 else comp
        if len(raw) != usize or (zlib.crc32(raw) & 0xFFFFFFFF) != crc:
            raise RuntimeError(f"CRC/size check failed for {fname}")
        extracted[fname] = raw
    return extracted, span_sha


def dicoms_to_ras_nifti(dicom_blobs: dict[str, bytes]) -> tuple[np.ndarray, np.ndarray]:
    """Stack single-slice MR DICOMs into a canonical NIfTI (X, Y, Z) volume with RAS affine."""
    slices = []
    for name in sorted(dicom_blobs):
        ds = pydicom.dcmread(io.BytesIO(dicom_blobs[name]))
        iop = np.array([float(x) for x in ds.ImageOrientationPatient], dtype=np.float64)
        row_dir = iop[:3]  # Direction along increasing column index (LPS)
        col_dir = iop[3:]  # Direction along increasing row index (LPS)
        slice_dir = np.cross(row_dir, col_dir)
        ipp = np.array([float(x) for x in ds.ImagePositionPatient], dtype=np.float64)
        proj = float(np.dot(ipp, slice_dir))
        pix = ds.pixel_array.astype(np.float32)
        slope = float(getattr(ds, "RescaleSlope", 1.0))
        inter = float(getattr(ds, "RescaleIntercept", 0.0))
        pix = pix * slope + inter
        slices.append((proj, ipp, row_dir, col_dir, slice_dir, ds, pix))

    slices.sort(key=lambda item: item[0])
    n_slices = len(slices)
    if n_slices < 2:
        raise ValueError("Need at least 2 slices to reconstruct 3D volume")

    _first_proj, ipp0, row_dir, col_dir, slice_dir, ds0, _pix0 = slices[0]
    ipp_last = slices[-1][1]
    ps_row, ps_col = [float(x) for x in ds0.PixelSpacing]
    # Note: DICOM PixelSpacing = [row spacing (dy), col spacing (dx)]
    # In NIfTI array (col, row, slice) = (X, Y, Z):
    # pix is (Rows, Columns) -> transpose to (Columns, Rows) = (X, Y)
    vol = np.stack([s[6].T for s in slices], axis=2)  # (X=Cols, Y=Rows, Z=Slices)

    # LPS affine
    step_vec = (ipp_last - ipp0) / (n_slices - 1)
    aff_lps = np.eye(4, dtype=np.float64)
    aff_lps[:3, 0] = row_dir * ps_col
    aff_lps[:3, 1] = col_dir * ps_row
    aff_lps[:3, 2] = step_vec
    aff_lps[:3, 3] = ipp0

    # Convert LPS -> RAS (flip X and Y world axes)
    lps2ras = np.diag([-1.0, -1.0, 1.0, 1.0])
    aff_ras = lps2ras @ aff_lps

    # Store cleanly as int16 (or scaled int16 if > 32767)
    peak = float(vol.max())
    if peak <= 32760.0 and float(vol.min()) >= -32760.0:
        out = np.rint(vol).astype(np.int16)
    else:
        scale = 32760.0 / max(abs(peak), abs(float(vol.min())))
        out = np.clip(np.rint(vol * scale), -32767, 32767).astype(np.int16)
    return out, aff_ras


def prepare(staging_root: Path, cache_root: Path) -> Path:
    cache_dir = cache_root / "downloads" / APP_ID
    cache_dir.mkdir(parents=True, exist_ok=True)

    final_url, entries = read_remote_zip_index(ZENODO_V1_URL)
    target_members: dict[str, list[tuple[str, int, int, int, int, int]]] = {s: [] for s in SERIES_MAP}
    for ent in entries:
        fname = ent[0]
        if fname.startswith("V1/Dixon/Series-") and fname.endswith(".dcm"):
            sdir = fname.split("/")[2]
            if sdir in target_members:
                target_members[sdir].append(ent)

    bundle_dir = staging_root / "examples-wave2" / APP_ID / EXAMPLE_ID
    bundle_dir.mkdir(parents=True, exist_ok=True)

    upstream_sources = []
    files_spec = []
    shapes_summary = []

    for sdir, (out_name, desc) in SERIES_MAP.items():
        members = target_members[sdir]
        if not members:
            raise RuntimeError(f"Could not find {sdir} in Zenodo 7789414 V1.zip")
        blobs, span_sha = fetch_contiguous_zip_members(
            final_url, members, cache_dir / f"zenodo7789414_V1_{sdir}.zipspan"
        )
        vol, aff = dicoms_to_ras_nifti(blobs)
        nbytes, _ = common.save_nifti_deterministic(
            bundle_dir / out_name,
            vol,
            aff,
            xyzt_units=("mm", None),
            dtype=np.int16,
            compresslevel=9,
        )
        shapes_summary.append(f"{out_name} {vol.shape} ({common.format_bytes(nbytes)})")
        ordered = sorted(members, key=lambda m: m[5])
        upstream_sources.append(
            {
                "name": f"Zenodo 7789414 V1.zip V1/Dixon/{sdir} ({len(members)} DICOM slices, {desc})",
                "url": ZENODO_V1_URL,
                "byteRange": [ordered[0][5], ordered[-1][5] + 256 + ordered[-1][3]],
                "sha256": span_sha,
                "license": "CC-BY-4.0",
            }
        )
        files_spec.append({"role": "image", "name": out_name})

    suggested = {
        "id": EXAMPLE_ID,
        "label": "Lower-limb TSE Dixon MRI: In-Phase + Fat + Water (Rossi V1, 3T)",
        "description": (
            "Compact 3T Siemens Prisma fit 2 mm isotropic TSE Dixon knee/distal-thigh MRI "
            "(128x80x80, healthy volunteer V1) from Rossi et al. 2023 SPARCQ (Zenodo 7789414, "
            "CC-BY-4.0), including aligned In-Phase anatomical, Fat-only, and Water-only volumes "
            "for fast muscle segmentation and Dixon intramuscular fat (IMF) quantification."
        ),
        "expectedResult": (
            "Auto-classifies anatomical T1w + Dixon fat + Dixon water inputs, segments muscles "
            "rapidly on CPU or WebGPU, and unlocks Dixon fat-fraction IMF metrics alongside volumes."
        ),
        "license": "CC-BY-4.0",
        "files": [{"role": "image", "name": f["name"]} for f in files_spec],
        "automation": {
            "roles": {"image": "images"},
        },
    }

    processing_notes = (
        f"Extracted V1/Dixon Series-77 (T1 TSE Dixon In-Phase), Series-78 (Fat), and Series-79 "
        f"(Water) (80 axial 2x2x2 mm DICOM slices each) from Rossi et al. (2023) Zenodo 7789414 "
        f"V1.zip (CC-BY-4.0), sorted slices strictly along ImageOrientationPatient slice normal, "
        f"reconstructed RAS NIfTI-1 volumes ({'; '.join(shapes_summary)}) with deterministic gzip-9 "
        f"and scrubbed headers, and named them to match MuscleMapInputSet's automatic anatomical, "
        f"dixon_fat, and dixon_water role detection."
    )

    common.write_bundle_metadata(
        bundle_dir,
        app_id=APP_ID,
        example_id=EXAMPLE_ID,
        title="Lower-limb 3T TSE Dixon MRI (In-Phase + Fat + Water, Rossi et al. 2023 V1)",
        license_spdx="CC-BY-4.0",
        upstream_sources=upstream_sources,
        files_spec=files_spec,
        processing_notes=processing_notes,
        citation=(
            "Rossi GMC, Mackowiak ALC, Açikgöz BC, Pierzchala K, Kober T, Hilbert T, Bastiaansen JAM. "
            "SPARCQ: A new approach for fat fraction mapping using asymmetries in the phase-cycled "
            "bSSFP signal profile. Magnetic Resonance in Medicine (2023), doi:10.1002/mrm.29813. "
            "Dataset: Zenodo record 7789414 (CC-BY-4.0)."
        ),
        suggested_example=suggested,
        tier="A",
        replaces_bytes=REPLACES_BYTES,
    )
    prov = common.verify_bundle(bundle_dir)
    print(f"[OK] {APP_ID}/{EXAMPLE_ID}: {common.format_bytes(prov['totalBytes'])} ({', '.join(shapes_summary)})")
    return bundle_dir


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--staging", type=Path, default=common.default_staging_root())
    parser.add_argument("--cache", type=Path, default=common.default_cache_root())
    args = parser.parse_args()
    prepare(args.staging, args.cache)


if __name__ == "__main__":
    main()
