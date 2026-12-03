# JavaScript and TypeScript correctness checks

Run `pnpm lint` for the correctness gate and the existing workspace syntax and
TypeScript checks. `pnpm lint:correctness` runs the source inventory gate alone;
`pnpm test:lint` exercises its canaries in a temporary repository under `TMPDIR`.
The copy includes current working source and reuses installed dependencies; deliberately
broken fixtures never enter the working checkout or its Git index. The `correctness` job of the independent `quality`
workflow runs the latter checks without building apps or installing scientific runtimes.

The root ESLint configuration applies correctness rules to every owned JS/TS
source returned by Git, including new untracked files. This includes apps,
shared packages, scripts, tests and the app template. Declarations are checked by
TypeScript instead. Committed third-party distributions and compiler glue are
excluded by exact path with a reason in `scripts/quality/lint-inventory.mjs`.
Imported apps and scientific ports remain covered. A coverage check fails if an
ignore or missing configuration removes required rules from any owned file.
Inline ESLint disable comments cannot bypass the gate.

ESLint's TypeScript parser currently requires the TypeScript 5 compiler API.
The private `scripts/quality` workspace pins that API separately from the
repository's TypeScript 7 command-line compiler. Linting parses TypeScript but
does not replace semantic type checking. JavaScript uses browser and Node
globals because some shared modules run in both environments; worker file names
add an explicit ban on `document` and `window`. The shared cross-origin
isolation script is deliberately dual-purpose and receives the general globals. This check does not infer whether
every browser API is safe in a worker.

The initial findings have been resolved; the baseline is currently empty.
The gate can record reviewed existing diagnostics in
`scripts/quality/lint-baseline.json`. Each entry fingerprints the file path,
rule, message and offending source line, with a count for duplicate occurrences.
Changing the defective line or adding a new occurrence fails. Moving an
unchanged line within its file keeps its identity. Deleting a finding and
adding the identical defective line elsewhere in the same file is also
indistinguishable; the baseline is not a substitute for review. Resolved entries also fail
until their entries are removed, so the baseline cannot silently grow stale.


Fix a finding in the source and delete only its matching baseline entry. Do not
regenerate the baseline to make a new error pass. Fatal parser errors can never
be baselined. The new-app template imports the root configuration; use the root
command for the complete repository gate. Package `pnpm lint` tasks delegate to the same inventory and baseline for their
workspace. Generated assets and other workspaces are outside that scoped check.

The app ESLint wrapper files remain part of the generator contract. Use the
package `pnpm lint` command for scoped inventory and baseline handling; direct
`eslint .` invocation does not implement that repository gate.

## Typed promise handling

`scripts/quality/typed-projects.mjs` lists the TypeScript projects whose
sources are checked against their real strict TypeScript project for
`@typescript-eslint/no-floating-promises` and
`@typescript-eslint/no-misused-promises`. A source is a directory, covering every
`**/*.{ts,tsx,mts,cts}` file below it, or a single file. New source files in
those directories receive both rules; the project's `include` must cover them.
The coverage check fails when either rule is missing, when `void promise`
counts as handled, or when a file is typed by another project.

The lint parser does not report semantic errors: an unresolved import becomes
`any` and hides the promise it returns. Before linting, `scripts/lint.mjs`
therefore compiles each selected project with the pinned TypeScript 5.9.3 in
`scripts/quality`, the compiler that builds the lint program, and fails if it
does not compile. Parser failures cannot be recorded in the lint baseline. The
apps' own `tsc --noEmit` checks still run as before.

Await work whose completion is needed before the next mutation. At synchronous
browser callbacks, attach a rejection handler that reports the failure through
the existing status path. `void promise` alone does not pass. Async functions
passed to callbacks that expect `void` also fail; use a synchronous callback
that invokes the task with explicit rejection reporting.

To add a project, make its tsconfig compile with the pinned compiler, add it to
`typed-projects.mjs`, fix every finding in the same change, and add a behavioral
test showing a failure reaches the app's status bar or caller. Do not record
promise findings in the baseline.

### Inventory

Counted on 2026-10-14 with both rules enabled against each project's program.
JavaScript remains covered by the correctness rules; enabling `checkJs` for the
entire catalog is a separate migration.

