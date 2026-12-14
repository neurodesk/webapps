# Design system

One stylesheet, one markup vocabulary, shared custom elements and native builders. Every app on the
`imaging-workspace` shell is assembled from the classes defined in
[`packages/components/src/styles/imaging-workspace.css`](../../packages/components/src/styles/imaging-workspace.css)
and the elements and builders exported from `@neurodesk/webapp-components/ui`. The look is
quiet and dense, in the manner of Linear, Raycast and Figma: Inter, neutral greys, one
green from the Neurodesk logo for action, focus and selection, hairline borders, 6px
radii, 48px app bar, 0.8rem sentence-case section titles, 30px controls, 28px status
bar. Apps supply words and science, not CSS.

`test/design-system.test.mjs` enforces this document. Read
[the interface standard](interface-standard.md) for behaviour (what starts
open, what the primary action is called, keyboard and touch rules); this page
covers what things look like and where their styling lives.

## Why apps drifted

Sixteen apps were reviewed on 10 September 2026. The causes, in order of
impact:

1. **The shared package offered chrome, not components.** `mountImagingWorkspace`
   wrapped a sidebar, viewer and status bar but said nothing about what goes
   inside them. `imaging-workspace.css` styled "a button in the sidebar" through
   element and ID selectors (`#processButton`, `#applyBtn`) and left pickers,
   fields, hints, dialogs, consoles and result lists undefined. Every agent
   filled the gap with its own CSS: six different scan pickers, five colour
   sources for the primary button, four disclosure mechanisms.
2. **Two vocabularies with no bridge.** The five inference apps and QSMbly use
   `inference-workspace.css` (`.sidebar-section`, `.btn-primary`,
   `.file-upload-zone`, `.viewer-toolbar`, `.console-container`). Vite apps
   import `imaging-workspace.css`, whose `nd-` classes were near-copies with a
   prefix and nothing for the sidebar body. An agent copying QSMbly's markup
   into a Vite app got unstyled HTML and wrote the CSS again (SYNcro
   re-declared the whole console block; SynthSR hardcoded 44 colours).
3. **The hosted theme chased app markup.** `site/app-theme.css` remaps the
   `--nd-color-*` tokens to the green Neurocontainers palette and then patches
   per-app class names (`.upload-visual`, `.start-hero`, `.modebtn`). Agents
   working in `vite dev` never see the hosted palette, so hardcoded colours
   look fine locally and wrong in production. Colour must flow only through
   tokens; the theme should never need to know an app's class names.
4. **The template was a placeholder.** `pnpm new-app` produced one Run button
   and a "workspace" div, so the first real UI was copied from whichever app
   the agent last touched. The template is now the complete canonical layout.
5. **The audit checked behaviour, not appearance.** `audit:interfaces` verifies
   one app bar, keyboard disclosures and picker attributes, so an app could
   pass with a marketing hero in the viewer and 16px browser-default inputs.
   The design-system test now fails on colour literals, restyled vocabulary,
   free headings, inline styles and hand-written dialogs.
6. **Unreadable sources.** SynthSR and SYNcro were written as single-line
   minified HTML, CSS and JS, which made drift invisible in review.

## The vocabulary

