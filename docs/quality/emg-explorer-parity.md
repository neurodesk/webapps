# `emg-explorer` Numerical Parity & Reference Validation

`@neurodesk/emg-explorer` is validated against `SciPy 1.15.2` / `NumPy 2.2.4` inside the digest-pinned Python container `python@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016` (invoked offline with `--network none --user "$(id -u):$(id -g)"`) via `packages/emg-explorer/validation/verify_reference.py`.

## Pinned Real Human sEMG Examples (Both CC BY 4.0)

| Example | Source & License | File & Checksum | Preparation & Unit Provenance |
|---|---|---|---|
| 1. Posterior chain prone hip extension (8 ch, 1000 Hz) | HipBridgeEMG — Scheurer, Tedesco, O'Flynn & Brown (2025), *Gait & Posture* (`10.1016/j.gaitpost.2025.07.236`), Zenodo `10.5281/zenodo.17465228` (**CC BY 4.0**) | `e83df390-phe-1.csv.gz` (`890,368` B, SHA-256 `fbca95bdddf6ddabbced2c772c15f213f164edb2773361676e13292b94e785de`) | Uploaded **verbatim unmodified**. Voltage unit `mV` is inferred from BTS FREEEMG hardware scale (~0.002 mV rest, ~0.5–1.0 mV peak); Zenodo metadata does not specify voltage units explicitly. |
| 2. Bilateral biceps pushups to failure (2 ch, 1000 Hz) | Syed et al. (2025), *CCIS* 2328 (`10.1007/978-3-031-78572-6_2`), Zenodo `10.5281/zenodo.18023374` (**CC BY 4.0**) | `biceps-pushups-fatigue.csv.gz` (`444,754` B, SHA-256 `e5539f84e78fa60ab980a549890adc5e7ec16ca9894ae63fb09c22e70817bc06`; plain CSV SHA-256 `c13982d49ad8ac2c846ced489cd068536ae2a0756945be415afa30eaf1e16dfd`) | Deterministically extracted by `packages/emg-explorer/validation/prepare_example.py`: contiguous Set 4 segment `index ∈ [118+175000, 118+213999]` (`39,000` samples, zero dropped samples), scaled from inferred Volts → µV (`× 1e6`), gzipped with `filename='biceps-pushups-fatigue.csv'`, `mtime=0`, `compresslevel=9`. |

## 4-Gate Oracle Results

### Gate 1 — Analytical & Synthetic Ground Truth (Seed 42)
- `80 Hz` integer-cycle tone (`A = 3.0`): MNF error `5.75e-10 Hz`, MDF vs SciPy `1.42e-14 Hz`, Bluestein Hilbert max error `9.49e-13`.
- Equal-amplitude `60 + 140 Hz` two-tone: MNF error `1.18e-7 Hz` (vs `100.0 Hz`), MDF vs SciPy `1.32e-6 Hz`.
- `50 Hz` and `60 Hz` zero-phase IIR notch (`Q = 30`, 10 s interior): attenuation **`-71.09 dB`** (`50 Hz`) and **`-81.13 dB`** (`60 Hz`), passband `80 Hz` loss `< 0.03 dB`.
- Linearly chirped contraction (`130 → 70 Hz` over `30 s`, true slope `-2.0 Hz/s`):
  - Padded with 3 s rest at each end: MDF slope `-1.9984 Hz/s`, MNF slope `-1.9986 Hz/s`, $R^2 = 0.999999$.
  - Continuous 30 s contraction without rest (`continuousActivity` fallback): MDF slope `-1.9988 Hz/s`, MNF slope `-1.9985 Hz/s`, $R^2 = 0.999999$.
- 3-burst band-limited Gaussian train (`[2.0–4.0 s]`, `[6.0–8.5 s]`, `[11.0–13.0 s]`, 20 dB SNR): detected **3/3 bursts**, max onset/offset error **`24.0 ms`** (`<= 30 ms`).

### Gate 2 — Real-Data SciPy 1.15.2 Parity (All 10 Channels Across Both Examples)

| Metric | Example 1 (8 ch, 44,330 samples) | Example 2 (2 ch, 39,000 samples) | Gate Tolerance |
|---|---:|---:|---:|
| Conditioned waveform max abs error | `2.90e-12 µV` | `5.23e-12 µV` | `<= 1e-8 µV` |
| Moving RMS envelope max abs error | `3.99e-12 µV` | `1.29e-11 µV` | `<= 1e-8 µV` |
| Rectified LP envelope max abs error | `2.04e-11 µV` | `2.86e-11 µV` | `<= 1e-8 µV` |
| Bluestein Hilbert envelope max abs error | `4.34e-09 µV` | `7.38e-09 µV` | `<= 1e-8 µV` |
| TKEO smoothed envelope max rel error | `6.09e-15` | `5.48e-15` | `<= 1e-8` |
| In-band Welch PSD max rel error | `1.16e-13` | `9.37e-14` | `<= 1e-10` |
| Whole MDF/MNF/SNR/baseline/peakRMS | `2.84e-13` | `7.39e-13` | `<= 1e-10` |
| TKEO burst boundary integer sample error | **`0 samples`** | **`0 samples`** | `0 samples` |
| Fatigue slope / $R^2$ / $p$-value max error | `2.24e-14` | `2.55e-15` | `<= 1e-10` |

### Gate 3 — Invariance & Failure Guards
- `mV` vs `µV` unit conversion (`×1000`): max relative error `6.97e-15`.
- Arbitrary `×3.7` amplitude scaling: scale-invariant metrics `2.45e-15`, linear RMS ratio error `1.19e-14`, quadratic band-power ratio error `6.49e-16`.
- Sign flip (`-x`): `0.0` relative error.
- All malformed/edge guards verified: ragged CSV, blank cell, `NaN`, BOM-less UTF-16, irregular timestamps (`> 1%`), Nyquist violation, `N < 64`, 100% flatline channel, and `< 0.25 s` short recording.

### Gate 4 — Offline Frozen Fixture
Committed fixture: `packages/emg-explorer/test/fixtures/emg-explorer-oracle-reference.json`. Live real-data parity against SciPy 1.15.2 is verified by `packages/emg-explorer/validation/verify_reference.py`, while `packages/emg-explorer/test/emg-explorer.test.mjs` re-runs the deterministic Gate 1 synthetic engine checks offline against the committed fixture alongside quantized ADC-count, dropout, and strict parser regression tests.
