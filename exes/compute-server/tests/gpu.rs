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
use compute_server::runner::apptainer::{self, Start};
use compute_server::server::{self, Running};
use compute_server::tools;
use reqwest::multipart::{Form, Part};
use reqwest::StatusCode;
use serde_json::{json, Value};

const CODE: &str = "test-code";

/// NeSVoR 0.5.0 on a GPU, as far as its files go: asked for its JSON record, it
/// fails after it has written the volume, because it cannot serialize the torch
/// dtype among its arguments (`nesvor/cli/io.py`).
const NESVOR: &str = r#"#!/bin/sh
record=
while [ $# -gt 0 ]; do
  case "$1" in
    --output-volume) echo volume > "$2" ;;
    --output-json) record=$2 ;;
  esac
  shift
done
[ -z "$record" ] || {
  : > "$record"
  echo 'TypeError: Object of type dtype is not JSON serializable' >&2
  exit 1
}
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
/// runtime, which proves nothing. `works` gets the GPU, `refused` never,
/// `repaired:FILE` once FILE exists and `later` only as a test container.
/// `hook` never gets it either, with the error of an NVIDIA toolkit in `cdi` mode.
/// The pinned histo2mri image gets it from this old driver, and cannot use it,
/// unless its need for a newer one is passed on. `bare` has no nvidia-smi, `slow` takes too
/// long to start and `unanswered` to be looked up, `taken` meets a container
/// left behind and `absent` is not there. Removed containers are listed in
/// `removed`. NeSVoR fails in every image when it is asked for its JSON record.
const DOCKER: &str = r#"#!/bin/sh
[ -z "$DOCKER_CALLS" ] || echo "$*" >> "$DOCKER_CALLS"
case "$1" in
  info) printf ' Runtimes: io.containerd.runc.v2 nvidia runc\n Name: elsewhere\n'; exit ;;
  image) [ "$3" != unanswered ] || exec sleep 20; [ "$3" != absent ]; exit ;;
  rm) echo "$3" >> "$(dirname "$0")/removed"; exit ;;
  pull|container) exit ;;
