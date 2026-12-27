use fida::io::lcm;
use fida::io::{niimrs as svs_niimrs, rda as svs_rda};
use fida::mrsi::mask::{compute_mask, MaskOptions, MaskReason};
use fida::mrsi::niimrs::{is_mrsi as is_nii_mrsi, load_mrsi as load_nii_mrsi};
use fida::mrsi::rda::{is_mrsi as is_rda_mrsi, load_mrsi as load_rda_mrsi};
use fida::mrsi::spatial::apply_hamming_filter;
use num_complex::Complex64;
use std::f64::consts::PI;

fn synthetic_fid(n: usize, dt: f64, freq_hz: f64, amp: f64, damp_hz: f64) -> Vec<Complex64> {
    (0..n)
        .map(|k| {
            let t = k as f64 * dt;
            let env = amp * (-PI * damp_hz * t).exp();
            let ph = 2.0 * PI * freq_hz * t;
            Complex64::new(env * ph.cos(), env * ph.sin())
        })
        .collect()
}

/// Build a synthetic NIfTI-1 or NIfTI-2 MRSI file (complex128) with Fortran ordering:
/// x fastest, then y, z, t.
fn build_nifti_mrsi(
    v2: bool,
    dims: [usize; 3],
    nt: usize,
    dt: f64,
    fids_voxel_major: &[Complex64],
    extra_json: &str,
) -> Vec<u8> {
    let [nx, ny, nz] = dims;
    let json_str = format!(
        "{{\"SpectrometerFrequency\":123.25,\"ResonantNucleus\":\"1H\",\"EchoTime\":0.04,\"RepetitionTime\":2.0,\"SequenceName\":\"csi_slaser\"{extra_json}}}"
    );
    let mut ext = json_str.into_bytes();
    let pad = (ext.len() + 8).div_ceil(16) * 16 - 8;
    ext.resize(pad, 0);
    let hdr_len = if v2 { 540usize } else { 348usize };
    let vox_offset = hdr_len + 4 + 8 + ext.len();

    let mut b = vec![0u8; hdr_len];
    if v2 {
        b[0..4].copy_from_slice(&540i32.to_le_bytes());
        b[4..12].copy_from_slice(b"n+2\0\r\n\x1a\n");
        b[12..14].copy_from_slice(&1792i16.to_le_bytes()); // complex128
        let dim_arr: [i64; 8] = [4, nx as i64, ny as i64, nz as i64, nt as i64, 1, 1, 1];
        for (k, d) in dim_arr.iter().enumerate() {
            b[16 + 8 * k..24 + 8 * k].copy_from_slice(&d.to_le_bytes());
        }
        let pix: [f64; 8] = [1.0, 10.0, 10.0, 15.0, dt, 0.0, 0.0, 0.0];
        for (k, p) in pix.iter().enumerate() {
            b[104 + 8 * k..112 + 8 * k].copy_from_slice(&p.to_le_bytes());
        }
        b[168..176].copy_from_slice(&(vox_offset as i64).to_le_bytes());
        b[348..352].copy_from_slice(&1i32.to_le_bytes()); // sform_code = 1
        let srows: [[f64; 4]; 3] = [
            [10.0, 0.0, 0.0, -50.0],
            [0.0, 10.0, 0.0, -40.0],
            [0.0, 0.0, 15.0, 12.0],
        ];
        for (r, row) in srows.iter().enumerate() {
            for (c, v) in row.iter().enumerate() {
                let off = 400 + 8 * (4 * r + c);
                b[off..off + 8].copy_from_slice(&v.to_le_bytes());
            }
        }
        b[508..516].copy_from_slice(b"mrs_v0_2");
    } else {
        b[0..4].copy_from_slice(&348i32.to_le_bytes());
        let dim_arr: [i16; 8] = [4, nx as i16, ny as i16, nz as i16, nt as i16, 1, 1, 1];
        for (k, d) in dim_arr.iter().enumerate() {
            b[40 + 2 * k..42 + 2 * k].copy_from_slice(&d.to_le_bytes());
        }
        b[70..72].copy_from_slice(&1792i16.to_le_bytes());
        let pix: [f32; 8] = [1.0, 10.0, 10.0, 15.0, dt as f32, 0.0, 0.0, 0.0];
        for (k, p) in pix.iter().enumerate() {
            b[76 + 4 * k..80 + 4 * k].copy_from_slice(&p.to_le_bytes());
        }
        b[108..112].copy_from_slice(&(vox_offset as f32).to_le_bytes());
        b[254..256].copy_from_slice(&1i16.to_le_bytes()); // sform_code = 1
        let srows: [[f32; 4]; 3] = [
            [10.0, 0.0, 0.0, -50.0],
            [0.0, 10.0, 0.0, -40.0],
            [0.0, 0.0, 15.0, 12.0],
        ];
        for (r, row) in srows.iter().enumerate() {
            for (c, v) in row.iter().enumerate() {
                let off = 280 + 4 * (4 * r + c);
                b[off..off + 4].copy_from_slice(&v.to_le_bytes());
            }
        }
        b[328..336].copy_from_slice(b"mrs_v0_2");
        b[344..348].copy_from_slice(b"n+1\0");
    }
    // Extension header
    b.extend_from_slice(&[1, 0, 0, 0]);
    b.extend_from_slice(&((ext.len() + 8) as i32).to_le_bytes());
    b.extend_from_slice(&44i32.to_le_bytes());
    b.extend_from_slice(&ext);

    let n_vox = nx * ny * nz;
    for t in 0..nt {
        for v in 0..n_vox {
            let z = fids_voxel_major[v * nt + t];
            b.extend_from_slice(&z.re.to_le_bytes());
            b.extend_from_slice(&z.im.to_le_bytes());
        }
    }
    b
}

