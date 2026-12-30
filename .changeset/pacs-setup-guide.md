---
"@neurodesk/webapp-components": patch
"brain-extraction": patch
"easy-mp2rage": patch
---

Add an in-app PACS archive setup guide in the Standalone dialog of Brain extraction and Easy MP2RAGE (`registry/standalone.json` `pacsGateway` entry with automated release import updates, reusing shared server setup steps without changing the four remote-compute dialogs), add section-targeted Standalone opening with focus return, and extend `nd-pacs-panel` with a non-secret Owner ID copy field, a secondary **Set up PACS gateway** button that stays visible until a node grants both `search` and `retrieve`, preserved refresh error reporting, and shared panel spacing.
