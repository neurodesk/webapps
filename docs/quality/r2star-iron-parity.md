# R2* & Iron Container-Oracle Parity Verification

This document records the live reference verification of `@neurodesk/r2star-iron` and `apps/r2star-iron` against the pinned **SciPy v1.15.2 / NumPy v2.2.4 / NiBabel v5.3.2** Docker container (`python@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016`).

## Verification Setup

- **Live verification script:** `packages/r2star-iron/validation/verify_reference.py`
- **Host-owned offline fixture:** `packages/r2star-iron/test/fixtures/r2star-oracle-reference.json`
- **Pinned example dataset commit:** Hugging Face `neurodeskorg/webapps@5c077a639d649198db711ae2a51fc4f00b8417e5`
  - **Example 1 (`abdomen-inphase-3t`):** Zenodo `4762501` (CC BY 4.0, UKRIN-MAPS, Siemens Prisma 2.894 T, `128 × 128 × 5 × 12`, 12 nominal in-phase echoes `4.61–55.32 ms`)
  - **Example 2 (`iron-fecl3-vials-3t`):** Zenodo `10868361` (CC BY 4.0, `qsgrc`, Siemens Prisma_fit 3 T, `128 × 128 × 1 × 11`, 11 echoes `4–24 ms`, 12-vial $\text{NiCl}_2 / \text{FeCl}_3$ phantom)

## Gate Results

| Gate | Model / Scope | Sample | Measured JS vs Container Oracle | Tolerance | Status |
|---|---|---|---|---|---|
| 1 | `mono_exp` vs multi-start analytic-Jacobian SciPy TRF | 500 stratified real voxels (486 interior) | `max \|ΔR2*\| = 1.69e-5 s⁻¹`, `max rel ΔR2* = 1.15e-7`, `max rel ΔSSE = 3.02e-14`, `max \|ΔR²\| = 9.44e-15` | `\|ΔR2*\| < 1e-3`, `rel ΔSSE < 1e-12`, `\|ΔR²\| < 1e-10` | PASS |
| 2a | `sqexp` (Feng 2013) vs SciPy TRF | 500 stratified real voxels (481 interior) | `max \|ΔR2*\| = 6.71e-4 s⁻¹`, `max rel ΔR2* = 9.81e-7`, `max rel ΔSSE = 1.87e-14`, `max \|ΔR²\| = 1.45e-8` | `\|ΔR2*\| < 2e-3`, `rel ΔSSE < 1e-12`, `\|ΔR²\| < 1e-7` | PASS |
| 2b | Seeded noncentral-$\chi$ Monte Carlo ($N = 2000$, $R_2^* = 400\text{ s}^{-1}$, voxelwise adaptation of Feng 2013) | $N_c \in \{1, 4, 8\}$ | `sqexp` bias `+2.94% ± 0.88%`, `+2.90% ± 0.90%`, `+3.34% ± 0.95%`; `mono_exp` `-10.9%` to `-77.6%`; `offset` `+19.9%` to `+45.8%` | `\|sqexp\| < 6%`, `mono_exp ≤ -10%`, `offset ≥ +15%` | PASS |
| 3a | `offset` (Wood 2005) vs SciPy TRF | 500 stratified real voxels (483 interior) | `max \|ΔR2*\| = 2.28e-5 s⁻¹`, `max rel ΔR2* = 5.82e-7`, `max rel ΔSSE = 4.60e-14`, `max \|ΔR²\| = 2.34e-14` | `\|ΔR2*\| < 2e-3`, `rel ΔSSE < 1e-10`, `\|ΔR²\| < 1e-10` | PASS |
| 3b | `truncation` (safe He 2013-inspired $R^2$ truncation) | 500 stratified voxels + 5 iron vials + 81 water-bath voxels | `0` echo-count mismatches, `max \|ΔR2*\| = 1.69e-5 s⁻¹`, `81/81` water-bath voxels retained all 11 echoes, `vial_380` truncated to 5 echoes (`359.11 s⁻¹`) | `0` mismatches, `\|ΔR2*\| < 1e-3`, zero water-bath collapse | PASS |
| 4 | `wls_loglin` (centered + bound refit) & all 6 LIC calibrations | 500 real voxels + 36 LIC points | WLS `max \|ΔR2*\| = 7.11e-14 s⁻¹`, `max rel ΔS0 = 3.57e-15`; LIC `max \|Δ\| = 0.0 mg Fe/g dw` | `\|ΔR2*\| < 1e-11`, `rel ΔS0 < 1e-11`, `\|ΔLIC\| < 1e-13` | PASS |

## Phantom High-Iron Vial Cores (`10868361`, 5×5 Core Mean Curves)

| Vial | `mono_exp` ($\text{s}^{-1}$) | `sqexp` ($\text{s}^{-1}$) | `offset` ($\text{s}^{-1}$) | `truncation` ($\text{s}^{-1}$, echoes) |
|---|---:|---:|---:|---:|
| `vial_81` | 81.21 | 80.71 | 81.21 | 81.21 (11) |
| `vial_155` | 156.20 | 154.79 | 156.20 | 156.20 (11) |
| `vial_235` | 232.45 | 232.86 | 246.02 | 232.45 (11) |
| `vial_305` | 297.32 | 307.56 | 320.74 | 297.32 (11) |
| `vial_380` | 335.05 | 376.58 | 468.40 | 359.11 (5) |

## Reproducing Locally

```bash
python3 packages/r2star-iron/validation/verify_reference.py --work-dir "$TMPDIR/r2star-probe"
```

Omit `--write-fixture` for read-only verification; pass `--write-fixture packages/r2star-iron/test/fixtures/r2star-oracle-reference.json` to regenerate the tracked host-owned offline fixture.
