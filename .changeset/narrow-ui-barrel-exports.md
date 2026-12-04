---
"@neurodesk/webapp-components": minor
---

Stop re-exporting `mask-editor` and `compute-connection` through the root `@neurodesk/webapp-components`, `/elements`, and `/ui` barrels, and import them from their dedicated `@neurodesk/webapp-components/elements/mask-editor` and `@neurodesk/webapp-components/elements/compute-connection` subpaths in the apps that use them. This keeps `volume/geometry.js`, `viewer/drawing.js`, and `compute/client.js` out of the transitive closure of `/ui` so changes to those modules no longer fan out to every app in CI.
