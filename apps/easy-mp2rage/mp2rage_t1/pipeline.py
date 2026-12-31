"""End-to-end MP2RAGE T1 mapping pipeline (SA2RAGE or generic B1 map)."""
from __future__ import annotations
import heapq
import json
import os
import tempfile
from itertools import product

import numpy as np
import nibabel as nib
from scipy.ndimage import (map_coordinates, gaussian_filter, uniform_filter,
                           minimum_filter, label, binary_fill_holes,
                           binary_closing, binary_opening, binary_dilation)

from . import dicom_io as dio
from . import model as mp
from . import denoise as dn


# ---------------------------------------------------------------------------
# small image helpers
# ---------------------------------------------------------------------------
def _load(niis):
    """Load a converted series (one 4D file, or several 3D files or images stacked)."""
    vols = [nib.load(n) if isinstance(n, str) else n for n in niis]
    if len(vols) == 1:
        return vols[0]
    ref = vols[0]
    for v in vols:
        if v.ndim != 3:
            raise SystemExit(
                f"Expected 3D volumes when stacking split series, got shape {v.shape}."
            )
    for v in vols[1:]:
        if v.shape != ref.shape or not np.allclose(v.affine, ref.affine, atol=1e-5):
            raise SystemExit(
                "Split SA2RAGE images are not on the same voxel grid "
                f"(shapes {ref.shape} vs {v.shape}, or affines differ)."
            )
    data = np.stack([v.get_fdata() for v in vols], axis=-1)
    return nib.Nifti1Image(data, ref.affine, ref.header)


def _load_any(path, workdir, tag):
    """Load a B1 map given as a DICOM folder or a NIfTI file (no sidecar needed)."""
    if os.path.isdir(path):
        return _load(dio.to_nifti(path, workdir, tag))
    if path.lower().endswith(('.nii', '.nii.gz')):
        return nib.load(path)
    raise SystemExit(f"--b1-map '{path}' is neither a DICOM folder nor a .nii/.nii.gz file.")


def _b1_to_relative(vol, kind, ref_angle):
    """Convert a stored B1-map volume to relative B1 (1.0 = nominal)."""
    vol = np.asarray(vol, dtype=float)
    if vol.ndim == 4:
        vol = vol[..., 0]
    if kind == 'tfl':          # Siemens tfl FLIP ANGLE MAP: value = achieved flip x10
        return vol / 10.0 / float(ref_angle)
    if kind == 'percent':      # value = percent of nominal (100 = nominal)
        return vol / 100.0
    if kind == 'relative':     # value already relative (1.0 = nominal)
        return vol
    raise SystemExit(f"unknown --b1-map-type '{kind}'")


def _smooth_b1(rel):
    """A relative B1 map smoothed over the voxels that have a value; NaN away from them."""
    w = np.isfinite(rel) & (rel > 0)
    near = gaussian_filter(w.astype(float), 1.0)
    with np.errstate(divide='ignore', invalid='ignore'):
        out = gaussian_filter(np.where(w, rel, 0.0).astype(float), 1.0) / near
    return np.where(near > 0.01, out, np.nan).astype(np.float32)


def resample_to(src_img, tgt_img, order=1, cval=np.nan):
    src = np.asarray(src_img.get_fdata(), dtype=np.float32)
    A = (np.linalg.inv(src_img.affine) @ tgt_img.affine).astype(np.float32)
    ts = tgt_img.shape[:3]
    ii, jj, kk = np.meshgrid(np.arange(ts[0], dtype=np.float32),
                             np.arange(ts[1], dtype=np.float32),
                             np.arange(ts[2], dtype=np.float32), indexing='ij')
    x = A[0, 0]*ii + A[0, 1]*jj + A[0, 2]*kk + A[0, 3]
    y = A[1, 0]*ii + A[1, 1]*jj + A[1, 2]*kk + A[1, 3]
    z = A[2, 0]*ii + A[2, 1]*jj + A[2, 2]*kk + A[2, 3]
    out = map_coordinates(src, np.stack([x.ravel(), y.ravel(), z.ravel()]),
                          order=order, mode='constant', cval=cval)
    return out.reshape(ts)


