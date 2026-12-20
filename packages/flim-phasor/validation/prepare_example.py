#!/usr/bin/env python3
"""Deterministically prepare the pinned FLIM Phasor example assets for Hugging Face.

Reads the verified upstream CC BY 4.0 datasets:
  1. FLUTE (Zenodo 10.5281/zenodo.8046636, Gottlieb et al., Biol. Imaging 2023):
     - Embryo.tif (56 x 512 x 512 uint16, 80 MHz, 0.223 ns bins)
       -> 2x2 lossless photon-summed binning to 56 x 256 x 256 uint16 DEFLATE TIFF
          preserving all 31,348,436 photons exactly.
     - Fluorescein_Embryo.tif (56 x 512 x 512 uint16, tau_ref = 4.0 ns)
       -> 8x8 lossless photon-summed binning to 56 x 64 x 64 uint16 DEFLATE TIFF
          preserving all 5,342,209 photons and the exact 56-bin global IRF histogram.
  2. LFD Workshop (Zenodo 10.5281/zenodo.8411056, Digman & Gratton):
     - CFP and CFP-YFp.ref (1,310,720 B, 5 x 256 x 256 float32, 80 MHz)
       -> copied byte-for-byte unmodified as cfp_and_cfp_yfp.ref.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
from pathlib import Path

import numpy as np
import tifffile

UPSTREAM_MD5 = {
    "Embryo.tif": "203cb53d8a39754677612c62f9961a29",
    "Fluorescein.tif": "c396be1ef485a5bad3db468c1cac8301",
    "CFP_and_CFP_YFP.ref": "806468dda04407ffeea4c3b0c5983cc9",
}


def md5_file(path: Path) -> str:
    h = hashlib.md5()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def write_deterministic_deflate_tiff(path: Path, data: np.ndarray, description: str) -> None:
    """Write a deterministic multi-page uint16 DEFLATE TIFF without variable timestamps."""
    tifffile.imwrite(
        str(path),
        np.ascontiguousarray(data, dtype=np.uint16),
        compression="deflate",
        compressionargs={"level": 6},
        photometric="minisblack",
        software="neurodesk-flim-phasor-prepare",
        description=description,
        metadata=None,
    )


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--data-dir", required=True, help="Directory with raw Zenodo files")
    parser.add_argument("--out-dir", required=True, help="Output directory for prepared HF assets")
    args = parser.parse_args()

    data_dir = Path(args.data_dir)
    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    # Support either Fluorescein.tif or Fluorescein_Embryo.tif (identical bytes & MD5)
    embryo_src = data_dir / "Embryo.tif"
    fluor_src = data_dir / "Fluorescein_Embryo.tif"
    if not fluor_src.exists():
        fluor_src = data_dir / "Fluorescein.tif"
    cfp_src = data_dir / "CFP_and_CFP_YFP.ref"
    if not cfp_src.exists():
        cfp_src = data_dir / "CFP and CFP-YFp.ref"

    for label, src, expected in [
        ("Embryo.tif", embryo_src, UPSTREAM_MD5["Embryo.tif"]),
        ("Fluorescein.tif", fluor_src, UPSTREAM_MD5["Fluorescein.tif"]),
        ("CFP_and_CFP_YFP.ref", cfp_src, UPSTREAM_MD5["CFP_and_CFP_YFP.ref"]),
    ]:
        actual = md5_file(src)
        if actual != expected:
            raise SystemExit(f"MD5 mismatch for {label}: expected {expected}, got {actual}")

    embryo = tifffile.imread(str(embryo_src))
    if embryo.shape != (56, 512, 512) or embryo.dtype != np.uint16:
        raise SystemExit(f"Unexpected Embryo.tif shape/dtype: {embryo.shape} {embryo.dtype}")
    embryo_2x2_u32 = embryo.reshape(56, 256, 2, 256, 2).sum(axis=(2, 4), dtype=np.uint32)
    if int(embryo_2x2_u32.max()) > 65535:
        raise SystemExit("Uint16 overflow during 2x2 binning of Embryo.tif")
    assert int(embryo_2x2_u32.sum()) == int(embryo.sum(dtype=np.uint64)) == 31348436
    embryo_out = out_dir / "embryo_tcspc_256.tif"
    write_deterministic_deflate_tiff(
        embryo_out,
        embryo_2x2_u32.astype(np.uint16),
        "TCSPC FLIM decay stack (56 bins, 80 MHz, 2x2 photon-summed from FLUTE Embryo.tif, CC BY 4.0, DOI 10.5281/zenodo.8046636)",
    )

    fluor = tifffile.imread(str(fluor_src))
    if fluor.shape != (56, 512, 512) or fluor.dtype != np.uint16:
        raise SystemExit(f"Unexpected Fluorescein shape/dtype: {fluor.shape} {fluor.dtype}")
    fluor_8x8_u32 = fluor.reshape(56, 64, 8, 64, 8).sum(axis=(2, 4), dtype=np.uint32)
    if int(fluor_8x8_u32.max()) > 65535:
        raise SystemExit("Uint16 overflow during 8x8 binning of Fluorescein.tif")
    assert int(fluor_8x8_u32.sum()) == int(fluor.sum(dtype=np.uint64)) == 5342209
    assert np.array_equal(
        fluor_8x8_u32.sum(axis=(1, 2), dtype=np.uint64),
        fluor.sum(axis=(1, 2), dtype=np.uint64),
    )
    fluor_out = out_dir / "fluorescein_ref_64.tif"
    write_deterministic_deflate_tiff(
        fluor_out,
        fluor_8x8_u32.astype(np.uint16),
        "Fluorescein IRF calibration decay stack (56 bins, 80 MHz, tau_ref=4.0 ns, 8x8 photon-summed from FLUTE Fluorescein_Embryo.tif, CC BY 4.0, DOI 10.5281/zenodo.8046636)",
    )

    cfp_out = out_dir / "cfp_and_cfp_yfp.ref"
    shutil.copyfile(cfp_src, cfp_out)

    provenance_md = """# FLIM Phasor Example Datasets — Provenance & Attribution

