#!/usr/bin/env python3
"""
Deterministic preparation of the two CC BY 4.0 Cartilage T1rho example datasets
from Pala, Paajanen et al. (Magnetic Resonance in Medicine 2024; 92(5):2127-2139,
DOI: 10.1002/mrm.30206; Zenodo record 10533668, CC BY 4.0).

Outputs (written to --output-dir):
  1. human_femoral_cartilage_t1rho_500hz.nii.gz  (192 x 192 x 1 x 7, float32)
     human_femoral_cartilage_mask.nii.gz         (192 x 192 x 1, uint8: 1=Plug A, 2=Plug B)
     Source: s_20221221_BK04_R2_1_and_BK04_R2_2_01_CSkspaceData_Ref_nc.mat
     Frames 14:21 (500 Hz spin-lock amplitude, TSL = [0, 4, 8, 16, 32, 64, 128] ms).
     Both plugs are classified as Intact human femoral condyle cartilage (ex vivo, 9.4 T).

  2. human_tibial_cartilage_t1rho_200hz.nii.gz   (192 x 192 x 1 x 7, float32)
     human_tibial_cartilage_mask.nii.gz          (192 x 192 x 1, uint8: 1=Plug A, 2=Plug B)
     Source: s_20230116_BK04_R6_8_and_BK04_R6_13_01_CSkspaceData_Ref_nc.mat
     Frames 0:7 (200 Hz spin-lock amplitude, TSL = [0, 4, 8, 16, 32, 64, 128] ms).
     Paired human tibial plateau cartilage plugs from donor BK04 (one spontaneous OA,
     one intact; neutral Plug A / Plug B labels).

Note on raw vs reconstructed frame indexing:
  The raw 9.4 T acquisition records 31 preparations (1 shared TSL = 0 ms frame plus
  5 spin-lock amplitudes [200, 300, 500, 800, 1200 Hz] x 6 non-zero TSLs [4, 8, 16,
  32, 64, 128] ms; pw_mlev minus 0.6 ms tip-pulse duration). The reconstructed MAT
  arrays repeat the common TSL = 0 ms frame at the start of each 7-frame SLA block,
  yielding 35 frames (200 Hz = frames 0..6, 300 Hz = 7..13, 500 Hz = 14..20,
  800 Hz = 21..27, 1200 Hz = 28..34).
"""

import argparse
import gzip
import hashlib
import io
import os
import shutil
import urllib.request
import zipfile
import h5py
import nibabel as nib
import numpy as np
from scipy.ndimage import label

ZENODO_ZIP_URL = "https://zenodo.org/api/records/10533668/files/Open_data_and_files.zip/content"
FOV_MM = 14.0
MATRIX = 192
VOXEL_XY_MM = FOV_MM / MATRIX  # 0.0729166667 mm from procpar lro=lpe=1.4 cm
SLICE_THK_MM = 1.0  # from procpar thk=1.0 mm

SPECS = [
    {
        "zip_member": "Open_data_and_files/Data/CS Reconstructed Data/CS_data_NewTestsReference/s_20221221_BK04_R2_1_and_BK04_R2_2_01_CSkspaceData_Ref_nc.mat",
        "local_name": "s_20221221_BK04_R2_1_and_BK04_R2_2_01_CSkspaceData_Ref_nc.mat",
        "expected_src_sha256": "44ed61e366e3a8d6c83d4e0a7de46ffbb1009e32274e2d05304fec12ca1ea7ff",
        "frame_start": 14,
        "frame_end": 21,
        "sla_hz": 500,
        "scan_out": "human_femoral_cartilage_t1rho_500hz.nii.gz",
        "mask_out": "human_femoral_cartilage_mask.nii.gz",
        "description": "Intact human femoral cartilage plugs (BK04 R2 1 & BK04 R2 2), 9.4 T CW-T1rho at 500 Hz",
    },
    {
        "zip_member": "Open_data_and_files/Data/CS Reconstructed Data/CS_data_NewTestsReference/s_20230116_BK04_R6_8_and_BK04_R6_13_01_CSkspaceData_Ref_nc.mat",
        "local_name": "oa_s_20230116_BK04_R6_8_and_BK04_R6_13_01_CSkspaceData_Ref_nc.mat",
        "expected_src_sha256": "c40a9c7fd48267a3097b08818d2a008546e35a06f3ad70bb8263bd677decf719",
        "frame_start": 0,
        "frame_end": 7,
        "sla_hz": 200,
        "scan_out": "human_tibial_cartilage_t1rho_200hz.nii.gz",
        "mask_out": "human_tibial_cartilage_mask.nii.gz",
        "description": "Paired human tibial cartilage plugs (BK04 R6 8 OA & BK04 R6 13 Intact), 9.4 T CW-T1rho at 200 Hz",
    },
]