def brain_mask(vol, frac=0.12):
    vol = np.nan_to_num(vol)
    m = vol > frac * np.percentile(vol, 99.5)
    m = binary_closing(np.pad(m, 2), iterations=2)[2:-2, 2:-2, 2:-2]    # padded: heads reach the edge
    m = binary_fill_holes(m)
    # holes that are open to the outside (dark vessels, sinuses): filled where over 80% of
    # the 15 x 15 x 15 voxels around, so over 2700 of 3375, are in the mask. The half keeps
    # the comparison clear of rounding, as the Rust core counts whole voxels.
    return m | (uniform_filter(m.astype(np.float32), 15) > 2700.5 / 3375)


def restore_sign(s1, s2, vox, Iv, B1v):
    """Give the first SA2RAGE image its sign back where the scanner's magnitude lost it.

    That image passes zero at a relative B1 near 1.1 and is negative above. Read from the
    magnitude, B1 turns back down there: a false dip inside a dark ring, in the middle of
    the brain at 7T. So each low spot of the B1 map within 32 mm of the brain's centre is
    filled up to its rim (a watershed against the brain's edge), and it is a false dip if
    the rim comes within 0.11 of the B1 where the image passes zero.
    Lengths in voxels suit the usual 4 mm grid.

    s1, s2  : the two images, on the SA2RAGE's own grid
    vox     : voxel size in mm
    Iv, B1v : the ratio to B1 lookup, Iv ascending

    Returns the first image and the mask of voxels whose sign was put back. A pair that
    has negative values already is left alone.
    """
    out = np.zeros(s1.shape, bool)
    zero = np.interp(0.0, Iv, B1v)
    pos = s2[s2 > 0]
    if pos.size == 0 or (s1 < 0).any() or Iv[0] >= 0:
        return s1, out
    strong = s2 > 0.15 * np.percentile(pos, 99)
    lab, n = label(binary_opening(strong, iterations=2))
    if n == 0:
        return s1, out
    brain = binary_dilation(lab == np.bincount(lab.ravel())[1:].argmax() + 1) & strong

    # rounded, so that voxels that tie here tie in the Rust core too
    r = np.where(brain, s1 / np.where(s2 > 0, s2, 1), 1.0)
    b1 = np.round(np.interp(gaussian_filter(r, 0.7), Iv, B1v), 9)
    near = np.ones((3, 3, 3), bool)
    ball = ((np.indices((5, 5, 5)) - 2) ** 2).sum(axis=0) <= 4
    edge = binary_dilation(~brain, ball)              # outside, and the outer 2 voxels
    centre = np.argwhere(brain).mean(axis=0)

    def from_centre(ijk):
        return np.linalg.norm((ijk - centre) * vox, axis=-1)

    # Consolidate 26-connected equal-height regional minima (matching sign.rs).
    cand = np.argwhere(~edge & (b1 < zero - 0.04) & (minimum_filter(b1, size=3) == b1))
    cand = cand[from_centre(cand) < 40]
    seen_plateau = np.zeros(s1.shape, bool)
    plateaus = []
    sx, sy, sz = s1.shape
    for p in cand:
        pt = (int(p[0]), int(p[1]), int(p[2]))
        if seen_plateau[pt]:
            continue
        h = b1[pt]
        seen_plateau[pt] = True
        plateau = [pt]
        is_min = True
        nxt = 0
        while nxt < len(plateau):
            ux, uy, uz = plateau[nxt]
            if edge[ux, uy, uz]:
                is_min = False
            for dx in (-1, 0, 1):
                qx = ux + dx
                if qx < 0 or qx >= sx:
                    continue
                for dy in (-1, 0, 1):
                    qy = uy + dy
                    if qy < 0 or qy >= sy:
                        continue
                    for dz in (-1, 0, 1):
                        qz = uz + dz
                        if qz < 0 or qz >= sz or (dx == 0 and dy == 0 and dz == 0):
                            continue
                        qv = b1[qx, qy, qz]
                        if qv < h:
                            is_min = False
                        elif qv == h and not seen_plateau[qx, qy, qz]:
                            seen_plateau[qx, qy, qz] = True
                            plateau.append((qx, qy, qz))
            nxt += 1
        if is_min:
            plateau.sort()
            plateaus.append((h, plateau))
    plateaus.sort(key=lambda item: item[0])

    # the watershed: lowest voxel first, then first come, each voxel going to the side that
    # reaches it first. Flat lists with a margin of 1 voxel, because this is plain Python.
    shape = tuple(n + 2 for n in s1.shape)
    steps = [(i * shape[1] + j) * shape[2] + k
             for i, j, k in product((-1, 0, 1), repeat=3) if (i, j, k) != (0, 0, 0)]
    height = np.pad(b1, 1).ravel().tolist()
    taken = np.pad(edge.astype(int), 1, constant_values=1).ravel().tolist()
    shore = np.flatnonzero(np.pad(edge & binary_dilation(~edge, near), 1)).tolist()

    def basin(seed_indices):
        side = list(taken)                            # 0: free, 1: the edge's, 2: the seed's
        for si in seed_indices:
            side[si] = 2
        queue = [(height[i], 0, i) for i in shore + seed_indices]
        heapq.heapify(queue)
        count = 0
        while queue:
            i = heapq.heappop(queue)[2]
            for s in steps:
                if not side[i + s]:
                    side[i + s] = side[i]
                    count += 1
                    heapq.heappush(queue, (height[i + s], count, i + s))
        return (np.array(side).reshape(shape) == 2)[1:-1, 1:-1, 1:-1]

    for seed_b1, plateau in plateaus:
        if any(out[pt] for pt in plateau):
            continue
        seed_indices = [int(np.ravel_multi_index((pt[0] + 1, pt[1] + 1, pt[2] + 1), shape)) for pt in plateau]
        dip = basin(seed_indices)
        rim = binary_dilation(dip, near) & ~dip & brain
        if dip.sum() >= 8 and rim.any():
            rim_med = float(np.median(b1[rim]))
            if (zero - rim_med < 0.11 and rim_med - seed_b1 >= 0.04
                    and from_centre(np.argwhere(dip).mean(axis=0)) < 32):
                out |= dip
    return np.where(out, -s1, s1), out


