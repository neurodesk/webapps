---
"@neurodesk/webapp-components": patch
"nesvor": patch
"histo2mri": patch
"spinalcordtoolbox": patch
"brain-extraction": patch
"easy-mp2rage": patch
---

- Show processor mode instead of a missing-GPU warning when connected to a compute server started with `--cpu`.
- In Docker Standalone setup steps, pull the container image before checking the machine with `doctor`, and explain how to run NeSVoR without a GPU.
- Remove compute-job and placeholder-result text from the PACS connection panel in Brain Extraction and Easy MP2RAGE.
- Reject NeSVoR submissions that supply masks for only some stacks.
