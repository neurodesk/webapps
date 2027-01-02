// Shared gzip framing and re-exported NIfTI-1 helpers for SynthSeg and SynthSR.
pub use neurodesk_nifti::affine::{
    column_spacing, qform_affine, quaternion_from_affine, sform_affine, validate_affine, Affine,
};
pub use neurodesk_nifti::gzip::{compress as gzip, decompress};
pub use neurodesk_nifti::{
    decode_nifti1 as decode_header, init_nifti1_header as init_header, product, put16, put32,
};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decompress_respects_cap_and_roundtrips_gzip() {
        let raw = vec![42u8; 64];
        assert_eq!(
            decompress(&raw, Some(10), "too big").unwrap().as_ref(),
            &raw
        );
        let gz = gzip(&raw).unwrap();
        assert_eq!(decompress(&gz, None, "too big").unwrap().as_ref(), &raw);
        assert_eq!(decompress(&gz, Some(64), "too big").unwrap().as_ref(), &raw);
        assert_eq!(
            decompress(&gz, Some(63), "too big").err().unwrap(),
            "too big"
        );
    }

    #[test]
    fn column_spacing_and_qform_identity() {
        let aff = qform_affine(1.0, 0.0, 0.0, 0.0, &[1.5, 2.0, 2.5], -1.0, [1.0, 2.0, 3.0]);
        assert_eq!(
            aff,
            [
                [1.5, 0.0, 0.0, 1.0],
                [0.0, 2.0, 0.0, 2.0],
                [0.0, 0.0, -2.5, 3.0]
            ]
        );
        assert_eq!(column_spacing(&aff), [1.5, 2.0, 2.5]);
        assert!(validate_affine(&aff).is_ok());
    }
}
