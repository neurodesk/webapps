---
"simcortex": patch
---

Fix SimCortex N4 bias-field correction crashing on sub-millimetre (~0.5 mm) whole-head T1-weighted MRIs whose 200 mm B-spline padded grid exceeds 512³ voxels by replacing full padded-grid allocations with virtual zero-padding and slice-wise cropped B-spline evaluation, and reduce peak preprocessing memory across gzip volume decoding, 6-connected mask morphology, recursive Gaussian smoothing, and pipeline input lifetimes while preserving exact numerical parity with ANTsPy.
