---
"nesvor": patch
"@neurodesk/webapp-components": patch
---

NeSVoR warns before upload if the compute server could not start Apptainer, lacked temporary space or timed out during its startup check. You can retry after fixing the server. The compute server reports these warnings through the optional `startupWarning` field for paired clients. On a timeout, `doctor` now exits with status 1 if no tool is confirmed ready. Scripts using `doctor && serve` will stop before starting the server.

Reopening a NeSVoR result now shows the isotropic resolution saved in its NIfTI header.