#[test]
fn nifti1_and_nifti2_asymmetric_mrsi_preserve_voxel_indexing_and_match_svs() {
    let dims = [3, 2, 2];
    let [nx, ny, nz] = dims;
    let nt = 256;
    let dt = 0.0005;
    let n_vox = nx * ny * nz;
    let mut fids = vec![Complex64::new(0.0, 0.0); n_vox * nt];
    for z in 0..nz {
        for y in 0..ny {
            for x in 0..nx {
                let v = x + nx * (y + ny * z);
                // Give each voxel a unique frequency & amplitude to catch any transpose bug.
                let freq = -300.0 + 25.0 * (v as f64);
                let amp = 1.0 + 0.5 * (v as f64);
                let fid = synthetic_fid(nt, dt, freq, amp, 4.0);
                fids[v * nt..(v + 1) * nt].copy_from_slice(&fid);
            }
        }
    }

    for v2 in [false, true] {
        let bytes = build_nifti_mrsi(v2, dims, nt, dt, &fids, "");
        assert!(is_nii_mrsi(&bytes));
        let grid = load_nii_mrsi(&bytes).unwrap();
        assert_eq!(grid.dims, dims);
        assert_eq!(grid.n_pts, nt);
        assert_eq!(grid.geometry.source_nifti_version, Some(if v2 { 2 } else { 1 }));
        assert!((grid.te - 40.0).abs() < 1e-9);
        assert!((grid.tr - 2000.0).abs() < 1e-9);

        // Verify exact voxel (2, 1, 1) matches a 1x1x1 SVS NIfTI-MRS of the same FID!
        let v_idx = 2 + nx * (1 + ny * 1);
        let svs_bytes = build_nifti_mrsi(v2, [1, 1, 1], nt, dt, &fids[v_idx * nt..(v_idx + 1) * nt], "");
        assert!(!is_nii_mrsi(&svs_bytes));
        let svs_spec = svs_niimrs::load(&svs_bytes).unwrap();
        let mrsi_spec = grid.extract_voxel(2, 1, 1).unwrap();
        for k in 0..nt {
            assert!((svs_spec.fids[k] - mrsi_spec.fids[k]).norm() < 1e-12);
        }
        // Exported LCModel .RAW text must be byte-identical!
        let (raw_svs, _) = lcm::lcm_text_with_seq(&svs_spec, svs_spec.te * 1000.0, "sLASER").unwrap();
        let (raw_mrsi, _) = lcm::lcm_text_with_seq(&mrsi_spec, mrsi_spec.te, "sLASER").unwrap();
        assert_eq!(raw_svs, raw_mrsi);
    }
}

