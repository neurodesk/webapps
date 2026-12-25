---
"@neurodesk/omop-core": patch
"omop-note-deid": patch
"omop-source-scan": patch
"omop-disclosure-audit": patch
---

Fix privacy, de-identification and disclosure safeguards across Clinical Note De-ID, Source Schema Scanner, and Privacy & Disclosure Audit:

- **Clinical Note De-ID**: extract only 4-digit years from non-ISO `note_date` columns (clearing ambiguous 2-digit-year or unparseable dates rather than leaking day/month), redact additional date formats (2-digit year, dotted, compact `YYYYMMDD`, lowercase month names, yearless day-month, date-context short `M/D`), Unicode/accented names, ALL-CAPS honorifics, signature labels, Markdown-bold and varied MRN/ID labels, compact 90+ age/sex shorthand, ordinal/alphanumeric/PO Box addresses, and non-US phone numbers; reword the 0-match audit row to advise manual review instead of claiming "Verified clean".
- **Source Schema Scanner**: widen identifier and direct person-name column censoring (including `*_nbr`, bare entity keys, joined IDs, and `*_name` person columns), detect UUID/PHI/high-cardinality IDs and cross-table foreign keys to censored columns, and list all censored columns explicitly in the report note and mapping JSON.
- **Privacy & Disclosure Audit**: verify complementary cell suppression against integer lower bounds (`[suppressed] >= 1`) with LP bounds protection so zeros cannot combine with marginals to recover suppressed counts, and compute ages against per-person death, observation-period end, or last event year in date-shifted datasets (such as MIMIC-IV) while flagging birth years after the reference date.
