---
"nesvor": patch
---

NeSVoR jobs with the default settings no longer run out of GPU memory at the end, when the volume is sampled. The compute server now tells NeSVoR to sample at most 8192 points at once, a quarter of what it took before. This is not a new setting and does not change the reconstruction. The fix is in the compute server, so update that.
