---
"@neurodesk/registration": patch
"ants": patch
"@neurodesk/ants-denoise": patch
"ants-denoise": patch
"@neurodesk/greedy": patch
"greedy": patch
"@neurodesk/edgereg": patch
"edgereg": patch
"@neurodesk/fireants": patch
"fireants": patch
"transform-studio": patch
"@neurodesk/lst-ai": patch
"lst-ai": patch
---

Harden registration, denoising, transform resampling, and LST-AI lesion segmentation against common NIfTI edge cases:

- Refuse 4D multi-volume inputs in ANTs and FireANTs with an actionable message instead of silently losing orientation or failing mid-run.
- Preserve the NIfTI-preferred sform geometry when an input has disagreeing sform and qform headers in ANTs, ANTs Denoise, and Greedy.
- Honor image-centre rigid initialization (`initMode: "centers"`) in Greedy so LST-AI registers off-origin scans accurately in both the browser and CLI.
- Decode ITK C++ exception pointers into readable messages across ANTs and ANTs Denoise, detect plain-text (such as FSL FLIRT) `.mat` files and invalid non-warp NIfTI files in Transform Studio, and reject sheared sforms without a qform using a clear explanation.
- Refuse constant/all-zero and non-finite (NaN/Infinity) images before registration across ANTs, Greedy, EdgeReg, and FireANTs (preventing EdgeReg hangs and FireANTs all-NaN runs), and warn visibly when Greedy or EdgeReg registrations diverge to low overlap.
- Pre-align moving image centres in EdgeReg when initial physical overlap is small (such as corner-origin headers), improving alignment without changing well-aligned pairs.
- Try scanner identity alongside moments initialization (`--try-identity`) in FireANTs and surface scalp warnings beside the result and in the status bar.
- Include both 6-connected (`Num_Lesions`) and 26-connected (`Num_Lesions_26`) lesion counts in LST-AI CSV exports, label connectivity on each output row, and align the sidebar regional table with the 26-connected headline count.
