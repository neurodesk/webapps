use crate::c3d::{
    binarize, build_laynii_rim, compute_halfthick_mask, create_crop_ref, create_unfold_ref_slice,
    dilate_dentate_pd_src_sink, label_mask, reinsert_subject_labels, resample_mm, reslice_identity,
    retain_labels, signed_distance_transform, split_and_smooth_labels, trim_mm, trim_vox, Interp,
};
use crate::gifti::{GiftiLabelEntry, LabelGifti, MetricGifti, SurfaceMesh};
use crate::greedy::{
    greedy_deformable_ssd, moments_rigid_det1, reslice_label, GreedyDeformableParams,
};
use crate::laplace::{assign_boundary_terminals, solve_laplace_beltrami};
use crate::mesh::{generate_isosurface, repair_decimate_and_improve};
use crate::metrics::{
    mean_curvature, smoothing_gyrification, soft_tanh_norm, surface_to_surface_3d_distance,
};
use crate::nifti::{mat4_apply, write_volume_2d, Mat4, VectorField2D, VectorField3D, Volume};
use crate::resample::{
    build_barycentric_map, metric_to_volume_nearest_vertex, resample_labels, resample_metric,
    resample_surface, ribbon_label_to_volume, volume_to_surface_trilinear,
    warp_surface_by_field_3d, warp_surface_by_itk_2d,
};
use crate::subfields::{
    combine_tissue_into_subfields, compute_subfield_volumes, label_gm_with_nearest_subfields,
    SubfieldVolumeRow,
};
use crate::unfold::{
    flip_normals, rewrite_vertices_to_flat, set_surface_z_level, surface_smoothing,
};
use std::collections::BTreeMap;

pub const SHAPE_INJECT_LABELS_REG: &[i32] = &[1, 2, 3, 4, 5, 6, 8];
pub const SHAPE_INJECT_LABELS_REINSERT: &[i32] = &[7];
pub const SHAPE_INJECT_LABELS_OVERWRITE: &[i32] = &[2];

pub fn io_labels(is_dentate: bool) -> (&'static [i32], &'static [i32], &'static [i32]) {
    if is_dentate {
        (&[8], &[1, 3], &[2, 4, 7, 9, 10, 11, 0])
    } else {
        (&[1, 8], &[2, 4, 7, 10], &[0, 9, 11])
    }
}

pub fn ap_pd_labels(
    is_dentate: bool,
) -> (
    &'static [i32],
    &'static [i32],
    &'static [i32],
    &'static [i32],
) {
    if is_dentate {
        (&[5], &[6], &[9], &[10])
    } else {
        (&[5], &[6], &[3], &[8])
    }
}

pub fn dice_for_labels(a: &Volume, b: &Volume, labels: &[i32]) -> f64 {
    if a.data.len() != b.data.len() {
        return 0.0;
    }
    let mut inter = 0usize;
    let mut sum = 0usize;
    for (&va, &vb) in a.data.iter().zip(&b.data) {
        let la = va.round() as i32;
        let lb = vb.round() as i32;
        let ma = labels.contains(&la);
        let mb = labels.contains(&lb);
        if ma && mb {
            inter += 1;
        }
        if ma {
            sum += 1;
        }
        if mb {
            sum += 1;
        }
    }
    if sum == 0 {
        0.0
    } else {
        2.0 * inter as f64 / sum as f64
    }
}

pub struct ShapeInjectOutput {
    pub hipp_dseg: Volume,
    pub dentate_dseg: Option<Volume>,
    pub dentate_warning: Option<String>,
    pub affine_ras: Mat4,
    pub warp_ras: VectorField3D,
    pub qc_dice: f64,
}

