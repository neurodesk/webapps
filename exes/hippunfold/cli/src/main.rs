use hippunfold_core::gifti::{
    read_label_gifti, read_metric_gifti, read_surface_gifti, write_label_gifti, write_metric_gifti,
    write_surface_gifti, LabelGifti, MetricGifti,
};
use hippunfold_core::nifti::{
    mat4_identity, read_vector_field_2d, read_volume, write_vector_field_3d, write_volume, Mat4,
    NiftiDtype,
};
use hippunfold_core::pipeline::{
    build_crop_ref, prep_laynii_rim, prep_noinject_dseg, run_native_surfaces_and_unfold,
    run_shape_inject, run_unfoldreg_resample_and_subfields, NativeSurfacesOutput,
};
use hippunfold_core::subfields::compute_subfield_volumes;
use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};

fn read_bytes(p: &str) -> Result<Vec<u8>, String> {
    fs::read(p).map_err(|e| format!("read {p}: {e}"))
}

fn publish_batch(outputs: Vec<(PathBuf, Vec<u8>)>) -> Result<(), String> {
    let paths: Vec<PathBuf> = outputs.iter().map(|(p, _)| p.clone()).collect();
    let refs: Vec<(&Path, Vec<u8>)> = paths
        .iter()
        .zip(outputs.into_iter().map(|(_, data)| data))
        .map(|(p, data)| (p.as_path(), data))
        .collect();
    neurodesk_native_publish::publish(&refs, true)
}

fn parse_mat4_file(path: &str) -> Result<Mat4, String> {
    let txt = fs::read_to_string(path).map_err(|e| format!("read {path}: {e}"))?;
    let vals: Vec<f64> = txt
        .split_whitespace()
        .filter_map(|s| s.parse::<f64>().ok())
        .collect();
    if vals.len() < 16 {
        return Err(format!("Expected 16 floats in {path}, got {}", vals.len()));
    }
    Ok([
        [vals[0], vals[1], vals[2], vals[3]],
        [vals[4], vals[5], vals[6], vals[7]],
        [vals[8], vals[9], vals[10], vals[11]],
        [vals[12], vals[13], vals[14], vals[15]],
    ])
}

fn format_mat4(m: &Mat4) -> String {
    let mut s = String::new();
    for row in m {
        s.push_str(&format!(
            "{:.10} {:.10} {:.10} {:.10}\n",
            row[0], row[1], row[2], row[3]
        ));
    }
    s
}