class RangeFile:
    def __init__(self, url):
        self.url = url
        req = urllib.request.Request(url, method="HEAD", headers={"User-Agent": "neurodesk-prepare/1.0"})
        with urllib.request.urlopen(req, timeout=30) as r:
            self.size = int(r.headers["Content-Length"])
        self.pos = 0

    def seek(self, offset, whence=0):
        if whence == 0:
            self.pos = offset
        elif whence == 1:
            self.pos += offset
        elif whence == 2:
            self.pos = self.size + offset
        return self.pos

    def tell(self):
        return self.pos

    def seekable(self):
        return True

    def read(self, n=-1):
        end = self.size - 1 if n < 0 else min(self.size - 1, self.pos + n - 1)
        if self.pos > end:
            return b""
        req = urllib.request.Request(
            self.url,
            headers={"Range": f"bytes={self.pos}-{end}", "User-Agent": "neurodesk-prepare/1.0"},
        )
        with urllib.request.urlopen(req, timeout=60) as r:
            data = r.read()
        self.pos += len(data)
        return data


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def save_deterministic_nii_gz(img, out_path):
    buf = io.BytesIO()
    img.to_file_map({"image": nib.FileHolder(fileobj=buf)})
    raw_bytes = buf.getvalue()
    with open(out_path, "wb") as f_raw:
        with gzip.GzipFile(filename="", mode="wb", fileobj=f_raw, compresslevel=9, mtime=0) as gz:
            gz.write(raw_bytes)