#[test]
fn rejects_kspace_nifti_mrsi() {
    let fids = vec![Complex64::new(1.0, 0.0); 2 * 2 * 1 * 64];
    let bytes = build_nifti_mrsi(false, [2, 2, 1], 64, 0.0005, &fids, ",\"kSpace\":true");
    let err = load_nii_mrsi(&bytes).unwrap_err();
    assert!(err.contains("kSpace=true"), "unexpected err: {err}");
}

#[test]
fn rda_csi_loads_asymmetric_grid_and_matches_svs() {
    let dims = [3, 2, 1];
    let nt = 64;
    let dt = 0.0005;
    let mut hdr = format!(
        ">>> Begin of header <<<\r\n\
         StudyDate: 20250101\r\n\
         SequenceDescription: csi_slaser\r\n\
         TE: 40.0\r\n\
         TR: 2000.0\r\n\
         DwellTime: 500.0\r\n\
         NumberOfAverages: 4\r\n\
         MRFrequency: 123.25\r\n\
         MagneticFieldStrength: 3.0\r\n\
         VectorSize: {nt}\r\n\
         CSIMatrixSize[0]: {}\r\n\
         CSIMatrixSize[1]: {}\r\n\
         CSIMatrixSize[2]: {}\r\n\
         PositionVector[0]: -15.0\r\n\
         PositionVector[1]: -10.0\r\n\
         PositionVector[2]: 5.0\r\n\
         RowVector[0]: 1.0\r\n\
         RowVector[1]: 0.0\r\n\
         RowVector[2]: 0.0\r\n\
         ColumnVector[0]: 0.0\r\n\
         ColumnVector[1]: 1.0\r\n\
         ColumnVector[2]: 0.0\r\n\
         PixelSpacingRow: 10.0\r\n\
         PixelSpacingCol: 10.0\r\n\
         PixelSpacing3D: 15.0\r\n\
         >>> End of header <<<\r\n",
        dims[0], dims[1], dims[2]
    )
    .into_bytes();
    let mut fids = Vec::new();
    for v in 0..6 {
        let f = synthetic_fid(nt, dt, -100.0 + 30.0 * v as f64, 1.0 + v as f64, 5.0);
        for z in &f {
            hdr.extend_from_slice(&z.re.to_le_bytes());
            hdr.extend_from_slice(&z.im.to_le_bytes());
        }
        fids.push(f);
    }
    assert!(is_rda_mrsi(&hdr));
    let grid = load_rda_mrsi(&hdr).unwrap();
    assert_eq!(grid.dims, dims);
    let vox = grid.extract_voxel(2, 1, 0).unwrap();
    // Voxel index = 2 + 3*1 = 5; RDA conjugates samples.
    for k in 0..nt {
        assert!((vox.fids[k] - fids[5][k].conj()).norm() < 1e-12);
    }
    // Verify single-voxel RDA is not misclassified as MRSI.
    let svs_rda_hdr = String::from_utf8_lossy(&hdr[..hdr.len() - 6 * nt * 16])
        .replace("CSIMatrixSize[0]: 3", "CSIMatrixSize[0]: 1")
        .replace("CSIMatrixSize[1]: 2", "CSIMatrixSize[1]: 1");
    let mut svs_bytes = svs_rda_hdr.into_bytes();
    for z in &fids[5] {
        svs_bytes.extend_from_slice(&z.re.to_le_bytes());
        svs_bytes.extend_from_slice(&z.im.to_le_bytes());
    }
    assert!(!is_rda_mrsi(&svs_bytes));
    let svs_spec = svs_rda::load(&svs_bytes).unwrap();
    for k in 0..nt {
        assert!((svs_spec.fids[k] - vox.fids[k]).norm() < 1e-12);
    }
}

