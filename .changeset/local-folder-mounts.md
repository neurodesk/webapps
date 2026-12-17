---
"@neurodesk/webapp-components": minor
"zarro": minor
"omezarr-convert": minor
"dicomview": minor
"samsrf": patch
"study-deidentify": patch
---

Add local folder mounts across the shared shell and imaging apps:

- **Phase 1 (Shared read-only local folders):** Add `@neurodesk/webapp-components/local-mounts` with read-only File System Access API mounting (`showDirectoryPicker`) and `<input webkitdirectory>` snapshot fallback, opt-in IndexedDB handle persistence with `BroadcastChannel` synchronization, a shared **Folders** action in the app bar (with the Menu breakpoint raised to 1240 px so titles remain legible), a **Local folders…** entry in `nd-example-selector`, and `local_mounts: disabled` registry policy enforcement for Study De-identify.
- **Phase 2 (Result save-back):** Add `Save to local folder` in `nd-result-list` using the downloadable `result.file` (never `handoffFile`), synchronous single-gesture `readwrite` elevation, origin-wide export locking, companion-stem collision pairing, and orphan-free cleanup on abort or error.
- **Phase 3 (Direct handle integrations):** Add direct local OME-Zarr browsing and chunk streaming in ZARRo, mounted-folder export targets with origin export leases in OME-Zarr Converter and SamSrf, and Save-to-folder export in DICOM View.
