---
"@neurodesk/webapp-components": patch
"brain-extraction": patch
---

Stage 4 PACS SEG and TID 1500 SR support (#988): add pure source-frame `BINARY` DICOM SEG (`1.2.840.10008.5.1.4.1.1.66.4`) and coded TID 1500 Measurement Report SR (`1.2.840.10008.5.1.4.1.1.88.33` / `.88.22`) exporters with bit-exact and numeric self-checks in `@neurodesk/webapp-components/pacs`, extend `neurodesk-compute` and the Node reference gateway with independently capability-gated `seg` and `sr` output families and read-back verification, extend `nd-pacs-panel` with `openSendSegReview` and `openSendSrReview`, and integrate PACS retrieve + SEG/SR return into Brain extraction while preserving local downloads.
