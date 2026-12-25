---
"histo2mri": patch
"@neurodesk/webapp-components": patch
---

Histology to MRI no longer ignores a file dropped while another one loads. The file is loaded next, and the status bar says so. If the first file could not be read, its error stays visible afterwards. Undo of a page drop stays available for as long as a load takes, also in apps whose file fields stay open meanwhile.