All example datasets mirrored in this folder are derived from openly licensed **CC BY 4.0** repositories.

## 1. Zebrafish Embryo TCSPC & Fluorescein IRF Reference
- **Files:** `embryo_tcspc_256.tif`, `fluorescein_ref_64.tif`
- **Source:** Gottlieb, D., Asadipour, B., Kostina, P., Ung, T. P. L., & Stringari, C. (2023). *FLUTE: a Python GUI for interactive phasor analysis of FLIM data.* Biological Imaging, 3:e21. DOI: `10.1017/S2633903X23000211`.
- **Upstream Dataset:** Zenodo record [`10.5281/zenodo.8046636`](https://doi.org/10.5281/zenodo.8046636) (`Embryo.tif`, MD5 `203cb53d8a39754677612c62f9961a29`; `Fluorescein_Embryo.tif`, MD5 `c396be1ef485a5bad3db468c1cac8301`).
- **License:** Creative Commons Attribution 4.0 International (**CC BY 4.0**).
- **Modifications (per CC BY 4.0):**
  - `embryo_tcspc_256.tif`: deterministic 2×2 spatial photon-summed binning of `Embryo.tif` (56 × 512 × 512 → 56 × 256 × 256 uint16, DEFLATE-compressed), preserving all 31,348,436 photon counts without overflow (max bin count 625).
  - `fluorescein_ref_64.tif`: deterministic 8×8 spatial photon-summed binning of `Fluorescein_Embryo.tif` (56 × 512 × 512 → 56 × 64 × 64 uint16, DEFLATE-compressed), preserving all 5,342,209 photon counts and the exact 56-bin global IRF decay histogram (bit-for-bit identical global IRF calibration phasor).
- **Acquisition parameters:** 56 temporal bins, 80 MHz laser repetition rate, Fluorescein standard lifetime τ_ref = 4.0 ns.

## 2. Fixed CFP / CFP-YFP FRET (SimFCS Referenced FLIM)
- **File:** `cfp_and_cfp_yfp.ref`
- **Source:** Digman, M., & Gratton, E. *LFD Workshop data files* (Laboratory for Fluorescence Dynamics, UC Irvine). Featured in PhasorPy `phasorpy_fret_efficiency.py`.
- **Upstream Dataset:** Zenodo record [`10.5281/zenodo.8411056`](https://doi.org/10.5281/zenodo.8411056) (`CFP and CFP-YFp.ref`, 1,310,720 bytes, MD5 `806468dda04407ffeea4c3b0c5983cc9`).
- **License:** Creative Commons Attribution 4.0 International (**CC BY 4.0**).
- **Modifications:** None — mirrored byte-for-byte unmodified (renamed to lowercase ASCII without spaces for portable URLs).
- **Acquisition parameters:** Fixed cells expressing CFP donor-only and CFP-YFP FRET constructs, acquired on a Lambert frequency-domain FLIM instrument at 80 MHz modulation frequency (256 × 256, harmonic 1 populated; harmonic 2 modulation is zero in this file).
"""
    (out_dir / "PROVENANCE.md").write_text(provenance_md, encoding="utf-8")

    summary = {}
    for p in sorted(out_dir.iterdir()):
        if p.is_file():
            summary[p.name] = {"bytes": p.stat().st_size, "sha256": sha256_file(p)}
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
