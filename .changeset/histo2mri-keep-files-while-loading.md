---
"histo2mri": patch
"@neurodesk/webapp-components": patch
---

Histology to MRI no longer ignores a file dropped while another one loads. The file is queued, and the status bar says so. If a file before it could not be read, that error stays visible afterwards. Undo now also takes out a file dropped into an empty field, Clear all withdraws Undo, and an example or MRI that is interrupted leaves nothing behind. Undo of a page drop stays available for as long as a load takes, also in apps whose file inputs stay open meanwhile (`data-queues`).
