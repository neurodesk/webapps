# @neurodesk/flim-phasor

Pure-JavaScript Fluorescence Lifetime Imaging Microscopy (FLIM) harmonic phasor transform, IRF calibration, spatial median filtering, apparent/normal lifetime mapping, FRET quenching trajectory efficiency mapping, and circular phasor-ROI cursor back-projection.

## CLI Usage

```bash
flim-phasor sample_tcspc.tif -o results/ --reference fluorescein_irf.tif --reference-lifetime-ns 4.0 --frequency-mhz 80
flim-phasor cfp_fret.ref -o results/ --frequency-mhz 80 --enable-fret --donor-lifetime-ns 2.5 --report report.json
flim-phasor self-check
```

## Outputs

- `metrics.csv` — Whole-image and per-cursor median/IQR g, s, τ_φ, τ_m, τ_N, Δτ, and FRET efficiency E.
- `tau_phi.tif` — Float32 phase lifetime map (ns).
- `tau_mod.tif` — Float32 modulation lifetime map (ns).
- `phasor_gs.tif` — 3-plane Float32 stack `[intensity, g, s]`.
- `cursor_mask.tif` — Uint8 phasor-ROI back-projection mask (`0`=none, `1`=Cursor 1, `2`=Cursor 2, `3`=overlap).
- `fret_efficiency.tif` — Float32 FRET efficiency map in `[0, 1]` (written when `--enable-fret` is set).
- `provenance.json` — Run parameters, inputs, and full summary JSON.

## TIFF Format Support

The zero-dependency Node CLI supports Classic TIFF and BigTIFF greyscale stacks (little/big endian, strips/tiles) with Uncompressed, LZW, Deflate/zlib, and PackBits compression (Predictors 1, 2, and 3). JPEG and ZSTD TIFF compressions are not supported in the standalone CLI; re-save with Deflate, LZW, or uncompressed TIFF if needed.
