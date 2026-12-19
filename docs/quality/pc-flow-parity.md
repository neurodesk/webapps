# PC-MRI Flow Quantification (`pc-flow`) Reference Verification

Verification of `@neurodesk/pc-flow` against independent Python (`numpy==2.2.4`, `scipy==1.15.2`, `nibabel==5.3.2` in pinned image `python@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016`), the upstream `PCMCalculator` reference CSV, and `@neurodesk/carotid-flow`.

## Reproducibility

```bash
python3 packages/pc-flow/validation/verify_reference.py \
  --work-dir "$TMPDIR/pcflow-oracle" \
  --emit-fixture packages/pc-flow/test/fixtures/pc-flow-oracle-reference.json
```

All inputs are verified by SHA-256 against Hugging Face commit `5e761108b54e15077da78ae7d1b11adf137e0c37` and `MarkVestergaard/PCMCalculator` commit `4e47bff20d0a7818a7d0402bf2b54ac148a57ab8` (MIT License).

## Acceptance Gates

| Gate | Benchmark | Measured Parity | Status |
| --- | --- | --- | --- |
| **Gate 1 — Dynamic 4D ROI & Upstream CSV** | Real 3T neck carotid 4D ROI (`PCMTest_ph.nii`, 28 frames, `0.36000002 mm²` pixel area) vs NumPy Float64 & `PCMTest_ph_Flow_data.csv` (reconciled by upstream `PCMCalculator.py:478` scale `100 / max(\|ph\|) = 1.00150839`) | Float64 `max \|ΔQ\| = 0.00e+00`, CSV reconciled `max \|ΔQ\| = 4.26e-05 mL/min`, `max \|ΔV\| = 3.95e-06 cm/s`, `max \|ΔA\| = 8.05e-07 mm²` (physical uncorrected `224.831 mL/min`, area `13.603 mm²`) | PASS |
| **Gate 2 — Static-Tissue Polynomial Background Correction & Guards** | Two-pass residual-trimmed magnitude-weighted Householder QR (`constant`, `linear`, `quadratic`) vs NumPy `lstsq` on real neck slice (`7,486` static px for linear), full-FOV synthetic quadratic surface, 10% `+8 cm/s` steady-flow contamination, and adversarial thin strip (`100×3`) & corner patch (`8×8`) | `0` static-mask pixel diffs; `max \|Δsurface\| = 1.55e-15 cm/s`; synthetic quadratic flow err `0.00e+00`; steady-flow bias `0.00e+00 cm/s`; `2/2` extrapolation cases downgraded cleanly to `constant` | PASS |
| **Gate 3 — 2D + Temporal Phase Aliasing Unwrapping** | Real carotid data artificially re-wrapped at `VENC = 45, 40, 35, 30 cm/s`, unaliased `VENC = 100 cm/s`, and two synthetic parabolic vessels peaking at `2.4×VENC` (`130 + 110 cos` and high-diastole `180 + 60 cos`, diastole `120 cm/s > VENC`) | Real re-wrap `VENC 45/40/35`: `max \|Δv\| = 0.00e+00 cm/s` (`0` ROI loop failures); `VENC 30`: `4` rapid-step ROI pixels cleanly flagged & left unmodified; synthetic `2.4×VENC`: `max \|Δv\| = 2.84e-14 cm/s` (`0` loop failures) | PASS |
| **Gate 4 — Sign-Separated Multi-Vessel Auto-Detection & `carotid-flow` Cross-Check** | Sign-separated temporally coherent 8-connected components (`15%` VENC, `≥ 4 mm²`, linear BG, unwrap on) vs SciPy `ndimage.label` and `@neurodesk/carotid-flow` (`detectCarotids`) on the same neck dataset | `8` vessels (`0` mask pixel diffs, `max \|ΔQ\| = 5.68e-14 mL/min`), zero mixed-sign leakage in Vessel 1 (`−320.42 mL/min`); `@neurodesk/carotid-flow` waveform correlation `r = 1.000000` (left `231.31` vs `233.85 mL/min`) and `r = 0.999944` (right `211.03` vs `210.48 mL/min`) | PASS |

## Known Limitations & Design Scope

1. **Global 2·VENC offset identifiability:** Temporal-plus-spatial unwrapping recovers aliased waveforms whenever adjacent frames change by `< VENC` and at least static/vessel-wall tissue is unaliased at the global end-diastolic anchor frame. A spatially uniform, boundary-free region shifted uniformly by `2k·VENC` across all pixels and frames is mathematically unidentifiable from single-VENC phase alone.
2. **Assumed RR interval:** Stroke volumes integrate over the entered cardiac cycle duration (`rrIntervalMs`, default `1000 ms` = `60 bpm`) because NIfTI headers rarely record physiological heart rate.
3. **Explicit phase encoding:** Automatic vendor intensity guessing is intentionally disabled; users select `cm/s`, `radians`, or 12-bit Siemens signed (`±4096` / `±2048`) or unsigned (`0–4095`) encoding explicitly.
4. **Relationship to `carotid-flow`:** `carotid-flow` specializes in automated bilateral neck carotid tracking with interactive mask editing; `pc-flow` generalizes 2D cine PC-MRI quantification to arbitrary vessels and CSF with static-tissue polynomial background correction, aliasing unwrapping, dynamic 4D / multi-label 3D ROI analysis, stroke volumes, and bidirectional flow indices.
