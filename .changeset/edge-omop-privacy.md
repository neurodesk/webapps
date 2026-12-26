---
"@neurodesk/omop-core": patch
"omop-note-deid": patch
"omop-source-scan": patch
"omop-disclosure-audit": patch
---

Fix privacy, de-identification and disclosure safeguards across Clinical Note De-ID, Source Schema Scanner, and Privacy & Disclosure Audit:

- **Clinical Note De-ID**: extract only 4-digit years from calendar-validated non-ISO `note_date` columns (clearing ambiguous 2-digit-year or invalid/unparseable dates rather than leaking day/month), redact additional date formats (2-digit year, dotted, compact `YYYYMMDD`, shifted 21xx/22xx years, lowercase month names, yearless day-month, coordinated and date-context short `M/D`), Unicode/accented/particle/initial names, ALL-CAPS honorifics (preserving radiology targets), signature labels, Markdown-bold and attached/spaced MRN/ID labels, compact 90+ age/sex shorthand, ordinal/ALL-CAPS/alphanumeric/PO Box addresses, and international/compact E.164 phone numbers; reword the 0-match audit row to advise manual review instead of claiming "Verified clean".
- **Source Schema Scanner**: widen identifier and direct person-name column censoring (including concatenated/numbered forms, `*_nbr`, entity `*_code`, bare entity keys, joined IDs, and `*_name` person columns), omit individual UUID/PHI values from frequency lists, detect UUID/PHI/high-cardinality IDs and cross-table foreign keys to censored entity pools while preserving clinical code and standard OMOP vocabulary enumeration columns, and report a summary preview in the note with the full censored-column list in the mapping JSON.
- **Privacy & Disclosure Audit**: verify complementary cell suppression against integer lower bounds (`[suppressed] >= 1`) with fail-closed LP bounds protection and omit the primary/secondary suppression split from published outputs so zeros and metadata cannot combine with marginals to recover suppressed counts; evaluate per-person ages against death, valid observation end, or latest clinical event in date-shifted datasets while ignoring and never shifting open-end sentinel dates, computing k-anonymity on actual exported birth years, and suppressing small birth-year anomaly counts and complements.
