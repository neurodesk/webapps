//! Jobs with and without an NVIDIA GPU, run through the real runners with
//! stand-ins for `nesvor`, `docker` and `nvidia-smi` on `PATH`, and what the
//! binary's `doctor` and `pull` make of them.
#![cfg(unix)]

use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::sync::OnceLock;
use std::time::Duration;

use compute_server::api::new_job_id;
use compute_server::config::{RunnerKind, ServeConfig};
use compute_server::detect;
use compute_server::gpu::{Gpu, GpuState};
use compute_server::server::{self, Running};
use reqwest::multipart::{Form, Part};
use reqwest::StatusCode;
use serde_json::{json, Value};

const CODE: &str = "test-code";

/// NeSVoR 0.5.0 on a GPU, as far as its files go.
const NESVOR: &str = r#"#!/bin/sh
while [ $# -gt 0 ]; do
  case "$1" in
    --output-volume) echo volume > "$2" ;;
    --output-json) echo '{}' > "$2" ;;
  esac
  shift
done
"#;

/// NeSVoR 0.5.0 on the CPU, a Python package with its three traps: importing
/// the command line logs a warning before the logger is set up, which leaves
/// `logging.basicConfig` without effect (`nesvor/inr/models.py`); training rows
/// start with a `timedelta` (`nesvor/inr/train.py`); and writing the JSON
/// record raises after the volume is written (`nesvor/cli/io.py`).
const PACKAGE: [(&str, &str); 4] = [
    ("nesvor/__init__.py", ""),
    (
        "nesvor/utils/__init__.py",
        r#"import logging, sys
def setup_logger(filename, verbose):
    level = logging.INFO if verbose == 1 else logging.WARNING
    logging.basicConfig(stream=sys.stderr, level=level, datefmt="%Y-%m-%d %H:%M:%S",
                        format="%(asctime)s [%(levelname)s] %(message)s")
"#,
    ),
    ("nesvor/cli/__init__.py", ""),
    (
        "nesvor/cli/main.py",
        r#"import datetime, logging, sys
from nesvor.utils import setup_logger
logging.warning("Fail to load tinycudann. Will use pytorch implementation.")
def main():
    arguments = sys.argv[1:]
    assert arguments[0] == "reconstruct", arguments
    setup_logger(None, 1)
    assert arguments[arguments.index("--device") + 1] == "-1", arguments
    logging.info("NeSVoR training starts.")
    for seconds in (86399, 86400):
        logging.info("%12s%13d%13d", datetime.timedelta(seconds=seconds), 2, 3000)
    open(arguments[arguments.index("--output-volume") + 1], "w").write("volume")
    if "--output-json" in arguments:
        raise ValueError("invalid literal for int() with base 10: 'cpu'")
"#,
    ),
];

/// Docker for images named after what they show. `info` always lists an NVIDIA
/// runtime, which proves nothing. `works` passes the GPU on, `refused` never,
/// `repaired:FILE` once FILE exists, `later` only to the test container, and so
/// does the pinned histo2mri image to none; `bare` has no nvidia-smi, `slow`
/// takes too long and `absent` is not there.
const DOCKER: &str = r#"#!/bin/sh
[ -z "$DOCKER_CALLS" ] || echo "$*" >> "$DOCKER_CALLS"
case "$1" in
  info) printf ' Runtimes: io.containerd.runc.v2 nvidia runc\n Name: elsewhere\n'; exit ;;
  image) [ "$3" != absent ]; exit ;;
  pull) exit ;;
