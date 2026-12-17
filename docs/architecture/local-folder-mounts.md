# Local Folder Mounts Architecture & Implementation Plan

> Revised after adversarial plan reviews by Astra and Fable.

## Goal

Enable users of Neurodesk Webapps (`webapps.neurodesk.org` and SciGet catalogues) to mount local data directories in their browser — similar to [neurodesk/neurodesktop.wasm](https://github.com/neurodesk/neurodesktop.wasm) — with:

- **Zero-copy lazy browsing** (no copying large BIDS/DICOM/OME-Zarr trees into RAM or OPFS).
- **Read-only by default** with **operation-scoped `readwrite` export leases** coordinated by an **origin-wide exclusive export lock** (`navigator.locks`).
- **Opt-in cross-app & cross-reload persistence per catalogue origin** via IndexedDB `FileSystemDirectoryHandle` storage (defaulting to **session-only** so sensitive clinical/patient folder names are never persisted unless the user explicitly checks "Remember on this site"), `BroadcastChannel` opaque invalidation sync, and non-prompting startup `queryPermission({ mode: "read" })` restoration with one-click **Reconnect** / **Forget**.
- **Automatic read-only snapshot fallback** (`<input type="file" webkitdirectory>` kept detached from the live DOM) for browsers without the File System Access API (Firefox, Safari).
- **Universal read & save coverage** through the shared shell and `@neurodesk/webapp-components`, strictly honoring application-level privacy policies (excluding `study-deidentify` from generic mount persistence), WebMCP isolation, and design-system budgets, plus **direct handle integration** for high-value streaming/batch apps.

---

## Key Architectural Invariants (From Plan Review)

1. **Application-level mount policy (`local_mounts: disabled`):**
   - Declared in `registry/apps.yml` (propagated to `site/app-shell.js` via `data-local-mounts` and mirrored on `<html data-neurodesk-local-mounts="disabled">` in standalone HTML).
   - Enforced by **every** entry point: the app bar omits **Folders**, `nd-example-selector` omits **Local folders…**, and `nd-result-list` omits **Save to local folder**.
   - `study-deidentify` sets `local_mounts: disabled` so patient/study folder names can never leak into IndexedDB, `BroadcastChannel`, titles, ARIA labels, status text, or logs.
2. **Entry-point placement (empirically verified across all 213 titles):**
   - Add a short **Folders** button to `informationActions` in `site/app-shell.js` (`data-neurodesk-shell-control="folders"`), keeping `GitHub` last and folding into **Menu** on narrow viewports.
   - Raise the **Menu** breakpoint from `1100px` to `1240px` (`site/app-shell.js`, `site/app-theme.css`, `scripts/audit-interfaces.mjs`, `test/mobile-layout.smoke.mjs`, `docs/architecture/interface-standard.md`) so zero apps drop into icon-only compact mode above the breakpoint.
   - Add `<option value="" data-action="local-folders">Local folders…</option>` to `nd-example-selector` (respecting `fileActions: false` and `local_mounts: disabled`), dispatching a bubbling `nd-open-local-folders` event handled by the shell — keeping zero `local-mounts` code in `nd-example-selector` bundles (`nd-result-list` imports `resultLocalSave.js` for Phase 2 write-back).
   - Defer catalogue landing-page mounting (the hub is a separate origin with no apps, and snapshot fallback mounts are page-local).
3. **WebMCP isolation:**
   - Render the local folder browser as a **body-level `<dialog class="nd-dialog nd-dialog-wide nd-local-mounts-dialog">`** via `createInfoDialog`, outside `.nd-app-bar` and NOT `.nd-app-dialog`. Trusted interactions inside it are captured by `site/theme.js` and touch/end active WebMCP examinations.
   - Keep the snapshot fallback `<input type="file" webkitdirectory>` detached and unclassified (no `data-neurodesk-input`) so unselected snapshot files never leak into `pageFiles`.
   - `packages/components/src/automation/index.js` never reaches `local-mounts/`.
4. **Shared page-drop delivery transaction (`packages/components/src/ui/pageDrop.js`):**
   - Expose a document-level `openFilesInPage(doc, files, { target })` controller stored on `doc[Symbol.for('neurodesk.pageDropController')]` (shared across Vite and shell module copies), reusing `previous`, `replacing`, `occupied`, `generation`, and **Undo** for page-wide opens while preserving targeted input delivery.
5. **One-shot `readwrite` activation & origin-wide exclusive export lock:**
   - Defer persistent `allowWrites()` toggle; use operation-scoped export leases only.
   - Preload manager and handle references before the user clicks Save/Export. Inside the click handler, make **one** `readwrite` call first (`showDirectoryPicker({ mode: 'readwrite' })` for a new folder, or `handle.requestPermission({ mode: 'readwrite' })` for an existing handle), **then** acquire the origin-wide exclusive lock (`neurodesk-local-mounts-export`), revalidate handle identity/permissions/collisions, write, and guarantee release in `finally`.
6. **Download-byte safety in Phase 2 (`resultLocalSave.js`):**
   - Always save the ordinary downloadable `file`, **never** `handoffFile` (which disables CSV spreadsheet formula injection protection in `@neurodesk/analysis-workspace`).
   - Do **not** add `ui/resultLocalSave.js` to `SHELL_COMPONENTS`; it is bundled with `nd-result-list` just like `resultHandoff.js`.
   - Inspect property descriptors lazily during render so expensive getters (e.g., Calcium Imaging registered TIFF movies) only evaluate after explicit Save click.
   - Fill selects synchronously so `audit-interfaces.mjs` disclosure-toggle checks remain stable.
7. **Electron desktop parity:**
   - The Electron desktop suite uses an in-memory `'offline'` session partition, dynamic loopback port, and deny-all permission handler, and already provides read-only `/_local/<token>` mounts for local files/OME-Zarr. Cross-restart IndexedDB handle persistence is therefore a web-browser capability and is not promised for Electron without dedicated host changes.

---

## Phase 1: Shared Core, Shell Integration & Read-Only Browser

### 1.1 `packages/components/src/local-mounts/` (exported as `@neurodesk/webapp-components/local-mounts`)

- `schema.js`: IndexedDB constants (`neurodesk-local-mounts` v1, store `handles`), `BroadcastChannel` name (`neurodesk-local-mounts-sync`), and lightweight `hasSavedMountHandles()` probe.
- `paths.js`: Strict relative path & single-component filename validation (rejects empty segments, `.`, `..`, `/`, `\`, `\0`, drive/UNC prefixes, control chars, Windows reserved device names; compound extension splitting for `.nii.gz`, `.tar.gz`, etc.; collision-safe unique naming).
- `folder-picker.js`: `createBrowserFolderPicker(view)` with synchronous `showDirectoryPicker({ mode })` and detached `<input type="file" multiple webkitdirectory>` fallback.
- `permissions.js`: `queryPermission`, `requestWritePermission`, `probeDirectoryExists`, `detectGitAnnex` (advisory `.git/annex` probe), `withOriginExportLock(fn)` via `navigator.locks.request('neurodesk-local-mounts-export', { mode: 'exclusive' })`, `isUserActivationSecurityError`.
- `handle-store.js`: `IdbMountHandleStore` & `MemoryMountHandleStore` with per-DB `navigator.locks` + in-process queue serialization, `isSameEntry` deduplication outside IDB transactions, opaque `BroadcastChannel` invalidation messages, explicit error propagation on persistence/delete failures, and `unmounted` flag persistence so explicitly unmounted folders do not silently auto-remount on reload.
- `file-list-tree.js`: Read-only tree over snapshot `File[]` (`listDir`, `getFile`, `collectFiles`, `hasPath`), stripping shared root prefix safely and preserving `webkitRelativePath` relative to the selected subtree.
- `manager.js`: `LocalMountsManager` + `getSharedLocalMounts(view)` (window-scoped singleton via `Symbol.for('neurodesk.localMounts')`):
  - `mount({ remember = false } = {})` (read-only by default; opt-in IDB persistence).
  - `mountHandle(handle, { remember = false })` / `mountFileList(files, fallbackName)`.
  - `restore()` (non-prompting `queryPermission({ mode: 'read' })` only; honors `unmounted` flag; distinguishes `mounted`, `unmounted`, `needs-permission`, `unavailable`).
  - `reconnect(savedId)` (synchronous `requestPermission({ mode: 'read' })` in user gesture).
  - `unmount(alias)` (detaches active mount and marks remembered record `unmounted` so it won't auto-remount).
  - `forget(savedId)` (deletes from IDB immediately without blocking on active exports, and removes active/remembered state; queued exports revalidate against IDB under the export lock).
  - `listDirectory(alias, subPath)` (lazy `dirHandle.values()` with bounded count/error translation).
  - `readFile(alias, relPath)` (disk-backed `File` with subtree-relative `webkitRelativePath`).
  - `collectSubtreeFiles(alias, subPath, { signal, maxFiles, maxDepth, onProgress })` (bounded traversal with cycle/count guards).
  - `acquireExportLease(target, { signal })` (expects permission already granted in click gesture; acquires origin-wide export lock; revalidates handle identity & permission; returns `{ handle, release }`).
  - `saveFilesToDirectory(dirHandle, entries, { subPath, overwrite, signal, onProgress })` (validates names, detects collisions including case-insensitive collisions, writes via `createWritable()` with abort/cleanup of newly created files only, reports partial results honestly).
- `browser-dialog.js`: Body-level `createInfoDialog`-backed `.nd-dialog.nd-dialog-wide.nd-local-mounts-dialog` UI (all rules in `packages/components/src/styles/imaging-workspace.css`, zero inline styles, `--nd-color-*` tokens only, all filenames rendered via `textContent`):
  - Folder list with opt-in "Remember on this site" checkbox, **Mount folder…**, status badges, advisory `.git/annex` warning, **Reconnect**, **Unmount**, **Forget**.
  - Lazy directory browser with breadcrumbs, filter box (16px font on touch), multi-select checkboxes, **Open selected** / **Open current folder** delivering via `openFilesInPage()` (or custom `onOpen` callback), and graceful management-only mode when the active app has no eligible classified input.
- `shell.js`: Thin shell entry loaded lazily by `site/app-shell.js` (also listens for bubbling `nd-open-local-folders` from `nd-example-selector` and registers into `SHELL_COMPONENTS`).
- `index.js` & `index.d.ts`: Typed public exports.

### 1.2 Shared Shell, Styles & Privacy

- `site/app-shell.js`:
  - Read `localMountsPolicy` from `shellScript.dataset.localMounts` (and `<html data-neurodesk-local-mounts>`).
  - When policy is not `'disabled'`: add **Folders** action to `informationActions`, raise narrow Menu breakpoint to `1240px`, lazily load `imaging-workspace.css` (shared with Standalone) + `local-mounts/shell.js` on click or `nd-open-local-folders` event.
  - Add dedicated `localMountsPrivacyHtml()` block to the shared Privacy dialog (independent of `shared.agents`) explaining opt-in origin-wide handle storage, read-only default, Forget behavior, and that mounting itself never uploads data.
- `site/app-theme.css`: Update Menu media query to `1240px`.
- `scripts/lib/standalone.mjs`: Add `local-mounts/*` shell closure to `SHELL_COMPONENTS`.
- `scripts/lib/apps-registry.mjs` & `scripts/lib/app-information.mjs` / `scripts/theme-app-dist.mjs`: Pass optional `local_mounts` policy from `registry/apps.yml` (`study-deidentify: local_mounts: disabled`) to the shell script tag.

---

## Phase 2: Write-Back from Results (`nd-result-list` + `resultLocalSave.js`)

- `packages/components/src/ui/resultLocalSave.js`:
  - Rendered inside `nd-result-list` (`packages/components/src/elements/result-list.js`) when FSAA `showDirectoryPicker` is available, `element.localSave !== false`, the page does not disable local mounts, and at least one non-input row has a downloadable `file` (checking descriptors without invoking getters; never reading `handoffFile`).
  - Collapsed `Save to local folder` disclosure (`renderSidebarSection`) with synchronous folder `<select>` (mounted/remembered folders + `Choose folder…`), result selector (single result or `All results` when >1), optional subfolder input, overwrite checkbox (`Overwrite existing files`, unchecked by default — otherwise creates unique names or fresh subfolder for multi-file save), and secondary **Save to folder** button.
  - On click:
    1. Performs the single `readwrite` picker/permission call synchronously as the first `await` in the click handler.
    2. Acquires the origin-wide export lock, revalidates mount/result identity, evaluates each lazy `file` getter once sequentially, refuses to overwrite any file matching a currently loaded input name+size warning if in the same root, writes via `saveFilesToDirectory()`, and reports progress/cancellation in `footer#status` via `ProgressManager` (coordinating cleanly with app runs and `resultHandoff`).

---

## Phase 3: Direct Handle Consumers

1. **ZARRo (`apps/zarro`):**
   - Add `'local'` to `OmezarrSourceId` (`src/catalog.ts`) and `#source` (`index.html`).
   - Add `src/local_zarr_store.ts`: `DirectoryHandleZarrStore` & `FileListZarrStore` implementing `zarr.AsyncReadable` (`get` + `getRange` for offset/length and suffix ranges, cached subdir handles, `NotFoundError` → `undefined` vs real errors, AbortSignal, bounded OME-Zarr group discovery).
   - Keep local stores in-memory with opaque IDs excluded from URL/share serialization (`updateUrlFromControls`, `compact_share_state`) and WebMCP confinement (`confined_store.js`). Zero new CSS lines (staying under the 1,118-line ratchet). Unit tests in `apps/zarro/test/local_zarr_store.test.js`.
2. **OME-Zarr Converter (`apps/omezarr-convert`):**
   - Integrate `LocalMountsManager` and origin-wide export lock into its `Folder` destination (`src/main.js`, `src/directory-store.js`), allowing reuse of mounted folders (with inert-on-change select) or picking a new folder (opt-in remember so ZARRo can open it immediately), and protecting subfolder creation/cleanup under the export lock.
3. **DICOM View (`apps/dicomview`):**
   - Disable generic `nd-result-list` save on its series-list rows if needed and add a dedicated `'local-export'` job lane to save converted NIfTIs + JSON sidecars directly to a mounted/chosen folder using `downloadFiles()` under the shared export lock, keeping OPFS cache forgetting distinct from mount forgetting.
4. **SamSrf (`apps/samsrf`):**
   - Integrate `LocalMountsManager` and origin-wide export lock into `#chooseBatchOutputBtn` / batch output (preserving provenance-last commit order, resume revalidation, and zero app CSS).
5. **Study De-identify (`apps/study-deidentify`):**
   - Set `local_mounts: disabled` in `registry/apps.yml` and `data-neurodesk-local-mounts="disabled"` in `index.html`, ensuring generic mount/persistence entry points are completely absent, and add sentinel-identifier privacy tests.
6. **DICOMpare (`apps/dicompare`):**
   - Upstream-synced app; untouched in Phase 3 (gains management-only shell Folders dialog automatically without upstream merge conflicts).

---

## Verification & Final Reviews

- Unit tests: `packages/components/test/local-mounts.test.js`, `packages/components/test/result-local-save.test.js`, `apps/zarro/test/local_zarr_store.test.js`, plus updated `test/app-support.test.mjs`, `packages/components/test/example-selector-element.test.js`, `test/composite-site.smoke.mjs`, `apps/synthsr/e2e/interface.spec.js`.
- Repo contract tests: `pnpm test:contracts`, `pnpm --filter @neurodesk/webapp-components test`, `pnpm check:test-quality`, `pnpm lint`.
- Browser smoke & audit suites against fresh production build: `test/local-mounts.smoke.mjs` (wired as `pnpm test:local-mounts`), `pnpm audit:interfaces`, `pnpm test:mobile`, `pnpm test:interface-workflows`, `test/webmcp-examination.smoke.mjs`, `test/webmcp-interaction.smoke.mjs`, and Phase 3 app tests.
- Final implementation review by **Opus** (`claude-opus-5-5`) and **Sol 6.1** (`gpt-6.1-sol`) before building and deploying across all apps.
