---
"dicompare": patch
"qsmbly": patch
---

Correct the Privacy text: the website counts page views with Google Analytics, which sets cookies, not with Cloudflare Web Analytics. It is not loaded when the browser sends a Do Not Track or Global Privacy Control signal.