/// Complete template shape injection stage matching `shape_inject.smk` + `coords.smk:create_upsampled_coords_ref`.
/// When `include_dentate` is false, the 0.1 mm dentate crop and template warp are skipped so missing
/// dentate/HATA labels cannot abort a hippocampal run and peak memory stays bounded.
pub fn run_shape_inject(
    pred_dseg: &Volume,
    tpl_hipp: &Volume,
    tpl_dentate: Option<&Volume>,
    smoothing_factor: f64,
    include_dentate: bool,
) -> Result<ShapeInjectOutput, String> {
    // 1. Resample template hipp tissue to 0.3mm and trim 5 voxels
    let tpl_res = resample_mm(tpl_hipp, [0.3, 0.3, 0.3], Interp::Nearest);
    let tpl_trim = trim_vox(&tpl_res, [5, 5, 5])?;

    // 2. Split and smooth labels_reg at 0.5mm for both subject (fixed) and template (moving),
    //    matching strictly by label ID so missing subject labels never misalign channels.
    let subj_split = split_and_smooth_labels(pred_dseg, SHAPE_INJECT_LABELS_REG, [0.5, 0.5, 0.5]);
    let tpl_split = split_and_smooth_labels(&tpl_trim, SHAPE_INJECT_LABELS_REG, [0.5, 0.5, 0.5]);

    let mut fixed_refs: Vec<&Volume> = Vec::new();
    let mut moving_refs: Vec<&Volume> = Vec::new();
    for (sl, s) in &subj_split {
        if let Some((_, t)) = tpl_split.iter().find(|(tl, _)| tl == sl) {
            let s_any = s.data.iter().any(|&v| v > 1e-4);
            let t_any = t.data.iter().any(|&v| v > 1e-4);
            if s_any && t_any {
                fixed_refs.push(s);
                moving_refs.push(t);
            }
        }
    }
    if fixed_refs.is_empty() {
        return Err(
            "No overlapping foreground labels between subject prediction and template".to_string(),
        );
    }

    // 3. Moments rigid (det +1) + multi-channel non-SVF Greedy SSD
    let affine_ras = moments_rigid_det1(&fixed_refs, &moving_refs)?;
    let params = GreedyDeformableParams {
        iterations: vec![100, 100],
        grad_sigma_vox: 1.732 * smoothing_factor,
        warp_sigma_vox: std::f64::consts::FRAC_1_SQRT_2 * smoothing_factor,
        epsilon: 1.0,
    };
    let warp_ras = greedy_deformable_ssd(&fixed_refs, &moving_refs, &affine_ras, &params)?;

    // 4. Upsampled coordinate ref for hipp (0.3mm)
    let hipp_tight = retain_labels(pred_dseg, &[1], 0.0);
    let hipp_ref = resample_mm(
        &trim_mm(&hipp_tight, [5.0, 5.0, 5.0])?,
        [0.3, 0.3, 0.3],
        Interp::Nearest,
    );

    // 5. Warp hipp template with -ri LABEL 0.1mm and reinsert subject cyst (label 7) over SRLM (label 2)
    let hipp_inject = reslice_label(&hipp_ref, tpl_hipp, &warp_ras, &affine_ras, 0.1)?;
    let hipp_dseg = reinsert_subject_labels(
        &hipp_inject,
        pred_dseg,
        SHAPE_INJECT_LABELS_REINSERT,
        SHAPE_INJECT_LABELS_OVERWRITE,
    )?;

    // 6. Optional dentate (0.1mm) only when explicitly requested.
    //    Dentate crop/warp failure is isolated as a warning so a missing dentate/HATA mask
    //    never aborts an otherwise valid hippocampal reconstruction.
    let (dentate_dseg, dentate_warning) = if include_dentate {
        match tpl_dentate {
            None => (
                None,
                Some("Dentate template missing; dentate gyrus reconstruction skipped".to_string()),
            ),
            Some(tpl_dg) => {
                let dg_tight = retain_labels(pred_dseg, &[8, 6], 0.0);
                match trim_mm(&dg_tight, [5.0, 5.0, 5.0]).and_then(|trimmed| {
                    let dentate_ref = resample_mm(&trimmed, [0.1, 0.1, 0.1], Interp::Nearest);
                    let tpl_dg_dilated = dilate_dentate_pd_src_sink(tpl_dg, 9, 10, 2, 10);
                    let dentate_inject =
                        reslice_label(&dentate_ref, &tpl_dg_dilated, &warp_ras, &affine_ras, 0.1)?;
                    reinsert_subject_labels(
                        &dentate_inject,
                        pred_dseg,
                        SHAPE_INJECT_LABELS_REINSERT,
                        SHAPE_INJECT_LABELS_OVERWRITE,
                    )
                }) {
                    Ok(dg) => (Some(dg), None),
                    Err(e) => (
                        None,
                        Some(format!("Dentate gyrus shape injection skipped ({e})")),
                    ),
                }
            }
        }
    } else {
        (None, None)
    };

    // 7. QC Dice of GM+DG on pred_dseg grid
    let hipp_on_pred = reslice_identity(pred_dseg, &hipp_dseg, Interp::Nearest)?;
    let qc_dice = dice_for_labels(pred_dseg, &hipp_on_pred, &[1, 8]);

    Ok(ShapeInjectOutput {
        hipp_dseg,
        dentate_dseg,
        dentate_warning,
        affine_ras,
        warp_ras,
        qc_dice,
    })
}

