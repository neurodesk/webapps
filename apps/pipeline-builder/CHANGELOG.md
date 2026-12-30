# pipeline-builder

## 0.3.20261230

### Patch Changes

- 53c2287: Handle edge-case inputs and clearer warnings across MR-spectroscopy, QSMbly, Easy MP2RAGE, PhantomKit, and Pipeline Builder:

  - **MR-spectroscopy (`lcmodel`)**: Keep metabolite names and ratios on LCModel prior-outlier rows (`+`/`-`), pair infix and hyphen/dot water references (`P-act`/`P-ref`, `P.act`/`P.ref`, `SVS-ref.nii.gz`), warn when an unsuppressed water scan is loaded as a metabolite spectrum, and show specific loader errors for missing companion files or truncated TWIX files.
  - **QSMbly (`qsmbly`)**: Order multi-echo magnitude and phase files by sidecar `EchoTime` when complete, check annotated echoes before running, let removing JSON sidecars clear wrong echo times without discarding manual order, and show validation and run errors in the status bar.
  - **Easy MP2RAGE (`easy-mp2rage`)**: Read BIDS MP2RAGE sidecar fields (applying slice partial Fourier to scalar `NumberShots` and ignoring B1/SA2RAGE sidecars), note preset or assumed parameters, normalize `-0.5..0.5` and lightly overshooting resampled UNI inputs while refusing out-of-range UNI or millisecond timing parameters.
  - **PhantomKit (`phantomkit`)**: Report template alignment quality (foreground Dice, correlation, and NMI), warn in the status bar, report, and exports when alignment is poor, and retry transient HTTP errors when downloading pinned phantom templates.
  - **Pipeline Builder (`pipeline-builder`)**: Catch step cycles, self-references, and undeclared workflow inputs in step conditions before export while warning on unknown step parameters or unrecognized condition syntax.

- 15c0d2f: Scope NeuroFlow WASM validation in `pipeline-builder` to the subset of catalog tools referenced by the workflow's steps, eliminating O(total-catalog-size) JSON reparsing on every step edit and binding check.
- Updated dependencies [4308431]
- Updated dependencies [1edb503]
- Updated dependencies [3b74b63]
- Updated dependencies [79cad65]
- Updated dependencies [813b07e]
- Updated dependencies [4980af0]
- Updated dependencies [2a773a7]
- Updated dependencies [7889509]
- Updated dependencies [7889509]
- Updated dependencies [a72c04c]
- Updated dependencies [d37c324]
- Updated dependencies [143efd0]
- Updated dependencies [3771a99]
- Updated dependencies [7889509]
- Updated dependencies [e5bb8a1]
- Updated dependencies [57d7cd4]
- Updated dependencies [20602fb]
- Updated dependencies [6aa9c25]
- Updated dependencies [c35b57d]
- Updated dependencies [7bb26bb]
- Updated dependencies [85025fb]
- Updated dependencies [b1a3f1f]
- Updated dependencies [781ac80]
- Updated dependencies [1ba1091]
- Updated dependencies [0f1fb3e]
- Updated dependencies [781ac80]
- Updated dependencies [db5a0bc]
- Updated dependencies [7ab0d1f]
- Updated dependencies [866b000]
- Updated dependencies [462553f]
- Updated dependencies [c1ece03]
- Updated dependencies [711a8f8]
- Updated dependencies [360d6a6]
- Updated dependencies [915a7cf]
- Updated dependencies [3f35cec]
- Updated dependencies [cf29a26]
- Updated dependencies [ec1f1fb]
- Updated dependencies [7e6a226]
- Updated dependencies [2561cf8]
- Updated dependencies [12a05b1]
- Updated dependencies [26af0f2]
- Updated dependencies [3f5657b]
- Updated dependencies [6c35f9c]
- Updated dependencies [4b8670f]
- Updated dependencies [83597e6]
- Updated dependencies [0252eb4]
- Updated dependencies [f65d3fe]
- Updated dependencies [2911aaa]
- Updated dependencies [340dd99]
- Updated dependencies [c3f08e0]
- Updated dependencies [33d2ee0]
  - @neurodesk/webapp-components@0.30.0

## 0.3.20261213

### Minor Changes

- Add a four-step Data Science workflow that cleans and scales measurements, fits a regression and profiles the result.

## 0.2.20261124

### Patch Changes

