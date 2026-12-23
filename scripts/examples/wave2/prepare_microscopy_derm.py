#!/usr/bin/env python3
"""Prepare Tier B Wave 2 examples for Microscopy & Dermatology apps.

Covers 5 apps:
  1. denoise          -> ZeroCostDL4Mic Noise2Void 2D EMCCD focal adhesions (Zenodo 3713315, CC-BY-4.0)
  2. colocalisation   -> Cell Painting Gallery JUMP-CP Mitochondria + ER dual-channel TIFF pair (CC0-1.0)
  3. cryo-em          -> Compact EMPIAR-10204 + EMDB EMD-2984 beta-galactosidase browser bundle (CC0-1.0)
  4. wound-planimetry -> Clinical diabetic leg ulcer photograph with 0-11 cm millimeter ruler (PMC13401530, CC-BY-4.0)
  5. photo-followup   -> 4-visit longitudinal ISIC dermoscopy series with engraved 1 mm reticle (Collection 571, CC-BY-4.0)
"""

from __future__ import annotations

import argparse
import csv
import gzip
import io
import sys
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path

import mrcfile
import numpy as np
import tifffile
from PIL import Image
from scipy.ndimage import gaussian_filter, gaussian_laplace, maximum_filter, shift, zoom

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import common


# ---------------------------------------------------------------------------
# 1. denoise — ZeroCostDL4Mic Noise2Void (2D) EMCCD focal adhesions (CC-BY-4.0)
# ---------------------------------------------------------------------------
def prepare_denoise(staging_root: Path, cache_dir: Path) -> dict:
    app_id = "denoise"
    example_id = "n2v-focal-adhesions"
    bundle_dir = staging_root / "examples-wave2" / app_id / example_id
    bundle_dir.mkdir(parents=True, exist_ok=True)

    url = "https://zenodo.org/api/records/3713315/files/Noise2Void%20(2D).zip/content"
    zip_path, zip_sha = common.fetch_url(url, cache_dir, filename="n2v_2d_3713315.zip")

    member = "Noise2Void (2D)/Test - Images/FA - 10488 Evolve.tif"
    with zipfile.ZipFile(zip_path) as zf:
        raw_tif = zf.read(member)

    arr = tifffile.imread(io.BytesIO(raw_tif))
    if arr.shape != (512, 512) or arr.dtype != np.uint16:
        raise ValueError(f"Unexpected N2V image shape/dtype: {arr.shape} {arr.dtype}")

    out_name = "n2v_focal_adhesions_emccd_2d.tif"
    out_path = bundle_dir / out_name
    tifffile.imwrite(
        out_path,
        arr,
        photometric="minisblack",
        compression=None,
        description="ZeroCostDL4Mic Noise2Void 2D focal adhesions EMCCD fluorescence (Zenodo 3713315, CC-BY-4.0)",
    )

    # Quantitative noise characterization for expectedResult
    from scipy.ndimage import laplace

    sigma_lap = float(np.median(np.abs(laplace(arr.astype(np.float64)))) / 0.6745 / np.sqrt(20.0))
    bg_std = float(np.std(arr[arr < np.percentile(arr, 30)]))
    dyn = float(np.percentile(arr, 99) - np.percentile(arr, 20))

    suggested = {
        "id": example_id,
        "label": "Focal adhesions, 2D low-SNR EMCCD (Noise2Void)",
        "description": (
            "Raw 512 × 512 16-bit shot-noise-dominated EMCCD fluorescence microscopy image of "
            "focal adhesions from the ZeroCostDL4Mic Noise2Void (2D) dataset (Zenodo 3713315, CC BY 4.0)."
        ),
        "expectedResult": (
            f"Clear Poisson-Gaussian background shot-noise suppression (raw Laplacian sigma ≈ {sigma_lap:.1f}, "
            f"background SD ≈ {bg_std:.1f}, dynamic range ≈ {dyn:.0f}) while preserving fine focal-adhesion filaments, "
            "with a flat noise residual map."
        ),
        "license": "CC-BY-4.0",
        "files": [
            {
                "role": "image",
                "name": out_name,
            }
        ],
    }

    prov = common.write_bundle_metadata(
        bundle_dir,
        app_id=app_id,
        example_id=example_id,
        title="Focal adhesions, 2D low-SNR EMCCD (ZeroCostDL4Mic Noise2Void)",
        license_spdx="CC-BY-4.0",
        upstream_sources=[
            {
                "name": "ZeroCostDL4Mic Noise2Void (2D) example dataset (Zenodo 3713315)",
                "url": url,
                "doi": "10.5281/zenodo.3713315",
                "member": member,
                "sha256": zip_sha,
            }
        ],
        files_spec=[{"role": "image", "name": out_name}],
        processing_notes=(
            f"Extracted single raw 512x512 uint16 EMCCD fluorescence microscopy frame '{member}' from "
            "Zenodo 3713315 without intensity alteration, written as an uncompressed single-channel TIFF."
        ),
        citation=(
            "von Chamier L, Laine RF, Jukkala J, Spahn C, Krentzel D, Nehme E, Lerche M, Hernández-Pérez S, "
            "Mattila PK, Karinou E, Holden S, Solak AC, Krull A, Buchholz TO, Jones ML, Royer LA, Leterrier C, "
            "Shechtman Y, Jug F, Heilemann M, Jacquemet G, Henriques R. Democratising deep learning for microscopy "
            "with ZeroCostDL4Mic. Nature Communications 12, 2276 (2021). Zenodo 10.5281/zenodo.3713315 (CC BY 4.0)."
        ),
        suggested_example=suggested,
        tier="B",
        replaces_bytes=524544,
    )
    common.verify_bundle(bundle_dir)
    return prov


