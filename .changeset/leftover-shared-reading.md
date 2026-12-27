---
"@neurodesk/webapp-components": patch
"@neurodesk/analysis-workspace": patch
"@neurodesk/ants-denoise": patch
"@neurodesk/laynii": patch
"@neurodesk/nii2tvx": patch
"@neurodesk/openads": patch
"@neurodesk/phantomkit": patch
"@neurodesk/pipeline-drivers": patch
"@neurodesk/registration": patch
"@neurodesk/samsrf": patch
"@neurodesk/vesselcharter": patch
"@neurodesk/nesvor": patch
"@neurodesk/sdc": patch
"bison": patch
"calmar": patch
"hippunfold": patch
---

Explain damaged or oversized gzip inputs and handle rotated PNG images. BISON and CALMaR load the shared reader in their denoising and report workers. Page drops in registration workflows now replace scans without filling optional fields. Region statistics skip missing intensities, and saved warnings omit filenames even when the message was cut short.
