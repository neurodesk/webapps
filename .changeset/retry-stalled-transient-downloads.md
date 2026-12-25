---
"@neurodesk/webapp-components": patch
---

`fetchWithRetry` and `fetchBytesWithRetry` with `retryTransient` try again when the host does not start to answer within the stall limit. Before, this timeout ended the download at once, which stopped `calmar`, `lst-ai`, `totalsegmentator` and `white-matter-lesions` on a slow host.
