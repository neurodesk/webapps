---
"study-deidentify": patch
"@neurodesk/study-deidentify": patch
---

Recognize standard DICOM instance and procedure-step date/time tags (`InstanceCreationDate`, `PerformedProcedureStepStartDate`, and companions) in `@neurodesk/study-deidentify` so clinical-research exports that retain study dates are not falsely blocked when those tags repeat `StudyDate`, while still blocking distinct or private dates.
