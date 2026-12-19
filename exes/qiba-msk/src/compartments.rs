//! Configurable label-schema compartment statistics and aggregate cartilage summaries.
//!
//! Avoids hardcoding unverified anatomical channel assumptions: any positive segmentation label ID
//! receives exact per-label statistics (named via [`LabelSchema`] or `"Label <id>"` by default),
//! followed by an aggregate `"Whole Cartilage"` summary across all positive label voxels.

use std::collections::BTreeMap;

use ndarray::Array3;
use serde::Serialize;

use crate::{QibaError, Result};

/// DOSMA / OpenMSK native upstream patellar cartilage label code.
pub const DOSMA_PATELLAR_CARTILAGE: u16 = 1;
/// DOSMA / OpenMSK native upstream femoral cartilage label code.
pub const DOSMA_FEMORAL_CARTILAGE: u16 = 2;
/// DOSMA / OpenMSK native upstream medial tibial cartilage label code.
pub const DOSMA_MEDIAL_TIBIAL_CARTILAGE: u16 = 3;
/// DOSMA / OpenMSK native upstream lateral tibial cartilage label code.
pub const DOSMA_LATERAL_TIBIAL_CARTILAGE: u16 = 4;

/// Anatomical knee laterality required to orient medial vs lateral in DICOM LPS coordinates
/// (`+X` = patient Left, `-X` = patient Right).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum KneeLaterality {
    /// Left knee: medial side is toward `-X` (smaller LPS X), lateral side is toward `+X`.
    Left,
    /// Right knee: medial side is toward `+X` (larger LPS X), lateral side is toward `-X`.
    Right,
}

impl KneeLaterality {
    /// Return `true` when medial cartilage has LARGER DICOM LPS `X` than lateral cartilage.
    ///
    /// In DICOM LPS (`+X` = Left), the body midline sits at smaller `X` for the left knee and at
    /// larger `X` for the right knee.
    pub fn medial_is_greater_x(self) -> bool {
        matches!(self, Self::Right)
    }

