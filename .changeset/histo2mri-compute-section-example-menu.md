---
"@neurodesk/webapp-components": patch
"histo2mri": patch
"cryo-em": patch
"dcm2niix": patch
"nesvor": patch
"sdc": patch
"syncro": patch
---

- Show the loaded example's name in the example menu after it finishes loading, while still letting you choose the same example again to reload it. Errors, cancellations, clears, resets, and replacing files restore the normal prompt so the menu never names an example that is not loaded.
- Keep the **Compute server** section open by default in Histology to MRI and offer the server's address automatically when the page carries the `neurodesk-compute` marker or is served at the server's origin root (pages served with `--www` under a subpath without the marker are not probed, and hosted catalogue sites are never probed).
- Ignore late same-origin compute server auto-detection answers once the user has edited the server address or pairing code, started or finished a connection, restored a saved address, or removed the panel from the page.
