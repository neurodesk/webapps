---
"videpe": patch
---

Fix EEG trace clicks not triggering Electrical Source Imaging (ESI) when pointer jitter or overlapping channel rows cause uPlot to suppress click events, retry deferred ESI volume creation once MRI volumes finish loading, and show status guidance when ESI is enabled.
