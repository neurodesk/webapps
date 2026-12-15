// Rust port of FSL topup. A minimal stand-in for NEWIMAGE::volume<float>.
// Distributed under the FSL licence, solely for non-commercial use; see LICENCE.FSL.

/// A 3D float image, x fastest. Voxel sizes are `f32` as in NEWIMAGE.
#[derive(Clone, Debug)]
pub struct Vol {
    pub dims: [usize; 3],
    pub vxs: [f32; 3],
    pub data: Vec<f32>,
}

impl Vol {
    pub fn zeros(dims: [usize; 3], vxs: [f32; 3]) -> Self {
        Vol { dims, vxs, data: vec![0.0; dims[0] * dims[1] * dims[2]] }
    }

    pub fn nvox(&self) -> usize {
        self.dims[0] * self.dims[1] * self.dims[2]
    }

    #[inline]
    pub fn idx(&self, i: usize, j: usize, k: usize) -> usize {
        (k * self.dims[1] + j) * self.dims[0] + i
    }

    /// NEWIMAGE `volume::mean()`: sum in double over all voxels, divided by the count.
    pub fn mean(&self) -> f64 {
        let s: f64 = self.data.iter().map(|&v| v as f64).sum();
        s / self.nvox() as f64
    }
}

/// `periodicclamp(x, 0, n-1)` from MISCMATHS.
#[inline]
pub fn periodic(x: isize, n: usize) -> usize {
    x.rem_euclid(n as isize) as usize
}
