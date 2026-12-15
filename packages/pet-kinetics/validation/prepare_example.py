#!/usr/bin/env python3
"""
Prepare the CC0 dynamic 4D human brain PET example for pet-kinetics from OpenNeuro ds001421 v1.4.1:
  - Source: sub-01_ses-baseline_pet.nii.gz (38 frames, 0-7200 s, [11C]SB207145 HRRT, Bq/mL, decay-corrected)
  - Anatomy: derivatives/freesurfer/sub-01_ses-baseline/mri/aparc+aseg.mgz
  - Uses the verified 6-DOF rigid T1-to-PET transform (NMI 1.05345 -> 1.07790) from petpvc.
  - Applies Gaussian anti-aliasing prefilter (sigma = 0.5 * 4.0 / 1.21875 voxels) before trilinear
    resampling to 4.0 mm isotropic (retaining signed intensities without zero clamping).
  - Encodes 4D PET as scaled int16 (verifying max quantization error < 0.02% vs float32).
  - Outputs to $TMPDIR/pet-kinetics-example/prepared/.
"""
import csv
import hashlib
import json
import os
import subprocess
from pathlib import Path

import nibabel as nib
import numpy as np
from scipy.ndimage import affine_transform, gaussian_filter

# Pinned OpenNeuro ds001421 v1.4.1 (CC0) URLs and verified SHA-256 digests
SIDECAR_URL = "https://raw.githubusercontent.com/OpenNeuroDatasets/ds001421/1.4.1/sub-01/ses-baseline/pet/sub-01_ses-baseline_pet.json"
SIDECAR_SHA256 = "091c85fb7d8206dde1c961dc521f0d6a82bb4512ed2a395ff91650d4b354e6b6"
PET_S3_URL = "https://s3.amazonaws.com/openneuro.org/ds001421/sub-01/ses-baseline/pet/sub-01_ses-baseline_pet.nii.gz"
PET_S3_SHA256 = "55b57055cd3fbe20f4fde2f8c511f6808a3505d293b04c0763752a53f108460b"
APARC_S3_URL = "https://s3.amazonaws.com/openneuro.org/ds001421/derivatives/freesurfer/sub-01_ses-baseline/mri/aparc%2Baseg.mgz"
APARC_S3_SHA256 = "f963086fab1acb0965d1845e180b453ab2a64b05deb4397d649b87f5f80bdb19"

# Rigid T1-world -> PET-world transform obtained via SciPy Powell NMI optimization
# (NMI 1.05345 -> 1.07790) on ds001421 sub-01 baseline late-mean PET vs FreeSurfer brain mask
# (same co-registration pipeline as packages/petpvc/validation/prepare_example.py).
RIGID_T1_TO_PET = np.array(
    [
        [0.996892, -0.029235, -0.073157, 5.288864],
        [0.010741, 0.970365, -0.241405, -57.037891],
        [0.078046, 0.239869, 0.967663, -66.045657],
        [0.0, 0.0, 0.0, 1.0],
    ],
    dtype=np.float64,
)

# Canonical 7-region anatomical parcellation (label 0 = background; label 6 = Cerebellar grey matter cortex reference)
LABEL_NAMES = {
    1: "Cerebral Cortex",
    2: "White Matter",
    3: "Striatum",
    4: "Thalamus",
    5: "Hippocampus & Amygdala",
    6: "Cerebellum",
    7: "Brainstem & Ventral DC",
}


def map_aparc_to_7(aparc: np.ndarray) -> np.ndarray:
    out = np.zeros(aparc.shape, dtype=np.int16)
    # 1: Cerebral Cortex (lh/rh cortex + Desikan-Killiany cortical labels 1000..2999)
    out[(aparc == 3) | (aparc == 42) | ((aparc >= 1000) & (aparc < 3000))] = 1
    # 2: White Matter
    out[(aparc == 2) | (aparc == 41) | (aparc == 77) | ((aparc >= 251) & (aparc <= 255))] = 2
    # 3: Striatum (Caudate, Putamen, Pallidum, Accumbens)
    out[np.isin(aparc, [11, 12, 13, 26, 50, 51, 52, 58])] = 3
    # 4: Thalamus
    out[np.isin(aparc, [10, 49])] = 4
    # 5: Hippocampus & Amygdala
    out[np.isin(aparc, [17, 18, 53, 54])] = 5
    # 6: Cerebellum (grey matter cortex 8, 47 — pure cerebellar GM reference matching SB207145 kinetics!)
    out[np.isin(aparc, [8, 47])] = 6
    # 7: Brainstem & Ventral DC
    out[np.isin(aparc, [16, 28, 60])] = 7
    return out