- 94d6e09: In a browser that offers WebMCP, every app registers tools with the browser's built-in AI agent. The agent can read what the app does, load any of its examples, use the files you already opened or ask you to choose others, run any operation and wait for its report, run it again with other settings without asking for the files again, move and restyle the viewer, and save an output of the run it names. When it needs a decision, it asks you in a dialog that says an AI agent is asking, and closing the dialog declines. It uses files you opened in the app only after you confirm them in a dialog that lists them. It loads data from a web address only after you allow that address, the viewer gets that one file and not a redirect, and for a ZARRo store the dialog names the store's address, under which ZARRo then reads without following a redirect. It changes only how the viewer shows images, never their data or position, it never removes what the viewer shows unless the dialog says so, and it cannot capture the viewer or save images from it. When you use the page yourself, a request the agent already started does nothing more, and before it uses its files or the results of its latest run again it asks you in one dialog that names them and what that run was given, its files and the address it read; declining releases them. A dialog names what it asks about as it is when it opens, and if that changes before you allow it, it shows the change in place and asks again; loading the same example again is no change, and on the third change the dialog closes as declined. Escape, the close button and a click beside the dialog all decline, also after it showed a change. After you allow it, the agent gets that run's report and outputs exactly as the run ended, even if the page shows other results by then. Opening other files, picking an example or a handoff releases them at once, so it never runs on or reports an earlier examination by mistake. It can read what the viewer shows at any time, as you see it. Each app's Privacy dialog says what such an agent can read and do. Browsers without WebMCP load none of this. No browser enables WebMCP by default yet: Chrome offers it behind a testing flag, and each catalogue can hold an origin trial token for its host.

  Automation contracts can mark a parameter `required: true`. Easy MP2RAGE's acquisition values, QSMbly's echo times and field strength and micro-sam's prompts are now required, and the desktop contract schema and NeuroFlow tools accept and publish the mark.

- Updated dependencies [dce0e7f]
- Updated dependencies [94d6e09]
  - @neurodesk/webapp-components@0.29.0

## 0.2.20261119

### Patch Changes

- Updated dependencies [3db69e4]
  - @neurodesk/webapp-components@0.28.1

## 0.2.20261113

### Patch Changes

- Updated dependencies [3ae3eb4]
- Updated dependencies [3f0eab6]
  - @neurodesk/webapp-components@0.28.0

## 0.2.20261111

### Patch Changes

- Updated dependencies [d643e8d]
- Updated dependencies [3beb743]
- Updated dependencies [a2675b9]
- Updated dependencies [8fca61b]
- Updated dependencies [83f5bb1]
- Updated dependencies [65a2e2b]
  - @neurodesk/webapp-components@0.27.0

## 0.2.20261109

### Patch Changes

- Updated dependencies [6ca6f49]
  - @neurodesk/webapp-components@0.26.0

## 0.2.20261108

### Patch Changes

- Updated dependencies [fbe693d]
- Updated dependencies [af1bc1e]
- Updated dependencies [7539ad5]
- Updated dependencies [aa722fe]
- Updated dependencies [8327887]
- Updated dependencies [6102c59]
  - @neurodesk/webapp-components@0.25.0

## 0.2.20261104

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.24.0

## 0.2.20261103

### Patch Changes

- Updated dependencies [491c3ce]
  - @neurodesk/webapp-components@0.23.0
- 6f1b30f: Show a problem with an imported step whose name contains a dot (`bad.name`) against that step, not against a step named by the text before the dot. A problem that names no step in the workflow is listed in the workflow summary instead of being dropped.
- Updated dependencies [8e9346d]
- Updated dependencies [239dedd]
  - @neurodesk/webapp-components@0.22.4

## 0.2.20261031

### Patch Changes

- a77947a: Validate with the NeuroFlow v0.3.1 core, which tags its optional-output warnings with an issue code, and recognize the core's warning by that code rather than its wording when dropping the builder's duplicate.
- 32292e4: Validate with the NeuroFlow v0.3.2 core, which reads spec 0.1.3 workflow documents, accepts an absent value for a workflow output marked optional, and does not warn when an optional output feeds an input with a default. The builder no longer keeps its own copy of the optional-output warning: the core reports it once, with the same paths.
- 45f9b81: Validate with the NeuroFlow v0.6.0 core. It reports an `unknown-field` error for any key a workflow declaration does not allow, an `input-undeclared` error for a reference to an undeclared workflow input, and a `constant-invalid` error for a constant that does not match its input. The builder's own undeclared-input check is removed. Its constant check now reports only what the core does not (per-item array limits), so each problem is reported once.
- 29370a4: Validate with the NeuroFlow v0.7.0 core. It reports a `local-id-invalid` error for an input, context field, step or output name that does not match the spec's local identifier pattern, and tags the error for a workflow output that does not reference a step output with `output-ref-not-step`. Point the run instructions at the v0.7.0 release, where a run fails when a workflow output not marked `optional` is not produced.
- Updated dependencies [d8ac48c]
- Updated dependencies [b84a269]
  - @neurodesk/webapp-components@0.22.3

## 0.2.20261030

### Patch Changes

