---
"@neurodesk/omop-core": patch
"omop-note-deid": patch
---

Extend clinical note de-identification to redact explicitly labeled national phone numbers without a leading `+` (including optional bracketed tags such as `Phone (home):`, German slash area codes, and follow-on numbers separated by `/`, `,`, `or`, or `and`) and untitled clinician or signature names:
- single surnames after same-line colon clinician labels (`Attending:`, `PCP:`, `Provider:`, `Clinician:`, `Physician:`, `Surgeon:`) or `Signed`/`Dictated`/`Authored by` when followed by end-of-line/punctuation/person verbs and backed by surname evidence (following credential, particle/prefix/hyphen/international suffix shape, or bundled common surname list; unknown bare single surnames without evidence remain unchanged as before);
- colon-less signature phrases (`Signed by Olga White`, plus `Verified`/`Reviewed`/`Prepared`/`Referred`/`Ordered`/`Completed by` when person evidence is present);
- untitled names anchored by trailing clinical credentials (`Wei Nguyen, MD`, `Rhonda Ackerman, Ph.D.`), restricting ambiguous bare credentials (`MD`, `DO`, `RN`, `NP`, `PA`) to signature/delimiter followers.

Preserves clinical terminology, lab counts, clock-time ranges, spaced dates, and honorific placeholders such as `Dr. X.`.
