---
"@neurodesk/omop-core": patch
"omop-note-deid": patch
---

Extend clinical note de-identification to redact explicitly labeled national phone numbers without a leading `+` (such as `Phone:`, `Tel`, `Mobile`, `Fax`, `Cell`, `Pager`, and `Call` formats) and untitled clinician or signature names (single surnames after explicit clinician role labels, colon-less `Signed by` signature phrases, and names anchored by trailing clinical credentials such as `, MD`), while preserving harmless clinical text, measurements, and abbreviations.
