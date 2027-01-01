---
"topofit": patch
"@neurodesk/topofit": patch
---

Update the model exporter to PyTorch 2.13.0 and ONNX 1.22.0. Reduce peak memory by disabling gradient recording during export and reusing the runtime output for error measurements. The published models and accuracy thresholds are unchanged.
