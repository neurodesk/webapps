# Cardiac Cine (`cardiac-cine`) Reference Verification

Verification of `@neurodesk/cardiac-cine` against an independent Python (`numpy==2.2.4`, `scipy==1.15.2`, `nibabel==5.3.2`, `h5py==3.13.0`, `pydicom==2.4.4`) reference running in digest-pinned image `python@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016`.

## Reproducibility

```bash
python3 packages/cardiac-cine/validation/verify_reference.py \
  --work-dir "$TMPDIR/cardiac-probe" \
  --write-fixture packages/cardiac-cine/test/fixtures/cardiac-cine-oracle-reference.json
```

All upstream archives are verified by SHA-256 (`Mouse1.h5`: `6eca6048…`; `SCD_IMAGES_05.zip`: `e65a818f…`; `scd_manualcontours.zip`: `93d8e06d…`), and derived examples are pinned immutably at Hugging Face commit `f94ea8c11cfe7ec77e677ade00e9ebac823b3cf8`.

## Acceptance Gates

| Gate | Benchmark | Measured Parity | Status |
| --- | --- | --- | --- |
| **Gate 1 — Real 9.4 T Mouse (`Mouse1.h5`)** | Shah et al. (*JCMR* 2026, `GPL-3.0-only`), 128×128×10×20 (`0.1×0.1×1.0 mm`, `TR 5.0 ms`, ED=0, ES=8, HR unmeasured → CO `null`) | Exact integer counts (`7467/2268` LV, `10863/11882` Myo); `max \|Δscalar\| = 1.78e-14`; `EDV = 74.67 µL`, `ESV = 22.68 µL`, `EF = 69.63%`, `Mass ED = 114.06 mg`, `W_ed = 0.995 mm`, `W_es = 1.487 mm`, `Thickening = +49.42%`, `40` papillary hole px filled on slices 6–7; **exact voxel-by-voxel ED & ES 3D wall-thickness map parity `max \|Δvoxel\| = 0.00 mm` across all 163,840 voxels** | PASS |
| **Gate 2 — Real 1.5 T Human (`SC-N-11`, CC0-1.0)** | Sunnybrook Cardiac Data (`SCD0004401`, pinned `CINESAX_9`), winding-invariant closed-boundary rasterization, oblique DICOM RAS affine (`1.3672×1.3672×8.0000 mm`, `HR 67 bpm`, ED=19, ES=7, ES myocardium absent) | Exact integer counts (`7516/2917` LV, `5771/0` Myo); `max \|Δscalar\| = 1.42e-14`; `EDV = 112.39 mL`, `ESV = 43.62 mL`, `EF = 61.19%`, `CO = 4.61 L/min`, `Mass ED = 90.61 g`, `W_ed = 7.34 mm`, `Endo equiv-radius = -32.86%`; ES mass/wall/map cleanly `null`; basal-descent flag on ED-only slice 8 | PASS |
| **Gate 3 — Analytical Torture & Invariance Phantoms** | Closed & `90°`/`240°` open C-rings (`W = 8 mm`), `5.5 mm` vs `17 mm` infarct step + papillary/stray islands, `2:1` anisotropy + `0.4` shear, `24` rotation/reflection(`det<0`)/slice-reversal AHA combinations (`12` RV-centroid + `12` manual `septalAngleDeg`), `20`-frame periodic vs `16`-frame incomplete PER/PFR | `max \|Δdiscrete\| = 0.00e+00`; open C-rings `< 0.05 mm` continuum bias; infarct step `< 0.20 mm`; `24/24` RV & manual AHA orientation combinations invariant; incomplete `16`-frame cycle uses non-periodic boundaries (`PFR = 186 mL/s`, zero wraparound spike) | PASS |
| **Gate 4 — Contract & Adversarial Guards** | Single-frame, constant-volume, non-integer float mask, singular affine, swapped LV/myo topology warning, BSA indexing | `6/6` rejection & warning contracts verified | PASS |

## Known Scope & Limitations

1. **Geometric descriptors vs material strain:** Equivalent-radius shortening and radial wall thickening are area- and contour-derived geometric descriptors (not feature-tracking or tagged-MRI intramyocardial material strain) and do not assume material point correspondence across through-plane basal descent.
2. **Anatomical AHA naming:** Disabled by default (`geometric_only`). Enabling anatomical AHA 17-segment naming requires an explicitly confirmed `sliceOrder` and either an RV mask (using RV-centroid orientation as a geometric approximation to RV insertion points) or a user-supplied `septalAngleDeg`.
3. **Prospective ECG triggering:** Frame timing for PER/PFR is never inferred from `heartRateBpm` alone; unmeasured heart rates leave Cardiac Output unavailable.