def make_nifti(arr, affine, dtype):
    hdr = nib.Nifti1Header()
    hdr.set_data_dtype(dtype)
    hdr.set_xyzt_units(xyz="mm", t="msec")
    img = nib.Nifti1Image(arr.astype(dtype, copy=False), affine, header=hdr)
    img.set_qform(affine, code=1)
    img.set_sform(affine, code=1)
    return img


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--cache-dir", default=None, help="Optional directory containing cached .mat files")
    parser.add_argument("--output-dir", required=True, help="Output directory for prepared NIfTI files")
    args = parser.parse_args()

    os.makedirs(args.output_dir, exist_ok=True)
    affine = np.diag([VOXEL_XY_MM, VOXEL_XY_MM, SLICE_THK_MM, 1.0]).astype(np.float64)

    zf = None
    manifest_rows = []
    try:
        for spec in SPECS:
            mat_path = None
            if args.cache_dir:
                for cand in (spec["local_name"], os.path.basename(spec["zip_member"])):
                    p = os.path.join(args.cache_dir, cand)
                    if os.path.exists(p):
                        mat_path = p
                        break
            if mat_path is None:
                if zf is None:
                    zf = zipfile.ZipFile(RangeFile(ZENODO_ZIP_URL))
                mat_path = os.path.join(args.output_dir, "_tmp_" + os.path.basename(spec["zip_member"]))
                with open(mat_path, "wb") as f_out:
                    f_out.write(zf.read(spec["zip_member"]))

            src_sha = sha256_file(mat_path)
            assert src_sha == spec["expected_src_sha256"], (
                f"Source MAT checksum mismatch for {spec['zip_member']}: "
                f"got {src_sha}, expected {spec['expected_src_sha256']}"
            )
            with h5py.File(mat_path, "r") as hf:
                raw = hf["images"][:]
                mag = np.abs(raw["real"].astype(np.float64) + 1j * raw["imag"].astype(np.float64))
                h5mask = hf["mask"][:, :, 0] > 0

            frames = mag[:, :, spec["frame_start"] : spec["frame_end"]].astype(np.float32)
            # Shape: (192, 192, 1, 7)
            vol4d = frames[:, :, np.newaxis, :]
            cc, ncc = label(h5mask)
            assert ncc == 2, f"Expected 2 cartilage plug components, got {ncc}"
            mask3d = cc[:, :, np.newaxis].astype(np.uint8)

            scan_path = os.path.join(args.output_dir, spec["scan_out"])
            mask_path = os.path.join(args.output_dir, spec["mask_out"])
            save_deterministic_nii_gz(make_nifti(vol4d, affine, np.float32), scan_path)
            save_deterministic_nii_gz(make_nifti(mask3d, affine, np.uint8), mask_path)

            if mat_path.startswith(os.path.join(args.output_dir, "_tmp_")):
                os.remove(mat_path)

            manifest_rows.append(
                {
                    "desc": spec["description"],
                    "src_member": spec["zip_member"],
                    "src_sha256": src_sha,
                    "sla_hz": spec["sla_hz"],
                    "frames": f"{spec['frame_start']}:{spec['frame_end']}",
                    "scan_out": spec["scan_out"],
                    "scan_size": os.path.getsize(scan_path),
                    "scan_sha256": sha256_file(scan_path),
                    "mask_out": spec["mask_out"],
                    "mask_size": os.path.getsize(mask_path),
                    "mask_sha256": sha256_file(mask_path),
                    "plug_counts": [int((cc == 1).sum()), int((cc == 2).sum())],
                }
            )
            print(
                f"Prepared {spec['scan_out']} ({os.path.getsize(scan_path)} B) + "
                f"{spec['mask_out']} ({os.path.getsize(mask_path)} B), plugs={manifest_rows[-1]['plug_counts']}"
            )
    finally:
        if zf is not None:
            zf.close()

    readme_lines = [
        "# Cartilage T1rho Example Datasets",
        "",
        "Prepared deterministically by `apps/cartilage-t1rho/scripts/prepare_example.py`.",
        "",
        "## License & Source Attribution",
        "",
        "- **License:** Creative Commons Attribution 4.0 International (**CC BY 4.0**)",
        "- **Source Repository:** Zenodo [`10.5281/zenodo.10533668`](https://doi.org/10.5281/zenodo.10533668)",
        "- **Publication:** Pala S, Paajanen A, Ristaniemi A, Nippolainen E, Afara IO, Nykänen O, Nissi MJ.",
        "  *Measurement of T1ρ dispersion with compressed sensing and magnetization prepared radial bSSFP in spontaneous human osteoarthritis.*",
        "  Magnetic Resonance in Medicine. 2024;92(5):2127-2139. DOI: [`10.1002/mrm.30206`](https://doi.org/10.1002/mrm.30206).",
        "",
        "## Conversion Provenance",
        "",
        "- **Spin-lock times (TSL):** `[0, 4, 8, 16, 32, 64, 128]` ms (`pw_mlev` minus 0.6 ms tip-pulse duration from Varian `procpar`).",
        "- **Voxel spacing:** `0.07291667 × 0.07291667 × 1.0` mm (`lro = lpe = 14 mm / 192`, `thk = 1.0 mm`).",
        "- **Signal conversion:** Magnitude `abs(real + 1j * imag)` saved as `float32` NIfTI-1; connected components of the upstream cartilage `mask` saved as `uint8` (`1 = Plug A`, `2 = Plug B`, neutral ordering).",
        "",
        "## Files & Checksums",
        "",
    ]
    for row in manifest_rows:
        readme_lines.extend(
            [
                f"### {row['desc']}",
                f"- Source MAT (`{row['src_member']}`, frames `{row['frames']}`, `{row['sla_hz']} Hz` SLA): SHA-256 `{row['src_sha256']}`",
                f"- `{row['scan_out']}` ({row['scan_size']} B): SHA-256 `{row['scan_sha256']}`",
                f"- `{row['mask_out']}` ({row['mask_size']} B, plug voxel counts `{row['plug_counts']}`): SHA-256 `{row['mask_sha256']}`",
                "",
            ]
        )

    with open(os.path.join(args.output_dir, "README.md"), "w", encoding="utf-8") as f:
        f.write("\n".join(readme_lines))
    print("Wrote README.md")


if __name__ == "__main__":
    main()
