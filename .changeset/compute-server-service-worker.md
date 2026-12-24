---
"@neurodesk/runtime-support": patch
"brain-extraction": patch
"cryo-em": patch
"easy-mp2rage": patch
"histo2mri": patch
"nesvor": patch
"spinalcordtoolbox": patch
---

Connect to your own `neurodesk-compute` server from the hosted apps. The isolation service worker re-sent the page's requests to the server, so the browser ignored the certificate you had accepted and never asked for local network access. The page now makes these requests itself.
