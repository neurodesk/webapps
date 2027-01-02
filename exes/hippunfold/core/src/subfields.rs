use crate::nifti::Volume;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// Exact nearest-label propagation in voxel-index Euclidean metric (`label_gm_with_nearest_subfields.py`).
/// Uses a clean-room 3D KD-tree over all voxels where `subfields > 0`, matching `scipy.spatial.cKDTree`.
pub fn label_gm_with_nearest_subfields(
    subfields: &Volume,
    gm_mask: &Volume,
) -> Result<Volume, String> {
    if subfields.dims != gm_mask.dims {
        return Err("subfields and gm_mask dimensions differ".to_string());
    }
    let [nx, ny, nz] = subfields.dims;
    let mut pts: Vec<([i32; 3], i32)> = Vec::new();
    for z in 0..nz {
        for y in 0..ny {
            for x in 0..nx {
                let v = subfields.get(x, y, z).round() as i32;
                if v > 0 {
                    pts.push(([x as i32, y as i32, z as i32], v));
                }
            }
        }
    }
    if pts.is_empty() {
        return Err("No non-zero subfield voxels to propagate".to_string());
    }

    // Build balanced 3D KD-tree in-place
    struct KdNode {
        coord: [i32; 3],
        label: i32,
        axis: u8,
        left: usize,
        right: usize,
    }
    fn build(slice: &mut [([i32; 3], i32)], depth: usize, nodes: &mut Vec<KdNode>) -> usize {
        if slice.is_empty() {
            return usize::MAX;
        }
        let axis = (depth % 3) as u8;
        let mid = slice.len() / 2;
        slice.select_nth_unstable_by_key(mid, |item| item.0[axis as usize]);
        let (coord, label) = slice[mid];
        let idx = nodes.len();
        nodes.push(KdNode {
            coord,
            label,
            axis,
            left: usize::MAX,
            right: usize::MAX,
        });
        let (left_slice, rest) = slice.split_at_mut(mid);
        let right_slice = &mut rest[1..];
        let left = build(left_slice, depth + 1, nodes);
        let right = build(right_slice, depth + 1, nodes);
        nodes[idx].left = left;
        nodes[idx].right = right;
        idx
    }

    fn nearest(nodes: &[KdNode], idx: usize, q: [i32; 3], best_d2: &mut i64, best_lbl: &mut i32) {
        if idx == usize::MAX {
            return;
        }
        let node = &nodes[idx];
        let dx = (q[0] - node.coord[0]) as i64;
        let dy = (q[1] - node.coord[1]) as i64;
        let dz = (q[2] - node.coord[2]) as i64;
        let d2 = dx * dx + dy * dy + dz * dz;
        if d2 < *best_d2 {
            *best_d2 = d2;
            *best_lbl = node.label;
        }
        let ax = node.axis as usize;
        let diff = (q[ax] - node.coord[ax]) as i64;
        let (first, second) = if diff <= 0 {
            (node.left, node.right)
        } else {
            (node.right, node.left)
        };
        nearest(nodes, first, q, best_d2, best_lbl);
        if diff * diff < *best_d2 {
            nearest(nodes, second, q, best_d2, best_lbl);
        }
    }

    let mut nodes = Vec::with_capacity(pts.len());
    let root = build(&mut pts, 0, &mut nodes);

    let mut out = Volume::zeros(subfields.dims, subfields.affine);
    for z in 0..nz {
        for y in 0..ny {
            for x in 0..nx {
                if gm_mask.get(x, y, z) > 0.5 {
                    let existing = subfields.get(x, y, z).round() as i32;
                    if existing > 0 {
                        out.set(x, y, z, existing as f32);
                    } else {
                        let mut best_d2 = i64::MAX;
                        let mut best_lbl = 0i32;
                        nearest(
                            &nodes,
                            root,
                            [x as i32, y as i32, z as i32],
                            &mut best_d2,
                            &mut best_lbl,
                        );
                        out.set(x, y, z, best_lbl as f32);
                    }
                }
            }
        }
    }
    Ok(out)
}

/// Combine subfield labels with tissue DG (8->6) (`combine_dentate_subfield_labels_corobl`),
/// then after nearest-GM fill combine DG (8->6), SRLM (2->7), Cyst (7->8) (`combine_tissue_subfield_labels_corobl`).
pub fn combine_tissue_into_subfields(
    tissue: &Volume,
    subfields: &Volume,
    include_srlm_and_cyst: bool,
) -> Result<Volume, String> {
    if tissue.dims != subfields.dims {
        return Err("tissue and subfields dimensions differ".to_string());
    }
    let mut out = subfields.clone();
    for i in 0..out.data.len() {
        let t = tissue.data[i].round() as i32;
        let mut s = out.data[i].round() as i32;
        if t == 8 {
            s = s.max(6);
        }
        if include_srlm_and_cyst {
            if t == 2 {
                s = s.max(7);
            }
            if t == 7 {
                s = s.max(8);
            }
        }
        out.data[i] = s as f32;
    }
    Ok(out)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SubfieldVolumeRow {
    pub label: i32,
    pub name: String,
    pub voxels: usize,
    pub volume_mm3: f64,
}

pub const MULTIHIST7_SUBFIELD_NAMES: &[(i32, &str)] = &[
    (1, "Sub"),
    (2, "CA1"),
    (3, "CA2"),
    (4, "CA3"),
    (5, "CA4"),
    (6, "DG"),
    (7, "SRLM"),
    (8, "Cyst"),
];

pub fn compute_subfield_volumes(subfields: &Volume) -> Vec<SubfieldVolumeRow> {
    let vox_vol = subfields.voxel_volume();
    let mut counts: BTreeMap<i32, usize> = BTreeMap::new();
    for &v in &subfields.data {
        let lbl = v.round() as i32;
        if lbl > 0 {
            *counts.entry(lbl).or_insert(0) += 1;
        }
    }
    MULTIHIST7_SUBFIELD_NAMES
        .iter()
        .map(|&(id, name)| {
            let voxels = counts.get(&id).copied().unwrap_or(0);
            SubfieldVolumeRow {
                label: id,
                name: name.to_string(),
                voxels,
                volume_mm3: voxels as f64 * vox_vol,
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::nifti::mat4_identity;

    #[test]
    fn nearest_subfield_fill_assigns_exact_voronoi_labels() {
        let mut sub = Volume::zeros([7, 7, 7], mat4_identity());
        sub.set(1, 3, 3, 2.0);
        sub.set(5, 3, 3, 4.0);
        let mut gm = Volume::zeros([7, 7, 7], mat4_identity());
        for x in 0..7 {
            gm.set(x, 3, 3, 1.0);
        }
        let filled = label_gm_with_nearest_subfields(&sub, &gm).unwrap();
        assert_eq!(filled.get(0, 3, 3) as i32, 2);
        assert_eq!(filled.get(2, 3, 3) as i32, 2);
        assert_eq!(filled.get(4, 3, 3) as i32, 4);
        assert_eq!(filled.get(6, 3, 3) as i32, 4);
    }
}