    /// Parse a single DICOM laterality attribute value (`ImageLaterality (0020,0062)`,
    /// `Laterality (0020,0060)`, or `FrameLaterality (0020,9072)`).
    ///
    /// Returns `Ok(Some(Left | Right))` for `"L"`/`"LEFT"` or `"R"`/`"RIGHT"`, `Ok(None)` for
    /// empty/absent strings, and `Err(QibaError::Laterality)` for bilateral (`"B"`), unpaired
    /// (`"U"`), or any unrecognized non-empty value so bilateral exams are never silently treated
    /// as absent.
    ///
    /// # Errors
    /// Returns [`QibaError::Laterality`] on bilateral, unpaired, or unrecognized non-empty codes.
    pub fn parse_dicom_code(raw: &str) -> Result<Option<Self>> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Ok(None);
        }
        match trimmed.to_ascii_uppercase().as_str() {
            "L" | "LEFT" => Ok(Some(Self::Left)),
            "R" | "RIGHT" => Ok(Some(Self::Right)),
            "B" | "BILATERAL" => Err(QibaError::Laterality {
                reason: format!(
                    "DICOM laterality '{trimmed}' indicates a bilateral acquisition; refusing to \
                     assign unilateral knee laterality"
                ),
            }),
            "U" | "UNPAIRED" => Err(QibaError::Laterality {
                reason: format!(
                    "DICOM laterality '{trimmed}' indicates an unpaired anatomy; refusing to \
                     assign knee laterality"
                ),
            }),
            other => Err(QibaError::Laterality {
                reason: format!(
                    "unrecognized DICOM laterality value '{other}'; expected 'L' or 'R'"
                ),
            }),
        }
    }

    /// Parse unambiguous left/right knee tokens (`left`/`lt`, `right`/`rt`) from a series
    /// description or protocol name (intentionally ignoring ambiguous single-letter `l`/`r`
    /// tokens).
    ///
    /// # Errors
    /// Returns [`QibaError::Laterality`] if the text mentions both left and right.
    pub fn parse_description_hint(desc: &str) -> Result<Option<Self>> {
        let tokens: Vec<String> = desc
            .split(|c: char| !c.is_ascii_alphanumeric())
            .filter(|t| !t.is_empty())
            .map(|t| t.to_ascii_lowercase())
            .collect();
        let has_left = tokens.iter().any(|t| t == "left" || t == "lt");
        let has_right = tokens.iter().any(|t| t == "right" || t == "rt");
        match (has_left, has_right) {
            (true, true) => Err(QibaError::Laterality {
                reason: format!(
                    "series description '{desc}' mentions both left and right knee; refusing to guess"
                ),
            }),
            (true, false) => Ok(Some(Self::Left)),
            (false, true) => Ok(Some(Self::Right)),
            (false, false) => Ok(None),
        }
    }

    /// Resolve knee laterality from an explicit CLI/manifest option (`"left"`, `"right"`, `"auto"`),
    /// DICOM `ImageLaterality`/`Laterality` (`"L"`/`"R"`), and optional series description/protocol
    /// tokens. Returns an error when laterality is missing, bilateral/unpaired, OR when any two
    /// sources contradict each other.
    ///
    /// # Errors
    /// Returns [`QibaError::Laterality`] if laterality is missing, bilateral, or conflicting.
    pub fn resolve(
        explicit_option: &str,
        dicom_laterality: Option<&str>,
        description_hint: Option<&str>,
    ) -> Result<Self> {
        let explicit = match explicit_option {
            "left" => Some(Self::Left),
            "right" => Some(Self::Right),
            "auto" => None,
            other => {
                return Err(QibaError::Laterality {
                    reason: format!("unsupported laterality option '{other}'"),
                });
            }
        };

        let dicom_side = match dicom_laterality {
            Some(raw) => Self::parse_dicom_code(raw)?,
            None => None,
        };
        let desc_side = match description_hint {
            Some(desc) => Self::parse_description_hint(desc)?,
            None => None,
        };

        if let (Some(dcm), Some(desc)) = (dicom_side, desc_side) {
            if dcm != desc {
                return Err(QibaError::Laterality {
                    reason: format!(
                        "DICOM ImageLaterality/Laterality ({dcm:?}) contradicts series \
                         description hint ({desc:?}); refusing to guess knee side"
                    ),
                });
            }
        }
        if let (Some(exp), Some(dcm)) = (explicit, dicom_side) {
            if exp != dcm {
                return Err(QibaError::Laterality {
                    reason: format!(
                        "explicit laterality option '{explicit_option}' contradicts DICOM \
                         ImageLaterality/Laterality ({dcm:?}); refusing to override conflicting \
                         knee side"
                    ),
                });
            }
        }
        if let (Some(exp), Some(desc)) = (explicit, desc_side) {
            if exp != desc {
                return Err(QibaError::Laterality {
                    reason: format!(
                        "explicit laterality option '{explicit_option}' contradicts series \
                         description hint ({desc:?}); refusing to override conflicting knee side"
                    ),
                });
            }
        }

        if let Some(exp) = explicit {
            return Ok(exp);
        }
        if let Some(dcm) = dicom_side {
            return Ok(dcm);
        }
        if let Some(desc) = desc_side {
            return Ok(desc);
        }

        Err(QibaError::Laterality {
            reason: "cannot determine knee laterality (left vs right) from DICOM \
                     ImageLaterality/Laterality or SeriesDescription; refusing to guess \
                     (pass laterality=left or laterality=right explicitly)"
                .to_string(),
        })
    }
}

/// Mapping from positive integer segmentation label codes to human-readable compartment names.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct LabelSchema {
    /// Name of the segmentation schema (e.g. `"generic"`, or a verified model-specific schema).
    pub schema_name: String,
    /// Optional human-readable names keyed by positive label ID.
    pub names: BTreeMap<u16, String>,
}

impl LabelSchema {
    /// Generic schema that names every observed positive label `"Label <id>"` without assuming an
    /// unverified channel-to-anatomy convention.
    pub fn generic() -> Self {
        Self {
            schema_name: "generic".to_string(),
            names: BTreeMap::new(),
        }
    }

