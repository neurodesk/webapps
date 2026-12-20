# @neurodesk/emg-explorer

Pure-JavaScript surface EMG conditioning, amplitude envelope extraction (moving RMS, rectified low-pass, Hilbert), Teager–Kaiser Energy Operator (TKEO) burst detection, Welch PSD spectral metrics, and contiguous spectral fatigue tracking.

## CLI Usage

```bash
emg-explorer recording.csv -o results/ --input-unit uV --notch 50
emg-explorer recording.csv.gz -o results/ --sample-rate 1000 --report report.json
emg-explorer self-check
```

## Outputs

- `channels.csv` — Per-channel QC, RMS amplitudes, SNR, whole-recording MDF/MNF, burst counts, and fatigue slopes.
- `bursts.csv` — Detected TKEO burst onsets, offsets, durations, mean/peak RMS, iEMG, and burst MDF/MNF.
- `fatigue.csv` — Contiguous active-epoch windowed RMS, MDF, MNF, and band power.
- `envelopes.csv` — Downsampled amplitude envelope time series.
- `summary.json` — Complete structured summary JSON.
- `provenance.json` — Run parameters, metadata, and input paths.