#[test]
fn spatial_hamming_preserves_dc_and_reduces_checkerboard_energy() {
    let dims = [8, 8, 1];
    let nt = 32;
    let dt = 0.0005;
    let n_vox = 64;
    let mut fids = vec![Complex64::new(0.0, 0.0); n_vox * nt];
    // Constant DC = 5.0 plus Nyquist checkerboard (-1)^(x+y) * 2.0
    for y in 0..8 {
        for x in 0..8 {
            let v = x + 8 * y;
            let alt = if (x + y) % 2 == 0 { 2.0 } else { -2.0 };
            for t in 0..nt {
                fids[v * nt + t] = Complex64::new(5.0 + alt, 0.0);
            }
        }
    }
    let bytes = build_nifti_mrsi(false, dims, nt, dt, &fids, "");
    let mut grid = load_nii_mrsi(&bytes).unwrap();
    apply_hamming_filter(&mut grid);
    assert!(grid.hamming_applied);
    // Spatial mean at t=0 must remain exactly 5.0 (DC preservation: w(0) = 1.0).
    let mean: f64 = (0..n_vox).map(|v| grid.fids[v * nt].re).sum::<f64>() / n_vox as f64;
    assert!((mean - 5.0).abs() < 1e-12, "DC mean={mean}");
    // High-frequency checkerboard amplitude must drop sharply (Hamming edge weight = 0.08 -> 0.08^2 = 0.0064).
    let max_dev = (0..n_vox).map(|v| (grid.fids[v * nt].re - 5.0).abs()).fold(0.0_f64, f64::max);
    assert!(max_dev < 0.02, "checkerboard residual={max_dev}");
}

#[test]
fn auto_mask_separates_zero_low_snr_lipid_and_clean_voxels() {
    let dims = [4, 1, 1];
    let nt = 512;
    let dt = 0.0005;
    let hzpppm = 123.25;
    // NIfTI-MRS conjugates, and spec_of = fftshift(ifft(fid)) maps exp(-i*2*pi*f*t)
    // to bin +f, where ppm = 4.65 - f / hzpppm => pre-conj FID has +f = +(4.65 - ppm) * hzpppm.
    let f_naa = (4.65 - 2.01) * hzpppm;
    let f_lip = (4.65 - 1.30) * hzpppm;

    let mut fids = vec![Complex64::new(0.0, 0.0); 4 * nt];
    // Voxel 0: zero-filled
    // Voxel 1: clean high-SNR NAA + tiny deterministic noise
    let naa = synthetic_fid(nt, dt, f_naa, 100.0, 5.0);
    for k in 0..nt {
        let noise = 0.05 * ((k as f64 * 1.7).sin());
        fids[nt + k] = naa[k] + Complex64::new(noise, -noise);
    }
    // Voxel 2: low-SNR noise-only voxel
    for k in 0..nt {
        let noise = 0.5 * ((k as f64 * 1.3).sin());
        fids[2 * nt + k] = Complex64::new(noise, 0.5 * (k as f64 * 2.1).cos());
    }
    // Voxel 3: heavy lipid contamination (lipid 10x larger than NAA)
    let lip = synthetic_fid(nt, dt, f_lip, 1000.0, 8.0);
    for k in 0..nt {
        let noise = 0.05 * ((k as f64 * 1.7).sin());
        fids[3 * nt + k] = naa[k] + lip[k] + Complex64::new(noise, -noise);
    }

    let bytes = build_nifti_mrsi(false, dims, nt, dt, &fids, "");
    let grid = load_nii_mrsi(&bytes).unwrap();
    let mask = compute_mask(
        &grid,
        &MaskOptions {
            use_voi: false,
            snr_threshold: Some(10.0),
            exclude_lipids: true,
            max_lipid_ratio: 5.0,
        },
    );
    assert_eq!(mask.reasons[0], MaskReason::ZeroFilled);
    assert_eq!(mask.reasons[1], MaskReason::Selected);
    assert_eq!(mask.reasons[2], MaskReason::LowSnr);
    assert_eq!(mask.reasons[3], MaskReason::LipidContaminated);
    assert_eq!(mask.selected_count, 1);
}

