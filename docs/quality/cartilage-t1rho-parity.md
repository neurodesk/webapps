# Cartilage T1rho Verification and Container Oracle Parity

`@neurodesk/cartilage-t1rho` is verified live by [packages/cartilage-t1rho/validation/verify_reference.py](../../packages/cartilage-t1rho/validation/verify_reference.py) against three independent references running in pinned Docker containers:

- **DOSMA v0.1.2** (`ad12/DOSMA`, `MonoExponentialFit`, `decimal_precision=None`) and **SciPy v1.14.1** (multi-start Trust-Region Reflective `scipy.optimize.least_squares` with `ftol=xtol=gtol=1e-14` + `scipy.ndimage.distance_transform_edt`) in `python@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016` (`numpy==1.26.4`).
- **qMRLab v3.0.0** (`mono_t2` — `Exponential` and `Linear`, `DropFirstEcho=false/true`) in `vnmd/qmrlab_3.0.0@sha256:72b64db7b881267681699c99fd8c342b56d7d38b918ebcfb996b7e9c2ea1551a`.
  - *Documented upstream bug:* `mono_t2` with `OffsetTerm=true` fails on every voxel in `vnmd/qmrlab_3.0.0` Octave (`lbound: wrong dimensions`, passing two-element bounds for three parameters). Baseline-offset NLLS (`mono_offset_nls`) is therefore validated against multi-start bounded SciPy TRF rather than qMRLab.
- **Published dataset reference maps:** Pala & Paajanen et al. (*MRM* 2024, Zenodo `10533668`, CC BY 4.0, `qmri/t1rho`) and Barbieri, Gatti & Kogan (*JMRI* 2025, Zenodo `13351169`, OAI `9049185`, validation-only — never redistributed on Hugging Face or in offline bundles).

## Measured Parity Results

| Gate | Dataset & Scope | Oracle & Metric | Measured Parity | Gate Limit |
| --- | --- | --- | --- | --- |
| **Gate 1** | **Pala Femoral 500 Hz** (CC BY 4.0, Zenodo `10533668`, `1,404/1,404` valid, `73.9 ms` JS) | Multi-start SciPy 2p TRF (`1e-14`) | `max_abs = 9.41e-07 ms`, `max_sse_ratio = 1.000000000000` | `<= 1e-4 ms` |
| **Gate 1** | Pala Femoral 500 Hz | Multi-start SciPy 3p Offset TRF | `max_abs = 3.26e-06 ms` | `<= 1e-3 ms` |
| **Gate 1** | Pala Femoral 500 Hz | Live DOSMA v0.1.2 (`decimal_precision=None`) | `med_abs = 0.0012 ms`, `max_abs = 0.0625 ms` | `med <= 0.05 ms`, `max <= 0.15 ms` |
| **Gate 1** | Pala Femoral 500 Hz (`40` strided voxels) | Live qMRLab v3.0.0 `mono_t2` Exp / Linear | Exp `max_abs = 0.0103 ms` (`40/40`); Linear `max_abs = 4.26e-14 ms` | `Exp <= 0.05 ms`, `Lin <= 1e-10 ms` |
| **Gate 1** | Pala Femoral 500 Hz | Published complex CS `qmri/t1rho` | JS med `77.54 ms` vs ref `77.11 ms` (`\|Δmed\| = 0.43 ms`, `med\|Δ\| = 0.45 ms`) | `\|Δmed\| <= 0.5 ms` |
| **Gate 2** | **Pala Tibial 200 Hz** (CC BY 4.0, Zenodo `10533668`, `1,750/1,789` valid, `85.1 ms` JS) | Multi-start SciPy 2p / 3p TRF | `2p max_abs = 3.84e-06 ms`; `3p max_abs = 2.06e-06 ms` | `2p <= 1e-4 ms`, `3p <= 1e-3 ms` |
| **Gate 2** | Pala Tibial 200 Hz | Live DOSMA v0.1.2 | `med_abs = 0.0022 ms`, `max_abs = 0.1347 ms` | `med <= 0.05 ms` |
| **Gate 3** | **Validation-Only Clinical 3T OAI Knee MESE $T_2$** (`9049185`, slices `16..20`, `19,569/22,082` valid, `872.2 ms` JS) | Multi-start SciPy 2p / 3p TRF (`dropFirstEcho="yes"`) | `2p max_abs = 1.22e-06 ms`; `3p max_sse_ratio = 1.000000000003` | `<= 1e-4 ms` / `<= 1 + 1e-7` |
| **Gate 3** | Validation-Only OAI `9049185` (`40` strided voxels) | Live qMRLab v3.0.0 `mono_t2` (`DropFirstEcho=true`) | `38/40` converged `max_abs = 0.0077 ms`; JS strictly lower SSE on `2/40` unconverged | `<= 0.05 ms` |
| **Gate 3** | Validation-Only OAI `9049185` | Published Stanford OAI `exp_nlsq/t2.nii` | Femoral `med\|Δ\| = 0.000106 ms`, Tibial `med\|Δ\| = 0.000134 ms` | `<= 1e-3 ms` |
| **Gate 3** | Validation-Only OAI `9049185` (`22,082` cartilage + `161,864` bone voxels) | `scipy.ndimage.distance_transform_edt` (3D anisotropic mm) | **`0` zone mismatches**, `max_abs(dNorm f32) = 2.98e-08`; Deep→Sup gradients: Femoral `+8.33 ms`, Tibial `+8.95 ms`, Patellar `+4.41 ms` | `0` mismatches |
| **Gate 4** | **Synthetic Multi-Basin + True 3D `dz` EDT** | Multi-start SciPy TRF & `distance_transform_edt` | `mono_nls` `15.906082 ms` (`SSE 7810.366415`), `mono_offset_nls` `4.811203 ms` (`SSE 6591.464955`), **`0` 3D EDT mismatches** | Exact match |

## Offline Package Coverage

`packages/cartilage-t1rho/test/fixtures/cartilage-oracle-reference.json` freezes verified DOSMA, qMRLab, and SciPy outputs strictly for the **CC BY 4.0 Pala** voxels and synthetic stress vectors (no OAI voxel signals are committed or redistributed). `pnpm --filter @neurodesk/cartilage-t1rho test` executes 11 offline unit and oracle regression tests in ~100 ms with zero network access.
