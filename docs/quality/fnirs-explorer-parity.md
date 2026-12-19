# fNIRS Explorer Verification and Container Oracle Parity

`@neurodesk/fnirs-explorer` is verified live by [packages/fnirs-explorer/validation/verify_reference.py](../../packages/fnirs-explorer/validation/verify_reference.py) against **MNE-Python v1.9.0** (`optical_density`, `_TDDR`, `beer_lambert_law`, `Epochs`), **SciPy v1.15.2** (`butter` + `sosfiltfilt`), and **wavelength-matched Scholkmann short-channel regression** (matching `mne-nirs` PR #745 / commit `65bd6e8`) inside the pinned container `python@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016` (`numpy==2.2.4`, `h5py==3.13.0`, `mne-nirs==0.7.1`).

## Documented Upstream Divergences & Modeling Choices
- **Short-channel regression wavelength matching (`mne-nirs <= 0.7.3` bug):** Through `mne-nirs` v0.7.3, `short_channel_regression` selected the nearest short channel without filtering by wavelength, regressing every 850 nm long channel against the co-located 760 nm short channel (mismatching 64/128 motor and 25/50 audio channels; fixed upstream in `mne-nirs` PR #745, issue #740, commit `65bd6e8`). `@neurodesk/fnirs-explorer` matches short channels strictly by nominal `wavelengthIndex`, prefers good-SCI short channels by default (`requireGoodShortChannels: true`), and is gated against both `requireGoodShortChannels: false` (matching PR #745) and `true` (default).
- **Cardiac-band SCI filter:** Uses zero-phase 4th-order Butterworth `sosfiltfilt` (`0.7–1.5 Hz`, threshold `0.70`, cardiac-band adaptation of Pollonini et al. 2014) rather than MNE's long linear-phase FIR filter so short personal recordings remain supported. SciPy Butter4 is the exact acceptance oracle; concordance with live MNE FIR SCI is reported separately (`68/68 = 100.00%` on FRESH Motor, `31/33 = 93.94%` on FRESH Audio).
- **Hemodynamic bandpass padding:** Uses SciPy's exact default odd-reflection `sosfiltfilt` `padlen = 27` samples (matching `scipy.signal.sosfiltfilt` to `< 5e-13 µM`). Note that with a `0.01 Hz` high-pass, edge transients can extend tens of seconds from recording start/end; trials near recording boundaries should be interpreted accordingly.
- **MNE-Python `read_raw_snirf` crash on Homer3 missing `landmarkLabels`:** On OpenNeuro `ds005929@1.0.1` (`Motion-Yucel2014`), MNE 1.9.0 raises `TypeError: iteration over a 0-d array` because `landmarkLabels` is absent. Gate 3 therefore reads the HDF5 directly via `h5py` and invokes `mne.preprocessing.nirs._tddr._TDDR`, while verifying that `@neurodesk/fnirs-explorer` parses the file cleanly and withholds quantitative `µM` MBLL under `lengthUnit: "auto"` on the file's implausible ~3 mm declared separation scale.
- **Stimulus amplitudes, unavailable SCI, and exploratory t-statistics:** SNIRF stimulus entries with negative amplitude are excluded from event-locked averaging (whereas MNE `events_from_annotations` ignores amplitude). When sampling rate or recording duration prevents cardiac-band SCI computation, non-flat finite channels are labelled `unchecked` (`sci_unavailable`) rather than `good` and are excluded from cortical grand-average HRF and preferred good-SCI short-channel pools; constant/flat channels are always marked `bad` (`flat_signal`). Per-channel task-window t-statistics are descriptive and uncorrected for multiple comparisons.

## Measured Parity Results

| Gate | Dataset & Scope | Stage / Oracle | Measured Max Abs Error | Gate Limit |
| --- | --- | --- | --- | --- |
| **Gate 1a** | **FRESH Motor** (`ds005963@1.0.0`, CC0, `68` pairs, `30` trials, `1.24 s` JS, default good-SCI SCR) | OD vs MNE `optical_density` | `5.33e-15 OD` | `<= 1e-13 OD` |
| **Gate 1a** | FRESH Motor | SCI vs SciPy Butter4 (`0.7–1.5 Hz`) | `6.99e-15` (`68/68 = 100%` vs MNE FIR) | `<= 1e-12` |
| **Gate 1a** | FRESH Motor | TDDR vs MNE `_TDDR` (`padlen=0`) | `7.09e-15 OD` | `<= 1e-11 OD` |
| **Gate 1a** | FRESH Motor | Wavelength-matched SCR vs Scholkmann | `1.66e-14 OD` | `<= 1e-13 OD` |
| **Gate 1a** | FRESH Motor | MBLL vs MNE `beer_lambert_law(ppf=6.0)` | `6.19e-13 µM` | `<= 1e-12 µM` |
| **Gate 1a** | FRESH Motor | Bandpass (`0.01–0.20 Hz`) vs SciPy Butter4 | `4.23e-13 µM` | `<= 1e-11 µM` |
| **Gate 1a** | FRESH Motor | HRF (`motor`, `n=30`) vs MNE `Epochs` | `1.60e-14 µM` (`S13_D18 +0.2463/-0.1008 µM`) | `<= 1e-12 µM` |
| **Gate 1b** | **FRESH Motor** (`requireGoodShortChannels=false`, matching `mne-nirs` PR #745 `65bd6e8`) | Full pipeline vs MNE/SciPy | `HRF max_abs = 1.72e-14 µM` (`S6_D2 +0.2475/-0.0925 µM`) | `<= 1e-12 µM` |
| **Gate 2a/b** | **FRESH Audio** (`ds005964@1.0.0`, CC0, `33` pairs, `Speech`/`Noise`/`Control`, `0.72 s` JS) | OD / SCI / TDDR / SCR / MBLL / BP / HRF | `5.12e-15` / `4.55e-15` (`31/33 = 93.94%` FIR) / `6.99e-15` / `4.17e-14` / `9.61e-13` / `2.85e-13` / `3.30e-14 µM` (`Speech S5_D2 +0.1136/-0.0254 µM`) | All pass |
| **Gate 3** | **Homer3 Motion-Yucel2014** (`ds005929@1.0.1`, CC0, `50 Hz`, `19,700` samples, `0.77 s` JS) | OD / TDDR vs `h5py` + MNE `_TDDR`; MBLL withheld on ~3 mm geometry | OD `8.44e-15 OD`; TDDR `2.45e-12 OD` (over `1.25 OD` head-shake artifacts); `mbllAvailable = false`; `35` deduped events | `<= 1e-11 OD` |
| **Gate 4** | **Synthetic Chunked+Gzip+Shuffle HDF5** (`+1.50 µM` HbO / `-0.50 µM` HbR + `0.25 OD` step + systemic `0.12 Hz`) | Direct MBLL vs MNE; SCR & TDDR recovery | Direct MBLL `1.89e-14 µM`; clean peak `+1.5196 / -0.5010 µM`; motion-step recovered peak `+1.2698 µM` | Exact / `< 0.05 µM` |

## Offline Package Coverage

`packages/fnirs-explorer/test/fixtures/fnirs-oracle-reference.json` freezes verified CC0 MNE-Python v1.9.0 and SciPy v1.15.2 slice-level reference outputs (a 400-sample `S13_D18` excerpt covering exact MBLL, exact 200-sample `_TDDR`, exact Butter4 SCI, and exact `0.01–0.20 Hz` Butterworth bandpass) plus dataset summary counts. `pnpm --filter @neurodesk/fnirs-explorer test` executes 11 offline unit, geometry-safety, privacy, CSV formula-neutralization, multi-wavelength, and slice-oracle regression tests with zero network access.
