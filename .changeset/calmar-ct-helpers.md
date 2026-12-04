---
"@neurodesk/calmar": patch
---

Start of a CT route. Hounsfield-unit helpers detect whether a volume is in Hounsfield units, cut it to the soft-tissue window the models need, and take skull and air out of a brain mask. `calmar prepare CT OUTPUT --modality ct --model FILE.onnx` runs them, then a CT lesion model that the caller supplies together with its description; no CT model comes with the command line, and the T1 model is never run on CT. `readHeadCt` recognises a head CT given to an input that takes any structural image (strictly: Hounsfield units with air and bone), and `trimBrainMaskByRange` trims a brain mask from the kept answer to "can this density be brain?". A scan with a few stray values outside any tissue scale is still read as CT.
