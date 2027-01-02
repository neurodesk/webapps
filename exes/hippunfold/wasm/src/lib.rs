use hippunfold_core::gifti::{
    read_label_gifti, read_metric_gifti, read_surface_gifti, write_label_gifti, write_metric_gifti,
    write_surface_gifti, MetricGifti,
};
use hippunfold_core::nifti::{
    read_vector_field_2d, read_volume, write_volume, Mat4, NiftiDtype, Volume,
};
use hippunfold_core::pipeline::{
    affine_transform_surface, build_crop_ref as core_build_crop_ref,
    prep_laynii_rim as core_prep_laynii_rim, prep_noinject_dseg as core_prep_noinject_dseg,
    run_native_surfaces_and_unfold, run_shape_inject, run_unfoldreg_resample_and_subfields,
    NativeSurfacesOutput,
};
use hippunfold_core::subfields::compute_subfield_volumes;
use js_sys::{Float32Array, Float64Array, Object, Reflect, Uint32Array, Uint8Array};
use std::collections::BTreeMap;
use wasm_bindgen::prelude::*;

fn err(msg: String) -> JsValue {
    JsValue::from_str(&msg)
}

fn set_prop(obj: &Object, key: &str, val: JsValue) -> Result<(), JsValue> {
    Reflect::set(obj, &JsValue::from_str(key), &val)?;
    Ok(())
}

fn u8_arr(bytes: &[u8]) -> JsValue {
    Uint8Array::from(bytes).into()
}

fn parse_mat4(slice: &[f64]) -> Result<Mat4, JsValue> {
    if slice.len() != 16 {
        return Err(err(format!(
            "Expected 16 affine elements, got {}",
            slice.len()
        )));
    }
    Ok([
        [slice[0], slice[1], slice[2], slice[3]],
        [slice[4], slice[5], slice[6], slice[7]],
        [slice[8], slice[9], slice[10], slice[11]],
        [slice[12], slice[13], slice[14], slice[15]],
    ])
}

#[wasm_bindgen]
pub fn version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

#[wasm_bindgen]
pub fn shape_inject(
    pred_dseg_nii: &[u8],
    tpl_hipp_nii: &[u8],
    tpl_dentate_nii: Option<Vec<u8>>,
    smoothing_factor: f64,
    include_dentate: bool,
) -> Result<Object, JsValue> {
    let pred = read_volume(pred_dseg_nii).map_err(err)?;
    let tpl_h = read_volume(tpl_hipp_nii).map_err(err)?;
    let mut dentate_decode_warn: Option<String> = None;
    let (tpl_d, run_dentate) = match tpl_dentate_nii {
        Some(ref b) if include_dentate && !b.is_empty() => match read_volume(b) {
            Ok(v) => (Some(v), true),
            Err(e) => {
                dentate_decode_warn = Some(format!("Dentate template decode failed ({e})"));
                (None, false)
            }
        },
        _ => (None, include_dentate),
    };
    let out = run_shape_inject(&pred, &tpl_h, tpl_d.as_ref(), smoothing_factor, run_dentate)
        .map_err(err)?;
    let dentate_warning = dentate_decode_warn.or(out.dentate_warning);

    let hipp_bytes = write_volume(&out.hipp_dseg, NiftiDtype::U8, true).map_err(err)?;

    let obj = Object::new();
    set_prop(&obj, "hipp_dseg", u8_arr(&hipp_bytes))?;
    if let Some(ref dg) = out.dentate_dseg {
        let dentate_bytes = write_volume(dg, NiftiDtype::U8, true).map_err(err)?;
        set_prop(&obj, "dentate_dseg", u8_arr(&dentate_bytes))?;
    } else {
        set_prop(&obj, "dentate_dseg", JsValue::NULL)?;
    }
    if let Some(ref warn) = dentate_warning {
        set_prop(&obj, "dentate_warning", JsValue::from_str(warn))?;
    } else {
        set_prop(&obj, "dentate_warning", JsValue::NULL)?;
    }
    set_prop(&obj, "qc_dice", JsValue::from_f64(out.qc_dice))?;
    Ok(obj)
}

#[wasm_bindgen]
pub fn prep_noinject(pred_dseg_nii: &[u8], is_dentate: bool) -> Result<Vec<u8>, JsValue> {
    let pred = read_volume(pred_dseg_nii).map_err(err)?;
    let out = core_prep_noinject_dseg(&pred, is_dentate).map_err(err)?;
    write_volume(&out, NiftiDtype::U8, true).map_err(err)
}

#[wasm_bindgen]
pub fn prep_laynii_rim(dseg_nii: &[u8], is_dentate: bool) -> Result<Vec<u8>, JsValue> {
    let dseg = read_volume(dseg_nii).map_err(err)?;
    let rim = core_prep_laynii_rim(&dseg, is_dentate);
    write_volume(&rim, NiftiDtype::U8, true).map_err(err)
}

