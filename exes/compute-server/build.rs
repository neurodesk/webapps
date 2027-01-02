//! Build script for `neurodesk-compute`: generates Rust constants and static
//! tables directly from the repository's shared JSON sources of truth with zero
//! external build dependencies:
//! - `packages/local-http/src/catalog-origins.json` -> `builtin_origins.rs`
//! - `apps/nesvor/src/spec.json`                    -> `nesvor_spec.rs`
//! - `apps/spinalcordtoolbox/web/js/app/analysis-spec.json` -> `sct_spec.rs`
//! - `apps/histo2mri/src/remote-spec.json`          -> `histo2mri_spec.rs`
//! - `packages/cryo-em/src/commands.json`           -> `relion_spec.rs`

use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::path::Path;

#[derive(Debug, Clone)]
enum Json {
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    Arr(Vec<Json>),
    Obj(BTreeMap<String, Json>),
}

impl Json {
    fn as_obj(&self) -> &BTreeMap<String, Json> {
        match self {
            Json::Obj(m) => m,
            _ => panic!("expected JSON object"),
        }
    }
    fn as_arr(&self) -> &[Json] {
        match self {
            Json::Arr(v) => v,
            _ => panic!("expected JSON array"),
        }
    }
    fn as_str(&self) -> &str {
        match self {
            Json::Str(s) => s,
            _ => panic!("expected JSON string"),
        }
    }
    fn as_f64(&self) -> f64 {
        match self {
            Json::Num(n) => *n,
            _ => panic!("expected JSON number"),
        }
    }
    fn as_i64(&self) -> i64 {
        match self {
            Json::Num(n) => {
                assert!(
                    n.is_finite() && n.fract() == 0.0,
                    "expected JSON integer, got {n}"
                );
                *n as i64
            }
            _ => panic!("expected JSON integer"),
        }
    }
    fn as_bool(&self) -> bool {
        match self {
            Json::Bool(b) => *b,
            _ => panic!("expected JSON bool"),
        }
    }
    fn is_null(&self) -> bool {
        matches!(self, Json::Null)
    }
    fn get(&self, key: &str) -> &Json {
        self.as_obj()
            .get(key)
            .unwrap_or_else(|| panic!("missing JSON key {key:?}"))
    }
    fn opt(&self, key: &str) -> Option<&Json> {
        self.as_obj().get(key)
    }
}

