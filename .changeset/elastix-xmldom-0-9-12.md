---
"@neurodesk/elastix": patch
---

Upgrade `@xmldom/xmldom` from `0.8.13` to `0.9.12` (resolving 10 advisories) and switch `originalMetadata` in `src/tiff-source.js` from the deprecated `errorHandler` option to `onError: onWarningStopParsing` with `ParseError` handling for malformed or non-OME TIFF descriptions. Truncate TIFF `ImageDescription` at the first NUL byte and replace UTF-8 replacement characters (`U+FFFD`) before parsing so non-UTF-8 bytes in unrelated metadata do not reject otherwise valid OME-TIFF calibration, while stricter `xmldom` 0.9 well-formedness checks reject ill-formed XML (such as undeclared prefixes or whitespace before `<?xml`).
