---
"@neurodesk/webapp-components": patch
"cryo-em": patch
"spinalcordtoolbox": patch
"histo2mri": patch
---

- Run an independent `GET /api/v1/jobs/{id}` check alongside compute job event streams, enforce monotonic status and check-bounded progress across stream and snapshot updates, bound `cancel()` and error-body reads with timeouts/abort signals, isolate async callback failures, wake watchers on `cancel()`, and recover from brief interruptions (up to about two minutes) and server restarts for Slurm jobs (jobs running directly on the server computer are not resumed).
- Coalesce `ConsoleOutput` auto-scrolling to one animation frame and avoid per-line `toLocaleTimeString` overhead so bursts of thousands of log lines do not freeze the page.
- Distinguish lost contact, invalid pairing (401), deleted jobs (404), and unconfirmed cancellation in Cryo-EM, Spinal Cord Toolbox, and Histology to MRI so running or unconfirmed jobs are not misreported as failed or cancelled, and avoid repeating the step name in Cryo-EM's live progress status line.