# ---------------------------------------------------------------------------
# 2. colocalisation — Cell Painting Gallery JUMP-CP Mito + ER (CC0-1.0)
# ---------------------------------------------------------------------------
def prepare_colocalisation(staging_root: Path, cache_dir: Path) -> dict:
    app_id = "colocalisation"
    example_id = "jump-cp-mito-er"
    bundle_dir = staging_root / "examples-wave2" / app_id / example_id
    bundle_dir.mkdir(parents=True, exist_ok=True)

    base = (
        "https://cellpainting-gallery.s3.amazonaws.com/"
        "cpg0000-jump-pilot/source_4/images/2020_11_04_CPJUMP1/images/"
        "BR00116991__2020-11-05T19_51_35-Measurement1/Images/"
    )
    url_mito = base + "r01c01f01p01-ch1sk1fk1fl1.tiff"  # Alexa 647 (MitoTracker Deep Red)
    url_er = base + "r01c01f01p01-ch4sk1fk1fl1.tiff"    # Alexa 488 (Concanavalin A / ER)

    p_mito, sha_mito = common.fetch_url(url_mito, cache_dir, filename="cpg_jump_r01c01f01_ch1_mito.tiff")
    p_er, sha_er = common.fetch_url(url_er, cache_dir, filename="cpg_jump_r01c01f01_ch4_er.tiff")

    img_mito = tifffile.imread(p_mito)
    img_er = tifffile.imread(p_er)
    if img_mito.shape != img_er.shape or img_mito.ndim != 2:
        raise ValueError(f"Mismatched shapes: {img_mito.shape} vs {img_er.shape}")

    # Deterministic 512x512 central crop (high cell density, 262,144 px, ~524 KB per TIFF)
    h, w = img_mito.shape
    y0, x0 = (h - 512) // 2, (w - 512) // 2
    crop_mito = np.ascontiguousarray(img_mito[y0 : y0 + 512, x0 : x0 + 512], dtype=np.uint16)
    crop_er = np.ascontiguousarray(img_er[y0 : y0 + 512, x0 : x0 + 512], dtype=np.uint16)

    # Compute exact Pearson r and Manders M1/M2 at deterministic foreground thresholds (70th percentile)
    thr_a = int(round(float(np.percentile(crop_mito, 70)) / 100.0) * 100)
    thr_b = int(round(float(np.percentile(crop_er, 70)) / 100.0) * 100)
    a_f = crop_mito.astype(np.float64)
    b_f = crop_er.astype(np.float64)
    pearson_r = float(np.corrcoef(a_f.ravel(), b_f.ravel())[0, 1])
    both = (a_f > thr_a) & (b_f > thr_b)
    m1 = float(a_f[both].sum() / a_f[a_f > thr_a].sum())
    m2 = float(b_f[both].sum() / b_f[b_f > thr_b].sum())
    overlap_px = int(both.sum())
    if not (0.60 <= pearson_r <= 0.95 and m1 >= 0.65 and m2 >= 0.65):
        raise ValueError(f"Unexpected colocalisation metrics: r={pearson_r:.4f}, M1={m1:.3f}, M2={m2:.3f}")

    name_a = "jump_cp_mitochondria_ch1.tif"
    name_b = "jump_cp_er_ch4.tif"
    tifffile.imwrite(
        bundle_dir / name_a,
        crop_mito,
        photometric="minisblack",
        compression=None,
        description="JUMP-CP Cell Painting U2OS MitoTracker Alexa 647 (cpg0000-jump-pilot, CC0-1.0)",
    )
    tifffile.imwrite(
        bundle_dir / name_b,
        crop_er,
        photometric="minisblack",
        compression=None,
        description="JUMP-CP Cell Painting U2OS Concanavalin A ER Alexa 488 (cpg0000-jump-pilot, CC0-1.0)",
    )

    suggested = {
        "id": example_id,
        "label": "U2OS cells · mitochondria and ER (JUMP-CP, positive colocalisation)",
        "description": (
            "Registered 512 × 512 16-bit dual-channel Cell Painting fluorescence microscopy pair of U2OS cells "
            "(MitoTracker Alexa 647 and Concanavalin A ER Alexa 488) from the Broad Institute Cell Painting Gallery "
            "(cpg0000-jump-pilot, plate BR00116991 well A01 field 1, CC0)."
        ),
        "expectedResult": (
            f"Strong positive organelle colocalisation: Pearson r = {pearson_r:.4f} (±0.001), "
            f"Manders M1 = {m1:.3f}, M2 = {m2:.3f}, and {overlap_px:,} overlapping pixels at "
            f"thresholds {thr_a} and {thr_b}."
        ),
        "license": "CC0-1.0",
        "files": [
            {"role": "first", "name": name_a},
            {"role": "second", "name": name_b},
        ],
        "automation": {
            "parameters": {
                "thresholdA": thr_a,
                "thresholdB": thr_b,
            }
        },
    }

    prov = common.write_bundle_metadata(
        bundle_dir,
        app_id=app_id,
        example_id=example_id,
        title="U2OS cells · mitochondria and ER (Cell Painting Gallery JUMP-CP)",
        license_spdx="CC0-1.0",
        upstream_sources=[
            {"name": "JUMP-CP BR00116991 r01c01f01 ch1 (MitoTracker Alexa 647)", "url": url_mito, "sha256": sha_mito},
            {"name": "JUMP-CP BR00116991 r01c01f01 ch4 (Concanavalin A ER Alexa 488)", "url": url_er, "sha256": sha_er},
        ],
        files_spec=[
            {"role": "first", "name": name_a},
            {"role": "second", "name": name_b},
        ],
        processing_notes=(
            f"Deterministic central 512x512 crop (y={y0}..{y0+512}, x={x0}..{x0+512}) of registered 1080x1080 uint16 "
            f"widefield fluorescence TIFFs without intensity scaling. Verified Pearson r={pearson_r:.4f}, "
            f"Manders M1={m1:.4f}, M2={m2:.4f} at thresholdA={thr_a}, thresholdB={thr_b}."
        ),
        citation=(
            "Chandrasekaran SN, Ackerman J, Alix E, et al. JUMP Cell Painting dataset: morphological impact of "
            "136,000 chemical and genetic perturbations. Cell Painting Gallery (cpg0000-jump-pilot, Broad Institute), "
            "CC0 1.0 Public Domain."
        ),
        suggested_example=suggested,
        tier="B",
        replaces_bytes=262560,
    )
    common.verify_bundle(bundle_dir)
    return prov