struct Parser<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> Parser<'a> {
    fn new(input: &'a str) -> Self {
        Self {
            bytes: input.as_bytes(),
            pos: 0,
        }
    }

    fn skip_ws(&mut self) {
        while self.pos < self.bytes.len() && self.bytes[self.pos].is_ascii_whitespace() {
            self.pos += 1;
        }
    }

    fn peek(&mut self) -> u8 {
        self.skip_ws();
        *self.bytes.get(self.pos).expect("unexpected EOF in JSON")
    }

    fn parse_value(&mut self) -> Json {
        match self.peek() {
            b'{' => self.parse_object(),
            b'[' => self.parse_array(),
            b'"' => Json::Str(self.parse_string()),
            b't' => {
                assert!(self.bytes[self.pos..].starts_with(b"true"));
                self.pos += 4;
                Json::Bool(true)
            }
            b'f' => {
                assert!(self.bytes[self.pos..].starts_with(b"false"));
                self.pos += 5;
                Json::Bool(false)
            }
            b'n' => {
                assert!(self.bytes[self.pos..].starts_with(b"null"));
                self.pos += 4;
                Json::Null
            }
            _ => self.parse_number(),
        }
    }

    fn parse_object(&mut self) -> Json {
        self.pos += 1; // '{'
        let mut map = BTreeMap::new();
        if self.peek() == b'}' {
            self.pos += 1;
            return Json::Obj(map);
        }
        loop {
            let key = self.parse_string();
            assert_eq!(self.peek(), b':');
            self.pos += 1;
            let val = self.parse_value();
            map.insert(key, val);
            match self.peek() {
                b',' => self.pos += 1,
                b'}' => {
                    self.pos += 1;
                    break;
                }
                ch => panic!("expected ',' or '}}', got {}", ch as char),
            }
        }
        Json::Obj(map)
    }

    fn parse_array(&mut self) -> Json {
        self.pos += 1; // '['
        let mut items = Vec::new();
        if self.peek() == b']' {
            self.pos += 1;
            return Json::Arr(items);
        }
        loop {
            items.push(self.parse_value());
            match self.peek() {
                b',' => self.pos += 1,
                b']' => {
                    self.pos += 1;
                    break;
                }
                ch => panic!("expected ',' or ']', got {}", ch as char),
            }
        }
        Json::Arr(items)
    }

    fn parse_string(&mut self) -> String {
        assert_eq!(self.peek(), b'"');
        self.pos += 1;
        let mut out = String::new();
        let text = std::str::from_utf8(self.bytes).expect("JSON is UTF-8");
        let mut chars = text[self.pos..].char_indices();
        while let Some((idx, ch)) = chars.next() {
            match ch {
                '"' => {
                    self.pos += idx + 1;
                    return out;
                }
                '\\' => {
                    let (_, esc) = chars.next().expect("unterminated escape");
                    match esc {
                        '"' => out.push('"'),
                        '\\' => out.push('\\'),
                        '/' => out.push('/'),
                        'b' => out.push('\u{0008}'),
                        'f' => out.push('\u{000C}'),
                        'n' => out.push('\n'),
                        'r' => out.push('\r'),
                        't' => out.push('\t'),
                        'u' => {
                            let parse_hex4 = |iter: &mut std::str::CharIndices<'_>| -> u16 {
                                let mut hex = String::with_capacity(4);
                                for _ in 0..4 {
                                    hex.push(iter.next().expect("short \\u escape").1);
                                }
                                u16::from_str_radix(&hex, 16).expect("valid \\u hex")
                            };
                            let unit = parse_hex4(&mut chars);
                            if (0xD800..=0xDBFF).contains(&unit) {
                                let (_, slash) = chars.next().expect("missing low surrogate");
                                let (_, u_ch) = chars.next().expect("missing low surrogate \\u");
                                assert!(
                                    slash == '\\' && u_ch == 'u',
                                    "expected \\uXXXX low surrogate"
                                );
                                let low = parse_hex4(&mut chars);
                                assert!(
                                    (0xDC00..=0xDFFF).contains(&low),
                                    "invalid low surrogate 0x{low:04X}"
                                );
                                let code = 0x10000
                                    + (((u32::from(unit) - 0xD800) << 10)
                                        | (u32::from(low) - 0xDC00));
                                out.push(char::from_u32(code).expect("valid Unicode scalar"));
                            } else {
                                out.push(
                                    char::from_u32(u32::from(unit)).expect("valid Unicode scalar"),
                                );
                            }
                        }
                        other => panic!("unsupported JSON escape \\{other}"),
                    }
                }
                other => out.push(other),
            }
        }
        panic!("unterminated JSON string");
    }

    fn parse_number(&mut self) -> Json {
        self.skip_ws();
        let start = self.pos;
        while self.pos < self.bytes.len() {
            let b = self.bytes[self.pos];
            if b.is_ascii_digit() || matches!(b, b'-' | b'+' | b'.' | b'e' | b'E') {
                self.pos += 1;
            } else {
                break;
            }
        }
        let raw = std::str::from_utf8(&self.bytes[start..self.pos]).expect("ascii number");
        let num = raw
            .parse::<f64>()
            .unwrap_or_else(|e| panic!("invalid JSON number {raw:?}: {e}"));
        Json::Num(num)
    }
}

fn parse_json(path: &Path) -> Json {
    let raw = fs::read_to_string(path)
        .unwrap_or_else(|err| panic!("failed to read {}: {err}", path.display()));
    let mut parser = Parser::new(&raw);
    let value = parser.parse_value();
    parser.skip_ws();
    assert_eq!(
        parser.pos,
        parser.bytes.len(),
        "trailing content in {}",
        path.display()
    );
    value
}

