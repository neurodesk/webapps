# Runtime support instructions

## FreeBrowse viewer (topofit, spinalcordtoolbox, dicomview)

- `packages/runtime-support` pins the published `freebrowse` npm package (`2.6.2`) on the `@niivue/niivue` `1.0.0-rc.295` release shared across all NiiVue 1.0 apps (`pnpm-workspace.yaml` overrides `freebrowse>@niivue/niivue` so only one NiiVue 1.0 copy is installed). FreeBrowse's eye button sets a volume's `visible` flag (niivue/mono#224), and `loadDrawing` handles permuted images natively (rc.25+). A volume is shown only when `visible` is not false and its opacity is above 0: code that reacts to `volumeUpdated` checks both, and code that shows a volume itself also sets `visible: true` (SCT's `SctViewer`, TopoFit's 3D anatomy clip).

- The shadow root takes `src/freebrowse-viewer/workspace-subset.css`, not the whole workspace stylesheet: the rules of `base.css` and `imaging-workspace.css` that can match inside it. It is generated and committed; run `pnpm --filter @neurodesk/runtime-support build:freebrowse-styles` after either stylesheet changes. Its unlayered `* { margin: 0; padding: 0 }` overrides Tailwind's layered utilities in FreeBrowse, so dropping it changes the layout.

## Package side effects

- `package.json` `sideEffects` lets bundlers drop unused modules. List any new module that acts when merely imported (workers, service worker, UMD globals).

## dcm2niix

- `dcm2niix-client` imports `@niivue/dcm2niix` only with `import()` (and `import type`), keeping it out of entry chunks. `traverseDataTransferItems` is the shared components walker because drop handlers call it synchronously. Copy a `FileList` before the first `await`.
- Every app converts with the one `@niivue/dcm2niix` version pinned exactly in `packages/runtime-support` (also `packages/lcmodel`, `packages/mri2vid`, `apps/dicompare`; bump them together). Bundled apps import `@neurodesk/runtime-support/dcm2niix-client` (`readImageFiles`, `readImageSeries`, `readDiffusionSeries`, `runDcm2niix`); bundler-less apps use the shared `DicomController`/`createDicomConverter` on `dcm2niix/index.jpeg.js`, which `scripts/vendor-runtime-support.mjs` stages from npm in each such app's `prebuild` (`test/shared-imaging-refactor.test.mjs` enforces it). Never commit a dcm2niix build or write app-local conversion glue.
- Every path passes `-f %p_%t_%s`: dcm2niix 1.4's default name starts with the input folder, which can name a patient, and downloads derive from output names. Upstream has no default deadline; the shared paths set 120 s.
- The `read*` functions keep partial output (some series failed) and throw only when no image is produced; `runDcm2niix` rejects any exit code but 0 or 3.
- The 1.4 glue is browser-only: Node passes the sibling `.wasm` as `wasmBinary` (`@neurodesk/node-drivers/dcm2niix` takes the glue URL and does this).
- The composite site shares one `dcm2niix-jpeg` WASM family (`runtime-assets/manifest.json`); each app keeps its worker and glue in its own service-worker scope. A version bump changes its sha256 there.
- dwi2trx keeps its own drop walker (`src/dwi2trx/files.ts`) because it stops at 20 000 files during the walk; upstream's walker has no limit.