    /// DOSMA `StanfordQDessBoneUNet2DSagittal` 4-class knee cartilage schema (channels `1..=4`).
    /// Labels outside `1..=4` (such as meniscus/bone channels `5..=9`) are excluded from cartilage
    /// summaries; bundle release remains gated on a golden DOSMA Python parity fixture.
    pub fn dosma_knee() -> Self {
        let mut names = BTreeMap::new();
        names.insert(DOSMA_PATELLAR_CARTILAGE, "Patellar Cartilage".to_string());
        names.insert(DOSMA_FEMORAL_CARTILAGE, "Femoral Cartilage".to_string());
        names.insert(
            DOSMA_MEDIAL_TIBIAL_CARTILAGE,
            "Medial Tibial Cartilage".to_string(),
        );
        names.insert(
            DOSMA_LATERAL_TIBIAL_CARTILAGE,
            "Lateral Tibial Cartilage".to_string(),
        );
        Self {
            schema_name: "dosma_goyal_sagittal".to_string(),
            names,
        }
    }

    /// Resolve a display name for `label_id`.
    pub fn label_name(&self, label_id: u16) -> String {
        self.names
            .get(&label_id)
            .cloned()
            .unwrap_or_else(|| format!("Label {label_id}"))
    }
}

/// Quantitative summary statistics for one segmentation label (or the `"Whole Cartilage"` aggregate).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct CompartmentStats {
    /// Segmentation label ID (`None` for the aggregate `"Whole Cartilage"` row).
    pub label_id: Option<u16>,
    /// Compartment display name.
    pub name: String,
    /// Total MAPSS voxels carrying this label.
    pub voxel_count: usize,
    /// Total MAPSS volume (`voxel_count * voxel_volume_mm3`) in cubic millimeters.
    pub volume_mm3: f64,
    /// Count of voxels inside this compartment with a valid finite relaxation fit.
    pub valid_fit_count: usize,
    /// Fraction `valid_fit_count / voxel_count` (`0.0` if `voxel_count == 0`).
    pub valid_fit_fraction: f64,
    /// Arithmetic mean of valid relaxation times (ms).
    pub mean_ms: Option<f64>,
    /// Sample standard deviation of valid relaxation times (ms; `0.0` for `n == 1`).
    pub std_ms: Option<f64>,
    /// Median of valid relaxation times (ms).
    pub median_ms: Option<f64>,
    /// Interquartile range (`Q3 - Q1`) of valid relaxation times (ms).
    pub iqr_ms: Option<f64>,
    /// Arithmetic mean `R^2` across valid fits in this compartment.
    pub mean_r2: Option<f64>,
}

/// Compute per-label and aggregate `"Whole Cartilage"` statistics on the MAPSS grid.
///
/// # Errors
/// Returns [`QibaError::DimensionMismatch`] or [`QibaError::InvalidFitConfig`].
pub fn compute_compartment_stats(
    labels: &Array3<u16>,
    t_map_ms: &Array3<f32>,
    r2_map: &Array3<f32>,
    voxel_volume_mm3: f64,
    schema: &LabelSchema,
) -> Result<Vec<CompartmentStats>> {
    if labels.dim() != t_map_ms.dim() || labels.dim() != r2_map.dim() {
        return Err(QibaError::DimensionMismatch {
            reason: format!(
                "labels {:?}, t_map {:?}, and r2_map {:?} shapes must match",
                labels.dim(),
                t_map_ms.dim(),
                r2_map.dim()
            ),
        });
    }
    if !voxel_volume_mm3.is_finite() || voxel_volume_mm3 <= 0.0 {
        return Err(QibaError::InvalidFitConfig {
            reason: format!("voxel_volume_mm3 must be finite positive, got {voxel_volume_mm3}"),
        });
    }

    struct Bucket {
        voxel_count: usize,
        t_values: Vec<f64>,
        r2_values: Vec<f64>,
    }

    let mut per_label: BTreeMap<u16, Bucket> = BTreeMap::new();
    let mut whole = Bucket {
        voxel_count: 0,
        t_values: Vec::new(),
        r2_values: Vec::new(),
    };

    let filter_to_schema = !schema.names.is_empty();
    let (nx, ny, nz) = labels.dim();
    for k in 0..nz {
        for r in 0..ny {
            for c in 0..nx {
                let lbl = labels[[c, r, k]];
                if lbl == 0 || (filter_to_schema && !schema.names.contains_key(&lbl)) {
                    continue;
                }
                let entry = per_label.entry(lbl).or_insert_with(|| Bucket {
                    voxel_count: 0,
                    t_values: Vec::new(),
                    r2_values: Vec::new(),
                });
                entry.voxel_count += 1;
                whole.voxel_count += 1;

                let t_val = t_map_ms[[c, r, k]];
                let r2_val = r2_map[[c, r, k]];
                if t_val.is_finite() && r2_val.is_finite() {
                    entry.t_values.push(f64::from(t_val));
                    entry.r2_values.push(f64::from(r2_val));
                    whole.t_values.push(f64::from(t_val));
                    whole.r2_values.push(f64::from(r2_val));
                }
            }
        }
    }

    let mut rows = Vec::with_capacity(per_label.len() + 1);
    for (label_id, bucket) in per_label {
        rows.push(summarize_bucket(
            Some(label_id),
            schema.label_name(label_id),
            bucket.voxel_count,
            bucket.t_values,
            &bucket.r2_values,
            voxel_volume_mm3,
        ));
    }
    rows.push(summarize_bucket(
        None,
        "Whole Cartilage".to_string(),
        whole.voxel_count,
        whole.t_values,
        &whole.r2_values,
        voxel_volume_mm3,
    ));

    Ok(rows)
}