esac
gpus= smi= py= image= name= last= record= cuda= job= cache=
for word; do
  [ "$last" != --name ] || name=$word
  last=$word
  case "$word" in
    --gpus) gpus=yes ;;
    nvidia-smi) smi=yes ;;
    /opt/histo2mri/venv/bin/python) py=yes ;;
    NVIDIA_REQUIRE_CUDA=*) cuda=${word#*=} ;;
    *:/job) job=${word%:/job}; out=$job/out ;;
    *:/cuda-cache) cache=${word%:/cuda-cache} ;;
    --output-json) record=yes ;;
    works|refused|hook|repaired:*|later|bare|slow|taken|vnmd/*) image=$word ;;
  esac
done
[ -z "$job" ] || [ ! -d "$job" ] || printf '%s\n' "$@" > "$job/docker-args"
refuse() {
  echo 'docker: Error response from daemon: could not select device driver "" with capabilities: [[gpu]].' >&2
  exit 125
}
case "$gpus$image" in
  yesrefused) refuse ;;
  yesvnmd/histo2mri*)
    [ "$cuda" != 'cuda>=13.0' ] || { cat >&2 <<'END'
docker: Error response from daemon: failed to create task for container: failed to create shim task: OCI runtime create failed: runc create failed: unable to start container process: error during container init: error running prestart hook #0: exit status 1, stdout: , stderr: Auto-detected mode as 'legacy'
nvidia-container-cli: requirement error: unsatisfied condition: cuda>=13.0, please update your driver to a newer version, or use an earlier cuda container

Run 'docker run --help' for more information
END
    exit 125; } ;;
  yeshook)
    cat >&2 <<'END'
docker: Error response from daemon: failed to create task for container: failed to create shim task: OCI runtime create failed: runc create failed: unable to start container process: error during container init: error running prestart hook #0: exit status 1, stdout: , stderr: Using requested mode 'cdi'
invoking the NVIDIA Container Runtime Hook directly (e.g. specifying the docker --gpus flag) is not supported. Please use the NVIDIA Container Runtime (e.g. specify the --runtime=nvidia flag) instead.

Run 'docker run --help' for more information
END
    exit 125 ;;
  yesrepaired:*) [ -e "${image#repaired:}" ] || refuse ;;
  yeslater) [ -n "$smi" ] || refuse ;;
esac
if [ -n "$py" ]; then
  echo 'NEURODESK_TORCH_CUDA=available'
  echo 'NEURODESK_TORCH_DEVICE=Container GPU'
  exit
fi
if [ -n "$smi" ]; then
  case "$image" in
    bare) echo 'docker: Error response from daemon: exec: "nvidia-smi": executable file not found in $PATH.' >&2; exit 127 ;;
    slow) exec sleep 20 ;;
    taken) echo "docker: Error response from daemon: Conflict. The container name \"/$name\" is already in use by container \"7f\"." >&2; exit 125 ;;
  esac
  echo 'Container GPU'
  exit
fi
case "$image" in
  vnmd/spinalcordtoolbox*) echo 'MEAN(area)' > "$out/morphometry.csv" ;;
  vnmd/histo2mri*) for name in preproc_T1w.nii.gz brain_mask.nii.gz preproc_T1w.json qc_00_mri_preproc.png; do echo x > "$out/$name"; done ;;
  *) if [ -n "$cache" ] && [ -d "$cache" ]; then
       if [ -f "$cache/cached" ]; then echo hit > "$job/cache-status"; else echo miss > "$job/cache-status"; echo compiled > "$cache/cached"; fi
     fi
    echo volume > "$out/volume.nii.gz"
    [ -z "$record" ] || { echo 'TypeError: Object of type dtype is not JSON serializable' >&2; exit 1; } ;;
esac
"#;

/// Apptainer for images named after what they show. `refused` never starts, as
/// inside another container, and `hangs` does not end; the others run anything
/// but `true` as a job.
const APPTAINER: &str = r#"#!/bin/sh
if [ "$1" = pull ]; then
  : > "$2"
  exit
fi
[ "$1 $2" = 'exec --containall' ] || exit 9
all_args="$*"
while [ "$1" = "${1%.simg}" ]; do
  case "$1" in *:/job) job=${1%:/job}; out=$job/out ;; esac
  shift
done
case "$(basename "$1")" in
  refused.simg)
    echo 'INFO:    Converting SIF file to temporary sandbox...' >&2
    printf '\033[31mFATAL:  \033[0m container creation failed: %s\n\033[0m\n' 'mount proc->/proc error: operation not permitted' >&2
    printf '\033[34mINFO:   \033[0m Cleaning up image...\n' >&2
    exit 255 ;;
  setuid-refused.simg)
    printf '\033[31mFATAL:  \033[0m %s\n' 'configuration disallows users from mounting SIF squashFS partition in setuid mode, try --userns' >&2
    exit 255 ;;
  staging-full.simg)
    echo "FATAL:   while extracting image: write $APPTAINER_TMPDIR/archive-42: no space left on device" >&2
    exit 255 ;;
  tool-extract-full.simg)
    echo 'FATAL: extract command failed: no space left on device' >&2
    exit 1 ;;
  tool-archive-full.simg)
    echo 'FATAL: write /job/out/archive-123: no space left on device' >&2
    exit 1 ;;
  output-full.simg)
    echo 'INFO:    Converting SIF file to temporary sandbox...' >&2
    echo 'OSError: [Errno 28] No space left on device: /job/out/volume.nii.gz' >&2
    exit 1 ;;
  features-full.simg)
    echo 'FATAL: while extracting features: no space left on device' >&2
    exit 1 ;;
  env-check.simg)
    [ "$APPTAINER_TMPDIR" = "$SINGULARITY_TMPDIR" ] || exit 8
    case "$APPTAINER_TMPDIR" in "$EXPECTED_DIR"/neurodesk-compute-apptainer-*) ;; *) exit 9 ;; esac
    [ "$APPTAINER_USERNS" = 1 ] || exit 10
    [ -z "${NEURODESK_APPTAINER_UNPACK_BYTES+x}" ] || exit 12
    [ -z "$APPTAINER_SILENT$APPTAINER_DEBUG$SINGULARITY_QUIET$APPTAINER_MESSAGELEVEL" ] || exit 11
    echo 'INFO:    Converting SIF file to temporary sandbox...' >&2
    exit 0 ;;
  extract-full.simg)
    echo 'INFO:    Converting SIF file to temporary sandbox...' >&2
    printf 'FATAL:   while extracting %s: root filesystem extraction failed: extract command failed: WARNING: passwd file doesn'\''t exist in container, not updating\nWrite on output file failed because No space left on device\nFATAL ERROR: writer: failed to write file /image/root/usr/lib/libtorch.so\nParallel unsquashfs: Using 16 processors\n446 inodes (154 blocks) to write\n: exit status 1\n' "$1" >&2
    # The cause must survive eviction from the last 100 lines.
    i=0
    while [ "$i" -lt 120 ]; do echo "progress $i" >&2; i=$((i+1)); done
    exit 255 ;;
  unpack-ok.simg)
    echo 'INFO:    Converting SIF file to temporary sandbox...' >&2
    [ -z "${APPTAINER_TMPDIR:-}" ] || mkdir -p "$APPTAINER_TMPDIR/rootfs-fake/root"
    [ "$2" != true ] || exit 0
    printf '%s\n' "$all_args" > "$job/apptainer-args"; echo volume > "$out/volume.nii.gz"; exit 0 ;;
  unpack-slow.simg)
    [ -z "${APPTAINER_TMPDIR:-}" ] || { mkdir -p "$APPTAINER_TMPDIR/rootfs-fake/root"; : > "$APPTAINER_TMPDIR/rootfs-fake/root/partial"; }
    sh -c 'trap "" TERM; [ -z "${UNSQUASHFS_PID_FILE:-}" ] || { printf "%s\n" "$$" > "$UNSQUASHFS_PID_FILE.tmp" && mv "$UNSQUASHFS_PID_FILE.tmp" "$UNSQUASHFS_PID_FILE"; }; sleep 60' &
    [ -z "${UNSQUASHFS_PID_FILE:-}" ] || while [ ! -s "$UNSQUASHFS_PID_FILE" ]; do sleep 0.01; done
    echo 'INFO:    Converting SIF file to temporary sandbox...' >&2
    wait ;;
  hangs.simg) exec sleep 60 ;;
esac
if [ "$(basename "$1")" = noisy.simg ]; then
  echo 'ERROR: at first'; yes | head -n 5000; echo 'at last'; exit 1
fi
if [ "$2" = true ]; then
  : > "$job/left by the image"
  [ "$(ls -A "$job")" = 'left by the image' ]; exit
fi
printf '%s\n' "$all_args" > "$job/apptainer-args"
case "$(basename "$1")" in
  works.simg) echo volume > "$out/volume.nii.gz" ;;
  below.simg) printf 'ERROR: \nNot enough memory\n'; exit 1 ;;
  long.simg) yes | head -n 21000; printf 'ERROR: \nNot enough memory\n'; exit 1 ;;
  bare.simg) echo 'ERROR:'; exit 1 ;;
  killed.simg) echo '2026-01-01 10:00:00 [INFO] NeSVoR training starts.'; exit 137 ;;
  raises.simg) cat >&2 <<'END'
Traceback (most recent call last):
  File "/usr/local/bin/nesvor", line 8, in <module>
    raise RuntimeError("CUDA out of memory")
RuntimeError: CUDA out of memory
END
    exit 1 ;;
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
            ("apptainer", APPTAINER),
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
        let broken = dir.path().join("broken/nesvor");
        std::fs::create_dir_all(&broken).unwrap();
        std::fs::write(broken.join("__init__.py"), "raise ImportError('no torch')").unwrap();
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
    Gpu::new(RunnerKind::Docker, image.to_string(), Vec::new())
}

const REFUSAL: &str = "could not select device driver \"\" with capabilities: [[gpu]]";
const HOOK: &str = "invoking the NVIDIA Container Runtime Hook directly (e.g. specifying the docker --gpus flag) is not supported. Please use the NVIDIA Container Runtime (e.g. specify the --runtime=nvidia flag) instead";
const OLD_DRIVER: &str = "nvidia-container-cli: requirement error: unsatisfied condition: cuda>=13.0, please update your driver to a newer version, or use an earlier cuda container";

fn assert_refused(status: StatusCode, body: &Value, parts: &[&str]) {
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{body}");
    assert_eq!(body["error"]["code"], "runner-unavailable");
    let message = body["error"]["message"].as_str().unwrap();
    for part in ["NeSVoR needs an NVIDIA GPU", "--cpu"].iter().chain(parts) {
        assert!(message.contains(part), "{message}");
    }
}

#[tokio::test]
async fn nesvor_reports_progress_and_succeeds_on_the_cpu() {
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
async fn nesvor_succeeds_on_the_gpu() {
    let data = tempfile::tempdir().unwrap();
    let server = Server::start(data.path(), |config| {
        config.runner = RunnerKind::Native;
        config.gpu = Gpu::new(RunnerKind::Native, String::new(), Vec::new()).into();
    })
    .await;
    assert_eq!(
        server.get("/info").await["gpu"],
        json!({ "available": true, "name": "Test GPU" })
    );
    let job = server.run(&nesvor(), "stack-0").await;
    assert_eq!(job["status"], "succeeded", "{job}");
    assert_eq!(outputs(&job), ["volume.nii.gz", "log.txt"]);
    server.running.shutdown().await;
}

#[tokio::test]
async fn a_failed_job_says_why_its_tool_or_apptainer_stopped() {
    for (image, error) in [
        ("works", Value::Null),
        (
            "refused",
            json!("nesvor exited with status 255: container creation failed: mount proc->/proc error: operation not permitted"),
        ),
        (
            "raises",
            json!("nesvor exited with status 1: RuntimeError: CUDA out of memory"),
        ),
        ("below", json!("nesvor exited with status 1: Not enough memory")),
        // The server keeps the first 20,000 lines of a log.
        ("long", json!("nesvor exited with status 1: Not enough memory")),
        ("bare", json!("nesvor exited with status 1")),
        // The last line of its log is no error.
        ("killed", json!("nesvor exited with status 137")),
    ] {
        let data = tempfile::tempdir().unwrap();
        let server = Server::start(data.path(), |config| {
            config.runner = RunnerKind::Apptainer;
            config.image = format!("/images/{image}.simg");
        })
        .await;
        let job = server.run(&nesvor(), "stack-0").await;
        assert_eq!(job["error"]["message"], error, "{job}");
        server.running.shutdown().await;
    }
}

#[tokio::test]
async fn apptainer_startup_warning_is_private_and_does_not_prevent_a_retry() {
    use compute_server::config::StartupWarning;
    let data = tempfile::tempdir().unwrap();
    let server = Server::start(data.path(), |config| {
        config.runner = RunnerKind::Apptainer;
        config.image = "works.simg".into();
        config.cpu = true;
        config.startup_warning = Some(StartupWarning::LowSpace);
    })
    .await;
    let anonymous: Value = server
        .client
        .get(server.url("/info"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(anonymous.get("tools").is_none());
    assert!(anonymous.get("startupWarning").is_none());
    let paired = server.get("/info").await;
    assert_eq!(paired["tools"][0]["startupWarning"], "low-space");
    let job = server.run(&nesvor(), "stack-0").await;
    assert_eq!(job["status"], "succeeded", "{job}");
    server.running.shutdown().await;
}

#[tokio::test]
async fn the_check_of_apptainer_ends_when_apptainer_hangs() {
    stand_ins();
    let data = tempfile::tempdir().unwrap();
    let mut config = ServeConfig::simulated(data.path().to_path_buf(), CODE);
    config.image = "/images/hangs.simg".into();
    let limit = Duration::from_millis(300);
    let check = apptainer::start(&config, limit, tokio_util::sync::CancellationToken::new());
    let start = tokio::time::timeout(Duration::from_secs(30), check).await;
    assert_eq!(start.unwrap(), Start::Unknown(limit));
}

#[tokio::test]
async fn the_check_of_apptainer_shows_the_image_no_file_of_the_server() {
    stand_ins();
    let data = tempfile::tempdir().unwrap();
    std::fs::write(data.path().join("token"), CODE).unwrap();
    let mut config = ServeConfig::simulated(data.path().to_path_buf(), CODE);
    // Of a long output, only the end is kept.
    let noisy = Start::Fails("at last".into());
    for (image, expected) in [("works", Start::Works), ("noisy", noisy)] {
        config.image = format!("/images/{image}.simg");
        let start = apptainer::start(
            &config,
            Duration::from_secs(30),
            tokio_util::sync::CancellationToken::new(),
        )
        .await;
        assert_eq!(start, expected);
        let files = std::fs::read_dir(data.path()).unwrap();
        let files: Vec<_> = files.map(|file| file.unwrap().file_name()).collect();
        assert_eq!(files, ["token"], "{image}");
    }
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
async fn the_log_says_that_the_server_was_started_for_the_cpu() {
    let data = tempfile::tempdir().unwrap();
    let server = Server::start(data.path(), |config| {
        config.runner = RunnerKind::Docker;
        config.image = "works".into();
        config.cpu = true;
    })
    .await;
    for (spec, part, note) in [(histo2mri(), "mri", true), (sct(), "cord", false)] {
        let job = server.run(&spec, part).await;
        assert_eq!(job["status"], "succeeded", "{job}");
        let log = server.text(&job, "outputs/log.txt").await;
        let named = log.contains("The server was started with --cpu; running on the CPU");
        assert_eq!(named, note, "{log}");
    }
    server.running.shutdown().await;
}

#[tokio::test]
async fn a_test_container_decides_whether_docker_can_use_the_gpu() {
    stand_ins();
    let find = |image: &'static str, seconds| async move {
        let limit = Duration::from_secs(seconds);
        detect::gpu_for(RunnerKind::Docker, image, Some("13.0"), limit).await
    };
    // The name is the one the container sees.
    let works = find("works", 30).await;
    assert_eq!(works.state, GpuState::Works);
    assert_eq!(works.name.as_deref(), Some("Container GPU"));

    for (image, error) in [("refused", REFUSAL), ("hook", HOOK)] {
        let refused = find(image, 30).await;
        assert_eq!(refused.state, GpuState::Refused(error.into()));
        assert_eq!(refused.name.as_deref(), Some("Test GPU"));
    }

    // A test container that may still exist is removed.
    let removed = || {
        let names = std::fs::read_to_string(stand_ins().join("removed"));
        names.unwrap_or_default()
    };
    let container = format!("{}\n", detect::test_container());
    for (image, seconds, reason, removals) in [
        ("bare", 30, "executable file not found", 0),
        ("absent", 30, "not present", 0),
        ("unanswered", 1, "timed out", 0),
        ("slow", 1, "timed out", 1),
        ("taken", 30, "already in use", 2),
    ] {
        let start = std::time::Instant::now();
        let unknown = find(image, seconds).await;
        assert!(start.elapsed() < Duration::from_secs(10), "{image}");
        assert!(unknown.offered() && unknown.problem().is_none());
        let GpuState::Unknown(why) = unknown.state else {
            panic!("{image}: {unknown:?}");
        };
        assert!(why.contains(reason), "{why}");
        assert_eq!(removed(), container.repeat(removals), "{image}");
    }
}

#[tokio::test]
async fn a_finding_about_one_image_leaves_the_tools_of_another_alone() {
    stand_ins();
    let data = tempfile::tempdir().unwrap();
    let histo2mri_tool = tools::find(&tools::registry(), "histo2mri").unwrap();
    let pinned = histo2mri_tool.pinned_image().unwrap();
    let on_the_cpu = format!("The NVIDIA driver is too old ({OLD_DRIVER}); running on the CPU");
    // The whole server has a GPU when it works for some tool.
    for (image, works) in [("works", true), ("bare", false)] {
        let gpu = Gpu::new(
            RunnerKind::Docker,
            image.to_string(),
            vec![(pinned, histo2mri_tool.min_cuda())],
        );
        gpu.check().await;
        let refused = gpu.info(Some(pinned)).state;
        assert_eq!(refused, GpuState::Refused(OLD_DRIVER.into()));
        assert_eq!(gpu.info(None).state == GpuState::Works, works);
        assert_eq!(gpu.summary().offered(), works, "{image}");

        let server = docker(data.path(), image, gpu).await;
        let info = server.get("/info").await;
        let shown = |id| {
            let mut tools = info["tools"].as_array().unwrap().iter();
            tools.find(|tool| tool["id"] == id).unwrap()["gpu"].clone()
        };
        assert_eq!(shown("nesvor")["available"], true, "{info}");
        assert_eq!(shown("sct"), Value::Null);
        assert_eq!(
            shown("histo2mri"),
            json!({ "available": false, "name": "Test GPU" })
        );
        for (spec, part, note) in [(histo2mri(), "mri", true), (nesvor(), "stack-0", false)] {
            let job = server.run(&spec, part).await;
            assert_eq!(job["status"], "succeeded", "{image}: {job}");
            let log = server.text(&job, "outputs/log.txt").await;
            assert_eq!(log.contains(&on_the_cpu), note, "{log}");
        }
        server.running.shutdown().await;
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
    let unknown = Gpu::fixed(GpuState::Unknown("not checked yet".into()));
    for (image, gpu, error) in [("later", gpu("later"), REFUSAL), ("hook", unknown, HOOK)] {
        let data = tempfile::tempdir().unwrap();
        let server = docker(data.path(), image, gpu).await;
        let job = server.run(&nesvor(), "stack-0").await;
        assert_eq!(job["status"], "failed", "{job}");
        assert_refused(StatusCode::SERVICE_UNAVAILABLE, &job, &[error]);
        assert_eq!(server.get("/info").await["gpu"]["available"], false);
        server.running.shutdown().await;
    }
}

#[tokio::test]
async fn an_optional_gpu_that_docker_refuses_is_left_out_and_the_job_runs() {
    let data = tempfile::tempdir().unwrap();
    let unknown = Gpu::fixed(GpuState::Unknown("not checked yet".into()));
    let server = docker(data.path(), "works", unknown).await;
    let job = server.run(&histo2mri(), "mri").await;
    assert_eq!(job["status"], "succeeded", "{job}");
    let log = server.text(&job, "outputs/log.txt").await;
    let note = format!("The NVIDIA driver is too old ({OLD_DRIVER}); running on the CPU");
    assert!(log.contains(&note), "{log}");
    // The refusal is about histo2mri's image, not NeSVoR's.
    let job = server.run(&nesvor(), "stack-0").await;
    assert_eq!(job["status"], "succeeded", "{job}");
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

/// Runs the binary with explicit arguments (without adding `--data-dir`) and a
/// bounded wait + kill guard so a broken refusal that keeps serving cannot hang.
fn run_bounded(
    arguments: &[&str],
    environment: &[(&str, &str)],
    remove_env: &[&str],
) -> (Option<i32>, String) {
    use std::io::Read;
    struct ChildGuard(std::process::Child);
    impl Drop for ChildGuard {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
    let path = std::env::var("PATH").unwrap_or_default();
    let mut cmd = std::process::Command::new(env!("CARGO_BIN_EXE_neurodesk-compute"));
    cmd.args(arguments)
        .env("PATH", format!("{}:{path}", stand_ins().display()))
        .envs(environment.iter().copied())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    for var in remove_env {
        cmd.env_remove(var);
    }
    let mut child = ChildGuard(cmd.spawn().unwrap());
    let mut stdout = child.0.stdout.take().unwrap();
    let mut stderr = child.0.stderr.take().unwrap();
    let out = std::thread::spawn(move || {
        let mut buf = String::new();
        let _ = stdout.read_to_string(&mut buf);
        buf
    });
    let err = std::thread::spawn(move || {
        let mut buf = String::new();
        let _ = stderr.read_to_string(&mut buf);
        buf
    });
    let deadline = std::time::Instant::now() + Duration::from_secs(15);
    let status = loop {
        if let Some(status) = child.0.try_wait().unwrap() {
            break status;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "{arguments:?} did not exit within 15s"
        );
        std::thread::sleep(Duration::from_millis(20));
    };
    let text = format!(
        "{}{}",
        out.join().unwrap_or_default(),
        err.join().unwrap_or_default()
    );
    (status.code(), text)
}

#[test]
fn doctor_exits_with_0_only_when_serve_would_start_with_a_tool_that_is_ready() {
    let package = stand_ins().join("python").display().to_string();
    let doctor = |arguments: &[&str], python: &str, code: i32, parts: &[&str]| {
        let arguments = [&["doctor", "--runner"], arguments].concat();
        let (status, text) = run(&arguments, &[("PYTHONPATH", python)]);
        assert_eq!(status, Some(code), "{arguments:?}\n{text}");
        assert!(
            !text.contains("pair code:"),
            "{arguments:?} leaked pair code\n{text}"
        );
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
            REFUSAL,
            "[--] NeSVoR (nesvor): not ready; Docker cannot pass",
            "[ok] Spinal Cord Toolbox",
            "[ok] Histology to MRI (histo2mri): ready; runs on the CPU, because the NVIDIA driver is too old",
            OLD_DRIVER,
            "update it to use the GPU",
        ],
    );
    doctor(
        &["docker", "--image", "bare"],
        "",
        0,
        &["is tried on the GPU, which could not be confirmed (exec: "],
    );
    let named = ["simulate", "--listen", "localhost:9123"];
    doctor(&named, "", 0, &["simulated", ":9123"]);
    let (status, text) = run(
        &[
            "doctor",
            "--runner",
            "simulate",
            "--token",
            "secret-pair-code",
        ],
        &[],
    );
    assert_eq!(status, Some(0), "{text}");
    assert!(
        !text.contains("secret-pair-code") && !text.contains("pair code:"),
        "doctor output must not print the pairing code:\n{text}"
    );

    // What serve refuses.
    let refuses = "serve refuses these flags";
    let parallel = ["docker", "--parallel", "2"];
    doctor(&parallel, "", 1, &["require --parallel 1", refuses]);
    let listen = ["docker", "--listen", "invalid"];
    doctor(&listen, "", 1, &["cannot listen on 'invalid'", refuses]);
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
    let spaced = directory.path().join("raw data");
    std::fs::create_dir(&spaced).unwrap();
    let root = format!("raw={}", spaced.display());
    slurm.extend(["--data-root", &root]);
    doctor(&slurm, "", 1, &["a batch script cannot carry", refuses]);
    let certificate = [
        "docker",
        "--tls-cert",
        "/none.pem",
        "--tls-key",
        "/none.pem",
    ];
    doctor(&certificate, "", 1, &["cannot use certificate", refuses]);
    doctor(
        &["simulate", "--retain", "bogus"],
        "",
        1,
        &["invalid --retain", "[--] start-up settings:", refuses],
    );
    doctor(
        &["unknown"],
        "",
        1,
        &["unknown runner", "[--] start-up settings:", refuses],
    );

    // --insecure-http defaults to 127.0.0.1:8765 (no LAN addresses) and refuses non-loopback.
    let lan_ips: Vec<String> = compute_server::detect::local_ipv4_addresses()
        .into_iter()
        .filter(|ip| !ip.is_loopback())
        .map(|ip| ip.to_string())
        .collect();
    for (args, expected_part) in [
        (
            &["doctor", "--runner", "simulate", "--insecure-http"][..],
            "http://127.0.0.1:8765",
        ),
        (
            &[
                "doctor",
                "--runner",
                "simulate",
                "--insecure-http",
                "--listen",
                "localhost:9123",
            ][..],
            ":9123",
        ),
        (
            &[
                "doctor",
                "--runner",
                "simulate",
                "--listen",
                "localhost:9123",
            ][..],
            "https://",
        ),
    ] {
        let (status, text) = run(args, &[]);
        assert_eq!(status, Some(0), "{args:?}\n{text}");
        assert!(text.contains(expected_part), "{args:?}\n{text}");
        let urls: Vec<&str> = text
            .lines()
            .skip_while(|line| *line != "urls:")
            .skip(1)
            .take_while(|line| line.starts_with("  "))
            .collect();
        assert_eq!(
            urls.len(),
            1,
            "{args:?}: expected one loopback URL:\n{text}"
        );
        for lan in &lan_ips {
            assert!(
                !urls[0].contains(lan),
                "{args:?}: printed LAN IP {lan}:\n{text}"
            );
        }
    }
    for bad in [
        "0.0.0.0:8765",
        "[::]:8765",
        "192.168.1.20:8765",
        "other.example:8765",
    ] {
        let parent = tempfile::tempdir().unwrap();
        let fresh = parent.path().join("doctor-refused");
        let path = std::env::var("PATH").unwrap_or_default();
        let output = std::process::Command::new(env!("CARGO_BIN_EXE_neurodesk-compute"))
            .args([
                "doctor",
                "--runner",
                "simulate",
                "--insecure-http",
                "--listen",
                bad,
                "--data-dir",
                fresh.to_str().unwrap(),
            ])
            .env("PATH", format!("{}:{path}", stand_ins().display()))
            .output()
            .unwrap();
        let text = String::from_utf8([output.stdout, output.stderr].concat()).unwrap();
        assert_eq!(output.status.code(), Some(1), "{bad}\n{text}");
        for part in [
            "[--] start-up settings:",
            "--insecure-http",
            "SSH tunnel",
            "HTTPS",
            refuses,
        ] {
            assert!(text.contains(part), "{bad} lacks {part}\n{text}");
        }
        assert!(
            !fresh.exists(),
            "doctor with refused --listen {bad} created {}",
            fresh.display()
        );
    }

    // An unusable data directory (below a regular file, so this also fails as root)
    // is refused by both doctor and serve.
    let blocker_parent = tempfile::tempdir().unwrap();
    let blocker = blocker_parent.path().join("not-a-dir");
    std::fs::write(&blocker, b"file").unwrap();
    let unusable = blocker.join("data");
    let unusable_str = unusable.to_str().unwrap();
    for (subcommand, expected) in [
        (
            "doctor",
            &[
                "[--] start-up settings:",
                "cannot create",
                unusable_str,
                refuses,
            ][..],
        ),
        ("serve", &["cannot create", unusable_str][..]),
    ] {
        let (code, text) = run_bounded(
            &[
                subcommand,
                "--runner",
                "simulate",
                "--insecure-http",
                "--listen",
                "127.0.0.1:0",
                "--data-dir",
                unusable_str,
            ],
            &[],
            &[],
        );
        assert_eq!(code, Some(1), "{subcommand}\n{text}");
        for part in expected {
            assert!(text.contains(part), "{subcommand} lacks {part}\n{text}");
        }
    }

    // With --single-owner, an existing token file readable by others is refused by doctor and serve.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let shared_dir = tempfile::tempdir().unwrap();
        let token_file = shared_dir.path().join("token");
        std::fs::write(&token_file, "secret-token").unwrap();
        std::fs::set_permissions(&token_file, std::fs::Permissions::from_mode(0o644)).unwrap();
        let shared_str = shared_dir.path().to_str().unwrap();
        for (subcommand, expected) in [
            (
                "doctor",
                &["[--] start-up settings:", "chmod 600", refuses][..],
            ),
            ("serve", &["chmod 600"][..]),
        ] {
            let (code, text) = run_bounded(
                &[
                    subcommand,
                    "--runner",
                    "simulate",
                    "--single-owner",
                    "--insecure-http",
                    "--listen",
                    "127.0.0.1:0",
                    "--data-dir",
                    shared_str,
                ],
                &[],
                &["NEURODESK_COMPUTE_TOKEN"],
            );
            assert_eq!(code, Some(1), "{subcommand}\n{text}");
            for part in expected {
                assert!(text.contains(part), "{subcommand} lacks {part}\n{text}");
            }
        }
    }

    // Apptainer can be installed where it may not start a container.
    let images = tempfile::tempdir().unwrap();
    let image = |name: &str| images.path().join(name).display().to_string();
    for name in ["works.simg", "refused.simg"] {
        std::fs::write(image(name), "").unwrap();
    }
    let starts = "[ok] container in Apptainer: starts";
    let works = image("works.simg");
    doctor(&["apptainer", "--image", &works], "", 0, &[starts, ready]);
    let refused = image("refused.simg");
    let error = "[--] NeSVoR (nesvor): not ready; Apptainer cannot start a container (container \
                 creation failed: mount proc->/proc error: operation not permitted)";
    let fix = "fix: run the server where Apptainer may create isolated containers";
    doctor(&["apptainer", "--image", &refused], "", 1, &[error, fix]);
    let missing = image("missing.simg");
    let pull = format!("fix: apptainer pull {missing}");
    doctor(&["apptainer", "--image", &missing], "", 1, &[&pull]);

    // A CPU job outside a container starts python3, whose NeSVoR counts.
    let cpu = ["native", "--cpu"];
    doctor(&cpu, &package, 0, &["[ok] NeSVoR in python3", ready]);
    let broken = stand_ins().join("broken").display().to_string();
    let error = "cannot import NeSVoR (ImportError: no torch)";
    doctor(&cpu, &broken, 1, &[error, "/bin/activate"]);
}

#[test]
fn serve_refuses_its_flags_before_it_tries_apptainer() {
    let directory = tempfile::tempdir().unwrap();
    let image = directory.path().join("hangs.simg");
    std::fs::write(&image, "").unwrap();
    let mut arguments = vec!["serve", "--runner", "apptainer", "--parallel", "2"];
    arguments.extend(["--image", image.to_str().unwrap()]);
    let start = std::time::Instant::now();
    let (status, text) = run(&arguments, &[]);
    assert_eq!(status, Some(1), "{text}");
    assert!(text.contains("require --parallel 1"), "{text}");
    assert!(start.elapsed() < Duration::from_secs(30));

    let cert_args = [
        "serve",
        "--runner",
        "apptainer",
        "--image",
        image.to_str().unwrap(),
        "--tls-cert",
        "/none.pem",
        "--tls-key",
        "/none.pem",
    ];
    let start = std::time::Instant::now();
    let (status, text) = run(&cert_args, &[]);
    assert_eq!(status, Some(1), "{text}");
    assert!(text.contains("cannot use certificate"), "{text}");
    assert!(
        start.elapsed() < Duration::from_secs(10),
        "bad --tls-cert waited for Apptainer check: {:?}",
        start.elapsed()
    );
}

#[test]
fn help_hides_pairing_code_from_environment() {
    let secret = "secret-env-token-marker";
    for subcommand in ["doctor", "serve"] {
        let output = std::process::Command::new(env!("CARGO_BIN_EXE_neurodesk-compute"))
            .args([subcommand, "--help"])
            .env("NEURODESK_COMPUTE_TOKEN", secret)
            .output()
            .unwrap();
        let text = String::from_utf8([output.stdout, output.stderr].concat()).unwrap();
        assert_eq!(output.status.code(), Some(0), "{subcommand} --help\n{text}");
        assert!(
            !text.contains(secret),
            "{subcommand} --help leaked NEURODESK_COMPUTE_TOKEN:\n{text}"
        );
    }
}

#[test]
fn pull_only_pulls() {
    let directory = tempfile::tempdir().unwrap();
    let calls = directory.path().join("calls");
    let docker_data = directory.path().join("docker-data");
    let (status, text) = run_bounded(
        &[
            "pull",
            "--runner",
            "docker",
            "--data-dir",
            docker_data.to_str().unwrap(),
            "--image",
            "works",
        ],
        &[("DOCKER_CALLS", calls.to_str().unwrap())],
        &[],
    );
    assert_eq!(status, Some(0), "{text}");
    assert_eq!(std::fs::read_to_string(calls).unwrap(), "pull works\n");
    assert!(
        !docker_data.exists(),
        "docker pull should not create unused data dir"
    );

    // Apptainer pull always creates --data-dir, also with an explicit --image inside it.
    let apptainer_data = directory.path().join("new-apptainer-data");
    let custom_image = apptainer_data.join("custom.simg");
    let (status, text) = run_bounded(
        &[
            "pull",
            "--runner",
            "apptainer",
            "--data-dir",
            apptainer_data.to_str().unwrap(),
            "--image",
            custom_image.to_str().unwrap(),
        ],
        &[],
        &[],
    );
    assert_eq!(status, Some(0), "{text}");
    assert!(
        custom_image.is_file(),
        "expected apptainer pull to create {}:\n{text}",
        custom_image.display()
    );
}

fn job_dir(data: &Path, job: &Value) -> std::path::PathBuf {
    data.join("jobs").join(job["id"].as_str().unwrap())
}

fn read_job_file(data: &Path, job: &Value, name: &str) -> String {
    std::fs::read_to_string(job_dir(data, job).join(name)).unwrap()
}

fn cache_mount(args: &str) -> Option<&str> {
    args.split_whitespace()
        .find_map(|word| word.strip_suffix(":/cuda-cache"))
}

fn assert_no_cache(args: &str) {
    assert!(!args.contains("CUDA_CACHE_"), "{args}");
    assert!(!args.contains(":/cuda-cache"), "{args}");
}

#[tokio::test]
async fn nesvor_gpu_jobs_in_docker_mount_an_owned_cuda_cache_and_others_do_not() {
    use std::os::unix::fs::MetadataExt;

    let data = tempfile::tempdir().unwrap();
    let server = docker(data.path(), "works", gpu("works")).await;

    let first = server.run(&nesvor(), "stack-0").await;
    assert_eq!(first["status"], "succeeded", "{first}");
    let first_args = read_job_file(data.path(), &first, "docker-args");
    assert!(
        first_args.contains("CUDA_CACHE_PATH=/cuda-cache"),
        "{first_args}"
    );
    assert!(
        first_args.contains("CUDA_CACHE_MAXSIZE=536870912"),
        "{first_args}"
    );
    let mount = cache_mount(&first_args)
        .unwrap_or_else(|| panic!("missing :/cuda-cache mount:\n{first_args}"));
    let cache_path = Path::new(mount);
    assert!(
        cache_path.starts_with(data.path().join("cuda-cache")),
        "{mount}"
    );
    let cache_meta = std::fs::symlink_metadata(cache_path).unwrap();
    let job_meta = std::fs::metadata(job_dir(data.path(), &first)).unwrap();
    assert!(cache_meta.is_dir() && !cache_meta.file_type().is_symlink());
    assert_eq!(
        (cache_meta.uid(), cache_meta.gid()),
        (job_meta.uid(), job_meta.gid())
    );
    assert_eq!(cache_meta.mode() & 0o700, 0o700);
    assert_eq!(
        read_job_file(data.path(), &first, "cache-status").trim(),
        "miss"
    );

    // Second job reuses the same folder and sees what the first wrote.
    let second = server.run(&nesvor(), "stack-0").await;
    assert_eq!(second["status"], "succeeded", "{second}");
    assert_eq!(
        cache_mount(&read_job_file(data.path(), &second, "docker-args")),
        Some(mount)
    );
    assert_eq!(
        read_job_file(data.path(), &second, "cache-status").trim(),
        "hit"
    );

    // A leftover `.dirty` marker (as after a crash or cancel) resets the folder on the next run.
    std::fs::write(format!("{mount}.dirty"), b"").unwrap();
    let after_crash = server.run(&nesvor(), "stack-0").await;
    assert_eq!(after_crash["status"], "succeeded", "{after_crash}");
    assert_eq!(
        read_job_file(data.path(), &after_crash, "cache-status").trim(),
        "miss"
    );

    // SCT never uses a GPU, and histo2mri has no measured JIT cache need.
    for (spec, part) in [(sct(), "cord"), (histo2mri(), "mri")] {
        let job = server.run(&spec, part).await;
        assert_eq!(job["status"], "succeeded", "{job}");
        assert_no_cache(&read_job_file(data.path(), &job, "docker-args"));
    }
    server.running.shutdown().await;

    // --cpu jobs never get the GPU or the cache.
    let cpu_data = tempfile::tempdir().unwrap();
    let cpu_server = Server::start(cpu_data.path(), |config| {
        config.runner = RunnerKind::Docker;
        config.image = "works".into();
        config.cpu = true;
    })
    .await;
    let cpu_job = cpu_server.run(&nesvor(), "stack-0").await;
    assert_eq!(cpu_job["status"], "succeeded", "{cpu_job}");
    assert_no_cache(&read_job_file(cpu_data.path(), &cpu_job, "docker-args"));
    assert!(!cpu_data.path().join("cuda-cache").exists());
    cpu_server.running.shutdown().await;
}

#[tokio::test]
async fn an_unwritable_cuda_cache_folder_does_not_stop_a_gpu_job() {
    for read_only_dir in [true, false] {
        let data = tempfile::tempdir().unwrap();
        let cache = data.path().join("cuda-cache");
        if read_only_dir {
            std::fs::create_dir(&cache).unwrap();
            std::fs::set_permissions(&cache, std::fs::Permissions::from_mode(0o500)).unwrap();
        } else {
            std::fs::write(&cache, "not a dir").unwrap();
        }
        let server = docker(data.path(), "works", gpu("works")).await;
        let job = server.run(&nesvor(), "stack-0").await;
        assert_eq!(job["status"], "succeeded", "{job}");
        assert_no_cache(&read_job_file(data.path(), &job, "docker-args"));
        server.running.shutdown().await;
        if read_only_dir {
            std::fs::set_permissions(&cache, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
    }
}

#[tokio::test]
async fn job_retention_and_startup_recovery_keep_the_cuda_cache() {
    let data = tempfile::tempdir().unwrap();
    let server = Server::start(data.path(), |config| {
        config.runner = RunnerKind::Docker;
        config.image = "works".into();
        config.gpu = gpu("works").into();
        config.retain = Duration::from_millis(500);
        config.sweep_interval = Duration::from_millis(50);
    })
    .await;
    let job = server.run(&nesvor(), "stack-0").await;
    assert_eq!(job["status"], "succeeded", "{job}");
    let dir = job_dir(data.path(), &job);
    let args = read_job_file(data.path(), &job, "docker-args");
    let cache_dir = Path::new(cache_mount(&args).unwrap()).to_path_buf();
    assert!(cache_dir.join("cached").is_file());

    let mut swept = false;
    for _ in 0..250 {
        if !dir.exists() {
            swept = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(swept, "finished job was not removed by retention");
    assert!(cache_dir.join("cached").is_file());
    server.running.shutdown().await;

    let restarted = docker(data.path(), "works", gpu("works")).await;
    assert!(cache_dir.join("cached").is_file());
    restarted.running.shutdown().await;
}

#[tokio::test]
async fn nesvor_gpu_jobs_in_apptainer_mount_the_cuda_cache_and_cpu_jobs_do_not() {
    use std::os::unix::fs::MetadataExt;

    for cpu in [false, true] {
        let data = tempfile::tempdir().unwrap();
        let server = Server::start(data.path(), |config| {
            config.runner = RunnerKind::Apptainer;
            config.image = "/images/works.simg".into();
            config.cpu = cpu;
        })
        .await;
        let job = server.run(&nesvor(), "stack-0").await;
        assert_eq!(job["status"], "succeeded", "{job}");
        let args = read_job_file(data.path(), &job, "apptainer-args");
        if cpu {
            assert_no_cache(&args);
            assert!(!data.path().join("cuda-cache").exists());
        } else {
            assert!(args.contains("CUDA_CACHE_PATH=/cuda-cache"), "{args}");
            assert!(args.contains("CUDA_CACHE_MAXSIZE=536870912"), "{args}");
            let mount =
                cache_mount(&args).unwrap_or_else(|| panic!("missing :/cuda-cache bind:\n{args}"));
            let cache_meta = std::fs::symlink_metadata(mount).unwrap();
            let job_meta = std::fs::metadata(job_dir(data.path(), &job)).unwrap();
            assert!(cache_meta.is_dir() && !cache_meta.file_type().is_symlink());
            assert_eq!(cache_meta.uid(), job_meta.uid());
        }
        server.running.shutdown().await;
    }
}

fn assert_pid_gone(pid: i32) {
    let raw = rustix::process::Pid::from_raw(pid).expect("positive pid");
    if let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) {
        let state = stat
            .rsplit_once(") ")
            .and_then(|(_, f)| f.split_whitespace().next());
        assert!(matches!(state, None | Some("Z" | "X")), "alive: {stat}");
    } else {
        assert!(rustix::process::test_kill_process(raw).is_err());
    }
}

fn sparse_over_free(path: &Path, tmp: &Path) {
    let s = rustix::fs::statvfs(tmp).unwrap();
    let free = s.f_bavail.saturating_mul(if s.f_frsize > 0 {
        s.f_frsize
    } else {
        s.f_bsize
    });
    std::fs::File::create(path)
        .unwrap()
        .set_len(free / 2 + 1024 * 1024)
        .unwrap();
}

fn assert_has(text: &str, parts: &[&str]) {
    for part in parts {
        assert!(text.contains(part), "missing {part:?} in:\n{text}");
    }
}

#[test]
fn doctor_checks_space_with_quiet_or_debug_settings_and_a_measured_peak() {
    let images = tempfile::tempdir().unwrap();
    let scratch = tempfile::tempdir().unwrap();
    let root = scratch.path().to_str().unwrap();
    let image = images.path().join("env-check.simg");
    sparse_over_free(&image, scratch.path());
    let check = |bytes: &str| {
        run(
            &[
                "doctor",
                "--runner",
                "apptainer",
                "--cpu",
                "--image",
                image.to_str().unwrap(),
            ],
            &[
                ("SINGULARITY_TMPDIR", root),
                ("APPTAINER_TMPDIR", ""),
                ("EXPECTED_DIR", root),
                ("APPTAINER_USERNS", "1"),
                ("APPTAINER_SILENT", "1"),
                ("SINGULARITY_QUIET", "1"),
                ("APPTAINER_DEBUG", "1"),
                ("APPTAINER_MESSAGELEVEL", "5"),
                (apptainer::UNPACK_BYTES_ENV, bytes),
            ],
        )
    };
    let (code, text) = check("12345678");
    assert_eq!(code, Some(0), "{text}");
    assert_has(
        &text,
        &[
            "12.3 MB",
            apptainer::UNPACK_BYTES_ENV,
            "unpacks the whole image",
        ],
    );
    assert!(!text.contains("4x"), "{text}");
    let (code, text) = check("18446744073709551615");
    assert_eq!(code, Some(1), "{text}");
    assert_has(&text, &["cannot unpack", apptainer::UNPACK_BYTES_ENV]);
    for invalid in ["0", "-1", "1GB", "18446744073709551616"] {
        let (code, text) = check(invalid);
        assert_ne!(code, Some(0), "{text}");
        assert_has(
            &text,
            &[apptainer::UNPACK_BYTES_ENV, "positive whole number"],
        );
    }
    assert_eq!(std::fs::read_dir(scratch.path()).unwrap().count(), 0);
}

#[test]
fn doctor_handles_apptainer_without_squashfuse_setuid_and_interrupt() {
    let images = tempfile::tempdir().unwrap();
    let tmp = tempfile::tempdir().unwrap();
    let tmp_str = tmp.path().to_str().unwrap();
    let doctor = |img: &Path, env: &[(&str, &str)]| {
        run(
            &[
                "doctor",
                "--runner",
                "apptainer",
                "--image",
                img.to_str().unwrap(),
            ],
            env,
        )
    };

    // Setuid mount refusal -> APPTAINER_USERNS=1 fix, not START_FIX.
    let setuid = images.path().join("setuid-refused.simg");
    std::fs::write(&setuid, b"sif").unwrap();
    let (code, text) = doctor(&setuid, &[]);
    assert_eq!(code, Some(1), "{text}");
    assert_has(
        &text,
        &[
            "mounting SIF squashFS partition in setuid mode, try --userns",
            "APPTAINER_USERNS=1",
        ],
    );
    assert!(!text.contains("inside another container"), "{text}");

    // Multi-line extraction FATAL -> real cause + unpacking fix.
    let full = images.path().join("extract-full.simg");
    std::fs::write(&full, b"").unwrap();
    let (code, text) = doctor(&full, &[]);
    assert_eq!(code, Some(1), "{text}");
    assert_has(
        &text,
        &[
            "Write on output file failed because No space left on device",
            "install squashfuse",
            "APPTAINER_TMPDIR",
        ],
    );
    assert!(
        !text.contains("passwd file doesn't exist") && !text.contains("inside another container"),
        "{text}"
    );

    // Unpacking with enough space -> ready (exit 0) with warning and clean tmpdir.
    let ok_img = images.path().join("unpack-ok.simg");
    std::fs::write(&ok_img, vec![0u8; 4096]).unwrap();
    let (code, text) = doctor(&ok_img, &[("APPTAINER_TMPDIR", tmp_str)]);
    assert_eq!(code, Some(0), "{text}");
    assert_has(
        &text,
        &[
            "[ok] container in Apptainer: starts (warning:",
            "unpacks the whole image",
            tmp_str,
            "install squashfuse",
            "APPTAINER_USERNS=1",
            "APPTAINER_TMPDIR",
            "[ok] NeSVoR (nesvor): ready",
        ],
    );
    assert_eq!(std::fs::read_dir(tmp.path()).unwrap().count(), 0);

    // Too little space -> cancels early, kills child, removes temp folder.
    let slow = images.path().join("unpack-slow.simg");
    sparse_over_free(&slow, tmp.path());
    let pid_file = images.path().join("low-space.pid");
    let (code, text) = doctor(
        &slow,
        &[
            ("APPTAINER_TMPDIR", tmp_str),
            ("UNSQUASHFS_PID_FILE", pid_file.to_str().unwrap()),
        ],
    );
    assert_eq!(code, Some(1), "{text}");
    assert_has(
        &text,
        &[
            "unpacks the whole image",
            tmp_str,
            "install squashfuse",
            "APPTAINER_USERNS=1",
            "APPTAINER_TMPDIR",
        ],
    );
    assert!(!text.contains("inside another container"), "{text}");
    assert_pid_gone(
        std::fs::read_to_string(&pid_file)
            .expect("child PID missing")
            .trim()
            .parse()
            .unwrap(),
    );
    assert_eq!(std::fs::read_dir(tmp.path()).unwrap().count(), 0);

    // SIGTERM during check -> cancels Apptainer and leaves no child, temp dir or check dir.
    let small_dir = images.path().join("small");
    std::fs::create_dir(&small_dir).unwrap();
    let small_img = small_dir.join("unpack-slow.simg");
    std::fs::write(&small_img, vec![0u8; 4096]).unwrap();
    for command in ["doctor", "serve"] {
        let int_pid = images.path().join(format!("{command}.pid"));
        let data = tempfile::tempdir().unwrap();
        let mut child = std::process::Command::new(env!("CARGO_BIN_EXE_neurodesk-compute"))
            .args([
                command,
                "--runner",
                "apptainer",
                "--image",
                small_img.to_str().unwrap(),
                "--data-dir",
                data.path().to_str().unwrap(),
            ])
            .env(
                "PATH",
                format!(
                    "{}:{}",
                    stand_ins().display(),
                    std::env::var("PATH").unwrap_or_default()
                ),
            )
            .env("APPTAINER_TMPDIR", tmp.path())
            .env("UNSQUASHFS_PID_FILE", &int_pid)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(30);
        let child_pid: i32 = loop {
            if let Ok(pid) = std::fs::read_to_string(&int_pid)
                .unwrap_or_default()
                .trim()
                .parse()
            {
                break pid;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "stand-in never reported child PID"
            );
            std::thread::sleep(Duration::from_millis(20));
        };
        let server_pid = rustix::process::Pid::from_raw(child.id() as i32).unwrap();
        rustix::process::kill_process(server_pid, rustix::process::Signal::TERM).unwrap();
        assert!(!child.wait().unwrap().success());
        assert_pid_gone(child_pid);
        assert_eq!(std::fs::read_dir(tmp.path()).unwrap().count(), 0);
        assert!(!std::fs::read_dir(data.path()).unwrap().flatten().any(|e| e
            .file_name()
            .to_string_lossy()
            .starts_with("apptainer-check-")));
    }
}

#[tokio::test]
async fn apptainer_job_refuses_low_space_and_surfaces_apptainer_errors() {
    let images = tempfile::tempdir().unwrap();
    let low = images.path().join("unpack-slow.simg");
    sparse_over_free(&low, &apptainer::apptainer_tmpdir());
    let full = images.path().join("extract-full.simg");
    std::fs::write(&full, b"").unwrap();
    let setuid = images.path().join("setuid-refused.simg");
    std::fs::write(&setuid, b"sif").unwrap();
    let staging = images.path().join("staging-full.simg");
    std::fs::write(&staging, b"sif").unwrap();
    let output = images.path().join("output-full.simg");
    std::fs::write(&output, b"sif").unwrap();
    let features = images.path().join("features-full.simg");
    std::fs::write(&features, b"sif").unwrap();
    let extract = images.path().join("tool-extract-full.simg");
    std::fs::write(&extract, b"sif").unwrap();
    let archive = images.path().join("tool-archive-full.simg");
    std::fs::write(&archive, b"sif").unwrap();
    for (img, expected, forbidden) in [
        (
            &staging,
            &[
                "no space left on device",
                "install squashfuse",
                "APPTAINER_TMPDIR",
            ][..],
            None,
        ),
        (
            &output,
            &["No space left on device"][..],
            Some("install squashfuse"),
        ),
        (
            &features,
            &["while extracting features: no space left on device"][..],
            Some("install squashfuse"),
        ),
        (
            &extract,
            &["extract command failed: no space left on device"][..],
            Some("install squashfuse"),
        ),
        (
            &archive,
            &["write /job/out/archive-123: no space left on device"][..],
            Some("install squashfuse"),
        ),
        (
            &low,
            &[
                "unpacks the whole image",
                "install squashfuse",
                "APPTAINER_USERNS=1",
                "APPTAINER_TMPDIR",
            ][..],
            None,
        ),
        (
            &full,
            &[
                "Write on output file failed because No space left on device",
                "APPTAINER_TMPDIR",
            ][..],
            Some("passwd file doesn't exist"),
        ),
        (
            &setuid,
            &[
                "mounting SIF squashFS partition in setuid mode, try --userns",
                "APPTAINER_USERNS=1",
            ][..],
            None,
        ),
    ] {
        let data = tempfile::tempdir().unwrap();
        let server = Server::start(data.path(), |c| {
            c.runner = RunnerKind::Apptainer;
            c.image = img.display().to_string();
        })
        .await;
        let job = server.run(&nesvor(), "stack-0").await;
        assert_eq!(job["status"], "failed", "{job}");
        if img != &setuid {
            let code = if [&output, &features, &extract, &archive].contains(&img) {
                "tool-failed"
            } else {
                "runner-unavailable"
            };
            assert_eq!(job["error"]["code"], code, "{job}");
        }
        let msg = job["error"]["message"].as_str().unwrap();
        assert_has(msg, expected);
        if let Some(bad) = forbidden {
            assert!(!msg.contains(bad), "{msg}");
        }
        server.running.shutdown().await;
    }
}