/// Fill 3D-enclosed zero holes inside a foreground mask using ONLY non-terminal hippocampal tissue
/// labels (`1`=GM, `2`=SRLM, `8`=DG) as candidates so hole filling can never synthesize false AP/PD
/// boundary terminals (`3`, `4`, `5`, `6`, `9`, `10`).
fn fill_enclosed_holes_nearest(vol: &Volume) -> Result<Volume, String> {
    let [nx, ny, nz] = vol.dims;
    let n = nx * ny * nz;
    let mut exterior = vec![false; n];
    let mut queue = std::collections::VecDeque::new();
    let idx = |x: usize, y: usize, z: usize| x + nx * (y + ny * z);
    let is_zero = |i: usize| vol.data[i].round() as i32 == 0;
    for z in 0..nz {
        for y in 0..ny {
            for x in 0..nx {
                if x == 0 || x + 1 == nx || y == 0 || y + 1 == ny || z == 0 || z + 1 == nz {
                    let i = idx(x, y, z);
                    if is_zero(i) && !exterior[i] {
                        exterior[i] = true;
                        queue.push_back((x, y, z));
                    }
                }
            }
        }
    }
    while let Some((x, y, z)) = queue.pop_front() {
        let nbrs = [
            (x.wrapping_sub(1), y, z),
            (x + 1, y, z),
            (x, y.wrapping_sub(1), z),
            (x, y + 1, z),
            (x, y, z.wrapping_sub(1)),
            (x, y, z + 1),
        ];
        for (ux, uy, uz) in nbrs {
            if ux < nx && uy < ny && uz < nz {
                let ni = idx(ux, uy, uz);
                if is_zero(ni) && !exterior[ni] {
                    exterior[ni] = true;
                    queue.push_back((ux, uy, uz));
                }
            }
        }
    }
    let mut hole_mask = Volume::zeros(vol.dims, vol.affine);
    let mut has_holes = false;
    for (i, &is_ext) in exterior.iter().enumerate() {
        if is_zero(i) && !is_ext {
            hole_mask.data[i] = 1.0;
            has_holes = true;
        }
    }
    if !has_holes {
        return Ok(vol.clone());
    }
    let tissue_only = retain_labels(vol, &[1, 2, 8], 0.0);
    if !tissue_only.data.iter().any(|&v| v > 0.5) {
        return Ok(vol.clone());
    }
    let filled = label_gm_with_nearest_subfields(&tissue_only, &hole_mask)?;
    let mut out = vol.clone();
    for i in 0..n {
        if hole_mask.data[i] > 0.5 && filled.data[i] > 0.5 {
            out.data[i] = filled.data[i];
        }
    }
    Ok(out)
}

/// Prepare non-injected labels (`prep_labels_without_inject` + upsampled coords ref) when shape injection is disabled.
/// Dentate unfolding is not supported without shape injection because the 9-class nnU-Net models do not predict
/// dentate PD boundary labels 9 and 10.
pub fn prep_noinject_dseg(pred_dseg: &Volume, is_dentate: bool) -> Result<Volume, String> {
    if is_dentate {
        return Err(
            "Dentate gyrus reconstruction requires template shape injection (9-class predictions do not contain dentate PD boundary labels 9 and 10)."
                .to_string(),
        );
    }
    let tight = retain_labels(pred_dseg, &[1], 0.0);
    let ref_vol = resample_mm(
        &trim_mm(&tight, [5.0, 5.0, 5.0])?,
        [0.3, 0.3, 0.3],
        Interp::Nearest,
    );
    let resliced = reslice_identity(&ref_vol, pred_dseg, Interp::Nearest)?;
    fill_enclosed_holes_nearest(&resliced)
}