fn summarize_bucket(
    label_id: Option<u16>,
    name: String,
    voxel_count: usize,
    mut t_values: Vec<f64>,
    r2_values: &[f64],
    voxel_volume_mm3: f64,
) -> CompartmentStats {
    let valid_fit_count = t_values.len();
    let valid_fit_fraction = if voxel_count > 0 {
        (valid_fit_count as f64) / (voxel_count as f64)
    } else {
        0.0
    };
    let volume_mm3 = (voxel_count as f64) * voxel_volume_mm3;

    if valid_fit_count == 0 {
        return CompartmentStats {
            label_id,
            name,
            voxel_count,
            volume_mm3,
            valid_fit_count: 0,
            valid_fit_fraction,
            mean_ms: None,
            std_ms: None,
            median_ms: None,
            iqr_ms: None,
            mean_r2: None,
        };
    }

    let n = valid_fit_count as f64;
    let mean = t_values.iter().sum::<f64>() / n;
    let std = if valid_fit_count >= 2 {
        let var = t_values.iter().map(|v| (v - mean).powi(2)).sum::<f64>() / (n - 1.0);
        var.max(0.0).sqrt()
    } else {
        0.0
    };
    t_values.sort_by(f64::total_cmp);
    let median = percentile_sorted(&t_values, 0.50);
    let q1 = percentile_sorted(&t_values, 0.25);
    let q3 = percentile_sorted(&t_values, 0.75);
    let mean_r2 = r2_values.iter().sum::<f64>() / (r2_values.len() as f64);

    CompartmentStats {
        label_id,
        name,
        voxel_count,
        volume_mm3,
        valid_fit_count,
        valid_fit_fraction,
        mean_ms: Some(mean),
        std_ms: Some(std),
        median_ms: Some(median),
        iqr_ms: Some((q3 - q1).max(0.0)),
        mean_r2: Some(mean_r2),
    }
}

