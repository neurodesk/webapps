---
"nesvor": patch
---

NeSVoR no longer asks a compute server for the run record (`result.json`). NeSVoR 0.5.0 cannot write it, so every reconstruction on a GPU failed after its volume was written. The volume and the compute log remain; the log starts with the complete command line. The fix for GPU jobs is in the compute server, so update that too, but only after the app: older app versions, for example in an installed desktop suite, always fetch `result.json` and show an error with a newer server.