/// Build the LayNii 1/2/3 rim volume (1=sink/pial, 2=src/WM, 3=GM) matching `prep_dseg_for_laynii`.
pub fn prep_laynii_rim(dseg: &Volume, is_dentate: bool) -> Volume {
    let (gm, src, sink) = io_labels(is_dentate);
    build_laynii_rim(dseg, gm, src, sink)
}

pub struct NativeSurfacesOutput {
    pub inner: SurfaceMesh,
    pub midthickness: SurfaceMesh,
    pub outer: SurfaceMesh,
    pub unfolded_inner: SurfaceMesh,
    pub unfolded_midthickness: SurfaceMesh,
    pub unfolded_outer: SurfaceMesh,
    pub coords_ap: Vec<f32>,
    pub coords_pd: Vec<f32>,
    pub thickness: Vec<f32>,
    pub curvature: Vec<f32>,
    pub gyrification: Vec<f32>,
    pub thickness_norm: Vec<f32>,
    pub curvature_norm: Vec<f32>,
    pub gyrification_norm: Vec<f32>,
    pub unfold2d_curvature_nii: Vec<u8>,
    pub unfold2d_thickness_nii: Vec<u8>,
    pub unfold2d_gyrification_nii: Vec<u8>,
}

fn gifti_structure_meta(
    is_left: bool,
    is_dentate: bool,
    space: &str,
    secondary: &str,
) -> BTreeMap<String, String> {
    let mut m = BTreeMap::new();
    let structure = match (is_left, is_dentate) {
        (true, false) => "HippocampusLeft",
        (false, false) => "HippocampusRight",
        (true, true) => "HippocampusDentateLeft",
        (false, true) => "HippocampusDentateRight",
    };
    let surf_type = if space == "unfold" {
        "Flat"
    } else {
        "Anatomical"
    };
    m.insert(
        "AnatomicalStructurePrimary".to_string(),
        structure.to_string(),
    );
    m.insert("GeometricType".to_string(), surf_type.to_string());
    m.insert(
        "AnatomicalStructureSecondary".to_string(),
        secondary.to_string(),
    );
    m
}

fn clip_slice_2d(vol: &Volume, lo: f32, hi: f32) -> Result<Vec<u8>, String> {
    let [nx, ny, _] = vol.dims;
    let mut data = Vec::with_capacity(nx * ny);
    for y in 0..ny {
        for x in 0..nx {
            let v = vol.get(x, y, 0);
            let clamped = if v.is_finite() { v.clamp(lo, hi) } else { 0.0 };
            data.push(clamped);
        }
    }
    write_volume_2d([nx, ny], &vol.affine, &data, true)
}