fn emit_str_slice(name: &str, items: &[&str], public: bool) -> String {
    let vis = if public { "pub " } else { "" };
    let mut out = format!("{vis}const {name}: &[&str] = &[\n");
    for item in items {
        out.push_str(&format!("    {item:?},\n"));
    }
    out.push_str("];\n");
    out
}

fn emit_output_specs(name: &str, items: &[&Json], public: bool) -> String {
    let vis = if public { "pub " } else { "" };
    let mut out = format!("{vis}const {name}: &[OutputSpec] = &[\n");
    for item in items {
        let n = item.get("name").as_str();
        let ct = item.get("contentType").as_str();
        let req = item.get("required").as_bool();
        out.push_str(&format!(
            "    OutputSpec {{ name: {n:?}, content_type: {ct:?}, required: {req} }},\n"
        ));
    }
    out.push_str("];\n");
    out
}

fn gen_origins(manifest_dir: &Path, out_dir: &Path) {
    let origins_path = manifest_dir.join("../../packages/local-http/src/catalog-origins.json");
    println!("cargo:rerun-if-changed={}", origins_path.display());

    let parsed = parse_json(&origins_path);
    let origins: Vec<&str> = parsed
        .get("computeOrigins")
        .as_arr()
        .iter()
        .map(Json::as_str)
        .collect();
    assert!(!origins.is_empty(), "empty computeOrigins");
    for origin in &origins {
        assert!(origin.starts_with("https://"), "invalid origin {origin}");
    }
    let mut code = String::from(
        "/// Origins that are always allowed (generated from packages/local-http/src/catalog-origins.json).\n",
    );
    code.push_str(&emit_str_slice("BUILTIN_ORIGINS", &origins, true));
    fs::write(out_dir.join("builtin_origins.rs"), code).expect("write builtin_origins.rs");
}

