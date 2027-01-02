---
"dicom-validator": patch
---

Handle Implicit-VR items inside Explicit-VR sequences and keep stand-alone multibyte character sets (GB18030/GBK/UTF-8) off the ISO 2022 escape decoder even when paired with another character set term.