- 1e81185: Store array parameters such as QSMbly echo times, Easy MP2RAGE acquisition values and SeedSeg folds and models as typed JSON arrays. Their fields accept a JSON array or comma-separated values, check each value against the declared item type, range and choices, and show an error in place without changing the saved value. Number fields also reject text, fractional integers and values outside their range. Validation reports an imported constant that does not match its parameter type, which the NeuroFlow core does not check.
- Keep the saved parameter and show an inline error when a numeric field contains an incomplete number such as `1e`.
- 5b7e5f1: Refuse an imported workflow whose steps, bindings, inputs or outputs are not objects, instead of opening it and breaking every later edit until New. Report a reference to an undeclared workflow input as an error, which the NeuroFlow core does not check. A builder check that fails no longer hides the core's own issues.

## 0.2.20261029

### Patch Changes

- 57d9266: Validate with the NeuroFlow v0.3.0 core, which checks array item counts and warns when an optional tool output feeds a required input or a workflow output. Preserve the document's specification version during import and export so 0.1.2 item bounds remain valid. Point the run instructions at the v0.3.0 release and document cancellation limits.

## 0.2.20261027

### Patch Changes

- 46d4ee1: Adopt NeuroFlow v0.2.1. Its `neuroflow-mcp` inspects FSL gradient tables, so generated tool inputs now declare `bval` and `bvec` formats again and the runtime rejects a swapped pair before launch. `bval-bvec`, which names a pair of files, has no inspector and stays only in `neurodesk/data`. The `neuroflow` CI job builds the v0.2.1 commit, and the docs point to the release's prebuilt binaries and their `SHA256SUMS`. Exported workflows need `neuroflow-mcp` 0.2.1 or later.
- Updated dependencies
  - @neurodesk/webapp-components@0.22.2
- Updated dependencies
  - @neurodesk/webapp-components@0.22.1

## 0.2.20261024

### Minor Changes

- Preserve array workflow inputs, allow steps to move up and down without losing their bindings, and show input-count and optional-output warnings in Export.

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.21.1
- Updated dependencies [328cb77]
  - @neurodesk/webapp-components@0.20.1
- Report a valid workflow in the console after its errors are corrected, while retaining warnings that require a runtime check.
- Reject imported workflow bindings whose known gradient format is incompatible with the input. Validate the full document before enabling export, so a bvec file cannot feed a bval input or vice versa.
- Updated dependencies [14a8b29]
- Updated dependencies [a028e96]
- Updated dependencies [650ce5f]
- Updated dependencies [343c256]
- Updated dependencies [941884c]
  - @neurodesk/webapp-components@0.20.0
- Updated dependencies
  - @neurodesk/webapp-components@0.19.3
- State that the DWI preprocessing template requires at least two nonzero diffusion shells for its required NODDI ICVF output, and pin the revised hosted example.
- Add a DWI preprocessing template that passes acquisition metadata and gradients through denoising, Gibbs removal and motion correction, extracts a mask from the corrected mean b0, and supplies the corrected series to NODDI and tractography.
- Document how to execute exported workflows with the pinned NeuroFlow v0.2.0 runtime and the Neurodesk desktop suite. Add macOS CI checks that build that upstream runtime and execute the shipped T1 and DWI workflows through their real scientific operations, verifying output hashes and image contents.
- Use the same application title in the catalog, automation contract and About dialog so catalog interaction checks match the displayed app name.
- Preserve workflow inputs referenced by step conditions when clearing or replacing bindings and removing steps.
- Bind optional data inputs to matching earlier output roles and prefer the nearest matching image or gradient source across the workflow. Keep corrected DWI images ahead of derived maps and preserve brain-extracted inputs for SynthSeg. Label sources that need runtime checks and list them after clean choices, excluding known b-value and b-vector format mismatches.
- Updated dependencies
  - @neurodesk/webapp-components@0.19.2

## 0.1.20261024

### Minor Changes

- 6b704d9: Add Pipeline builder, a new app in the Pipelines category. It chains Neurodesk app operations into a NeuroFlow workflow, offers only the bindings the vendored NeuroFlow WebAssembly validator accepts, and exports `.workflow.json` files that `neuroflow-mcp` runs. The page publishes the generated tool catalog under `neuroflow/` as a NeuroFlow registry, and ships a T1 segmentation template (N4 → brain extraction → SynthSeg).

### Patch Changes

- Updated dependencies [bd5f3a8, 0066f60]
  - @neurodesk/webapp-components@0.22.0
- Updated dependencies [941884c]
- Updated dependencies [a028e96]
- Updated dependencies [650ce5f]
- Updated dependencies [343c256]
- Updated dependencies [941884c]
  - @neurodesk/webapp-components@0.21.0
- Updated dependencies [3a7e5bb]
- Updated dependencies [72cbb8d]
  - @neurodesk/webapp-components@0.20.0
- 39604c4: Changing a step's binding now drops a workflow input once no step reads it, so an exported workflow never declares an input that `neuroflow-mcp` would require and nothing uses. When the tool catalog cannot load, the automation `validate` operation fails with the load error and the drop zone accepts no workflow. Exported workflows need NeuroFlow 0.2.0 or later.