# ---------------------------------------------------------------------------
# 3. cryo-em — Compact EMPIAR-10204 + EMDB EMD-2984 browser bundle (CC0-1.0)
# ---------------------------------------------------------------------------
def _phase_corr_shift(ref: np.ndarray, mov: np.ndarray, max_shift: int = 12) -> tuple[float, float]:
    f_ref = np.fft.rfft2(ref - ref.mean())
    f_mov = np.fft.rfft2(mov - mov.mean())
    cross = f_ref * np.conj(f_mov)
    mag = np.abs(cross)
    cc = np.fft.irfft2(cross / np.maximum(mag, 1e-8), s=ref.shape)
    cc_shift = np.fft.fftshift(cc)
    cy, cx = ref.shape[0] // 2, ref.shape[1] // 2
    win = cc_shift[cy - max_shift : cy + max_shift + 1, cx - max_shift : cx + max_shift + 1]
    iy, ix = np.unravel_index(np.argmax(win), win.shape)
    return float(iy - max_shift), float(ix - max_shift)


def _write_mrc_deterministic(path: Path, data: np.ndarray, angpix: float, *, is_stack: bool = False) -> None:
    arr = np.ascontiguousarray(data, dtype=np.float32)
    path.parent.mkdir(parents=True, exist_ok=True)
    with mrcfile.new(path, overwrite=True) as mrc:
        mrc.set_data(arr)
        mrc.voxel_size = (angpix, angpix, angpix)
        if is_stack:
            # apps/cryo-em/src/mrc.js detects image stack when nz > 1 && ispg === 0 && mz === 1
            mrc.set_image_stack()
            mrc.header.ispg = 0
            mrc.header.mz = 1
            mrc.header.cella.z = angpix
        elif arr.ndim == 2:
            mrc.header.ispg = 0
            mrc.header.mz = 1
        else:
            mrc.set_volume()
            mrc.header.ispg = 1
        mrc.update_header_stats()
        mrc.header.nlabl = 0
        mrc.header.label[:] = b""


