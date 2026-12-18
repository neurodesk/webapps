# study-deidentify

De-identify, deface, scrub and rename an MRI, CT, PET, or NM study. The pipeline is `packages/study-deidentify`
(pure, tools injected); this app adds the interface, the browser tools and the viewer.

## Privacy invariants

These hold in every change. A test that needs one relaxed is wrong.

- Original identifiers live in memory only: the study index, the naming CSV rows and the
  ledger (`main.js`, section 4). Nothing writes them to `localStorage`, IndexedDB, OPFS,
  a `title` attribute, an `aria-label`, the status bar or the technical log.
- The status bar and the log name a series by its new path or its row number. Text that
  did not originate in the app (a thrown error, a tool's message) passes `safe()` first,
  which applies the ledger's redactor.
- dcm2niix receives the source files under neutral names (`i000001.dcm`) and its log is
  not forwarded (`browser-tools.js`). Do not pass `onLog` through to the console.
- An image reaches the sink only through `runStudy`, after defacing, scrubbing and the
  residual-identifier scan. The app never writes to a sink itself.
- The naming key and the study CSV hold original identifiers. They are direct downloads
  (`downloadFile`) and never enter the result list, which feeds "Open in another webapp",
  the output folder, the ZIP or an automation artifact.
- `Clear study` and `pagehide` drop the study, the ledger and the plan.
- The table shows original identifiers in cells only. "Hide original identifiers" replaces
  them with the participant's source key and the series number.

## Contracts

- `src/config.js` is pure and runs under Node: labels, hints, the policy-to-controls
  mapping, the series defaults behind the Advanced settings, and the table's row model
  (`planRows`). Put logic there, with a test, before reaching for the DOM.
- The method menu, its hints, the preset menu and the action menus in `index.html` must
  equal `config.js`, `automation.json`, `@neurodesk/deface`'s `METHODS` and the package's
  `defaultPolicy`; `test/config.test.js` holds all of them.
- Changing any field-group control sets the preset to `selective`. Choosing `strict` or
  `clinical_research` writes every control from `defaultPolicy(preset)`.
- The Advanced settings and the per-row Include and Defacing choices reach `buildPlan` as
  series defaults (`studyForPlan`). A naming CSV row that sets `include` or `deface` wins,
  and the table locks that control.
- The run resolves `default` to the chosen method first (`resolveMethods`), so the report
  states the method that ran.
- dcm2niix runs once per series with `-ba n -f series`: the sidecar must still hold every
  identifier for the ledger, and the fixed stem makes dcm2niix's own suffixes (`_e2`,
  `_ph`) recognisable to the package.
- The folder picker opens in the click on "Choose output folder…", never inside the run:
  user activation does not survive an `await`.
- An undefaced export needs the explicit "Allow exporting without defacing" tick
  (`allowUndefaced` in automation), passed to both `buildPlan` and `runStudy`. Never
  derive it from a naming CSV's `deface=none` rows. `runBlockers` states why the run is
  disabled, in `#planMessage`.
- A finished run's archive and naming key stay downloadable while settings change
  (`stale`); only a new run, a new study or Clear study drops them. The table then shows
  the new plan, not the old results.
- A series that was not saved is explained from the report's closed `reasonCode`
  (`REASON_LABELS`), never from the thrown error's text. A stopped folder run reports the
  new folder's name and the number of files left (`sink.cleanup`), never a source path.
- Automation resets every sidebar control to `CONTROL_DEFAULTS` and clears the per-row
  choices before it applies its parameters, so a run is its parameters and nothing else.
- Automation (`deidentify-study`) always writes the ZIP sink. The `mapping` input is a
  file with `record: "count"`, so no file name or content reaches the report.
- The viewer attaches NiiVue on the first "View" (`qc-viewer.js`). The side-by-side
  comparison is offered only for a single-volume series whose method keeps the input grid
  (not the robustfov methods), and closes on return to the Study tab.
- MindGrab's assets are staged under `mindgrab/` by the Vite plugin in `vite.config.js`,
  as in `apps/deface`; the MNI template and face mask are the pins of
  `packages/deface/model.manifest.json`, fetched through `fetchModel`.
