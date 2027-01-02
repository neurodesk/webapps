// Minimal NIfTI-1 scalar volume I/O backed by `neurodesk-nifti`. Mirrors
// packages/synthsr/src/volume.js readVolume/writeVolume and the affine rules of nifti-reader-js
// so both front ends see identical geometry.
pub use neurodesk_nifti::affine::Affine;
pub use neurodesk_nifti::product;
pub use neurodesk_nifti::volume::Volume3D as Volume;
use neurodesk_nifti::{init_nifti1_header, put16};

pub fn read(bytes: &[u8]) -> Result<Volume<f32>, String> {
    neurodesk_nifti::volume::read_nifti_reader_js_3d(bytes)
}

pub fn write(v: &Volume<u8>) -> Vec<u8> {
    let (mut b, _) = init_nifti1_header(
        &v.dims,
        2,
        8,
        b"SynthSR synthetic T1; 1mm; not acquired T1",
        &v.affine,
        v.data.len(),
    );
    b[123] = 2;
    put16(&mut b, 254, 1);
    b[352..].copy_from_slice(&v.data);
    b
}
