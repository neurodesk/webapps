---
"@neurodesk/nii2tvx": patch
"zarro": patch
"disconnectome": patch
"me-ica": patch
"dwicorrect": patch
"fastprep": patch
"spinalcordtoolbox": patch
---

- Add app-level `LICENSE` and `NOTICE` files for `zarro`, `disconnectome` (including HCP1065 CC BY-SA 4.0 and WU-Minn HCP acknowledgment terms), `me-ica`, `dwicorrect`, and `fastprep`, and commit the accompanying GPL-3.0 text beside `apps/spinalcordtoolbox/vendor/sct/LICENSE`.
- Automatically stage app, non-MIT workspace dependency, runtime npm dependency, and copyleft corresponding-source license/notice files into composite sites, desktop suites, and standalone release ZIPs, backed by automated license consistency contract tests.