fn gen_nesvor(manifest_dir: &Path, out_dir: &Path) {
    let spec_path = manifest_dir.join("../../apps/nesvor/src/spec.json");
    println!("cargo:rerun-if-changed={}", spec_path.display());
    let spec = parse_json(&spec_path);

    let image = spec.get("image").as_str();
    let simg_name = spec.get("simgName").as_str();
    let simg_url = spec.get("simgUrl").as_str();
    let version = spec.get("version").as_str();
    let label = spec.get("label").as_str();
    let commands: Vec<&str> = spec
        .get("commands")
        .as_arr()
        .iter()
        .map(Json::as_str)
        .collect();
    let max_stacks = spec.get("maxStacks").as_i64() as usize;
    let max_thickness = spec.get("maxThickness").as_f64();
    let max_inf_batch = spec.get("maxInferenceBatchSize").as_i64();
    let registrations: Vec<&str> = spec
        .get("registrations")
        .as_arr()
        .iter()
        .map(Json::as_str)
        .collect();
    let options = spec.get("options").as_arr();
    let default_iterations = options
        .iter()
        .find(|o| o.get("name").as_str() == "iterations")
        .expect("iterations option")
        .get("default")
        .as_i64() as u64;
    let default_batch = options
        .iter()
        .find(|o| o.get("name").as_str() == "batchSize")
        .expect("batchSize option")
        .get("default")
        .as_i64();

    let mut lib_consts = String::new();
    lib_consts.push_str(&format!(
        "/// Pinned docker image for the nesvor tool (from apps/nesvor/src/spec.json).\npub const NESVOR_DOCKER_IMAGE: &str = {image:?};\n"
    ));
    lib_consts.push_str(&format!(
        "/// File name of the apptainer image for the nesvor tool (from apps/nesvor/src/spec.json).\npub const NESVOR_SIMG_NAME: &str = {simg_name:?};\n"
    ));
    lib_consts.push_str(&format!(
        "/// Download location of the apptainer image (from apps/nesvor/src/spec.json).\npub const NESVOR_SIMG_URL: &str = {simg_url:?};\n"
    ));
    fs::write(out_dir.join("nesvor_lib_consts.rs"), lib_consts)
        .expect("write nesvor_lib_consts.rs");

    let mut code = String::new();
    code.push_str(&format!("pub const LABEL: &str = {label:?};\n"));
    code.push_str(&format!("pub const VERSION: &str = {version:?};\n"));
    code.push_str(&emit_str_slice("COMMANDS", &commands, true));
    code.push_str(&format!(
        "/// Maximum number of stacks per job.\npub const MAX_STACKS: usize = {max_stacks};\n"
    ));
    code.push_str(&format!("const MAX_THICKNESS: f64 = {max_thickness:?};\n"));
    code.push_str(&format!(
        "/// Default `--n-iter` of NeSVoR, used for progress when the spec omits it.\npub const DEFAULT_ITERATIONS: u64 = {default_iterations};\n"
    ));
    code.push_str(&format!(
        "/// Default `--batch-size` of NeSVoR.\nconst DEFAULT_BATCH_SIZE: i64 = {default_batch};\n"
    ));
    code.push_str(&format!(
        "/// Most points of the volume that NeSVoR samples at once.\nconst MAX_INFERENCE_BATCH_SIZE: i64 = {max_inf_batch};\n"
    ));
    code.push_str("/// Accepted values of `options.registration`.\n");
    code.push_str(&emit_str_slice("REGISTRATIONS", &registrations, true));
    let output_refs: Vec<&Json> = spec.get("outputs").as_arr().iter().collect();
    code.push_str("/// Outputs of `nesvor reconstruct`.\n");
    code.push_str(&emit_output_specs("OUTPUTS", &output_refs, true));

    code.push_str(
        "/// Progress table: (needle, stage, fraction).\nconst STAGES: &[(&str, &str, f64)] = &[\n",
    );
    for stage in spec.get("stages").as_arr() {
        let needle = stage.get("needle").as_str();
        let label = stage.get("stage").as_str();
        let frac = stage.get("fraction").as_f64();
        code.push_str(&format!("    ({needle:?}, {label:?}, {frac:?}),\n"));
    }
    code.push_str("];\n");

    code.push_str("/// Option name, kind and the command-line flag it maps to, in `argv` order.\nconst OPTIONS: &[(&str, OptionKind, &str)] = &[\n");
    for opt in options {
        let name = opt.get("name").as_str();
        let flag = opt.get("flag").as_str();
        let kind_expr = match opt.get("kind").as_str() {
            "number" => format!(
                "OptionKind::Number {{ min: {:?}, max: {:?} }}",
                opt.get("min").as_f64(),
                opt.get("max").as_f64()
            ),
            "integer" => format!(
                "OptionKind::Integer {{ min: {}, max: {} }}",
                opt.get("min").as_i64(),
                opt.get("max").as_i64()
            ),
            "bool" => "OptionKind::Bool".to_string(),
            "choice" => "OptionKind::Choice(REGISTRATIONS)".to_string(),
            other => panic!("unsupported nesvor option kind {other}"),
        };
        code.push_str(&format!("    ({name:?}, {kind_expr}, {flag:?}),\n"));
    }
    code.push_str("];\n");
    fs::write(out_dir.join("nesvor_spec.rs"), code).expect("write nesvor_spec.rs");
}

