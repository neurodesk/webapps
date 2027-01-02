// SPDX-License-Identifier: Apache-2.0
//! Adapter over [`dwi_gp::multishell`] returning [`dwi_shore::TargetFit`] records.

use dwi_gp::multishell::{self, PredictionWeights};
use dwi_shore::TargetFit;

pub use dwi_gp::multishell::{Hyper, fit_hyper};

fn into_target_fit(w: PredictionWeights) -> TargetFit {
    TargetFit {
        b0_weight: 0.0,
        volumes: w.volumes,
        weights: w.weights,
    }
}

/// Prediction weights from every volume, the target included.
pub fn fits_including_target(
    h: &Hyper,
    gradients: &[(f64, [f64; 3])],
) -> Result<Vec<TargetFit>, String> {
    multishell::fits_including_target(h, gradients)
        .map(|list| list.into_iter().map(into_target_fit).collect())
}

/// Leave-one-out prediction weights for every volume with hyperparameters `h`.
pub fn fits(h: &Hyper, gradients: &[(f64, [f64; 3])]) -> Result<Vec<TargetFit>, String> {
    multishell::fits(h, gradients).map(|list| list.into_iter().map(into_target_fit).collect())
}
