# omop-note-deid

## 0.2.20261230

### Minor Changes

- f84e472: Add Wave 4 OMOP CDM applications (`omop-cdm-migrator`, `omop-survival`, `omop-utilization`, `omop-note-deid`) with shared engines and step-curve charting in `@neurodesk/omop-core` plus pinned PhysioNet MIMIC-IV Demo and OHDSI Eunomia examples.

### Patch Changes

- 48e751b: Fix privacy, de-identification and disclosure safeguards across Clinical Note De-ID, Source Schema Scanner, and Privacy & Disclosure Audit:

  - **Clinical Note De-ID**: extract only 4-digit years from calendar-validated non-ISO `note_date` columns (clearing ambiguous 2-digit-year or invalid/unparseable dates rather than leaking day/month), redact additional date formats (2-digit year, dotted, compact `YYYYMMDD`, shifted 21xx/22xx years, lowercase month names, yearless day-month, coordinated and date-context short `M/D`), Unicode/accented/particle/initial names, ALL-CAPS honorifics (preserving radiology targets), signature labels, Markdown-bold and attached/spaced MRN/ID labels, compact 90+ age/sex shorthand, ordinal/ALL-CAPS/alphanumeric/PO Box addresses, and international/compact E.164 phone numbers; reword the 0-match audit row to advise manual review instead of claiming "Verified clean".
  - **Source Schema Scanner**: widen identifier and direct person-name column censoring (including concatenated/numbered forms, `*_nbr`, entity `*_code`, bare entity keys, joined IDs, and `*_name` person columns), omit individual UUID/PHI values from frequency lists, detect UUID/PHI/high-cardinality IDs and cross-table foreign keys to censored entity pools while preserving clinical code and standard OMOP vocabulary enumeration columns, and report a summary preview in the note with the full censored-column list in the mapping JSON.
  - **Privacy & Disclosure Audit**: verify complementary cell suppression against integer lower bounds (`[suppressed] >= 1`) with fail-closed LP bounds protection and omit the primary/secondary suppression split from published outputs so zeros and metadata cannot combine with marginals to recover suppressed counts; evaluate per-person ages against death, valid observation end, or latest clinical event in date-shifted datasets while ignoring and never shifting open-end sentinel dates, computing k-anonymity on actual exported birth years, and suppressing small birth-year anomaly counts and complements.

- 8f21232: Publish Example Data Wave 2 bundles to Hugging Face (`neurodeskorg/webapps@6f80d6d7790bc000afe0b6e59d165cd7d8b60730`), wire 69 real-measured example bundles across 65 webapps with 207 offline attribution files (`README.md`, verbatim `LICENSE`, `NOTICE.txt`), clear `plasmid-verify` from `registry/upload-only.json`, mirror 12 formerly online-only dental publisher examples into the offline asset lock, and update example hydration, concurrency guards, and disclosures across 15 apps (`cbct-qa`, `ceph-3d`, `cbct-ceph`, `pa-ceph`, `smile-design`, `canal-tracer`, `dental-film-ruler`, `cbct-panorama`, `implant-planner`, `canal-curvature`, `bone-level`, `mandible-indices`, `surfannotate`, `cryo-em`, and `study-deidentify`).
- 3015640: Extend clinical note de-identification to redact explicitly labeled national phone numbers without a leading `+` (including optional bracketed tags such as `Phone (home):`, German slash area codes, and follow-on numbers separated by `/`, `,`, `or`, `and`, or spaces) and untitled clinician or signature names:

  - single surnames after same-line colon clinician labels (`Attending:`, `PCP:`, `Provider:`, `Clinician:`, `Physician:`, `Surgeon:`) or `Signed`/`Dictated`/`Authored by` when followed by end-of-line/punctuation/person verbs and backed by surname evidence (following credential, particle/prefix/hyphen/international suffix shape, or bundled common surname list; unknown bare single surnames without evidence remain unchanged as before);
  - colon-less signature phrases (`Signed by Olga White`, compound 4-token names like `Signed by Mary Ann Garcia Lopez, RN`, plus `Verified`/`Reviewed`/`Prepared`/`Referred`/`Ordered`/`Completed by` when person evidence is present);
  - untitled names anchored by trailing clinical credentials (up to 4 tokens including middle initials such as `John A. Smith Jones, MD`, plus `Wei Nguyen, MD` and `Rhonda Ackerman, Ph.D.`), restricting ambiguous bare credentials (`MD`, `DO`, `RN`, `NP`, `PA`) to delimiter/signature followers and requiring person evidence before trailing verbs while guarding clinical eponyms and explicit tumor/disease `-oma` stems without blocking real surnames like `Koroma` or `Thoma`.

  Preserves adjacent phone numbers, trailing 2-digit-year dates and `HH:MM` clock times, clinic-hour ranges followed by weekdays/daily/am/pm, spaced dates, distance/clinical units, `Patient: Jones, Mr J` comma-honorific headers, `Next Of Kin`, `Dragon NaturallySpeaking`/`Dragon Medical One`, and honorific placeholders such as `Dr. X.`.

