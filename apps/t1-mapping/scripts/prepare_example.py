#!/usr/bin/env python3
"""
Reproducible builder for the pinned CC BY 4.0 3D human T1 mapping example volumes:
1. renal_molli_3t.nii.gz — Philips 3T human renal MOLLI (UKRIN-MAPS, Zenodo 5846750, CC BY 4.0),
   cropped to x=56:200, y=56:200, z=1:4 (144x144x3x8) preserving exact int16 payloads & scl_slope.
2. brain_vfa_spgr.nii.gz + brain_vfa_b1_pct.nii.gz — Siemens Prisma_fit 3T human brain MPM VFA
   (qMRI-BIDS ds-mpm, OSF k4bs5, CC BY 4.0), stacking echo-1 PDw (6°, TR=25 ms, TE=2.3 ms) and
   echo-1 T1w (21°, TR=25 ms, TE=2.3 ms) over x=30:230, y=50:260, z=79:82 (200x210x3x2, 0.8 mm iso)
   alongside the subject's TB1EPI transmit B1+ map (BIDS percent units) trilinearly interpolated in
   world coordinates onto the identical anatomical slab grid.

Usage:
    python3 apps/t1-mapping/scripts/prepare_example.py [--out-dir <dir>]
"""

import argparse
import gzip
import hashlib
import io
import tempfile
import urllib.request
from pathlib import Path

import nibabel as nib
import numpy as np
from scipy.ndimage import map_coordinates

MOLLI_URL = "https://zenodo.org/api/records/5846750/files/01101_WIP_Cor_T1_MOLLI_e1.nii.gz/content"
MOLLI_MD5 = "42c1dc5c49326fdaeae97d0473b83984"

MPM_PDW_URL = "https://osf.io/download/gphjc/"
MPM_PDW_SHA256 = "16775ce71aeb669c5dfdef51ae9185f41fa972506d24fd72e49d8d43aad9f9f7"

MPM_T1W_URL = "https://osf.io/download/607574cff6585f0569615ef3/"
MPM_T1W_SHA256 = "a49d30ea3d7cf4994611cdab4b21f0236111cb58ab0e57ab45f8f7e6b95ee505"

MPM_TB1_URL = "https://osf.io/download/qcg6e/"
MPM_TB1_SHA256 = "4f0b73b5191ffd794028ead682fecea7d0f4a054a89182f564f49c87d4b13074"

EXPECTED_OUTPUT_SHA256 = {
    "renal_molli_3t.nii.gz": "18d6271244a84129a03187374541fbb6786558a9f8faa54e63be5dee158f421e",
    "brain_vfa_spgr.nii.gz": "ff9654b6e97c6690b10c48350873f8d244d2a079b5376c1ffc6874846de7b5da",
    "brain_vfa_b1_pct.nii.gz": "8d59f8f9da6e65d07e19338952e08367917fa27e6420fb68b42cfeb91565b7ab",
}


def hash_file(path: Path, algo: str = "sha256") -> str:
    h = hashlib.new(algo)
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def fetch_verified(url: str, dest: Path, expected_hash: str, algo: str = "sha256") -> Path:
    if not dest.exists():
        req = urllib.request.Request(url, headers={"User-Agent": "neurodesk-webapps/1.0"})
        with urllib.request.urlopen(req, timeout=120) as r:
            dest.write_bytes(r.read())
    got = hash_file(dest, algo)
    if got != expected_hash:
        raise ValueError(f"Checksum mismatch for {dest.name}: expected {algo}:{expected_hash}, got {algo}:{got}")
    return dest


