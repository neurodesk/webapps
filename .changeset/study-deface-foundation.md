---
"@neurodesk/webapp-components": patch
"@neurodesk/mri2vid": patch
"@neurodesk/desktop": patch
---

Clear legacy NIfTI-1 header fields during privacy export while preserving dim_info and voxel data. Allow DICOM header readers to probe unknown Implicit VR values for nested sequences. Add count-only file input records to browser automation and desktop verification so sensitive studies can omit filenames and per-file hashes.
