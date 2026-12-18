//! `io.rotate_in_plane` and the `A_hr_to_tif` of `io.load_files` for any `SectionRotation`.
//!
//! The section is rotated about its centre (positive counter-clockwise on screen, as
//! `cv2.getRotationMatrix2D`) onto a grid enlarged to the rotated bounding box, then flipped.
//! The rotation is an ITK `Euler3DTransform` about the z axis used by `sitk.Resample` (output
//! point to input point); the image is resampled linearly, the mask nearest-neighbour, and
//! pixels that fall outside the source are 0. Angles of 0 return the source unchanged (the
//! reference returns the same image object).
//!
//! The index affine is read through ITK's index <-> physical arithmetic, as `io.index_affine`
//! does, so the float64 values follow the reference's operation order.

use crate::geometry::{Geometry, Mat4, mat4_identity, mat4_mul};

/// `math.isclose(degrees, 0.0, abs_tol=1e-12)`.
pub fn is_zero_rotation(degrees: f64) -> bool {
    degrees.abs() <= 1e-12
}

/// `sitk.Euler3DTransform` with angles (0, 0, theta) and a centre: `p -> M p + offset`.
#[derive(Debug, Clone)]
pub struct Euler {
    pub m: [[f64; 3]; 3],
    pub offset: [f64; 3],
}

impl Euler {
    /// `_rotation_transform`: rotation about the image centre.
    pub fn about_centre(img: &Geometry, degrees: f64) -> Euler {
        let theta = degrees.to_radians_like_python();
        let (c, s) = (theta.cos(), theta.sin());
        let m = [[c, -s, 0.0], [s, c, 0.0], [0.0, 0.0, 1.0]];
        let centre = img.index_to_physical([
            (img.size[0] as f64 - 1.0) / 2.0,
            (img.size[1] as f64 - 1.0) / 2.0,
            (img.size[2] as f64 - 1.0) / 2.0,
        ]);
        // MatrixOffsetTransformBase::ComputeOffset (translation 0).
        let mut offset = [0.0; 3];
        for i in 0..3 {
            offset[i] = centre[i];
            for j in 0..3 {
                offset[i] -= m[i][j] * centre[j];
            }
        }
        Euler { m, offset }
    }

    pub fn apply(&self, p: [f64; 3]) -> [f64; 3] {
        let mut q = [0.0; 3];
        for (i, qi) in q.iter_mut().enumerate() {
            let mut sum = 0.0;
            for j in 0..3 {
                sum += self.m[i][j] * p[j];
            }
            *qi = sum + self.offset[i];
        }
        q
    }
}

trait Radians {
    fn to_radians_like_python(self) -> f64;
}

impl Radians for f64 {
    /// CPython's `math.radians`: `x * (pi / 180)`.
    fn to_radians_like_python(self) -> f64 {
        self * (std::f64::consts::PI / 180.0)
    }
}

/// The output grid of `rotate_in_plane(img, degrees)` (identity direction expected, as the
/// TIFF the section is loaded from has).
pub fn rotated_geometry(img: &Geometry, degrees: f64) -> Geometry {
    let theta = degrees.to_radians_like_python();
    let size = [img.size[0] as f64, img.size[1] as f64, img.size[2] as f64];
    let sp = img.spacing;
    let (width, height) = (size[0] * sp[0], size[1] * sp[1]);
    let (cos_t, sin_t) = (theta.cos().abs(), theta.sin().abs());
    let n_x = ((width * cos_t + height * sin_t) / sp[0]).ceil() as usize;
    let n_y = ((width * sin_t + height * cos_t) / sp[1]).ceil() as usize;
    let centre = img.index_to_physical([
        (size[0] - 1.0) / 2.0,
        (size[1] - 1.0) / 2.0,
        (size[2] - 1.0) / 2.0,
    ]);
    let half = [
        (n_x as f64 - 1.0) / 2.0 * sp[0],
        (n_y as f64 - 1.0) / 2.0 * sp[1],
        (size[2] - 1.0) / 2.0 * sp[2],
    ];
    // origin = centre - direction @ half_extent (numpy matmul, row by row).
    let d = img.direction;
    let mut origin = [0.0; 3];
    for i in 0..3 {
        let dh = d[3 * i] * half[0] + d[3 * i + 1] * half[1] + d[3 * i + 2] * half[2];
        origin[i] = centre[i] - dh;
    }
    Geometry {
        size: [n_x, n_y, img.size[2]],
        spacing: img.spacing,
        origin,
        direction: img.direction,
    }
}

