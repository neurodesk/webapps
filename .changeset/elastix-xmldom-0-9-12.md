---
"@neurodesk/elastix": patch
---

Upgrade `@xmldom/xmldom` from `0.8.13` to `0.9.12` (resolving 10 advisories) and switch `originalMetadata` in `src/tiff-source.js` from the deprecated `errorHandler` option to `onError: onWarningStopParsing` with `ParseError` handling for malformed or non-OME TIFF descriptions.
