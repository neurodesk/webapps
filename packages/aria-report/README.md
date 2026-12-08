# @neurodesk/aria-report

Browser-local, open-source research core for ARIA (Amyloid-Related Imaging Abnormalities) monitoring and quantification on brain MRI:

- **ARIA-E (edema / sulcal effusion):** Longitudinal baseline-to-follow-up FLAIR intensity normalization, positive change detection, chronic WMH exclusion (using FLAMeS from `@neurodesk/white-matter-lesions`), site merging, and native-space physical diameter/volume morphometry.
- **ARIA-H microhemorrhages:** SHIVA-CMB v5 3D ResUnet preprocessing (`160 × 214 × 176` at 1 mm RAS), fold ensemble averaging, 26-CC extraction, `> 10 mm` macrohemorrhage flagging, and longitudinal baseline-to-follow-up centroid correspondence matching.
- **ARIA-H superficial siderosis (cSS):** Transparent cortical-shell hypointensity candidate detection with longitudinal vein subtraction; strictly excluded from grading until reviewer-confirmed.
- **Radiographic grading:** Exact FDA US Prescribing Information Table 5 (Leqembi / Kisunla) severity rules and Barkhof ARIA-E Grand Total Score (BGTS, 0–60).
- **Anatomical localization & reporting:** MNI152 lobe and hemisphere lookup reusing `@neurodesk/tumour-report` BSD-2-Clause atlases, with synchronized JSON, Markdown, and TSV report exports.

> **Research use only. Not a medical device.** Automated candidates require expert radiologist review and must not be used for clinical diagnosis or treatment decisions. Source code is Apache-2.0; SHIVA-CMB v5 weights are CC BY-NC-SA 4.0 (non-commercial research only).