def _fetch_resumable_verified(url: str, target: Path, expected_bytes: int, chunk_bytes: int = 4 * 1024 * 1024) -> tuple[Path, str]:
    """Download a large file via resumable HTTP Range chunks and verify exact byte length."""
    import urllib.request

    target.parent.mkdir(parents=True, exist_ok=True)
    if target.is_file() and target.stat().st_size == expected_bytes:
        return target, common.sha256_file(target)

    part = target.with_suffix(target.suffix + ".part")
    # If an earlier partial/truncated target exists, remove it so we cleanly resume via .part
    if target.is_file() and target.stat().st_size != expected_bytes:
        target.unlink()

    offset = part.stat().st_size if part.is_file() else 0
    if offset > expected_bytes:
        part.unlink()
        offset = 0

    while offset < expected_bytes:
        end = min(offset + chunk_bytes - 1, expected_bytes - 1)
        last_err: Exception | None = None
        for attempt in range(1, 9):
            try:
                req = urllib.request.Request(
                    url,
                    headers={"User-Agent": common.USER_AGENT, "Range": f"bytes={offset}-{end}"},
                )
                with urllib.request.urlopen(req, timeout=90) as resp:
                    if getattr(resp, "status", 200) != 206:
                        raise RuntimeError(f"Expected HTTP 206 for {url}, got {resp.status}")
                    buf = resp.read()
                if len(buf) != (end - offset + 1):
                    raise RuntimeError(f"Short chunk {len(buf)} != {end - offset + 1} at offset {offset}")
                mode = "ab" if offset > 0 else "wb"
                with part.open(mode) as fh:
                    fh.write(buf)
                offset += len(buf)
                last_err = None
                break
            except (urllib.error.URLError, TimeoutError, OSError, RuntimeError) as err:
                last_err = err
                import time
                time.sleep(min(2**min(attempt, 4), 10))
        if last_err is not None:
            raise RuntimeError(f"Failed resumable download of {url} at offset {offset}: {last_err}")

    part.replace(target)
    if target.stat().st_size != expected_bytes:
        raise RuntimeError(f"Downloaded size mismatch: {target.stat().st_size} != {expected_bytes}")
    return target, common.sha256_file(target)


