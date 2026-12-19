#!/usr/bin/env python3
"""
Reproducible preparation script for b1-b0-mapping pinned Hugging Face example files.

- Example 1 (human-brain-afi): derived from qMRLab b1_afi (OSF csjgx v9, node tmdfu, CC BY 4.0).
  Preserves bit-identical float32 voxel payloads and oblique sform while setting xyzt_units=10 (mm, sec)
  and scrubbing personal name/timestamp from the NIfTI descrip field.
- Example 2 (human-brain-dam): unmodified epseg_60deg.nii.gz & epseg_120deg.nii.gz from qMRLab
  b1_dam multi-slice (OSF kytxw v1, node tmdfu, CC BY 4.0).
- Example 3 (human-brain-b0-narps): unmodified sub-001_phasediff.nii.gz & sub-001_magnitude1.nii.gz
  from OpenNeuro ds001734@1.0.5 (NARPS, CC0).
"""
import gzip
import hashlib
import os
import shutil
import struct
import zipfile
from pathlib import Path

PROBE_DIR = Path(os.environ.get("TMPDIR", "/storage/home/ubuntu/.tmp")) / "b1b0-probe"
OUT_DIR = Path(os.environ.get("TMPDIR", "/storage/home/ubuntu/.tmp")) / "b1b0-upload"

EXPECTED_UPSTREAM = {
    "b1_afi_csjgx_v9.zip": "8762467cc55c340ebabbe4fa4685289ff74e75560e6c8ef58aed78486cdf3a1a",
    "b1_dam_kytxw.zip": "01e362109876c9a67ee9d944825f6d2755a27a532112cb3db0fd8992233d4758",
    "b0_narps/sub-001_phasediff.nii.gz": "bf54aa76a48d59515afc444ad7bf31c8a12381aa16ea3e4a70890efe5b0db01f",
    "b0_narps/sub-001_magnitude1.nii.gz": "fe998b074c9f4c9f9bd79417e9baad7b556080b78092304a1c8c53ca81b23561",
}


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def reheader_nifti_gz(src_gz: Path, dst_gz: Path, new_descrip: bytes, xyzt_units: int = 10):
    """Update NIfTI-1 xyzt_units (byte 123) and descrip (bytes 148..228) without altering voxel bytes or affine."""
    raw = bytearray(gzip.decompress(src_gz.read_bytes()))
    hdr_size = struct.unpack_from("<i", raw, 0)[0]
    assert hdr_size == 348, f"Expected little-endian NIfTI-1 (348), got {hdr_size}"
    vox_offset = int(struct.unpack_from("<f", raw, 108)[0])
    orig_voxels = bytes(raw[vox_offset:])
    # Byte 123 = xyzt_units (10 = mm (2) | sec (8))
    raw[123] = xyzt_units
    # Bytes 148..228 = descrip (80 bytes, NUL-padded)
    padded = new_descrip[:80].ljust(80, b"\x00")
    raw[148:228] = padded
    # Verify voxel bytes are bit-for-bit identical
    assert bytes(raw[vox_offset:]) == orig_voxels
    with open(dst_gz, "wb") as raw_fp:
        with gzip.GzipFile(filename="", mode="wb", fileobj=raw_fp, compresslevel=9, mtime=0) as fp:
            fp.write(raw)


