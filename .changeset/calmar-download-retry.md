---
"@neurodesk/calmar": patch
---

`calmar` tries a model or atlas download again when its host is briefly unavailable or drops the connection. Before, one failed request stopped `download-models`, `prepare` and `map`.
