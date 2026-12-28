---
"histo2mri": patch
"@neurodesk/webapp-components": patch
---

Lower the compute server's minimum CUDA requirement for Histology to MRI from 13.0 to 12.0 so the upcoming CUDA 12 container image can use GPUs on NVIDIA driver 525 or newer (tested with 535; Blackwell cards need driver 570 or newer), and update the Standalone setup text and protocol documentation to match.

When a Histology to MRI compute-server job fails with an uncaught Python or PyTorch exception (such as a CUDA out-of-memory or ONNX Runtime error) and the exception line is among the last lines of the log, the server now includes it in the job's error message shown to the user instead of only reporting the exit status.
