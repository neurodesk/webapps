---
"histo2mri": patch
"nesvor": patch
"spinalcordtoolbox": patch
---

The compute server panel shows the GPU of the app's own tool. When the host NVIDIA driver is too old for the Histology to MRI container, its jobs ran on the CPU while the app still showed the GPU. An updated compute server now reports GPU availability per tool, and the app says when jobs run on the CPU. For Spinal Cord Toolbox, which uses no GPU, the panel says so.