#[wasm_bindgen]
pub fn native_surfaces_and_unfold(
    dseg_nii: &[u8],
    io_coords_nii: &[u8],
    is_left: bool,
    is_dentate: bool,
) -> Result<Object, JsValue> {
    let dseg = read_volume(dseg_nii).map_err(err)?;
    let io_coords = read_volume(io_coords_nii).map_err(err)?;
    let res =
        run_native_surfaces_and_unfold(&dseg, &io_coords, is_left, is_dentate).map_err(err)?;

    let write_m = |vals: &[f32]| -> Result<Vec<u8>, JsValue> {
        let g = MetricGifti {
            values: vals.to_vec(),
            metadata: BTreeMap::new(),
        };
        write_metric_gifti(&g).map_err(err)
    };

    let obj = Object::new();
    set_prop(
        &obj,
        "inner",
        u8_arr(&write_surface_gifti(&res.inner).map_err(err)?),
    )?;
    set_prop(
        &obj,
        "midthickness",
        u8_arr(&write_surface_gifti(&res.midthickness).map_err(err)?),
    )?;
    set_prop(
        &obj,
        "outer",
        u8_arr(&write_surface_gifti(&res.outer).map_err(err)?),
    )?;
    set_prop(
        &obj,
        "unfolded_inner",
        u8_arr(&write_surface_gifti(&res.unfolded_inner).map_err(err)?),
    )?;
    set_prop(
        &obj,
        "unfolded_midthickness",
        u8_arr(&write_surface_gifti(&res.unfolded_midthickness).map_err(err)?),
    )?;
    set_prop(
        &obj,
        "unfolded_outer",
        u8_arr(&write_surface_gifti(&res.unfolded_outer).map_err(err)?),
    )?;
    set_prop(&obj, "coords_ap", u8_arr(&write_m(&res.coords_ap)?))?;
    set_prop(&obj, "coords_pd", u8_arr(&write_m(&res.coords_pd)?))?;
    set_prop(&obj, "thickness", u8_arr(&write_m(&res.thickness_norm)?))?;
    set_prop(&obj, "curvature", u8_arr(&write_m(&res.curvature_norm)?))?;
    set_prop(
        &obj,
        "gyrification",
        u8_arr(&write_m(&res.gyrification_norm)?),
    )?;
    set_prop(
        &obj,
        "unfold2d_curvature",
        u8_arr(&res.unfold2d_curvature_nii),
    )?;
    set_prop(
        &obj,
        "unfold2d_thickness",
        u8_arr(&res.unfold2d_thickness_nii),
    )?;
    set_prop(
        &obj,
        "unfold2d_gyrification",
        u8_arr(&res.unfold2d_gyrification_nii),
    )?;
    set_prop(
        &obj,
        "vertex_count",
        JsValue::from_f64(res.midthickness.points.len() as f64),
    )?;
    set_prop(
        &obj,
        "face_count",
        JsValue::from_f64(res.midthickness.faces.len() as f64),
    )?;
    Ok(obj)
}

#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn unfoldreg_resample_and_subfields(
    inner_gii: &[u8],
    mid_gii: &[u8],
    outer_gii: &[u8],
    unfold_mid_gii: &[u8],
    thickness_gii: &[u8],
    curvature_gii: &[u8],
    gyrification_gii: &[u8],
    warp2d_nii: Option<Vec<u8>>,
    atlas_unfold_gii: &[u8],
    atlas_subfields_gii: &[u8],
    hipp_dseg_corobl_nii: &[u8],
    corobl_to_orig_ras_16: &[f64],
    is_left: bool,
) -> Result<Object, JsValue> {
    let inner = read_surface_gifti(inner_gii).map_err(err)?;
    let midthickness = read_surface_gifti(mid_gii).map_err(err)?;
    let outer = read_surface_gifti(outer_gii).map_err(err)?;
    let unfolded_midthickness = read_surface_gifti(unfold_mid_gii).map_err(err)?;
    let thickness = read_metric_gifti(thickness_gii).map_err(err)?.values;
    let curvature = read_metric_gifti(curvature_gii).map_err(err)?.values;
    let gyrification = read_metric_gifti(gyrification_gii).map_err(err)?.values;

    let native = NativeSurfacesOutput {
        inner,
        midthickness,
        outer,
        unfolded_inner: unfolded_midthickness.clone(),
        unfolded_midthickness,
        unfolded_outer: read_surface_gifti(unfold_mid_gii).map_err(err)?,
        coords_ap: Vec::new(),
        coords_pd: Vec::new(),
        thickness: thickness.clone(),
        curvature: curvature.clone(),
        gyrification: gyrification.clone(),
        thickness_norm: thickness,
        curvature_norm: curvature,
        gyrification_norm: gyrification,
        unfold2d_curvature_nii: Vec::new(),
        unfold2d_thickness_nii: Vec::new(),
        unfold2d_gyrification_nii: Vec::new(),
    };

    let warp2d = match warp2d_nii {
        Some(ref b) if !b.is_empty() => Some(read_vector_field_2d(b).map_err(err)?),
        _ => None,
    };
    let atlas_unfold = read_surface_gifti(atlas_unfold_gii).map_err(err)?;
    let atlas_lbl = read_label_gifti(atlas_subfields_gii).map_err(err)?;
    let hipp_dseg = read_volume(hipp_dseg_corobl_nii).map_err(err)?;
    let aff = parse_mat4(corobl_to_orig_ras_16)?;

    let res = run_unfoldreg_resample_and_subfields(
        &native,
        warp2d.as_ref(),
        &atlas_unfold,
        &atlas_lbl,
        &hipp_dseg,
        &aff,
        is_left,
    )
    .map_err(err)?;

    let obj = Object::new();
    set_prop(
        &obj,
        "inner_orig",
        u8_arr(&write_surface_gifti(&res.inner_den_orig).map_err(err)?),
    )?;
    set_prop(
        &obj,
        "midthickness_orig",
        u8_arr(&write_surface_gifti(&res.mid_den_orig).map_err(err)?),
    )?;
    set_prop(
        &obj,
        "outer_orig",
        u8_arr(&write_surface_gifti(&res.outer_den_orig).map_err(err)?),
    )?;
    set_prop(
        &obj,
        "unfold",
        u8_arr(&write_surface_gifti(&res.unfold_den).map_err(err)?),
    )?;
    set_prop(
        &obj,
        "thickness",
        u8_arr(&write_metric_gifti(&res.thickness_den).map_err(err)?),
    )?;
    set_prop(
        &obj,
        "curvature",
        u8_arr(&write_metric_gifti(&res.curvature_den).map_err(err)?),
    )?;
    set_prop(
        &obj,
        "gyrification",
        u8_arr(&write_metric_gifti(&res.gyrification_den).map_err(err)?),
    )?;
    set_prop(
        &obj,
        "subfields_label",
        u8_arr(&write_label_gifti(&res.subfields_den_label).map_err(err)?),
    )?;
    set_prop(
        &obj,
        "subfields_corobl",
        u8_arr(&write_volume(&res.subfields_corobl, NiftiDtype::U8, true).map_err(err)?),
    )?;
    Ok(obj)
}