| Region | Markup | Builder |
| --- | --- | --- |
| Section | `<details class="nd-sidebar-section" open><summary class="nd-section-title">Title</summary><div class="nd-section-content">…</div></details>` | `renderSidebarSection()` |
| Nested settings | the same `details` inside a `.nd-section-content` (renders as a small inline disclosure) | |
| Field | `<div class="nd-field"><label for="x">Label <small>unit</small></label><select id="x">…</select><p class="nd-hint">Help</p></div>` | |
| Checkbox | `<label class="nd-check"><input type="checkbox"> Label</label>` | |
| Equal columns | `<div class="nd-row">…</div>` | |
| Input menu | `nd-example-selector`: "Load data or example…", the examples, a divider, **Load files…** and, for scans or an input marked `data-neurodesk-folder`, **Load folder…**. The file actions fill the scope's first scan input (`data-neurodesk-input="image"`), else its first classified input, through the File System Access pickers where the browser has them (their dialogs say Open or Select, not Upload) and the input's own picker elsewhere; its `label.nd-file` gets `.nd-file-merged` and is hidden until the browser refuses the picker | `createExampleSelector()` |
| Scan picker | `<label class="nd-file"><input type="file" data-neurodesk-input="image" multiple><svg…/><span>…</span></label>` + `<p class="nd-file-info">`. Visible only for second and later slots (fixed/moving, masks) | `createFileField()`, `bindFileDrop()` |
| Page drop | The whole window, the NiiVue canvas included, takes file drops and shows `.nd-drop-overlay`. App drop handlers run first; an app that owns a region's drops (a viewer with its own loader) marks it `data-drop-target`. Gradients, models and parameter files go to an input of their kind, everything else to the primary input, replacing it, with **Undo** (`.nd-status-undo`) in the status bar for 8 s; loading an example withdraws it | `bindPageDrop()`, installed by the shell and by `nd-example-selector` |
| App handoff | DICOM View's `select` "Open in another webapp…" lists the site's apps from the registry catalog the shell embeds; choosing one stores the image (or, for `handoff: dicom`, the series' files) and opens that app, whose shell delivers them to its inputs as a page drop. VesselBoost and genomics pipeline apps (via `createHandoffActions` in `@neurodesk/genomics-core/runner`) also use `sendHandoff()` to pass outputs directly to downstream apps on the same host (`vesselcharter` stays `handoff: none` in the registry so DICOM View does not send raw anatomical scans to it). An app that takes handoffs itself marks its body `data-neurodesk-handoff-receiver` | `handoffTargets()`, `sendHandoff()`, `receiveHandoff()` in the shell |
| Registration inputs | `nd-image-pair > nd-example-selector + section.nd-image-slot[data-slot=fixed] + #swapButton + section.nd-image-slot[data-slot=moving] + p#pairMessage.nd-message`; each slot has `.nd-image-slot-header`, `p.nd-file-info`, two `label.nd-file.nd-file-button` pickers (files, folder) and, in the fixed slot, the `#fixedTemplate` select | `createImagePair()`; its example selector is created with `fileActions: false`, so the menu lists only examples and no picker is merged or hidden; templates from `registry/templates.json` through `templatesFor()` |
| Buttons | `.nd-btn.nd-btn-primary` (one per workspace), `.nd-btn.nd-btn-secondary`, `.nd-btn-sm`, `.nd-btn-icon`, `.nd-btn-danger` | |
| Result rows | `<div class="nd-volume-toggle"><button class="nd-view-btn active">View</button><span class="nd-stage-label">Name</span><button class="nd-edit-btn">Edit</button><button class="nd-download-btn">Download</button></div>` | `createResultList` (Edit only for `editable: true` results) |
| Message | `<p class="nd-message error|warning|success|info">` | |
| Help icon | `<span class="nd-info-icon" tabindex="0" aria-label="…">i<span class="nd-info-tooltip">…</span></span>` (or `<button type="button" class="nd-info-icon" aria-label="…">i</button><span class="nd-info-tooltip">…</span>` for tap-activated icons outside a `<label>`) | `bindInfoTooltips()`, `renderInfoIcon()` (`{ button: true }`) |
| Viewer toolbar | `.nd-viewer-toolbar > .nd-view-tabs > .nd-view-tab` (layout) + `.nd-viewer-actions` (Contrast trigger, opacity, colormap) | `createViewerToolbar({ views, contrast, overlay, colormap, download, screenshot, actions })` |
| Image contrast | Compact inline `.nd-contrast-inline` (`nd-contrast-control`) directly in `.nd-viewer-toolbar` when single-row desktop space allows (optional target select, `W/L` toggle, dual-thumb slider with middle-bar Level pan, numeric inputs, Auto and Reset), automatically falling back to `.nd-contrast-trigger` button + collapsible `.nd-contrast-row` on coarse touch pointers or narrow/crowded bars | `createContrastControl()`, `bindViewerContrast()`, `createNiivueContrastAdapter()` |
| Mask editing | `.nd-mask-editor` (second toolbar row under the viewer toolbar) `> .nd-viewer-label + .nd-tool-group > .nd-tool-btn[aria-pressed]`, a Label `select`, `.nd-brush-control`, Undo/Apply/Cancel `.nd-btn-sm`; `.nd-edit-btn` in result rows | `createMaskEditor({ nv, onApply, onCancel, labelNames })`, `createResultList({ onEdit })`; see [mask editing](mask-editing.md) |
| Viewer | `.nd-viewer-canvas-wrapper > canvas + p.nd-viewer-empty + p.nd-viewer-notice` (or `.nd-viewer-split > .nd-viewer-stage + aside.nd-viewer-aside` for a docked results panel that stacks below 1100 px), optional `.nd-viewer-legend` (colour-scale ramp + ticks or inline categorical swatches), then `.nd-viewer-info` | |
| Image comparison | `.nd-compare-grid[data-count] > .nd-compare-panel[aria-current] > button.nd-compare-title[aria-pressed] + canvas`, over the viewer wrapper; two columns, the active panel outlined | |
| Report view | `section.nd-viewer-report[hidden]` inside the canvas wrapper, shown by its own view tab, `.nd-report-controls` (sticky row of `.nd-field`, `.nd-check`, `.nd-btn-sm`), `.nd-report-notes`, `.nd-table-scroll > table.nd-data-table` with `tr[data-flag]` for emphasis. Add `.nd-wrap-words` to the table to keep units and identifiers intact while scrolling horizontally. | |
| Report metadata editor | `.nd-report-form` containing shared `.nd-field` controls and `.nd-sidebar-section` disclosures; uses sidebar field metrics and phone sizing | |
| dicompare report | `.dicompare-*` markup from the renderer, token-styled in the shared sheet | `DicompareReportRenderer` |
| Technical log | `.nd-console-container[data-disclosure].collapsed` with header, Copy, Clear | `createConsole()` |
| Resizable log | `.nd-console-resizer[role=separator]` as the console's first child; the height is `--nd-console-height` on the container | `createConsole({ resizable: true })`, `<nd-console resizable>`, `bindConsoleResize()` for legacy `.console-container` markup |
| Analysis and technical logs | `.nd-console-tabs[role=tablist] > .nd-console-tab[role=tab]` in the header, `.nd-console-panels > .nd-console-output[role=tabpanel]` | `createConsole({ channels: [{ id, label }, …] })`, `<nd-console channels="analysis:Analysis,technical:Technical">` |
| Status (the only place for live progress) | `<footer id="status"><span class="nd-status-label">Status</span><span id="statusText" class="nd-status-text">Drag and drop files</span><span class="nd-status-elapsed"></span><progress></progress><button class="nd-btn-cancel" hidden>×</button></footer>` | |
| Dialog | `dialog.nd-dialog` with `.nd-dialog-header`, `.nd-dialog-close`, `.nd-dialog-body`; `.nd-dialog-highlight`, `.nd-citation`, `.nd-command`, `.nd-dialog-actions` inside | `createInfoDialog()`, `renderCommand()`; a browser agent's prompts (`ui/agentPrompt.js`, loaded by the shell's WebMCP module) |