/// Extract native midthickness/inner/outer surfaces, AP/PD Laplace-Beltrami coordinates,
/// morphometry (thickness, curvature, sGI), unfolded flat surfaces, and 2D NIfTI maps for ANTs unfoldreg.
pub fn run_native_surfaces_and_unfold(
    dseg: &Volume,
    io_coords: &Volume,
    is_left: bool,
    is_dentate: bool,
) -> Result<NativeSurfacesOutput, String> {
    let (io_gm, io_src, io_sink) = io_labels(is_dentate);
    let (ap_src, ap_sink, pd_src, pd_sink) = ap_pd_labels(is_dentate);

    let gm_mask = label_mask(dseg, io_gm);
    let io_src_mask = label_mask(dseg, io_src);
    let io_sink_mask = label_mask(dseg, io_sink);
    let mut nan_lbls = Vec::new();
    nan_lbls.extend_from_slice(ap_sink);
    nan_lbls.extend_from_slice(ap_src);
    nan_lbls.extend_from_slice(pd_sink);
    nan_lbls.extend_from_slice(pd_src);
    let nan_mask = label_mask(dseg, &nan_lbls);

    // 1. Midthickness isosurface at 0.5 -> repair -> hole fill -> decimate 75% -> quality improvement
    let raw_mid = generate_isosurface(io_coords, &nan_mask, &io_src_mask, &io_sink_mask, 0.5)?;
    let sp = io_coords.spacing();
    let avg_sp = (sp[0] + sp[1] + sp[2]) / 3.0;
    let mut midthickness = repair_decimate_and_improve(&raw_mid, avg_sp, 10.0, 0.75, true);
    midthickness.metadata = gifti_structure_meta(is_left, is_dentate, "corobl", "MidThickness");

    // 2. Inner/outer surface warps via greedy registration of half-thickness masks -> GM mask
    let inner_mask = compute_halfthick_mask(io_coords, &gm_mask, true)?;
    let outer_mask = compute_halfthick_mask(io_coords, &gm_mask, false)?;
    let io_params = GreedyDeformableParams {
        iterations: vec![50, 50, 50],
        grad_sigma_vox: 3.0_f64.sqrt(),
        warp_sigma_vox: 0.707,
        epsilon: 1.0,
    };
    let id = crate::nifti::mat4_identity();
    let warp_inner = greedy_deformable_ssd(&[&inner_mask], &[&gm_mask], &id, &io_params)?;
    let warp_outer = greedy_deformable_ssd(&[&outer_mask], &[&gm_mask], &id, &io_params)?;
    let mut inner = warp_surface_by_field_3d(&midthickness, &warp_inner)?;
    inner.metadata = gifti_structure_meta(is_left, is_dentate, "corobl", "GrayWhite");
    let mut outer = warp_surface_by_field_3d(&midthickness, &warp_outer)?;
    outer.metadata = gifti_structure_meta(is_left, is_dentate, "corobl", "Pial");

    // 3. AP/PD boundary terminals from signed distance transforms mapped to midthickness
    let ap_src_mask = label_mask(dseg, ap_src);
    let ap_sink_mask = label_mask(dseg, ap_sink);
    let pd_src_mask = label_mask(dseg, pd_src);
    let pd_sink_mask = label_mask(dseg, pd_sink);
    for (name, mask, lbls) in [
        ("AP source", &ap_src_mask, ap_src),
        ("AP sink", &ap_sink_mask, ap_sink),
        ("PD source", &pd_src_mask, pd_src),
        ("PD sink", &pd_sink_mask, pd_sink),
    ] {
        if !mask.data.iter().any(|&v| v > 0.0) {
            return Err(format!(
                "Missing {name} boundary label(s) {lbls:?} required for {} unfolding",
                if is_dentate {
                    "dentate gyrus"
                } else {
                    "hippocampus"
                }
            ));
        }
    }
    let sdt_ap_src_vol = signed_distance_transform(&ap_src_mask);
    let sdt_ap_sink_vol = signed_distance_transform(&ap_sink_mask);
    let sdt_pd_src_vol = signed_distance_transform(&pd_src_mask);
    let sdt_pd_sink_vol = signed_distance_transform(&pd_sink_mask);

    let sdt_ap_src = volume_to_surface_trilinear(&sdt_ap_src_vol, &midthickness)?;
    let sdt_ap_sink = volume_to_surface_trilinear(&sdt_ap_sink_vol, &midthickness)?;
    let sdt_pd_src = volume_to_surface_trilinear(&sdt_pd_src_vol, &midthickness)?;
    let sdt_pd_sink = volume_to_surface_trilinear(&sdt_pd_sink_vol, &midthickness)?;

    let terms = assign_boundary_terminals(
        midthickness.points.len(),
        &midthickness.faces,
        &sdt_ap_src,
        &sdt_ap_sink,
        &sdt_pd_src,
        &sdt_pd_sink,
        5,
        0.0,
    )?;

    // 4. Laplace-Beltrami solve on midthickness for AP and PD coordinates
    let coords_ap = solve_laplace_beltrami(
        &midthickness.points,
        &midthickness.faces,
        &terms.ap_srcsink,
        true,
        true,
    )?;
    let coords_pd = solve_laplace_beltrami(
        &midthickness.points,
        &midthickness.faces,
        &terms.pd_srcsink,
        true,
        true,
    )?;

    // 5. Morphometry: thickness, curvature (on smoothed surface), sGI, and soft-tanh normalization.
    //    Scale Laplacian smoothing iterations with vertex count (~V/5000, clamped [10, 40]) so physical
    //    diffusion radius matches upstream's 10 iterations on a ~5k-vertex mesh (empirical sub-1425 L
    //    CA4 Dice: 0.956 scaled vs 0.9496 at fixed 10 iterations).
    let thickness = surface_to_surface_3d_distance(&outer, &inner)?;
    let smooth_iters =
        ((10.0 * (midthickness.points.len() as f64 / 5000.0)).round() as usize).clamp(10, 40);
    let smoothed_mid = surface_smoothing(&midthickness, 0.8, smooth_iters);
    let curvature = mean_curvature(&smoothed_mid);
    let gyrification = smoothing_gyrification(&midthickness, 1.5, 1.5, 4);

    let thickness_norm = soft_tanh_norm(&thickness, 5.0);
    let curvature_norm = soft_tanh_norm(&curvature, 5.0);
    let gyrification_norm = soft_tanh_norm(&gyrification, 5.0);

    // 6. Unfold flat surfaces (z = 0.0 inner, 1.25 mid, 2.5 outer) with flipped normals matching update_native_mesh_structure_unfold
    let unfold_mid_raw = rewrite_vertices_to_flat(
        &midthickness,
        &coords_ap,
        &coords_pd,
        is_left,
        is_dentate,
        1.25,
    );
    let mut unfolded_midthickness = flip_normals(&unfold_mid_raw);
    unfolded_midthickness.metadata =
        gifti_structure_meta(is_left, is_dentate, "unfold", "MidThickness");
    let mut unfolded_inner = set_surface_z_level(&unfolded_midthickness, 0.0);
    unfolded_inner.metadata = gifti_structure_meta(is_left, is_dentate, "unfold", "GrayWhite");
    let mut unfolded_outer = set_surface_z_level(&unfolded_midthickness, 2.5);
    unfolded_outer.metadata = gifti_structure_meta(is_left, is_dentate, "unfold", "Pial");

    // 7. Rasterize normalized metrics onto 2D unfolded slice for ANTs 2D SyN unfoldreg
    let ref_slice = create_unfold_ref_slice(is_dentate, is_left);
    let curv_3d =
        metric_to_volume_nearest_vertex(&curvature_norm, &unfolded_midthickness, &ref_slice, 10.0);
    let thick_3d =
        metric_to_volume_nearest_vertex(&thickness_norm, &unfolded_midthickness, &ref_slice, 10.0);
    let gyr_3d = metric_to_volume_nearest_vertex(
        &gyrification_norm,
        &unfolded_midthickness,
        &ref_slice,
        10.0,
    );

    let unfold2d_curvature_nii = clip_slice_2d(&curv_3d, -5.0, 5.0)?;
    let unfold2d_thickness_nii = clip_slice_2d(&thick_3d, -5.0, 5.0)?;
    let unfold2d_gyrification_nii = clip_slice_2d(&gyr_3d, -5.0, 5.0)?;

    Ok(NativeSurfacesOutput {
        inner,
        midthickness,
        outer,
        unfolded_inner,
        unfolded_midthickness,
        unfolded_outer,
        coords_ap,
        coords_pd,
        thickness,
        curvature,
        gyrification,
        thickness_norm,
        curvature_norm,
        gyrification_norm,
        unfold2d_curvature_nii,
        unfold2d_thickness_nii,
        unfold2d_gyrification_nii,
    })
}