#[test]
fn rda_csi_oblique_unequal_spacing_matches_spec2nii() {
    // Oblique 30-deg in-plane rotation, unequal PixelSpacingRow=12 / PixelSpacingCol=8,
    // SliceThickness=15, nz=2 (verifies in-plane spacing swap, SliceThickness,
    // verify_slice_dir, LPS->RAS, and x/y-only half_shift).
    let nt = 32;
    let dims = [3, 2, 2];
    let c30 = 30.0_f64.to_radians().cos();
    let s30 = 30.0_f64.to_radians().sin();
    let mut hdr = format!(
        ">>> Begin of header <<<\r\n\
         StudyDate: 20250101\r\n\
         SequenceDescription: csi_slaser\r\n\
         TE: 40.0\r\n\
         TR: 2000.0\r\n\
         DwellTime: 500.0\r\n\
         NumberOfAverages: 1\r\n\
         MRFrequency: 123.25\r\n\
         MagneticFieldStrength: 3.0\r\n\
         VectorSize: {nt}\r\n\
         CSIMatrixSize[0]: {}\r\n\
         CSIMatrixSize[1]: {}\r\n\
         CSIMatrixSize[2]: {}\r\n\
         PositionVector[0]: -20.0\r\n\
         PositionVector[1]: -10.0\r\n\
         PositionVector[2]: 5.0\r\n\
         RowVector[0]: {c30:.12}\r\n\
         RowVector[1]: {s30:.12}\r\n\
         RowVector[2]: 0.0\r\n\
         ColumnVector[0]: {:.12}\r\n\
         ColumnVector[1]: {c30:.12}\r\n\
         ColumnVector[2]: 0.0\r\n\
         PixelSpacingRow: 12.0\r\n\
         PixelSpacingCol: 8.0\r\n\
         PixelSpacing3D: 99.0\r\n\
         SliceThickness: 15.0\r\n\
         >>> End of header <<<\r\n",
        dims[0], dims[1], dims[2], -s30
    )
    .into_bytes();
    for _ in 0..(dims[0] * dims[1] * dims[2] * nt) {
        hdr.extend_from_slice(&1.0_f64.to_le_bytes());
        hdr.extend_from_slice(&0.0_f64.to_le_bytes());
    }
    let grid = load_rda_mrsi(&hdr).unwrap();
    let a = grid.geometry.affine;
    // Expected from spec2nii dcm_to_nifti_orientation(half_shift=True):
    // col0 = [-c30*8, -s30*8, 0], col1 = [s30*12, -c30*12, 0], col2 = [0, 0, 15]
    // origin_ras = [20, 10, 5] + 0.5*(col0 + col1)  (NO z half-shift!)
    let exp = [
        [-c30 * 8.0, s30 * 12.0, 0.0, 20.0 + 0.5 * (-c30 * 8.0 + s30 * 12.0)],
        [-s30 * 8.0, -c30 * 12.0, 0.0, 10.0 + 0.5 * (-s30 * 8.0 - c30 * 12.0)],
        [0.0, 0.0, 15.0, 5.0],
        [0.0, 0.0, 0.0, 1.0],
    ];
    for r in 0..4 {
        for c in 0..4 {
            assert!((a[r][c] - exp[r][c]).abs() < 1e-6, "a[{r}][{c}]={} exp={}", a[r][c], exp[r][c]);
        }
    }
}