| Project | TS sources | Project and TS 5.9.3 check | Findings | State |
| --- | --- | --- | --- | --- |
| Zarro (`apps/zarro/src`) | 29 | `apps/zarro/tsconfig.json` compiles | 0 | Typed since PR #245 |
| Deface (`apps/deface/src`) | 7 | `apps/deface/tsconfig.json` compiles | 2: 1 floating, 1 misused, both in `main.ts` | Typed; findings fixed |
| BrowserQC (`apps/browserqc/src`) | 7 | `apps/browserqc/tsconfig.json` compiles | 3: 2 floating, 1 misused, all in `main.ts` | Typed; findings fixed on 2026-10-17, adaptations in `upstream.json` |
| Root agentic tests (`test/agentic`, `test-utils/agentic-browser.ts`, `e2e.config.ts`) | 3 | `tsconfig.agentic.json` compiles | 0 | Typed; `test:e2e:types` still compiles it with TypeScript 7 |
| DWI2TRX (`apps/dwi2trx/src`) | 21 | `apps/dwi2trx/tsconfig.json` compiles | 10 floating, all in `main.ts` | Typed; findings fixed |
| Dicompare (`apps/dicompare/src`) | 140 | `apps/dicompare/tsconfig.json` compiles | 86 after upstream sync: 34 floating, 52 misused | Typed; findings fixed on 2026-10-17, adaptations in `upstream.json` |
| Components automation (`packages/components/src/automation`) | 12 JS (plus transitive `src/file-io/*` imports compiled by `checkJs`) | `packages/components/tsconfig.automation-lint.json` compiles (`allowJs` + `checkJs`) | 3 floating (`app-automation.js`, `await-pipeline-step.js`) | Typed JS pilot; findings fixed on 2026-11-26 (`src/file-io/{DicomController,detectFiles,download,hash,NiftiUtils}.js` are type-checked transitively) |

The root agentic tests had no findings: their promises are already awaited.
Their project now includes `test/agentic/**/*.ts` so a new file in a
subdirectory is typed rather than rejected by the parser.

BrowserQC's opacity callback now uses the existing serial queue, which reports
failures to the status bar and technical log and continues with the next task.
Its teardown only calls synchronous APIs, including niimath `dispose` and
NiiVue `destroy`, so it returns `void` to both `pagehide` and Vite HMR.
Every release step runs even if another fails; teardown then reports any errors.
Cleanup revokes the active manual run's status ownership before aborting it.
Late cancellation, completion and queue failures cannot replace a teardown error.
The production regression starts a real segmentation worker and checks that its
termination and run settlement preserve the teardown failure. Idle teardown and
normal manual worker failure, retry and cancellation are also covered.
Failed-load recovery and queued opacity/display changes are behavioral coverage;
that test also passed before the opacity callback change. Its seven sources compile
with the pinned TS 5.9.3. Dicompare's upstream adaptation is described below.

Deface's findings were both teardown paths. `pagehide` discarded the
`cleanup()` promise, so a teardown failure became an unhandled rejection; it
now reports through the status bar and technical log like a failed task.
Vite's HMR client awaits a dispose callback's promise before importing the
updated module, although its type says `void`. `src/vite-hot.d.ts` declares
the promise overload so the callback keeps that ordering and handles its
rejection. `e2e/automation.spec.js` makes teardown fail and checks the status
bar, the technical log and the absence of page errors.

DWI2TRX's strict project uses the same flags as Zarro's, plus Node types for
the `src/dwi2trx/*.test.ts` files run by `node --experimental-strip-types`.
Its errors were missing declarations, not unsound code: `@neurodesk/dwi2trx`
now ships `tensor.d.ts` and `gradients.d.ts`, and the shared package types the
`./file-io/nifti` export and a new `./file-io/download` export, which the app
imports instead of the untyped `./file-io` index. Automation operations take
the shared `OperationContext`. Eight findings were event callbacks that
discarded a task's promise and two were `updateGLVolume` calls that are now
awaited. Each callback attaches a rejection handler that writes to the status
bar and technical log (`src/dwi2trx/failures.ts`). A tensor fit or tracking run
marks the failure it already showed, so the handler does not overwrite it, and
logs a run superseded by a newer input without changing that input's status.
`e2e/automation.spec.js` fails a fit started from the button and checks one
status error, one log entry and no page errors. That test also exposed a
startup race: the view queue was declared after the viewer's startup `await`,
so files chosen during startup failed with a temporal dead zone error.

