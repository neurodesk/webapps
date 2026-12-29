---
"@neurodesk/webapp-components": patch
"histo2mri": patch
"cryo-em": patch
---

- Add an opt-in `showLoaded` option (default off) on `nd-example-selector` and enable it in Histology to MRI so the Histology page keeps showing the loaded example's name after it finishes loading while still letting you choose it again to reload; clearing, cancelling, errors, resets, file replacements, BIDS mode, or automation restore the prompt. Other apps keep the existing default menu behaviour.
- Keep the **Compute server** section open by default in Histology to MRI and offer the server's address automatically when the page carries the `neurodesk-compute` marker or is served at the server's origin root (pages served with `--www` under a subpath without the marker are not probed, and hosted catalogue sites are never probed).
- Ignore late same-origin compute server auto-detection answers once the user has edited the server address or pairing code, started or finished a connection, restored a saved address, or removed the panel from the page.
