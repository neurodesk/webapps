---
"@neurodesk/denoise": patch
---

Prevent a race in `reserveOutputDir` where a lock winner scanning an empty output directory could mistake a losing contender's disappearing or mid-write `.denoise-lock-tmp-*` directory for a non-empty user entry.
