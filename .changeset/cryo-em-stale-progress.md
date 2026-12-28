---
"@neurodesk/webapp-components": patch
"cryo-em": patch
---

- Run an independent `GET /api/v1/jobs/{id}` check alongside compute job event streams, suppress late progress after confirmed cancellation, enforce per-request timeouts and monotonic state updates, wake watchers on `cancel()`, and retry transient errors across compute-server restarts.
- Coalesce `ConsoleOutput` auto-scrolling to one animation frame and avoid per-line `toLocaleTimeString` overhead so bursts of thousands of log lines do not freeze the page.
- Report lost contact in Cryo-EM when retries are exhausted instead of marking a possibly running job failed, and keep Run disabled until the project is rechecked.