Sizes are the same on every app: sections 12px/16px padding, controls 30px tall at
0.8rem, field labels 0.84375rem, hints 0.75rem, toolbar tabs 0.75rem and console text 0.7rem monospace. Touch
devices get 44px targets and 16px inputs from the shared media query. Light and
dark come from the hosted theme's tokens (`site/app-theme.css`); apps never set
`color-scheme`. Inter ships with the theme (`site/fonts/`, Latin subset, OFL).

## Colour

Surfaces are neutral greys; green appears only on the app-bar title, the primary button,
focus rings, selection, links and progress. Dark uses the logo green `#6ba442` with dark text on it.
Light uses `#467d25`, because the logo green is only 3:1 on white. `--nd-color-on-primary`
is the label colour on a primary fill. `test/design-system.test.mjs` holds both themes to
AA: text 7:1, muted and dim text 4.5:1 on every surface, primary labels 4.5:1.

Apps served by a SciGet catalogue take sciget.org's look instead: its greys, its orange
accent (`#d97706` on dark, `#b85c00` on light) and the system font stack. The theme
restates the brand tokens under `data-neurodesk-brand="sciget"`, which the catalogue's
`brand.theme` sets ([catalogue sites](catalogue-sites.md)). Apps write no brand-specific CSS.

## Layout rules