fn gen_sct(manifest_dir: &Path, out_dir: &Path) {
    let spec_path = manifest_dir.join("../../apps/spinalcordtoolbox/web/js/app/analysis-spec.json");
    println!("cargo:rerun-if-changed={}", spec_path.display());
    let spec = parse_json(&spec_path);

    let image = spec.get("image").as_str();
    let version = spec.get("version").as_str();
    let label = spec.get("label").as_str();
    let commands: Vec<&str> = spec
        .get("commands")
        .as_arr()
        .iter()
        .map(Json::as_str)
        .collect();
    let outputs = spec.get("outputs");
    let morphometry: Vec<&Json> = outputs.get("morphometry").as_arr().iter().collect();
    let lesion_gzip: Vec<&Json> = outputs.get("lesionGzip").as_arr().iter().collect();
    let lesion_nifti: Vec<&Json> = outputs.get("lesionNifti").as_arr().iter().collect();

    let mut code = String::new();
    code.push_str(&format!("pub const IMAGE: &str = {image:?};\n"));
    code.push_str(&format!("pub const VERSION: &str = {version:?};\n"));
    code.push_str(&format!("pub const LABEL: &str = {label:?};\n"));
    code.push_str(&emit_str_slice("COMMANDS", &commands, true));
    code.push_str("const OPTION_FLAGS: &[(&str, &str)] = &[\n");
    for opt in spec.get("options").as_arr() {
        code.push_str(&format!(
            "    ({:?}, {:?}),\n",
            opt.get("name").as_str(),
            opt.get("flag").as_str()
        ));
    }
    code.push_str("];\n");
    code.push_str(&emit_output_specs("MORPHOMETRY", &morphometry, false));
    code.push_str(&emit_output_specs("LESION_GZIP", &lesion_gzip, false));
    code.push_str(&emit_output_specs("LESION_NIFTI", &lesion_nifti, false));
    fs::write(out_dir.join("sct_spec.rs"), code).expect("write sct_spec.rs");
}