def _savenii(data, ref_img, path, dtype=np.float32):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    img = nib.Nifti1Image(np.asarray(data, dtype=dtype), ref_img.affine, ref_img.header)
    img.header.set_data_dtype(dtype)
    nib.save(img, path)


def _load_series(rec, workdir, tag):
    """Load a series as a nibabel image (DICOM -> dcm2niix; NIfTI -> direct)."""
    if rec['kind'] == 'nifti':
        return nib.load(rec['path'])
    return _load(dio.to_nifti(rec['path'], workdir, tag))


# ---------------------------------------------------------------------------
# main entry
# ---------------------------------------------------------------------------
def run(inputs, output, *, trflash_ms=None, inv_eff=0.96, t1_b1_slope=0.0,
        sa2rage_tr=None, sa2rage_td1=None, sa2rage_td2=None,
        sa2rage_fa=None, sa2rage_nz=None, sa2rage_avgt1=None, b0=None,
        sa2rage_trflash_ms=None, sa2rage_keep_sign=False,
        mp2rage_slices=None, mp2rage_tis=None, mp2rage_fa=None, mp2rage_nz=None,
        b1_map=None, b1_map_type='tfl', b1_ref_angle=None, b1_scale=None,
        subject=None, keep_uncorrected=True, fallback_uncorrected=False,
        denoise_uni=False, extend_fov=False,
        qc=False, work_dir=None, log=print):

    # ---- 1. discover series ------------------------------------------------
    infos = dio.survey(inputs)
    if any(r['kind'] == 'dicom' for r in infos) and not dio.have_dcm2niix():
        raise SystemExit("dcm2niix not found on PATH (required for DICOM inputs).")
    by = {}
    for i in infos:
        by.setdefault(i['klass'], i)
        log(f"  {os.path.basename(i['path'].rstrip('/')):40s} -> {i['klass']:10s} "
            f"[{i['kind']}] (TI={i['ti']*1000:.0f}ms)")
    # the two SA2RAGE images can be two NIfTI files or two DICOM series, one for each delay
    sa_recs = sorted((i for i in infos if i['klass'] == 'sa2rage'), key=lambda r: r['ti'])
    if not (len(sa_recs) == 2 and sa_recs[0]['kind'] == sa_recs[1]['kind']
            and sa_recs[0]['ti'] < sa_recs[1]['ti']):
        sa_recs = sa_recs and [by['sa2rage']]
    for i in infos:
        if i['klass'] == 'b1_other':
            log(f"  {i['path']} is not used: it belongs to a B1 scan, but its header does not mark it "
                f"as a flip-angle map. Give it with --b1-map if it is one.")
        elif i['klass'] != 'unknown' and i is not by[i['klass']] and i not in sa_recs:
            log(f"  WARNING: {i['path']} is not used: {by[i['klass']]['path']} is the "
                f"{i['klass']} already.")
    if 'uni' not in by:
        raise SystemExit("No UNI series found (need the MP2RAGE UNI / UNI-DEN image).")

    # ---- choose the B1 source: --b1-map > SA2RAGE > auto tfl flip-angle map -
    if b1_map:
        b1_mode = 'b1map'
    elif 'sa2rage' in by:
        b1_mode = 'sa2rage'
    elif 'tfl_famap' in by:
        b1_mode = 'b1map'
    else:
        raise SystemExit(
            "No B1 source found. Provide a SA2RAGE series, or a Siemens B1 map "
            "via --b1-map (or include a tfl FLIP-ANGLE MAP in -i). Without a B1 "
            "map only the uncorrected T1 can be computed.")
    log(f"  B1 source: {'SA2RAGE' if b1_mode == 'sa2rage' else 'B1 map'}")
    b1_path = b1_map or (sa_recs[0] if b1_mode == 'sa2rage' else by['tfl_famap'])['path']
    volts, b1_volts = dio.ref_voltage(by['uni']['path']), dio.ref_voltage(b1_path)
    if b1_scale is None and not (volts and b1_volts):
        log("  WARNING: the headers do not give the reference voltage (TxRefAmp) of both the MP2RAGE and "
            "the B1 scan, so it is taken to be the same. If it is not, give --b1-scale.")
    elif b1_scale is None:
        b1_scale = volts / b1_volts
        log(f"  B1 is multiplied by {b1_scale:.3f}: the MP2RAGE was scanned at a reference voltage of "
            f"{volts:g} V and the B1 scan at {b1_volts:g} V")
    b1_scale = 1.0 if b1_scale is None else float(b1_scale)
    if not (np.isfinite(b1_scale) and b1_scale > 0):
        raise SystemExit("--b1-scale must be a finite number above 0.")
    if not np.isfinite(t1_b1_slope):
        raise SystemExit("--t1-b1-slope must be a finite number.")
    if extend_fov and b1_mode == 'sa2rage':
        log("  (--b1-extend-fov ignored: it applies to the B1-map source only)")

    sub = subject or dio.subject_label(by['uni'])
    log(f"  subject label: {sub}")
    tmp = tempfile.TemporaryDirectory(prefix='mp2rage_')       # removed at the end of the run
    workdir = work_dir or tmp.name

    # ---- 2. UNI + MP2RAGE parameters --------------------------------------
    uni_img = _load_series(by['uni'], workdir, 'uni')
    uni = dn.normalize_uni_for_t1(uni_img.get_fdata())
    B0 = dio.detect_b0(by, b0)
    log(f"  field strength: {B0:.1f} T ({'override' if b0 else 'header'})")
    MP = dio.build_mp2rage_params(by, uni_img,
                                  None if trflash_ms is None else trflash_ms / 1000.0,
                                  inv_eff, b0=B0, slices=mp2rage_slices, tis=mp2rage_tis,
                                  fa=mp2rage_fa, nz=mp2rage_nz)
    log(f"  MP2RAGE: TR={MP['TR']}s TIs={MP['TIs']} FA={MP['FlipDegrees']} "
        f"NZ={MP['NZslices']} ({MP['NZslices_from']}) "
        f"TRFLASH={MP['TRFLASH']*1e3:.2f}ms ({MP['TRFLASH_from']})")
    if MP['NZslices_from'] == 'assumed':
        log(f"  WARNING: the header does not say whether the MP2RAGE's slices were partial "
            f"Fourier. {MP['NZslices'][0]} pulses before and {MP['NZslices'][1]} after the "
            f"k-space centre are assumed. Give the counts with --mp2rage-nz.")
    if MP['TRFLASH_from'] == 'assumed':
        log("  WARNING: the MP2RAGE's TRFLASH (time between pulses) is not in the header. "
            "7.0 ms is assumed; 1 ms off is about 40 ms in T1. Give it with --trflash.")
    if not mp._timing_valid(MP['TR'], MP['TIs'], MP['NZslices'], MP['TRFLASH']):
        log("  WARNING: the MP2RAGE's pulses do not fit between its inversion times. Give "
            "the counts with --mp2rage-nz, or the time between pulses with --trflash.")
    if t1_b1_slope:
        log(f"  T1's slope on B1: {t1_b1_slope:g} ms per 0.1 of B1 is taken out")

    # ---- 3. brain mask -----------------------------------------------------
    if 'inv2' in by:
        inv2 = _load_series(by['inv2'], workdir, 'inv2').get_fdata()
        mask = brain_mask(inv2)
    else:
        log("  (no INV2 supplied -> deriving mask from UNI; ventricles may be filled)")
        mask = brain_mask(np.abs(uni - np.nanmedian(uni)))

    # ---- 3b. optional UNI background denoising (O'Brien robust combination) -
    uni_den = None
    if denoise_uni:
        if 'inv1' not in by or 'inv2' not in by:
            raise SystemExit(
                "--denoise-uni needs both INV1 and INV2 series (the robust "
                "combination denoises UNI from the two inversion magnitudes).")
        inv1 = _load_series(by['inv1'], workdir, 'inv1').get_fdata()
        uni_den = dn.robust_combination(uni, inv1, inv2)   # inv2 loaded for the mask
        log("  UNI denoised (O'Brien robust combination, mf=6)")

    # ---- 4. uncorrected T1 -------------------------------------------------
    T1u = mp.t1_from_uni(uni, MP['TR'], MP['TIs'], MP['FlipDegrees'],
                         MP['NZslices'], MP['TRFLASH'], inv_eff) * 1000.0
    T1u[~mask] = 0

    # outputs that only exist in one mode
    SA = None            # SA2RAGE parameters (SA2RAGE mode)
    B1c = None           # iteratively refined B1 (SA2RAGE mode)
    B1_tfl = None        # tfl cross-check (SA2RAGE mode, if a tfl map is present)
    b1_prov = None       # B1-map provenance (B1-map mode)

    if b1_mode == 'sa2rage':
        # ---- 5. SA2RAGE ratio -> relative B1 ------------------------------
        if len(sa_recs) == 2:
            sa_img = _load([_load_series(r, workdir, 'sa2rage') for r in sa_recs])
        else:
            sa_img = _load_series(sa_recs[0], workdir, 'sa2rage')
        sa = sa_img.get_fdata()
        if sa.ndim != 4 or sa.shape[-1] < 2:
            raise SystemExit("SA2RAGE series is not the expected 2-volume (S1,S2) image.")
        S_a, S_b = sa[..., 0], sa[..., 1]
        if not np.any(np.isfinite(S_a) & np.isfinite(S_b) & (S_a != 0) & (S_b != 0)):
            raise SystemExit("The SA2RAGE images give no B1: both volumes must be non-empty with overlapping signal.")
        valid = np.isfinite(S_a) & np.isfinite(S_b)

        avgt1 = sa2rage_avgt1 if sa2rage_avgt1 is not None else (1.2 if B0 < 5 else 1.5)
        SA = dio.build_sa2rage_params(sa_recs, sa_img, tr=sa2rage_tr, td1=sa2rage_td1,
                                      td2=sa2rage_td2, fa=sa2rage_fa, nz=sa2rage_nz,
                                      average_t1=avgt1,
                                      trflash_s=(None if sa2rage_trflash_ms is None
                                                 else sa2rage_trflash_ms / 1000.0))
        log(f"  SA2RAGE: TR={SA['TR']}s TIs={SA['TIs']} FA={SA['FlipDegrees']} "
            f"NZ={SA['NZslices']} TRFLASH={SA['TRFLASH']*1e3:.2f}ms averageT1={avgt1}s")
        if SA['assumed']:
            log("  WARNING: not in the SA2RAGE's header, so assumed: " + "; ".join(SA['assumed'])
                + ". B1 and T1 depend on them, so check them against the protocol.")

        B1v, Iv = mp.sa2rage_lookuptable(SA['TR'], SA['TIs'], SA['FlipDegrees'],
                                         SA['NZslices'], SA['TRFLASH'], SA['averageT1'])
        # only as far as the ratio falls (B1 of about 1.8 to 2): beyond that it rises again,
        # and two B1s share one negative ratio
        order = np.argsort(Iv[:np.argmin(Iv) + 1])
        Iv_s, B1v_s = Iv[order], B1v[order]

        def ratio_to_b1(num, den):
            with np.errstate(divide='ignore', invalid='ignore'):
                r = np.where(np.isfinite(num) & np.isfinite(den) & (den != 0), num / den, np.nan)
            return r, np.interp(r, Iv_s, B1v_s, left=np.nan, right=np.nan)

        def denom_mask(d):
            mag = np.abs(d[np.isfinite(d) & (d != 0)])
            if mag.size == 0:
                return np.zeros(d.shape, bool)
            return np.isfinite(d) & (np.abs(d) > 0.15 * np.percentile(mag, 99))

        mask_b, mask_a = denom_mask(S_b), denom_mask(S_a)
        cand = {}
        for tag, (n, d, dm) in {'ab': (S_a, S_b, mask_b), 'ba': (S_b, S_a, mask_a)}.items():
            _, b1 = ratio_to_b1(n, d)
            sel = valid & dm
            med = float(np.nanmedian(b1[sel])) if np.any(np.isfinite(b1[sel])) else float('nan')
            cand[tag] = (int(np.isfinite(b1[sel]).sum()), med, b1, (n, d, dm))
        n_ab, med_ab, b1_ab, _ = cand['ab']
        n_ba, med_ba, b1_ba, _ = cand['ba']
        if n_ab + n_ba == 0:
            raise SystemExit("The SA2RAGE images give no B1 with these scan settings. Check "
                             "that the series holds the two images, and the --sa2rage options.")
        if n_ab != n_ba:
            best = 'ab' if n_ab > n_ba else 'ba'
        else:
            d_ab, d_ba = abs(med_ab - 1.0), abs(med_ba - 1.0)
            if abs(d_ab - d_ba) <= 1e-9:
                either = np.isfinite(b1_ab) | np.isfinite(b1_ba)
                same = np.isfinite(b1_ab) & np.isfinite(b1_ba) & (np.abs(b1_ab - b1_ba) <= 1e-9)
                if np.any(either & ~same):
                    raise SystemExit("Cannot determine SA2RAGE S1/S2 order: both orientations are equally plausible.")
            best = 'ba' if d_ba < d_ab else 'ab'
        raw_n, raw_d, sa_mask = cand[best][3]
        n_ = np.where(valid, raw_n, 0.0)
        d_ = np.where(valid, raw_d, 0.0)
        SA['sign_restored_voxels'] = 0
        if not sa2rage_keep_sign:
            n_, flipped = restore_sign(n_, d_, np.linalg.norm(sa_img.affine[:3, :3], axis=0),
                                       Iv_s, B1v_s)
            SA['sign_restored_voxels'] = int(flipped.sum())
            if flipped.any():
                log(f"  SA2RAGE: the first image got its sign back in {flipped.sum()} voxels "
                    f"(B1 above {np.interp(0, Iv_s, B1v_s):.2f})")
        # smoothed by the signal, excluding invalid pairs from both numerator and denominator
        prod_num = np.where(valid, n_ * d_, 0.0)
        prod_den = np.where(valid, d_ * d_, 0.0)
        ratio_low, b1_low = ratio_to_b1(gaussian_filter(prod_num, 1.0),
                                        gaussian_filter(prod_den, 1.0))
        log(f"  SA2RAGE S1/S2 order '{best}', brain B1 median={np.nanmedian(b1_low[sa_mask]):.3f}")

        b1_low_f = np.where(np.isfinite(b1_low), b1_low, np.nanmedian(b1_low[sa_mask]))
        B1_out = resample_to(nib.Nifti1Image(b1_low_f.astype(np.float32), sa_img.affine),
                             uni_img, order=1) * b1_scale
        B1_out[~mask] = np.nan

        # ---- 6. B1-corrected T1 (iterative SA2RAGE correction) ------------
        ratio_f = np.where(np.isfinite(ratio_low), ratio_low, np.nanmedian(ratio_low[sa_mask]))
        ratio_mp = resample_to(nib.Nifti1Image(ratio_f.astype(np.float32), sa_img.affine),
                               uni_img, order=1)
        ratio_mp[~mask] = 0
        outside = np.isnan(ratio_mp)
        ratio_mp[outside] = 0                         # no B1 there, so no T1
        if outside.any():
            log(f"  WARNING: {outside.sum()} brain voxels are outside the SA2RAGE's field of view")

        res = mp.t1b1_correct(uni, ratio_mp, MP, SA, brain=mask.astype(float),
                              inversion_efficiency=inv_eff, n_iter=3, b1_scale=b1_scale,
                              t1_b1_slope=t1_b1_slope)
        T1c, B1c, UNIc = res['T1'], res['B1'], res['MP2RAGEcorr']
        noncoverged = (B1c >= 1.9) | (B1c <= 0.05) | np.isclose(T1c, 4000.0, atol=2.0)
        B1c = B1c * b1_scale

        # ---- 7. optional tfl B1 cross-check -------------------------------
        if 'tfl_famap' in by:
            tfl_img = _load_series(by['tfl_famap'], workdir, 'tfl')
            rel = _b1_to_relative(tfl_img.get_fdata(), 'tfl',
                                  dio.ref_angle(by['tfl_famap']['path'], b1_ref_angle)[0])
            tfl_volts = dio.ref_voltage(by['tfl_famap']['path'])
            rel = rel * (volts / tfl_volts if volts and tfl_volts else 1.0)
            B1_tfl = resample_to(nib.Nifti1Image(_smooth_b1(rel), tfl_img.affine), uni_img, order=1)
            B1_tfl[~mask] = np.nan
            both = mask & np.isfinite(B1_out) & np.isfinite(B1_tfl) & (B1_out > 0.2) & (B1_tfl > 0.2)
            if both.sum() > 1000:
                r = float(np.corrcoef(B1_out[both], B1_tfl[both])[0, 1])
                log(f"  SA2RAGE vs tfl B1 spatial correlation r={r:.3f}")

    else:  # ---- B1-map mode (generic Siemens B1 map; e.g. 3T tfl b1map) ----
        if b1_map:
            b1_img = _load_any(b1_map, workdir, 'b1map')
            b1_src = os.path.abspath(b1_map)
        else:                                   # auto-detected tfl flip-angle map
            rec = by['tfl_famap']
            b1_img = _load_series(rec, workdir, 'b1map')
            b1_src = os.path.abspath(rec['path'])
        b1_ref_angle, ref_from = dio.ref_angle(b1_src, b1_ref_angle)
        rel = b1_scale * _b1_to_relative(b1_img.get_fdata(), b1_map_type, b1_ref_angle)
        log(f"  B1 map: {os.path.basename(b1_src)}  type={b1_map_type}"
            + (f" ref={b1_ref_angle:g}deg ({ref_from})" if b1_map_type == 'tfl' else ""))
        if b1_map_type == 'tfl' and ref_from == 'assumed':
            log("  WARNING: the B1 map's reference angle is not in its header, so 80 degrees is "
                "assumed. Give it with --b1-ref-angle.")

        B1_grid = resample_to(nib.Nifti1Image(_smooth_b1(rel), b1_img.affine), uni_img, order=1)
        if extend_fov:
            # fill brain voxels outside the measured B1-map FOV (NaN after the
            # resample) with a smooth degree-3 polynomial rather than B1=0
            n_out = int((mask & ~np.isfinite(B1_grid)).sum())
            B1_grid = dn.extend_b1_fov(B1_grid, mask)
            log(f"  B1 FOV extension: filled {n_out} out-of-FOV brain voxels "
                f"with a degree-3 polynomial")
        B1_out = B1_grid.copy()
        B1_out[~mask] = np.nan
        mm = mask & np.isfinite(B1_grid) & (B1_grid > 0.1)
        if mm.sum() > 100:
            log(f"  relative B1 in brain: median={np.nanmedian(B1_grid[mm]):.3f} "
                f"p5={np.nanpercentile(B1_grid[mm], 5):.3f} "
                f"p95={np.nanpercentile(B1_grid[mm], 95):.3f}")

        res = mp.t1b1_correct_with_b1map(uni, np.nan_to_num(B1_grid, nan=0.0), MP,
                                         brain=mask.astype(float),
                                         inversion_efficiency=inv_eff,
                                         t1_b1_slope=t1_b1_slope)
        T1c, UNIc = res['T1'], res['MP2RAGEcorr']
        noncoverged = np.isclose(T1c, 4000.0, atol=2.0) | (T1c == 0)
        b1_prov = dict(source=b1_src, type=b1_map_type,
                       ref_angle_deg=(b1_ref_angle if b1_map_type == 'tfl' else None))

    # ---- 8. non-converged voxels (mostly CSF/vessels) ---------------------
    if fallback_uncorrected:
        fill = mask & noncoverged
        T1c[fill] = T1u[fill]
        if B1c is not None:
            B1c[fill] = np.nan_to_num(B1_out, nan=0.0)[fill]
        log(f"  fallback: filled {int(fill.sum())} non-converged voxels with uncorrected T1")
    else:
        T1c[noncoverged] = 0
        if B1c is not None:
            B1c[noncoverged] = 0
    T1c[~mask] = 0
    if B1c is not None:
        B1c[~mask] = 0

    # ---- 9. write outputs --------------------------------------------------
    t1dir = os.path.join(output, 't1map')
    b1dir = os.path.join(output, 'b1map')
    t1sub = os.path.join(t1dir, 'derivative_files')
    b1sub = os.path.join(b1dir, 'derivative_files')

    _savenii(np.nan_to_num(T1c), uni_img, os.path.join(t1dir, f'{sub}_T1map.nii.gz'))
    _savenii(np.nan_to_num(B1_out), uni_img, os.path.join(b1dir, f'{sub}_B1map.nii.gz'))
    if uni_den is not None:
        _savenii(uni_den, uni_img, os.path.join(output, f'{sub}_UNI-DEN.nii.gz'))

    if keep_uncorrected:
        _savenii(T1u, uni_img, os.path.join(t1sub, f'{sub}_T1map_uncorrected.nii.gz'))
        _savenii(UNIc, uni_img, os.path.join(t1sub, f'{sub}_UNI_b1corrected.nii.gz'))
    if B1c is not None:
        _savenii(np.nan_to_num(B1c), uni_img, os.path.join(b1sub, f'{sub}_B1map_refined.nii.gz'))
    if B1_tfl is not None:
        _savenii(np.nan_to_num(B1_tfl), uni_img,
                 os.path.join(b1sub, f'{sub}_B1map_tfl_crosscheck.nii.gz'))

    prov = dict(
        subject=sub,
        b1_source=('SA2RAGE' if b1_mode == 'sa2rage' else 'B1 map'),
        inputs=dict({k: os.path.abspath(i['path']) for k, i in by.items()},
                    **({'sa2rage': [os.path.abspath(r['path']) for r in sa_recs]}
                       if len(sa_recs) == 2 else {})),
        mp2rage=MP,
        inversion_efficiency=inv_eff,
        b1_voltage_factor=b1_scale,
        t1_b1_slope_ms_per_tenth=t1_b1_slope,
        trflash_supplied_ms=trflash_ms,
        notes=[
            "MP2RAGE TRFLASH (GRE readout TR) is not stored in DICOM; TRFLASH_from and "
            "NZslices_from say where the values came from.",
        ],
    )
    if SA is not None:
        prov['sa2rage'] = SA
        prov['notes'].append(
            "The SA2RAGE settings under 'assumed' were not in the header.")
    if b1_prov is not None:
        prov['b1_map'] = b1_prov
    with open(os.path.join(output, f'{sub}_parameters.json'), 'w') as f:
        json.dump(prov, f, indent=2, default=float)

    log(f"\n  T1 map : {os.path.join(t1dir, sub + '_T1map.nii.gz')}")
    log(f"  B1 map : {os.path.join(b1dir, sub + '_B1map.nii.gz')}")

    if qc:
        try:
            from . import qc as _qc
            _qc.make_qc(uni, T1u, T1c, B1_out, B1_tfl, mask,
                        os.path.join(output, 'qc', f'{sub}_qc.png'))
            log(f"  QC     : {os.path.join(output, 'qc', sub + '_qc.png')}")
        except Exception as e:            # QC is non-essential
            log(f"  (QC figure skipped: {e})")

    tmp.cleanup()
    return dict(subject=sub, t1_corrected=T1c, b1=B1_out, mask=mask, params=prov)
