---
"lcmodel": patch
"@neurodesk/lcmodel": patch
---

Fix Bruker ParaVision 360 spectroscopy import and preprocessing in `exes/fida` (rebuilt into `packages/lcmodel/src/lcmodel.wasm`): read dynamic group delay from `acqus`/`acqu` or `acqp` `ACQ_RxFilterInfo`, support multi-coil `PVM_RefScan` (including Bruker `@N*(V)` RLE arrays) with receiver-gain scaling, fall back cleanly to `pdata/<n>/fid_proc.64` and `pdata/<n>/fid_refscan.64` (including 1-coil water references alongside multi-coil spectra), apply `PVM_FrqWorkOffset` carrier-frequency shifts to place water on 4.65 ppm, handle 1-average multi-receiver scans and flat-root Bruker folders, and preserve ParaVision 5.1 FID-A parity.