fn run(args: &[String]) -> Result<(), String> {
    if args.is_empty() {
        return Err("Usage: hippunfold-cli <shape-inject|prep-laynii|native-surfaces|resample-subfields|crop-ref> ...".to_string());
    }
    match args[0].as_str() {
        "shape-inject" => {
            if args.len() < 7 {
                return Err("Usage: shape-inject <pred_dseg> <tpl_hipp> <tpl_dentate> <out_hipp> <out_dentate> <out_json> [smooth_factor] [out_warp] [out_aff]".to_string());
            }
            let pred = read_volume(&read_bytes(&args[1])?)?;
            let tpl_h = read_volume(&read_bytes(&args[2])?)?;
            let include_dentate = args[3] != "none" && args[5] != "none";
            let tpl_d = if include_dentate {
                Some(read_volume(&read_bytes(&args[3])?)?)
            } else {
                None
            };
            let smooth = args
                .get(7)
                .and_then(|s| s.parse::<f64>().ok())
                .unwrap_or(1.0);
            let out = run_shape_inject(&pred, &tpl_h, tpl_d.as_ref(), smooth, include_dentate)?;
            let summary = serde_json::json!({
                "qc_dice": out.qc_dice,
                "hipp_dims": out.hipp_dseg.dims,
                "dentate_dims": out.dentate_dseg.as_ref().map(|d| d.dims),
                "dentate_warning": out.dentate_warning,
            });
            let mut outputs = vec![(
                PathBuf::from(&args[4]),
                write_volume(&out.hipp_dseg, NiftiDtype::U8, true)?,
            )];
            if let Some(ref dg) = out.dentate_dseg {
                outputs.push((
                    PathBuf::from(&args[5]),
                    write_volume(dg, NiftiDtype::U8, true)?,
                ));
            }
            if let Some(warp_path) = args.get(8) {
                outputs.push((
                    PathBuf::from(warp_path),
                    write_vector_field_3d(&out.warp_ras, true)?,
                ));
            }
            if let Some(aff_path) = args.get(9) {
                outputs.push((
                    PathBuf::from(aff_path),
                    format_mat4(&out.affine_ras).into_bytes(),
                ));
            }
            outputs.push((
                PathBuf::from(&args[6]),
                serde_json::to_string_pretty(&summary).unwrap().into_bytes(),
            ));
            publish_batch(outputs)?;
            println!("{}", serde_json::to_string(&summary).unwrap());
            Ok(())
        }
        "prep-noinject" => {
            if args.len() < 4 {
                return Err(
                    "Usage: prep-noinject <pred_dseg> <hipp|dentate> <out_dseg>".to_string()
                );
            }
            let pred = read_volume(&read_bytes(&args[1])?)?;
            let is_dentate = args[2] == "dentate";
            let out = prep_noinject_dseg(&pred, is_dentate)?;
            publish_batch(vec![(
                PathBuf::from(&args[3]),
                write_volume(&out, NiftiDtype::U8, true)?,
            )])
        }
        "prep-laynii" => {
            if args.len() < 4 {
                return Err("Usage: prep-laynii <dseg> <hipp|dentate> <out_rim>".to_string());
            }
            let dseg = read_volume(&read_bytes(&args[1])?)?;
            let is_dentate = args[2] == "dentate";
            let rim = prep_laynii_rim(&dseg, is_dentate);
            publish_batch(vec![(
                PathBuf::from(&args[3]),
                write_volume(&rim, NiftiDtype::U8, true)?,
            )])
        }
        "native-surfaces" => {
            if args.len() < 6 {
                return Err(
                    "Usage: native-surfaces <dseg> <io_coords> <L|R> <hipp|dentate> <out_dir>"
                        .to_string(),
                );
            }
            let dseg = read_volume(&read_bytes(&args[1])?)?;
            let io_coords = read_volume(&read_bytes(&args[2])?)?;
            let is_left = args[3] == "L";
            let is_dentate = args[4] == "dentate";
            let out_dir = Path::new(&args[5]);

            let res = run_native_surfaces_and_unfold(&dseg, &io_coords, is_left, is_dentate)?;
            let metric_bytes = |vals: &[f32]| -> Result<Vec<u8>, String> {
                write_metric_gifti(&MetricGifti {
                    values: vals.to_vec(),
                    metadata: BTreeMap::new(),
                })
            };
            let outputs = vec![
                (
                    out_dir.join("inner.surf.gii"),
                    write_surface_gifti(&res.inner)?,
                ),
                (
                    out_dir.join("midthickness.surf.gii"),
                    write_surface_gifti(&res.midthickness)?,
                ),
                (
                    out_dir.join("outer.surf.gii"),
                    write_surface_gifti(&res.outer)?,
                ),
                (
                    out_dir.join("unfold_inner.surf.gii"),
                    write_surface_gifti(&res.unfolded_inner)?,
                ),
                (
                    out_dir.join("unfold_midthickness.surf.gii"),
                    write_surface_gifti(&res.unfolded_midthickness)?,
                ),
                (
                    out_dir.join("unfold_outer.surf.gii"),
                    write_surface_gifti(&res.unfolded_outer)?,
                ),
                (
                    out_dir.join("coords_AP.shape.gii"),
                    metric_bytes(&res.coords_ap)?,
                ),
                (
                    out_dir.join("coords_PD.shape.gii"),
                    metric_bytes(&res.coords_pd)?,
                ),
                (
                    out_dir.join("thickness.shape.gii"),
                    metric_bytes(&res.thickness)?,
                ),
                (
                    out_dir.join("curvature.shape.gii"),
                    metric_bytes(&res.curvature)?,
                ),
                (
                    out_dir.join("gyrification.shape.gii"),
                    metric_bytes(&res.gyrification)?,
                ),
                (
                    out_dir.join("thickness_norm.shape.gii"),
                    metric_bytes(&res.thickness_norm)?,
                ),
                (
                    out_dir.join("curvature_norm.shape.gii"),
                    metric_bytes(&res.curvature_norm)?,
                ),
                (
                    out_dir.join("gyrification_norm.shape.gii"),
                    metric_bytes(&res.gyrification_norm)?,
                ),
                (
                    out_dir.join("unfold2d_curvature.nii.gz"),
                    res.unfold2d_curvature_nii,
                ),
                (
                    out_dir.join("unfold2d_thickness.nii.gz"),
                    res.unfold2d_thickness_nii,
                ),
                (
                    out_dir.join("unfold2d_gyrification.nii.gz"),
                    res.unfold2d_gyrification_nii,
                ),
            ];
            publish_batch(outputs)?;

            let summary = serde_json::json!({
                "vertices": res.midthickness.points.len(),
                "faces": res.midthickness.faces.len(),
            });
            println!("{}", serde_json::to_string(&summary).unwrap());
            Ok(())
        }
        "resample-subfields" => {
            if args.len() < 8 {
                return Err("Usage: resample-subfields <native_dir> <atlas_unfold_gii> <atlas_subfields_label_gii> <hipp_dseg_corobl> <L|R> <out_dir> <warp2d_or_none> [corobl_to_orig_ras_txt]".to_string());
            }
            let ndir = Path::new(&args[1]);
            let inner =
                read_surface_gifti(&read_bytes(&ndir.join("inner.surf.gii").to_string_lossy())?)?;
            let midthickness = read_surface_gifti(&read_bytes(
                &ndir.join("midthickness.surf.gii").to_string_lossy(),
            )?)?;
            let outer =
                read_surface_gifti(&read_bytes(&ndir.join("outer.surf.gii").to_string_lossy())?)?;
            let unfolded_inner = read_surface_gifti(&read_bytes(
                &ndir.join("unfold_inner.surf.gii").to_string_lossy(),
            )?)?;
            let unfolded_midthickness = read_surface_gifti(&read_bytes(
                &ndir.join("unfold_midthickness.surf.gii").to_string_lossy(),
            )?)?;
            let unfolded_outer = read_surface_gifti(&read_bytes(
                &ndir.join("unfold_outer.surf.gii").to_string_lossy(),
            )?)?;
            let thickness = read_metric_gifti(&read_bytes(
                &ndir.join("thickness.shape.gii").to_string_lossy(),
            )?)?
            .values;
            let curvature = read_metric_gifti(&read_bytes(
                &ndir.join("curvature.shape.gii").to_string_lossy(),
            )?)?
            .values;
            let gyrification = read_metric_gifti(&read_bytes(
                &ndir.join("gyrification.shape.gii").to_string_lossy(),
            )?)?
            .values;
            let thickness_norm = read_metric_gifti(&read_bytes(
                &ndir.join("thickness_norm.shape.gii").to_string_lossy(),
            )?)?
            .values;
            let curvature_norm = read_metric_gifti(&read_bytes(
                &ndir.join("curvature_norm.shape.gii").to_string_lossy(),
            )?)?
            .values;
            let gyrification_norm = read_metric_gifti(&read_bytes(
                &ndir.join("gyrification_norm.shape.gii").to_string_lossy(),
            )?)?
            .values;

            let native = NativeSurfacesOutput {
                inner,
                midthickness,
                outer,
                unfolded_inner,
                unfolded_midthickness,
                unfolded_outer,
                coords_ap: Vec::new(),
                coords_pd: Vec::new(),
                thickness,
                curvature,
                gyrification,
                thickness_norm,
                curvature_norm,
                gyrification_norm,
                unfold2d_curvature_nii: Vec::new(),
                unfold2d_thickness_nii: Vec::new(),
                unfold2d_gyrification_nii: Vec::new(),
            };
            let atlas_unfold = read_surface_gifti(&read_bytes(&args[2])?)?;
            let atlas_lbl: LabelGifti = read_label_gifti(&read_bytes(&args[3])?)?;
            let hipp_dseg = read_volume(&read_bytes(&args[4])?)?;
            let is_left = args[5] == "L";
            let out_dir = Path::new(&args[6]);
            let warp_2d = if args[7] == "none" {
                None
            } else {
                Some(read_vector_field_2d(&read_bytes(&args[7])?)?)
            };
            let aff = match args.get(8) {
                Some(p) if p != "none" => parse_mat4_file(p)?,
                _ => mat4_identity(),
            };

            let res = run_unfoldreg_resample_and_subfields(
                &native,
                warp_2d.as_ref(),
                &atlas_unfold,
                &atlas_lbl,
                &hipp_dseg,
                &aff,
                is_left,
            )?;
            let vols: Vec<serde_json::Value> = res
                .subfield_volumes
                .iter()
                .map(|r| serde_json::json!({ "label": r.label, "name": r.name, "voxels": r.voxels, "volume_mm3": r.volume_mm3 }))
                .collect();
            let json = serde_json::to_string_pretty(&vols).unwrap();
            let outputs = vec![
                (
                    out_dir.join("inner.surf.gii"),
                    write_surface_gifti(&res.inner_den_orig)?,
                ),
                (
                    out_dir.join("midthickness.surf.gii"),
                    write_surface_gifti(&res.mid_den_orig)?,
                ),
                (
                    out_dir.join("outer.surf.gii"),
                    write_surface_gifti(&res.outer_den_orig)?,
                ),
                (
                    out_dir.join("unfold.surf.gii"),
                    write_surface_gifti(&res.unfold_den)?,
                ),
                (
                    out_dir.join("thickness.shape.gii"),
                    write_metric_gifti(&res.thickness_den)?,
                ),
                (
                    out_dir.join("curvature.shape.gii"),
                    write_metric_gifti(&res.curvature_den)?,
                ),
                (
                    out_dir.join("gyrification.shape.gii"),
                    write_metric_gifti(&res.gyrification_den)?,
                ),
                (
                    out_dir.join("subfields.label.gii"),
                    write_label_gifti(&res.subfields_den_label)?,
                ),
                (
                    out_dir.join("subfields_corobl.nii.gz"),
                    write_volume(&res.subfields_corobl, NiftiDtype::U8, true)?,
                ),
                (
                    out_dir.join("subfield_volumes.json"),
                    json.clone().into_bytes(),
                ),
            ];
            publish_batch(outputs)?;
            println!("{json}");
            Ok(())
        }
        "crop-ref" => {
            if args.len() < 3 {
                return Err("Usage: crop-ref <subfields_orig> <out_crop_ref>".to_string());
            }
            let sf = read_volume(&read_bytes(&args[1])?)?;
            let crop = build_crop_ref(&sf)?;
            publish_batch(vec![(
                PathBuf::from(&args[2]),
                write_volume(&crop, NiftiDtype::U8, true)?,
            )])
        }
        "volumes" => {
            if args.len() < 2 {
                return Err("Usage: volumes <subfields_dseg> [out_json]".to_string());
            }
            let vol = read_volume(&read_bytes(&args[1])?)?;
            let rows = compute_subfield_volumes(&vol);
            let vols: Vec<serde_json::Value> = rows
                .iter()
                .map(|r| serde_json::json!({ "label": r.label, "name": r.name, "voxels": r.voxels, "volume_mm3": r.volume_mm3 }))
                .collect();
            let json = serde_json::to_string_pretty(&vols).unwrap();
            if let Some(out_path) = args.get(2) {
                publish_batch(vec![(PathBuf::from(out_path), json.clone().into_bytes())])?;
            }
            println!("{json}");
            Ok(())
        }
        other => Err(format!("Unknown subcommand: {other}")),
    }
}

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    if let Err(e) = run(&args) {
        eprintln!("hippunfold-cli error: {e}");
        std::process::exit(1);
    }
}
