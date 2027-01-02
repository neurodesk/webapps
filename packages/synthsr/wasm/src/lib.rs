// SynthSR pre/post-processing for the browser: `synthsr-core` compiled to wasm32, so the
// browser pre/post contract matches `exes/synthsr` bit for bit. No wasm-bindgen; ../src/wasm.js
// drives this C ABI over the exported `memory`. Inference itself happens in JS (WebGPU / ORT).
use std::cell::RefCell;
use synthsr_core::{nifti, volume};

thread_local!(static ERROR: RefCell<String> = const { RefCell::new(String::new()) });

pub struct Synthesizer {
    prep: volume::Prepared,
    padded: [u32; 3],
    input_dims: [u32; 3],
    output_dims: [u32; 3],
    flipped: Vec<f32>,
    scratch: Vec<f32>,
    output: Vec<u8>,
}

#[no_mangle]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    let mut bytes = Vec::<u8>::with_capacity(len);
    let ptr = bytes.as_mut_ptr();
    std::mem::forget(bytes);
    ptr
}

/// # Safety
/// `ptr`/`len` must come from a matching `alloc`.
#[no_mangle]
pub unsafe extern "C" fn dealloc(ptr: *mut u8, len: usize) {
    drop(Vec::from_raw_parts(ptr, 0, len));
}

#[no_mangle]
pub extern "C" fn sr_error_ptr() -> *const u8 {
    ERROR.with(|e| e.borrow().as_ptr())
}

#[no_mangle]
pub extern "C" fn sr_error_len() -> u32 {
    ERROR.with(|e| e.borrow().len() as u32)
}

/// # Safety
/// `ptr`/`len` must describe a readable NIfTI byte range.
#[no_mangle]
pub unsafe extern "C" fn sr_new(ptr: *const u8, len: usize, ct: u32) -> *mut Synthesizer {
    let read = nifti::read(std::slice::from_raw_parts(ptr, len));
    match read.and_then(|v| volume::prepare(&v, ct != 0).map(|p| (v.dims, p))) {
        Ok((dims, prep)) => Box::into_raw(Box::new(Synthesizer {
            padded: prep.padded.map(|d| d as u32),
            input_dims: dims.map(|d| d as u32),
            output_dims: prep.dims.map(|d| d as u32),
            prep,
            flipped: Vec::new(),
            scratch: Vec::new(),
            output: Vec::new(),
        })),
        Err(message) => {
            ERROR.with(|e| *e.borrow_mut() = message);
            std::ptr::null_mut()
        }
    }
}

macro_rules! accessors {
    ($($name:ident($s:ident) -> $ty:ty $body:block)*) => {$(
        /// # Safety
        /// `sr` must be a live pointer from `sr_new`.
        #[no_mangle]
        pub unsafe extern "C" fn $name(sr: *mut Synthesizer) -> $ty {
            let $s = &mut *sr;
            $body
        }
    )*};
}

accessors! {
    sr_padded(s) -> *const u32 { s.padded.as_ptr() }
    sr_input_dims(s) -> *const u32 { s.input_dims.as_ptr() }
    sr_output_dims(s) -> *const u32 { s.output_dims.as_ptr() }
    sr_affine(s) -> *const f64 { s.prep.affine[0].as_ptr() }
    sr_input(s) -> *const f32 { s.prep.input.as_ptr() }
    sr_output_len(s) -> u32 { s.output.len() as u32 }
    sr_flipped_input(s) -> *const f32 {
        if s.flipped.is_empty() {
            s.flipped = volume::flip_input(&s.prep.input, &s.prep.padded);
        }
        s.flipped.as_ptr()
    }
    sr_scratch(s) -> *mut f32 {
        if s.scratch.is_empty() {
            s.scratch = vec![0f32; nifti::product(&s.prep.padded)];
        }
        s.scratch.as_mut_ptr()
    }
}

/// Postprocess the prediction copied into `sr_scratch` into a NIfTI-1 volume (optionally gzipped).
///
/// # Safety
/// `sr` must be a live pointer from `sr_new`.
#[no_mangle]
pub unsafe extern "C" fn sr_finish(sr: *mut Synthesizer, sharpen: u32, gzip: u32) -> *const u8 {
    let s = &mut *sr;
    s.flipped = Vec::new();
    let prediction = std::mem::take(&mut s.scratch);
    let volume = volume::finish(&prediction, &s.prep, sharpen != 0);
    let raw = nifti::write(&volume);
    s.output = if gzip != 0 {
        neurodesk_nifti::gzip::compress(&raw).expect("gzip into a Vec cannot fail")
    } else {
        raw
    };
    s.output.as_ptr()
}

/// # Safety
/// `sr` must be a live pointer from `sr_new` and is invalid afterwards.
#[no_mangle]
pub unsafe extern "C" fn sr_free(sr: *mut Synthesizer) {
    drop(Box::from_raw(sr));
}
