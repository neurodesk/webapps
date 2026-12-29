---
"histo2mri": patch
"@neurodesk/webapp-components": patch
---

Pin the CUDA 12 Histology to MRI container image (`vnmd/histo2mri_0.2.0:20261228`) and lower the compute server's minimum CUDA requirement for Histology to MRI from 13.0 to 12.0 so it can use NVIDIA GPUs of the Turing generation (2018) or newer with Linux driver 525.60.13 or newer (tested with 535; Blackwell cards such as the RTX 50 series need 570.26 or newer, and individual models may need a newer driver); older GPUs without compiled kernels in PyTorch are detected by a short GPU calculation in the probe and continue to fall back to the CPU. Update the Standalone setup text and protocol documentation to match.

When a Histology to MRI compute-server job fails with an uncaught Python or PyTorch exception (such as a CUDA out-of-memory or ONNX Runtime error) and the exception line is among the last lines of the log, the server now includes it in the job's error message shown to the user instead of only reporting the exit status.
