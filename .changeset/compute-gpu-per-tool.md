---
"histo2mri": patch
"nesvor": patch
"spinalcordtoolbox": patch
---

The compute server panel shows the GPU of the app's own tool. Histology to MRI needs NVIDIA driver 580 or newer; with an older driver its jobs ran on the CPU while the app showed the GPU. An updated compute server now reports this, and the app says that the jobs run on the CPU. For Spinal Cord Toolbox, which uses no GPU, the panel says so.
