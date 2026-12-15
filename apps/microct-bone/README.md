# Micro-CT Bone

Browser-native 3D trabecular and cortical micro-CT bone morphometry following the Bouxsein et al. (2010) JBMR guidelines.

## Features

- **Trabecular 3D morphometry:** `BV/TV`, `TV`, `BV`, Marching Cubes `BS`, `BS/BV`, `BS/TV`, direct 3D sphere-fitting local thickness (`Tb.Th`) and separation (`Tb.Sp`), direct and plate-model `Tb.N`, exact 3D Euler characteristic (`χ_raw`, `χ_edge`), Betti numbers (`β₀, β₁, β₂`), and Odgaard–Gundersen / BoneJ connectivity density (`Conn.D`).
- **Cortical cross-sectional morphometry:** per-slice `Ct.Ar`, `Tt.Ar`, `Ma.Ar`, `Ct.Ar/Tt.Ar`, closed 2D `Ct.Po`, principal and polar area moments of inertia (`Imax`, `Imin`, `J`), open-ring / multi-bone diagnostics, and pore-filled 3D `Ct.Th` along any long-bone axis (`Z`, `Y`, or `X`).
- **Segmentation & VOI support:** automatic binary vs robust `[p0.5, p99.5]` Otsu thresholding, manual threshold, optional boundary-preserving floating-island removal, and optional 3D VOI masks (both sampling VOIs and pre-masked scans).

## Built-in example

Segmented 100×100×100 human trabecular bone Xradia micro-CT (`17.4 µm` isotropic) from Michael Kuczynski (2024), *MicroCT Trabecular Bone Samples for Trabecular Thickness and Separation Measures*, Zenodo [`10.5281/zenodo.11061947`](https://doi.org/10.5281/zenodo.11061947) (CC BY 4.0).