fn percentile_sorted(sorted: &[f64], p: f64) -> f64 {
    if sorted.len() == 1 {
        return sorted[0];
    }
    let pos = p * ((sorted.len() - 1) as f64);
    let lo = pos.floor() as usize;
    let hi = pos.ceil() as usize;
    let frac = pos - (lo as f64);
    sorted[lo] * (1.0 - frac) + sorted[hi] * frac
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn computes_exact_per_label_and_whole_cartilage_summaries() {
        let mut labels = Array3::<u16>::zeros((2, 2, 1));
        let mut t_map = Array3::from_elem((2, 2, 1), f32::NAN);
        let mut r2_map = Array3::from_elem((2, 2, 1), f32::NAN);

        labels[[0, 0, 0]] = 1;
        t_map[[0, 0, 0]] = 40.0;
        r2_map[[0, 0, 0]] = 0.98;

        labels[[1, 0, 0]] = 1;
        t_map[[1, 0, 0]] = 44.0;
        r2_map[[1, 0, 0]] = 0.96;

        // Label 2 has 1 valid and 1 NaN (failed fit).
        labels[[0, 1, 0]] = 2;
        t_map[[0, 1, 0]] = 30.0;
        r2_map[[0, 1, 0]] = 0.90;
        labels[[1, 1, 0]] = 2;

        let stats =
            compute_compartment_stats(&labels, &t_map, &r2_map, 0.75, &LabelSchema::generic())
                .unwrap();
        assert_eq!(stats.len(), 3);
        assert_eq!(stats[0].name, "Label 1");
        assert_eq!(stats[0].voxel_count, 2);
        assert_eq!(stats[0].valid_fit_count, 2);
        assert!((stats[0].mean_ms.unwrap() - 42.0).abs() < 1e-6);
        assert!((stats[0].median_ms.unwrap() - 42.0).abs() < 1e-6);
        assert!((stats[0].volume_mm3 - 1.5).abs() < 1e-6);

        assert_eq!(stats[1].name, "Label 2");
        assert_eq!(stats[1].voxel_count, 2);
        assert_eq!(stats[1].valid_fit_count, 1);
        assert!((stats[1].valid_fit_fraction - 0.5).abs() < 1e-6);

        assert_eq!(stats[2].name, "Whole Cartilage");
        assert_eq!(stats[2].label_id, None);
        assert_eq!(stats[2].voxel_count, 4);
        assert_eq!(stats[2].valid_fit_count, 3);
    }

    #[test]
    fn named_dosma_schema_excludes_non_cartilage_labels_from_whole_cartilage() {
        let mut labels = Array3::<u16>::zeros((3, 1, 1));
        let mut t_map = Array3::from_elem((3, 1, 1), f32::NAN);
        let mut r2_map = Array3::from_elem((3, 1, 1), f32::NAN);

        labels[[0, 0, 0]] = DOSMA_FEMORAL_CARTILAGE;
        t_map[[0, 0, 0]] = 42.0;
        r2_map[[0, 0, 0]] = 0.99;

        // Label 5 (medial meniscus) and Label 7 (femur bone) must NEVER leak into Whole Cartilage.
        labels[[1, 0, 0]] = 5;
        t_map[[1, 0, 0]] = 18.0;
        r2_map[[1, 0, 0]] = 0.99;
        labels[[2, 0, 0]] = 7;
        t_map[[2, 0, 0]] = 120.0;
        r2_map[[2, 0, 0]] = 0.99;

        let stats =
            compute_compartment_stats(&labels, &t_map, &r2_map, 1.0, &LabelSchema::dosma_knee())
                .unwrap();
        assert_eq!(stats.len(), 2);
        assert_eq!(stats[0].label_id, Some(DOSMA_FEMORAL_CARTILAGE));
        assert_eq!(stats[0].name, "Femoral Cartilage");
        assert_eq!(stats[1].name, "Whole Cartilage");
        assert_eq!(stats[1].voxel_count, 1);
        assert!((stats[1].mean_ms.unwrap() - 42.0).abs() < 1e-6);
    }

    #[test]
    fn laterality_rejects_bilateral_unpaired_bare_letters_and_contradictions() {
        assert!(KneeLaterality::resolve("auto", Some("B"), None).is_err());
        assert!(KneeLaterality::resolve("left", Some("B"), None).is_err());
        assert!(KneeLaterality::resolve("auto", Some("U"), None).is_err());
        assert!(KneeLaterality::resolve("auto", Some("X"), None).is_err());
        // Bare single-letter "l"/"r" tokens must not falsely infer laterality.
        assert!(KneeLaterality::resolve("auto", None, Some("qDESS_r_sag")).is_err());
        // Explicit option contradicting series description must fail closed.
        assert!(KneeLaterality::resolve("left", None, Some("3D_DESS_Right_Knee")).is_err());
        assert_eq!(
            KneeLaterality::resolve("auto", Some("R"), Some("3D_DESS_Right_Knee")).unwrap(),
            KneeLaterality::Right
        );
    }
}
