---
"@neurodesk/webapp-components": minor
"simcortex": patch
---

Add `{ button: true }` support to `renderInfoIcon()` and `bindInfoTooltips()` with click/tap toggle, outside dismissal, WCAG hover/Escape handling, and sidebar button styling exclusions, plus shared colour-swatch rows, narrow-viewport viewer info wrapping, and `screenshotLabel` on `createViewerToolbar()`.

Draw native and MNI152 mesh crossings as adjustable slice contours and consolidate
navigation and output controls. Improve inferior marker legibility and allow
page scrolling over viewer gutters. Sample immutable segmentation labels in
storage order and apply opacity and class visibility to filled and outlined overlays.

Bound display-only MRI previews while retaining the original validated input for
reconstruction. Keep the soft ribbon deformation input available as a download
with an accessible explanation of its scientific meaning.
