---
"@neurodesk/sdc": patch
---

Two `sdc` runs started together on an empty cache no longer fail with `ENOENT` while downloading the prior. The Node API's Synb0-DisCo files are cached the same way.
