---
"@neurodesk/webapp-components": patch
"histo2mri": patch
"cryo-em": patch
---

- Show the loaded example's name in the example menu after it finishes loading, while still letting you choose the same example again to reload it. Errors, cancellations, resets, and replacing files restore the normal prompt so the menu never names an example that is not loaded.
- Keep the **Compute server** section open by default in Histology to MRI and offer the server's address automatically when the page is served by `neurodesk-compute`, sharing the same-origin detection check with Cryo-EM without probing hosted catalogue sites.