def main():
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    for rel, expected in EXPECTED_UPSTREAM.items():
        p = PROBE_DIR / rel
        got = sha256_file(p)
        if got != expected:
            raise RuntimeError(f"Upstream hash mismatch for {rel}: got {got}, expected {expected}")

    # 1. Re-headered AFI (bit-identical voxels + sform, xyzt_units=10, scrubbed descrip)
    reheader_nifti_gz(
        PROBE_DIR / "b1_afi" / "AFIData1.nii.gz",
        OUT_DIR / "afi_human_brain_tr1.nii.gz",
        b"qMRLab b1_afi (CC BY 4.0); TR1=20ms TR2=100ms FA=60deg",
    )
    reheader_nifti_gz(
        PROBE_DIR / "b1_afi" / "AFIData2.nii.gz",
        OUT_DIR / "afi_human_brain_tr2.nii.gz",
        b"qMRLab b1_afi (CC BY 4.0); TR1=20ms TR2=100ms FA=60deg",
    )

    # 2. Verbatim DAM multi-slice 3D human brain
    shutil.copyfile(PROBE_DIR / "b1_dam_3d" / "epseg_60deg.nii.gz", OUT_DIR / "dam_human_brain_60deg.nii.gz")
    shutil.copyfile(PROBE_DIR / "b1_dam_3d" / "epseg_120deg.nii.gz", OUT_DIR / "dam_human_brain_120deg.nii.gz")

    # 3. Verbatim OpenNeuro ds001734@1.0.5 (NARPS) 3D human brain B0 phasediff + magnitude1
    shutil.copyfile(
        PROBE_DIR / "b0_narps" / "sub-001_phasediff.nii.gz",
        OUT_DIR / "b0_narps_sub001_phasediff.nii.gz",
    )
    shutil.copyfile(
        PROBE_DIR / "b0_narps" / "sub-001_magnitude1.nii.gz",
        OUT_DIR / "b0_narps_sub001_magnitude1.nii.gz",
    )

    readme = """# B1+ & B0 Field Mapping Examples

Three real 3T human brain MRI field-mapping datasets pinned for the Neurodesk `b1-b0-mapping` webapp:

## 1. Human Brain 3D AFI B1+ (`afi_human_brain_tr1.nii.gz`, `afi_human_brain_tr2.nii.gz`)
- **Source:** qMRLab `b1_afi` demo dataset (`https://osf.io/csjgx/download?version=9`, parent OSF project `https://osf.io/tmdfu/`).
- **License:** CC BY 4.0 International (`https://creativecommons.org/licenses/by/4.0/`).
- **Citation:** Karakuzu A, Boudreau M, Duval T, Boshkovski T, Leppert IR, Cabana JF, et al. *qMRLab: Quantitative MRI analysis, under one umbrella.* Journal of Open Source Software. 2020;5(53):2343. doi:10.21105/joss.02343.
- **Acquisition:** 3D slab-selective AFI (`88 x 128 x 32`, `2 x 2 x 5 mm`, `TE/TR1/TR2 = 3.53/20/100 ms`, nominal flip angle `60 deg`).
- **Modifications (per CC BY 4.0):** Float32 voxel payloads and oblique `sform` affines are preserved bit-for-bit; NIfTI-1 `xyzt_units` was set from `0` (unknown) to `10` (`mm`, `s`) to match the documented `2 x 2 x 5 mm` voxel resolution and `descrip` was sanitized to remove the source filename/timestamp.

## 2. Human Brain 3D DAM B1+ (`dam_human_brain_60deg.nii.gz`, `dam_human_brain_120deg.nii.gz`)
- **Source:** qMRLab `b1_dam` multi-slice dataset (`https://osf.io/kytxw/download`, v1, parent OSF project `https://osf.io/tmdfu/`).
- **License:** CC BY 4.0 International.
- **Acquisition:** Multi-slice 3D double-angle EPI (`128 x 128 x 50`, `2.0 x 2.0 x 2.4 mm`, nominal flip angles `60 deg` and `120 deg`, `TR ≈ 4.17 s`). Unmodified verbatim NIfTI files (`epseg_60deg.nii.gz`, `epseg_120deg.nii.gz`).

## 3. Human Brain 3D Dual-Echo B0 (`b0_narps_sub001_phasediff.nii.gz`, `b0_narps_sub001_magnitude1.nii.gz`)
- **Source:** OpenNeuro `ds001734@1.0.5` (NARPS), `sub-001/fmap/sub-001_phasediff.nii.gz` (`versionId=10Ly_GvoYbNDnXKTZpr6J9lHR0grDdQI`) and `sub-001/fmap/sub-001_magnitude1.nii.gz` (`versionId=oxnrfId7LllDTlnLGXgcBRJk9JB29tmM`).
- **License:** CC0 1.0 Universal (`https://creativecommons.org/publicdomain/zero/1.0/`).
- **Citation:** Botvinik-Nezer R, Iwanir R, Holzmeister F, Huber J, Johannesson M, Kirchler M, et al. *fMRI data of mixed gambles from the Neuroimaging Analysis Replication and Prediction Study.* Scientific Data. 2019;6:106. doi:10.1038/s41597-019-0113-7; OpenNeuro doi:10.18112/openneuro.ds001734.v1.0.5.
- **Acquisition:** 3T Siemens dual-echo GRE fieldmap (`106 x 106 x 33`, `2.0 x 2.0 x 4.8 mm`, `TE1 = 4.92 ms`, `TE2 = 7.38 ms`, `deltaTE = 2.46 ms`, Siemens 12-bit signed phase difference). Unmodified verbatim NIfTI files.
"""
    (OUT_DIR / "README.md").write_text(readme, encoding="utf-8")

    print("Prepared upload files in", OUT_DIR)
    for f in sorted(OUT_DIR.iterdir()):
        print(f"  {f.name:36s} {f.stat().st_size:9d} B  sha256={sha256_file(f)}")


if __name__ == "__main__":
    main()
