---
"@neurodesk/webapp-components": patch
"cryo-em": patch
---

- Check `GET /api/v1/jobs/{id}` when a compute job event stream stalls or goes silent without job news, let terminal job states win over late progress, wake stalled watchers on `cancel()`, and retry transient poll errors across brief compute-server restarts.
- Coalesce `ConsoleOutput` auto-scrolling to one animation frame and avoid per-line `toLocaleTimeString` overhead so bursts of thousands of log lines do not freeze the page.
- Prevent stale status or progress events in Cryo-EM from overwriting cancelling state.