- The sidebar is a column of sections. The first section is input (open) and
  starts with the input menu; there is no separate drop box or Add files button
  for the primary input. The second is the task with its primary action (open), later sections are
  output and secondary inputs (collapsed until useful). Nothing else sits in
  the sidebar: About, Cite, Privacy and Standalone are hidden buttons wired
  through `controlsContract`, and the shared app bar shows them.
- On desktop, `mountImagingWorkspace` supplies the sidebar toggle, resize
  separator and full-screen viewer. Drag the separator or use Left and Right.
  Home and End choose the limits (280 and 520 px). Enter or a double-click
  restores the app default (usually 320 px). Collapse retains the chosen width. Use Escape
  or **Exit full screen** to return to the workspace.
- When the input picker replaces an `.nd-file` control, it keeps the short format
  hint from its direct child span. Keep that hint specific to the input.
- The viewer is toolbar, canvas, one-line info bar, collapsed technical log.
  The log opens at 120px. A resizable log grows from its top edge by drag or
  keyboard up to the point where the canvas still has 160px, and keeps its
  size while collapsed. The canvas takes the rest; never give the log a fixed
  larger height in app CSS.
  Before import the canvas shows one sentence in `.nd-viewer-empty`, e.g. "Drop
  an image anywhere, or choose an example." No hero copy, feature chips, logos or
  eyebrow labels. Apps never handle canvas drops themselves; NiiVue's own drop
  loading is pre-empted by the page drop.
  Image-only toolbars wait for the empty state to clear. For custom views or
  actions, set `deferUntilImage: true` only when all tools require an image.
- Give each result an Output row. `createResultList` shows file formats and
  provides Download. Set `viewable: false` for download-only files. Call
  `list.setActive(stage)` after a preview succeeds and `list.setActive(null)`
  when no result is visible. Layers that can be combined keep their checkboxes.
  To offer a grouped download for two or more materialized files, pass
  `archive: createResultArchive("results.zip", onError)`. Mark any original
  file in the list with `isInput: true` to exclude it from the ZIP, direct
  transfers and catalogue suggestions. On multi-app sites the list adds
  **Open in another webapp** after the output rows when a neighbouring app
  accepts an output. Use the shared list for this. Keep separate actions
  for curated transfers that require several related files. If a download
  escapes spreadsheet formulas, use `list.canOpen('CSV')` to decide whether
  to prepare a separate `handoffFile` with the original cell text. A getter
  can defer that work until the user clicks Open. Downloads and archives
  always use `file`. Set `handoffFile: null` on an empty table or a second
  export of the same data to omit it from the picker. Use `canOpenIn(path)`
  to exclude destinations that cannot accept a row, such as Histogram for
  a table with only one observation.
- `createVolumeComparison` supports two aligned, single-frame 3D volumes in
  NiiVue. Supply the original via `setOriginal(file)` only while its result is
  visible. Clear it with `setOriginal(null)` when changing data. The linked
  viewer loads on demand for side-by-side and swipe modes. See N4 for usage.
- Status is one line at the bottom: label, message, elapsed time, a 4px
  progress bar and a small × cancel that appears only while running. Before any
  input it reads "Drag and drop files" (the initial `#statusText`); an app that
  loads before it can take files starts at "Loading…" and then sets it. Once a
  session has inputs, `ProgressManager.reset()` returns it to "Ready".
  On phones the shared workspace pins the footer during timed or cancellable
  operations and reserves room for it below the content.
- Say things once. A field label plus a short `.nd-hint` when needed; no
  paragraphs, no repeated instructions, no "Image workspace" captions.
  Visible help is at most 90 characters; anything longer is an
  `.nd-info-icon` tooltip beside the label or goes to About.