#[test]
fn nifti_mrsi_decodes_xyzt_units_and_rejects_bad_offsets_and_untagged_dims() {
    let nt = 32;
    let fids = vec![Complex64::new(1.0, 0.0); 2 * 2 * 1 * nt];
    // 1. Millisecond dwell (0.5 ms -> 0.0005 s) and metre spatial units (0.01 m -> 10 mm):
    // xyzt_units = 1 (m) | 16 (ms) = 17.
    let mut bytes = build_nifti_mrsi(false, [2, 2, 1], nt, 0.5, &fids, "");
    bytes[123] = 1 | 16;
    // Scale sform in header by 1e-3 (metres)
    for off in [280usize, 300, 320] {
        let v = f32::from_le_bytes(bytes[off..off + 4].try_into().unwrap()) * 1e-3;
        bytes[off..off + 4].copy_from_slice(&v.to_le_bytes());
    }
    let g = load_nii_mrsi(&bytes).unwrap();
    assert!((g.dwelltime - 0.0005).abs() < 1e-9, "dt={}", g.dwelltime);
    assert!((g.geometry.affine[0][0] - 10.0).abs() < 1e-3, "dx={}", g.geometry.affine[0][0]);

    // 2. Reject vox_offset overlapping header (< 348)
    let mut bad_vox = build_nifti_mrsi(false, [2, 2, 1], nt, 0.0005, &fids, "");
    bad_vox[108..112].copy_from_slice(&100.0_f32.to_le_bytes());
    assert!(load_nii_mrsi(&bad_vox).is_err());

    // 3. Reject untagged non-singleton dim_5
    let mut untagged = build_nifti_mrsi(false, [2, 2, 1], nt, 0.0005, &[Complex64::new(1.0, 0.0); 2 * 2 * 1 * 32 * 2][..2 * 2 * 1 * 32], "");
    untagged[40..42].copy_from_slice(&5i16.to_le_bytes());
    untagged[50..52].copy_from_slice(&2i16.to_le_bytes());
    let err = load_nii_mrsi(&untagged).unwrap_err();
    assert!(err.contains("dim_5"), "unexpected err: {err}");
}

#[test]
fn ppm_axis_places_dc_at_fftshift_center_for_even_and_odd_lengths() {
    for &nt in &[32usize, 33, 1024] {
        let fids = vec![Complex64::new(1.0, 0.0); 2 * nt];
        let bytes = build_nifti_mrsi(false, [2, 1, 1], nt, 0.0005, &fids, "");
        let grid = load_nii_mrsi(&bytes).unwrap();
        let ppm = grid.ppm_axis();
        assert_eq!(ppm.len(), nt);
        let center_idx = nt / 2;
        assert!(
            (ppm[center_idx] - grid.center_ppm).abs() < 1e-12,
            "nt={nt}: ppm[{center_idx}]={} expected {}",
            ppm[center_idx],
            grid.center_ppm
        );
        // Step between adjacent bins must equal -(1/dt)/(nt * hzpppm)
        let step = (1.0 / grid.dwelltime) / (nt as f64 * (grid.txfrq / 1e6));
        assert!(((ppm[0] - ppm[1]) - step).abs() < 1e-12);
    }
}