pub fn affine_transform_surface(mesh: &SurfaceMesh, affine: &Mat4) -> SurfaceMesh {
    let mut out = mesh.clone();
    for p in &mut out.points {
        *p = mat4_apply(affine, *p);
    }
    out
}

pub struct ResampleAndSubfieldsOutput {
    pub inner_den_orig: SurfaceMesh,
    pub mid_den_orig: SurfaceMesh,
    pub outer_den_orig: SurfaceMesh,
    pub unfold_den: SurfaceMesh,
    pub thickness_den: MetricGifti,
    pub curvature_den: MetricGifti,
    pub gyrification_den: MetricGifti,
    pub subfields_den_label: LabelGifti,
    pub subfields_corobl: Volume,
    pub subfield_volumes: Vec<SubfieldVolumeRow>,
}

pub fn default_subfield_label_table() -> Vec<GiftiLabelEntry> {
    vec![
        GiftiLabelEntry {
            key: 0,
            name: "???".to_string(),
            rgba: [0.0, 0.0, 0.0, 0.0],
        },
        GiftiLabelEntry {
            key: 1,
            name: "Sub".to_string(),
            rgba: [0.0, 0.0, 0.8, 1.0],
        },
        GiftiLabelEntry {
            key: 2,
            name: "CA1".to_string(),
            rgba: [0.0, 0.6, 0.8, 1.0],
        },
        GiftiLabelEntry {
            key: 3,
            name: "CA2".to_string(),
            rgba: [0.2, 0.8, 0.2, 1.0],
        },
        GiftiLabelEntry {
            key: 4,
            name: "CA3".to_string(),
            rgba: [0.9, 0.8, 0.0, 1.0],
        },
        GiftiLabelEntry {
            key: 5,
            name: "CA4".to_string(),
            rgba: [0.9, 0.4, 0.0, 1.0],
        },
        GiftiLabelEntry {
            key: 6,
            name: "DG".to_string(),
            rgba: [0.8, 0.1, 0.1, 1.0],
        },
        GiftiLabelEntry {
            key: 7,
            name: "SRLM".to_string(),
            rgba: [0.5, 0.2, 0.7, 1.0],
        },
        GiftiLabelEntry {
            key: 8,
            name: "Cyst".to_string(),
            rgba: [0.8, 0.6, 0.8, 1.0],
        },
    ]
}

