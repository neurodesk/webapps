---
"@neurodesk/omop-core": patch
"omop-note-deid": patch
---

Extend clinical note de-identification to redact explicitly labeled national phone numbers without a leading `+` (including optional bracketed tags such as `Phone (home):`, German slash area codes, and follow-on numbers separated by `/`, `,`, `or`, `and`, or spaces) and untitled clinician or signature names:
- single surnames after same-line colon clinician labels (`Attending:`, `PCP:`, `Provider:`, `Clinician:`, `Physician:`, `Surgeon:`) or `Signed`/`Dictated`/`Authored by` when followed by end-of-line/punctuation/person verbs and backed by surname evidence (following credential, particle/prefix/hyphen/international suffix shape, or bundled common surname list; unknown bare single surnames without evidence remain unchanged as before);
- colon-less signature phrases (`Signed by Olga White`, compound 4-token names like `Signed by Mary Ann Garcia Lopez, RN`, plus `Verified`/`Reviewed`/`Prepared`/`Referred`/`Ordered`/`Completed by` when person evidence is present);
- untitled names anchored by trailing clinical credentials (up to 4 tokens including middle initials such as `John A. Smith Jones, MD`, plus `Wei Nguyen, MD` and `Rhonda Ackerman, Ph.D.`), restricting ambiguous bare credentials (`MD`, `DO`, `RN`, `NP`, `PA`) to delimiter/signature followers and requiring person evidence before trailing verbs while guarding clinical eponyms and explicit tumor/disease `-oma` stems without blocking real surnames like `Koroma` or `Thoma`.

Preserves adjacent phone numbers, trailing 2-digit-year dates and `HH:MM` clock times, clinic-hour ranges followed by weekdays/daily/am/pm, spaced dates, distance/clinical units, `Patient: Jones, Mr J` comma-honorific headers, `Next Of Kin`, `Dragon NaturallySpeaking`/`Dragon Medical One`, and honorific placeholders such as `Dr. X.`.
