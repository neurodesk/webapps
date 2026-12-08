---
"@neurodesk/limbstack": patch
"limbstack": patch
---

Add semi-automatic editable limb compartment body masking and fix two live-browser issues found during real multi-stack validation:
- Generate an automatic whole-limb compartment body mask from stitched FSE (scaled Otsu thresholding + 2D slice hole-filling + 3D largest connected component, benchmarked at >0.99 Dice vs manual 3D Slicer masks), expose it in the Output list with the interactive MaskEditor for manual touch-ups, and apply it across UTE dES background suppression and DTI processing/synthesis.
- Serve the MuscleMap whole-body v1.4 ONNX checkpoint from Hugging Face (`neurodeskorg/webapps`) with browser CORS support instead of GitHub Releases.
- Register the NiiVue WebMCP adapter after `registerAppAutomation` with the `(id, adapter)` signature so viewer attachment never resets `nv`, migrate all NiiVue 1.0 calls (`removeMesh`, `setColormapLabel`, `setVolume`, `saveBitmap`, `locationChange`, `MaskEditor` callbacks), and render MuscleMap 8000-series labels using an exact per-ROI RGB colormap matching the label legend.