/// Apply optional 2D unfolded SyN registration, resample native surfaces/metrics to atlas density,
/// project atlas subfields back to native surface and corobl volume, and compute subfield volumes.
#[allow(clippy::too_many_arguments)]
pub fn run_unfoldreg_resample_and_subfields(
    native: &NativeSurfacesOutput,
    warp_2d: Option<&VectorField2D>,
    atlas_unfold_den: &SurfaceMesh,
    atlas_subfields_den: &LabelGifti,
    hipp_dseg_corobl: &Volume,
    corobl_to_orig_ras: &Mat4,
    is_left: bool,
) -> Result<ResampleAndSubfieldsOutput, String> {
    let ref_slice = create_unfold_ref_slice(false, is_left);
    let unfold_reg_native = match warp_2d {
        Some(w) => warp_surface_by_itk_2d(&native.unfolded_midthickness, w, &ref_slice)?,
        None => native.unfolded_midthickness.clone(),
    };

    // Map atlas vertices -> native vertices (for resampling subject geometry/metrics to atlas density)
    let native_to_atlas = build_barycentric_map(&unfold_reg_native, atlas_unfold_den)?;
    let inner_den_corobl = resample_surface(&native.inner, atlas_unfold_den, &native_to_atlas);
    let mid_den_corobl = resample_surface(&native.midthickness, atlas_unfold_den, &native_to_atlas);
    let outer_den_corobl = resample_surface(&native.outer, atlas_unfold_den, &native_to_atlas);

    let inner_den_orig = affine_transform_surface(&inner_den_corobl, corobl_to_orig_ras);
    let mid_den_orig = affine_transform_surface(&mid_den_corobl, corobl_to_orig_ras);
    let outer_den_orig = affine_transform_surface(&outer_den_corobl, corobl_to_orig_ras);

    let thickness_den = MetricGifti {
        values: resample_metric(&native.thickness_norm, &native_to_atlas),
        metadata: BTreeMap::new(),
    };
    let curvature_den = MetricGifti {
        values: resample_metric(&native.curvature_norm, &native_to_atlas),
        metadata: BTreeMap::new(),
    };
    let gyrification_den = MetricGifti {
        values: resample_metric(&native.gyrification_norm, &native_to_atlas),
        metadata: BTreeMap::new(),
    };

    // Map native vertices -> atlas vertices (for pulling atlas subfields onto native surface)
    let atlas_to_native = build_barycentric_map(atlas_unfold_den, &unfold_reg_native)?;
    let subfields_native_vals = resample_labels(&atlas_subfields_den.values, &atlas_to_native);

    // Map native surface subfields into corobl volume via ribbon mapping -> add DG -> nearest GM fill -> combine tissue
    let ribbon_vol = ribbon_label_to_volume(
        &subfields_native_vals,
        &native.inner,
        &native.outer,
        hipp_dseg_corobl,
    )?;
    let with_dg = combine_tissue_into_subfields(hipp_dseg_corobl, &ribbon_vol, false)?;
    let gm_mask = binarize(&retain_labels(hipp_dseg_corobl, &[1], 0.0));
    let gm_filled = label_gm_with_nearest_subfields(&with_dg, &gm_mask)?;
    let subfields_corobl = combine_tissue_into_subfields(hipp_dseg_corobl, &gm_filled, true)?;
    let subfield_volumes = compute_subfield_volumes(&subfields_corobl);

    let subfields_den_label = LabelGifti {
        values: atlas_subfields_den.values.clone(),
        labels: if atlas_subfields_den.labels.is_empty() {
            default_subfield_label_table()
        } else {
            atlas_subfields_den.labels.clone()
        },
        metadata: atlas_subfields_den.metadata.clone(),
    };

    Ok(ResampleAndSubfieldsOutput {
        inner_den_orig,
        mid_den_orig,
        outer_den_orig,
        unfold_den: atlas_unfold_den.clone(),
        thickness_den,
        curvature_den,
        gyrification_den,
        subfields_den_label,
        subfields_corobl,
        subfield_volumes,
    })
}