def save_deterministic_nii_gz(img: nib.Nifti1Image, dest: Path) -> None:
    buf = io.BytesIO()
    img.to_file_map({"header": nib.FileHolder(fileobj=buf), "image": nib.FileHolder(fileobj=buf)})
    with dest.open("wb") as f:
        with gzip.GzipFile(filename="", mode="wb", fileobj=f, mtime=0) as gz:
            gz.write(buf.getvalue())


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--out-dir",
        type=Path,
        default=Path(tempfile.gettempdir()) / "t1-mapping-example-build",
        help="Output directory (defaults to $TMPDIR/t1-mapping-example-build).",
    )
    args = parser.parse_args()
    out_dir = args.out_dir
    out_dir.mkdir(parents=True, exist_ok=True)
    cache = Path(tempfile.gettempdir()) / "t1-mapping-src-cache"
    cache.mkdir(parents=True, exist_ok=True)

    molli_src_path = fetch_verified(MOLLI_URL, cache / "01101_WIP_Cor_T1_MOLLI_e1.nii.gz", MOLLI_MD5, algo="md5")
    pdw_src_path = fetch_verified(MPM_PDW_URL, cache / "sub-01_acq-PDw_echo-1_flip-1_mt-off_MPM.nii", MPM_PDW_SHA256)
    t1w_src_path = fetch_verified(MPM_T1W_URL, cache / "sub-01_acq-T1w_echo-1_flip-2_mt-off_MPM.nii", MPM_T1W_SHA256)
    tb1_src_path = fetch_verified(MPM_TB1_URL, cache / "sub-01_TB1map.nii", MPM_TB1_SHA256)

    # 1. Crop UKRIN MOLLI preserving exact int16 payload and scl_slope/scl_inter
    m_src = nib.load(str(molli_src_path))
    x0, x1, y0, y1, z0, z1 = 56, 200, 56, 200, 1, 4
    m_raw = np.asarray(m_src.dataobj.get_unscaled())[x0:x1, y0:y1, z0:z1, :]
    m_aff = m_src.affine.copy()
    m_aff[:3, 3] = m_aff[:3, 3] + m_aff[:3, :3] @ np.array([float(x0), float(y0), float(z0)])
    m_hdr = m_src.header.copy()
    m_hdr.set_data_shape(m_raw.shape)
    m_hdr.set_data_dtype(m_raw.dtype)
    m_hdr.set_slope_inter(m_src.dataobj.slope, m_src.dataobj.inter)
    m_hdr.set_xyzt_units("mm", "sec")
    m_hdr.set_sform(m_aff, code=int(m_src.header["sform_code"]) or 1)
    m_hdr.set_qform(m_aff, code=int(m_src.header["qform_code"]) or 1)
    m_hdr["vox_offset"] = 352.0
    m_out = nib.Nifti1Image(m_raw, m_aff, m_hdr)
    m_out.header.set_slope_inter(m_src.dataobj.slope, m_src.dataobj.inter)
    m_path = out_dir / "renal_molli_3t.nii.gz"
    nib.save(m_out, str(m_path))

    rm = nib.load(str(m_path))
    exp_m = np.asarray(m_src.get_fdata(dtype=np.float64))[x0:x1, y0:y1, z0:z1, :]
    assert float(np.max(np.abs(rm.get_fdata(dtype=np.float64) - exp_m))) == 0.0
    assert np.allclose(rm.affine, m_aff, atol=1e-5)

    # 2. Stack qMRI-BIDS ds-mpm VFA (6° PDw and 21° T1w, identical TR=25 ms, TE=2.3 ms) over hemisphere slab
    pdw_src = nib.load(str(pdw_src_path))
    t1w_src = nib.load(str(t1w_src_path))
    tb1_src = nib.load(str(tb1_src_path))
    assert np.allclose(pdw_src.affine, t1w_src.affine, atol=1e-6)

    vx0, vx1 = 30, 230
    vy0, vy1 = 50, 260
    vz0, vz1 = 79, 82
    v1_raw = np.asarray(pdw_src.dataobj.get_unscaled())[vx0:vx1, vy0:vy1, vz0:vz1]
    v2_raw = np.asarray(t1w_src.dataobj.get_unscaled())[vx0:vx1, vy0:vy1, vz0:vz1]
    v_raw = np.stack([v1_raw, v2_raw], axis=3).astype(np.uint16)

    v_aff = pdw_src.affine.copy()
    v_aff[:3, 3] = (pdw_src.affine @ np.array([float(vx0), float(vy0), float(vz0), 1.0]))[:3]
    v_hdr = nib.Nifti1Header()
    v_hdr.set_data_shape(v_raw.shape)
    v_hdr.set_data_dtype(np.uint16)
    v_hdr.set_xyzt_units("mm", "sec")
    v_hdr.set_sform(v_aff, code=1)
    v_hdr.set_qform(v_aff, code=1)
    v_path = out_dir / "brain_vfa_spgr.nii.gz"
    save_deterministic_nii_gz(nib.Nifti1Image(v_raw, v_aff, v_hdr), v_path)

    rv = nib.load(str(v_path))
    assert float(np.max(np.abs(rv.get_fdata()[:, :, :, 0] - pdw_src.get_fdata()[vx0:vx1, vy0:vy1, vz0:vz1]))) == 0.0
    assert float(np.max(np.abs(rv.get_fdata()[:, :, :, 1] - t1w_src.get_fdata()[vx0:vx1, vy0:vy1, vz0:vz1]))) == 0.0

    # 3. Trilinearly interpolate the subject's smooth 4 mm TB1EPI map (percent units) onto the exact slab grid
    tb1_data = np.asarray(tb1_src.dataobj, dtype=np.float64)
    nx, ny, nz = v1_raw.shape
    ii, jj, kk = np.meshgrid(np.arange(nx), np.arange(ny), np.arange(nz), indexing="ij")
    world_to_tb1 = np.linalg.inv(tb1_src.affine) @ v_aff
    coords = np.stack(
        [
            world_to_tb1[0, 0] * ii + world_to_tb1[0, 1] * jj + world_to_tb1[0, 2] * kk + world_to_tb1[0, 3],
            world_to_tb1[1, 0] * ii + world_to_tb1[1, 1] * jj + world_to_tb1[1, 2] * kk + world_to_tb1[1, 3],
            world_to_tb1[2, 0] * ii + world_to_tb1[2, 1] * jj + world_to_tb1[2, 2] * kk + world_to_tb1[2, 3],
        ],
        axis=0,
    )
    b1_slab = map_coordinates(tb1_data, coords, order=1, mode="nearest").astype(np.float32)
    b_hdr = nib.Nifti1Header()
    b_hdr.set_data_shape(b1_slab.shape)
    b_hdr.set_data_dtype(np.float32)
    b_hdr.set_xyzt_units("mm", "sec")
    b_hdr.set_sform(v_aff, code=1)
    b_hdr.set_qform(v_aff, code=1)
    b_path = out_dir / "brain_vfa_b1_pct.nii.gz"
    save_deterministic_nii_gz(nib.Nifti1Image(b1_slab, v_aff, b_hdr), b_path)

    rb = nib.load(str(b_path))
    assert np.allclose(rb.affine, v_aff, atol=1e-5)

    for p in (m_path, v_path, b_path):
        got = hash_file(p, "sha256")
        expected = EXPECTED_OUTPUT_SHA256.get(p.name)
        if expected is not None and got != expected:
            raise ValueError(f"Output SHA-256 mismatch for {p.name}: expected {expected}, got {got}")
        print(f"{p.name}: {p.stat().st_size} bytes, sha256={got}")


if __name__ == "__main__":
    main()
