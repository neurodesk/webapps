# B1+ & B0 Field Mapping

In-browser quantitative MRI transmit RF ($B_1^+$) and static magnetic field ($B_0$) mapping:

- **Actual Flip-Angle Imaging (`b1_afi`):** Yarnykh (2007) analytical $B_1^+$ mapping from dual-TR spoiled GRE (`TR1`/`TR2` pair or 4D BIDS `TB1AFI`) with normalized-convolution masked 3D Gaussian smoothing.
- **Double-Angle Method (`b1_dam`):** Insko & Bolinger (1993) $\alpha / 2\alpha$ $B_1^+$ mapping with explicit out-of-domain guarding and T1/flip-angle ceiling warnings.
- **Bloch–Siegert Shift (`b1_bloch_siegert`):** Sacolick et al. (2010) calibrated peak $B_1^+$ ($\mu\text{T}$) and optional relative $B_1^+$ from $\pm\omega_{\text{RF}}$ phase pairs or pre-subtracted $\Delta\phi$ with explicit polarity and sequence-specific $K_{\text{BS}}$.
- **Dual-Echo $B_0$ Field Mapping (`b0_dual_echo`):** Jezzard & Balaban (1995) off-resonance maps in **Hz** and **ppm** (directly usable by `cest-mri` alongside `usable_mask.nii`) with median-DC-aligned $2\pi$-congruent 3D discrete Laplacian unwrapping, exact magnitude-sorted multi-clustering (`sunwrap`, 8/26-connected), or raw qMRLab-parity Laplacian unwrapping.
