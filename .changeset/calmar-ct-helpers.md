---
"@neurodesk/calmar": patch
---

Start of a CT route. Hounsfield-unit helpers detect whether a volume is in Hounsfield units, cut it to the soft-tissue window the models need, and take skull and air out of a brain mask. `calmar prepare CT OUTPUT --modality ct --model FILE.onnx` runs them, then a CT lesion model that the caller supplies together with its description; no CT model is bundled, and the T1 model is never run on CT. The web app has no CT input yet.
