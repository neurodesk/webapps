---
"greedy": patch
---

Use NiiVue's WebGL2 backend for Greedy's three image viewers instead of NiiVue 1.0.0-rc.13's default WebGPU backend. This avoids cross-API Vulkan-to-OpenGL DMA-BUF tiling corruption on Linux Intel Xe2 GPUs in Chromium-based browsers (Chrome, Brave, Chromium) and matches newer NiiVue releases, which default to WebGL2.