fn gen_histo2mri(manifest_dir: &Path, out_dir: &Path) {
    let spec_path = manifest_dir.join("../../apps/histo2mri/src/remote-spec.json");
    println!("cargo:rerun-if-changed={}", spec_path.display());
    let spec = parse_json(&spec_path);

    let image = spec.get("image").as_str();
    let python = spec.get("python").as_str();
    let version = spec.get("version").as_str();
    let label = spec.get("label").as_str();
    let min_cuda = spec.get("minCuda").as_str();
    let prefix = spec.get("outputPrefix").as_str();
    let max_px = spec.get("maxPixelSizeUm").as_f64();
    let ransac = spec.get("ransacSampleSizeRange").as_arr();
    let commands: Vec<&str> = spec
        .get("commands")
        .as_arr()
        .iter()
        .map(Json::as_str)
        .collect();
    let orientations: Vec<&str> = spec
        .get("orientations")
        .as_arr()
        .iter()
        .map(Json::as_str)
        .collect();
    let flips: Vec<&str> = spec
        .get("flips")
        .as_arr()
        .iter()
        .map(Json::as_str)
        .collect();
    let profiles: Vec<&str> = spec
        .get("profiles")
        .as_arr()
        .iter()
        .map(Json::as_str)
        .collect();
    let option_keys: Vec<&str> = spec
        .get("optionKeys")
        .as_arr()
        .iter()
        .map(Json::as_str)
        .collect();
    let steps: Vec<&str> = spec
        .get("steps")
        .as_arr()
        .iter()
        .map(Json::as_str)
        .collect();

    let progress = spec.get("progress");
    let cleaned = progress.get("cleaned").as_f64();
    let prepared = progress.get("prepared").as_f64();
    let cleaned_prepared = progress.get("cleanedPrepared").as_f64();
    let preproc_stages = progress.get("preprocessStages").as_arr();

    let outputs = spec.get("outputs");
    let transform = outputs.get("transform");
    let cleanslide_qc = outputs.get("cleanslideQc").as_arr();
    let mri_qc = outputs.get("mriQc");
    let qc = outputs.get("qc").as_arr();
    let cleanslide = outputs.get("cleanslide").as_arr();
    let prepared_mri = outputs.get("preparedMri").as_arr();
    let log = outputs.get("log");

    let mut register_plain = vec![transform];
    register_plain.extend(qc.iter());
    register_plain.push(log);

    let mut register_cleanslide = vec![transform];
    register_cleanslide.extend(cleanslide_qc.iter());
    register_cleanslide.extend(qc.iter());
    register_cleanslide.extend(cleanslide.iter());
    register_cleanslide.push(log);

    let mut register_preproc = vec![transform, mri_qc];
    register_preproc.extend(qc.iter());
    register_preproc.extend(prepared_mri.iter());
    register_preproc.push(log);

    let mut register_both = vec![transform];
    register_both.extend(cleanslide_qc.iter());
    register_both.push(mri_qc);
    register_both.extend(qc.iter());
    register_both.extend(cleanslide.iter());
    register_both.extend(prepared_mri.iter());
    register_both.push(log);

    let mut preproc_only: Vec<&Json> = prepared_mri.iter().collect();
    preproc_only.push(mri_qc);
    preproc_only.push(log);

    let mut renamed: Vec<(&str, &str)> = Vec::new();
    fn collect_renamed<'a>(out: &mut Vec<(&'a str, &'a str)>, item: &'a Json) {
        let canonical = item.get("name").as_str();
        if let Some(written) = item.opt("writtenAs").filter(|v| !v.is_null()) {
            out.push((written.as_str(), canonical));
        }
        if let Some(legacy) = item.opt("legacy").filter(|v| !v.is_null()) {
            out.push((legacy.as_str(), canonical));
        }
    }
    collect_renamed(&mut renamed, transform);
    for item in cleanslide_qc {
        collect_renamed(&mut renamed, item);
    }
    for item in qc {
        collect_renamed(&mut renamed, item);
    }
    for item in cleanslide {
        collect_renamed(&mut renamed, item);
    }
    for item in prepared_mri {
        collect_renamed(&mut renamed, item);
    }
    collect_renamed(&mut renamed, mri_qc);

    let mut code = String::new();
    code.push_str(&format!(
        "/// The published Neurodesk container (from apps/histo2mri/src/remote-spec.json).\npub const IMAGE: &str = {image:?};\n"
    ));
    code.push_str(&format!(
        "/// Python interpreter inside [`IMAGE`] used to verify `torch.cuda.is_available()`.\npub const PYTHON: &str = {python:?};\n"
    ));
    code.push_str(&format!(
        "/// histo2mri release inside [`IMAGE`].\npub const VERSION: &str = {version:?};\n"
    ));
    code.push_str(&format!("pub const LABEL: &str = {label:?};\n"));
    code.push_str(&format!("pub const MIN_CUDA: &str = {min_cuda:?};\n"));
    code.push_str("/// Accepted commands.\n");
    code.push_str(&emit_str_slice("COMMANDS", &commands, true));
    code.push_str("/// Accepted cutting planes.\n");
    code.push_str(&emit_str_slice("ORIENTATIONS", &orientations, true));
    code.push_str("/// Accepted flips; `none` maps to histo2mri's empty `--flip`.\n");
    code.push_str(&emit_str_slice("FLIPS", &flips, true));
    code.push_str("/// Accepted profiles.\n");
    code.push_str(&emit_str_slice("PROFILES", &profiles, true));
    code.push_str(&format!(
        "/// Largest accepted pixel size in µm.\npub const MAX_PIXEL_SIZE_UM: f64 = {max_px:?};\n"
    ));
    code.push_str(&format!(
        "/// Accepted RANSAC sample sizes.\npub const RANSAC_SAMPLE_SIZE: (i64, i64) = ({}, {});\n",
        ransac[0].as_i64(),
        ransac[1].as_i64()
    ));
    code.push_str(&format!(
        "/// Output prefix inside the job's `out/`: histo2mri writes `section_*`.\npub const PREFIX: &str = {prefix:?};\n"
    ));
    code.push_str("/// The steps histo2mri prints as `[k/N] name` with `--verbose`.\n");
    code.push_str(&emit_str_slice("STEPS", &steps, true));
    code.push_str(&emit_str_slice("OPTION_KEYS", &option_keys, false));
    code.push_str("/// Outputs without cleanslide.\n");
    code.push_str(&emit_output_specs("OUTPUTS", &register_plain, true));
    code.push_str("/// Outputs with cleanslide.\n");
    code.push_str(&emit_output_specs(
        "CLEANSLIDE_OUTPUTS",
        &register_cleanslide,
        true,
    ));
    code.push_str("/// Outputs of `register` with `preprocessMri`.\n");
    code.push_str(&emit_output_specs(
        "PREPROCESS_OUTPUTS",
        &register_preproc,
        true,
    ));
    code.push_str("/// Outputs of `register` with both cleanslide and `preprocessMri`.\n");
    code.push_str(&emit_output_specs(
        "CLEANSLIDE_PREPROCESS_OUTPUTS",
        &register_both,
        true,
    ));
    code.push_str("/// Outputs of `preprocess-mri`.\n");
    code.push_str(&emit_output_specs(
        "PREPROCESS_MRI_OUTPUTS",
        &preproc_only,
        true,
    ));
    code.push_str("/// Stage names take priority over their 0.1.0 aliases when both exist.\npub const RENAMED: &[(&str, &str)] = &[\n");
    for (from, to) in &renamed {
        code.push_str(&format!("    ({from:?}, {to:?}),\n"));
    }
    code.push_str("];\n");
    code.push_str(&format!(
        "/// Progress of a register job once cleanslide has cleaned the slide.\npub const CLEANED_PROGRESS: f64 = {cleaned:?};\n"
    ));
    code.push_str(&format!(
        "/// Progress of a register job once the MRI is prepared, without cleanslide.\npub const PREPARED_PROGRESS: f64 = {prepared:?};\n"
    ));
    code.push_str(&format!(
        "/// Progress of a register job once the MRI is prepared, after cleanslide.\npub const CLEANED_PREPARED_PROGRESS: f64 = {cleaned_prepared:?};\n"
    ));
    code.push_str("/// `preprocess-mri` stages (`    PREFIX: stage` under `--verbose`) and their progress.\npub const PREPROCESS_STAGES: &[(&str, f64)] = &[\n");
    for pair in preproc_stages {
        let items = pair.as_arr();
        code.push_str(&format!(
            "    ({:?}, {:?}),\n",
            items[0].as_str(),
            items[1].as_f64()
        ));
    }
    code.push_str("];\n");
    fs::write(out_dir.join("histo2mri_spec.rs"), code).expect("write histo2mri_spec.rs");
}