Dicompare's rollout follows the upstream `d3d0879` sync, which brings in its
promise-failure fixes, bundled field dictionary and unused-code removal. The
synced source had 86 promise findings across 136 TypeScript files. The project
now has 140 sources, including the callback adapter and behavior suites;
three files already deleted upstream were removed after verifying no callers.
Synchronous React and timer callbacks use `asyncCallback`, which reports
rejections through the technical log and shared status footer. Callers that
already await an operation keep its promise; in particular, opening a saved
session remains busy until its loader settles. The thumbnail queue waits for
each renderer and clears rejected pending entries, allowing the same file to
retry. Superseded previews cannot report false errors or replace a newer image.
The changes preserve the empty lint baseline and upstream adaptations live in
`apps/dicompare/upstream.json`.

Clipboard copying rejects when both browser methods fail. Citation, schema-link
and DOI callers await it, so `asyncCallback` reports failures through the same
store. The read-only schema viewer mounts the existing technical log and an
activity footer without initializing Python. Its footer stays in the viewport.
The workspace retains its existing footer layout.

The production schema-download regression compares the actual downloaded JSON
with the pinned installed Python exporter and validates it in that separate
runtime. It checks defined empty `contains` constraints and arbitrary acquisition
keys, including `__proto__`, `constructor` and `prototype`. Invalid modality
values must still fail for each named acquisition. The CLI's `build-schema`
reference remains a separate check and does not establish browser-export parity.

Zarro's stream buffer annotations require ArrayBuffer storage, normalizing the
encoded bytes once before streaming; compressed contents are unchanged. NiiVue 1.0.0-rc.14's `setFocus` and `setBudget`
return its `refocus` barrier, which resolves on supersede, failed swaps and
disposal. Awaiting these methods does not turn cancelled chunk reads into
viewer action errors.

Intentional constructs have exact-file policies in the root configuration:
`packages/topofit/src/conform.js` preserves the reference cubic-spline pole
literal, including its existing IEEE-754 rounding; the scientific arithmetic is
unchanged. The spinalcordtoolbox failure summarizer must match ANSI escape
characters to strip terminal colours. SynthSeg's Playwright hook requires an
object fixture parameter even when it uses only the second `testInfo` argument;
its policy permits empty object parameters, while still rejecting other empty
patterns. These files retain all other correctness rules.

Best-effort catches describe their concrete fallback or cleanup purpose.
Unavailable browser persistence does not prevent verified model downloads or
in-memory theme selection. GPU error scopes always drain after an operation;
cleanup errors cannot replace its original failure. A NeSVoR scope failure also
poisons the engine so later calls cannot use invalid GPU state.

## Strict equality and focused-test guards

- `eqeqeq: ['error', 'smart']` is enforced across all owned source with an empty
  baseline. `smart` allows the intentional `== null` / `!= null` idiom, `typeof`
  comparisons, and comparisons between two literals of the same type. Because
  `noInlineConfig: true` forbids inline suppressions, any loose equality
  introduced through an upstream sync (`qsmbly`, `seedseg`, `dicompare`) must
  either be fixed or explicitly recorded in `scripts/quality/lint-baseline.json`.
- Focused test calls (`.only`, `['only']`, `{ only: true }` in test registration
  calls, and Jest's `fit`/`fdescribe` in `apps/qsmbly/js/**/*.test.js`) are
  rejected by `lint:correctness` so a stray focus guard cannot silently skip an
  app's suite in CI. Keep `no-restricted-syntax` owned by the root all-files
  block in `eslint.config.js`; flat config replaces rule options if a later
  block sets the same rule.

## Weekly maintainability triage

The report-only `maintainability` job in `.github/workflows/quality.yml` runs
`pnpm quality:maintainability` on the weekly schedule and manual dispatch with
`fetch-depth: 0`. `scripts/report-maintainability.mjs` checks
`git rev-parse --is-shallow-repository` and fails rather than reporting silent
`0`/`1` commit counts on shallow clones (pass `--allow-shallow` locally to omit
commit counts as `n/a`). Maintainability metrics remain separate from
`lint:correctness`.
