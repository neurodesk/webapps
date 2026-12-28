---
"histo2mri": patch
"@neurodesk/webapp-components": patch
---

Lower the compute server's minimum CUDA requirement for Histology to MRI from 13.0 to 12.0 (NVIDIA driver 525 or newer, tested with 535) in preparation for the CUDA 12 container image, and update the Standalone setup text and protocol documentation to match.
