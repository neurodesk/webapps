---
"@neurodesk/samsrf": minor
"samsrf": minor
---

Remove the general "Drop surfaces" input from SamSrf's Data section and expose targeted Connective Fields geometry inputs (`area` and conditional `white` when `Smoothing > 0`) inside the CF controls, keeping optional cortical preview surfaces separate from scientific analysis validation. Automatically save `<prefix>_model.json` (SamSrf analysis parameters) alongside unified `<prefix>_provenance.json` in Output, the `.zip` download, automation artifacts, and the `samsrf` CLI.