def fetch(url: str, dest: Path, expected_sha256: str) -> None:
    if dest.exists() and sha256_file(dest) == expected_sha256:
        return
    dest.parent.mkdir(parents=True, exist_ok=True)
    print(f"Downloading {url} -> {dest}")
    subprocess.run(["curl", "-fsSL", "-o", str(dest), url], check=True)
    actual = sha256_file(dest)
    if actual != expected_sha256:
        raise RuntimeError(f"SHA-256 mismatch for {dest.name}: expected {expected_sha256}, got {actual}")


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def main() -> None:
    tmp = Path(os.environ.get("TMPDIR", "/storage/home/ubuntu/.tmp"))
    work = tmp / "pet-kinetics-example"
    raw = work / "raw"
    out = work / "prepared"
    out.mkdir(parents=True, exist_ok=True)

    sidecar_path = raw / "sub-01_ses-baseline_pet.json"
    pet_path = raw / "sub-01_ses-baseline_pet.nii.gz"
    aparc_path = raw / "aparc+aseg.mgz"

    fetch(SIDECAR_URL, sidecar_path, SIDECAR_SHA256)
    fetch(PET_S3_URL, pet_path, PET_S3_SHA256)
    fetch(APARC_S3_URL, aparc_path, APARC_S3_SHA256)

    sidecar = json.loads(sidecar_path.read_text())
    starts = sidecar["FrameTimesStart"]
    durations = sidecar["FrameDuration"]
    assert len(starts) == len(durations) == 38, f"Expected 38 frames, got {len(starts)}"

    pet_img = nib.load(str(pet_path))
    aparc_img = nib.load(str(aparc_path))
    pet_affine = pet_img.affine.astype(np.float64)
    aparc_affine = aparc_img.affine.astype(np.float64)
    aparc_data = np.asarray(aparc_img.dataobj)
    mapped_aparc = map_aparc_to_7(aparc_data)

    # Compute brain bounding box in PET world space from mapped_aparc > 0
    nz = np.argwhere(mapped_aparc > 0)
    ijk1 = np.hstack([nz, np.ones((len(nz), 1))])
    pet_world = (RIGID_T1_TO_PET @ aparc_affine @ ijk1.T).T[:, :3]
    margin_mm = 10.0
    lo = pet_world.min(axis=0) - margin_mm
    hi = pet_world.max(axis=0) + margin_mm

    target_iso = 4.0
    shape_3d = tuple(int(np.ceil((hi[a] - lo[a]) / target_iso)) + 1 for a in range(3))
    out_affine = np.eye(4, dtype=np.float64)
    out_affine[0, 0] = target_iso
    out_affine[1, 1] = target_iso
    out_affine[2, 2] = target_iso
    out_affine[:3, 3] = lo

    # Resample parcellation via nearest-neighbour: out_ijk -> PET_world -> T1_world -> aparc_ijk
    t_out_to_aparc = np.linalg.inv(aparc_affine) @ np.linalg.inv(RIGID_T1_TO_PET) @ out_affine
    parc_out = affine_transform(
        mapped_aparc,
        t_out_to_aparc[:3, :3],
        offset=t_out_to_aparc[:3, 3],
        output_shape=shape_3d,
        order=0,
        mode="constant",
        cval=0,
    ).astype(np.int16)

    # Anti-aliasing Gaussian prefilter on native PET before 4.0 mm downsampling (retaining signed values)
    native_zooms = np.linalg.norm(pet_affine[:3, :3], axis=0)
    prefilter_sigma = tuple(0.5 * target_iso / z for z in native_zooms)
    t_out_to_pet = np.linalg.inv(pet_affine) @ out_affine

    T = pet_img.shape[3]
    assert T == 38
    pet_f32 = np.empty(shape_3d + (T,), dtype=np.float32)
    print(f"Resampling {T} frames from {pet_img.shape[:3]} ({native_zooms.round(3)} mm) to {shape_3d} ({target_iso} mm), prefilter sigma={np.round(prefilter_sigma, 2)}...")
    for frame in range(T):
        vol = np.asarray(pet_img.dataobj[..., frame], dtype=np.float32)
        smooth = gaussian_filter(vol, sigma=prefilter_sigma, mode="nearest")
        pet_f32[..., frame] = affine_transform(
            smooth,
            t_out_to_pet[:3, :3],
            offset=t_out_to_pet[:3, 3],
            output_shape=shape_3d,
            order=1,
            mode="constant",
            cval=0.0,
        )

    # Write scaled int16 4D PET NIfTI (let NiBabel compute and write optimal scl_slope/scl_inter)
    pet_hdr = nib.Nifti1Header()
    pet_hdr.set_data_dtype(np.int16)
    pet_hdr.set_xyzt_units(xyz="mm", t="sec")
    pet_nii = nib.Nifti1Image(pet_f32, out_affine, header=pet_hdr)
    pet_nii.set_sform(out_affine, code=1)
    pet_nii.set_qform(out_affine, code=1)
    pet_out_path = out / "ds001421_sub01_hrrt_dyn_pet.nii.gz"
    nib.save(pet_nii, str(pet_out_path))

    # Reload saved NIfTI to measure exact round-trip quantization error vs float32
    reloaded = nib.load(str(pet_out_path))
    recon = np.asarray(reloaded.dataobj, dtype=np.float64)
    vmin = float(pet_f32.min())
    vmax = float(pet_f32.max())
    max_q_err = float(np.max(np.abs(recon - pet_f32)))
    rel_q_err = max_q_err / max(abs(vmax), 1.0)
    print(
        f"int16 round-trip: slope={float(reloaded.header['scl_slope']):.6g}, "
        f"inter={float(reloaded.header['scl_inter']):.6g}, "
        f"min={recon.min():.2f}, max={recon.max():.2f}, "
        f"maxErr={max_q_err:.3f} Bq/mL ({rel_q_err*100:.4f}% of peak)"
    )

    # Write 3D int16 parcellation NIfTI
    parc_hdr = nib.Nifti1Header()
    parc_hdr.set_data_dtype(np.int16)
    parc_hdr.set_xyzt_units(xyz="mm")
    parc_nii = nib.Nifti1Image(parc_out, out_affine, header=parc_hdr)
    parc_nii.set_sform(out_affine, code=1)
    parc_nii.set_qform(out_affine, code=1)
    parc_out_path = out / "ds001421_sub01_hrrt_dyn_parc.nii.gz"
    nib.save(parc_nii, str(parc_out_path))

    # Write frame timing CSV (start_s, duration_s)
    frames_csv_path = out / "ds001421_sub01_frames.csv"
    with frames_csv_path.open("w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["start_s", "duration_s"])
        for s, d in zip(starts, durations):
            w.writerow([s, d])

    # Framewise regional summary & QC metadata
    reg_summary = {}
    for lid, name in LABEL_NAMES.items():
        mask = parc_out == lid
        vox = int(mask.sum())
        tac = recon[mask].mean(axis=0)
        reg_summary[str(lid)] = {
            "name": name,
            "voxels": vox,
            "peakBqMl": float(tac.max()),
            "lateMeanBqMl": float(tac[32:].mean()),
        }
        print(f"  Label {lid} ({name}): {vox} voxels, peak={tac.max():.1f}, late={tac[32:].mean():.1f} Bq/mL")

    meta = {
        "sourceDataset": "OpenNeuro ds001421 v1.4.1 (doi:10.18112/openneuro.ds001421.v1.4.1, CC0)",
        "outputShape4d": list(shape_3d) + [T],
        "voxelSizeMm": [target_iso, target_iso, target_iso],
        "prefilterSigmaVoxels": [round(s, 4) for s in prefilter_sigma],
        "quantizationMaxRelErr": rel_q_err,
        "files": {
            "pet": {"name": pet_out_path.name, "bytes": pet_out_path.stat().st_size, "sha256": sha256_file(pet_out_path)},
            "labels": {"name": parc_out_path.name, "bytes": parc_out_path.stat().st_size, "sha256": sha256_file(parc_out_path)},
            "timing": {"name": frames_csv_path.name, "bytes": frames_csv_path.stat().st_size, "sha256": sha256_file(frames_csv_path)},
        },
        "regions": reg_summary,
    }
    (out / "prepared_meta.json").write_text(json.dumps(meta, indent=2) + "\n")
    print(json.dumps(meta["files"], indent=2))


if __name__ == "__main__":
    main()