- 3392278: Add Wave 6 OMOP webapps (`omop-vocab-audit`, `omop-cohort-overlap`, `omop-network-aggregator`, `omop-dose-profiler`) bringing `omopapps.sciget.org` to 30 OMOP-native apps, plus OMOP polish fixes:

  - **`omop-vocab-audit`**: Audits OMOP CDM clinical tables and ATLAS Concept Set / Circe JSON against loaded Athena vocabulary tables for deprecated (`D`/`U`), non-standard, domain-mismatched and unmapped concepts, resolves `Maps to` / `Concept replaced by` chains, and emits replacement mapping CSVs and upgraded Concept Set JSON.
  - **`omop-cohort-overlap`**: Compares 2–6 cohorts simultaneously with exclusive UpSet intersections, pairwise Jaccard and Szymkiewicz-Simpson overlap matrices, baseline demographics and observation-period attrition with exact RREF linear-constraint anti-leak suppression.
  - **`omop-network-aggregator`**: Combines privacy-safe multi-site OHDSI study results across effect estimates (FE IVW, DL random effects, Cochran Q, I^2, 95% prediction intervals, LOSO sensitivity), negative-count censored incidence rates (exact censoring bounds + Byar CIs), Table 1 summaries (Chan-Golub-LeVeque pooled SD/SMD), and federated CDM splits.
  - **`omop-dose-profiler`**: Profiles daily doses, cumulative exposure, constant-dose eras and dose-tier distributions from OMOP `drug_strength`, clinical EHR `prescriptions`, or single-ingredient RxNorm Clinical Drug names with transparent dose provenance and coupled small-cell suppression.
  - **Polish across existing OMOP apps**: Hide `"Find apps that open CSV files"` in privacy-isolated apps (`omop-disclosure-audit`, `omop-note-deid`), add MCHC `%` conversion + dimensionless analyte handling + explicit 50k CSV cap note in `omop-lab-harmonizer`, add dual-panel ROC + Calibration plot in `omop-plp`, label Achilles analyses 103/104/106/113/203 with gender strata in `achilles-explorer`, close per-line companion suppression edge case in `omop-oncology`, and normalize `person_years` decimal formatting in `omop-cohort-diagnostics`.

- Updated dependencies [4308431]
- Updated dependencies [1edb503]
- Updated dependencies [3b74b63]
- Updated dependencies [79cad65]
- Updated dependencies [813b07e]
- Updated dependencies [4980af0]
- Updated dependencies [2a773a7]
- Updated dependencies [7889509]
- Updated dependencies [7889509]
- Updated dependencies [a72c04c]
- Updated dependencies [a367397]
- Updated dependencies [9da3751]
- Updated dependencies [48e751b]
- Updated dependencies [323974a]
- Updated dependencies [1447798]
- Updated dependencies [0ee8538]
- Updated dependencies [d37c324]
- Updated dependencies [143efd0]
- Updated dependencies [3771a99]
- Updated dependencies [7889509]
- Updated dependencies [e5bb8a1]
- Updated dependencies [57d7cd4]
- Updated dependencies [20602fb]
- Updated dependencies [6aa9c25]
- Updated dependencies [79a366d]
- Updated dependencies [c35b57d]
- Updated dependencies [7bb26bb]
- Updated dependencies [85025fb]
- Updated dependencies [b1a3f1f]
- Updated dependencies [781ac80]
- Updated dependencies [1ba1091]
- Updated dependencies [38da56a]
- Updated dependencies [31e2913]
- Updated dependencies [3015640]
- Updated dependencies [12cf4af]
- Updated dependencies [f84e472]
- Updated dependencies [3ea3fe6]
- Updated dependencies [3392278]
- Updated dependencies [da7c159]
- Updated dependencies [d22628d]
- Updated dependencies [0f1fb3e]
- Updated dependencies [781ac80]
- Updated dependencies [db5a0bc]
- Updated dependencies [7ab0d1f]
- Updated dependencies [866b000]
- Updated dependencies [462553f]
- Updated dependencies [c1ece03]
- Updated dependencies [711a8f8]
- Updated dependencies [360d6a6]
- Updated dependencies [915a7cf]
- Updated dependencies [3f35cec]
- Updated dependencies [cf29a26]
- Updated dependencies [ec1f1fb]
- Updated dependencies [7e6a226]
- Updated dependencies [2561cf8]
- Updated dependencies [12a05b1]
- Updated dependencies [26af0f2]
- Updated dependencies [3f5657b]
- Updated dependencies [6c35f9c]
- Updated dependencies [4b8670f]
- Updated dependencies [83597e6]
- Updated dependencies [0252eb4]
- Updated dependencies [f65d3fe]
- Updated dependencies [2911aaa]
- Updated dependencies [340dd99]
- Updated dependencies [c3f08e0]
- Updated dependencies [33d2ee0]
  - @neurodesk/webapp-components@0.30.0
  - @neurodesk/omop-core@0.2.0