/// `TransformPhysicalPointToContinuousIndex` of an axis-aligned image.
fn physical_to_index(g: &Geometry, p: [f64; 3]) -> [f64; 3] {
    let inv: Vec<f64> = (0..3).map(|a| g.direction[4 * a] / g.spacing[a]).collect();
    [
        inv[0] * (p[0] - g.origin[0]),
        inv[1] * (p[1] - g.origin[1]),
        inv[2] * (p[2] - g.origin[2]),
    ]
}

/// `TransformContinuousIndexToPhysicalPoint`: the sum over the index first, then the origin
/// (the integer-index form, [`Geometry::index_to_physical`], starts from the origin).
fn continuous_index_to_physical(g: &Geometry, index: [f64; 3]) -> [f64; 3] {
    let mut p = [0.0; 3];
    for (r, pr) in p.iter_mut().enumerate() {
        let mut sum = 0.0;
        for (c, &idx) in index.iter().enumerate() {
            sum += g.direction[3 * r + c] * g.spacing[c] * idx;
        }
        *pr = sum + g.origin[r];
    }
    p
}

/// `io.index_affine(from, to, transform)`: continuous index of `from` -> continuous index of
/// `to` (axis-aligned), through physical space and the optional transform.
pub fn index_affine(from: &Geometry, to: &Geometry, transform: Option<&Euler>) -> Mat4 {
    let corner = |i: [f64; 3]| {
        let mut p = continuous_index_to_physical(from, i);
        if let Some(t) = transform {
            p = t.apply(p);
        }
        physical_to_index(to, p)
    };
    let c0 = corner([0.0, 0.0, 0.0]);
    let cols = [
        corner([1.0, 0.0, 0.0]),
        corner([0.0, 1.0, 0.0]),
        corner([0.0, 0.0, 1.0]),
    ];
    let mut a = mat4_identity();
    for r in 0..3 {
        a[r][3] = c0[r];
        for (c, col) in cols.iter().enumerate() {
            a[r][c] = col[r] - c0[r];
        }
    }
    a
}

/// The loaded (rotated, then flipped) histology frame of `io.load_files`.
pub struct HistologyFrame {
    /// Geometry of the TIFF as read (origin 0, identity direction).
    pub tif: Geometry,
    /// Geometry after the rotation (before the flip).
    pub rotated: Geometry,
    /// Geometry after rotation and flip: what the pipeline registers.
    pub loaded: Geometry,
    pub rotation: Option<Euler>,
    pub flip: [bool; 3],
    /// `A_hr_to_tif`: loaded pixel index -> TIFF pixel index.
    pub a_hr_to_tif: Mat4,
}

impl HistologyFrame {
    pub fn new(
        width: usize,
        height: usize,
        spacing: [f64; 3],
        degrees: f64,
        flip: [bool; 3],
    ) -> HistologyFrame {
        let tif = Geometry {
            size: [width, height, 1],
            spacing,
            origin: [0.0; 3],
            direction: [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0],
        };
        if is_zero_rotation(degrees) {
            let loaded = if flip.iter().any(|&f| f) {
                tif.flipped(flip)
            } else {
                tif.clone()
            };
            return HistologyFrame {
                a_hr_to_tif: crate::export::a_hr_to_tif(&tif, flip),
                rotated: tif.clone(),
                tif,
                loaded,
                rotation: None,
                flip,
            };
        }
        let rotation = Euler::about_centre(&tif, degrees);
        let rotated = rotated_geometry(&tif, degrees);
        let a_rotated_to_tif = index_affine(&rotated, &tif, Some(&rotation));
        let (loaded, a_flipped_to_rotated) = if flip.iter().any(|&f| f) {
            let l = rotated.flipped(flip);
            let a = index_affine(&l, &rotated, None);
            (l, a)
        } else {
            (rotated.clone(), mat4_identity())
        };
        HistologyFrame {
            a_hr_to_tif: mat4_mul(&a_rotated_to_tif, &a_flipped_to_rotated),
            tif,
            rotated,
            loaded,
            rotation: Some(rotation),
            flip,
        }
    }