#[wasm_bindgen]
pub fn build_crop_ref(subfields_orig_nii: &[u8]) -> Result<Vec<u8>, JsValue> {
    let sf = read_volume(subfields_orig_nii).map_err(err)?;
    let crop = core_build_crop_ref(&sf).map_err(err)?;
    write_volume(&crop, NiftiDtype::U8, true).map_err(err)
}

/// Compute subfield volumes (in mm³) directly from a discrete NIfTI segmentation
/// (e.g. `space-crop{T1w|T2w}` matching upstream `qc.smk:compute_subfield_volumes`).
#[wasm_bindgen]
pub fn compute_subfield_volumes_nifti(dseg_nii: &[u8]) -> Result<String, JsValue> {
    let vol = read_volume(dseg_nii).map_err(err)?;
    let rows = compute_subfield_volumes(&vol);
    let vols: Vec<serde_json::Value> = rows
        .iter()
        .map(|r| {
            serde_json::json!({
                "label": r.label,
                "name": r.name,
                "voxels": r.voxels,
                "volume_mm3": r.volume_mm3
            })
        })
        .collect();
    serde_json::to_string(&vols).map_err(|e| err(e.to_string()))
}

/// Transform a GIFTI `.surf.gii` surface mesh by a 4x4 row-major RAS affine matrix.
#[wasm_bindgen]
pub fn transform_surface_affine(surf_gii: &[u8], affine_16: &[f64]) -> Result<Vec<u8>, JsValue> {
    let surf = read_surface_gifti(surf_gii).map_err(err)?;
    let aff = parse_mat4(affine_16)?;
    let out = affine_transform_surface(&surf, &aff);
    write_surface_gifti(&out).map_err(err)
}

#[wasm_bindgen]
pub fn decode_nifti_f32(nii: &[u8]) -> Result<Object, JsValue> {
    let vol = read_volume(nii).map_err(err)?;
    let dims = [vol.dims[0] as u32, vol.dims[1] as u32, vol.dims[2] as u32];
    let mut aff = [0.0f64; 16];
    for r in 0..4 {
        for c in 0..4 {
            aff[r * 4 + c] = vol.affine[r][c];
        }
    }
    let obj = Object::new();
    set_prop(&obj, "dims", Uint32Array::from(&dims[..]).into())?;
    set_prop(&obj, "affine", Float64Array::from(&aff[..]).into())?;
    set_prop(&obj, "data", Float32Array::from(vol.data.as_slice()).into())?;
    Ok(obj)
}

#[wasm_bindgen]
pub fn encode_nifti_u8(
    dims_3: &[u32],
    affine_16: &[f64],
    data: &[u8],
    compress: bool,
) -> Result<Vec<u8>, JsValue> {
    if dims_3.len() != 3 {
        return Err(err("dims_3 must have 3 elements".to_string()));
    }
    let aff = parse_mat4(affine_16)?;
    let vol = Volume {
        dims: [dims_3[0] as usize, dims_3[1] as usize, dims_3[2] as usize],
        affine: aff,
        data: data.iter().map(|&v| v as f32).collect(),
    };
    write_volume(&vol, NiftiDtype::U8, compress).map_err(err)
}
