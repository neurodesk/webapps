---
"@neurodesk/webapp-components": minor
"@neurodesk/runtime-support": patch
"@neurodesk/agent-server": patch
"@neurodesk/desktop": patch
"niimath": patch
"spinalcordtoolbox": patch
"topofit": patch
"zarro": patch
---

Upgrade all NiiVue 1.0 webapps and `@neurodesk/runtime-support` to `@niivue/niivue@1.0.0-rc.295`, replace vendored FreeBrowse with published `freebrowse@2.6.2` (hiding its remote-URL form in embedded local hosts), upgrade `@niivue/nv-mcp` to `1.0.0-rc.296`, and bump `niimath` to `@niivue/niivue@0.69.0`. Add the shared `applyLabelColormap` helper to `@neurodesk/webapp-components` and migrate all `setColormapLabel` callers, migrate ZARRo measurements to `VectorAnnotation` and active read tracking (and note NiiVue `rc.295`'s zoomed vertical-column slot expansion and stricter 2 GiB mosaic LOD planning; default 8 GiB budget is unchanged), add an ISIZE-checked raw-DEFLATE gzip fallback for bad-CRC NIfTI scans in TopoFit (NiiVue `rc.295` otherwise uses strict browser `DecompressionStream("gzip")`), and guard against WebGPU-default NiiVue prereleases (`< 1.0.0-rc.26`) across manifests, overrides, and the lockfile.