    /// The scanline of rotated-grid row `r` in TIFF continuous indices, as ITK's
    /// `ResampleImageFilter::LinearThreadedGenerateData` traces it: the index of column 0 and
    /// the vector to column `nx` (one past the last pixel).
    pub fn scanline(&self, r: usize) -> ([f64; 3], [f64; 3]) {
        let map = |c: f64| {
            let p = self.rotated.index_to_physical([c, r as f64, 0.0]);
            let q = match &self.rotation {
                Some(t) => t.apply(p),
                None => p,
            };
            physical_to_index(&self.tif, q)
        };
        let start = map(0.0);
        let end = map(self.rotated.size[0] as f64);
        (
            start,
            [end[0] - start[0], end[1] - start[1], end[2] - start[2]],
        )
    }

    /// Continuous TIFF index (x, y) read by rotated-grid pixel (column c, row r): the
    /// scanline start plus `c / nx` of its vector, in ITK's operation order.
    pub fn source_index(&self, c: usize, r: usize) -> (f64, f64) {
        let (start, v) = self.scanline(r);
        let alpha = c as f64 / self.rotated.size[0] as f64;
        (start[0] + alpha * v[0], start[1] + alpha * v[1])
    }
}

/// Linear (ITK `LinearInterpolateImageFunction`, z distance 0) and nearest-neighbour sampling
/// of an 8-bit image at continuous indices; 0 outside `[-0.5, n - 0.5)`.
pub struct Sampler<'a> {
    pub data: &'a [u8],
    pub width: usize,
    pub height: usize,
}

impl Sampler<'_> {
    fn inside(&self, x: f64, y: f64) -> bool {
        x >= -0.5 && x < self.width as f64 - 0.5 && y >= -0.5 && y < self.height as f64 - 0.5
    }

    fn px(&self, x: usize, y: usize) -> f64 {
        self.data[y * self.width + x] as f64
    }

    pub fn linear(&self, x: f64, y: f64) -> f32 {
        if !self.inside(x, y) {
            return 0.0;
        }
        let (bx, by) = (
            (x.floor() as i64).max(0) as usize,
            (y.floor() as i64).max(0) as usize,
        );
        let (d0, d1) = (x - bx as f64, y - by as f64);
        let (ex, ey) = (self.width - 1, self.height - 1);
        let v000 = self.px(bx, by);
        let v = if d0 <= 0.0 && d1 <= 0.0 {
            v000
        } else if d1 <= 0.0 {
            if bx + 1 > ex {
                v000
            } else {
                v000 + (self.px(bx + 1, by) - v000) * d0
            }
        } else if d0 <= 0.0 || bx + 1 > ex {
            // No x step: on a column, or at the last one (ITK's two branches agree here).
            if by + 1 > ey {
                v000
            } else {
                v000 + (self.px(bx, by + 1) - v000) * d1
            }
        } else {
            let vx00 = v000 + (self.px(bx + 1, by) - v000) * d0;
            if by + 1 > ey {
                vx00
            } else {
                let v010 = self.px(bx, by + 1);
                let vx10 = v010 + (self.px(bx + 1, by + 1) - v010) * d0;
                vx00 + (vx10 - vx00) * d1
            }
        };
        v as f32
    }

    pub fn nearest(&self, x: f64, y: f64) -> u8 {
        if !self.inside(x, y) {
            return 0;
        }
        let xi = ((x + 0.5).floor() as i64).clamp(0, self.width as i64 - 1) as usize;
        let yi = ((y + 0.5).floor() as i64).clamp(0, self.height as i64 - 1) as usize;
        self.data[yi * self.width + xi]
    }
}

