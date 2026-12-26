---
"@neurodesk/webapp-components": patch
"histo2mri": patch
"microsam": patch
---

Report ignored and cancelled file drops in the status bar and technical log, and fix Histology to MRI drop/Undo leftovers:

- **Shared drop handling (`@neurodesk/webapp-components`)**: Report dropped files or folders by name with the reason in `footer#status` (pinned through an active run without disturbing the progress bar, elapsed time, or cancel `×`) and the technical log when all inputs or the target field are disabled, when a pending folder drop is cancelled via `cancelPending: true`, or when an input becomes disabled during traversal. Also log unreadable drop errors to the technical console and notify apps via `nd-drop-error` / `nd-drop-ignored`.
- **Histology to MRI (`histo2mri`)**: Route status messages through `ProgressManager`, preserve unreadable-viewer-drop errors and cancelled-folder notices across load and clear completions, withdraw Undo when a run starts, keep Undo visible during slow mask loads, restore an example's pixel size on Undo, deduplicate multi-field Undo so "Queued files removed" is logged once, and keep the example menu disabled while a cancelled example cleans up.
