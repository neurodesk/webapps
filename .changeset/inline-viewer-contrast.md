---
"@neurodesk/webapp-components": minor
"n4": patch
"ants": patch
"stardist": patch
"niimath": patch
---

Integrate `<nd-contrast-control>` inline directly into the default `<nd-viewer-toolbar>` row on desktop when fine-pointer single-row space allows (compact `W/L` toggle, 60px numeric fields, dual-thumb slider with middle-bar Level pan, `Auto`, and `Reset` disabled until modified; hidden until a scalar volume loads), while automatically falling back to the `Contrast` button and collapsible second row on coarse touch pointers or narrow/crowded toolbars via `ResizeObserver`. Add `sampleOrderStatsAsync` and `adapter.ensureTargetStats` to refine outlier-safe 2nd–98th percentile statistics for the active target in ~8 ms time-sliced background chunks without blocking volume load, sharing the in-flight scan with `Auto`.