/// Build cropped original-space reference grid (`crop_res=0.2mm`, `crop_box=256x256x256`).
pub fn build_crop_ref(subfields_orig: &Volume) -> Result<Volume, String> {
    create_crop_ref(subfields_orig, [0.2, 0.2, 0.2], [256, 256, 256])
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::nifti::mat4_identity;

    #[test]
    fn hole_fill_uses_only_non_terminal_tissue_labels() {
        // Build a 5x5x5 volume with a shell of label 5 (AP source terminal) surrounding an enclosed
        // zero voxel at (2, 2, 2), plus GM (label 1) farther out at (0, 2, 2).
        // Hole filling must NEVER synthesize label 5 inside the enclosed hole.
        let mut vol = Volume::zeros([5, 5, 5], mat4_identity());
        for z in 1..=3 {
            for y in 1..=3 {
                for x in 1..=3 {
                    if !(x == 2 && y == 2 && z == 2) {
                        vol.set(x, y, z, 5.0);
                    }
                }
            }
        }
        vol.set(0, 2, 2, 1.0);

        let filled = fill_enclosed_holes_nearest(&vol).unwrap();
        assert_eq!(
            filled.get(2, 2, 2) as i32,
            1,
            "enclosed hole must fill from tissue label 1, not boundary terminal 5"
        );
    }

    #[test]
    fn shape_inject_isolates_missing_dentate_labels_as_warning() {
        // Minimal volume with hippocampal GM (1) and SRLM (2) only — no dentate labels 6 or 8.
        let mut pred = Volume::zeros([12, 12, 12], mat4_identity());
        let mut tpl = Volume::zeros([12, 12, 12], mat4_identity());
        for z in 4..8 {
            for y in 4..8 {
                for x in 4..8 {
                    pred.set(x, y, z, 1.0);
                    tpl.set(x, y, z, 1.0);
                }
            }
        }
        pred.set(5, 5, 5, 2.0);
        tpl.set(5, 5, 5, 2.0);
        let tpl_dg = tpl.clone();

        let out = run_shape_inject(&pred, &tpl, Some(&tpl_dg), 1.0, true).unwrap();
        assert!(out.dentate_dseg.is_none());
        assert!(
            out.dentate_warning
                .as_deref()
                .unwrap_or("")
                .contains("Dentate"),
            "expected dentate warning, got {:?}",
            out.dentate_warning
        );
    }
}