fn gen_relion(manifest_dir: &Path, out_dir: &Path) {
    let spec_path = manifest_dir.join("../../packages/cryo-em/src/commands.json");
    println!("cargo:rerun-if-changed={}", spec_path.display());
    let spec = parse_json(&spec_path);

    let id = spec.get("tool").as_str();
    let label = spec.get("label").as_str();
    let image = spec.get("image").as_str();

    let mut code = String::new();
    code.push_str(&format!("/// Tool id.\npub const ID: &str = {id:?};\n"));
    code.push_str(&format!(
        "/// Tool display label.\npub const LABEL: &str = {label:?};\n"
    ));
    code.push_str(&format!(
        "/// The Neurodesk RELION image (from packages/cryo-em/src/commands.json).\npub const IMAGE: &str = {image:?};\n"
    ));
    fs::write(out_dir.join("relion_spec.rs"), code).expect("write relion_spec.rs");
}

fn main() {
    let manifest_dir_str = env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR");
    let out_dir_str = env::var("OUT_DIR").expect("OUT_DIR");
    let manifest_dir = Path::new(&manifest_dir_str);
    let out_dir = Path::new(&out_dir_str);

    gen_origins(manifest_dir, out_dir);
    gen_nesvor(manifest_dir, out_dir);
    gen_sct(manifest_dir, out_dir);
    gen_histo2mri(manifest_dir, out_dir);
    gen_relion(manifest_dir, out_dir);
}