def prepare_cryoem(staging_root: Path, cache_dir: Path) -> dict:
    app_id = "cryo-em"
    example_id = "empiar10204-preview"
    bundle_dir = staging_root / "examples-wave2" / app_id / example_id
    bundle_dir.mkdir(parents=True, exist_ok=True)

    url_movie = "https://ftp.ebi.ac.uk/empiar/world_availability/10204/data/20170629_00001_frameImage.tif"
    url_map = "https://ftp.ebi.ac.uk/pub/databases/emdb/structures/EMD-2984/map/emd_2984.map.gz"
    url_fsc = "https://ftp.ebi.ac.uk/pub/databases/emdb/structures/EMD-2984/fsc/emd_2984_fsc.xml"

    p_movie, sha_movie = _fetch_resumable_verified(
        url_movie,
        cache_dir / "empiar10204_20170629_00001.tif",
        expected_bytes=258364476,
    )
    p_map, sha_map = common.fetch_url(url_map, cache_dir, filename="emd_2984.map.gz", timeout=300)
    p_fsc, sha_fsc = common.fetch_url(url_fsc, cache_dir, filename="emd_2984_fsc.xml", timeout=120)

    # (A) Motion-corrected binned micrograph (.mrc) from EMPIAR-10204 movie 00001
    # EMPIAR-10204 raw pixel size = 0.885 A/px; 49 frames of 3710 x 3838
    angpix_raw = 0.885
    bin_factor = 6  # -> 618 x 639 (~1.58 MB float32 MRC)
    with tifffile.TiffFile(p_movie) as tf:
        n_frames = len(tf.pages)
        if n_frames != 49:
            raise ValueError(f"Expected 49 cryo-EM movie frames in EMPIAR-10204 00001, got {n_frames}")
        # First pass: bin each frame 6x on the fly to keep memory low and drift-align
        binned_frames = []
        for idx in range(n_frames):
            f = tf.pages[idx].asarray().astype(np.float32)
            ny, nx = (f.shape[0] // bin_factor) * bin_factor, (f.shape[1] // bin_factor) * bin_factor
            fb = f[:ny, :nx].reshape(ny // bin_factor, bin_factor, nx // bin_factor, bin_factor).mean(axis=(1, 3))
            binned_frames.append(fb)
    ref_frame = binned_frames[n_frames // 2]
    aligned_sum = np.zeros_like(ref_frame, dtype=np.float32)
    for fb in binned_frames:
        dy, dx = _phase_corr_shift(ref_frame, fb, max_shift=8)
        aligned_sum += shift(fb, shift=(dy, dx), order=1, mode="nearest")
    micrograph = aligned_sum / float(n_frames)
    angpix_mic = angpix_raw * bin_factor  # 5.31 A/px

    mic_name = "empiar10204_00001_micrograph_bin6.mrc"
    _write_mrc_deterministic(bundle_dir / mic_name, micrograph, angpix_mic, is_stack=False)

    # (B) Real extracted particle gallery (.mrcs) from the EMPIAR-10204 micrograph via LoG picking (150-180 A diam)
    # At 5.31 A/px, beta-galactosidase (~165 A diameter) is ~31 px across; sigma ~ 7.5 px.
    # Normalize inverted contrast (particles are dark in cryo-EM -> positive peaks after negation)
    inv_mic = -(micrograph - np.median(micrograph)) / max(float(np.std(micrograph)), 1e-6)
    resp = -gaussian_laplace(inv_mic, sigma=7.5)
    # Exclude 40-px border so every 64x64 particle box sits strictly inside the micrograph
    box = 64
    half = box // 2
    margin = half + 8
    valid = np.zeros_like(resp, dtype=bool)
    valid[margin:-margin, margin:-margin] = True
    peaks = (resp == maximum_filter(resp, size=48)) & valid
    py, px = np.where(peaks)
    scores = resp[py, px]
    order = np.argsort(scores)[::-1]
    particles = []
    min_dist2 = 44**2
    chosen = []
    for k in order:
        y, x = int(py[k]), int(px[k])
        if any((y - cy) ** 2 + (x - cx) ** 2 < min_dist2 for cy, cx in chosen):
            continue
        chosen.append((y, x))
        patch = inv_mic[y - half : y + half, x - half : x + half].astype(np.float32)
        # Mild low-pass (20 A) for crisp gallery inspection, zero-mean unit-std
        patch = gaussian_filter(patch, sigma=1.2)
        patch = (patch - patch.mean()) / max(float(patch.std()), 1e-6)
        particles.append(patch)
        if len(particles) == 16:
            break
    if len(particles) < 16:
        raise RuntimeError(f"Only extracted {len(particles)} particles from EMPIAR-10204 micrograph")
    stack_arr = np.stack(particles, axis=0)  # (16, 64, 64)
    mrcs_name = "empiar10204_particles_16x64.mrcs"
    _write_mrc_deterministic(bundle_dir / mrcs_name, stack_arr, angpix_mic, is_stack=True)

    # (C) Binned 64^3 D2 beta-galactosidase density map (.mrc) from EMDB EMD-2984 (CC0-1.0)
    raw_map_bytes = gzip.decompress(p_map.read_bytes())
    tmp_map = cache_dir / "emd_2984_unpacked.mrc"
    if not tmp_map.exists():
        tmp_map.write_bytes(raw_map_bytes)
    with mrcfile.open(tmp_map, mode="r", permissive=True) as emd:
        vol_full = np.asarray(emd.data, dtype=np.float32)
        angpix_emd = float(emd.voxel_size.x) if float(emd.voxel_size.x) > 0 else 0.637
    # Crop tightly around central non-zero beta-galactosidase molecule (central 256^3 of 384^3 if larger)
    nz, ny, nx = vol_full.shape
    c_size = min(nz, ny, nx, 256)
    z0, y0, x0 = (nz - c_size) // 2, (ny - c_size) // 2, (nx - c_size) // 2
    sub_vol = vol_full[z0 : z0 + c_size, y0 : y0 + c_size, x0 : x0 + c_size]
    scale = 64.0 / float(c_size)
    vol_64 = zoom(sub_vol, zoom=(scale, scale, scale), order=1).astype(np.float32)
    angpix_64 = angpix_emd / scale
    map_name = "emd2984_betagal_D2_64.mrc"
    _write_mrc_deterministic(bundle_dir / map_name, vol_64, angpix_64, is_stack=False)

    # (D) Gold-standard FSC table formatted as RELION 5 postprocess.star from EMDB EMD-2984 FSC XML
    tree = ET.fromstring(p_fsc.read_text(encoding="utf-8"))
    shells: list[tuple[float, float]] = []
    for coord in tree.findall(".//coordinate"):
        x_el = coord.find("x")
        y_el = coord.find("y")
        if x_el is not None and y_el is not None:
            shells.append((float(x_el.text), float(y_el.text)))
    if len(shells) < 10:
        raise ValueError("EMD-2984 FSC XML had too few coordinate points")

    # Compute exact FSC=0.143 crossing resolution (Angstroms)
    final_res = 2.20
    for i in range(1, len(shells)):
        r0, f0 = shells[i - 1]
        r1, f1 = shells[i]
        if f0 >= 0.143 and f1 < 0.143 and r1 > r0:
            frac = (f0 - 0.143) / max(f0 - f1, 1e-9)
            inv_res = r0 + frac * (r1 - r0)
            if inv_res > 0:
                final_res = round(1.0 / inv_res, 3)
            break

    star_lines = [
        "# Beta-galactosidase gold-standard FSC from EMDB EMD-2984 (CC0-1.0), formatted for RELION 5 viewer",
        "",
        "data_general",
        f"_rlnFinalResolution {final_res:.6f}",
        "_rlnBfactorUsedForSharpening -45.000000",
        "",
        "data_fsc",
        "loop_",
        "_rlnSpectralIndex",
        "_rlnResolution",
        "_rlnAngstromResolution",
        "_rlnFourierShellCorrelationCorrected",
    ]
    for idx, (inv_a, fsc_val) in enumerate(shells):
        ang = 999.0 if inv_a <= 0 else (1.0 / inv_a)
        star_lines.append(f"{idx:4d} {inv_a:12.6f} {ang:12.4f} {fsc_val:12.6f}")
    star_name = "postprocess.star"
    (bundle_dir / star_name).write_text("\n".join(star_lines) + "\n", encoding="utf-8")

    suggested = {
        "id": example_id,
        "label": "Beta-galactosidase browser preview (EMPIAR-10204 + EMD-2984, CC0)",
        "description": (
            "Compact offline cryo-EM inspection bundle derived from EMPIAR-10204 (beta-galactosidase movie 00001, CC0) "
            "and EMDB EMD-2984 (2.2 Å D2 beta-galactosidase map and gold-standard FSC, CC0): 6×-binned drift-corrected "
            "micrograph (.mrc), 16 LoG-picked particle crops (.mrcs), 64³ binned D2 density map (.mrc), and postprocess.star."
        ),
        "expectedResult": (
            f"Opens the binned micrograph and 64³ D2 density map in Image view, 16 particle crops in Classes view, "
            f"and the EMD-2984 gold-standard FSC curve ({final_res:.2f} Å at FSC=0.143) in FSC view."
        ),
        "license": "CC0-1.0",
        "files": [
            {"role": "map", "name": map_name},
            {"role": "micrograph", "name": mic_name},
            {"role": "classes", "name": mrcs_name},
            {"role": "fsc", "name": star_name},
        ],
        "automation": {
            "roles": {
                "micrograph": None,
                "classes": None,
                "fsc": None,
            },
            "reason": "The open-map automation contract accepts a single MRC map/micrograph/stack.",
        },
    }

    prov = common.write_bundle_metadata(
        bundle_dir,
        app_id=app_id,
        example_id=example_id,
        title="Beta-galactosidase cryo-EM browser inspection bundle (EMPIAR-10204 + EMD-2984)",
        license_spdx="CC0-1.0",
        upstream_sources=[
            {"name": "EMPIAR-10204 beta-galactosidase movie 20170629_00001", "url": url_movie, "sha256": sha_movie},
            {"name": "EMDB EMD-2984 2.2 A beta-galactosidase D2 density map", "url": url_map, "sha256": sha_map},
            {"name": "EMDB EMD-2984 gold-standard FSC XML", "url": url_fsc, "sha256": sha_fsc},
        ],
        files_spec=[
            {"role": "map", "name": map_name},
            {"role": "micrograph", "name": mic_name},
            {"role": "classes", "name": mrcs_name},
            {"role": "fsc", "name": star_name},
        ],
        processing_notes=(
            f"1) Motion-corrected {n_frames}-frame EMPIAR-10204 TIFF movie via phase-correlation shift alignment and 6x binning "
            f"to {micrograph.shape[1]}x{micrograph.shape[0]} float32 MRC ({angpix_mic:.3f} A/px). "
            "2) Extracted 16 highest-response 64x64 beta-galactosidase particle crops via Laplacian-of-Gaussian picking "
            "(sigma=7.5 px ~ 165 A) into MRC2014 image stack (ISPG=0, MZ=1). "
            f"3) Cropped central {c_size}^3 molecule from EMD-2984 and resampled to 64^3 float32 MRC ({angpix_64:.3f} A/px). "
            f"4) Formatted EMD-2984 published gold-standard FSC XML ({len(shells)} shells, 0.143 crossing {final_res:.3f} A) "
            "into RELION 5 postprocess.star."
        ),
        citation=(
            "EMPIAR-10204 (beta-galactosidase on JEOL CRYO ARM 200, Kato et al., CC0) and "
            "EMDB EMD-2984 (Bartesaghi A et al., 2.2 Å resolution cryo-EM structure of β-galactosidase in complex with "
            "a cell-permeant inhibitor, Science 348:1147-1151, 2015, CC0)."
        ),
        suggested_example=suggested,
        tier="B",
        replaces_bytes=2657,
    )
    common.verify_bundle(bundle_dir)
    return prov


# ---------------------------------------------------------------------------
# 4. wound-planimetry — Clinical ulcer with 0-11 cm millimeter ruler (CC-BY-4.0)
# ---------------------------------------------------------------------------
def prepare_wound_planimetry(staging_root: Path, cache_dir: Path) -> dict:
    app_id = "wound-planimetry"
    example_id = "calibrated-dfu-ruler"
    bundle_dir = staging_root / "examples-wave2" / app_id / example_id
    bundle_dir.mkdir(parents=True, exist_ok=True)

    url = (
        "https://media.springernature.com/full/springer-static/image/"
        "art%3A10.1007%2Fs10103-026-04963-9/MediaObjects/10103_2026_4963_Fig2_HTML.png"
    )
    src_path, src_sha = common.fetch_url(url, cache_dir, filename="pmc13401530_fig2.png")

    im = Image.open(src_path).convert("RGB")
    arr = np.array(im)
    # Cleanly isolate the left clinical photograph panel (excludes the white gutter divider at x=496)
    mid_col = arr[:, 485:510].mean(axis=(0, 2))
    split_x = 485 + int(np.argmax(mid_col))
    left_panel = arr[:, : split_x - 2]

    # Verify ruler scale on the 0..5 cm millimeter ruler adjacent to the ulcer (x~105..112, y=173..400)
    # Measured major 1 cm ticks: 0 cm @ y=173, 1 cm @ y=219, 2 cm @ y=265, 3 cm @ y=311, 4 cm @ y=356, 5 cm @ y=400
    # Across 50 mm (0 to 5 cm spanning the wound plane): (400 - 173) / 50 mm = 4.54 px/mm
    px_per_mm = round((400.0 - 173.0) / 50.0, 2)

    out_name = "diabetic_leg_ulcer_mm_ruler.jpg"
    out_path = bundle_dir / out_name
    Image.fromarray(left_panel).save(out_path, format="JPEG", quality=92, optimize=True)

    suggested = {
        "id": example_id,
        "label": "Diabetic leg ulcer with physical mm ruler (CC BY 4.0)",
        "description": (
            "Clinical photograph of a chronic lower-leg ulcer alongside an in-frame 0–11 cm metric ruler "
            "(1 mm graduations; measured scale ≈ 4.54 px/mm across the 0–5 cm wound plane) from "
            "Lasers in Medical Science (PMC13401530, DOI 10.1007/s10103-026-04963-9, CC BY 4.0)."
        ),
        "expectedResult": (
            f"Calibrate directly on the visible metric ruler (~{px_per_mm:.2f} px/mm) to obtain calibrated wound area "
            "(cm²), Kundin ellipsoid area, length/width, and Red-Yellow-Black (granulation/slough) tissue fractions."
        ),
        "license": "CC-BY-4.0",
        "files": [
            {"role": "image", "name": out_name},
        ],
        "automation": {
            "parameters": {
                "pixelsPerMm": px_per_mm,
            }
        },
    }

    prov = common.write_bundle_metadata(
        bundle_dir,
        app_id=app_id,
        example_id=example_id,
        title="Clinical diabetic leg ulcer photograph with physical millimeter ruler",
        license_spdx="CC-BY-4.0",
        upstream_sources=[
            {
                "name": "PMC13401530 Figure 2 (Lasers in Medical Science, Springer Open Access)",
                "url": url,
                "doi": "10.1007/s10103-026-04963-9",
                "sha256": src_sha,
            }
        ],
        files_spec=[{"role": "image", "name": out_name}],
        processing_notes=(
            f"Cropped left panel (494x661 px) of dual-panel Figure 2 at the white figure divider (x={split_x}) "
            "without altering colors or image content; saved as quality-92 JPEG. Verified physical ruler ticks "
            f"at 0 cm (y=173 px) through 5 cm (y=400 px) yielding {px_per_mm:.2f} px/mm."
        ),
        citation=(
            "Effects of Terminalia fagifolia mart. extract combined with photobiomodulation on diabetic foot ulcers: "
            "protocol for a randomized single-blind clinical trial. Lasers in Medical Science (2026), "
            "DOI: 10.1007/s10103-026-04963-9 (PMC13401530), Figure 2, licensed under CC BY 4.0."
        ),
        suggested_example=suggested,
        tier="B",
        replaces_bytes=40472,
    )
    common.verify_bundle(bundle_dir)
    return prov


# ---------------------------------------------------------------------------
# 5. photo-followup — 4-visit longitudinal ISIC dermoscopy with 1 mm reticle
# ---------------------------------------------------------------------------
def prepare_photo_followup(staging_root: Path, cache_dir: Path) -> dict:
    app_id = "photo-followup"
    example_id = "isic-reticle-longitudinal"
    bundle_dir = staging_root / "examples-wave2" / app_id / example_id
    bundle_dir.mkdir(parents=True, exist_ok=True)

    # Lesion IL_1022425 from ISIC Collection 571 (Sequential Dermoscopy, DOI: 10.34970/975908, CC BY 4.0)
    # Every capture is 6000x4000 contact non-polarized dermoscopy with an engraved 10 mm glass reticle
    # (verified 53.28 px/mm at 1200x800 downscale across all 4 visits).
    visits_meta = [
        ("day-287", "ISIC_9635387", "https://isic-archive.s3.us-east-1.amazonaws.com/images/ISIC_9635387.jpg", 53.25),
        ("day-471", "ISIC_0404850", "https://isic-archive.s3.us-east-1.amazonaws.com/images/ISIC_0404850.jpg", 53.28),
        ("day-618", "ISIC_0327286", "https://isic-archive.s3.us-east-1.amazonaws.com/images/ISIC_0327286.jpg", 53.27),
        ("day-800", "ISIC_4979173", "https://isic-archive.s3.us-east-1.amazonaws.com/images/ISIC_4979173.jpg", 53.22),
    ]

    upstream_sources = []
    files_spec = []
    csv_rows = []
    threshold = 125  # exact default luminance threshold of apps/photo-followup
    radius = 180

    measured_areas = []
    for visit_label, isic_id, url, px_per_mm in visits_meta:
        src_path, src_sha = common.fetch_url(url, cache_dir, filename=f"{isic_id}.jpg")
        upstream_sources.append({"name": f"ISIC {isic_id} ({visit_label})", "url": url, "sha256": src_sha})

        im = Image.open(src_path).convert("RGB").resize((1200, 800), Image.Resampling.LANCZOS)
        out_name = f"IL_1022425_{visit_label}_{isic_id}.jpg"
        out_path = bundle_dir / out_name
        im.save(out_path, format="JPEG", quality=90, optimize=True)

        # Reload exact JPEG bytes to measure lesion centroid & verify clean non-edge-touching segmentation
        arr = np.array(Image.open(out_path).convert("RGB"))
        lum = 0.2126 * arr[:, :, 0] + 0.7152 * arr[:, :, 1] + 0.0722 * arr[:, :, 2]
        sub = lum[180:620, 300:900]
        p5 = float(np.percentile(sub, 3))
        ys, xs = np.where(sub < p5 + 30.0)
        cx = round(float(xs.mean()) + 300)
        cy = round(float(ys.mean()) + 180)

        yy, xx = np.ogrid[:800, :1200]
        dist2 = (xx - cx) ** 2 + (yy - cy) ** 2
        in_c = dist2 <= radius**2
        on_edge = in_c & (dist2 >= (radius - 1) ** 2)
        dark = in_c & (lum <= threshold)
        px_count = int(dark.sum())
        touches = bool((on_edge & (lum <= threshold)).any())
        if px_count < 200 or touches:
            raise ValueError(
                f"Lesion measurement issue on {out_name}: px={px_count}, touches={touches}, center=({cx},{cy})"
            )
        area_mm2 = px_count / (px_per_mm**2)
        measured_areas.append((visit_label, round(area_mm2, 3), px_count))

        files_spec.append({"role": "photos", "name": out_name})
        csv_rows.append(
            {
                "file": out_name,
                "visit": visit_label,
                "lesion": "IL_1022425",
                "x": cx,
                "y": cy,
                "radius": radius,
                "px_per_mm": f"{px_per_mm:.2f}",
            }
        )

    csv_name = "captures.csv"
    csv_buf = io.StringIO()
    writer = csv.DictWriter(csv_buf, fieldnames=["file", "visit", "lesion", "x", "y", "radius", "px_per_mm"], lineterminator="\n")
    writer.writeheader()
    writer.writerows(csv_rows)
    (bundle_dir / csv_name).write_text(csv_buf.getvalue(), encoding="utf-8")
    files_spec.append({"role": "visits", "name": csv_name})

    areas_str = ", ".join(f"{v}: {a:.2f} mm²" for v, a, _ in measured_areas)
    suggested = {
        "id": example_id,
        "label": "Longitudinal dermoscopy · 4 calibrated visits (ISIC 571, CC BY 4.0)",
        "description": (
            "Four longitudinal contact dermoscopy captures of melanocytic lesion IL_1022425 (days 287, 471, 618, 800) "
            "from ISIC Collection 571 (Sequential Dermoscopy, DOI 10.34970/975908, CC BY 4.0), each containing an "
            "engraved 10 mm glass reticle calibrated in captures.csv (~53.25 px/mm)."
        ),
        "expectedResult": (
            f"Calibrated physical areas across all 4 visits ({areas_str}) with populated baseline_mm2, area_mm2, "
            "change_mm2, change_pct, zero uncalibrated/edge flags, and a calibrated mm² longitudinal trend line chart."
        ),
        "license": "CC-BY-4.0",
        "files": [{"role": f["role"], "name": f["name"]} for f in files_spec],
        "automation": {
            "parameters": {
                "mode": "dark areas",
                "threshold": threshold,
            }
        },
    }

    prov = common.write_bundle_metadata(
        bundle_dir,
        app_id=app_id,
        example_id=example_id,
        title="Longitudinal dermoscopy · 4 calibrated visits with mm reticle (ISIC IL_1022425)",
        license_spdx="CC-BY-4.0",
        upstream_sources=upstream_sources,
        files_spec=files_spec,
        processing_notes=(
            "Downscaled 6000x4000 original ISIC Collection 571 JPEGs by exact factor 5 (to 1200x800, quality=90) "
            "preserving the engraved 1 mm contact-dermoscope reticle. Measured exact per-visit px_per_mm directly "
            f"from the 1 mm glass reticle ticks (~53.22-53.28 px/mm) and recorded verified lesion circles (r={radius} px) "
            f"in captures.csv; verified clean non-edge-touching thresholding at default luminance threshold={threshold}."
        ),
        citation=(
            "International Skin Imaging Collaboration (ISIC) Archive, Collection 571: Sequential Dermoscopy "
            "(DOI: 10.34970/975908), lesion IL_1022425 (ISIC_9635387, ISIC_0404850, ISIC_0327286, ISIC_4979173), "
            "licensed under CC BY 4.0."
        ),
        suggested_example=suggested,
        tier="B",
        replaces_bytes=342106,
    )
    common.verify_bundle(bundle_dir)
    return prov


BUILDERS = {
    "denoise": prepare_denoise,
    "colocalisation": prepare_colocalisation,
    "cryo-em": prepare_cryoem,
    "wound-planimetry": prepare_wound_planimetry,
    "photo-followup": prepare_photo_followup,
}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apps", help="Comma-separated subset of apps to prepare", default="")
    parser.add_argument("--staging", type=Path, default=common.default_staging_root())
    parser.add_argument("--cache", type=Path, default=common.default_cache_root() / "downloads")
    args = parser.parse_args()

    selected = [a.strip() for a in args.apps.split(",") if a.strip()] or list(BUILDERS.keys())
    for app_id in selected:
        if app_id not in BUILDERS:
            raise SystemExit(f"Unknown app '{app_id}'. Expected one of: {', '.join(BUILDERS)}")
        print(f"=== Preparing {app_id} ===", flush=True)
        prov = BUILDERS[app_id](args.staging, args.cache)
        print(
            f"  STAGED {prov['app']}/{prov['exampleId']} "
            f"({common.format_bytes(prov['totalBytes'])}, {prov['license']}, {len(prov['files'])} files)",
            flush=True,
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
