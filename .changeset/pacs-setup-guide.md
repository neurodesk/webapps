---
"@neurodesk/webapp-components": patch
"brain-extraction": patch
"easy-mp2rage": patch
---

Add an in-app PACS archive setup guide in the Standalone dialog of Brain extraction and Easy MP2RAGE (`registry/standalone.json` `pacsGateway` entry with automated release import updates, reusing shared server setup steps without changing the four remote-compute dialogs), and add a secondary **Set up PACS gateway** button to `nd-pacs-panel` that stays visible until archive permissions are active.