#[test]
fn dim_dyn_phase_alignment_recovers_full_amplitude_across_phase_offsets_and_axis_orders() {
    let dims = [2usize, 1, 1];
    let nt = 64usize;
    let dt = 0.0005_f64;
    let base_fid = synthetic_fid(nt, dt, 120.0, 10.0, 6.0);

    let build_nd = |dim5: usize, dim6: usize, extra_json: &str, data: &[Complex64]| -> Vec<u8> {
        let json = format!(
            "{{\"SpectrometerFrequency\":[123.25],\"ResonantNucleus\":[\"1H\"],\"EchoTime\":0.04,\"RepetitionTime\":2.0{extra_json}}}"
        );
        let mut ext = json.into_bytes();
        let esize = (8 + ext.len()).div_ceil(16) * 16;
        ext.resize(esize - 8, 0);
        let vox_offset = 352 + esize;
        let mut buf = vec![0u8; vox_offset + data.len() * 8];
        buf[0..4].copy_from_slice(&348i32.to_le_bytes());
        let ndim: i16 = if dim6 > 1 { 6 } else { 5 };
        buf[40..42].copy_from_slice(&ndim.to_le_bytes());
        buf[42..44].copy_from_slice(&(dims[0] as i16).to_le_bytes());
        buf[44..46].copy_from_slice(&(dims[1] as i16).to_le_bytes());
        buf[46..48].copy_from_slice(&(dims[2] as i16).to_le_bytes());
        buf[48..50].copy_from_slice(&(nt as i16).to_le_bytes());
        buf[50..52].copy_from_slice(&(dim5 as i16).to_le_bytes());
        buf[52..54].copy_from_slice(&(dim6 as i16).to_le_bytes());
        buf[70..72].copy_from_slice(&32i16.to_le_bytes()); // COMPLEX64
        buf[72..74].copy_from_slice(&64i16.to_le_bytes());
        buf[76..80].copy_from_slice(&1.0f32.to_le_bytes());
        buf[80..84].copy_from_slice(&10.0f32.to_le_bytes());
        buf[84..88].copy_from_slice(&10.0f32.to_le_bytes());
        buf[88..92].copy_from_slice(&10.0f32.to_le_bytes());
        buf[92..96].copy_from_slice(&(dt as f32).to_le_bytes());
        buf[108..112].copy_from_slice(&(vox_offset as f32).to_le_bytes());
        buf[254..256].copy_from_slice(&1i16.to_le_bytes());
        buf[280..284].copy_from_slice(&10.0f32.to_le_bytes());
        buf[300..304].copy_from_slice(&10.0f32.to_le_bytes());
        buf[320..324].copy_from_slice(&10.0f32.to_le_bytes());
        buf[344..348].copy_from_slice(b"n+1\0");
        buf[348] = 1;
        buf[352..356].copy_from_slice(&(esize as i32).to_le_bytes());
        buf[356..360].copy_from_slice(&44i32.to_le_bytes());
        buf[360..360 + ext.len()].copy_from_slice(&ext);
        for (i, z) in data.iter().enumerate() {
            let off = vox_offset + i * 8;
            buf[off..off + 4].copy_from_slice(&(z.re as f32).to_le_bytes());
            buf[off + 4..off + 8].copy_from_slice(&(z.im as f32).to_le_bytes());
        }
        buf
    };

    let n_vox = dims[0] * dims[1] * dims[2];
    // Case 1: 2 equal dynamics separated by 1.1 rad (voxel 0) and opposite phase pi (voxel 1).
    let mut data_dyn = vec![Complex64::new(0.0, 0.0); n_vox * nt * 2];
    for d in 0..2 {
        for v in 0..n_vox {
            let phase = if v == 0 { d as f64 * 1.1 } else { d as f64 * std::f64::consts::PI };
            let rot = Complex64::from_polar(1.0, phase);
            for t in 0..nt {
                data_dyn[v + t * n_vox + d * n_vox * nt] = base_fid[t] * rot;
            }
        }
    }
    let g_dyn = load_nii_mrsi(&build_nd(2, 1, ",\"dim_5\":\"DIM_DYN\"", &data_dyn)).unwrap();
    for v in 0..n_vox {
        let got0 = g_dyn.fids[v * nt].norm();
        assert!(
            (got0 - 10.0).abs() < 1e-4,
            "voxel {v}: phase-aligned DIM_DYN lost amplitude (got {got0}, expected 10.0)"
        );
    }

    // Case 2: Unequal dynamics (amp 3 at phase 0.4 vs amp 9 at phase -1.2) -> mean amplitude = 6.0.
    let mut data_uneq = vec![Complex64::new(0.0, 0.0); n_vox * nt * 2];
    let amps_phases = [(0.3, 0.4_f64), (0.9, -1.2_f64)];
    for (d, &(scale, phase)) in amps_phases.iter().enumerate() {
        let rot = Complex64::from_polar(scale, phase);
        for v in 0..n_vox {
            for t in 0..nt {
                data_uneq[v + t * n_vox + d * n_vox * nt] = base_fid[t] * rot;
            }
        }
    }
    let g_uneq = load_nii_mrsi(&build_nd(2, 1, ",\"dim_5\":\"DIM_DYN\"", &data_uneq)).unwrap();
    let got_uneq = g_uneq.fids[0].norm();
    assert!((got_uneq - 6.0).abs() < 1e-4, "unequal DIM_DYN amp={got_uneq}, expected 6.0");

    // Case 3: Both axis orders (DIM_COIL x DIM_DYN vs DIM_DYN x DIM_COIL) must agree closely!
    let n_coils = 2usize;
    let n_dyn = 3usize;
    let mut order_cd = vec![Complex64::new(0.0, 0.0); n_vox * nt * n_coils * n_dyn];
    let mut order_dc = vec![Complex64::new(0.0, 0.0); n_vox * nt * n_dyn * n_coils];
    for c in 0..n_coils {
        for d in 0..n_dyn {
            let coil_scale = if c == 0 { 0.6 } else { 0.8 };
            let rot = Complex64::from_polar(coil_scale, c as f64 * 0.7 + d as f64 * 1.1);
            for v in 0..n_vox {
                for t in 0..nt {
                    let val = base_fid[t] * rot;
                    order_cd[v + t * n_vox + c * n_vox * nt + d * n_vox * nt * n_coils] = val;
                    order_dc[v + t * n_vox + d * n_vox * nt + c * n_vox * nt * n_dyn] = val;
                }
            }
        }
    }
    let g_cd = load_nii_mrsi(&build_nd(n_coils, n_dyn, ",\"dim_5\":\"DIM_COIL\",\"dim_6\":\"DIM_DYN\"", &order_cd)).unwrap();
    let g_dc = load_nii_mrsi(&build_nd(n_dyn, n_coils, ",\"dim_5\":\"DIM_DYN\",\"dim_6\":\"DIM_COIL\"", &order_dc)).unwrap();
    for i in 0..g_cd.fids.len() {
        assert!(
            (g_cd.fids[i] - g_dc.fids[i]).norm() < 1e-4,
            "axis order mismatch at {i}: {:?} vs {:?}",
            g_cd.fids[i],
            g_dc.fids[i]
        );
    }
    // Combined coil norm = sqrt(0.6^2 + 0.8^2) = 1.0 -> full amplitude 10.0 preserved across 3 dynamics!
    assert!((g_cd.fids[0].norm() - 10.0).abs() < 1e-3, "got {}", g_cd.fids[0].norm());
}

#[test]
fn non_proton_nifti_mrsi_uses_nucleus_gyromagnetic_ratio_and_center_ppm() {
    let fids = vec![Complex64::new(1.0, 0.0); 2 * 32];
    let mut bytes = build_nifti_mrsi(false, [2, 1, 1], 32, 0.001, &fids, "");
    // Rewrite extension JSON to 2H at 45.76 MHz (7.0 T).
    let raw_str = String::from_utf8_lossy(&bytes[360..]).into_owned();
    let json_end = raw_str.find('\0').unwrap_or(raw_str.len());
    let patched = raw_str[..json_end]
        .replace("123.25", "45.76")
        .replace("\"1H\"", "\"2H\"");
    let pb = patched.as_bytes();
    assert!(pb.len() <= json_end);
    bytes[360..360 + json_end].fill(0);
    bytes[360..360 + pb.len()].copy_from_slice(pb);
    let g = load_nii_mrsi(&bytes).unwrap();
    assert_eq!(g.nucleus, "2H");
    assert!((g.bo - 7.0).abs() < 0.05, "2H at 45.76 MHz must be ~7.0 T, got {}", g.bo);
    assert!((g.center_ppm - 4.7).abs() < 1e-9);
}
