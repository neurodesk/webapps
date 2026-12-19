# Cartilage T1rho

Browser-native quantitative MRI webapp for articular cartilage $T_{1\rho}$ (spin-lock) and $T_2$ (multi-echo) relaxometry mapping, compartment ROI quantification, and optional bilaminar (deep vs. superficial) depth stratification.

## Methods

- **Mono-exponential NLLS (`mono_nls`):** $S(t) = S_0 \exp(-t/T)$ via multi-bracket variable projection (48-point log-spaced sweep, Brent refinement on every detected local minimum plus endpoints, guarded Levenberg–Marquardt polish in shifted time basis $t - t_0$).
- **Baseline-offset NLLS (`mono_offset_nls`):** $S(t) = S_0 \exp(-t/T) + C$ ($S_0 \ge 0, C \ge 0$, requires $\ge 4$ fitted time points) via exact 2-variable NNLS variable projection and projected damped Gauss–Newton polish.
- **Log-linear OLS (`mono_loglinear`):** $\ln S(t) = \ln S_0 - t/T$ on strictly positive samples with signal-space $R^2$ scoring.
- **Bilaminar depth stratification (optional):** When a subchondral bone mask is supplied alongside a cartilage mask, computes exact $O(N)$ anisotropic 3D squared Euclidean distances (Felzenszwalb & Huttenlocher 2012) to subchondral bone and per-compartment non-bone articular surface to stratify Deep ($d_{\text{bone}} < d_{\text{surf}}$) and Superficial ($d_{\text{bone}} \ge d_{\text{surf}}$) zones.

## Verification

Verified against pinned Docker containers running **DOSMA v0.1.2**, **SciPy v1.14.1** (multi-start TRF + 3D EDT), and **qMRLab v3.0.0** (`mono_t2`) in `packages/cartilage-t1rho/validation/verify_reference.py`. See [docs/quality/cartilage-t1rho-parity.md](../../docs/quality/cartilage-t1rho-parity.md).
