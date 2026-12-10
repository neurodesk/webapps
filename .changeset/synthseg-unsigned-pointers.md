---
"@neurodesk/synthseg": patch
---

Default mode no longer fails on full-size heads with "Start offset … is outside the bounds of the buffer". Holding two posterior sets for flip averaging takes the WebAssembly heap past 2 GiB, and the JavaScript glue read the module's pointers as signed 32-bit numbers. It now reads them unsigned.
