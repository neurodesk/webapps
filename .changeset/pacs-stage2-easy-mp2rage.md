---
"@neurodesk/webapp-components": patch
"easy-mp2rage": patch
---

Add Stage 2 PACS archive workflow support for Easy-MP2RAGE T1 mapping (`#988`): shared classic single-frame `SourceContext` builder and per-frame affine-to-source-plane validator (`@neurodesk/webapp-components/pacs`), pure allowlisted `derivedMR` DICOM serializer with mandatory decoded pixel round-trip self-check and read-back verifier, shared `nd-pacs-panel` study browser and pre-send review dialog (`@neurodesk/webapp-components/elements/pacs-panel`), and opt-in PACS retrieve and return wiring in Easy-MP2RAGE while preserving local browser-only processing and downloads.
