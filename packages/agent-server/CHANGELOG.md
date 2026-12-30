# @neurodesk/agent-server

## 0.1.1

### Patch Changes

- f65d3fe: Upgrade all NiiVue 1.0 webapps and `@neurodesk/runtime-support` to `@niivue/niivue@1.0.0-rc.295`, replace vendored FreeBrowse with published `freebrowse@2.6.2` (hiding its remote-URL form in embedded local hosts), upgrade `@niivue/nv-mcp` to `1.0.0-rc.296`, and bump `niimath` to `@niivue/niivue@0.69.0`. Add the shared `applyLabelColormap` helper to `@neurodesk/webapp-components` and migrate all `setColormapLabel` callers, migrate ZARRo measurements to `VectorAnnotation` and active read tracking (and note NiiVue `rc.295`'s zoomed vertical-column slot expansion and stricter 2 GiB mosaic LOD planning; default 8 GiB budget is unchanged), add an ISIZE-checked raw-DEFLATE gzip fallback for bad-CRC NIfTI scans in TopoFit (NiiVue `rc.295` otherwise uses strict browser `DecompressionStream("gzip")`), and guard against WebGPU-default NiiVue prereleases (`< 1.0.0-rc.26`) across manifests, overrides, and the lockfile.
- 2911aaa: Upgrade `@niivue/niivue` to `1.0.0-rc.300` across all NiiVue 1.0 apps and `@neurodesk/runtime-support` (and `@niivue/nv-mcp` to `1.0.0-rc.301`), and integrate NiiVue's new tiled-volume, electron microscopy, and multi-format slide capabilities into ZARRo:

  - Add `slices-256` / `slices-384` / `slices-512` / `focus` / `uniform` / `interactive` budget plans (`BUDGET_PLANS`, `slicesFloorLevel`, `setBudgetPlan`) and 3D render modes (`volume`, `mip`, `slices`, `cinematic-faster`, `cinematic-better`), automatically upgrading eligible tiled scalar volumes to a `slices` 3D coarse floor for flicker-free path-traced cinematic rendering.
  - Integrate `@niivue/nv-ext-em` (`registerEmLoaders`, `stackSlices`, `naturalOrder`) for MRC/CCP4/DM3/DM4 electron microscopy volumes and calibrated multi-slice EM stacks, with automatic nanometre-scale rulers and measurements (`nm`).
  - Integrate `@niivue/nv-ext-tile` (`n5Store`, `precomputedStore`, `openSlide`) to stream N5 and Neuroglancer Precomputed (`precomputed://`) 3D volumes through ZARRo's multiscale pipeline and open OpenSlide/TIFF/SVS, DICOM-WSI, DICOMweb, IIIF, Deep Zoom, and FITS slides in a lazy-loaded `NVSlide` view.

## 0.1.0

### Minor Changes

- 72cbb8d: Hosted apps can hand their NiiVue viewer to an AI agent on the same computer. `automation.agentConnection()` and `createAgentControl()` connect the page to a local nv-mcp server only after the person chooses **Connect an agent**, and report the connection in the app's status bar. The new `neurodesk-mcp` command (`@neurodesk/agent-server`) is that server for Node, accepting pages from `https://webapps.neurodesk.org` and localhost. It refuses a malformed request or frame without stopping, keeps serving when a client resets its socket, and closes a refused socket once it has answered. Brain Extraction shows the control as a preview when opened with `?agent` (or `?agent=<port>`). Its Privacy text says what a connected agent can read: screenshots of the viewer, and the names, dimensions, intensity statistics and display settings of the loaded images. An agent that runs on a cloud model sends what it reads to its provider. Chrome asks to allow local network access, and Safari cannot connect. Firefox connected without a prompt in one test on macOS. App builds bundle nv-mcp's browser client, which loads only when an agent connects or calls it. The components list nv-mcp as a devDependency, so command-line installs of the components carry neither nv-mcp nor the MCP server stack, and the components' type declarations compile without it.
