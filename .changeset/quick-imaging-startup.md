---
"@neurodesk/runtime-support": patch
"brain-extraction": patch
"calmar": patch
"musclemap": patch
"spinalcordtoolbox": patch
"vesselboost": patch
---

Load imaging code when it is first needed. The DICOM converter, and in Brain extraction NiiVue, the NIfTI reader, the mask editor and the PACS archive, leave the startup bundle; the FreeBrowse viewer carries only the shared styles that apply inside it; and the static apps import narrower component modules and defer their runtime scripts.
