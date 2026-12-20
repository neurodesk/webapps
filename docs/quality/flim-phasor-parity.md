# FLIM Phasor Reference Parity (`@neurodesk/flim-phasor`)

This document records the 4-gate container-oracle verification of `@neurodesk/flim-phasor` against **PhasorPy 0.6**, **lfdfiles 2025.3.16**, and **NumPy 2.2.4** inside the pinned offline Docker container (`python@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016`).

## Reproduction

```bash
python3 packages/flim-phasor/validation/verify_reference.py --work-dir "$TMPDIR/flim-probe"
```

The committed offline fixture lives at `packages/flim-phasor/test/fixtures/flim-phasor-oracle-reference.json` and is checked offline during `pnpm --filter @neurodesk/flim-phasor test`.

## Pinned Real Examples (CC BY 4.0)

1. **Zebrafish Embryo TCSPC + Fluorescein IRF Reference** (FLUTE, Zenodo `10.5281/zenodo.8046636`, Gottlieb et al., *Biol. Imaging* 2023, CC BY 4.0):
   - `embryo_tcspc_256.tif` (56 × 256 × 256 uint16 DEFLATE, deterministic 2×2 photon-summed binning of `Embryo.tif`, preserving all 31,348,436 photons)
   - `fluorescein_ref_64.tif` (56 × 64 × 64 uint16 DEFLATE, deterministic 8×8 photon-summed binning of `Fluorescein_Embryo.tif`, preserving all 5,342,209 photons and the exact 56-bin global IRF histogram)
   - Parameters: 80 MHz, harmonic 1, $\tau_{\text{ref}} = 4.0\text{ ns}$, median 3×3 ×2 (applied before thresholding), $I \ge 100$ photon sum.
2. **Fixed CFP / CFP-YFP FRET** (LFD Workshop, Zenodo `10.5281/zenodo.8411056`, Digman & Gratton, CC BY 4.0):
   - `cfp_and_cfp_yfp.ref` (unmodified `CFP and CFP-YFp.ref`, 1,310,720 bytes, 80 MHz Lambert frequency-domain FLIM)
   - Parameters: 80 MHz, harmonic 1, median 3×3 ×2, $I \ge 9000$, FRET donor $(0.72, 0.45) \Rightarrow \tau_D = 1.2418\text{ ns}$, background $(0.60, 0.41)$, $f_{\text{bg}} = 0.10$, $f_{\text{fret}} = 1.0$, max distance $0.05$.

## Gate Summary

| Gate | Scope | Measured Max Error / Outcome |
|---|---|---|
| **Gate 1** | Normal lifetime $\tau_N$, FRET trajectory (incl. $E=1$ limit & $h=1,2$), discrete geometric-series exponential, shifted band-limited IRF calibration recovery | $\tau_N$: `4.44e-16`; FRET: `4.44e-16`; discrete DFT: `8.33e-17`; calibrated $\tau$: `3.55e-15` |
| **Gate 2a** | Zebrafish Embryo TCSPC + Fluorescein IRF (65,536 px, 53,219 valid; $h=1,2$ raw & calibrated, exact NaN-aware median, $\tau_\phi, \tau_m, \tau_N$, Cursor 1/2) | Pixel max abs error: `2.66e-15` (raw/cal/med $\le 4.44\times 10^{-16}$); Cursor 1 = 26,367 px ($\tau_\phi = 0.877\text{ ns}$), Cursor 2 = 15,203 px ($\tau_\phi = 0.587\text{ ns}$) |
| **Gate 2b** | Fixed CFP / CFP-YFP FRET `.ref` (65,536 px, 4,094 valid, 4,087 FRET-mapped, 731 outside semicircle, 0 outside unit disk) | Pixel max abs error vs float64 oracle: `1.11e-15` (FRET $E$: `5.55e-17`); vs float32 `phasorpy.io.phasor_from_simfcs_referenced`: `6.99e-08`; Cursor 1 donor $E = 2.9\%$, Cursor 2 FRET $E = 23.3\%$ |
| **Gate 3** | `.r64` zlib decoding (exact & `lfdfiles.simfcsr64_write`), photon scaling ($\times 17.5$), common circular bin shift ($+13$ bins), absent h2 / bin-mismatch / uncalibrated guards | `.r64` exact: `0.0`; `lfdfiles`: `0.0`; scaling: `8.88e-16`; circular shift: `6.66e-16`; all guards pass |
| **Gate 4** | Committed offline fixture parity against live container oracle | **PASS** (exact counts, medians within `1e-12`) |

### Note on NaN-Aware Median Filter, $\tau_N$ Sign Guard, and CFP Frequency
- On NaN-free neighborhoods (`cfp_and_cfp_yfp.ref`), `@neurodesk/flim-phasor`'s nearest-edge median filter matches `phasorpy.phasor.phasor_filter_median` to `0.0`. On windows bordering intrinsically `NaN` pixels (such as the 442 zero-photon corner pixels in `embryo_tcspc_256.tif`), `phasorpy==0.6`'s Cython quickselect has an even-count ordering bug (e.g., returning `5.5` instead of `3.5` on `[[4,5,2],[NaN,3,8],[7,0,1]]`), so Gate 2a validates pixel-by-pixel against an exact NumPy `np.median` padded-window oracle (`max abs error = 4.44e-16`).
- For unphysical negative-phase pixels ($s \le 0$), `@neurodesk/flim-phasor` returns `NaN` for normal lifetime $\tau_N$ (whereas `phasorpy` returns a finite negative/wrapped value). On all physical pixels ($s > 0$), $\tau_N$ matches `phasorpy.phasor.phasor_to_normal_lifetime` to $\le 1.8 \times 10^{-15}$.
- Example 2 (`cfp_and_cfp_yfp.ref`) uses `80.0 MHz` following `phasorpy@v0.6/tutorials/applications/phasorpy_fret_efficiency.py`. FRET efficiency $E$ along the phasor trajectory is frequency-invariant; apparent lifetimes in nanoseconds scale inversely with $f$.