esac
gpus= smi= image=
for word; do
  case "$word" in
    --gpus) gpus=yes ;;
    nvidia-smi) smi=yes ;;
    *:/job) out=${word%:/job}/out ;;
    works|refused|repaired:*|later|bare|slow|vnmd/*) image=$word ;;
  esac
done
refuse() {
  echo 'docker: Error response from daemon: could not select device driver "" with capabilities: [[gpu]].' >&2
  exit 125
}
case "$gpus$image" in
  yesrefused|yesvnmd/histo2mri*) refuse ;;
  yesrepaired:*) [ -e "${image#repaired:}" ] || refuse ;;
  yeslater) [ -n "$smi" ] || refuse ;;
esac
if [ -n "$smi" ]; then
  case "$image" in
    bare) echo 'docker: Error response from daemon: exec: "nvidia-smi": executable file not found in $PATH.' >&2; exit 127 ;;
    slow) exec sleep 20 ;;
  esac
  echo 'Container GPU'
  exit
fi
case "$image" in
  vnmd/spinalcordtoolbox*) echo 'MEAN(area)' > "$out/morphometry.csv" ;;
  vnmd/histo2mri*) for name in preproc_T1w.nii.gz brain_mask.nii.gz preproc_T1w.json qc_00_mri_preproc.png; do echo x > "$out/$name"; done ;;
  *) echo volume > "$out/volume.nii.gz" ;;
esac
"#;

/// Puts the stand-ins first on `PATH`, and the package where Python finds it;
/// every test calls this before it starts a server, so nothing reads the
/// environment while it changes.
fn stand_ins() -> &'static Path {
    static DIR: OnceLock<tempfile::TempDir> = OnceLock::new();
    DIR.get_or_init(|| {
        let dir = tempfile::tempdir().expect("temp dir");
        for (name, script) in [
            ("nesvor", NESVOR),
            ("docker", DOCKER),
            ("nvidia-smi", "#!/bin/sh\necho 'Test GPU'\n"),
        ] {
            let path = dir.path().join(name);
            std::fs::write(&path, script).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        for (name, text) in PACKAGE {
            let path = dir.path().join("python").join(name);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        }
        let path = std::env::var("PATH").unwrap_or_default();
        std::env::set_var("PATH", format!("{}:{path}", dir.path().display()));
        std::env::set_var("PYTHONPATH", dir.path().join("python"));
        dir
    })
    .path()
}

struct Server {
    running: Running,
    client: reqwest::Client,
    token: String,
}

impl Server {
    async fn start(data_dir: &std::path::Path, configure: impl FnOnce(&mut ServeConfig)) -> Server {
        stand_ins();
        let mut config = ServeConfig::simulated(data_dir.to_path_buf(), CODE);
        configure(&mut config);
        let running = server::start(config).await.expect("server starts");
        let client = reqwest::Client::new();
        let paired: Value = client
            .post(format!("{}/api/v1/pair", running.base_url("http")))
            .json(&json!({ "code": CODE }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        Server {
            token: paired["token"].as_str().unwrap().to_owned(),
            running,
            client,
        }
    }

    fn url(&self, path: &str) -> String {
        format!("{}/api/v1{path}", self.running.base_url("http"))
    }

    async fn submit(&self, spec: &Value, part: &str, key: &str) -> (StatusCode, Value) {
        let mut nifti = vec![0u8; 352];
        nifti[0..4].copy_from_slice(&348i32.to_le_bytes());
        nifti[344..348].copy_from_slice(b"n+1\0");
        let form = Form::new()
            .part("spec", Part::text(spec.to_string()))
            .part(part.to_string(), Part::bytes(nifti).file_name("upload"));
        let response = self
            .client
            .post(self.url("/jobs"))
            .bearer_auth(&self.token)
            .header("Idempotency-Key", key)
            .multipart(form)
            .send()
            .await
            .unwrap();
        (response.status(), response.json().await.unwrap())
    }

    async fn get(&self, path: &str) -> Value {
        let request = self.client.get(self.url(path)).bearer_auth(&self.token);
        request.send().await.unwrap().json().await.unwrap()
    }

    async fn text(&self, job: &Value, path: &str) -> String {
        let path = format!("/jobs/{}/{path}", job["id"].as_str().unwrap());
        let request = self.client.get(self.url(&path)).bearer_auth(&self.token);
        request.send().await.unwrap().text().await.unwrap()
    }

    /// Submits a job that must be accepted and waits for its end.
    async fn run(&self, spec: &Value, part: &str) -> Value {
        let (status, body) = self.submit(spec, part, &new_job_id()).await;
        assert_eq!(status, StatusCode::ACCEPTED, "{body}");
        let id = body["id"].as_str().unwrap();
        for _ in 0..500 {
            let job = self.get(&format!("/jobs/{id}")).await;
            if !job["finishedAt"].is_null() {
                return job;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("job {id} did not end");
    }
}

fn nesvor() -> Value {
    json!({
        "tool": "nesvor",
        "command": "reconstruct",
        "stacks": [{ "file": "stack-0", "thickness": 3.0 }],
    })
}

fn outputs(job: &Value) -> Vec<&str> {
    job["outputs"]
        .as_array()
        .unwrap()
        .iter()
        .map(|output| output["name"].as_str().unwrap())
        .collect()
}

fn histo2mri() -> Value {
    json!({ "tool": "histo2mri", "command": "preprocess-mri", "options": {} })
}

fn sct() -> Value {
    json!({ "tool": "sct", "command": "process_segmentation", "cord": "cord" })
}

/// A server that runs its jobs with Docker in `image`.
async fn docker(data: &Path, image: &str, gpu: Gpu) -> Server {
    Server::start(data, |config| {
        config.runner = RunnerKind::Docker;
        config.image = image.to_string();
        config.gpu = gpu.into();
    })
    .await
}

fn gpu(image: &str) -> Gpu {
    Gpu::new(RunnerKind::Docker, vec![image.to_string()])
}

const REFUSAL: &str = "could not select device driver \"\" with capabilities: [[gpu]]";

fn assert_refused(status: StatusCode, body: &Value, parts: &[&str]) {
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{body}");
    assert_eq!(body["error"]["code"], "runner-unavailable");
    let message = body["error"]["message"].as_str().unwrap();
    for part in ["NeSVoR needs an NVIDIA GPU", "--cpu"].iter().chain(parts) {
        assert!(message.contains(part), "{message}");
    }
}

#[tokio::test]
async fn nesvor_reports_progress_and_succeeds_on_the_cpu_without_its_json_record() {
    let data = tempfile::tempdir().unwrap();
    let server = Server::start(data.path(), |config| {
        config.runner = RunnerKind::Native;
        config.cpu = true;
    })
    .await;
    let job = server.run(&nesvor(), "stack-0").await;
    assert_eq!(job["status"], "succeeded", "{job}");
    assert_eq!(outputs(&job), ["volume.nii.gz", "log.txt"]);
    let log = server.text(&job, "outputs/log.txt").await;
    for line in ["[INFO] NeSVoR training starts.", "1 day, 0:00:00"] {
        assert!(log.contains(line), "{log}");
    }
    assert_eq!(job["stage"], "Reconstruction", "{log}");
    server.running.shutdown().await;
}

#[tokio::test]
async fn nesvor_keeps_its_json_record_on_the_gpu() {
    let data = tempfile::tempdir().unwrap();
    let server = Server::start(data.path(), |config| {
        config.runner = RunnerKind::Native;
        config.gpu = Gpu::new(RunnerKind::Native, Vec::new()).into();
    })
    .await;
    assert_eq!(
        server.get("/info").await["gpu"],
        json!({ "available": true, "name": "Test GPU" })
    );
    let job = server.run(&nesvor(), "stack-0").await;
    assert_eq!(job["status"], "succeeded", "{job}");
    assert_eq!(outputs(&job), ["volume.nii.gz", "result.json", "log.txt"]);
    server.running.shutdown().await;
}

#[tokio::test]
async fn without_a_gpu_only_tools_that_need_one_are_refused() {
    let data = tempfile::tempdir().unwrap();
    let missing = Gpu::fixed(GpuState::Missing("nvidia-smi is not installed".into()));
    let server = docker(data.path(), "works", missing).await;

    let (status, body) = server.submit(&nesvor(), "stack-0", "a").await;
    assert_refused(
        status,
        &body,
        &["No NVIDIA GPU was detected (nvidia-smi is not installed)"],
    );
    assert_eq!(server.get("/jobs").await["jobs"], json!([]));
    let left = std::fs::read_dir(data.path().join("jobs")).unwrap().count();
    assert_eq!(left, 0, "a refused upload is removed");

    for (spec, part) in [(sct(), "cord"), (histo2mri(), "mri")] {
        let job = server.run(&spec, part).await;
        assert_eq!(job["status"], "succeeded", "{job}");
    }
    server.running.shutdown().await;
}

#[tokio::test]
async fn a_test_container_decides_whether_docker_can_use_the_gpu() {
    stand_ins();
    let find = |images: &'static [&'static str], seconds| async move {
        let images: Vec<String> = images.iter().map(|image| image.to_string()).collect();
        let limit = Duration::from_secs(seconds);
        detect::gpu_for(RunnerKind::Docker, &images, limit).await
    };
    // Absent images are skipped; the name is the one the container sees.
    let works = find(&["absent", "works"], 30).await;
    assert_eq!(works.state, GpuState::Works);
    assert_eq!(works.name.as_deref(), Some("Container GPU"));

    let refused = find(&["refused", "works"], 30).await;
    assert_eq!(refused.state, GpuState::Refused(REFUSAL.into()));
    assert_eq!(refused.name.as_deref(), Some("Test GPU"));

    for (image, seconds, reason) in [
        (&["bare"], 30, "executable file not found"),
        (&["slow"], 1, "timed out"),
        (&["absent"], 30, "no image"),
    ] {
        let unknown = find(image, seconds).await;
        assert!(unknown.offered() && unknown.problem().is_none());
        let GpuState::Unknown(why) = unknown.state else {
            panic!("{image:?}: {unknown:?}");
        };
        assert!(why.contains(reason), "{why}");
    }
}

#[tokio::test]
async fn jobs_get_a_gpu_that_works_or_is_not_confirmed() {
    for image in ["works", "bare"] {
        let data = tempfile::tempdir().unwrap();
        let server = docker(data.path(), image, gpu(image)).await;
        assert_eq!(server.get("/info").await["gpu"]["available"], true);
        let job = server.run(&nesvor(), "stack-0").await;
        assert_eq!(job["status"], "succeeded", "{image}: {job}");
        server.running.shutdown().await;
    }
}

#[tokio::test]
async fn a_refusal_quotes_docker_and_ends_without_a_restart_once_docker_is_repaired() {
    let data = tempfile::tempdir().unwrap();
    let marker = data.path().join("toolkit");
    let image = format!("repaired:{}", marker.display());
    let server = docker(
        data.path(),
        &image,
        gpu(&image).recheck_after(Duration::from_secs(2)),
    )
    .await;
    assert_eq!(
        server.get("/info").await["gpu"],
        json!({ "available": false, "name": "Test GPU" })
    );
    let refusal = [REFUSAL, "NVIDIA Container Toolkit"];
    let (status, body) = server.submit(&nesvor(), "stack-0", "a").await;
    assert_refused(status, &body, &refusal);
    assert_eq!(server.run(&sct(), "cord").await["status"], "succeeded");

    std::fs::write(&marker, "").unwrap();
    tokio::time::sleep(Duration::from_millis(2100)).await;
    let job = server.run(&nesvor(), "stack-0").await;
    assert_eq!(job["status"], "succeeded", "{job}");
    assert_eq!(
        server.get("/info").await["gpu"],
        json!({ "available": true, "name": "Container GPU" })
    );
    server.running.shutdown().await;
}

#[tokio::test]
async fn a_recent_refusal_stands_without_another_container() {
    let data = tempfile::tempdir().unwrap();
    let marker = data.path().join("toolkit");
    let image = format!("repaired:{}", marker.display());
    let server = docker(
        data.path(),
        &image,
        gpu(&image).recheck_after(Duration::from_secs(600)),
    )
    .await;
    std::fs::write(&marker, "").unwrap();
    let (status, body) = server.submit(&nesvor(), "stack-0", "a").await;
    assert_refused(status, &body, &[REFUSAL]);
    server.running.shutdown().await;
}

#[tokio::test]
async fn a_gpu_that_docker_refuses_to_an_accepted_job_gives_the_same_message() {
    let data = tempfile::tempdir().unwrap();
    let server = docker(data.path(), "later", gpu("later")).await;
    let job = server.run(&nesvor(), "stack-0").await;
    assert_eq!(job["status"], "failed", "{job}");
    assert_refused(StatusCode::SERVICE_UNAVAILABLE, &job, &[REFUSAL]);
    assert_eq!(server.get("/info").await["gpu"]["available"], false);
    server.running.shutdown().await;
}

#[tokio::test]
async fn an_optional_gpu_that_docker_refuses_is_left_out_and_the_job_runs() {
    let data = tempfile::tempdir().unwrap();
    let unknown = Gpu::fixed(GpuState::Unknown("not checked yet".into()));
    let server = docker(data.path(), "works", unknown).await;
    let job = server.run(&histo2mri(), "mri").await;
    assert_eq!(job["status"], "succeeded", "{job}");
    let log = server.text(&job, "outputs/log.txt").await;
    for part in [REFUSAL, "running on the CPU"] {
        assert!(log.contains(part), "{log}");
    }
    server.running.shutdown().await;
}

#[tokio::test]
async fn an_accepted_key_still_returns_its_job_after_the_gpu_is_gone() {
    let data = tempfile::tempdir().unwrap();
    let mut server = Server::start(data.path(), |config| {
        config.runner = RunnerKind::Native;
        config.gpu = Gpu::fixed(GpuState::Works).into();
    })
    .await;
    let (status, accepted) = server.submit(&nesvor(), "stack-0", "key").await;
    assert_eq!(status, StatusCode::ACCEPTED);
    let token = server.token.clone();
    server.running.shutdown().await;

    server = Server::start(data.path(), |config| {
        config.runner = RunnerKind::Native;
        config.gpu = Gpu::fixed(GpuState::Missing("gone".into())).into();
    })
    .await;
    server.token = token;
    let (status, retried) = server.submit(&nesvor(), "stack-0", "key").await;
    assert_eq!(status, StatusCode::ACCEPTED, "{retried}");
    assert_eq!(retried["id"], accepted["id"]);
    let (status, _) = server.submit(&nesvor(), "stack-0", "new").await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    server.running.shutdown().await;
}

const SLURM: &str = r#"{
  "apptainer": "/usr/bin/apptainer",
  "image": { "path": "/nonexistent/relion.sif" },
  "scratch": "$TMPDIR",
  "profiles": { "gpu": { "partition": "gpu", "cpus": 24, "gpus": 1, "memory": "128G", "time": "24:00:00" } }
}"#;

/// Runs the binary with the stand-ins; returns its exit code and output.
fn run(arguments: &[&str], environment: &[(&str, &str)]) -> (Option<i32>, String) {
    let data = tempfile::tempdir().unwrap();
    let path = std::env::var("PATH").unwrap_or_default();
    let output = std::process::Command::new(env!("CARGO_BIN_EXE_neurodesk-compute"))
        .args(arguments)
        .arg("--data-dir")
        .arg(data.path())
        .env("PATH", format!("{}:{path}", stand_ins().display()))
        .envs(environment.iter().copied())
        .output()
        .unwrap();
    let text = [output.stdout, output.stderr].concat();
    (output.status.code(), String::from_utf8(text).unwrap())
}

#[test]
fn doctor_exits_with_0_only_when_serve_would_start_with_a_tool_that_is_ready() {
    let package = stand_ins().join("python").display().to_string();
    let doctor = |arguments: &[&str], python: &str, code: i32, parts: &[&str]| {
        let arguments = [&["doctor", "--runner"], arguments].concat();
        let (status, text) = run(&arguments, &[("PYTHONPATH", python)]);
        assert_eq!(status, Some(code), "{arguments:?}\n{text}");
        for part in parts {
            assert!(text.contains(part), "{arguments:?} lacks {part}\n{text}");
        }
    };
    let ready = "[ok] NeSVoR (nesvor): ready; runs on ";
    doctor(
        &["docker", "--image", "works"],
        "",
        0,
        &[ready, "Container GPU"],
    );
    doctor(
        &["docker", "--image", "refused"],
        "",
        0,
        &[
            "[--] GPU in Docker containers",
            REFUSAL,
            "[--] NeSVoR (nesvor): not ready; Docker cannot pass",
            "[ok] Spinal Cord Toolbox",
        ],
    );
    doctor(
        &["docker", "--image", "bare"],
        "",
        0,
        &[
            "[??] GPU in Docker containers: not confirmed",
            "is tried on the GPU",
        ],
    );
    doctor(&["simulate"], "", 0, &["simulated"]);

    // What serve refuses.
    let refuses = "serve refuses these flags";
    let parallel = ["docker", "--parallel", "2"];
    doctor(&parallel, "", 1, &["require --parallel 1", refuses]);
    doctor(&["slurm"], "", 1, &["requires --single-owner", refuses]);
    doctor(
        &["slurm", "--single-owner", "--listen", "127.0.0.1:0"],
        "",
        1,
        &["requires --slurm-config", refuses],
    );
    let directory = tempfile::tempdir().unwrap();
    let slurm = directory.path().join("slurm.json");
    std::fs::write(&slurm, SLURM).unwrap();
    let mut slurm = vec!["slurm", "--slurm-config", slurm.to_str().unwrap()];
    slurm.extend(["--single-owner", "--listen", "127.0.0.1:0"]);
    // Settings that serve accepts, on a host without this cluster's image.
    doctor(
        &slurm,
        "",
        1,
        &["[--] runner: ", "RELION (relion): not ready"],
    );
    let certificate = [
        "docker",
        "--tls-cert",
        "/none.pem",
        "--tls-key",
        "/none.pem",
    ];
    doctor(&certificate, "", 1, &["cannot use certificate", refuses]);

    // A CPU job outside a container starts python3, whose NeSVoR counts.
    let cpu = ["native", "--cpu"];
    doctor(&cpu, &package, 0, &["[ok] NeSVoR in python3", ready]);
    doctor(
        &cpu,
        "",
        1,
        &["cannot import NeSVoR (ModuleNotFoundError", "/bin/activate"],
    );
}

#[test]
fn pull_only_pulls() {
    let directory = tempfile::tempdir().unwrap();
    let calls = directory.path().join("calls");
    let arguments = ["pull", "--runner", "docker", "--image", "works"];
    let (status, text) = run(&arguments, &[("DOCKER_CALLS", calls.to_str().unwrap())]);
    assert_eq!(status, Some(0), "{text}");
    assert_eq!(std::fs::read_to_string(calls).unwrap(), "pull works\n");
}