/// One row of the loaded (rotated and flipped) image: linear samples as float32.
///
/// Right angles need no separate path: where ITK's scanline lands exactly on a source pixel
/// the linear sample is that pixel, and where float64 rounding of cos, sin or the enlarged
/// grid puts it a hair (or half a pixel, as `ceil` can add a column at 180 degrees) away, ITK
/// interpolates and so does this.
pub fn loaded_image_row(frame: &HistologyFrame, src: &Sampler, y: usize, out: &mut [f32]) {
    let [nx, ny, _] = frame.rotated.size;
    let r = if frame.flip[1] { ny - 1 - y } else { y };
    let (start, v) = frame.scanline(r);
    for (x, o) in out.iter_mut().enumerate() {
        let c = if frame.flip[0] { nx - 1 - x } else { x };
        let alpha = c as f64 / nx as f64;
        *o = src.linear(start[0] + alpha * v[0], start[1] + alpha * v[1]);
    }
}

/// One row of the loaded mask: nearest-neighbour samples.
pub fn loaded_mask_row(frame: &HistologyFrame, src: &Sampler, y: usize, out: &mut [u8]) {
    let [nx, ny, _] = frame.rotated.size;
    let r = if frame.flip[1] { ny - 1 - y } else { y };
    let (start, v) = frame.scanline(r);
    for (x, o) in out.iter_mut().enumerate() {
        let c = if frame.flip[0] { nx - 1 - x } else { x };
        let alpha = c as f64 / nx as f64;
        *o = src.nearest(start[0] + alpha * v[0], start[1] + alpha * v[1]);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(w: usize, h: usize, deg: f64, flip: [bool; 3]) -> HistologyFrame {
        HistologyFrame::new(w, h, [0.004, 0.004, 0.004], deg, flip)
    }

    fn apply(a: &Mat4, x: f64, y: f64) -> (f64, f64) {
        (
            a[0][0] * x + a[0][1] * y + a[0][3],
            a[1][0] * x + a[1][1] * y + a[1][3],
        )
    }

    #[test]
    fn right_angles_swap_the_grid() {
        let f = frame(30, 20, 90.0, [false; 3]);
        // ceil of (w cos + h sin) / s may round one pixel up where cos(pi/2) is 6e-17.
        assert!(f.rotated.size[0] == 20 || f.rotated.size[0] == 21);
        assert!(f.rotated.size[1] == 30 || f.rotated.size[1] == 31);
        let f = frame(30, 20, 180.0, [false; 3]);
        assert!(f.rotated.size[0] >= 30 && f.rotated.size[1] >= 20);
    }

    #[test]
    fn a_hr_to_tif_follows_the_sampling() {
        for deg in [90.0, -90.0, 180.0, 30.0, -15.0] {
            for flip in [[false; 3], [true, false, false], [true, true, false]] {
                let f = frame(31, 17, deg, flip);
                let [nx, ny, _] = f.loaded.size;
                for (x, y) in [(0, 0), (nx - 1, 0), (3, ny - 1), (nx / 2, ny / 2)] {
                    let (ax, ay) = apply(&f.a_hr_to_tif, x as f64, y as f64);
                    let r = if flip[1] { ny - 1 - y } else { y };
                    let c = if flip[0] { nx - 1 - x } else { x };
                    let (sx, sy) = f.source_index(c, r);
                    assert!(
                        (ax - sx).abs() < 1e-9 && (ay - sy).abs() < 1e-9,
                        "{deg} {flip:?}"
                    );
                }
            }
        }
    }

    #[test]
    fn rotation_by_90_moves_the_top_left_pixel() {
        // Counter-clockwise on screen: the top-left corner of the source goes to the bottom
        // left of the rotated image.
        let (w, h) = (6usize, 4usize);
        let mut img = vec![0u8; w * h];
        img[0] = 200;
        let f = frame(w, h, 90.0, [false; 3]);
        let s = Sampler {
            data: &img,
            width: w,
            height: h,
        };
        let [nx, ny, _] = f.loaded.size;
        let mut found = None;
        for y in 0..ny {
            let mut row = vec![0f32; nx];
            loaded_image_row(&f, &s, y, &mut row);
            for (x, &v) in row.iter().enumerate() {
                if v == 200.0 {
                    found = Some((x, y));
                }
            }
        }
        let (x, y) = found.unwrap();
        assert!(x <= 1 && y >= ny - 2, "{x},{y} in {nx}x{ny}");
    }

    /// Against histo2mri's own loading (SimpleITK `rotate_in_plane`, `sitk.Flip`,
    /// `index_affine`) on a synthetic image: grid size, `A_hr_to_tif`, the linear image and the
    /// nearest-neighbour mask, for 0, +-90, 180, 270 and oblique angles with flips.
    #[test]
    fn matches_simpleitk_fixtures() {
        let fx: serde_json::Value =
            serde_json::from_str(include_str!("../tests/rotation_fixtures.json")).unwrap();
        let (w, h) = (
            fx["width"].as_u64().unwrap() as usize,
            fx["height"].as_u64().unwrap() as usize,
        );
        let mut img = vec![0u8; w * h];
        for y in 0..h {
            for x in 0..w {
                img[y * w + x] = ((x * 37 + y * 101) % 251) as u8;
            }
        }
        let mask: Vec<u8> = img.iter().map(|&v| if v > 100 { 255 } else { 0 }).collect();
        let cases = fx["cases"].as_array().unwrap();
        assert_eq!(cases.len(), 10);
        for c in cases {
            let deg = c["degrees"].as_f64().unwrap();
            let fl = c["flip"].as_str().unwrap();
            let px: Vec<f64> = c["pixel_size_mm"]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| v.as_f64().unwrap())
                .collect();
            let flip = [fl.contains('x'), fl.contains('y'), false];
            let f = HistologyFrame::new(w, h, [px[0], px[1], px[0]], deg, flip);
            let size: Vec<usize> = c["size_xy"]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| v.as_u64().unwrap() as usize)
                .collect();
            assert_eq!(&f.loaded.size[..2], &size[..], "{deg} {fl}: grid");
            let a = c["a_hr_to_tif"].as_array().unwrap();
            for i in 0..4 {
                for j in 0..4 {
                    let e = a[i][j].as_f64().unwrap();
                    assert!(
                        f.a_hr_to_tif[i][j] == e,
                        "{deg} {fl}: A[{i}][{j}] {} vs {e}",
                        f.a_hr_to_tif[i][j]
                    );
                }
            }
            let (nx, ny) = (size[0], size[1]);
            let want_img = c["image"].as_array().unwrap();
            let want_mask = c["mask"].as_array().unwrap();
            let si = Sampler {
                data: &img,
                width: w,
                height: h,
            };
            let sm = Sampler {
                data: &mask,
                width: w,
                height: h,
            };
            let (mut row, mut mrow) = (vec![0f32; nx], vec![0u8; nx]);
            for y in 0..ny {
                loaded_image_row(&f, &si, y, &mut row);
                loaded_mask_row(&f, &sm, y, &mut mrow);
                for x in 0..nx {
                    let e = want_img[y * nx + x].as_f64().unwrap();
                    assert!(
                        row[x] as f64 == e,
                        "{deg} {fl}: image ({x}, {y}) {} vs {e}",
                        row[x]
                    );
                    let m = want_mask[y * nx + x].as_u64().unwrap();
                    assert_eq!((mrow[x] > 0) as u64, m, "{deg} {fl}: mask ({x}, {y})");
                }
            }
        }
    }
}