- One `.nd-btn-primary` per sidebar. Everything else is `.nd-btn-secondary`.
- The app opens on this layout. There is no start page, hero or welcome modal,
  and no static footer below the workspace.
- `ProgressManager` drives the status footer (`begin`, `setProgress`, `end`,
  `reset`), including the elapsed counter and the cancel ×. Apps on the older
  `.app-container` grid place the same `footer#status.nd-imaging-status` as
  the grid's last child; the shared stylesheet spans it across both columns.

## What an app may still own

- Scientific widgets with no shared equivalent (a mask brush, a metrics table).
  Style them with `--nd-*` tokens only, in the app stylesheet, under a class
  prefixed with the app name. The budget is 40 lines and zero colour literals.
- The words: section titles, labels, hints, dialog content in `<template>`
  elements, status messages.
- The science: workers, models, volume processing, provenance.

If a shared class is missing or a metric is wrong, change
`imaging-workspace.css`, add a test in
`packages/components/test/workflow-vocabulary.test.js`, and use the class.
Never patch the look inside an app or in `site/app-theme.css`.

## App information: About and Cite

The words in About and Cite are data, not markup. `registry/app-information.yml`
holds, for every app, the packages that run under the hood, one citation per
implemented method, optional builder credits and optional About paragraphs.
The shared statements live there once:

- Builder: "The web application is developed and hosted by the Neurodesk team …"
- Ecosystem: "This app is part of the lightNIIng ecosystem (lightniing.org), which
  aims to make neuroimaging tools widely available for clinical translation."
  The link belongs in About; it is not repeated in the application bar.
- Platform citation: Renton et al. 2024, Nature Methods (Neurodesk).

The build injects the app's entry as one JSON script and `site/app-shell.js`
renders it. Cite is always the shared dialog: the web application, every
method grouped as in the registry, then the platform paper. About keeps the
app's own dialog when it has one and appends "Under the hood" and "About this
app" to it; apps without an About dialog get the registry paragraphs in the
shared dialog. Apps therefore never write citation markup; a new method is one
YAML entry plus one line in `test/app-information.test.mjs`, which fails when
an implemented method has no paper or an app has no entry.

## Adoption

| App | State |
| --- | --- |
| SynthSR, SYNcro | Rebuilt on the vocabulary; app CSS is empty. |
| App template (`pnpm new-app`) | Canonical example; Documentation links to this executable template. |
| MuscleMap | Input menu and page drop replace its drop box and Add File(s) button (14 October 2026); a page drop clears its file list through `nd-replace`. |
| NiiMath | Rebuilt on the vocabulary (28 September 2026): shared picker, layout tabs, status footer, console and information dialog; the app stylesheet is gone. |
| Deface, BrowserQC | Own palette (`--bg`, `--accent`) and `.upload-button` pair. Ratcheted; migrate the picker to `.nd-file` and delete the palette. |
| SurfAnnotate, ZARRo | Specialist sidebars with their own panel styling. Ratcheted; migrate section titles and buttons first. |
| QSMbly and the five inference apps | Already match the reference through `inference-workspace.css`. Their class names map 1:1 (`.sidebar-section` → `.nd-sidebar-section`, `.btn-primary` → `.nd-btn-primary`, `.file-upload-zone` → `.nd-file`, `.viewer-toolbar` → `.nd-viewer-toolbar`, `.console-container` → `.nd-console-container`); migrate when touching them. |
| Easy MP2RAGE | Uses the shared workspace through native ESM components, including file fields, three-plane panels, console, status and result rows. |
| dicompare, MRI2VID | Not on the shell. Out of scope for the vocabulary; the shared app bar is their only common chrome. |

Ratchet values live in `test/design-system.test.mjs` and may only decrease.

## Custom element ownership

Interactive widgets use light-DOM custom elements from the shared package.
Factories return the element itself; append it directly. Keep native details,
buttons, inputs and dialogs. See the [element contract](../../packages/components/docs/components/elements.md)
for registration, events, local control lookup and cleanup.
