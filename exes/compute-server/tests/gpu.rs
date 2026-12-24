//! Jobs with and without an NVIDIA GPU, run through the real runners with
//! stand-ins for `nesvor`, `python3`, `docker` and `nvidia-smi` on `PATH`.
#![cfg(unix)]

use std::os::unix::fs::PermissionsExt;
use std::sync::OnceLock;
use std::time::Duration;

use compute_server::api::new_job_id;
use compute_server::config::{RunnerKind, ServeConfig};
use compute_server::detect;
use compute_server::server::{self, Running};
use reqwest::multipart::{Form, Part};
use reqwest::StatusCode;
use serde_json::{json, Value};

const CODE: &str = "test-code";

/// NeSVoR 0.5.0's file writing: the volume first, then the JSON record, which
/// raises when the device is the CPU (`nesvor/cli/io.py`).
const NESVOR: &str = r#"#!/bin/sh
volume= record= device=0
while [ $# -gt 0 ]; do
  case "$1" in
    --output-volume) volume=$2; shift ;;
    --output-json) record=$2; shift ;;
    --device) device=$2; shift ;;
  esac
  shift
done
echo volume > "$volume"
[ -n "$record" ] || exit 0
if [ "$device" = -1 ]; then
  echo "ValueError: invalid literal for int() with base 10: 'cpu'" >&2
  exit 1
fi
echo '{}' > "$record"
"#;

/// `python3 -c CODE ARGS…`, with which a CPU job enters NeSVoR.
const PYTHON: &str = "#!/bin/sh\nshift 2\nexec nesvor \"$@\"\n";

/// Docker without the NVIDIA Container Toolkit: `info` lists no NVIDIA runtime
/// and `--gpus` fails. Every image is present; an SCT job writes its result.
const DOCKER: &str = r#"#!/bin/sh
case "$1" in
  info) echo ' Runtimes: io.containerd.runc.v2 runc'; exit ;;
  image) exit ;;
esac
for word; do
  case "$word" in
    --gpus) exit 125 ;;
    *:/job) job=${word%:/job} ;;
  esac
done
echo 'MEAN(area)' > "$job/out/morphometry.csv"
"#;

/// Puts the stand-ins first on `PATH`; every test calls this before it starts
/// a server, so nothing reads the environment while it changes.
fn stand_ins() {
    static DIR: OnceLock<tempfile::TempDir> = OnceLock::new();
    DIR.get_or_init(|| {
        let dir = tempfile::tempdir().expect("temp dir");
        for (name, script) in [
            ("nesvor", NESVOR),
            ("python3", PYTHON),
            ("docker", DOCKER),
            ("nvidia-smi", "#!/bin/sh\necho 'Test GPU'\n"),
        ] {
            let path = dir.path().join(name);
            std::fs::write(&path, script).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let path = std::env::var("PATH").unwrap_or_default();
        std::env::set_var("PATH", format!("{}:{path}", dir.path().display()));
        dir
    });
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

#[tokio::test]
async fn nesvor_succeeds_on_the_cpu_without_its_json_record() {
    let data = tempfile::tempdir().unwrap();
    let server = Server::start(data.path(), |config| {
        config.runner = RunnerKind::Native;
        config.cpu = true;
    })
    .await;
    let job = server.run(&nesvor(), "stack-0").await;
    assert_eq!(job["status"], "succeeded", "{job}");
    assert_eq!(outputs(&job), ["volume.nii.gz", "log.txt"]);
    server.running.shutdown().await;
}

#[tokio::test]
async fn nesvor_keeps_its_json_record_on_the_gpu() {
    let data = tempfile::tempdir().unwrap();
    let server = Server::start(data.path(), |config| {
        config.runner = RunnerKind::Native;
        config.gpu.available = true;
    })
    .await;
    let job = server.run(&nesvor(), "stack-0").await;
    assert_eq!(job["status"], "succeeded", "{job}");
    assert_eq!(outputs(&job), ["volume.nii.gz", "result.json", "log.txt"]);
    server.running.shutdown().await;
}

#[tokio::test]
async fn without_a_gpu_only_tools_that_need_one_are_refused() {
    let data = tempfile::tempdir().unwrap();
    let server = Server::start(data.path(), |config| config.runner = RunnerKind::Docker).await;

    let (status, body) = server.submit(&nesvor(), "stack-0", "a").await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(body["error"]["code"], "runner-unavailable");
    let message = body["error"]["message"].as_str().unwrap();
    for part in ["NeSVoR needs an NVIDIA GPU", "none was detected", "--cpu"] {
        assert!(message.contains(part), "{message}");
    }
    assert_eq!(server.get("/jobs").await["jobs"], json!([]));
    let left = std::fs::read_dir(data.path().join("jobs")).unwrap().count();
    assert_eq!(left, 0, "a refused upload is removed");

    let sct = json!({ "tool": "sct", "command": "process_segmentation", "cord": "cord" });
    let job = server.run(&sct, "cord").await;
    assert_eq!(job["status"], "succeeded", "{job}");
    let histo = json!({ "tool": "histo2mri", "command": "preprocess-mri", "options": {} });
    let (status, body) = server.submit(&histo, "mri", "b").await;
    assert_eq!(status, StatusCode::ACCEPTED, "{body}");
    server.running.shutdown().await;
}

#[tokio::test]
async fn a_gpu_that_docker_cannot_pass_on_is_not_used() {
    stand_ins();
    let gpu = detect::gpu_for(RunnerKind::Docker, &["image"]).await;
    assert!(gpu.blocked_by_docker && !gpu.available, "{gpu:?}");
    let native = detect::gpu_for(RunnerKind::Native, &[]).await;
    assert!(native.available && !native.blocked_by_docker, "{native:?}");

    let data = tempfile::tempdir().unwrap();
    let server = Server::start(data.path(), |config| {
        config.runner = RunnerKind::Docker;
        config.gpu = gpu;
    })
    .await;
    assert_eq!(
        server.get("/info").await["gpu"],
        json!({ "available": false, "name": "Test GPU" })
    );
    let (status, body) = server.submit(&nesvor(), "stack-0", "a").await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    let message = body["error"]["message"].as_str().unwrap();
    assert!(message.contains("NVIDIA Container Toolkit"), "{message}");
    let sct = json!({ "tool": "sct", "command": "process_segmentation", "cord": "cord" });
    assert_eq!(server.run(&sct, "cord").await["status"], "succeeded");
    server.running.shutdown().await;
}

#[tokio::test]
async fn an_accepted_key_still_returns_its_job_after_the_gpu_is_gone() {
    let data = tempfile::tempdir().unwrap();
    let mut server = Server::start(data.path(), |config| {
        config.runner = RunnerKind::Native;
        config.gpu.available = true;
    })
    .await;
    let (status, accepted) = server.submit(&nesvor(), "stack-0", "key").await;
    assert_eq!(status, StatusCode::ACCEPTED);
    let token = server.token.clone();
    server.running.shutdown().await;

    server = Server::start(data.path(), |config| config.runner = RunnerKind::Native).await;
    server.token = token;
    let (status, retried) = server.submit(&nesvor(), "stack-0", "key").await;
    assert_eq!(status, StatusCode::ACCEPTED, "{retried}");
    assert_eq!(retried["id"], accepted["id"]);
    let (status, _) = server.submit(&nesvor(), "stack-0", "new").await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    server.running.shutdown().await;
}
